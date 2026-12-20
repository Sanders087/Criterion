import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {demoContract} from '../lib/criterion/domain.ts';
import {createFetchMock,createTestApp} from './node-app.mjs';

// The server runs on loopback. All bank and Measurement Protocol requests are intercepted.
const origin='https://criterion.andreyvitko.com', terminal='12345678', secret='fixture-bank-password';
const attribution='_ym_uid=1710232430899999999';
const sessionSecret='8'.repeat(64);
const mock=createFetchMock(), bank=new Map(), hits=[];
let nextInitStatus='NEW';
function sign(data) {
  const fields=Object.entries({...data,Password:secret}).filter(([key,value])=>key!=='Token'&&
    ['string','number','boolean'].includes(typeof value)).sort(([a],[b])=>a.localeCompare(b,'en'));
  return createHash('sha256').update(fields.map(([,value])=>String(value)).join('')).digest('hex');
}
mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/Init',method:'POST'}).reply(200,req=>{
  const data=JSON.parse(req.body);
  assert.equal(data.Token,sign(data));
  const payment={OrderId:data.OrderId,PaymentId:String(bank.size+1),TerminalKey:terminal,Success:true,ErrorCode:'0',
    Status:nextInitStatus,Amount:data.Amount,PaymentURL:'https://securepay.tinkoff.ru/'+data.OrderId};
  nextInitStatus='NEW';
  bank.set(payment.PaymentId,payment);
  return JSON.stringify(payment);
}).persist();
mock.get('https://securepay.tinkoff.ru').intercept({path:'/v2/GetState',method:'POST'}).reply(200,req=>{
  const data=JSON.parse(req.body);
  assert.equal(data.Token,sign(data));
  return JSON.stringify(bank.get(data.PaymentId));
}).persist();
mock.get('https://mc.yandex.ru').intercept({path:'/collect',method:'POST'}).reply(200,req=>{
  hits.push(Object.fromEntries(new URLSearchParams(req.body)));
  return '<!-- OK -->';
}).persist();

const app=await createTestApp({fetchMock:mock,bindings:{AUTH_PUBLIC_URL:origin,TBANK_PUBLIC_URL:origin,
  TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:secret,TBANK_MODE:'live',TBANK_ENABLED:'true',TBANK_RECEIPT_MODE:'external',
  METRIKA_MEASUREMENT_TOKEN:'fixture-measurement-token',CRITERION_SERVICES_ENABLED:'true',
  CRITERION_REVIEW_MARK_BASE64:readFileSync(new URL('./fixtures/review-test.png',import.meta.url),'base64'),
  CRITERION_REVIEWER_ID:'operator',CRITERION_ORDER_OPERATORS:'operator',
  CRITERION_SIGNATURE_TERMS:'Условия подписи.',CRITERION_VIDEO_TERMS:'Условия видео.',
  CRITERION_CONSULTATION_TERMS:'Условия записи, Europe/Moscow.'}});
