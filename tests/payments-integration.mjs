import {createTestApp,createFetchMock} from './node-app.mjs';
import {createHash,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const fetchMock=createFetchMock();fetchMock.disableNetConnect();
const terminal='fixtureDEMO',password='!fixture-not-real-Ж$"',cookie='__Host-criterion_session='+'a'.repeat(64),owner='payment-user';
const receiptEmails=[];const bankPayments=new Map();let initCount=0,checks=0,failAI=false,failInit=false,lostInit=false,unreceivedInit=false,failCheckOrder=false;
let failDetector=false,modelCalls=0,malformedDenial=false,lostCancel=false,cancelCount=0;
let detectorCalls=0,revisionResult='requested';
const revisionPasses=[];
const priceChange='Замените «PRIVATE-GENERATED-price» на «PRIVATE-UPDATED-price»';
const piiToken='fixture-pii-token-with-at-least-32-characters';
fetchMock.get('http://127.0.0.1:8100').intercept({path:'/analyze',method:'POST',headers:{authorization:'Bearer '+piiToken}}).reply(200,()=>{
  detectorCalls++;
  return JSON.stringify(failDetector?{error:'fixture failure'}:{profile:'ru-contract-v2',offsetUnit:'utf16',spans:[]});
}).persist();
const token=data=>createHash('sha256').update(Object.entries({...data,Password:password}).filter(([key,val])=>key!=='Token'&&val!==null&&['string','number','boolean'].includes(typeof val)).sort(([a],[b])=>a.localeCompare(b,'en')).map(([,val])=>String(val)).join('')).digest('hex');
for(const method of ['Init','GetState','CheckOrder','Cancel'])fetchMock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/'+method,method:'POST'}).reply(200,async options=>{
  const data=await new Response(options.body).json();try{assert.equal(data.Token,token(data));assert.equal(data.TerminalKey,terminal)}catch(e){console.error('Mock bank request validation failed:',e);throw e}
  if(method==='Init'){
    receiptEmails.push(data.Receipt.Email);initCount++;assert.equal(data.Amount,19900);assert.equal(data.PayType,'O');assert.equal(data.Receipt.Items[0].Amount,19900);assert.equal(data.DATA.OperationInitiatorType,'0');assert.equal(data.NotificationURL,'https://criterion.test/api/payments/tbank/notification');
    if(failInit)return JSON.stringify({Success:false,ErrorCode:failInit});
    if(unreceivedInit)return 'invalid-json';
    const payment={TerminalKey:terminal,Success:true,ErrorCode:'0',Amount:19900,OrderId:data.OrderId,PaymentId:String(1000+initCount),Status:'NEW',PaymentURL:'https://pay.linksecurepayment.com/'+data.OrderId};bankPayments.set(payment.PaymentId,payment);
    if(malformedDenial)return JSON.stringify({Success:false,ErrorCode:''});
    if (lostInit==='timeout') throw new DOMException('Fixture bank accepted the order before timeout','TimeoutError');
    return lostInit?'invalid-json':JSON.stringify(payment);
  }
  if(method==='CheckOrder'){
    if(failCheckOrder==='contradictory')return JSON.stringify({Success:false,ErrorCode:'335',OrderId:'different-order',Payments:[{PaymentId:'123'}]});
    if(failCheckOrder)return JSON.stringify({Success:false,ErrorCode:'999'});const payments=[...bankPayments.values()].filter(p=>p.OrderId===data.OrderId);return JSON.stringify(payments.length?{TerminalKey:terminal,Success:true,ErrorCode:'0',OrderId:data.OrderId,Payments:payments}:{Success:false,ErrorCode:'335'})}
  if(method==='Cancel'){cancelCount++;const payment=bankPayments.get(data.PaymentId);assert.equal(payment.Status,'NEW');payment.Status='CANCELED';return lostCancel?'invalid-json':JSON.stringify(payment)}
  return JSON.stringify(bankPayments.get(data.PaymentId)||{Success:false,ErrorCode:'7'});
}).persist();
fetchMock.get('https://api.openai.com').intercept({path:'/v1/chat/completions',method:'POST'}).reply(200,async options=>{
  modelCalls++;
  if(failAI==='timeout')throw new DOMException('Fixture model deadline','TimeoutError');
  if(failAI)return JSON.stringify({error:'fixture failure'});
  const request=await new Response(options.body).json(),input=JSON.parse(request.messages[1].content);
  let value;
  if(input.requestedChange){
    assert.equal(input.requestedChange,priceChange);
    revisionPasses.push(input.candidateDraft?'audit':'revision');
    value={sections:input.expectedSections.map(s=>{
      if(s.id==='price'&&revisionResult==='requested')return {...s,content:'PRIVATE-UPDATED-price'};
      // The auditor also tries to rewrite an unrelated section.
      if(s.id==='other'&&revisionResult!=='unchanged')return {...s,content:'PRIVATE-UNREQUESTED-other'};
      return s;
    }),issues:[]};
  }else if(input.expectedSections){
    value={sections:input.expectedSections.map(s=>({...s,content:'PRIVATE-GENERATED-'+s.id})),issues:[{id:'private',severity:'info',title:'Review',detail:'PRIVATE-REVIEW'}]};
  }else if(input.allowedFields){
    value={reply:'Какой срок согласован?',facts:{subject:'Тестовая услуга'},ready:true};
  }else value={issues:[{id:'check',severity:'info',title:'Проверено',detail:'PRIVATE-REVIEW'}]};
  return JSON.stringify({choices:[{message:{content:JSON.stringify(value)},finish_reason:'stop'}]});
}).persist();
const mf=await createTestApp({bindings:{PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:piiToken,OPENAI_API_KEY:'fixture-only',TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD_BASE64:Buffer.from(password,'utf8').toString('base64'),TBANK_PUBLIC_URL:'https://criterion.test',TBANK_RECEIPT_MODE:'bank',TBANK_TAXATION:'usn_income',TBANK_TAX:'none',TBANK_PAYMENT_METHOD:'full_payment',TBANK_PAYMENT_OBJECT:'intellectual_activity'},fetchMock});
async function request(path,method='GET',body,status=200,headers={}){
  if(path==='/api/payments/checkout')body={packageId:'contract',...body};
  const response=await mf.dispatchFetch('https://criterion.test'+path,{method,headers:{cookie,Origin:'https://criterion.test',...(body?{'content-type':'application/json'}:{}),...headers},body:body?JSON.stringify(body):undefined});
  const data=await response.json();assert.equal(response.status,status,JSON.stringify(data));checks++;return data;
}
async function notification(payment,changes={},expected=200){const body={...payment,...changes};delete body.PaymentURL;body.Token=token(body);const response=await mf.dispatchFetch('https://criterion.test/api/payments/tbank/notification',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(response.status,expected,await response.clone().text());if(expected===200)assert.equal(await response.text(),'OK');checks++;return response.headers.get('X-Request-ID');}
try{
 const db=mf.database();
  await db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)').bind(owner,'payments@example.test','test','test','test',Date.now()).run();
  await db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(createHash('sha256').update('a'.repeat(64)).digest('hex'),owner,Date.now()+600000).run();
  let doc=await request('/api/documents','POST',{kind:'services',mode:'ai'},201),path='/api/documents/'+doc.id;
  await request('/api/payments/checkout','POST',{documentId:doc.id},409);
  doc=await request(path,'PATCH',{action:'message',revision:doc.revision,text:'Подготовьте договор на услугу.'});assert.equal(doc.billing.locked,false);
  doc=await request(path,'PATCH',{action:'generate',revision:doc.revision});assert.equal(doc.billing.locked,true);assert.ok(!JSON.stringify(doc).includes('PRIVATE-'));assert.ok(doc.sections.every(s=>s.content===''));
  assert.match((await db.prepare('SELECT body FROM documents WHERE id=?').bind(doc.id).first()).body,/PRIVATE-GENERATED/);
  assert.ok(!JSON.stringify(await request(path)).includes('PRIVATE-'));
  await request(path+'/export?format=docx','GET',undefined,402);await request(path+'/export?format=txt','GET',undefined,402);
  for(const action of ['edit','revise','review','finalize','reopen','restore','save'])await request(path,'PATCH',{action,revision:doc.revision},402);
  await request('/api/payments/checkout','POST',{documentId:doc.id},401,{cookie:''});
  await request('/api/payments/checkout','POST',{documentId:randomUUID()},404);
  await request('/api/payments/checkout','POST',{documentId:doc.id,amount:1},400);
  await request('/api/payments/checkout','POST',{documentId:doc.id},403,{Origin:'https://evil.test'});
  await request('/api/payments/checkout','POST',{documentId:doc.id,receiptEmail:'invalid'},400);
  const selectContract = documentId => request('/api/payments/package','POST',{documentId,packageId:'contract',acknowledge:true});
  await selectContract(doc.id);
  const before=initCount;
  const attempts=await Promise.all([0,1].map(()=>mf.dispatchFetch('https://criterion.test/api/payments/checkout',{method:'POST',headers:{cookie,Origin:'https://criterion.test','content-type':'application/json'},body:JSON.stringify({documentId:doc.id,packageId:"contract",receiptEmail:"receipt@example.test"})})));
  assert.ok(attempts.every(r=>[200,409].includes(r.status)));assert.ok(attempts.some(r=>r.status===200));assert.equal(initCount,before+1);assert.equal(receiptEmails.at(-1),"receipt@example.test");const initialized=await attempts.find(r=>r.status===200).json();assert.match(initialized.paymentUrl,/securepay/);checks++;
  const payment=[...bankPayments.values()].find(p=>p.OrderId===initialized.paymentUrl.split('/').at(-1));assert.ok(payment);
  const readEvents=()=>mf.logs().split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line));
  const trace=db.prepare('SELECT operation_id FROM payment_orders WHERE id=?').bind(payment.OrderId).first().operation_id;
  assert.match(trace,/^o_[0-9a-f-]{36}$/);
  assert.notEqual(trace,'o_'+payment.OrderId);
  assert.ok(!mf.logs().includes(payment.OrderId));
  const initEvent=readEvents().find(e=>e.event==='payment.transport_completed'&&e.bankMethod==='Init'&&e.operationId===trace);
  assert.ok(initEvent?.requestId);
  await request(path,'PATCH',{action:'delete',revision:doc.revision},409);
  const bad={...payment,Status:'CONFIRMED',Token:'0'.repeat(64)};assert.equal((await mf.dispatchFetch('https://criterion.test/api/payments/tbank/notification',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(bad)})).status,403);checks++;
  await notification(payment,{Status:'CONFIRMED',Amount:1},400);await notification(payment,{Status:'CONFIRMED',PaymentId:'999999'},400);
  await db.prepare('UPDATE payment_orders SET reconcile_attempts=6 WHERE id=?').bind(payment.OrderId).run();
  const notificationRequestId=await notification(payment,{Status:'AUTHORIZED'});
  assert.equal(db.prepare('SELECT reconcile_attempts AS n FROM payment_orders WHERE id=?').bind(payment.OrderId).first().n,0);
  const webhook=readEvents().find(e=>e.event==='payment.notification_received'&&e.requestId===notificationRequestId);
  assert.equal(webhook?.operationId,initEvent.operationId);
  assert.notEqual(notificationRequestId,initEvent.requestId);checks++;
  assert.equal((await request(path)).billing.locked,true);
  payment.Status='CONFIRMED';
  await db.prepare("CREATE TRIGGER simulate_grant_failure BEFORE UPDATE OF billing_state ON documents WHEN NEW.billing_state='paid' BEGIN SELECT RAISE(ABORT,'fixture'); END").run();
  await db.prepare('UPDATE payment_orders SET reconcile_attempts=6 WHERE id=?').bind(payment.OrderId).run();
  const failedGrant=await notification(payment,{},500);
  assert.ok(readEvents().some(e=>e.event==='payment.access_grant_failed'&&e.requestId===failedGrant));
  assert.equal((await db.prepare('SELECT status FROM payment_orders WHERE id=?').bind(payment.OrderId).first()).status,'AUTHORIZED');
  assert.equal((await db.prepare('SELECT billing_state FROM documents WHERE id=?').bind(doc.id).first()).billing_state,'unpaid');
  const recovery=db.prepare('SELECT notification_failed_at,reconcile_attempts FROM payment_orders WHERE id=?').bind(payment.OrderId).first();
  assert.ok(recovery.notification_failed_at>0);assert.equal(recovery.reconcile_attempts,0);
  db.prepare('UPDATE payment_orders SET reconcile_attempts=3 WHERE id=?').bind(payment.OrderId).run();
  await notification(payment,{},500);
  assert.equal(db.prepare('SELECT reconcile_attempts AS n FROM payment_orders WHERE id=?').bind(payment.OrderId).first().n,3);
  await db.prepare('DROP TRIGGER simulate_grant_failure').run();
  const grantedId=await notification(payment,{Amount:'19900'});
  assert.ok(readEvents().some(e=>e.event==='payment.access_granted'&&e.requestId===grantedId));
  const duplicateId=await notification(payment);
  assert.ok(readEvents().some(e=>e.event==='payment.notification_duplicate'&&e.requestId===duplicateId));
  await notification(payment,{Status:'AUTHORIZED'});
  await notification(payment,{Status:'REJECTED',Success:false,ErrorCode:'5'});
  assert.equal((await db.prepare('SELECT status FROM payment_orders WHERE id=?').bind(payment.OrderId).first()).status,'CONFIRMED');checks++;
  doc=await request(path);assert.equal(doc.billing.locked,false);assert.equal(doc.billing.aiRemaining,2);assert.match(JSON.stringify(doc),/PRIVATE-GENERATED/);
  assert.equal((await db.prepare("SELECT COUNT(*) count FROM payment_events WHERE order_id=? AND status='CONFIRMED'").bind(payment.OrderId).first()).count,1);
  // A rejected revision cannot change the document, history, lock or paid quota.
  const revise={action:'revise',revision:doc.revision,text:priceChange};
  const storedDocument=()=>db.prepare('SELECT body,title,revision,ai_operations_used,lock_token,lock_until FROM documents WHERE id=?').bind(doc.id).first();
  const beforeRevision=storedDocument();
  assert.equal(beforeRevision.lock_token,null);assert.equal(beforeRevision.lock_until,null);
  assert.equal(doc.sections.filter(s=>s.id==='price'&&s.content==='PRIVATE-GENERATED-price').length,1);
  assert.equal(doc.sections.filter(s=>s.id==='other'&&s.content==='PRIVATE-GENERATED-other').length,1);
  const beforeValidation=[detectorCalls,modelCalls];
  for(const extra of [{facts:{price:'unrequested'}},{sections:doc.sections},{title:'unrequested'},{context:'unrequested'},{text:'  \n\t '}]){
    await request(path,'PATCH',{...revise,...extra},400);
    assert.deepEqual(storedDocument(),beforeRevision);
  }
  assert.deepEqual([detectorCalls,modelCalls],beforeValidation);
  const callsBeforePrivacy=modelCalls;failDetector=true;
  await request(path,'PATCH',revise,500);failDetector=false;
  assert.equal(modelCalls,callsBeforePrivacy);
  assert.deepEqual(storedDocument(),beforeRevision);
  for(const [failure,status] of [['invalid',500],['timeout',504]]){
    const calls=modelCalls;
    failAI=failure;await request(path,'PATCH',revise,status);failAI=false;
    assert.equal(modelCalls,calls+1);
    assert.deepEqual(storedDocument(),beforeRevision);
  }
  for(const result of ['other-only','unchanged']){
    const calls=modelCalls;
    revisionResult=result;
    await request(path,'PATCH',revise,400);
    assert.ok(modelCalls>calls);
    assert.deepEqual(storedDocument(),beforeRevision);
  }
  const unchanged=await request(path);
  assert.equal(unchanged.billing.aiRemaining,2);
  assert.deepEqual(unchanged.messages,doc.messages);
  assert.deepEqual(unchanged.versions,doc.versions);
  const expected=doc.sections.map(s=>s.id==='price'?{...s,content:'PRIVATE-UPDATED-price'}:s);
  revisionResult='requested';revisionPasses.length=0;
  const revised=await request(path,'PATCH',revise);
  assert.deepEqual(revisionPasses,['revision','audit']);
  assert.deepEqual(revised.sections,expected);
  assert.equal(revised.revision,doc.revision+1);
  assert.equal(revised.versions.length,doc.versions.length+1);
  assert.deepEqual(revised.versions.slice(0,-1),doc.versions);
  assert.deepEqual(revised.versions.at(-1).sections,expected);
  assert.equal(revised.billing.aiRemaining,1);
  const stored=storedDocument();
  assert.equal(stored.ai_operations_used,beforeRevision.ai_operations_used+1);
  assert.equal(stored.lock_token,null);assert.equal(stored.lock_until,null);
  doc=await request(path);
  assert.deepEqual(doc.sections,expected);
  assert.deepEqual(doc.versions,revised.versions);
  assert.equal(doc.billing.aiRemaining,1);
  const rev=doc.revision;const race=await Promise.all([0,1].map(()=>mf.dispatchFetch('https://criterion.test'+path,{method:'PATCH',headers:{cookie,'content-type':'application/json'},body:JSON.stringify({action:'review',revision:rev})})));assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);checks++;
  doc=await request(path);assert.equal(doc.billing.aiRemaining,0);
  await request(path,'PATCH',{action:'revise',revision:doc.revision,text:'Ещё правка'},402);await request(path,'PATCH',{action:'review',revision:doc.revision},402);
  doc=await request(path,'PATCH',{action:'edit',revision:doc.revision,sections:doc.sections});assert.equal(doc.billing.aiRemaining,0);
  assert.equal((await mf.dispatchFetch('https://criterion.test'+path+'/export?format=docx',{headers:{cookie}})).status,200);checks++;
  await notification(payment,{Status:'PARTIAL_REFUNDED',Amount:1000});await notification(payment,{Status:'CONFIRMED'});assert.equal((await request(path)).billing.state,'paid');
  await notification(payment,{Status:'REFUNDED'});await notification(payment,{Status:'CONFIRMED'});doc=await request(path);assert.equal(doc.billing.state,'refunded');assert.equal(doc.billing.aiRemaining,0);assert.ok(!JSON.stringify(doc).includes('PRIVATE-'));
  await request(path+'/export?format=docx','GET',undefined,402);await request('/api/payments/checkout','POST',{documentId:doc.id},409);
  // Bank may accept Init and return a malformed denial. Never reserve a second order in that case.
  let ambiguous = await request('/api/documents','POST',{kind:'services',mode:'ai'},201);
  ambiguous = await request('/api/documents/'+ambiguous.id,'PATCH',{action:'generate',revision:0});
  await selectContract(ambiguous.id);
  const beforeAmbiguous = initCount;
  malformedDenial = true;
  const ambiguousResult = await request('/api/payments/checkout','POST',{documentId:ambiguous.id},502);
  malformedDenial = false;
  assert.equal(ambiguousResult.code,'PAYMENT_CHECK_REQUIRED');
  assert.equal((await request('/api/documents/'+ambiguous.id)).billing.checkRequired,true);
  await request('/api/payments/checkout','POST',{documentId:ambiguous.id},409);
  const reservations = await db.prepare('SELECT id,status,active_document FROM payment_orders WHERE document_id=?').bind(ambiguous.id).all();
  assert.equal(reservations.results.length,1);
  assert.equal(reservations.results[0].active_document,ambiguous.id);
  assert.equal(reservations.results[0].status,'INIT_OUTCOME_UNKNOWN');
  assert.equal(initCount,beforeAmbiguous+1);checks++;
  // A lost Init response is reconciled by its immutable OrderId, without another Init.
  let second=await request('/api/documents','POST',{kind:'services',mode:'ai'},201);second=await request('/api/documents/'+second.id,'PATCH',{action:'generate',revision:0});
  await selectContract(second.id);lostInit='timeout';const beforeLost=initCount;
  const timeoutResult=await request('/api/payments/checkout','POST',{documentId:second.id},502);lostInit=false;
  assert.equal(timeoutResult.code,'PAYMENT_CHECK_REQUIRED');
  assert.ok(readEvents().some(e=>e.event==='payment.init_outcome_unknown' && e.errorCode==='BANK_TIMEOUT' && e.requestId===timeoutResult.requestId));
  const lost=[...bankPayments.values()].at(-1);lost.Status='CONFIRMED';await db.prepare('UPDATE payment_orders SET created_at=?,checked_at=0 WHERE id=?').bind(Date.now()-60000,lost.OrderId).run();
  const recovered=await request('/api/payments/status','POST',{documentId:second.id});assert.equal(recovered.document.billing.state,'paid');assert.equal(initCount,beforeLost+1);checks++;
  // The original committed event survives legitimate deletion. A duplicate never recreates the document.
  await request('/api/documents/'+second.id,'PATCH',{action:'delete',revision:recovered.document.revision});
  const archivedNotification=await notification(lost);
  assert.ok(readEvents().some(e=>e.event==='payment.notification_duplicate'&&e.requestId===archivedNotification));
  assert.equal(db.prepare('SELECT id FROM documents WHERE id=?').bind(second.id).first(),null);
  assert.equal(db.prepare('SELECT status FROM payment_orders WHERE id=?').bind(lost.OrderId).first().status,'CONFIRMED');
  // A first confirmation with a missing access target must still roll back and request replay.
  const orphanId=randomUUID(),absentDoc=randomUUID();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,payment_id,status,status_rank,created_at,updated_at)
    VALUES(?,?,?,?,19900,?,'999801','AUTHORIZED',10,?,?)`).bind(orphanId,absentDoc,owner,absentDoc,terminal,Date.now(),Date.now()).run();
  await notification({...lost,OrderId:orphanId,PaymentId:'999801'}, {},500);
  assert.equal(db.prepare('SELECT status FROM payment_orders WHERE id=?').bind(orphanId).first().status,'AUTHORIZED');
  assert.equal(db.prepare('SELECT count(*) AS n FROM payment_events WHERE order_id=?').bind(orphanId).first().n,0);
  // An unshown NEW link is safely cancelled before retry; charged payments are never auto-refunded.
  let third=await request('/api/documents','POST',{kind:'services',mode:'ai'},201);third=await request('/api/documents/'+third.id,'PATCH',{action:'generate',revision:0});
  await selectContract(third.id);lostInit=true;
  await request('/api/payments/checkout','POST',{documentId:third.id},502);lostInit=false;
  const orphan=[...bankPayments.values()].at(-1);await db.prepare('UPDATE payment_orders SET created_at=?,checked_at=0 WHERE id=?').bind(Date.now()-60000,orphan.OrderId).run();
  const cancelsBefore=cancelCount;lostCancel=true;
  await request('/api/payments/status','POST',{documentId:third.id},502);lostCancel=false;
  assert.equal(cancelCount,cancelsBefore+1);
  await db.prepare('UPDATE payment_orders SET checked_at=0 WHERE id=?').bind(orphan.OrderId).run();
  const canceled=await request('/api/payments/status','POST',{documentId:third.id});assert.equal(cancelCount,cancelsBefore+1);assert.equal(canceled.status,'CANCELED');assert.equal(canceled.document.billing.state,'unpaid');
  const retry=await request('/api/payments/checkout','POST',{documentId:third.id});assert.ok(retry.paymentUrl);assert.notEqual(retry.paymentUrl,orphan.PaymentURL);
  // A request that never reached the bank may recover only after an explicit 335,
  // beyond the grace period. A generic failure must not create a second payment.
  let fourth=await request('/api/documents','POST',{kind:'services',mode:'ai'},201);fourth=await request('/api/documents/'+fourth.id,'PATCH',{action:'generate',revision:0});
  await selectContract(fourth.id);unreceivedInit=true;
  await request('/api/payments/checkout','POST',{documentId:fourth.id},502);unreceivedInit=false;
  const missing=await db.prepare('SELECT id FROM payment_orders WHERE document_id=?').bind(fourth.id).first();
  await db.prepare('UPDATE payment_orders SET created_at=?,checked_at=0 WHERE id=?').bind(Date.now()-60000,missing.id).run();
  const recent=await request('/api/payments/status','POST',{documentId:fourth.id});assert.equal(recent.status,'INIT_OUTCOME_UNKNOWN');
  await db.prepare('UPDATE payment_orders SET created_at=?,checked_at=0 WHERE id=?').bind(Date.now()-180000,missing.id).run();failCheckOrder=true;
  const beforeRetry=initCount;await request('/api/payments/checkout','POST',{documentId:fourth.id},502);assert.equal(initCount,beforeRetry);failCheckOrder=false;
  await db.prepare('UPDATE payment_orders SET checked_at=0 WHERE id=?').bind(missing.id).run();
  const firstMissing=await request('/api/payments/status','POST',{documentId:fourth.id});
  assert.equal(firstMissing.status,'INIT_OUTCOME_UNKNOWN');
  await db.prepare('UPDATE payment_orders SET checked_at=0,first_missing_at=? WHERE id=?').bind(Date.now()-31000,missing.id).run();
  failCheckOrder='contradictory';
  const contradiction=await request('/api/payments/status','POST',{documentId:fourth.id},502);failCheckOrder=false;
  assert.equal(contradiction.code,'PAYMENT_CHECK_REQUIRED');
  const retained=await db.prepare('SELECT active_document,first_missing_at FROM payment_orders WHERE id=?').bind(missing.id).first();
  assert.equal(retained.active_document,fourth.id);assert.equal(retained.first_missing_at,0);
  await db.prepare('UPDATE payment_orders SET checked_at=0 WHERE id=?').bind(missing.id).run();
  await request('/api/payments/checkout','POST',{documentId:fourth.id},409);
  assert.equal(initCount,beforeRetry);
  await db.prepare('UPDATE payment_orders SET checked_at=0,first_missing_at=? WHERE id=?').bind(Date.now()-31000,missing.id).run();
  const closed=await request('/api/payments/status','POST',{documentId:fourth.id});
  assert.equal(closed.status,'INIT_FAILED');assert.ok(!closed.document.billing.checkRequired);
  const retried=await request('/api/payments/checkout','POST',{documentId:fourth.id});assert.ok(retried.paymentUrl);assert.equal(initCount,beforeRetry+1);assert.equal(retried.document.billing.state,'unpaid');
  assert.equal((await db.prepare('SELECT status FROM payment_orders WHERE id=?').bind(missing.id).first()).status,'INIT_FAILED');checks++;
  // Documented request-validation refusals release the reservation; internal/duplicate replies keep it.
  let rejected=await request('/api/documents','POST',{kind:'services',mode:'ai'},201);
  rejected=await request('/api/documents/'+rejected.id,'PATCH',{action:'generate',revision:0});
  await selectContract(rejected.id);
  failInit='64';const knownRejection=await request('/api/payments/checkout','POST',{documentId:rejected.id},502);
  assert.equal(knownRejection.code,'BANK_REQUEST_REJECTED');
  assert.equal((await db.prepare('SELECT active_document FROM payment_orders WHERE document_id=?').bind(rejected.id).first()).active_document,null);
  failInit='20';const uncertain=await request('/api/payments/checkout','POST',{documentId:rejected.id},502);
  assert.equal(uncertain.code,'PAYMENT_CHECK_REQUIRED');
  assert.equal((await db.prepare('SELECT status FROM payment_orders WHERE active_document=?').bind(rejected.id).first()).status,'INIT_OUTCOME_UNKNOWN');
  failInit=false;
  console.log(`Payment integration checks passed: ${checks}. No real bank or AI calls.`);
}finally{await mf.dispose()}
