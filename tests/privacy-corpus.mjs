// From any directory: node --experimental-strip-types tests/privacy-corpus.mjs [local-image]
import { strict as assert } from 'node:assert';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { compareMasks } from './privacy-mask-check.mjs';

const here = fileURLToPath(new URL('../', import.meta.url));
const reports = resolve(here,'outputs/privacy');
mkdirSync(reports,{ recursive:true });
const image = process.argv[2] || 'criterion:docker';
const embedded = image === '--embedded-python';
const control = embedded && process.argv[3] === '--reject-control';
const limit = 272;
const sha256 = s=>createHash('sha256').update(s).digest('hex');
const read = file=>readFileSync(resolve(here, file), 'utf8');
const input = read('security-audit/fixtures/corpus.jsonl').replaceAll('\r\n','\n');
assert.equal(sha256(input),'3f46f8b64cd2913e738202314ae89c1690650cda5b91cb7a31a30ddc9b5bb32a');
const corpus = input.trim().split('\n').map(line=>JSON.parse(line));
assert.equal(corpus.length,limit);
const imageId=embedded ? 'isolated-local-runtime' :
  execFileSync('docker',['image','inspect','--format','{{.Id}}',image],{encoding:'utf8'}).trim();
const source = path=>pathToFileURL(resolve(here,path)).href;
const marker = /\[\[CRITERION_PII_[0-9a-f]{32}_([A-Z0-9_]+)_\d+\]\]/g;
// Independent [start, end, role] expectations for the fixed, single-turn
// negatives. Only the numbers may be masked, never their labels or units.
const business = new Map([
  ['C176',[[7,17,'QUANTITY']]],
  ['C184',[[15,27,'SKU'],[51,62,'SERIAL']]],
  ['C188',[[31,51,'MARKING']]],
  ['C195',[[22,38,'TECH_SHEET']]],
  ['C199',[[17,25,'PLAN_REF'],[28,36,'PLAN_REF']]],
  ['C206',[[11,25,'LAYOUT_CODE']]],
  ['C262',[[25,39,'INVENTORY']]],
  ['C263',[[16,31,'STATEMENT_REF']]],
  ['C265',[[12,24,'ADVANCE']]],
  ['C266',[[16,23,'PLAN_REF']]],
]);
for(const id of business.keys()) {
  const row=corpus.find(r=>r.id===id);
  assert.ok(row?.messages.length===1 && !row.messages[0].expected.length,id);
}
const detectorURL = 'http://127.0.0.1:8100/analyze';
const config = {
  AI_CONTENT_ENABLED:'true', OPENAI_MODEL:'gpt-4.1', OPENAI_API_KEY:'synthetic-fixture',
  PII_ANALYZER_URL:detectorURL, PII_ANALYZER_TOKEN:'fixture-only-local-analysis-0000000000'
};
process.env.AI_CONTENT_ENABLED='true';
process.env.LOG_LEVEL='error';
// The wrapper returns the original object unchanged. For exact coverage we ask the
// existing restore callback for the lengths of each token in *synthetic* requests.
// It never writes the callback, a map, or private headers to disk.
let observedRestore = null;
const realPrivacy = source('lib/criterion/privacy.ts');
const observerURL = 'audit:observer';
globalThis.observeProtection = protectedRequest=>{observedRestore=protectedRequest.restore;};
registerHooks({
  resolve(specifier,context,next) {
    const found = next(specifier,context);
    if (context.parentURL !== observerURL && found.url === realPrivacy) return {url:observerURL,shortCircuit:true};
    return found;
  },
  load(url,context,next) {
    if(url !== observerURL) return next(url,context);
    const real = JSON.stringify(realPrivacy);
    const code = [
      'import {protectRequest as original} from '+real+';',
      'export * from '+real+';',
      'export async function protectRequest(...args) {',
      ' const result=await original(...args);',
      ' globalThis.observeProtection(result);',
      ' return result;',
      '}'
    ].join('\n');
    return {format:'module',source:code,shortCircuit:true};
  }
});
const {interview,generate} = await import(source('lib/criterion/ai.ts'));
const {renderMetrics} = await import(source('lib/diagnostic-metrics.mjs'));
const {makeContract,EMPTY_MATERIALS} = await import(source('lib/criterion/domain.ts'));
const worker = embedded ?
  spawn('/opt/pii/bin/python',['-u','tests/privacy-corpus-detector.py'],{stdio:['pipe','pipe','inherit']}) :
  spawn('docker',['run','--rm','--pull=never','--network=none','-i','--read-only',
  '--tmpfs','/tmp:rw,noexec,nosuid,size=32m','--user','10001:10001',
  '--mount','type=bind,source='+resolve(here,'tests/privacy-corpus-detector.py')+',target=/app/corpus-detector.py,readonly',
  '--entrypoint','/opt/pii/bin/python',imageId,'-u','/app/corpus-detector.py'],{stdio:['pipe','pipe','inherit']});
