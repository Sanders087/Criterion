import {readFileSync} from 'node:fs';
import {createTestApp,createFetchMock} from './node-app.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {publishVideoFile} from './publish-video.mjs';
import assert from 'node:assert/strict';
import {demoContract} from '../lib/criterion/domain.ts';
import {PACKAGES} from '../lib/criterion/packages.ts';
const mock=createFetchMock(),payments=new Map(),bankCalls=[];let count=0,checks=0;
let beforeStateReply,cancelReply,failNextRead=false;
const cancelIds=[];
const terminal='fixtureDEMO',password='fixture-only';
const token=d=>createHash('sha256').update(Object.entries({...d,Password:password}).filter(([k,v])=>k!=='Token'&&v!==null&&['string','number','boolean'].includes(typeof v)).sort(([a],[b])=>a.localeCompare(b,'en')).map(([,v])=>String(v)).join('')).digest('hex');
for(const method of ['Init','GetState','Cancel'])mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/'+method,method:'POST'}).reply(200,async req=>{
 const data=JSON.parse(req.body);assert.equal(data.Token,token(data));
 bankCalls.push(method);
 if(method==='Init'){
  const p=PACKAGES.find(p=>p.amount===data.Amount);assert.ok(p);assert.equal(data.Receipt.Items[0].Amount,p.amount);assert.equal(data.Receipt.Items[0].Name,p.name);
  const payment={TerminalKey:terminal,Success:true,ErrorCode:'0',Amount:p.amount,OrderId:data.OrderId,PaymentId:String(++count),Status:'NEW',PaymentURL:'https://securepay.tinkoff.ru/new/'+data.OrderId};payments.set(payment.PaymentId,payment);return JSON.stringify(payment);
 }
 const p=payments.get(data.PaymentId);assert.ok(p);
 if(method==='GetState'&&failNextRead){failNextRead=false;return '{';}
 if(method==='Cancel'){
  cancelIds.push(data.ExternalRequestId);
  assert.ok(['NEW','FORM_SHOWED'].includes(p.Status));
  if(cancelReply)return cancelReply(p);
  p.Status='CANCELED';
 }
 const reply=JSON.stringify(p);
 if(method==='GetState'&&beforeStateReply)await beforeStateReply(p);
 return reply;
}).persist();
const bindings={CRITERION_REVIEW_MARK_BASE64:readFileSync('tests/fixtures/review-test.png').toString('base64'),
    TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:password,TBANK_PUBLIC_URL:'https://criterion.test',TBANK_RECEIPT_MODE:'bank',TBANK_TAXATION:'usn_income',TBANK_TAX:'none',TBANK_PAYMENT_METHOD:'full_payment',TBANK_PAYMENT_OBJECT:'service',CRITERION_SERVICES_ENABLED:'true',CRITERION_REVIEWER_ID:'operator',CRITERION_ORDER_OPERATORS:'operator',CRITERION_SIGNATURE_TERMS:'Тестовое условие подписи.',CRITERION_VIDEO_TERMS:'Тестовое условие видео.',CRITERION_CONSULTATION_TERMS:'Тестовое условие записи, Europe/Moscow.'};
