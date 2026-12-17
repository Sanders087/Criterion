import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnostic } from '../lib/diagnostics.mjs';
import { renderMetrics } from '../lib/diagnostic-metrics.mjs';
import { runRequestContext } from '../lib/request-context.mjs';
import { protectRequest, type Detection } from '../lib/criterion/privacy.ts';
import { testPrivacySample } from '../lib/criterion/privacy-sample.ts';
import { generate, interview } from '../lib/criterion/ai.ts';
import { EMPTY_MATERIALS, makeContract } from '../lib/criterion/domain.ts';

const secret = 'private-metric-marker@example.test';
const approve = () => diagnostic('pii.stage_completed',{stage:'egress_validation',durationMs:1});
const send = () => diagnostic('ai.request_started',{stage:'ai_processing',model:'gpt-4.1'});
test('Metrics collector failure does not bypass the last check or change successful masking',async t=>{
  const registry=Reflect.get(globalThis,Symbol.for('criterion.monitoring.metrics.v1'));
  t.mock.method(registry,'get',()=>{throw Error('offline');});
  for(const name of ['log','warn','error'] as const) t.mock.method(console,name,()=>{});
  const config={AI_CONTENT_ENABLED:'true',OPENAI_API_KEY:'synthetic-only',
    PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:'x'.repeat(32)};
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url:URL)=>{
    assert.equal(String(url),config.PII_ANALYZER_URL);
    calls++;
    return Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]});
  });
  const doc=makeContract('sale','ai');
  await assert.rejects(interview(config,{...doc,context:secret},EMPTY_MATERIALS),{code:'PII_RESIDUAL_DETECTED'});
  assert.equal(calls,1);
  const input={instruction:'',data:secret};
  const masked=await protectRequest(input,async texts=>({profile:'ru-contract-v2',offsetUnit:'utf16',
    spans:[{textIndex:texts.indexOf(secret),entityType:'EMAIL',start:0,end:secret.length}]}));
  assert.ok(!JSON.stringify(masked.payload).includes(secret));
  assert.deepEqual(masked.restore(masked.payload),input);
});

const observations = () => renderMetrics().split('\n');
const count = (name:string) => Number(observations().find(line=>line.startsWith(name+' '))?.split(' ').at(-1) ?? 0);

