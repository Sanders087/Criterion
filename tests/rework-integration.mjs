import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test',owner='customer',reviewer='andrey';
const strangers=['other','admin','support','operator'],cookies=new Map();
const denied=[401,403,404],unavailable=[404,409];
const now=Date.now(),paid=now-3*86400000,due=paid+2*86400000;
let outbound=0,checks=0;
const app=await createTestApp({
  bindings:{CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:reviewer+',operator',
    CRITERION_ADMIN_IDS:'admin',CRITERION_SUPPORT_IDS:'support',
    CRITERION_REVIEW_MARK_BASE64:readFileSync('tests/fixtures/review-test.png').toString('base64')},
  fetchMock:{dispatch(){outbound++;throw new Error('Unexpected provider request');}},
});
const db=app.database();
function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',paid,paid).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
const sections=content=>[{id:'subject',title:'Предмет договора',content}];
function purchase(kind='video'){
  const id=randomUUID(),pack=packageById(kind),doc=makeContract('services','form','Сопровождение сайта');
  doc.stage='review';doc.revision=7;
  doc.messages=[{id:randomUUID(),role:'user',text:'PRIVATE_INTERVIEW',at:doc.createdAt}];
  doc.facts={partyA:'PRIVATE_FACT'};
  for(const marker of ['PRIVATE_FIRST','PRIVATE_SECOND']){
    doc.sections=sections(marker);
    doc.versions.push(snapshot(doc,'PRIVATE_LABEL'));
  }
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,kind).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,owner,doc.id,pack.amount,paid,paid,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Учебный пример']})).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,paid,due).run();
  return {id,doc};
}
const path=(order,endpoint)=>'/api/service-orders/'+order.id+'/'+endpoint;
const documentPath=order=>'/api/documents/'+order.doc.id;
const state=order=>db.prepare('SELECT * FROM order_reviews WHERE order_id=?').bind(order.id).first();
const billing=order=>db.prepare(`SELECT p.status,p.amount,p.package_snapshot,p.active_document,r.paid_at,r.due_at,d.billing_state,d.ai_operations_used
  FROM payment_orders p JOIN order_reviews r ON r.order_id=p.id JOIN documents d ON d.id=p.document_id WHERE p.id=?`).bind(order.id).first();

async function call(url,who,method='GET',body,status=200,headers={}){
  const response=await app.dispatchFetch(origin+url,{method,headers:{
    origin,cookie:cookies.get(who)||'','content-type':'application/json',...headers,
  },body:JSON.stringify(body)});
  checks++;
  assert.ok([status].flat().includes(response.status),method+' '+url+' as '+who+' returned '+response.status+', expected '+status);
  const text=await response.text();
  if(!response.ok){
    assert.doesNotMatch(text,/PRIVATE_|@example\.test|%PDF|word\/document\.xml/);
    if(body?.token)assert.ok(!text.includes(body.token));
    return;
  }
  if(who===owner)assert.doesNotMatch(text,/PRIVATE_REVIEWER/);
  if(who===reviewer)assert.doesNotMatch(text,/PRIVATE_(INTERVIEW|FACT|LABEL|UNSENT)/);
  return JSON.parse(text);
}
const choice=(order,number=1)=>({number,revision:order.doc.revision,requestId:randomUUID()});
const confirm=preview=>({token:preview.token,revision:preview.revision,requestId:randomUUID(),confirm:true});
const command=(revision,expectedHandoff)=>({
  action:'request_changes',reason:'PRIVATE_REASON Уточните срок оплаты.',requestId:randomUUID(),revision,expectedHandoff,
});
const start=expectedHandoff=>({action:'start',expectedHandoff});
const savedEdit=revision=>({title:'Частные заметки',sections:sections('PRIVATE_REVIEWER_DRAFT'),requestId:randomUUID(),revision});
const editor=order=>call(path(order,'editor'),reviewer);
const approvalCount=order=>db.prepare('SELECT count(*) AS n FROM review_approvals WHERE order_id=?').bind(order.id).first().n;
const archive=order=>db.prepare('SELECT * FROM review_handoffs WHERE order_id=? ORDER BY handoff').bind(order.id).all().results;
const paymentRevision=order=>db.prepare('SELECT fulfillment_revision AS rev FROM payment_orders WHERE id=?').bind(order.id).first().rev;
async function duplicate(url,who,method,body){
  const [a,b]=await Promise.all([0,1].map(()=>call(url,who,method,body)));
  assert.deepEqual(a.review,b.review);
  return a.review;
}
async function editCustomer(order,marker){
  const next=await call(documentPath(order),owner,'PATCH',{
    action:'edit',revision:order.doc.revision,sections:sections(marker),
  });
  order.doc=next;
  return next.versions.at(-1).number;
}
function refund(order){
  db.prepare("UPDATE payment_orders SET status='REFUNDED',active_document=NULL WHERE id=?").bind(order.id).run();
  db.prepare("UPDATE documents SET billing_state='refunded' WHERE id=?").bind(order.doc.id).run();
}

