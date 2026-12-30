import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createFetchMock,createTestApp} from './node-app.mjs';

const origin='https://criterion.test',terminal='fixtureDEMO',secret='fixture-guest-only';
const email='guest-checkout@example.test',existingEmail='established@example.test';
const bank=new Map(), mail=[], mock=createFetchMock();
let statusChecks=0, loseReplyFor=null;
const digest=value=>createHash('sha256').update(value).digest('hex');
function sign(data){
  const values=Object.entries({...data,Password:secret}).filter(([key,value])=>
    key!=='Token' && ['string','boolean','number'].includes(typeof value));
  return digest(values.sort(([a],[b])=>a.localeCompare(b)).map(([,value])=>String(value)).join(''));
}
mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/Init',method:'POST'}).reply(200,req=>{
  const data=JSON.parse(req.body);
  assert.equal(data.Token,sign(data));
  assert.equal(data.Amount,[19900,99900,399900,99900,99900,99900,99900,19900,99900][bank.size]);
  assert.equal(data.TerminalKey,terminal);
  const payment={OrderId:data.OrderId,PaymentId:String(1000+bank.size),TerminalKey:terminal,Success:true,
    ErrorCode:'0',Status:'NEW',Amount:data.Amount,PaymentURL:'https://securepay.tinkoff.ru/'+data.OrderId};
  bank.set(payment.PaymentId,payment);
  return JSON.stringify(payment);
}).persist();
mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/GetState',method:'POST'}).reply(200,req=>{
  const data=JSON.parse(req.body);
  assert.equal(data.Token,sign(data));
  statusChecks++;
  return JSON.stringify(bank.get(data.PaymentId));
}).persist();
mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/Cancel',method:'POST'}).reply(200,req=>{
  const data=JSON.parse(req.body),payment=bank.get(data.PaymentId);
  assert.equal(data.Token,sign(data));
  assert.equal(payment.Status,'NEW');
  payment.Status='CANCELED';
  throw new DOMException('Cancel reply lost after commit','TimeoutError');
}).persist();
mock.get('https://api.resend.com').intercept({path:'/emails',method:'POST'}).reply(200,req=>{
  const id=randomUUID();
  mail.push({...JSON.parse(req.body),key:req.headers['idempotency-key'],providerId:id});
  if(loseReplyFor && loseReplyFor===mail.at(-1).key){
    loseReplyFor=null;
    throw new DOMException('Lost reply','TimeoutError');
  }
  return JSON.stringify({id});
}).persist();

