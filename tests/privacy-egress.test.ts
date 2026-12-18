import assert from 'node:assert/strict';
import test from 'node:test';
import { interview,generate,reviewAI } from '../lib/criterion/ai.ts';
import { makeContract,EMPTY_MATERIALS } from '../lib/criterion/domain.ts';
import { PrivacyError } from '../lib/criterion/privacy.ts';
import { checkSerializedRequest } from '../lib/server/ai-egress.ts';

const config = { AI_CONTENT_ENABLED:'true', OPENAI_API_KEY:'synthetic-secret',
  PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:'fixture-only-local-analysis-0000000000' };
const empty = () => Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]});
const rejected = (err:unknown) => err instanceof PrivacyError && err.code==='PII_RESIDUAL_DETECTED';

test('Final serialization checks nested property names and escaped strings',()=>{
  const raw = (data:unknown) => JSON.stringify({messages:[{role:'system',content:'Составить'},
    {role:'user',content:JSON.stringify(data)}]});
  assert.throws(()=>checkSerializedRequest(raw({facts:{'hidden@example.test':'value'}})),rejected);
  assert.throws(()=>checkSerializedRequest(raw({context:'hidden\\u0040example.test'})),rejected);
  assert.doesNotThrow(()=>checkSerializedRequest(raw({context:'Договор с 01.03.2027 по 31.03.2027. Аванс 25%.'})));
});

test('A handover date is allowed only after a protected personal reply and an exact assistant question', () => {
  const hidden = '[[CRITERION_PII_' + 'a'.repeat(32) + '_CONTEXT_1]]';
  const check = (answer: string, previous = hidden, role = 'assistant', question = 'Когда передаётся квартира?') =>
    checkSerializedRequest(JSON.stringify({messages:[{role:'system',content:'Составить'},
      {role:'user',content:JSON.stringify({messages:[
        {role:'assistant',text:'Назовите дату рождения нанимателя.'},
        {role:'user',text:previous}, {role,text:question}, {role:'user',text:answer},
      ]})}]}));
  assert.doesNotThrow(() => check('21.11.2027.'));
  assert.throws(() => check('21.11.2027.', 'Уточню'), rejected);
  assert.throws(() => check('21.11.2027.', hidden, 'user'), rejected);
  assert.throws(() => check('21.11.2027.', '17.11.1993.'), rejected);
  assert.throws(() => check('21.11.2027.', hidden, 'assistant', 'Дата выдачи?'), rejected);
  assert.throws(() => check('123456'), rejected);
  assert.throws(() => check('Телефон: +7 000 111-22-33'), rejected);
});

test('Equipment labels do not disable independent checks of adjacent values',()=>{
  const check=(text:string)=>checkSerializedRequest(JSON.stringify({messages:[{role:'system',content:'Составить'},
    {role:'user',content:JSON.stringify({context:text})}]}));
  const product='Паспорт изделия № 827166 выдан 14.07.2026.';
  assert.doesNotThrow(()=>check(product));
  for(const text of ['Паспорт заказчика выдан 11.05.2024.', 'Паспорт 00 04 115568', 'ИНН 000001111117',
    'Артикул 000000000003', 'Серия паспорта 0083', 'СНИЛС 000-420-113 70', 'телефон +7 (000) 111-22-33']) {
    assert.throws(()=>check(product+' '+text),rejected);
    assert.throws(()=>check(text+' '+product),rejected);
  }
});

test('Empty and partial detector responses cannot forward recognizable residuals, even in keys and sources', async t=>{
  let providers=0;
  const logs:string[]=[];
  t.mock.method(console,'error',(line:string)=>logs.push(line));
  t.mock.method(console,'log',(line:string)=>logs.push(line));
  t.mock.method(globalThis,'fetch',async (url:URL,options:RequestInit)=>{
    if (String(url)!==config.PII_ANALYZER_URL) { providers++; throw new Error('unexpected provider'); }
    const {texts}=JSON.parse(String(options.body)) as {texts:string[]};
    const series=texts.indexOf('Паспорт: 8401 № 998112');
    if(series>=0) return Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',
      spans:[{textIndex:series,start:9,end:13,entityType:'PASSPORT'}]});
    const textIndex=texts.indexOf('Иванов, lost-893@example.test');
    return textIndex<0 ? empty() : Response.json({profile:'ru-contract-v2',offsetUnit:'utf16',
      spans:[{textIndex,start:0,end:6,entityType:'PERSON'}]});
  });
  const doc=makeContract('sale','ai');
  for (const text of ['Паспорт: 0000 № 000000', 'Паспорт: 00\u200b12 111999', 'Телефон +7 (000) 000-00-11',
    'Иванов, lost-893@example.test', 'lost-893%2540example.test', 'VIN ZZZTEST000X123456',
    'Дата рождения: 01.09.1988', '0000 0000 0000 1112', 'ИНН 000001111117','Паспорт: 8401 № 998112']) {
    await assert.rejects(interview(config,{...doc,context:text},EMPTY_MATERIALS),rejected);
  }
  await assert.rejects(interview(config,doc,{...EMPTY_MATERIALS,sources:'lost-893@example.test'}),rejected);
  await assert.rejects(reviewAI(config,{...doc,sections:[{id:'lost-893@example.test',title:'Тест',content:'Тест'}]},EMPTY_MATERIALS),rejected);
  await assert.rejects(generate(config,doc,EMPTY_MATERIALS,'Паспорт 00 04 115568'),rejected);
  const messages = ['Номер паспорта?', '129076'].map((text,index) =>
    ({text,role:index?'user' as const:'assistant' as const,at:'',id:String(index)}));
  await assert.rejects(interview(config,{...doc,messages},EMPTY_MATERIALS),rejected);
  assert.equal(providers,0);
  assert.ok(logs.some(line=>line.includes('PII_RESIDUAL_DETECTED')));
  assert.ok(logs.every(line=>!line.includes('lost-893')&&!line.includes('129076')&&!line.includes(config.OPENAI_API_KEY)));
});

test('Unexpected identity data in a candidate draft stops the second transport',async t=>{
  let providers=0;
  t.mock.method(globalThis,'fetch',async (url:URL,options:RequestInit)=>{
    if(String(url)===config.PII_ANALYZER_URL) return empty();
    providers++;
    assert.equal(options.redirect,'error');
    const data=JSON.parse(JSON.parse(String(options.body)).messages[1].content);
    const sections=data.expectedSections.map((s:object)=>({...s,content:'lost-893@example.test'}));
    return Response.json({choices:[{message:{content:JSON.stringify({sections,issues:[]})}}]});
  });
  const doc=makeContract('services','ai');
  await assert.rejects(generate(config,doc,EMPTY_MATERIALS),rejected);
  assert.equal(providers,1);
  assert.equal(doc.sections.length,0);
});

test('Revocation during a detector request and unexpected model names stop the provider',async t=>{
  let calls=0;
  const runtime={...config};
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    calls++;
    assert.equal(String(url),config.PII_ANALYZER_URL);
    runtime.AI_CONTENT_ENABLED='false';
    return empty();
  });
  const doc=makeContract('services','ai');
  await assert.rejects(interview(runtime,doc,EMPTY_MATERIALS),{code:'AI_CONTENT_PAUSED'});
  await assert.rejects(interview({...config,OPENAI_MODEL:'unapproved-model'},doc,EMPTY_MATERIALS),{code:'AI_CONFIG_INVALID'});
  assert.equal(calls,1);
});