try{
  for(const id of [owner,reviewer,...strangers])account(id);
  const order=purchase(),review=path(order,'review'),draft=path(order,'editor');
  const preview=path(order,'preview'),issue=path(order,'issue'),chat=path(order,'messages');
  const originalBilling=billing(order);
  assert.equal(originalBilling.due_at,due);
  assert.equal(originalBilling.paid_at,paid);
  const initial=choice(order);
  const first=(await call(review,owner,'POST',initial)).review;
  assert.equal(first.handoff,1);
  assert.equal(first.number,1);
  await call(review,reviewer,'PATCH',command(0,1),409);

  // The customer may replace the selection until the reviewer starts. A stale
  // tab must never begin work on a version its user has not seen.
  const second={...choice(order,2),expectedHandoff:1};
  await call(review,owner,'POST',{...second,respondToChanges:true},409);
  await call(review,owner,'POST',choice(order,2),409);
  await call(review,owner,'POST',{...second,number:1},409);
  await call(review,owner,'POST',{...second,requestId:initial.requestId},409);
  for(const user of [reviewer,...strangers])await call(review,user,'POST',second,denied);
  const before=paymentRevision(order);
  const selected=await duplicate(review,owner,'POST',second);
  assert.equal(selected.status,'submitted');
  assert.equal(selected.number,2);
  assert.equal(selected.handoff,2);
  assert.equal(paymentRevision(order),before+1);
  assert.equal(archive(order).length,1);
  await call(review,owner,'POST',initial,409);
  await call(review,reviewer,'PATCH',start(1),409);
  await call(review,reviewer,'PATCH',{action:'start'},409);
  assert.equal(state(order).state,'submitted');
  const working=await duplicate(review,reviewer,'PATCH',start(2));
  assert.equal(working.status,'working');
  assert.equal(working.draftRevision,0);
  assert.equal((await editor(order)).original.number,2);
  await call(review,owner,'POST',{...choice(order),expectedHandoff:2},409);

  // Save a private draft and prepare a real approval. Neither that draft nor
  // its previously issued preview token may be used for the next handoff.
  const delta=savedEdit(working.draftRevision);
  const saved=(await call(draft,reviewer,'PATCH',delta)).draft;
  const oldPreview=(await call(preview,reviewer,'POST',{revision:saved.revision})).preview;
  const priorApproval=confirm(oldPreview);
  const changes=command(saved.revision,2);
  for(const user of [owner,...strangers])await call(review,user,'PATCH',changes,denied);
  await call(review,reviewer,'PATCH',changes,403,{origin:'https://other.test'});
  await call(review,reviewer,'PATCH',{...changes,reason:'   '},400);
  await call(review,reviewer,'PATCH',{...changes,reason:'а'.repeat(1001)},400);
  await call(review,reviewer,'PATCH',{...changes,revision:0},409);
  await call(review,reviewer,'PATCH',{...changes,expectedHandoff:1},409);
  const beforeRequest=paymentRevision(order);
  const pending=await duplicate(review,reviewer,'PATCH',changes);
  assert.equal(pending.changesRequested,true);
  assert.equal(pending.status,'working');
  assert.equal(paymentRevision(order),beforeRequest+1);
  assert.equal(archive(order).length,2);
  await call(review,reviewer,'PATCH',{...changes,requestId:randomUUID()},409);
  await call(review,reviewer,'PATCH',{...changes,reason:'Другая причина'},409);
  await call(draft,reviewer,'GET',undefined,409);
  await call(draft,reviewer,'PATCH',savedEdit(saved.revision),409);
  await call(preview,reviewer,'POST',{revision:saved.revision},409);
  await call(issue,reviewer,'POST',priorApproval,409);
  assert.equal(approvalCount(order),0);
  const queue='/api/admin/tasks?stage=rework';
  assert.deepEqual((await call(queue,reviewer)).items.map(item=>item.id),[order.id]);
  const customerView=await call(review,owner);
  assert.equal(customerView.reason,changes.reason);
  assert.equal(customerView.draft,undefined);
  assert.equal(customerView.review.draftRevision,undefined);
  assert.equal(customerView.history.length,1);
  assert.deepEqual((await call(review,reviewer)).draft.sections,delta.sections);
  for(const user of [null,...strangers]){
    await call(review,user,'GET',undefined,denied);
    await call(chat,user,'GET',undefined,denied);
    await call(draft,user,'GET',undefined,denied);
  }
  const reply={text:'PRIVATE_REPLY Уточню и пришлю редакцию.',requestId:randomUUID()};
  await call(chat,owner,'POST',reply);
  await call(chat,owner,'POST',reply);
  for(const number of [1,2])await call(review,owner,'POST',{...choice(order,number),expectedHandoff:2,respondToChanges:true},409);

  // Use the real customer editor. No client-supplied snapshot is trusted.
  assert.equal(await editCustomer(order,'PRIVATE_THIRD'),3);
  const replacement={...choice(order,3),expectedHandoff:2};
  // A pre-start replacement from another tab does not answer a subsequent request.
  await call(review,owner,'POST',replacement,409);
  const third={...replacement,respondToChanges:true};
  await call(review,owner,'POST',{...third,revision:second.revision},409);
  await call(review,owner,'POST',{...third,expectedHandoff:1},409);
  await call(review,owner,'POST',{...third,requestId:initial.requestId},409);
  await call(review,owner,'POST',{...third,snapshot:{}},400);
  const beforeReply=paymentRevision(order);
  const returned=await duplicate(review,owner,'POST',third);
  await call(review,owner,'POST',replacement,409);
  assert.equal(returned.handoff,3);
  assert.equal(returned.number,3);
  assert.equal(returned.status,'working');
  assert.ok(!returned.changesRequested);
  assert.equal(paymentRevision(order),beforeReply+1);
  assert.equal((await call(queue,reviewer)).items.length,0);
  assert.deepEqual(billing(order),originalBilling);
  await call(review,reviewer,'PATCH',changes,409);
  await call(review,owner,'POST',second,409);
  await call(draft,reviewer,'PATCH',delta,409);
  await call(draft,reviewer,'PATCH',savedEdit(saved.revision),409);
  await call(issue,reviewer,'POST',priorApproval,409);
  assert.equal(approvalCount(order),0);
  assert.equal(await editCustomer(order,'PRIVATE_UNSENT'),4);
  const fourth={...choice(order,4),expectedHandoff:3,respondToChanges:true};
  await call(review,owner,'POST',fourth,409);
  const resumed=await editor(order);
  assert.equal(resumed.original.number,3);
  assert.deepEqual(resumed.original.sections,sections('PRIVATE_THIRD'));
  assert.deepEqual(resumed.draft.sections,resumed.original.sections);
  assert.equal(resumed.draft.revision,saved.revision+1);
  for(const who of [owner,reviewer]){
    const current=await call(review,who);
    assert.deepEqual(current.snapshot,resumed.original);
    assert.deepEqual(current.history.map(item=>[item.handoff,item.snapshot.number]),[[1,1],[2,2]]);
    assert.equal(current.history[1].reason,changes.reason);
    if(who===owner)assert.equal(current.history[1].draft,undefined);
    else assert.deepEqual(current.history[1].draft.sections,delta.sections);
    const {items}=await call(chat,who);
    assert.equal(items.filter(m=>m.text===reply.text).length,1);
    assert.equal(items.filter(m=>m.author==='reviewer'&&m.text.includes(changes.reason)).length,1);
    for(const n of [2,3])assert.equal(items.filter(m=>m.author==='customer'&&m.text.includes(String(n))).length,1);
  }
  assert.equal(archive(order).length,2);
  assert.equal((await call(documentPath(order),owner)).versions.at(-1).number,4);
  const finalEdit={requestId:randomUUID(),revision:resumed.draft.revision,title:resumed.original.title,sections:sections('PRIVATE_APPROVED')};
  const finalDraft=(await call(draft,reviewer,'PATCH',finalEdit)).draft;
  assert.equal(finalDraft.revision,resumed.draft.revision+1);
  const currentPreview=(await call(preview,reviewer,'POST',{revision:finalDraft.revision})).preview;
  assert.equal(currentPreview.sourceVersion,3);
  assert.deepEqual(currentPreview.sections,finalEdit.sections);
  await call(issue,reviewer,'POST',confirm(currentPreview));
  assert.equal(state(order).state,'issued');
  await call(review,reviewer,'PATCH',command(finalDraft.revision,3),409);
  await call(review,owner,'POST',fourth,409);
  assert.equal(approvalCount(order),1);
  assert.deepEqual(billing(order),originalBilling);

  // A new version number alone does not count as a correction. With the
  // review paused, neither a pending refund nor a full one allows a handoff.
  const other=purchase('consultation'),endpoint=path(other,'review');
  await call(endpoint,owner,'POST',choice(other,2));
  await call(endpoint,reviewer,'PATCH',start(1));
  await call(endpoint,reviewer,'PATCH',command(0,1));
  assert.equal(await editCustomer(other,'PRIVATE_SECOND'),3);
  await call(endpoint,owner,'POST',{...choice(other,3),expectedHandoff:1,respondToChanges:true},409);
  assert.equal(await editCustomer(other,'PRIVATE_REPLACEMENT'),4);
  const updated={...choice(other,4),expectedHandoff:1,respondToChanges:true};
  const frozen=state(other);
  db.prepare("UPDATE payment_orders SET status='PARTIAL_REFUNDED' WHERE id=?").bind(other.id).run();
  await call(endpoint,owner,'POST',updated,unavailable);
  refund(other);
  await call(endpoint,owner,'POST',updated,unavailable);
  await call(endpoint,reviewer,'PATCH',command(0,1),unavailable);
  await call(endpoint,owner,'GET',undefined,unavailable);
  await call(path(other,'editor'),reviewer,'GET',undefined,unavailable);
  assert.deepEqual(state(other),frozen);
  assert.equal(approvalCount(other),0);

  // If the refund removes customer editing but leaves review paid, resume
  // the submitted text. Never accept the customer's later, unsubmitted edit.
  const retained=purchase(),route=path(retained,'review');
  await call(route,owner,'POST',choice(retained));
  await call(route,reviewer,'PATCH',start(1));
  await call(route,reviewer,'PATCH',command(0,1));
  const response={...choice(retained,2),respondToChanges:true,expectedHandoff:1};
  db.prepare("UPDATE payment_orders SET status='PARTIAL_REFUNDED' WHERE id=?").bind(retained.id).run();
  await call(route,owner,'POST',response,unavailable);
  const decision={requestId:randomUUID(),version:0,revoked:['contract'],reason:'Осталась проверка договора.',confirmed:true};
  await call('/api/admin/orders/'+retained.id+'/refund-access','admin','POST',decision);
  await call(route,owner,'POST',response,unavailable);
  await call(route,owner,'GET',undefined,unavailable);
  const kept=(await call(route,reviewer)).review;
  assert.equal(kept.handoff,1);
  assert.ok(!kept.changesRequested&&!kept.canRequestChanges);
  const resumedDraft=(await editor(retained)).draft;
  assert.deepEqual(resumedDraft.sections,sections('PRIVATE_FIRST'));
  assert.ok(resumedDraft.revision>0);
  await call(path(retained,'editor'),reviewer,'PATCH',savedEdit(0),409);
  await call(route,reviewer,'PATCH',command(resumedDraft.revision,1),unavailable);
  await call(path(retained,'preview'),reviewer,'POST',{revision:resumedDraft.revision});
  assert.deepEqual((await call(queue,reviewer)).items,[]);
  assert.ok((await call(path(retained,'messages'),owner)).items.some(m=>m.kind==='refund_allocated'&&m.text.includes('по последней переданной версии')));

  // A page contains only the three prior submissions, in chronological order.
  // Current feedback remains visible on earlier pages, private work stays private.
  const paged=purchase(),pagedRoute=path(paged,'review');
  await call(pagedRoute,owner,'POST',choice(paged));
  for(let n=1;n<5;n++)await call(pagedRoute,owner,'POST',{...choice(paged,n%2+1),expectedHandoff:n});
  await call(pagedRoute,reviewer,'PATCH',start(5));
  const privateCopy=(await call(path(paged,'editor'),reviewer,'PATCH',savedEdit(0))).draft;
  const feedback=command(privateCopy.revision,5);
  await call(pagedRoute,reviewer,'PATCH',feedback);
  for(const person of [owner,reviewer]){
    const recent=await call(pagedRoute,person);
    assert.deepEqual(recent.history.map(item=>item.handoff),[2,3,4]);
    assert.equal(recent.hasEarlier,true);
    const earlier=await call(pagedRoute+'?beforeHandoff='+recent.history[0].handoff,person);
    assert.deepEqual(earlier.history.map(item=>item.handoff),[1]);
    assert.equal(earlier.hasEarlier,false);
    assert.equal(earlier.review.handoff,5);
    assert.equal(earlier.reason,feedback.reason);
    assert.deepEqual(earlier.draft,person===reviewer?privateCopy:undefined);
    assert.deepEqual((await call(pagedRoute+'?beforeHandoff=1',person)).history,[]);
  }
  for(const cursor of ['0','-1','1.2','abc','9007199254740992','1&beforeHandoff=2'])
    await call(pagedRoute+'?beforeHandoff='+cursor,owner,'GET',undefined,400);
  assert.equal(outbound,0);
  assert.doesNotMatch(app.logs(),/PRIVATE_|@example\.test/);
  console.log('Rework passed: '+checks+' local HTTP checks for replacement, handoffs, history, privacy, stale edits, issue and refunds.');
}finally{
  await app.dispose();
}
