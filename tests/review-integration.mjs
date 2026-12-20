import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test';
const actor='andrey', customer='customer', strangers=['admin2','support','other','operator2'];
const issuedPdf='%PDF-1.7\nPRIVATE_ISSUED_DOCUMENT';
let outbound=0, checks=0;
const app=await createTestApp({
  bindings:{CRITERION_REVIEWER_ID:actor,CRITERION_ADMIN_IDS:'admin2',
    CRITERION_SUPPORT_IDS:'support',CRITERION_ORDER_OPERATORS:'operator2'},
  fetchMock:{async dispatch(){outbound++;throw new Error('Review must not contact external services');}},
});
const db=app.database(), cookies=new Map();
const now=Date.now(), paidAt=now-3600000, dueAt=paidAt+2*86400000;
const denied=[401,403,404,409];
const section=content=>({id:'subject',title:'Предмет договора',content});
const state=order=>db.prepare('SELECT * FROM order_reviews WHERE order_id=?').bind(order.id).first();
const events=(order,action)=>db.prepare('SELECT count(*) AS total FROM order_service_events WHERE order_id=? AND action=?')
  .bind(order.id,action).first().total;
const submit=(order,number=1)=>({number,revision:order.doc.revision,requestId:randomUUID()});
const path=(order,endpoint='review')=>'/api/service-orders/'+order.id+'/'+endpoint;

function seedUser(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
function grantReviewer(){
  db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();
}
function fixture(packageId,{paid=true,legacy=false}={}){
  const id=randomUUID(), pack=packageById(packageId);
  const offer={...pack,contents:packageContents(pack),terms:['Synthetic terms']};
  const doc=makeContract('services','form','REVIEW_PRIVATE_TITLE');
  doc.stage='review';
  doc.revision=7;
  doc.messages=[{id:randomUUID(),role:'user',text:'PRIVATE_INTERVIEW',at:doc.createdAt}];
  doc.facts={partyA:'PRIVATE_FACT'};
  doc.context='PRIVATE_CONTEXT';
  doc.materialsSnapshot={prompt:'PRIVATE_PROMPT',sources:'PRIVATE_ATTACHMENT',template:'PRIVATE_TEMPLATE'};
  doc.issues=[{id:'one',severity:'info',title:'PRIVATE_ISSUE',detail:'PRIVATE_DETAIL'}];
  for(const marker of ['REVIEW_PRIVATE_V1','REVIEW_PRIVATE_V2']){
    doc.sections=[section(marker)];
    doc.versions.push(snapshot(doc,'PRIVATE_LABEL'));
  }
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(doc.id,customer,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,paid?'paid':'unpaid',packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(id,doc.id,customer,doc.id,pack.amount,'fixtureDEMO',paid?'CONFIRMED':'NEW',paidAt,now,JSON.stringify(offer)).run();
  if(!legacy) db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,paidAt,dueAt).run();
  return {id,doc};
}

async function call(url,who,method='GET',body,status=200,headers={}){
  const response=await app.dispatchFetch(origin+url,{
    method,headers:{cookie:cookies.get(who)||'',origin,'content-type':'application/json',...headers},
    body:typeof body==='string'?body:JSON.stringify(body),
  });
  checks++;
  assert.ok([status].flat().includes(response.status),method+' '+url+' as '+who+' returned '+response.status+' expected '+status);
  if(!response.ok){
    const text=await response.text();
    assert.doesNotMatch(text,/PRIVATE_|@example\.test|%PDF|word\/document\.xml/);
    return {status:response.status};
  }
  if(url.endsWith('/document')){
    assert.match(response.headers.get('content-type'),/wordprocessingml\.document/);
    assert.match(response.headers.get('cache-control'),/no-store/);
    return Buffer.from(await response.arrayBuffer());
  }
  if(method==='GET' && url.endsWith('/signature')){
    assert.equal(response.headers.get('content-type'),'application/pdf');
    assert.match(response.headers.get('cache-control'),/no-store/);
    return response.text();
  }
  return {status:response.status,data:await response.json()};
}
function signature(order,who,expected){
  const version=db.prepare('SELECT fulfillment_revision AS rev FROM payment_orders WHERE id=?').bind(order.id).first().rev;
  return call(path(order,'signature'),who,'PUT',issuedPdf,expected,{
    'content-type':'application/pdf','x-order-version':String(version),
  });
}
function verifySnapshot(order,data,number){
  const selected=order.doc.versions.find(v=>v.number===number);
  assert.equal(data.review.number,number);
  assert.deepEqual(data.snapshot,{title:order.doc.title,number,at:selected.at,sections:selected.sections});
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_(INTERVIEW|FACT|CONTEXT|PROMPT|TEMPLATE|ATTACHMENT|ISSUE|DETAIL|LABEL)/);
}