const app=await createTestApp({bindings,fetchMock:mock});
const db=app.database();
const sessions={client:'a',other:'b',operator:'c',buyer:'d'};
const headers=user=>({cookie:'__Host-criterion_session='+sessions[user].repeat(64),Origin:'https://criterion.test'});
async function req(path,method='GET',body,status=200,user='client'){
 const r=await app.dispatchFetch('https://criterion.test'+path,{method,headers:{...headers(user),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const data=await r.json();assert.equal(r.status,status,JSON.stringify(data));checks++;return data;
}
function seed(owner='client'){const doc=demoContract();doc.id=randomUUID();doc.revision=0;doc.stage='review';delete doc.billing;db.prepare("INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,0,?,?,'unpaid')").bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt).run();return doc;}
async function quote(id){return (await req('/api/workspace')).packages[id].offerKey;}
async function choose(doc,id,status=200,user='client'){return req('/api/payments/package','POST',{documentId:doc.id,packageId:id,acknowledge:true,offerKey:await quote(id)},status,user);}
async function checkout(doc,id,status=200){return req('/api/payments/checkout','POST',{documentId:doc.id,packageId:id,offerKey:await quote(id)},status);}
async function notify(p,changes={},status=200){const data={...p,...changes};delete data.PaymentURL;data.Token=token(data);const r=await app.dispatchFetch('https://criterion.test/api/payments/tbank/notification',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});assert.equal(r.status,status,await r.text());checks++;}
async function signature(order,user='operator',status=200,body='%PDF-1.7\nfixture signed document'){const r=await app.dispatchFetch(`https://criterion.test/api/service-orders/${order.id}/signature`,{method:'PUT',headers:{...headers(user),'Content-Type':'application/pdf','X-Order-Version':String(order.version)},body});const data=await r.json();assert.equal(r.status,status,JSON.stringify(data));checks++;return data;}
async function publish(order,checkRollback=false){
 const path='/api/service-orders/'+order.id;
 await signature(order,'operator',409);
 await req(path+'/review','PATCH',{action:'start'},200,'operator');
 const {preview}=await req(path+'/preview','POST',{revision:0},200,'operator');
 const command={token:preview.token,revision:0,requestId:randomUUID(),confirm:true};
 if(checkRollback){
  db.prepare("CREATE TRIGGER reject_test_fulfillment_event BEFORE INSERT ON order_service_events BEGIN SELECT RAISE(ABORT,'fixture event failure'); END").run();
  try{
   await req(path+'/issue','POST',command,500,'operator');
   assert.equal(db.prepare('SELECT signature_file FROM payment_orders WHERE id=?').bind(order.id).first().signature_file,null);
   assert.equal(db.prepare('SELECT count(*) AS n FROM review_issues WHERE order_id=?').bind(order.id).first().n,0);
   assert.equal(db.prepare('SELECT count(*) AS n FROM review_approvals WHERE order_id=?').bind(order.id).first().n,0);
   assert.equal(db.prepare('SELECT count(*) AS n FROM review_issue_mail WHERE order_id=?').bind(order.id).first().n,0);
   assert.equal(db.prepare('SELECT state FROM order_reviews WHERE order_id=?').bind(order.id).first().state,'working');
  }finally{db.prepare('DROP TRIGGER reject_test_fulfillment_event').run();}
 }
 const {approval}=await req(path+'/issue','POST',command,200,'operator');
 assert.equal(approval.number,1);
 return req(path,'GET',undefined,200,'operator');
}

// Purchases without an order_reviews row retain manually uploaded PDF support.
async function legacySignature(){
 const doc=seed(),id=randomUUID(),now=Date.now(),pack=PACKAGES.find(p=>p.id==='video');
 db.prepare("UPDATE documents SET billing_state='paid' WHERE id=?").bind(doc.id).run();
 db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
   VALUES(?,?,'client',?,?,?,'CONFIRMED',?,?,?)`).bind(id,doc.id,doc.id,pack.amount,terminal,now,now,JSON.stringify({...pack,contents:[],terms:[]})).run();
 const legacy=await req('/api/service-orders/'+id);
 assert.ok(!legacy.review);
 await signature(legacy,'operator',413,'x'.repeat(5*1024*1024+1));
 await signature(legacy,'operator',400,'not-pdf');
 await signature(legacy,'client',403);
 const result=await signature(legacy);
 assert.equal(result.signatureReady,true);
 await signature(legacy,'operator',409);
}

async function customerCancellation(){
 const endpoint='/api/payments/cancel';
 const cancel=(body,status=200,user='buyer')=>req(endpoint,'POST',body,status,user);
 const starts=()=>bankCalls.filter(method=>method==='Init').length;
 const cancels=()=>bankCalls.filter(method=>method==='Cancel').length;
 async function start(doc,packageId='contract'){
  await choose(doc,packageId,200,'buyer');
  const {document,paymentUrl}=await req('/api/payments/checkout','POST',
   {documentId:doc.id,packageId,offerKey:await quote(packageId)},200,'buyer');
  const orderId=document.billing.activePayment.orderId;
  const bank=payments.get(String(count));
  assert.equal(bank.OrderId,orderId);
  assert.equal(paymentUrl,bank.PaymentURL);
  return {bank,input:{documentId:doc.id,orderId}};
 }
 const doc=seed('buyer');
 const first=await start(doc,'video');
 first.bank.Status='FORM_SHOWED';
 await notify(first.bank);
 const before=bankCalls.length;
 await cancel(first.input,404,'other');
 await cancel({...first.input,documentId:seed('buyer').id},404);
 await cancel({...first.input,orderId:randomUUID()},404);
 await cancel({...first.input,amount:1},400);
 const crossOrigin=await app.dispatchFetch('https://criterion.test'+endpoint,{method:'POST',
  headers:{...headers('buyer'),Origin:'https://other.example.test','Content-Type':'application/json'},
  body:JSON.stringify(first.input)});
 assert.equal(crossOrigin.status,403);checks++;
 assert.equal(bankCalls.length,before,'denied requests must not reach the bank');

 const closed=await cancel(first.input);
 assert.equal(closed.status,'CANCELED');
 assert.equal(closed.document.billing.state,'unpaid');
 assert.ok(!closed.document.billing.activePayment);
 assert.deepEqual(bankCalls.slice(before),['GetState','Cancel','GetState']);
 const afterClose=cancels();
 await cancel(first.input);
 assert.equal(cancels(),afterClose,'a replay must not dispatch Cancel again');
 const next=await start(doc,'consultation');
 assert.notEqual(next.input.orderId,first.input.orderId);
 assert.equal(next.bank.Amount,399900);
 await cancel(first.input,409);
 assert.equal(cancels(),afterClose,'an old tab must not cancel the replacement');
 assert.equal(next.bank.Status,'NEW');

 // A signed notification can overtake the NEW reply already in flight.
 beforeStateReply=async p=>{
  beforeStateReply=undefined;
  p.Status='CONFIRMED';
  await notify(p);
 };
 const paid=await cancel(next.input);
 assert.equal(paid.document.billing.state,'paid');
 assert.equal(paid.document.order.snapshot.id,'consultation');
 assert.equal(cancels(),afterClose,'the transaction must re-check eligibility before Cancel');

 const pendingDoc=seed('buyer');
 const pending=await start(pendingDoc);
 const initCount=starts();
 // Lost reply, bank still reports NEW. Do not reopen the old link or start a second payment.
 cancelReply=()=>'{';
 const uncertain=await cancel(pending.input);
 cancelReply=undefined;
 assert.equal(uncertain.document.billing.activePayment.orderId,pending.input.orderId);
 assert.ok(!uncertain.document.billing.activePayment.url);
 assert.equal(cancels(),afterClose+1);
 await cancel(pending.input);
 assert.equal(cancels(),afterClose+1);
 await choose(pendingDoc,'video',200,'buyer');
 await req('/api/payments/checkout','POST',{documentId:pendingDoc.id,packageId:'video',offerKey:await quote('video')},409,'buyer');
 assert.equal(starts(),initCount);
 pending.bank.Status='CANCELED';
 await notify(pending.bank);
 const reopened=await req('/api/documents/'+pendingDoc.id,'GET',undefined,200,'buyer');
 assert.ok(!reopened.billing.activePayment);
 const retry=await start(pendingDoc,'video');
 assert.notEqual(retry.input.orderId,pending.input.orderId);
 assert.equal(starts(),initCount+1);

 // A fresh bank read may show an in-flight charge, then a confirmed payment.
 retry.bank.Status='AUTHORIZED';
 const processing=await cancel(retry.input);
 assert.equal(processing.document.billing.activePayment.orderId,retry.input.orderId);
 retry.bank.Status='CONFIRMED';
 const confirmed=await cancel(retry.input);
 assert.equal(confirmed.document.billing.state,'paid');
 assert.equal(cancels(),afterClose+1);

 // Two clicks must send one bank command. A reserved document is deletable
 // only after a verified terminal response.
 const draft=seed('buyer');
 const last=await start(draft);
 const remove=status=>req('/api/documents/'+draft.id,'PATCH',{action:'delete',revision:draft.revision},status,'buyer');
 await remove(409);
 const entered=Promise.withResolvers(),resume=Promise.withResolvers();
 cancelReply=async p=>{
  entered.resolve();
  await resume.promise;
  p.Status='CANCELED';
  return JSON.stringify(p);
 };
 const inFlight=cancel(last.input);
 try{
  await Promise.race([entered.promise,inFlight.then(()=>assert.fail('Cancel was not dispatched'))]);
  await cancel(last.input);
  assert.equal(cancels(),afterClose+2);
 }finally{resume.resolve();cancelReply=undefined;}
 assert.equal((await inFlight).status,'CANCELED');
 assert.equal((await remove(200)).deleted,true);
 assert.equal(cancels(),afterClose+2);

 // A definitive refusal must not unlock a new order or permanently block the
 // existing one, including when the follow-up read fails.
 const refused=await start(seed('buyer'));
 cancelReply=p=>JSON.stringify({Success:false,ErrorCode:'4',PaymentId:p.PaymentId});
 await cancel(refused.input,409);
 cancelReply=p=>{failNextRead=true;return JSON.stringify({Success:false,ErrorCode:'4',PaymentId:p.PaymentId});};
 await cancel(refused.input,409);
 cancelReply=undefined;
 const open=await req('/api/documents/'+refused.input.documentId,'GET',undefined,200,'buyer');
 assert.equal(open.billing.activePayment.canCancel,true);
 assert.equal(open.billing.activePayment.orderId,refused.input.orderId);
 assert.equal(open.billing.activePayment.url,refused.bank.PaymentURL);
 assert.equal((await cancel(refused.input)).status,'CANCELED');
 assert.ok(cancelIds.slice(-3).every(id=>id&&id.length<=30));
 assert.equal(new Set(cancelIds.slice(-3)).size,3);
}
try{
 const anonymous=await app.dispatchFetch('https://criterion.test/api/service-orders');
 assert.equal(anonymous.status,401);assert.ok(anonymous.headers.get('x-request-id'));checks++;
 for(const [user,char] of Object.entries(sessions)){db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)').bind(user,user+'@example.test','fixture','fixture','fixture',Date.now()).run();db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(createHash('sha256').update(char.repeat(64)).digest('hex'),user,Date.now()+3600000).run();}
 db.prepare("UPDATE accounts SET email_verified_at=? WHERE id='operator'").bind(Date.now()).run();
 const doc=seed();
 await req('/api/payments/checkout','POST',{documentId:doc.id},400);await checkout(doc,'video',409);
 await req('/api/payments/package','POST',{documentId:doc.id,packageId:'video'},400);
 await req('/api/payments/package','POST',{documentId:doc.id,packageId:'premium',acknowledge:true},400);
 await choose(doc,'video',404,'other');await req('/api/service-orders', 'GET',undefined,403);
 const saved=await choose(doc,'video');assert.equal(saved.selectedPackage,'video');assert.deepEqual(saved.facts,doc.facts);assert.equal((await req('/api/documents/'+doc.id)).selectedPackage,'video');
 await req('/api/payments/checkout','POST',{documentId:doc.id,packageId:'video',amount:19900},400);
 let started=await checkout(doc,'video');const old=payments.get('1');assert.equal(started.document.order.snapshot.amount,99900);
 old.Status='FORM_SHOWED';await notify(old);
 const beforeSwitch=bankCalls.length;
 const switched=await choose(doc,'consultation');
 assert.equal(switched.selectedPackage,'consultation');
 const reopened=await req('/api/documents/'+doc.id);
 assert.equal(reopened.selectedPackage,'consultation');
 assert.equal(reopened.billing.activePayment.packageId,'video');
 assert.equal(reopened.billing.activePayment.name,started.document.order.snapshot.name);
 assert.equal(reopened.billing.activePayment.url,old.PaymentURL);
 assert.equal(bankCalls.length,beforeSwitch,'A package selection never contacts the bank');
 await req('/api/documents/'+doc.id,'GET',undefined,404,'other');
 await checkout(doc,'consultation',409);
 assert.ok(bankCalls.slice(beforeSwitch).every(method=>method==='GetState'),'A payable order cannot be cancelled or duplicated by a package switch');
 assert.equal(count,1);
 old.Status='CANCELED';await notify(old);
 const afterCancel=await req('/api/documents/'+doc.id);
 assert.equal(afterCancel.selectedPackage,'consultation');
 assert.ok(!afterCancel.billing.activePayment);
 started=await checkout(doc,'consultation');assert.equal(count,2);await checkout(doc,'consultation');assert.equal(count,2);
 const paid=payments.get('2');paid.Status='CONFIRMED';await notify(paid,{Amount:19900},400);await notify(paid);await notify(paid);await notify(paid,{Status:'AUTHORIZED'});
 let current=await req('/api/documents/'+doc.id);assert.equal(current.billing.state,'paid');assert.equal(current.order.snapshot.amount,399900);assert.equal(current.order.snapshot.video,false);assert.equal(current.order.complete,false);assert.equal(current.order.snapshot.terms.length,3);
 await choose(doc,'contract',409);assert.equal((await checkout(doc,'consultation')).paymentUrl,null);assert.equal(count,2);
 let order=current.order;await req('/api/service-orders/'+order.id,'GET',undefined,404,'other');await req('/api/service-orders/'+order.id,'PATCH',{action:'video',url:'https://video.example.test/a',version:order.version},403);
 assert.equal(order.review.status,'waiting');
 await req('/api/service-orders/'+order.id+'/review','POST',{revision:current.revision,number:1,requestId:randomUUID()});
 const signaturePath='https://criterion.test/api/service-orders/'+order.id+'/signature';
 const cross=await app.dispatchFetch(signaturePath,{method:'PUT',headers:{...headers('operator'),Origin:'https://other.example.test','Content-Type':'application/pdf','X-Order-Version':String(order.version)},body:'%PDF-1.7 fixture'});
 assert.equal(cross.status,403);checks++;
 const crossPatch=await app.dispatchFetch(signaturePath.replace('/signature',''),{method:'PATCH',headers:{...headers('operator'),Origin:'https://other.example.test','Content-Type':'application/json'},body:JSON.stringify({action:'complete',version:order.version})});
 assert.equal(crossPatch.status,403);checks++;
 await signature(order,'client',403);
 order=await publish(order,true);
 assert.equal(order.signatureReady,true);
 assert.equal(order.complete,false);
 await signature({...order,version:0},'operator',409);
 const signed=await app.dispatchFetch(`https://criterion.test/api/service-orders/${order.id}/signature`,{headers:headers('client')});assert.equal(signed.status,200);assert.equal(signed.headers.get('x-content-type-options'),'nosniff');assert.match(signed.headers.get('content-disposition'),/^attachment;/);assert.match(await signed.text(),/%PDF-/);checks++;
 assert.equal((await app.dispatchFetch(`https://criterion.test/api/service-orders/${order.id}/signature`,{headers:headers('other')})).status,404);checks++;
 assert.equal((await app.dispatchFetch(`https://criterion.test/api/service-orders/${order.id}/document`,{headers:headers('operator')})).status,200);checks++;
 await req('/api/service-orders/'+order.id,'PATCH',{action:'video',url:'https://video.example.test/a',version:order.version},409,'operator');
 const offer={action:'offer',at:new Date(Date.now()+86400000).toISOString(),timezone:'Europe/Moscow',url:'https://meeting.example.test/private',version:order.version};
 await req('/api/service-orders/'+order.id,'PATCH',{...offer,timezone:'bogus'},400,'operator');
 order=await req('/api/service-orders/'+order.id,'PATCH',offer,200,'operator');assert.equal(order.consultationStatus,'offered');assert.equal(order.meetingUrl,null);
 await req('/api/service-orders/'+order.id,'PATCH',{action:'accept',version:order.version},403,'operator');
 order=await req('/api/service-orders/'+order.id,'PATCH',{action:'accept',version:order.version});assert.equal(order.consultationStatus,'scheduled');assert.equal(order.timezone,'Europe/Moscow');assert.ok(order.meetingUrl);
 await req('/api/service-orders/'+order.id,'PATCH',{action:'complete',version:order.version},409,'operator');
 db.prepare('UPDATE payment_orders SET consultation_at=? WHERE id=?').bind(new Date(Date.now()-7200000).toISOString(),order.id).run();
 order=await req('/api/service-orders/'+order.id,'PATCH',{action:'complete',version:order.version},200,'operator');assert.equal(order.complete,true);
 const video=seed();await choose(video,'video');await checkout(video,'video');
 const vp=payments.get('3');
 const beforeConfirmation=bankCalls.length;
 await choose(video,'contract');
 vp.Status='CONFIRMED';
 await notify(vp);
 const paidOriginal=await req('/api/documents/'+video.id);
 assert.equal(paidOriginal.billing.state,'paid');
 assert.equal(paidOriginal.selectedPackage,'video');
 assert.equal(paidOriginal.order.snapshot.id,'video');
 assert.equal(paidOriginal.order.snapshot.amount,99900);
 assert.ok(!paidOriginal.billing.activePayment);
 assert.equal((await checkout(video,'contract')).paymentUrl,null);
 assert.equal(bankCalls.length,beforeConfirmation);
 order=paidOriginal.order;assert.equal(order.complete,false);
 await req('/api/service-orders/'+order.id+'/review','POST',{revision:paidOriginal.revision,number:1,requestId:randomUUID()});
 order=await publish(order);
 await req('/api/service-orders/'+order.id,'PATCH',{action:'video',url:'invalid',version:order.version},400,'operator');
 await req('/api/service-orders/'+order.id,'PATCH',{action:'video',url:'https://user:pass@example.test',version:order.version},400,'operator');
 await req('/api/service-orders/'+order.id,'PATCH',{action:'video',url:'javascript:alert(1)',version:order.version},400,'operator');
 await req('/api/service-orders/'+order.id,'PATCH',{action:'video',url:'https://video.example.test/private',version:order.version},409,'operator');
 assert.equal((await req('/api/documents/'+video.id)).order.complete,false);
 order=await publishVideoFile(app,order.id,order.version,headers('operator'));
 assert.ok(order.complete&&order.videoFileReady&&!order.videoUrl);
 assert.equal(order.snapshot.consultationMinutes,0);
 assert.equal((await req('/api/documents/'+video.id)).order.videoUrl,order.videoUrl);
 const edits=await Promise.all(['one','two'].map(suffix=>app.dispatchFetch('https://criterion.test/api/service-orders/'+order.id,{
   method:'PATCH',headers:{...headers('operator'),'Content-Type':'application/json'},
   body:JSON.stringify({action:'video',version:order.version,url:'https://video.example.test/'+suffix}),
 })));
 assert.deepEqual(edits.map(r=>r.status).sort(),[409,409]);checks+=2;
 const savedVideo=await req('/api/documents/'+video.id);
 assert.ok(savedVideo.order.videoFileReady&&!savedVideo.order.videoUrl);
 assert.equal(savedVideo.order.version,order.version);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM order_service_events WHERE order_id=? AND action='video'").bind(order.id).first().n,1);

 const base=seed();await choose(base,'contract');await checkout(base,'contract');const bp=payments.get('4');assert.equal((await req('/api/documents/'+base.id)).order.paid,false);bp.Status='REJECTED';await notify(bp);assert.equal((await req('/api/documents/'+base.id)).billing.state,'unpaid');await checkout(base,'contract');const bp2=payments.get('5');bp2.Status='CONFIRMED';await notify(bp2);current=await req('/api/documents/'+base.id);assert.equal(current.order.complete,true);assert.equal(current.order.snapshot.amount,19900);
 const ordinary=await app.dispatchFetch('https://criterion.test/api/service-orders/'+current.order.id+'/document',{headers:headers('operator')});
 assert.equal(ordinary.status,404);checks++;
 await notify(vp,{Status:'REFUNDED'});await notify(vp);current=await req('/api/documents/'+video.id);assert.equal(current.order.paid,false);assert.equal(current.order.videoUrl,null);assert.equal(current.order.signatureReady,false);assert.equal(current.order.complete,false);await signature(current.order,'operator',409);
 assert.equal((await app.dispatchFetch(`https://criterion.test/api/service-orders/${current.order.id}/signature`,{headers:headers('client')})).status,404);checks++;
 assert.equal(db.prepare("SELECT COUNT(*) n FROM payment_events WHERE order_id=? AND status='CONFIRMED'").bind(paid.OrderId).first().n,1);
 const list=await req('/api/service-orders','GET',undefined,200,'operator');assert.equal(list.orders.length,2);
 const expiredDoc=seed();
 await choose(expiredDoc,'contract');
 const attempt=await checkout(expiredDoc,'contract');
 const expiring=payments.get(String(count));
 assert.equal(expiring.OrderId,attempt.document.order.id);
 db.prepare('UPDATE payment_orders SET payment_url=NULL WHERE id=?').bind(expiring.OrderId).run();
 const withoutLink=await choose(expiredDoc,'video');
 assert.equal(withoutLink.billing.activePayment.packageId,'contract');
 assert.equal(withoutLink.billing.activePayment.url,null);
 expiring.Status='DEADLINE_EXPIRED';
 await notify(expiring);
 const replacement=await checkout(expiredDoc,'video');
 assert.notEqual(replacement.document.order.id,attempt.document.order.id);
 await legacySignature();
 assert.equal(replacement.document.order.snapshot.id,'video');
 await customerCancellation();
 console.log(`Package integration checks passed: ${checks}. All three packages, fulfillment, isolation, selection, cancellation, refunds; no live calls.`);
}finally{await app.dispose();}
// Without approved operating terms, additional sales fail closed on the server.
const closed=await createTestApp({bindings:{...bindings,CRITERION_SERVICES_ENABLED:'false'},fetchMock:mock});
try{const db2=closed.database();db2.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)').bind('client','client@example.test','fixture','fixture','fixture',Date.now()).run();db2.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(createHash('sha256').update('a'.repeat(64)).digest('hex'),'client',Date.now()+600000).run();const doc=demoContract();doc.id=randomUUID();db2.prepare("INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,'unpaid')").bind(doc.id,'client',doc.title,doc.kind,'review',JSON.stringify(doc),doc.createdAt,doc.updatedAt).run();const r=await closed.dispatchFetch('https://criterion.test/api/payments/package',{method:'POST',headers:{...headers('client'),'Content-Type':'application/json'},body:JSON.stringify({documentId:doc.id,packageId:'video',acknowledge:true})});assert.equal(r.status,409);console.log('Unconfigured service sales are blocked.');}finally{await closed.dispose();}