test('Each model pass needs a fresh matching approval even with disabled info logs',async t=>{
  const level=process.env.LOG_LEVEL;
  t.after(()=>{if(level===undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL=level;});
  process.env.LOG_LEVEL='error';
  const errors:string[]=[];
  t.mock.method(console,'error',(line:string)=>errors.push(line));
  const before=count('ai_transport_attempts_total');
  runRequestContext('/api/documents/[id]',()=>{
    for(let i=0;i<2;i++){ approve(); send(); }
    diagnostic('pii.stage_failed',{stage:'egress_validation',errorCode:'PII_RESIDUAL_DETECTED',durationMs:3});
    diagnostic('pii.stage_failed',{stage:'egress_validation',errorCode:'PII_INPUT_LIMIT',durationMs:4});
  });
  assert.equal(count('pii_egress_decisions_total{decision="approve"}'),2);
  assert.equal(count('pii_egress_decisions_total{decision="block"}'),1);
  assert.equal(count('pii_egress_decisions_total{decision="error"}'),1);
  assert.equal(count('ai_transport_attempts_total')-before,2);
  assert.equal(count('pii_unapproved_attempts_total'),0);
  await runRequestContext('/api/documents/[id]',async()=>{
    approve();
    runRequestContext('/api/documents/[id]',send); // another context
    send();
    send(); // reused
    approve();
    await Promise.resolve();
    send(); // expired
  });
  assert.equal(count('pii_unapproved_attempts_total'),3);
  assert.equal(errors.filter(line=>JSON.parse(line).event==='pii.unapproved_attempt').length,3);
  t.mock.method(console,'error',()=>{throw Error('log sink offline');});
  assert.doesNotThrow(send);
  assert.equal(count('pii_unapproved_attempts_total'),4);
});

test('Coverage distinguishes detector output, expansion, merging and actual substitutions without raw labels',async t=>{
  const logs:string[]=[];
  for(const name of ['log','warn','error'] as const) t.mock.method(console,name,(s:string)=>logs.push(s));
  const request = {instruction:'rules',data:{allowedFields:[],facts:{partyA:secret},context:secret}};
  const protectedRequest=await protectRequest(request,async texts=>({
    profile:'ru-contract-v2',offsetUnit:'utf16',spans:[
      {textIndex:texts.indexOf(secret),start:0,end:10,entityType:'PERSON'},
      {textIndex:texts.indexOf(secret),start:5,end:15,entityType:'EMAIL'},
    ],
  }));
  assert.deepEqual(protectedRequest.restore(protectedRequest.payload),request);
  const summary=logs.map(line=>JSON.parse(line)).find(e=>e.event==='pii.mask_summary');
  assert.equal(summary.flow,'interview');
  assert.equal(summary.entityCount,2);
  assert.equal(summary.expandedCount,2);
  assert.equal(summary.candidateCount,4);
  assert.equal(summary.replacementCount,2);
  assert.equal(summary.protectedCount,1);
  assert.equal(count('pii_mask_items_total{kind="replacementCount",flow="interview",profile="ru-contract-v2"}'),2);
  assert.equal(count('pii_actions_total{flow="interview",size="0-1Ki"}'),1);
  diagnostic('pii.mask_summary',{textCount:secret,flow:secret,entityType:secret,detectorProfile:secret,headers:secret});
  diagnostic('pii.stage_failed',{stage:'detector_request',upstreamStatus:503,errorCode:'PII_HTTP_ERROR',durationMs:6000,raw:secret});
  assert.equal(count('pii_detector_unavailable_total'),1);
  assert.equal(count('pii_stage_duration_seconds_bucket{stage="detector_request",result="failure",le="5"}'),0);
  assert.equal(count('pii_stage_duration_seconds_bucket{stage="detector_request",result="failure",le="10"}'),1);
  await assert.rejects(protectRequest(request,async()=>({profile:secret,offsetUnit:'utf16',spans:[]} as unknown as Detection)),
    {code:'PII_PROFILE_MISMATCH'});
  assert.equal(count('pii_profile_mismatches_total'),1);
  assert.ok(!logs.join('').includes(secret));
  assert.doesNotMatch(renderMetrics(),/private-metric-marker|token|requestId|operationId|CRITERION_PII/);
});

test('Synthetic sample failure and detector exceptions produce only bounded events and metrics',async t=>{
  const logs:string[]=[];
  for(const name of ['log','error'] as const) t.mock.method(console,name,(s:string)=>logs.push(s));
  const config={PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:'fixture-token-not-for-logging-1234567'};
  let fails=false;
  t.mock.method(globalThis,'fetch',async()=>{
    if(fails) throw Error(secret);
    return Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]});
  });
  assert.equal((await testPrivacySample(config)).masked,false);
  fails=true;
  await assert.rejects(testPrivacySample(config));
  assert.equal(count('pii_sample_failures_total'),2);
  assert.equal(count('pii_samples_total{result="failed"}'),2);
  for(const marker of [secret,'quality@example.test',config.PII_ANALYZER_TOKEN]){
    assert.ok(!(logs.join('')+renderMetrics()).includes(marker));
  }
});

test('Both draft passes have matching transport attempts and a residual rejection has none',async t=>{
  const config={AI_CONTENT_ENABLED:'true',OPENAI_API_KEY:'synthetic-local-only',
    PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:'fixture-token-not-for-logging-1234567'};
  const logs:string[]=[];
  for (const name of ['log','error'] as const) t.mock.method(console,name,(s:string)=>logs.push(s));
  let observed=0;
  t.mock.method(globalThis,'fetch',async (url:URL,options:RequestInit)=>{
    if(String(url)===config.PII_ANALYZER_URL) return Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]});
    observed++;
    const data=JSON.parse(JSON.parse(String(options.body)).messages[1].content);
    const answer={sections:data.expectedSections,issues:[]};
    return Response.json({choices:[{message:{content:JSON.stringify(answer)},finish_reason:'stop'}]});
  });
  const permit='pii_egress_decisions_total{decision="approve"}';
  const blocked='pii_egress_decisions_total{decision="block"}';
  const grants=count(permit), refusals=count(blocked), sent=count('ai_transport_attempts_total');
  const anomalies=count('pii_unapproved_attempts_total');
  const doc=makeContract('sale','ai');
  await runRequestContext('/api/documents/[id]',async()=>{
    await generate(config,doc,EMPTY_MATERIALS);
    await assert.rejects(interview(config,{...doc,context:secret},EMPTY_MATERIALS),{code:'PII_RESIDUAL_DETECTED'});
  });
  assert.equal(observed,2);
  assert.equal(count(permit)-grants,observed);
  assert.equal(count('ai_transport_attempts_total')-sent,observed);
  assert.equal(count(blocked)-refusals,1);
  assert.equal(count('pii_unapproved_attempts_total'),anomalies);
  assert.ok(logs.some(line=>line.includes('"flow":"draft"')));
  assert.ok(logs.some(line=>line.includes('"flow":"audit"')));
  assert.ok(!logs.join('').includes(secret));
});
