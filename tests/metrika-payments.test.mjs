import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../db/sqlite.mjs';
import {rememberMetrikaPayment,deliverMetrikaPayments,metrikaClientId} from '../lib/metrika-payments.mjs';
const publicUrl='https://criterion.andreyvitko.com';
function fixture(){
 const db=openDatabase(':memory:');
 function order(id,{confirmed=true,isTest=0,age=0}={}){
  const now=Date.now()-age;
  db.prepare("INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,is_test) VALUES(?,?,?,19900,'fixture','NEW',?,?,?)").bind(id,id,'owner',now,now,isTest).run();
  rememberMetrikaPayment(db,id,'1710232430899999999');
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
test('client id accepts only numeric browser id on production',()=>{
 const before=process.env.AUTH_PUBLIC_URL;try{process.env.AUTH_PUBLIC_URL=publicUrl;
 assert.equal(metrikaClientId(new Request(publicUrl,{headers:{cookie:'x=1; _ym_uid=123456789'}})),'123456789');
 assert.equal(metrikaClientId(new Request(publicUrl,{headers:{cookie:'_ym_uid=private@example.com'}})),undefined);
 }finally{if(before===undefined)delete process.env.AUTH_PUBLIC_URL;else process.env.AUTH_PUBLIC_URL=before}
});
