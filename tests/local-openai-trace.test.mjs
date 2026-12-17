import test from 'node:test';
import assert from 'node:assert/strict';
import { localConfig, localArgs, template, traceLaunch } from '../scripts/ai-local.mjs';
import { tracedFetch } from './local-openai-trace.mjs';

const endpoint='https://api.openai.com/v1/chat/completions';
const marker='[[CRITERION_PII_'+'b'.repeat(32)+'_PERSON_1]]';
const key='sk-'+'synthetic-'.repeat(4);
const request=text=>({
  method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
  body:JSON.stringify({model:'gpt-4.1',messages:[{role:'system',content:'Тест'},
    {role:'user',content:JSON.stringify({messages:[{role:'user',text}],allowedFields:[]})}],
    response_format:{type:'json_object'},max_completion_tokens:12000}),
});

test('Only explicit local trace mounts the observer. The automated test has no published port',()=>{
  const vars=localConfig(template);
  assert.ok(!localArgs(vars).includes('--import'));
  const manual=traceLaunch(vars);
  assert.equal(manual.vars.AUTH_PUBLIC_URL,'http://localhost:3101');
  assert.equal(vars.AUTH_PUBLIC_URL,'http://localhost:3100');
  assert.ok(manual.args.includes('127.0.0.1:3101:3000'));
  assert.ok(manual.args.includes('--import'));
  assert.ok(!manual.args.join(' ').includes('office.json'));
  const fixture=traceLaunch(vars,'criterion-ai-check-aabbcc001122');
  assert.ok(!fixture.args.includes('--publish'));
  assert.ok(fixture.args.join(' ').includes('office.json,readonly'));
  assert.throws(()=>traceLaunch(vars,'criterion'));
});

test('Local trace records exact UTF-8 bytes only at the model transport and keeps secrets out',async()=>{
  const logs=[],files=new Map();
  const options=request('💡 '+marker+'\nЦена 48 000 рублей');
  let observed=0;
  const send=tracedFetch(async input=>{
    if(typeof input==='string')return Response.json({status:'ready'});
    observed++;
    assert.equal(input.headers.get('authorization'),'Bearer '+key);
    assert.equal(await input.text(),options.body);
    return Response.json({choices:[{message:{content:JSON.stringify({reply:marker})},finish_reason:'stop'}],
      usage:{prompt_tokens:120,completion_tokens:10},model:'gpt-4.1'});
  },{secrets:[key],expected:['Ландышева'],log:l=>logs.push(l),record:(k,v)=>files.set(k,v),maxCalls:1});
  await send('http://127.0.0.1:8100/analyze',{method:'POST',body:'Ландышева'});
  assert.equal(logs.length,0);
  for(const bad of [request('Ландышева '+marker),request(key),{...options,redirect:'follow'}]) {
    await assert.rejects(send(endpoint,bad));
  }
  assert.equal(logs.length,0);
  assert.equal(observed,0);
  const res=await send(endpoint,options);
  assert.equal((await res.json()).choices[0].message.content,files.get('01.response.json'));
  assert.equal(files.get('01.request.json'),options.body);
  assert.equal(logs[0],'[Criterion OpenAI 01 interview] '+options.body);
  assert.equal(JSON.parse(files.get('01.meta.json')).bytes,Buffer.byteLength(options.body));
  assert.doesNotMatch([...logs,...files.values()].join(''),/Ландышева|sk-synthetic|Bearer|authorization/i);
  await assert.rejects(send(endpoint,options));
  assert.equal(observed,1);
});

test('An upstream error body is never written to the trace',async()=>{
  const out=[];
  const send=tracedFetch(async()=>Response.json({error:{message:key,code:'invalid_api_key'}},{status:401}),
    {log:s=>out.push(s),record:(_,s)=>out.push(s)});
  assert.equal((await send(endpoint,request(marker))).status,401);
  assert.ok(!out.join('').includes(key));
  assert.ok(out.join('').includes('invalid_api_key'));
});
