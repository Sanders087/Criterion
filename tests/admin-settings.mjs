import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createTestApp} from './node-app.mjs';
import {demoContract} from '../lib/criterion/domain.ts';

const origin='https://criterion.test';
const bindings={
  CRITERION_REVIEWER_ID:'root',CRITERION_ADMIN_IDS:'root',CRITERION_SUPPORT_IDS:'desk',CRITERION_SIGNATURE_TERMS:'Условие из окружения.',
  TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:'fixtureDEMO',TBANK_PASSWORD:'fixture-only',TBANK_PUBLIC_URL:origin,
  TBANK_RECEIPT_MODE:'bank',TBANK_TAXATION:'usn_income',TBANK_TAX:'none',TBANK_PAYMENT_METHOD:'full_payment',TBANK_PAYMENT_OBJECT:'service',
};
const fixture=readFileSync(new URL('./fixtures/review-test.png',import.meta.url),'base64');
const app=await createTestApp({bindings:{...bindings,CRITERION_REVIEW_MARK_BASE64:fixture}});
const db=app.database(),cookies=new Map();
const settings='/api/admin/settings', roles='/api/admin/roles';
let checks=0;
function send(path,user,method='GET',body,source=origin){
  const headers={'Content-Type':'application/json',Origin:source};
  if(user)headers.Cookie=cookies.get(user);
  return app.dispatchFetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
}
async function request(path,user,status,method,body,source){
  const response=await send(path,user,method,body,source);
  const data=await response.json();
  assert.equal(response.status,status,method+' '+path+' '+JSON.stringify(data));checks++;
  return data;
}
function grant(accountId,role,enabled){return {accountId,role,enabled};}
try {
  for(const id of ['root','desk','client','new-operator']){
    const token=randomBytes(32).toString('hex');
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(id,id+'@example.test','fixture','fixture','fixture',Date.now()).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
      .bind(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600000).run();
    cookies.set(id,'__Host-criterion_session='+token);
  }
  for(const path of [settings,roles]){
    await request(path,null,401);await request(path,'client',403);await request(path,'desk',403);
  }
  const initial=await request(settings,'root',200);
  assert.equal(initial.markStatus,'ready');
  assert.equal(JSON.stringify(initial).includes(fixture),false);
  assert.equal(initial.settings.version,0);assert.equal(initial.settings.signatureTerms,'Условие из окружения.');
  assert.equal(initial.availability.contract.available,true);assert.equal(initial.availability.video.available,false);
  const draft={...initial.settings,videoEnabled:true,videoTerms:'Видео в течение трёх дней.'};
  await request(settings,'root',403,'PUT',draft,'https://other.example.test');
  await request(settings,'root',400,'PUT',{...draft,signatureTerms:' '});
  await request(settings,'root',400,'PUT',{...draft,price:1});
  assert.equal((await request(roles,'root',200)).staff.length,2);
  await request(roles,'root',403,'POST',{account:'client@example.test'},'https://other.example.test');
  const byEmail=await request(roles,'root',200,'POST',{account:'CLIENT@EXAMPLE.TEST'});
  assert.deepEqual(byEmail.staff.map(p=>p.id),['client']);
  await request(roles,'root',409,'PUT',grant('root','operator',false));
  await request(roles,'root',409,'PUT',grant('desk','support',false));
  await request(roles,'root',400,'PUT',grant('client','admin',true));
  await request(roles,'root',404,'PUT',grant('missing','support',true));
  const give=grant('new-operator','operator',true);
  await request(roles,'root',403,'PUT',give,'https://other.example.test');
  await request('/api/service-orders','new-operator',403);
  await request(roles,'root',409,'PUT',give);
  db.prepare("UPDATE accounts SET email_verified_at=? WHERE id='new-operator'").bind(Date.now()).run();
  await request(roles,'root',200,'PUT',give);await request(roles,'root',200,'PUT',give);
  await request('/api/service-orders','new-operator',200);
  await request(settings,'new-operator',403);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE action='role.grant'").first().n,1);
  await request(roles,'root',200,'PUT',{...give,enabled:false});
  await request('/api/service-orders','new-operator',403);
  await request(settings,'root',400,'PUT',draft);
  db.prepare("UPDATE accounts SET email_verified_at=? WHERE id='root'").bind(Date.now()).run();
  const race=await Promise.all([send(settings,'root','PUT',draft),send(settings,'root','PUT',draft)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);checks+=2;
  const published=await request(settings,'root',200),offer=published.availability.video.offerKey;
  assert.equal(published.settings.version,1);assert.equal(published.availability.video.available,true);
  const doc=demoContract();doc.id=randomUUID();doc.stage='review';
  db.prepare("INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,'unpaid')")
    .bind(doc.id,'client',doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt).run();
  const choice={documentId:doc.id,packageId:'video',acknowledge:true};
  const pay={documentId:doc.id,packageId:'video',receiptEmail:'client@example.test'};
  await request('/api/payments/package','client',409,'POST',choice);
  await request('/api/payments/package','client',200,'POST',{...choice,offerKey:offer});
  await request('/api/payments/checkout','client',409,'POST',pay);
  const newTerms=await request(settings,'root',200,'PUT',{...published.settings,videoTerms:'Видео предоставляется в течение суток.'});
  assert.notEqual(newTerms.availability.video.offerKey,offer);
  await request('/api/payments/package','client',409,'POST',{...choice,offerKey:offer});
  await request('/api/payments/checkout','client',409,'POST',{...pay,offerKey:offer});
  await request('/api/payments/checkout','client',409,'POST',{...pay,offerKey:newTerms.availability.video.offerKey,existingOrderId:randomUUID()});
  assert.equal(db.prepare('SELECT count(*) n FROM payment_orders').first().n,0);
  const oldSnapshot=JSON.stringify({id:'video',name:'Видео',amount:99900,signature:true,video:true,consultationMinutes:0,terms:[draft.videoTerms]});
  db.prepare("INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,package_snapshot) VALUES(?,?,?,99900,'fixture','CONFIRMED',?,?,?)")
    .bind(randomUUID(),doc.id,'client',Date.now(),Date.now(),oldSnapshot).run();
  const pause=await request(settings,'root',200,'PUT',{...newTerms.settings,videoEnabled:false});
  assert.equal(pause.availability.video.available,false);
  assert.equal(db.prepare('SELECT package_snapshot FROM payment_orders').first().package_snapshot,oldSnapshot);
  await request('/api/payments/checkout','client',409,'POST',{...pay,offerKey:newTerms.availability.video.offerKey});
  assert.equal(db.prepare('SELECT count(*) n FROM payment_orders').first().n,1);
  assert.deepEqual(db.prepare("SELECT DISTINCT actor FROM admin_events").all().results.map(r=>r.actor),['root']);
  const person=await request(roles,'root',200,'POST',{account:'new-operator'});
  assert.equal(person.canDelegateAdmin,true);
  assert.equal(person.staff[0].assigned.admin,false);
  const assignAdmin={...grant('new-operator','admin',true),expectedEnabled:false};
  await request(roles,'root',409,'PUT',{...assignAdmin,accountId:'client'});
  await request(roles,'root',403,'PUT',assignAdmin,'https://other.example.test');
  await request(roles,'root',200,'PUT',assignAdmin);
  await request(roles,'root',200,'PUT',assignAdmin);
  assert.equal((await request(roles,'new-operator',200)).canDelegateAdmin,false);
  await request(settings,'new-operator',200);
  await request('/api/service-orders','new-operator',200);
  await request(roles,'new-operator',403,'PUT',{...assignAdmin,accountId:'client'});
  await request(roles,'root',409,'PUT',{...grant('root','admin',false),expectedEnabled:true});
  await request(roles,'root',200,'PUT',{...assignAdmin,enabled:false,expectedEnabled:true});
  await request(settings,'new-operator',403);
  await request('/api/service-orders','new-operator',403);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE action='role.grant' AND target='new-operator:admin'").first().n,1);
  console.log('Admin settings, permissions, audit and checkout checks passed:',checks);
} finally {await app.dispose();}

// Simulate a restart after a bad secret rotation with previously enabled packages.
// A stale selection must not reach the bank, even with an otherwise valid offer key.
for(const expected of ['missing','invalid']){
  let outbound=0;
  const bad='not-a-valid-image-or-an-api-value';
  const server=await createTestApp({bindings:{...bindings,
    ...(expected==='invalid'?{CRITERION_REVIEW_MARK_BASE64:bad}:{})},
    fetchMock:{async dispatch(){outbound++;throw new Error('Unexpected request');}}});
  try {
    const store=server.database(),headers={Origin:origin,'Content-Type':'application/json'};
    for(const id of ['root','client']){
      const token=randomBytes(32).toString('hex');
      store.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at,email_verified_at) VALUES(?,?,?,?,?,?,?)')
        .bind(id,id+'@example.test','fixture','fixture','fixture',Date.now(),Date.now()).run();
      store.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
        .bind(createHash('sha256').update(token).digest('hex'),id,Date.now()+3600000).run();
      cookies.set(id,'__Host-criterion_session='+token);
    }
    store.prepare("INSERT INTO package_settings(id,version,video_enabled,consultation_enabled,signature_terms,video_terms,consultation_terms) VALUES(1,1,1,1,'signature','video','consultation')").run();
    const admin={...headers,Cookie:cookies.get('root')},client={...headers,Cookie:cookies.get('client')};
    const config=await (await server.dispatchFetch(origin+settings,{headers:admin})).json();
    assert.equal(config.markStatus,expected);
    assert.equal(config.hasOperator,true);
    assert.equal(JSON.stringify(config).includes(bad),false);
    const workspace=await (await server.dispatchFetch(origin+'/api/workspace',{headers:client})).json();
    assert.ok(!JSON.stringify(workspace).includes(bad)&&!('markStatus' in workspace));
    assert.equal(workspace.packages.contract.available,true);
    const update=body=>server.dispatchFetch(origin+settings,{headers:admin,method:'PUT',body:JSON.stringify(body)});
    assert.equal((await update(config.settings)).status,400);
    for(const packageId of ['video','consultation']){
      assert.equal(workspace.packages[packageId].available,false);
      const doc=demoContract();doc.id=randomUUID();
      store.prepare("INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state,selected_package) VALUES(?,?,?,?,?,?,?,?,'unpaid',?)")
        .bind(doc.id,'client',doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt,packageId).run();
      const quote={documentId:doc.id,packageId,offerKey:workspace.packages[packageId].offerKey};
      for(const [path,input] of [['package',{acknowledge:true}],['checkout',{receiptEmail:'client@example.test'}]]){
        const result=await server.dispatchFetch(origin+'/api/payments/'+path,
          {headers:client,method:'POST',body:JSON.stringify({...quote,...input})});
        assert.equal(result.status,409);
      }
    }
    assert.equal(store.prepare('SELECT count(*) n FROM payment_orders').first().n,0);
    assert.equal((await update({...config.settings,videoEnabled:false,consultationEnabled:false})).status,200);
    assert.equal(outbound,0);
  } finally {await server.dispose();}
}
console.log('Missing and invalid signatures block new video and consultation orders before bank requests.');
