import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFetchMock, createTestApp } from './node-app.mjs';
import { unresolvedPaymentCount } from '../lib/payment-reconciliation.mjs';

const origin='https://criterion.test';
const terminal='managementDEMO';
const records=new Map();
const cancellations=[];
const mock=createFetchMock();
for (const method of ['GetState','Cancel']) {
  mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/'+method,method:'POST'}).reply(200,async req=>{
    const data=JSON.parse(req.body);
    const record=records.get(data.PaymentId);
    assert.ok(record);
    assert.equal(data.TerminalKey,terminal);
    if(method==='GetState') {
      record.checks++;
      const result={Success:true,ErrorCode:'0',OrderId:record.id,PaymentId:data.PaymentId,Amount:19900,TerminalKey:terminal,Status:record.state};
      return JSON.stringify({...result,...record.override});
    }
    cancellations.push(data);
    assert.equal(data.Amount,19900);
    assert.match(data.ExternalRequestId,/^[0-9a-f-]{36}$/);
    if(record.lost) throw Error('Synthetic loss of the bank acknowledgement');
    if(record.refused) return JSON.stringify({Success:false,ErrorCode:'3002',TerminalKey:terminal,OrderId:record.id,PaymentId:data.PaymentId});
    if(record.gate) { record.started.resolve(); await record.gate.promise; }
    record.state=record.state==='CONFIRMED'?'REFUNDED':'CANCELED';
    return JSON.stringify({Success:true,ErrorCode:'0',OrderId:record.id,PaymentId:data.PaymentId,TerminalKey:terminal,
      Status:record.state,OriginalAmount:19900,NewAmount:0});
  }).persist();
}

const app=await createTestApp({fetchMock:mock,bindings:{TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,
  TBANK_PASSWORD:'isolated-test-only',CRITERION_ADMIN_IDS:'admin',CRITERION_SUPPORT_IDS:'support',PAYMENT_RECONCILIATION_ENABLED:'false'}});