const app=await createTestApp({fetchMock:mock,bindings:{
  AUTH_PUBLIC_URL:origin,EMAIL_FROM:'Criterion <fixture@example.test>',RESEND_API_KEY:'synthetic-mail-key',
  TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:secret,TBANK_PUBLIC_URL:origin,
  TBANK_RECEIPT_MODE:'bank',TBANK_TAXATION:'usn_income',TBANK_TAX:'none',TBANK_PAYMENT_METHOD:'full_payment',
  TBANK_PAYMENT_OBJECT:'intellectual_activity',
  CRITERION_REVIEW_MARK_BASE64:(await import('node:fs')).readFileSync(new URL('./fixtures/review-test.png',import.meta.url),'base64'),
  CRITERION_ADMIN_IDS:'refund-admin',CRITERION_SERVICES_ENABLED:'true',CRITERION_ORDER_OPERATORS:'operator',CRITERION_REVIEWER_ID:'operator',
  CRITERION_SIGNATURE_TERMS:'Тестовая подпись.',CRITERION_VIDEO_TERMS:'Тестовое видео.',
  CRITERION_CONSULTATION_TERMS:'Тестовая консультация.',
}});
const db=app.database();
const account=address=>db.prepare('SELECT * FROM accounts WHERE email=?').bind(address).first();
const docOwner=id=>db.prepare('SELECT owner FROM documents WHERE id=?').bind(id).first().owner;
const orderFor=id=>db.prepare('SELECT id,owner,payment_id,status FROM payment_orders WHERE document_id=?').bind(id).first();
const registration=id=>db.prepare('SELECT * FROM checkout_emails WHERE order_id=?').bind(id).first();
const delivery=id=>db.prepare('SELECT state,provider_id,attachment IS NULL AS cleared FROM contract_mail WHERE order_id=?').bind(id).first();
const cookieFrom=response=>response.headers.get('set-cookie')?.split(';')[0];
let checks=0;
async function request(path,cookie='',body,status=200,headers={}){
  const response=await app.dispatchFetch(origin+path,{
    method:body?'POST':'GET',headers:{Origin:origin,cookie,'content-type':'application/json',...headers},
    body:body?JSON.stringify(body):undefined,
  });
  assert.ok([status].flat().includes(response.status),path+' returned '+response.status+', expected '+status);
  checks++;
  return response;
}
async function draft(marker,packageId='contract'){
  const response=await request('/api/documents','',{mode:'form',kind:'services'},201,{'X-Criterion-Guest':'1'});
  const cookie=cookieFrom(response), doc=await response.json();
  assert.ok(cookie?.startsWith('__Host-criterion_guest='));
  const documentId=doc.id, owner=docOwner(documentId);
  assert.match(owner,/^guest:/);
  const data=JSON.parse(db.prepare('SELECT body FROM documents WHERE id=?').bind(documentId).first().body);
  // Party-name emphasis uses the saved facts as well as the visible sections.
  data.facts.partyA='ООО «Тестовые услуги»';
  data.sections=[
    {id:'parties',title:'Стороны',content:data.facts.partyA+' в лице директора'},
    {id:'subject',title:'Предмет договора',content:marker},
  ];
  data.stage='review';
  db.prepare("UPDATE documents SET body=?,stage='review' WHERE id=?").bind(JSON.stringify(data),documentId).run();
  const workspace=await (await request('/api/workspace',cookie)).json();
  assert.equal(workspace.user,null);
  const choice={documentId,packageId,offerKey:workspace.packages[packageId].offerKey};
  await request('/api/payments/package',cookie,{...choice,acknowledge:true});
  return {cookie,owner,documentId,choice,path:'/api/documents/'+documentId};
}
async function exportWord(path,cookie,marker){
  const response=await request(path+'/export?format=docx',cookie);
  assert.match(response.headers.get('content-type'),/wordprocessingml\.document/);
  const bytes=Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0),0x04034b50);
  assert.ok(bytes.includes(Buffer.from(marker)));
  return bytes;
}
async function waitState(id,state,ms=10000){
  const deadline=Date.now()+ms;
  while(delivery(id)?.state!==state && Date.now()<deadline)await delay(40);
  const receipt=delivery(id);
  assert.equal(receipt?.state,state);
  return receipt;
}
async function waitForWord(orderId){
  // The bank callback can acknowledge the payment before the outbox worker finishes.
  const receipt=await waitState(orderId,'accepted');
  assert.equal(receipt.cleared,1);
  const documents=mail.filter(m=>m.attachments?.length);
  assert.equal(documents.length,1);
  const sent=documents[0];
  assert.deepEqual(sent.to,[email]);
  assert.equal(sent.key,'criterion-word-'+orderId);
  assert.equal(receipt.provider_id,sent.providerId);
  assert.equal(sent.attachments.length,1);
  const [file]=sent.attachments;
  assert.equal(file.filename,'criterion.docx');
  const bytes=Buffer.from(file.content,'base64');
  assert.ok(bytes.toString('base64')===file.content);
  // The synthetic order has no signature fields. There must be no embedded stamp or image.
  assert.ok(!/word\/media\/|<w:(drawing|pict)\b|<v:imagedata\b|печать|подпись/iu.test(bytes.toString('utf8')));
  return bytes;
}