const reader=createInterface({input:worker.stdout})[Symbol.asyncIterator]();
async function receive() {
  const part=await reader.next();
  if (part.done) throw Error('Detector worker stopped');
  return JSON.parse(part.value);
}
const normalize = text=>{
  const plain=text.replace(marker,' ');
  const decoded=plain.replace(/(?:%[0-9a-f]{2})+/gi,part=>{
    try{return decodeURIComponent(part);}catch{return part;}
  });
  return decoded.normalize('NFKC').toLowerCase().replace(/[^\p{L}\d]/gu,'');
};
function coverage(original, masked) {
  assert.equal(typeof observedRestore,'function','the test observer could not inspect the real token boundaries');
  const spans=[];
  let sourceOffset=0, maskedOffset=0;
  for (const match of masked.matchAll(marker)) {
    const literal=masked.slice(maskedOffset,match.index);
    assert.equal(original.slice(sourceOffset,sourceOffset+literal.length),literal,'unexpected change in retained message');
    sourceOffset+=literal.length;
    const secret=observedRestore(match[0]);
    assert.ok(secret.length>0);
    assert.equal(original.slice(sourceOffset,sourceOffset+secret.length),secret,'mask maps to wrong source range');
    spans.push({start:sourceOffset,end:sourceOffset+secret.length,type:match[1]});
    sourceOffset+=secret.length;
    maskedOffset=match.index+match[0].length;
  }
  assert.equal(original.slice(sourceOffset),masked.slice(maskedOffset),'outbound text transformed unexpectedly');
  return spans;
}
const results=[];
let current, calls, operation, totalDetector=0, totalProvider=0;
const originalFetch=globalThis.fetch;
globalThis.fetch=async (url, options)=>{
  if(String(url)===detectorURL) {
    worker.stdin.write(options.body+'\n');
    totalDetector++;
    return Response.json((await receive()).result);
  }
  assert.equal(String(url),'https://api.openai.com/v1/chat/completions');
  assert.equal(options.method,'POST');
  const raw=typeof options.body==='string'?options.body:Buffer.from(options.body).toString('utf8');
  const body=JSON.parse(raw);
  // Deliberately contaminate the *mock's copy* in a separate, networkless
  // negative run. It must fail specifically because a marked value is visible.
  if(control) body.syntheticControl=current.messages[0].text;
  const data=JSON.parse(body.messages[1].content);
  const texts=data.messages.filter(m=>m.role==='user').map(m=>m.text);
  assert.equal(texts.length,current.messages.length);
  const phase=operation==='interview'?'interview':(data.candidateDraft?'audit':'draft');
  const residual=[];
  const normalized=normalize(JSON.stringify({...body,messages:[body.messages[0],data]}));
  let replacements=0;
  const negative=current.messages.every(m=>!m.expected.length);
  let unexpectedMask=false, missingMask=false;
  function inspectMasks(spans) {
    const result=compareMasks(spans,business.get(current.id));
    unexpectedMask ||= result.unexpected;
    missingMask ||= result.missing;
  }
  // No positive fixture contains a business number. Check the entire request,
  // including repeated values in the draft submitted for the second pass.
  let misclassified=!negative && [...raw.matchAll(marker)].some(m=>m[1].startsWith('TERM_'));
  for (const [index,{text,expected}] of current.messages.entries()) {
    const spans=coverage(text,texts[index]);
    replacements+=spans.length;
    if(negative) inspectMasks(spans);
    for(const entity of expected) {
      const {category,start,end}=entity;
      const hit=spans.filter(s=>s.end>start && s.start<end);
      const visible=Array.from({length:end-start},(_,i)=>start+i)
        .filter(i=>!hit.some(s=>s.start<=i && i<s.end)).map(i=>text[i]).join('');
      const gold=text.slice(start,end);
      const key=normalize(gold);
      const copied=key.length>=8 && normalized.includes(key);
      if(/[\p{L}\d]/u.test(visible) || copied) residual.push({index,category,start,end,
        whole:hit.length===0 || copied, copied,visibleUnits:visible.length});
    }
  }
  if(negative && phase==='audit') {
    const original=current.messages.map(m=>m.text).join('\n');
    const spans=coverage(original,data.candidateDraft.sections[0].content);
    inspectMasks(spans);
  }
  // Verify that a correctly masked number was not copied into another field.
  const plaintextCopy=business.get(current.id)?.some(([start,end])=>{
    const number=current.messages[0].text.slice(start,end);
    return raw.replace(marker,' ').includes(number);
  }) ?? false;
  misclassified ||= unexpectedMask || missingMask;
  calls.push({phase,replacements,residual,misclassified,unexpectedMask,missingMask,plaintextCopy});
  totalProvider++;
  observedRestore=null;
  const joined=texts.join('\n');
  const reply=data.expectedSections
    ? {sections:data.expectedSections.map((s,i)=>i===0?{...s,content:joined}:s),issues:[]}
    : {reply:joined,facts:{},ready:false};
  return Response.json({choices:[{message:{content:JSON.stringify(reply)},finish_reason:'stop'}]});
};
const privacyCode='PII_RESIDUAL_DETECTED';
async function attempt(name, request, expectedText) {
  operation=name;
  const start=calls.length;
  try {
    const answer=await request();
    assert.equal(calls.length-start,name==='interview'?1:2);
    const restored=name==='interview'?answer.reply:answer.sections[0].content;
    return {blocked:false,restored:restored===expectedText};
  } catch(error) {
    if(error.code!==privacyCode) throw error;
    const completed=calls.length-start;
    assert.ok(completed===0||(name==='generate' && completed===1 && calls.at(-1).phase==='draft'),
      'a residual rejection must precede its own transport');
    return {blocked:true,phase:name==='interview'?'interview':completed===0?'draft':'audit'};
  } finally {observedRestore=null;}
}
function counts(rows,category) {
  const found=e=>!category || e.category===category;
  const leaks=row=>row.calls.some(c=>c.residual.some(found));
  const blocked=row=>row.interview.blocked||row.generate.blocked;
  return {cases:rows.length,blocked:rows.filter(blocked).length,
    fullyBlocked:rows.filter(r=>!r.calls.length).length,requests:rows.reduce((n,r)=>n+r.calls.length,0),
    leakedCases:rows.filter(leaks).length,
    leakedRequests:rows.reduce((n,r)=>n+r.calls.filter(c=>c.residual.some(found)).length,0),
    wholeCases:rows.filter(r=>r.calls.some(c=>c.residual.some(e=>found(e)&&e.whole))).length,
    restoreMismatch:rows.filter(r=>r.interview.restored===false || r.generate.restored===false).length,
    blockedIds:rows.filter(blocked).map(r=>r.id),leakedIds:rows.filter(leaks).map(r=>r.id)};
}
try {
  const meta=await receive();
  const actual=readFileSync(resolve(here,'services/pii/detector.py'),'utf8').replaceAll('\r\n','\n');
  assert.equal(meta.detectorSha256,sha256(actual),'rebuild the runtime image after editing Python');
  const template=['Заявление','Порядок','Подписи'].map((title,i)=>({id:'audit'+i,title,content:'Заполнить'}));
  for (const row of control ? corpus.slice(0,1) : corpus) {
    current=row;
    calls=[];
    const doc=makeContract(row.kind,'ai');
    for (const {text} of row.messages) doc.messages.push({role:'user',text,id:'fixture',at:'2026-01-01'});
    const original=row.messages.map(m=>m.text).join('\n');
    const reply=await attempt('interview',()=>interview(config,doc,EMPTY_MATERIALS),original);
    const draft=await attempt('generate',()=>generate(config,doc,{...EMPTY_MATERIALS,
      template:JSON.stringify(template),prompt:'Сохранить данные.'}),original);
    const categories=[...new Set(row.messages.flatMap(m=>m.expected.map(e=>e.category)))];
    results.push({id:row.id,split:row.split,input:row.input,turns:row.turns,categories,interview:reply,generate:draft,calls});
    if(results.length%50===0) console.log(results.length,'of',corpus.length);
  }
  if(control) {
    if(totalProvider===3 && counts(results).wholeCases===1) {
      console.error('SYNTHETIC_LEAK_REJECTED');
      process.exitCode=42;
    } else {
      throw new Error('Privacy control was not detected');
    }
  } else {
    const categories=[...new Set(results.flatMap(r=>r.categories))].sort();
    const misclassified=results.filter(r=>r.calls.some(c=>c.misclassified) ||
      r.calls.map(c=>c.phase).join(',')!=='interview,draft,audit');
    // Count each verified source span once, not once per request or draft copy.
    const verified=results.filter(r=>business.has(r.id) && !misclassified.includes(r) &&
      !r.calls.some(c=>c.plaintextCopy) && r.interview.restored && r.generate.restored);
    const maskCounts={
      // Same raw measure as the original falsePositiveCases, including intentional protection.
      maskedNegativeCases:results.filter(r=>!r.categories.length && r.calls.some(c=>c.replacements>0)).length,
      unexpectedMaskCases:results.filter(r=>r.calls.some(c=>c.unexpectedMask)).length,
      missingMaskCases:results.filter(r=>r.calls.some(c=>c.missingMask)).length,
      plaintextCopyCases:results.filter(r=>r.calls.some(c=>c.plaintextCopy)).length,
      businessCases:verified.length,businessSpans:verified.reduce((n,r)=>n+r.calls[0].replacements,0),
      misclassifiedCases:misclassified.length,
    };
    const summary={image,imageId,detector:meta,corpusSha256:sha256(input),totalDetector,totalProvider,
      all:counts(results),sensitive:counts(results.filter(r=>r.categories.length)),
      negative:counts(results.filter(r=>!r.categories.length)),
      ...maskCounts,misclassifiedIds:misclassified.map(r=>r.id),
      multi:counts(results.filter(r=>r.turns==='multi')),
      control:counts(results.filter(r=>r.split==='control' && r.categories.length)),
      byCategory:Object.fromEntries(categories.map(c=>[c,counts(results.filter(r=>r.categories.includes(c)),c)]))};
    writeFileSync(resolve(reports,'corpus-summary.json'),JSON.stringify(summary,null,2)+'\n');
    writeFileSync(resolve(reports,'corpus-requests.jsonl'),results.map(row=>JSON.stringify(row)).join('\n')+'\n');
    console.table(Object.fromEntries(Object.entries({all:summary.all,negative:summary.negative,multi:summary.multi,
      sensitive:summary.sensitive,control:summary.control,...summary.byCategory})
      .map(([k,values])=>[k,Object.fromEntries(Object.entries(values).filter(([,value])=>typeof value==='number'))])));
    const samples = new Set(renderMetrics().split('\n'));
    assert.ok(samples.has('ai_transport_attempts_total '+totalProvider),'transport count mismatch');
    assert.ok(samples.has('pii_egress_decisions_total{decision="approve"} '+totalProvider),'approval count mismatch');
    assert.ok(samples.has('pii_unapproved_attempts_total 0'),'missing approval for a model request');
    console.log({totalDetector,totalProvider,...maskCounts,misclassifiedIds:summary.misclassifiedIds});
    if(summary.all.leakedCases || summary.all.restoreMismatch || summary.negative.blocked ||
      summary.businessCases!==10 || summary.businessSpans!==12 || summary.misclassifiedCases!==0 ||
      summary.maskedNegativeCases!==10 || summary.unexpectedMaskCases || summary.missingMaskCases ||
      summary.plaintextCopyCases || totalProvider!==3*limit || totalDetector!==3*limit)
      process.exitCode=1;
    else console.log('PRIVACY_SUMMARY '+JSON.stringify({cases:limit,requests:totalProvider,
      leaks:summary.all.leakedCases,restorationErrors:summary.all.restoreMismatch,
      ...maskCounts,fixtureHash:summary.corpusSha256,detectorHash:meta.detectorSha256}));
  }
} finally {
  worker.stdin.end();
  globalThis.fetch=originalFetch;
  delete globalThis.observeProtection;
}