const db=app.database();
async function api(path,body,cookie=attribution,status=200) {
  const response=await app.dispatchFetch(origin+path,{method:body?'POST':'GET',
    headers:{Origin:origin,'Content-Type':'application/json',Cookie:'__Host-criterion_session='+sessionSecret+'; '+cookie},
    body:body?JSON.stringify(body):undefined});
  const data=await response.json();
  assert.equal(response.status,status,JSON.stringify(data));
  return data;
}
async function start(packageId='contract',cookie=attribution) {
  const doc=demoContract();
  doc.id=randomUUID(); doc.stage='review';
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state)
    VALUES(?,'client',?,?,?, ?,0,?,?,'unpaid')`).bind(doc.id,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt).run();
  const choice={documentId:doc.id,packageId,offerKey:(await api('/api/workspace')).packages[packageId].offerKey};
  await api('/api/payments/package',{...choice,acknowledge:true},cookie);
  await api('/api/payments/checkout',choice,cookie);
  return {doc:doc.id,choice,payment:[...bank.values()].at(-1)};
}
function pending(order) {
  return db.prepare('SELECT confirmed_at,transaction_id FROM metrika_purchases WHERE order_id=?').bind(order.OrderId).first();
}
async function notify(p,status,overrides={},expected=200,validSignature=true) {
  const data={...p,Status:status,...overrides}; delete data.PaymentURL;
  data.Token=validSignature?sign(data):'0'.repeat(64);
  const response=await app.dispatchFetch(origin+'/api/payments/tbank/notification',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  assert.equal(response.status,expected,await response.text());
}
try {
  for (const id of ['client','operator']) db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',Date.now()).run();
  db.prepare("UPDATE accounts SET email_verified_at=? WHERE id='operator'").bind(Date.now()).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(sessionSecret).digest('hex'),'client',Date.now()+180000).run();
  const first=await start('video');
  const signed=first.payment;
  await api('/api/payments/checkout',{...first.choice,existingOrderId:signed.OrderId});
  assert.equal(pending(signed).confirmed_at,null);
  const signedTransaction=pending(signed).transaction_id;
  await notify(signed,'CONFIRMED',{},403,false);
  await notify(signed,'CONFIRMED',{Amount:signed.Amount+1},400);
  await notify(signed,'AUTHORIZED');
  assert.equal(pending(signed).confirmed_at,null);
  db.prepare(`CREATE TRIGGER metrika_failed_grant BEFORE UPDATE OF billing_state ON documents
    WHEN NEW.billing_state='paid' BEGIN SELECT RAISE(ABORT,'fixture'); END`).run();
  await notify(signed,'CONFIRMED',{},500);
  assert.equal(pending(signed).confirmed_at,null);
  db.prepare('DROP TRIGGER metrika_failed_grant').run();
  await notify(signed,'CONFIRMED');
  await notify(signed,'CONFIRMED');

  const status=await start('consultation');
  const statusTransaction=pending(status.payment).transaction_id;
  status.payment.Status='CONFIRMED';
  assert.equal((await api('/api/payments/status',{documentId:status.doc})).status,'CONFIRMED');
  await notify(status.payment,'CONFIRMED');
  nextInitStatus='CONFIRMED';
  const instant=(await start()).payment;
  assert.equal(db.prepare('SELECT status FROM payment_orders WHERE id=?').bind(instant.OrderId).first().status,'CONFIRMED');
  const anonymous=(await start('contract','')).payment;
  await notify(anonymous,'CONFIRMED');
  assert.equal(pending(anonymous),null);
  const rejected=(await start()).payment;
  await notify(rejected,'CANCELED');
  assert.equal(pending(rejected),null);
  const refunded=(await start()).payment;
  await notify(refunded,'PARTIAL_REFUNDED',{Amount:100});
  assert.equal(pending(refunded),null);
  // The mock sees a hit before the worker consumes the response and commits
  // its outcome to SQLite. Wait for both operations, then check exact counts.
  const deadline=Date.now()+35_000;
  const pendingDelivery=()=>hits.filter(hit=>hit.pa==='purchase').length<3 ||
    hits.filter(hit=>hit.ea==='payment_success').length<3 ||
    db.prepare("SELECT count(*) AS n FROM metrika_payments WHERE state='sending'").first().n>0 ||
    db.prepare('SELECT count(*) AS n FROM metrika_purchases').first().n>0;
  while (Date.now()<deadline && pendingDelivery()) await new Promise(resolve=>setTimeout(resolve,100));
  const checkouts=hits.filter(hit=>hit.ea==='checkout_started');
  assert.equal(checkouts.length,4,'Only newly issued attributable bank links count once');
  for(const event of checkouts){
    assert.deepEqual(Object.keys(event).sort(),['cid','dl','ea','et','ms','t','tid']);
    assert.equal(event.dl,origin+'/');
    assert.equal(event.cid,'1710232430899999999');
  }
  assert.equal(hits.length,10,app.logs());
  const goals=hits.filter(hit=>hit.ea==='payment_success');
  assert.equal(goals.length,3);assert.ok(goals.every(hit=>!hit.pa&&!hit.tr&&hit.cid==='1710232430899999999'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM metrika_payments WHERE state='sent'").first().n,3);
  assert.equal(db.prepare('SELECT count(client_id) AS n FROM metrika_payments').first().n,0);
  const packages=new Map(hits.filter(hit=>hit.pa==='purchase').map(hit=>[hit.pr1id,hit]));
  assert.equal(packages.get('video')?.ti,signedTransaction);
  assert.equal(packages.get('consultation')?.ti,statusTransaction);
  for (const [id,amount] of [['contract','199.00'],['video','999.00'],['consultation','3999.00']]) {
    const hit=packages.get(id);
    assert.equal(hit?.tr,amount);
    assert.equal(hit.pr1pr,amount);
    assert.equal(hit.cu,'RUB');
    assert.equal(hit.dl,origin+'/');
    assert.equal(hit.cid,'1710232430899999999');
    assert.ok(![...bank.values()].some(payment=>payment.OrderId===hit.ti));
  }
  await notify(signed,'CONFIRMED');
  assert.equal(pending(signed),null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM metrika_purchases').first().n,0);
  console.log('Metrika payments: checkout, verified notifications, status checks, Init confirmation, exclusions and scheduled delivery passed.');
} finally { await app.dispose(); }
