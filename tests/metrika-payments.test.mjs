import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../db/sqlite.mjs';
import {rememberMetrikaPayment,deliverMetrikaPayments} from '../lib/metrika-payments.mjs';
const publicUrl='https://criterion.andreyvitko.com';
function fixture(){
 const db=openDatabase(':memory:');
 function order(id,{confirmed=true,isTest=0,age=0}={}){
  const now=Date.now()-age;
  db.prepare("INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,is_test) VALUES(?,?,?,19900,'fixture','NEW',?,?,?)").bind(id,id,'owner',now,now,isTest).run();
  rememberMetrikaPayment(db,id,'1710232430899999999');
  if(confirmed)db.prepare("UPDATE payment_orders SET status='CONFIRMED' WHERE id=?").bind(id).run();
  if(confirmed)db.prepare("INSERT INTO payment_events(id,order_id,status,amount,created_at) VALUES(?,?,'CONFIRMED',19900,?)").bind(id,id,now).run();
 }
 return {db,order};
}
test('only confirmed real orders send payment_success, concurrent workers claim once',async()=>{
 const {db,order}=fixture();try{
 order('paid');order('pending',{confirmed:false});order('test',{isTest:1});order('expired',{age:13*3600000});
 const requests=[];const send=async(url,init)=>{requests.push({url,init});await new Promise(r=>setTimeout(r,10));return new Response('<!-- OK -->')};
 await Promise.all([deliverMetrikaPayments(db,{token:'fixture-secret',publicUrl,send}),deliverMetrikaPayments(db,{token:'fixture-secret',publicUrl,send})]);
 await deliverMetrikaPayments(db,{token:'fixture-secret',publicUrl,send});
 assert.equal(requests.length,1);const {url,init}=requests[0];assert.equal(url,'https://mc.yandex.ru/collect');assert.equal(init.method,'POST');
 assert.equal(init.body.get('ea'),'payment_success');assert.equal(init.body.get('tid'),'114907959');assert.equal(init.body.get('cid'),'1710232430899999999');
 assert.equal(init.body.get('ms'),'fixture-secret');assert.equal(init.body.has('order_id'),false);
 assert.equal(db.prepare("SELECT state FROM metrika_payments WHERE order_id='paid'").first().state,'sent');
 assert.equal(db.prepare("SELECT state FROM metrika_payments WHERE order_id='expired'").first().state,'expired');
 }finally{db.close()}
});
test('missing token, staging, ambiguous response and test orders cannot duplicate purchases',async()=>{
 const {db,order}=fixture();try{
 order('paid');let calls=0;const send=async()=>{calls++;throw new Error('private-provider-detail')};
 await deliverMetrikaPayments(db,{token:'',publicUrl,send});
 await deliverMetrikaPayments(db,{token:'secret',publicUrl:'https://stage.test',send});assert.equal(calls,0);
 await deliverMetrikaPayments(db,{token:'secret',publicUrl,send});await deliverMetrikaPayments(db,{token:'secret',publicUrl,send});
 assert.equal(calls,1);assert.equal(db.prepare("SELECT state FROM metrika_payments").first().state,'uncertain');
 }finally{db.close()}
});

test('Attribution expires at the existing deadlines without a token and never removes orders or evidence',async()=>{
 const {db,order}=fixture();
 const now=Date.now(), hour=3600000, week=7*24*hour;
 try{
  const time=(id,created,confirmed)=>{
   order(id,{confirmed:confirmed!==null});
   db.prepare('UPDATE payment_orders SET created_at=? WHERE id=?').bind(created,id).run();
   if(confirmed!==null)db.prepare('UPDATE payment_events SET created_at=? WHERE order_id=?').bind(confirmed,id).run();
  };
  time('open',now-week+1,null);
  time('old',now-week,null);
  time('expired',now-24*hour,now-12*hour);
  time('ontime',now-24*hour,now-12*hour+1);
  time('late',now-week-hour,now-hour);
  for(const [id,status] of [['canceled','CANCELED'],['refund','REFUNDED'],['failed','INIT_FAILED']]){
   time(id,now-hour,null);
   db.prepare('UPDATE payment_orders SET status=? WHERE id=?').bind(status,id).run();
  }
  for(const state of ['sent','uncertain','rejected','sending','expired']){
   time('was-'+state,now-hour,now-1000);
   db.prepare('UPDATE metrika_payments SET state=? WHERE order_id=?').bind(state,'was-'+state).run();
  }
  let calls=0;
  const opts={token:'',publicUrl,now,send:async()=>{calls++;return new Response('<!-- OK -->')}};
  await deliverMetrikaPayments(db,opts);
  const rows=()=>db.prepare('SELECT * FROM metrika_payments ORDER BY order_id').all().results;
  const seen=rows();
  assert.deepEqual(seen.filter(r=>r.client_id!==null).map(r=>r.order_id),['ontime','open']);
  for(const row of seen){
   if(row.order_id.startsWith('was-'))assert.equal(row.state,row.order_id.slice(4));
   else assert.equal(row.state,row.client_id===null?'expired':'pending');
  }
  await deliverMetrikaPayments(db,{...opts,publicUrl:'https://stage.test',token:'fixture-token'});
  assert.equal(calls,0);
  assert.deepEqual(rows(),seen);
  assert.equal(db.prepare('SELECT count(*) AS n FROM payment_orders').first().n,13);
  assert.equal(db.prepare('SELECT count(*) AS n FROM payment_events').first().n,8);
  await deliverMetrikaPayments(db,{...opts,now:now+1});
  assert.ok(rows().every(r=>r.client_id===null));
 }finally{db.close()}
});

test('Claim clears the client ID even if the worker loses the response or receives an error',async()=>{
 const {db,order}=fixture();
 try{
  for(const status of [200,400,503]){
   order('order-'+status);
   let claimed;
   await deliverMetrikaPayments(db,{token:'fixture',publicUrl,send:async()=>{
     claimed=db.prepare("SELECT state,client_id FROM metrika_payments WHERE order_id=?").bind('order-'+status).first();
     return new Response('<!-- OK -->',{status});
   }});
   assert.equal(claimed.state,'sending');assert.equal(claimed.client_id,null);
   const finished=db.prepare('SELECT state,client_id FROM metrika_payments WHERE order_id=?').bind('order-'+status).first();
   assert.equal(finished.state,status===200?'sent':status===400?'rejected':'uncertain');
   assert.equal(finished.client_id,null);
  }
  rememberMetrikaPayment(db,'order-200','1710232430899999999');
  assert.equal(db.prepare("SELECT client_id FROM metrika_payments WHERE order_id='order-200'").first().client_id,null);
 }finally{db.close()}
});