try{
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
    .bind('operator','operator@example.test','credential','salt','recovery',Date.now()).run();
  db.prepare("UPDATE accounts SET email_verified_at=? WHERE id='operator'").bind(Date.now()).run();
  const first=await draft('PRIVATE_FIRST_ORDER');
  const second=await draft('PRIVATE_SECOND_ORDER','video');
  const checkout={...first.choice,receiptEmail:email};
  await request(first.path+'/export?format=docx',first.cookie,undefined,402);
  await request('/api/payments/checkout',first.cookie,first.choice,400);
  await request('/api/payments/checkout',second.cookie,checkout,[401,403,404]);
  assert.equal(bank.size,0);

  const started=await request('/api/payments/checkout',first.cookie,checkout);
  assert.ok(!cookieFrom(started)?.startsWith('__Host-criterion_session='));
  const customer=account(email);
  assert.ok(customer);
  assert.equal(customer.email_verified_at,null);
  for(const field of ['password_hash','salt','recovery_hash'])assert.equal(customer[field],'');
  const order=orderFor(first.documentId), saved=registration(order.id);
  assert.equal(order.status,'NEW');
  assert.equal(db.prepare('SELECT 1 FROM order_reviews WHERE order_id=?').bind(order.id).first(),null);
  assert.equal((await started.json()).document.billing.activePayment.deliveryEmail,email);
  await request('/api/payments/checkout',first.cookie,{...checkout,receiptEmail:'changed@example.test'},409);
  assert.equal(account('changed@example.test'),null);
  assert.equal(registration(order.id).email,email);
  assert.equal(order.owner,first.owner);
  assert.equal(saved.account_id,customer.id);
  assert.equal(saved.email,email);
  const retry=await request('/api/payments/checkout',first.cookie,checkout);
  assert.equal((await retry.json()).paymentUrl,bank.get(order.payment_id).PaymentURL);
  assert.equal(bank.size,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM payment_orders').first().n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').first().n,0);
  assert.equal((await (await request('/api/auth',first.cookie)).json()).user,null);
  assert.equal(mail.length,0);

  // The old claim path cannot switch a reserved guest order to an unrelated account.
  const existingId='other-client', secretToken='c'.repeat(64), customerCookie='__Host-criterion_session='+secretToken;
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(existingId,existingEmail,'credential','salt','recovery',Date.now(),Date.now()).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(digest(secretToken),existingId,Date.now()+600000).run();
  const previous=account(existingEmail);
  db.prepare("UPDATE accounts SET status='blocked' WHERE id=?").bind(existingId).run();
  const reviewer=account('operator@example.test');
  for(const receiptEmail of [existingEmail,'OPERATOR@example.test']){
    const denied=await request('/api/payments/checkout',second.cookie,{...second.choice,receiptEmail},409);
    assert.equal(cookieFrom(denied),undefined);
    const {requestId,...body}=await denied.json();
    assert.ok(requestId);
    assert.deepEqual(body,{code:'CONFLICT',error:'Не удалось оформить заказ. Проверьте адрес или обратитесь в поддержку.'});
    assert.equal(bank.size,1);
    assert.equal(orderFor(second.documentId),null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM checkout_emails').first().n,1);
  }
  assert.deepEqual(account('operator@example.test'),reviewer);
  db.prepare("UPDATE accounts SET status='active' WHERE id=?").bind(existingId).run();
  await request('/api/documents',customerCookie+'; '+first.cookie,{id:first.documentId},404,{'X-Criterion-Claim':'1'});
  assert.equal(docOwner(first.documentId),first.owner);
  await request(first.path,customerCookie,undefined,404);
  await request(first.path+'?preview=1',second.cookie,undefined,[401,403,404]);
  await request('/api/payments/status',second.cookie,{documentId:first.documentId},[401,403,404]);

  // A known email may receive a new purchase, but typing it must not grant an account session.
  const known=await request('/api/payments/checkout',second.cookie,{...second.choice,receiptEmail:existingEmail});
  assert.ok(!cookieFrom(known)?.startsWith('__Host-criterion_session='));
  assert.deepEqual(account(existingEmail),previous);
  assert.equal(registration(orderFor(second.documentId).id).account_id,existingId);
  assert.equal((await (await request('/api/workspace',second.cookie)).json()).user,null);
  assert.equal(mail.length,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM accounts').first().n,3);

  const payment=bank.get(order.payment_id);
  payment.Status='CONFIRMED';
  const notice={...payment};
  delete notice.PaymentURL;
  notice.Token=sign(notice);
  async function notify(data=notice){
    const confirmation=await app.dispatchFetch(origin+'/api/payments/tbank/notification',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
    });
    assert.equal(confirmation.status,200);
    assert.equal(await confirmation.text(),'OK');
    checks++;
  }
  await notify();
  // Delivery must happen without a browser return, login or status poll.
  const attachment=await waitForWord(order.id);
  // Avoid the five-second read throttle from the earlier checkout retry.
  db.prepare('UPDATE payment_orders SET checked_at=0 WHERE id=?').bind(order.id).run();
  const beforeCheck=statusChecks;
  const [statusResponse]=await Promise.all([
    request('/api/payments/status',first.cookie,{documentId:first.documentId}),notify(),
  ]);
  assert.equal(statusChecks,beforeCheck+1);
  const status=await statusResponse.json();
  assert.equal(status.status,'CONFIRMED');
  assert.equal(status.document.billing.locked,false);
  const bytes=await exportWord(first.path,first.cookie,'PRIVATE_FIRST_ORDER');
  assert.ok(attachment.equals(bytes),'Mailed DOCX must match the paid export byte for byte');
  await request(first.path+'/export?format=docx',second.cookie,undefined,[401,403,404]);
  await request(first.path+'/export?format=docx',customerCookie,undefined,404);
  assert.equal(account(email).email_verified_at,null);
  assert.equal((await (await request('/api/workspace',first.cookie)).json()).user,null);
  assert.equal(docOwner(first.documentId),first.owner);

  // The receipt can arrive before or after this link. Only the login message carries the fragment.
  await request('/api/auth/link','',{action:'request',email});
  const loginMessage=()=>mail.find(m=>m.to.includes(email)&&m.text?.includes('/auth#action=login&token='));
  const loginDeadline=Date.now()+5000;
  while(!loginMessage()&&Date.now()<loginDeadline)await delay(20);
  const message=loginMessage();
  const token=message?.text.match(/\/auth#action=login&token=([a-f0-9]{64})/)?.[1];
  assert.ok(token);
  const loggedIn=await request('/api/auth/link','',{action:'consume',token});
  const session=cookieFrom(loggedIn);
  assert.ok(session?.startsWith('__Host-criterion_session='));
  assert.ok(account(email).email_verified_at);
  assert.equal(docOwner(first.documentId),customer.id);
  assert.equal(orderFor(first.documentId).owner,customer.id);
  assert.equal(docOwner(second.documentId),second.owner);
  const workspace=await (await request('/api/workspace',session)).json();
  assert.deepEqual(workspace.documents.map(d=>d.id),[first.documentId]);
  assert.ok((await exportWord(first.path,session,'PRIVATE_FIRST_ORDER')).equals(bytes));
  await request(first.path,first.cookie,undefined,[401,403,404]);
  await request(first.path+'/export?format=docx',first.cookie,undefined,[401,403,404]);
  assert.equal(mail.filter(m=>m.attachments?.length).length,1);
  assert.equal(mail.filter(m=>m.key==='criterion-word-'+order.id).length,1);
  assert.equal(delivery(order.id).state,'accepted');
  assert.equal(delivery(order.id).cleared,1);
  assert.equal(orderFor(second.documentId).status,'NEW');
  assert.equal(delivery(orderFor(second.documentId).id),null);
  assert.ok(!mail.some(m=>m.to.includes(existingEmail)));
  // A lost provider response leaves the original Word bytes available for a later retry.
  const secondOrder=orderFor(second.documentId), key='criterion-word-'+secondOrder.id;
  bank.get(secondOrder.payment_id).Status='CONFIRMED';
  loseReplyFor=key;
  db.prepare('UPDATE payment_orders SET checked_at=0 WHERE id=?').bind(secondOrder.id).run();
  const paid=await (await request('/api/payments/status',second.cookie,{documentId:second.documentId})).json();
  assert.equal(paid.document.billing.locked,false);
  assert.equal(paid.document.order.review.status,'waiting');
  const reviewPath='/api/service-orders/'+secondOrder.id+'/review';
  const reviewBody={requestId:randomUUID(),number:1,revision:paid.document.revision};
  await request(reviewPath,first.cookie,reviewBody,[401,403,404]);
  const handoff=await (await request(reviewPath,second.cookie,reviewBody)).json();
  assert.equal(handoff.review.status,'submitted');
  const messagePath='/api/service-orders/'+secondOrder.id+'/messages';
  const chatBody={requestId:randomUUID(),text:'Вопрос из гостевой сессии'};
  const guestMessage=await (await request(messagePath,second.cookie,chatBody)).json();
  assert.equal(guestMessage.item.author,'customer');
  assert.equal((await waitState(secondOrder.id,'pending')).cleared,0);
  assert.equal(db.prepare('SELECT last_error FROM contract_mail WHERE order_id=?').bind(secondOrder.id).first().last_error,'MAIL_OUTCOME_UNKNOWN');
  const sent=mail.find(m=>m.key===key);
  assert.deepEqual(sent.to,[existingEmail]);
  assert.ok(Buffer.from(sent.attachments[0].content,'base64').includes(Buffer.from('PRIVATE_SECOND_ORDER')));
  db.prepare("UPDATE documents SET body=replace(body,'PRIVATE_SECOND_ORDER','CHANGED_AFTER_PAYMENT') WHERE id=?").bind(second.documentId).run();
  // Suspend delivery while the refunded service is unknown, preserving the original Word bytes.
  const partial={...bank.get(secondOrder.payment_id),Status:'PARTIAL_REFUNDED',Amount:10000};
  delete partial.PaymentURL;
  await notify({...partial,Token:sign(partial)});
  const suspended=await (await request(second.path,second.cookie)).json();
  assert.equal(suspended.billing.state,'refund_pending');
  assert.equal(suspended.billing.locked,true);
  assert.equal(suspended.order.paid,true);
  assert.equal(suspended.order.access.pending,true);
  assert.ok(!JSON.stringify(suspended).includes('CHANGED_AFTER_PAYMENT'));
  await request(second.path+'/export?format=docx',second.cookie,undefined,402);
  await request(second.path+'?preview=1',second.cookie,undefined,403);
  await request(reviewPath,second.cookie,undefined,[402,403,404,409]);
  const chatDuringHold=await (await request(messagePath,second.cookie)).json();
  assert.ok(chatDuringHold.items.some(item=>item.text===chatBody.text));
  assert.equal(delivery(secondOrder.id).cleared,0);
  db.prepare('UPDATE contract_mail SET next_at=0 WHERE order_id=?').bind(secondOrder.id).run();

  // A separate receipt address on a signed-in checkout must never receive the document.
  const third=await draft('PRIVATE_SIGNED_IN_ORDER','consultation');
  db.prepare('UPDATE documents SET owner=? WHERE id=?').bind(existingId,third.documentId).run();
  const receiptEmail='receipt-only@example.test';
  await request('/api/payments/checkout',customerCookie,{...third.choice,receiptEmail});
  const thirdOrder=orderFor(third.documentId),thirdKey='criterion-word-'+thirdOrder.id;
  const event={...bank.get(thirdOrder.payment_id),Status:'CONFIRMED'};
  delete event.PaymentURL;
  loseReplyFor=thirdKey;
  await notify({...event,Token:sign(event)});
  const sentBy=Date.now()+10000;
  while(!mail.some(m=>m.key===thirdKey) && Date.now()<sentBy)await delay(40);
  await waitState(thirdOrder.id,'pending');
  // A separate paid order forces an outbox pass over the already due suspended delivery.
  assert.equal(mail.filter(m=>m.key===key).length,1);
  assert.equal(delivery(secondOrder.id).cleared,0);
  assert.equal(db.prepare('SELECT attempts FROM contract_mail WHERE order_id=?').bind(secondOrder.id).first().attempts,1);
  assert.deepEqual(mail.find(m=>m.key===thirdKey)?.to,[existingEmail]);
  assert.ok(!mail.some(m=>m.to.includes(receiptEmail)));
  const consultation='/api/service-orders/'+thirdOrder.id;
  const beforeRefund=await (await request(third.path,customerCookie)).json();
  await request(consultation+'/review',customerCookie,{requestId:randomUUID(),number:1,revision:beforeRefund.revision});
  await request(consultation+'/messages',customerCookie,{requestId:randomUUID(),text:'Вопрос до возврата'});
  event.Status='REFUNDED';
  await notify({...event,Token:sign(event)});
  assert.equal((await waitState(thirdOrder.id,'cancelled')).cleared,1);
  assert.equal(mail.filter(m=>m.key===thirdKey).length,1);
  await request(third.path+'/export?format=docx',customerCookie,undefined,402);
  await request(third.path+'?preview=1',customerCookie,undefined,403);
  await notify({...event,Token:sign(event)});
  const closed=await (await request(third.path,customerCookie)).json();
  assert.equal(closed.billing.state,'refunded');
  assert.ok(!JSON.stringify(closed).includes('PRIVATE_SIGNED_IN_ORDER'));
  const history=await (await request(consultation+'/messages',customerCookie)).json();
  assert.equal(history.status,'refunded');
  assert.equal(history.items.filter(item=>item.kind==='refund').length,1);
  assert.ok(history.items.some(item=>item.text==='Вопрос до возврата'));
  await request(consultation+'/messages',customerCookie,{requestId:randomUUID(),text:'Вопрос после возврата'});
  await request(consultation+'/review',customerCookie,undefined,[402,403,404,409]);

  const operatorToken='d'.repeat(64),adminToken='e'.repeat(64),admin='__Host-criterion_session='+adminToken;
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind('refund-admin','refund-admin@example.test','fixture','fixture','fixture',Date.now(),Date.now()).run();
  for(const [id,value] of [['refund-admin',adminToken],['operator',operatorToken]]){
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(digest(value),id,Date.now()+600000).run();
  }
  const accessPath='/api/admin/orders/'+secondOrder.id+'/refund-access';
  const review=await (await request(accessPath,admin)).json();
  assert.equal(review.pending,true);
  assert.deepEqual(new Set(review.included),new Set(['contract','review','video']));
  const assign={version:review.version,requestId:randomUUID(),revoked:['video'],reason:'Возврат стоимости видеоразбора',confirmed:true};
  await request(accessPath,second.cookie,assign,[401,403]);
  await request(accessPath,'__Host-criterion_session='+operatorToken,assign,403);
  await request(accessPath,admin,assign,403,{Origin:'https://outside.test'});
  assert.equal((await (await request(accessPath,admin)).json()).version,review.version);
  db.prepare('UPDATE contract_mail SET next_at=0 WHERE order_id=?').bind(secondOrder.id).run();
  const decision=await (await request(accessPath,admin,assign)).json();
  assert.equal(decision.pending,false);
  assert.deepEqual(decision.revoked,['video']);
  // Delivery resumes from the local decision, without waiting for another bank event.
  assert.equal((await waitState(secondOrder.id,'accepted',22000)).cleared,1);
  await notify({...partial,Token:sign(partial)});
  const current=await (await request(accessPath,admin)).json();
  assert.deepEqual(current.revoked,['video']);
  assert.equal(current.version,decision.version);
  assert.equal(current.history.length,decision.history.length);
  const restored=await (await request(second.path,second.cookie)).json();
  assert.equal(restored.billing.locked,false);
  assert.deepEqual(restored.order.access,{contract:true,review:true,video:false,consultation:false,pending:false});
  await exportWord(second.path,second.cookie,'CHANGED_AFTER_PAYMENT');
  const retries=mail.filter(m=>m.key===key);
  assert.equal(retries.length,2);
  assert.ok(retries[0].attachments[0].content===retries[1].attachments[0].content,'Retry must send the original version');
  const synced=await (await request('/api/workspace',customerCookie)).json();
  assert.ok(synced.documents.some(d=>d.id===second.documentId));
  assert.ok(synced.documents.some(d=>d.id===third.documentId));
  await request(second.path,second.cookie,undefined,[401,403,404]);
  await request(reviewPath,second.cookie,undefined,[401,403,404]);
  await request(messagePath,second.cookie,undefined,[401,403,404]);
  const afterLogin=await (await request(messagePath,customerCookie,chatBody)).json();
  assert.equal(afterLogin.item.seq,guestMessage.item.seq);
  assert.equal(db.prepare('SELECT count(*) AS n FROM order_chat_mail WHERE order_id=?').bind(secondOrder.id).first().n,1);
  const frozen=await (await request(reviewPath,customerCookie)).json();
  assert.equal(frozen.snapshot.sections[1].content,'PRIVATE_SECOND_ORDER');
  for(const secret of [email,existingEmail,receiptEmail,token,'PRIVATE_SIGNED_IN_ORDER',sent.attachments[0].content]){
    assert.ok(!app.logs().includes(secret),'Private material leaked into logs');
  }
  // A verified partial refund can be the FIRST event. Save the original
  // document in the same transaction, but keep delivery blocked until allocation.
  for(const outcome of ['keep','revoke','full','closed','corrupt']){
    const marker='PRIVATE_AT_CHECKOUT_'+outcome;
    const pending=await draft(marker,'video');
    const orderBody={...pending.choice,receiptEmail:email};
    const bankCount=bank.size;
    await request('/api/payments/checkout',pending.cookie,{...orderBody,revision:99},409);
    assert.equal(bank.size,bankCount);
    await request('/api/payments/checkout',pending.cookie,{...orderBody,revision:0});
    const sale=orderFor(pending.documentId),reserved=()=>db.prepare('SELECT * FROM checkout_documents WHERE order_id=?').bind(sale.id).first();
    const before=reserved();
    assert.equal(before.verification,'pending');
    assert.equal(before.revision,0);
    const original=Buffer.from(before.attachment);
    assert.equal(digest(original),before.sha256);
    assert.ok(original.includes(Buffer.from(marker)));
    const signed=async(Status,Amount=99900)=>{
      const data={...bank.get(sale.payment_id),Status,Amount};delete data.PaymentURL;
      await notify({...data,Token:sign(data)});
    };
    const letters=()=>mail.filter(m=>m.key==='criterion-word-'+sale.id);
    if(outcome==='closed'){
      const cancel={documentId:pending.documentId,orderId:sale.id};
      await request('/api/payments/cancel',second.cookie,cancel,[401,403,404]);
      assert.equal(bank.get(sale.payment_id).Status,'NEW');
      const closed=await (await request('/api/payments/cancel',pending.cookie,cancel)).json();
      assert.equal(closed.status,'CANCELED');
      assert.ok(!closed.document.billing.activePayment);
      assert.equal(closed.document.billing.state,'unpaid');
      await signed('CANCELED');
      assert.equal(reserved().attachment,null);
      assert.equal(reserved().verification,'cancelled');
      assert.equal(delivery(sale.id),null);
      const replacement={documentId:pending.documentId,packageId:'contract'};
      await request('/api/payments/package',pending.cookie,{...replacement,acknowledge:true});
      const fresh=await (await request('/api/payments/checkout',pending.cookie,{...replacement,receiptEmail:email})).json();
      assert.notEqual(fresh.document.billing.activePayment.orderId,sale.id);
      assert.equal(fresh.document.billing.activePayment.deliveryEmail,email);
      assert.equal(fresh.document.order.snapshot.amount,19900);
      assert.ok(fresh.paymentUrl);
      await request('/api/payments/cancel',pending.cookie,cancel,409);
      continue;
    }
    if(outcome==='corrupt'){
      db.prepare("UPDATE checkout_documents SET attachment=x'00' WHERE order_id=?").bind(sale.id).run();
      await signed('CONFIRMED');
      assert.equal(delivery(sale.id).state,'failed');
      assert.equal(reserved().verification,'invalid');
      assert.equal(letters().length,0);
      continue;
    }
    if(outcome==='keep')db.prepare('UPDATE documents SET body=replace(body,?,?),revision=revision+1 WHERE id=?')
      .bind(marker,'PRIVATE_NEWER_DRAFT',pending.documentId).run();
    await signed('PARTIAL_REFUNDED',10000);
    await signed('PARTIAL_REFUNDED',10000);
    assert.equal(reserved().attachment,null);
    assert.equal(reserved().verification,outcome==='keep'?'changed':'matched');
    assert.equal(delivery(sale.id).state,'pending');
    assert.equal(letters().length,0);
    const decisionPath='/api/admin/orders/'+sale.id+'/refund-access';
    if(outcome==='full')await signed('REFUNDED',0);
    else{
      const summary=await (await request(decisionPath,admin)).json();
      // The first attempt has not yet started, even after the 23h retry window.
      db.prepare('UPDATE contract_mail SET created_at=created_at-86400000 WHERE order_id=?').bind(sale.id).run();
      const confirmation={...assign,version:summary.version,requestId:randomUUID(),revoked:[outcome==='keep'?'video':'contract']};
      await request(decisionPath,admin,confirmation);
      await request(decisionPath,admin,confirmation);
      await signed('PARTIAL_REFUNDED',10000);
    }
    await signed('CONFIRMED');
    if(outcome==='keep'){
      await waitState(sale.id,'accepted',22000);
      assert.equal(letters().length,1);
      assert.deepEqual(letters()[0].to,[email]);
      assert.ok(Buffer.from(letters()[0].attachments[0].content,'base64').equals(original));
    }else{
      assert.equal(delivery(sale.id).state,'cancelled');
      assert.equal(delivery(sale.id).cleared,1);
      assert.equal(letters().length,0);
    }
  }
  console.log('Guest checkout passed: '+checks+' local HTTP checks with mocked bank and mail. Word delivery, retry, refund, paid export, identity isolation and transfer verified.');
}finally{
  await app.dispose();
}
