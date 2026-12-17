import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestApp, createFetchMock } from './node-app.mjs';

const mock=createFetchMock();
const email='quality@example.test';
mock.get('http://127.0.0.1:8100').intercept({path:'/analyze',method:'POST'}).reply(200,req=>{
  const {texts}=JSON.parse(req.body);
  const spans=texts.flatMap((s,textIndex)=>{
    const start=s.indexOf(email);
    return start<0?[]:[{textIndex,start,end:start+email.length,entityType:'EMAIL'}];
  });
  return JSON.stringify({profile:'ru-contract-v2',offsetUnit:'utf16',spans});
}).persist();
let modelCalls=0;
mock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,req=>{
  const data=JSON.parse(JSON.parse(req.body).messages[1].content);
  const sections=data.expectedSections.map(s=>({...s,content:s.id==='parties' && data.facts.partyA
    ? data.facts.partyA+' / '+data.facts.partyB : '48 000 рублей, 30 календарных дней.'}));
  modelCalls++;
  return JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({sections,issues:[]})}}]});
}).persist();
const app=await createTestApp({fetchMock:mock,bindings:{CRITERION_ADMIN_IDS:'admin',CRITERION_SUPPORT_IDS:'support',
  OPENAI_API_KEY:'synthetic',PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:'synthetic-detector-credential-123456789'}});
try {
  const db=app.database(), tokens={admin:'a',support:'b',client:'c'};
  for(const [id,char] of Object.entries(tokens)){
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(id,id+'@example.test','test','test','test',Date.now()).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
      .bind(createHash('sha256').update(char.repeat(64)).digest('hex'),id,Date.now()+3600000).run();
  }
  async function req(path,method='GET',body,user='admin',origin='https://criterion.test'){
    const headers={'content-type':'application/json',Origin:origin};
    if(tokens[user])headers.cookie='__Host-criterion_session='+tokens[user].repeat(64);
    return app.dispatchFetch('https://criterion.test'+path,{method,headers,redirect:'manual',body:body&&JSON.stringify(body)});
  }
  async function read(response,expected=200){
    const r=await response, body=await r.json();assert.equal(r.status,expected,JSON.stringify(body));return body;
  }
  const guest=await req('/admin','GET',undefined,'guest');
  assert.equal(guest.status,307);assert.match(guest.headers.get('location'),/\/auth\?return_to=%2Fadmin/i);
  const url='/api/admin/templates';
  for(const [role,status] of [['guest',401],['client',403],['support',403]])await read(req(url,'GET',undefined,role),status);
  const root=await read(req(url));
  assert.equal(root.active,0);assert.ok(root.sections.length>=3);
  const sections=['parties','subject','price'].map((id,i)=>({id,title:'Раздел '+(i+1),content:'Тестовый пункт '+i}));
  const publish=(expected,rows=sections)=>({kind:'services',expected,sections:rows});
  await read(req(url,'PUT',publish(0),'admin','https://other.example.test'),403);
  await read(req(url,'PUT',publish(0,[sections[0],sections[0],sections[2]])),400);
  const create=()=>read(req('/api/documents','POST',{kind:'services',mode:'ai'},'client'),201);
  const old=await create();assert.equal(old.templateVersion,0);
  // A legacy document without the new property must keep its original template.
  db.prepare("UPDATE documents SET body=json_remove(body,'$.templateVersion') WHERE id=?").bind(old.id).run();
  const concurrent=await Promise.all([req(url,'PUT',publish(0)),req(url,'PUT',publish(0))]);
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
  const first=await create();assert.equal(first.templateVersion,1);
  const revised=sections.map((s,i)=>i===0?{...s,title:'Новая редакция'}:s);
  const second=await read(req(url,'PUT',publish(1,revised)));assert.equal(second.active,2);
  assert.deepEqual((await read(req(url+'?kind=services&version=1'))).sections,sections);
  assert.equal((await read(req(url+'?kind=sale'))).active,0);
  await read(req(url+'?kind=services&version=125'),404);
  async function generated(doc){
    await read(req('/api/documents/'+doc.id,'PATCH',{action:'generate',revision:doc.revision},'client'));
    return JSON.parse(db.prepare('SELECT body FROM documents WHERE id=?').bind(doc.id).first().body);
  }
  assert.equal((await generated(old)).sections.length,root.sections.length);
  assert.deepEqual((await generated(first)).sections.map(s=>s.title),sections.map(s=>s.title));
  const latest=await create();assert.equal((await generated(latest)).sections[0].title,revised[0].title);
  const privateDoc=await create(),personal=sections.map(s=>({...s,title:'Личный '+s.title}));
  db.prepare('INSERT INTO materials(owner,body,updated_at) VALUES(?,?,?)')
    .bind('client',JSON.stringify({prompt:'',template:JSON.stringify(personal),sources:''}),new Date().toISOString()).run();
  assert.equal((await generated(privateDoc)).sections[0].title,personal[0].title);
  const privacy=await read(req(url,'POST',{action:'pii'}));assert.deepEqual(privacy,{masked:true,amountPreserved:true,restored:true});
  const earlier=modelCalls, sample=await read(req(url,'POST',{action:'generate',kind:'services',sections}));
  assert.equal(sample.sections[0].content,'Тестовая сторона А / Тестовая сторона Б');
  assert.equal(modelCalls-earlier,2);assert.equal(sample.priceFound,true);assert.equal(sample.termFound,true);
  for(const tab of ['overview','health','history','templates']){
    const r=await req('/admin?tab='+tab);assert.equal(r.status,200,tab);assert.equal(r.headers.get("x-frame-options"),"DENY");assert.ok((await r.text()).includes('Панель управления'));
  }
  const actions=db.prepare('SELECT action FROM admin_events ORDER BY created_at,id').all().results.map(r=>r.action);
  assert.equal(actions.filter(a=>a==='template.publish').length,2);assert.ok(actions.includes('quality.pii')&&actions.includes('quality.generate'));
  console.log('Admin panel passed: permissions, template history, concurrent publication, legacy and personal contracts, synthetic generation, privacy and audit.');
} finally {await app.dispose();}