try {
  const db=app.database(), tokens={admin:'a',support:'b',buyer:'c'};
  for(const [id,char] of Object.entries(tokens)){
    db.prepare(`INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,'h','s','r',1)`).bind(id,id+'@example.test').run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(
      createHash('sha256').update(char.repeat(64)).digest('hex'),id,Date.now()+3600000).run();
  }
  let sequence=133100;
  function seed(status='NEW',isTest=false) {
    const id=randomUUID(),doc=randomUUID(),paymentId=String(sequence++),amount=19900,paid=status==='CONFIRMED';
    db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state,is_test)
      VALUES(?,'buyer','fixture','services','review','{}','2026','2026',?,?)`).bind(doc,paid?'paid':'unpaid',Number(isTest)).run();
    db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,payment_id,status,status_rank,
      created_at,updated_at,payment_url,is_test) VALUES(?,?,'buyer',?,?,?,?,?,?,?,?,?,?)`)
      .bind(id,doc,doc,amount,terminal,paymentId,status,paid?20:1,Date.now()-400000,Date.now()-400000,'https://securepay.tinkoff.ru/fixture',Number(isTest)).run();
    const record={id,state:status,checks:0}; records.set(paymentId,record);
    return {id,doc,record,input:{action:paid?'refund':'close_or_refund',requestId:randomUUID(),confirmed:true,expectedStatus:status,expectedAmount:amount}};
  }
  async function request(url,method='GET',input,role='admin',siteOrigin=origin) {
    const headers={'Content-Type':'application/json',Origin:siteOrigin};
    if(role)headers.cookie='__Host-criterion_session='+tokens[role].repeat(64);
    const response=await app.dispatchFetch(origin+url,{method,headers,body:input?JSON.stringify(input):undefined});
    return {status:response.status,body:await response.json()};
  }
  const route=order=>'/api/admin/orders/'+order.id;
  const manage=(order,options={})=>request(route(order)+'/manage','POST',options.input||order.input,options.role,options.origin);
  const close=seed(), paid=seed('CONFIRMED'), test=seed('NEW',true);
  assert.deepEqual((await request(route(close))).body.paymentManagement.actions,['close_or_refund']);
  assert.deepEqual((await request(route(paid))).body.paymentManagement.actions,['refund']);
  assert.deepEqual((await request(route(close),'GET',undefined,'support')).body.paymentManagement.actions,[]);
  assert.deepEqual((await request(route(test))).body.paymentManagement.actions,[]);
  assert.equal((await manage(close,{role:null})).status,401);
  assert.equal((await manage(close,{role:'support'})).status,403);
  assert.equal((await manage(close,{role:'buyer'})).status,403);
  assert.equal((await manage(close,{origin:'https://other.invalid'})).status,403);
  assert.equal((await manage(close,{input:{...close.input,expectedAmount:1}})).status,409);
  assert.equal((await manage(close,{input:{...close.input,confirmed:false}})).status,400);
  assert.equal((await manage(test)).status,409);
  assert.equal(close.record.checks+test.record.checks,0);

  const changed=seed(); changed.record.state='CONFIRMED';
  assert.equal((await manage(changed)).status,409);
  assert.equal((await request(route(changed))).body.access,'paid');
  assert.equal(cancellations.length,0);

  const foreign=seed(); foreign.record.override={OrderId:randomUUID()};
  assert.equal((await manage(foreign)).status,502);
  assert.equal(cancellations.length,0);

  const canceled=await manage(close);
  assert.equal(canceled.status,200);assert.equal(canceled.body.status,'CANCELED');assert.equal(canceled.body.access,'unpaid');
  assert.deepEqual(canceled.body.paymentManagement,{actions:[],pending:false,lastOutcome:'completed'});
  assert.equal(canceled.body.events.filter(x=>x.action==='payment.close_or_refund_requested').length,1);
  assert.equal((await manage(close)).status,200);
  assert.equal(cancellations.length,1);
  assert.equal((await manage(paid,{input:{...paid.input,requestId:close.input.requestId}})).status,409);

  paid.record.started=Promise.withResolvers(); paid.record.gate=Promise.withResolvers();
  const first=manage(paid);
  await Promise.race([paid.record.started.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('mock Cancel not entered')),5000).unref())]);
  try {
    assert.equal((await manage(paid)).status,202);
    assert.equal((await manage(paid,{input:{...paid.input,requestId:randomUUID()}})).status,409);
    assert.equal(cancellations.length,2);
  } finally { paid.record.gate.resolve(); }
  const refunded=await first;
  assert.equal(refunded.status,200);assert.equal(refunded.body.status,'REFUNDED');assert.equal(refunded.body.access,'refunded');
  assert.deepEqual(refunded.body.paymentManagement.actions,[]);
  assert.equal((await manage(paid)).status,200);
  assert.equal(cancellations.length,2);

  const lost=seed('CONFIRMED');lost.record.lost=true;
  const unknown=await manage(lost);
  assert.equal(unknown.status,202);assert.equal(unknown.body.status,'CONFIRMED');assert.equal(unknown.body.access,'paid');
  assert.equal(unknown.body.paymentManagement.pending,true);
  assert.ok(unknown.body.events.some(e=>e.action==='payment.command_unconfirmed'));
  assert.ok((await request('/api/admin/orders?status=attention')).body.items.some(x=>x.id===lost.id));
  assert.ok(unresolvedPaymentCount(db)>0);
  assert.equal((await manage(lost)).status,202);assert.equal(cancellations.length,3);
  lost.record.state='REFUNDING';
  const inFlight=await request(route(lost)+'/reconcile','POST');
  assert.equal(inFlight.status,200);assert.equal(inFlight.body.paymentManagement.pending,true);
  assert.equal(inFlight.body.access,'paid');assert.equal(cancellations.length,3);
  db.prepare('UPDATE payment_orders SET checked_at=0 WHERE id=?').bind(lost.id).run();
  lost.record.state='REFUNDED';
  const reconciled=await request(route(lost)+'/reconcile','POST');
  assert.equal(reconciled.status,200);assert.equal(reconciled.body.access,'refunded');assert.equal(reconciled.body.paymentManagement.pending,false);
  assert.equal(cancellations.length,3);
  const refused=seed('CONFIRMED');refused.record.refused=true;
  assert.equal((await manage(refused)).status,409);
  const declined=await request(route(refused));
  assert.deepEqual(declined.body.paymentManagement,{actions:['refund'],pending:false,lastOutcome:'declined'});
  assert.equal(declined.body.access,'paid');
  assert.ok(declined.body.events.some(x=>x.action==='payment.command_declined'));
  assert.equal((await manage(refused)).status,409);
  assert.equal(cancellations.length,4);
  refused.record.refused=false;
  assert.equal((await manage(refused,{input:{...refused.input,requestId:randomUUID()}})).status,200);
  assert.equal(cancellations.length,5);

  console.log('Admin bank command checks passed: permissions, amount, current bank state, test isolation, full refund, concurrent replay and reconciliation after ambiguous acknowledgement. Mock bank only.');
} finally { await app.dispose(); }
