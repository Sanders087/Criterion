import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openDatabase} from '../db/sqlite.mjs';
import {canAttributePurchase,flushMetrikaPurchases,metrikaClientId} from '../lib/metrika-purchases.mjs';

const origin = 'https://criterion.andreyvitko.com';
const clientId = '1710232430899999999';
const token = 'fixture-secret';
const empty = {sent:0,retried:0,dropped:0};

function fixture(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return db;
}

function seed(db, time, {status='CONFIRMED',testOrder=0,sku='video',amount=99998,confirmed=time}={}) {
  const order = randomUUID(), transaction = randomUUID();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,is_test,package_snapshot)
    VALUES(?,'PRIVATE_DOCUMENT','PRIVATE_OWNER',?,'123456',?,?,?,?,?)`).bind(order,amount,status,time,time,testOrder,
      JSON.stringify({id:sku,name:'PRIVATE_TITLE',terms:['PRIVATE_TERMS']})).run();
  if (confirmed!==null) db.prepare("INSERT INTO payment_events(id,order_id,status,amount,created_at) VALUES(?,?,'CONFIRMED',?,?)")
    .bind(randomUUID(),order,amount,confirmed).run();
  db.prepare('INSERT INTO metrika_purchases(order_id,client_id,transaction_id,created_at,confirmed_at) VALUES(?,?,?,?,?)')
    .bind(order,clientId,transaction,time,confirmed).run();
  return {order,transaction};
}

test('attribution requires production site, production bank and a single decimal client cookie', () => {
  const env = {AUTH_PUBLIC_URL:origin,TBANK_MODE:'live',METRIKA_MEASUREMENT_TOKEN:token};
  const config = {origin,terminalKey:'123456789', apiUrl:'https://securepay.tinkoff.ru/v2/'};
  assert.equal(canAttributePurchase(env,config),true);
  for (const edit of [{AUTH_PUBLIC_URL:'https://staging.test'}, {TBANK_MODE:'demo'}, {METRIKA_MEASUREMENT_TOKEN:' '}])
    assert.equal(canAttributePurchase({...env,...edit},config),false);
  for (const edit of [{origin:'https://staging.test'}, {terminalKey:'123456DEMO'}, {apiUrl:'https://rest-api-test.tinkoff.ru/v2/'}])
    assert.equal(canAttributePurchase(env,{...config,...edit}),false);
  assert.equal(metrikaClientId('session=private; _ym_uid='+clientId+'; _ym_d=1'),clientId);
  for (const cookie of [null, 'session=private', '_ym_uid=email@example.test','_ym_uid=123; _ym_uid='+clientId,
    '_ym_uid=1e18','_ym_uid='+clientId+'suffix'])
    assert.equal(metrikaClientId(cookie),undefined);
});

test('parallel workers send one allowlisted purchase; the accepted amount keeps its kopecks', async t => {
  const db = fixture(t), now=Date.now(), {order,transaction}=seed(db,now);
  let release;
  const blocked = new Promise(resolve => { release=resolve; });
  let observed;
  const flush = () => flushMetrikaPurchases({db,token,now:()=>now,fetchImpl:async (url,options) => {
    assert.equal(url,'https://mc.yandex.ru/collect');
    assert.equal(options.method,'POST');
    assert.equal(options.redirect,'error');
    observed = Object.fromEntries(options.body);
    await blocked;
    return new Response('<!-- OK -->');
  }});
  const first = flush();
  assert.deepEqual(await flush(),empty);
  release();
  assert.deepEqual(await first,{...empty,sent:1});
  assert.deepEqual(observed,{tid:'114907959',ms:token,cid:clientId,t:'event',dl:origin+'/',et:String(Math.floor(now/1000)),
    pa:'purchase',ti:transaction,tr:'999.98',cu:'RUB',pr1id:'video',pr1nm:'Договор с видеоразбором',pr1pr:'999.98',pr1qt:'1'});
  assert.notEqual(transaction,order);
  assert.deepEqual(await flush(),empty);
  assert.equal(db.prepare('SELECT count(*) AS n FROM metrika_purchases').first().n,0);
});

test('a retry retains the transaction ID and confirmation time; a refund before delivery removes the event', async t => {
  const db=fixture(t);
  let time=Date.now();
  const first=seed(db,time); const observed=[];
  const flush = (status) => flushMetrikaPurchases({db,token,now:()=>time,fetchImpl:async (_,opts) => {
    observed.push(Object.fromEntries(opts.body));
    return new Response(null,{status});
  }});
  assert.deepEqual(await flush(503),{...empty,retried:1});
  assert.deepEqual(await flush(200),empty);
  time+=16_000;
  assert.deepEqual(await flush(200),{...empty,sent:1});
  assert.deepEqual(observed[0],observed[1]);
  assert.equal(observed[1].ti,first.transaction);
  const refunded=seed(db,time);
  assert.deepEqual(await flush(429),{...empty,retried:1});
  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(refunded.order).run();
  time+=60_000;
  assert.deepEqual(await flush(200),{...empty,dropped:1});
  assert.equal(observed.length,3);
});

test('unconfirmed, expired, test, malformed and refunded orders cannot be sent; expiry also works without credentials', async t => {
  const db=fixture(t), time=Date.now(), past=time-13*3600_000;
  seed(db,past); seed(db,time-8*24*3600_000,{status:'NEW',confirmed:null});
  seed(db,time,{status:'PARTIAL_REFUNDED'}); seed(db,time,{testOrder:1});
  seed(db,time,{status:'AUTHORIZED',confirmed:null}); seed(db,time,{sku:'PRIVATE_PRODUCT'});
  let calls=0;
  const flush = key => flushMetrikaPurchases({db,token:key,now:()=>time,fetchImpl:async () => {calls++;return new Response();}});
  assert.deepEqual(await flush(''),{...empty,dropped:4});
  assert.deepEqual(await flush(token),{...empty,dropped:1});
  assert.equal(calls,0);
});

test('an empty queue is read-only and an open order can confirm after 13 hours', async t => {
  const db=fixture(t), time=Date.now();
  const flush = () => flushMetrikaPurchases({db,token,now:()=>time,fetchImpl:async()=>new Response()});
  db.prepare('PRAGMA query_only=ON').run();
  assert.deepEqual(await flush(),empty);
  db.prepare('PRAGMA query_only=OFF').run();
  const {order}=seed(db,time-13*3600_000,{status:'NEW',confirmed:null});
  db.prepare('PRAGMA query_only=ON').run();
  assert.deepEqual(await flush(),empty);
  db.prepare('PRAGMA query_only=OFF').run();
  db.prepare("UPDATE payment_orders SET status='CONFIRMED' WHERE id=?").bind(order).run();
  db.prepare("INSERT INTO payment_events(id,order_id,status,amount,created_at) VALUES(?,?,'CONFIRMED',99998,?)")
    .bind(randomUUID(),order,time).run();
  db.prepare('UPDATE metrika_purchases SET confirmed_at=? WHERE order_id=?').bind(time,order).run();
  assert.deepEqual(await flush(),{...empty,sent:1});
});

test('a rejected token can be corrected during the reporting window', async t => {
  const db=fixture(t);
  let time=Date.now();
  seed(db,time);
  const flush = key => flushMetrikaPurchases({db,token:key,now:()=>time,fetchImpl:async (_,options) =>
    new Response(null,{status:options.body.get('ms')===token?200:400})});
  assert.deepEqual(await flush('old-fixture-token'),{...empty,retried:1});
  time+=16_000;
  assert.deepEqual(await flush(token),{...empty,sent:1});
});

test('A confirmation after the original attribution deadline cannot revive a purchase', async t=>{
  const db=fixture(t), time=Date.now(), week=7*24*3600000;
  seed(db,time-week,{confirmed:time});
  seed(db,time-week-1,{confirmed:time});
  seed(db,time-week+1,{confirmed:time});
  let calls=0;
  const outcome=await flushMetrikaPurchases({db,token,now:()=>time,fetchImpl:async()=>{calls++;return new Response(null,{status:200})}});
  assert.equal(calls,1);
  assert.deepEqual(outcome,{sent:1,dropped:2,retried:0});
  assert.equal(db.prepare('SELECT count(*) AS n FROM payment_orders').first().n,3);
});