try{
  for(const user of [customer,actor,...strangers])seedUser(user);
  grantReviewer();
  const video=fixture('video'), review=path(video), docx=path(video,'document');
  const chosen=submit(video,1);
  const waiting=(await call(review,customer)).data;
  assert.equal(waiting.review.status,'waiting');
  assert.equal(waiting.review.dueAt,dueAt);
  assert.ok(!waiting.snapshot);
  assert.equal(state(video).reviewer_id,null);
  await call(review,null,'GET',undefined,401);
  await call(docx,actor,'GET',undefined,denied);
  await call(review,actor,'PATCH',{action:'start'},denied);
  await call(review,customer,'POST',chosen,403,{origin:'https://other.test'});
  await call(review,customer,'POST',{...chosen,snapshot:{sections:[section('PRIVATE_FORGED')]}},400);
  await call(review,customer,'POST',{...chosen,number:99},404);
  await call(review,customer,'POST',{...chosen,revision:chosen.revision-1},409);
  db.prepare('UPDATE documents SET lock_until=?,lock_token=? WHERE id=?').bind(now+60000,randomUUID(),video.doc.id).run();
  await call(review,customer,'POST',chosen,409);
  db.prepare('UPDATE documents SET lock_until=NULL,lock_token=NULL WHERE id=?').bind(video.doc.id).run();
  db.prepare('UPDATE accounts SET email_verified_at=NULL WHERE id=?').bind(actor).run();
  await call(review,customer,'POST',chosen,503);
  db.prepare('UPDATE accounts SET email_verified_at=? WHERE id=?').bind(now,actor).run();
  for(const user of [actor,...strangers])await call(review,user,'POST',chosen,denied);
  assert.equal(state(video).state,'waiting');
  assert.equal(state(video).snapshot,null);

  // Concurrent retries with the same key are one submission, not two reviews.
  const retries=await Promise.all([call(review,customer,'POST',chosen),call(review,customer,'POST',chosen)]);
  for(const {data} of retries){
    assert.equal(data.review.status,'submitted');
    assert.equal(data.review.number,1);
  }
  const saved=state(video);
  assert.equal(saved.reviewer_id,actor);
  assert.equal(saved.request_id,chosen.requestId);
  assert.equal(saved.version_number,1);
  assert.equal(saved.document_revision,chosen.revision);
  assert.equal(events(video,'review_submitted'),1);
  assert.equal(saved.paid_at,paidAt);
  assert.equal(saved.due_at,dueAt);
  assert.ok(saved.submitted_at>=now);
  assert.doesNotMatch(saved.snapshot,/PRIVATE_(INTERVIEW|FACT|CONTEXT|PROMPT|TEMPLATE|ATTACHMENT|ISSUE|DETAIL|LABEL|V2)/);
  await call(review,customer,'POST',{...chosen,number:2},409);
  await call(review,customer,'POST',{...chosen,revision:chosen.revision+1},409);
  await call(review,customer,'POST',submit(video),409);
  assert.deepEqual(state(video),saved);
  for(const user of strangers){
    await call(review,user,'GET',undefined,denied);
    await call(docx,user,'GET',undefined,denied);
    await call(review,user,'PATCH',{action:'start'},denied);
  }
  for(const user of [actor,customer])verifySnapshot(video,(await call(review,user)).data,1);
  await call(review,customer,'PATCH',{action:'start'},denied);
  await call(review,actor,'PATCH',{action:'start'},403,{origin:'https://other.test'});
  await call(review,actor,'PATCH',{action:'start',sections:[section('PRIVATE_FORGED')]},400);
  assert.equal(state(video).state,'submitted');
  await call(review,actor,'PATCH',{action:'start'});
  await call(review,actor,'PATCH',{action:'start'});
  assert.equal(events(video,'review_started'),1);
  assert.equal((await call(review,customer)).data.review.status,'working');

  // Subsequent real client edits must not change either the snapshot or the reviewer's Word file.
  const before=await call(docx,actor);
  assert.ok(before.includes(Buffer.from('REVIEW_PRIVATE_V1')));
  assert.ok(!before.includes(Buffer.from('REVIEW_PRIVATE_V2')));
  const edit=await call('/api/documents/'+video.doc.id,customer,'PATCH',{
    action:'edit',revision:video.doc.revision,sections:[section('REVIEW_PRIVATE_V3')],
  });
  assert.equal(edit.data.versions.at(-1).number,3);
  assert.equal(state(video).snapshot,saved.snapshot);
  assert.ok(before.equals(await call(docx,actor)));
  verifySnapshot(video,(await call(review,actor)).data,1);
  await call(review,customer,'POST',{...submit(video,3),revision:edit.data.revision},409);

  // Re-check the operator's privileges on every request, even with an existing session.
  db.prepare("DELETE FROM staff_roles WHERE account_id=? AND role='operator'").bind(actor).run();
  await call(review,actor,'GET',undefined,denied);
  await call(docx,actor,'GET',undefined,denied);
  await signature(video,actor,denied);
  grantReviewer();
  db.prepare('UPDATE accounts SET email_verified_at=NULL WHERE id=?').bind(actor).run();
  await call(review,actor,'GET',undefined,denied);
  await call(docx,actor,'GET',undefined,denied);
  db.prepare("UPDATE accounts SET email_verified_at=?,status='blocked' WHERE id=?").bind(now,actor).run();
  await call(review,actor,'GET',undefined,denied);
  db.prepare("UPDATE accounts SET status='active' WHERE id=?").bind(actor).run();
  await signature(video,'admin2',denied);
  assert.equal(state(video).state,'working');
  await signature(video,actor,200);
  assert.equal((await call(review,customer)).data.review.status,'issued');
  assert.equal(state(video).snapshot,saved.snapshot);
  for(const user of [customer,actor])assert.equal(await call(path(video,'signature'),user),issuedPdf);
  for(const user of strangers)await call(path(video,'signature'),user,'GET',undefined,denied);
  await call(review,actor,'PATCH',{action:'start'},denied);

  // Two independent selections race for one consultation. Exactly one version can win.
  const consult=fixture('consultation');
  const attempts=[submit(consult,1),submit(consult,2)];
  const race=await Promise.all(attempts.map(body=>call(path(consult),customer,'POST',body,[200,409])));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=attempts[race.findIndex(r=>r.status===200)];
  assert.equal(events(consult,'review_submitted'),1);
  assert.equal(state(consult).request_id,winner.requestId);
  verifySnapshot(consult,(await call(path(consult),actor)).data,winner.number);

  for(const forbidden of [fixture('contract'),fixture('video',{paid:false})]){
    await call(path(forbidden),customer,'GET',undefined,denied);
    await call(path(forbidden),customer,'POST',submit(forbidden),denied);
    await call(path(forbidden,'document'),actor,'GET',undefined,denied);
    assert.equal(state(forbidden).snapshot,null);
  }
  const old=fixture('video',{legacy:true});
  await call(path(old),customer,'GET',undefined,404);
  assert.ok((await call(path(old,'document'),actor)).includes(Buffer.from('REVIEW_PRIVATE_V2')));
  assert.equal(state(old),null);

  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(video.id).run();
  db.prepare("UPDATE documents SET billing_state='refunded' WHERE id=?").bind(video.doc.id).run();
  for(const user of [customer,actor]){
    await call(review,user,'GET',undefined,404);
    await call(path(video,'signature'),user,'GET',undefined,denied);
  }
  await call(docx,actor,'GET',undefined,denied);
  await call(review,customer,'POST',chosen,denied);
  assert.equal(state(video).snapshot,saved.snapshot);
  assert.ok(!app.logs().includes('PRIVATE_'));
  assert.equal(outbound,0);
  console.log('Review integration passed: '+checks+' HTTP checks for snapshots, races, privileges, issuance, refunds and legacy orders.');
}finally{
  await app.dispose();
}
