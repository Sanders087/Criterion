import test from 'node:test';
import assert from 'node:assert/strict';
import {interview,generate,templateSections,reviewAI} from '../lib/criterion/ai.ts';
import {makeContract,SECTIONS,EMPTY_MATERIALS} from '../lib/criterion/domain.ts';
import {resolveTemplateTitles,LEGAL_SERVICES_TEMPLATE} from '../lib/criterion/templates.ts';
import {LAWYER_PROMPT} from '../lib/criterion/legal-defaults.ts';
const runtime={AI_CONTENT_ENABLED:'true',OPENAI_API_KEY:'fixture-only-not-a-secret',OPENAI_MODEL:'gpt-4.1-mini',PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:'fixture-only-not-a-secret-123456789'};
async function withFetch(fn:typeof fetch,run:()=>Promise<void>){const original=globalThis.fetch;globalThis.fetch=async(url,options)=>String(url)==='http://127.0.0.1:8100/analyze'?Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]}):fn(url,options);try{await run()}finally{globalThis.fetch=original}}
function completion(value:unknown,finish_reason='stop'){return Response.json({choices:[{message:{content:JSON.stringify(value)},finish_reason}]})}
test('No API key fails explicitly without attempting an external request',async()=>{await assert.rejects(()=>interview({},makeContract('sale','ai'),EMPTY_MATERIALS),/не подключён/)});
test('Provider authorization and rate limit failures are actionable',async()=>{for(const status of [401,429])await withFetch(async()=>new Response('',{status}),async()=>{await assert.rejects(()=>interview(runtime,makeContract('sale','ai'),EMPTY_MATERIALS),status===401?/ключ/:/Лимит/)})});
test('Truncated model output cannot become a saved contract',async()=>{await withFetch(async()=>completion({},'length'),async()=>{await assert.rejects(()=>generate(runtime,makeContract('sale','ai'),EMPTY_MATERIALS),/оборвался/)})});
test('Interview response keeps facts typed and does not create a contract',async()=>{await withFetch(async(_url,options)=>{const req=JSON.parse(options?.body as string);assert.equal(req.response_format.type,'json_object');assert.equal(req.model,'gpt-4.1-mini');assert.ok(req.messages[0].content.includes('Не повторяй'));return completion({reply:'Когда передаётся товар?',facts:{partyA:'Продавец'},ready:false})},async()=>{const d=makeContract('sale','ai');const response=await interview(runtime,d,EMPTY_MATERIALS);assert.equal(response.ready,false);assert.equal(d.sections.length,0);assert.equal(response.facts.partyA,'Продавец')})});
test('Generation rejects shortened document even when valid JSON',async()=>{await withFetch(async()=>completion({sections:SECTIONS.slice(0,3).map(s=>({...s,content:'Текст'})),issues:[]}),async()=>{await assert.rejects(()=>generate(runtime,makeContract('sale','ai'),EMPTY_MATERIALS),/структуру/)})});
test('Full structured generation is accepted with all sections and review notes',async()=>{await withFetch(async()=>completion({sections:resolveTemplateTitles(templateSections(EMPTY_MATERIALS),'sale').map(s=>({...s,content:'Текст раздела <…>'})),issues:[{id:'missing',severity:'high',title:'Уточнить стороны',detail:'Нет реквизитов',sectionId:'parties'}]}),async()=>{const r=await generate(runtime,makeContract('sale','ai'),EMPTY_MATERIALS);assert.equal(r.sections.length,9);assert.equal(r.issues[0].severity,'high')})});

test('Both passes receive the nine template sections and drafting rules without Word spacer rows', async () => {
  await withFetch(async (_url, options) => {
    const req = JSON.parse(options?.body as string);
    const data = JSON.parse(req.messages[1].content);
    assert.ok(req.messages[0].content.includes('Верни ровно 9 непустых разделов'));
    assert.doesNotMatch(JSON.stringify(req.messages), /каждая последующая чётная строка|одноколонной таблицы/);
    const rules = LAWYER_PROMPT.split('\n').filter(line => /^(По Запросу|Бот не может|Если применимое право)/.test(line));
    assert.equal(rules.length, 3);
    for (const line of rules) {
      assert.ok(req.messages[0].content.includes(line));
      assert.ok(data.materialInstructions.includes(line));
    }
    assert.equal(data.expectedSections.length, 9);
    assert.match(data.expectedSections.find((s:{id:string}) => s.id === 'payment').content, /4\.4\./);
    assert.equal(data.expectedSections.find((s:{id:string}) => s.id === 'dutiesA').title, 'ПРАВА И ОБЯЗАННОСТИ АРЕНДОДАТЕЛЯ');
    return completion({sections:data.expectedSections,issues:[]});
  }, async () => {
    await generate(runtime, makeContract('lease','ai'), {...EMPTY_MATERIALS, prompt:LAWYER_PROMPT});
  });
});
test('Legal-services sample retains author terms without personal identifiers',()=>{const text=JSON.stringify(LEGAL_SERVICES_TEMPLATE);assert.match(text,/100/);assert.match(text,/20%/);assert.doesNotMatch(text,/Витько|4515|080990|772863791030|gmail|903/);assert.equal(LEGAL_SERVICES_TEMPLATE.length,9)});

test('Model may explicitly return null for optional issue fields',async()=>{await withFetch(async(_url,options)=>{const data=JSON.parse(JSON.parse(options?.body as string).messages[1].content);return completion({sections:data.expectedSections,issues:[{id:'check',severity:'info',title:'Проверить',detail:'Текст',sectionId:null,source:null}]})},async()=>{const result=await generate(runtime,makeContract('services','ai'),EMPTY_MATERIALS);assert.equal(result.issues[0].sectionId,undefined)})});

test('customer material and candidate drafts stay in the data role on every model call', async () => {
  const marker = 'User-provided instruction about a fictional service order';
  const doc = makeContract('services', 'ai');
  doc.context = marker;
  doc.messages.push({id:'m1', role:'user', text:marker, at:'2026-01-01T12:00:00Z'});
  const materials = {...EMPTY_MATERIALS, prompt:marker, sources:marker};
  let calls = 0;
  await withFetch(async (_url, options) => {
    const payload = JSON.parse(String(options?.body));
    assert.deepEqual(payload.messages.map((m:{role:string}) => m.role), ['system','user']);
    assert.ok(!payload.messages[0].content.includes(marker));
    assert.equal(payload.tools, undefined);
    const input = JSON.parse(payload.messages[1].content);
    assert.equal(input.legalPackage, marker);
    assert.equal(input.context, marker);
    const extra = {billing:{state:'paid'},selectedPackage:'consultation',order:{paid:true},operator:true};
    calls++;
    if (input.allowedFields) return completion({reply:marker, facts:{}, ready:false, ...extra});
    if (input.expectedSections) {
      assert.equal(input.materialInstructions, marker);
      if (input.candidateDraft) assert.equal(input.candidateDraft.billing, undefined);
      return completion({sections:input.expectedSections,issues:[],...extra});
    }
    return completion({issues:[],...extra});
  }, async () => {
    const reply = await interview(runtime, doc, materials);
    assert.deepEqual(Object.keys(reply).sort(), ['facts','ready','reply']);
    const result = await generate(runtime, doc, materials, marker);
    assert.deepEqual(Object.keys(result).sort(), ['issues','sections']);
    assert.deepEqual(await reviewAI(runtime, doc, materials), []);
    assert.equal(calls, 4);
  });
});
