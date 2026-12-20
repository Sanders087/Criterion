import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test',owner='customer',reviewer='andrey',admin='admin';
const terminal='fixtureDEMO',password='fixture-refund-test',pack=packageById('consultation');
const outbound=[],bindings={
  TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:password,TBANK_PUBLIC_URL:origin,
  TBANK_RECEIPT_MODE:'external',CRITERION_ADMIN_IDS:admin,CRITERION_REVIEWER_ID:reviewer,
  CRITERION_ORDER_OPERATORS:reviewer,CRITERION_CALENDAR_MODE:'mock',
};
const app=await createTestApp({bindings,fetchMock:{
  dispatch(req){outbound.push(new URL(req.url).origin);throw new Error('No external providers expected');},
}});
const db=app.database(),cookies=new Map(),now=Date.now(),day=86400000;
const denied=[403,404,409],zone='Europe/Moscow',schedule='/api/admin/schedule';
const hash=value=>createHash('sha256').update(value).digest('hex');
let checks=0;

function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(hash(token),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
async function request(path,actor,method='GET',body,status=200){
  const res=await app.dispatchFetch(origin+path,{method,headers:{
    origin,cookie:cookies.get(actor),'content-type':'application/json',
  },body:JSON.stringify(body)});
  const text=await res.text();
  checks++;
  assert.ok([status].flat().includes(res.status),method+' '+path+' as '+actor+' returned '+res.status+', expected '+status);
  if(res.ok)return JSON.parse(text);
  assert.doesNotMatch(text,/PRIVATE_|@example\.test|event_id|meet\.google|SQLITE_|consultation_bookings|calendar_mock_events/i);
}

// Exercise the same signed callback as the bank, without initiating a real payment.
async function notify(order,status,amount=10000){
  const data={TerminalKey:terminal,OrderId:order.id,PaymentId:order.paymentId,Status:status,
    Amount:status==='PARTIAL_REFUNDED'?amount:pack.amount,Success:true,ErrorCode:'0'};
  const signed={...data,Password:password};
  data.Token=hash(Object.keys(signed).sort().map(key=>String(signed[key])).join(''));
  const response=await app.dispatchFetch(origin+'/api/payments/tbank/notification',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
  });
  assert.equal(response.status,200);
  assert.equal(await response.text(),'OK');
  checks++;
}

async function purchase(paymentId){
  const id=randomUUID(),path='/api/service-orders/'+id;
  const doc=makeContract('services','form','Контрольный договор');
  doc.revision=1;
  doc.stage='review';
  doc.sections=[{id:'term',title:'Срок',content:'PRIVATE_CONTRACT_'+paymentId}];
  doc.versions.push(snapshot(doc,'Выбранная версия'));
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'unpaid','consultation')`)
    .bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,doc.createdAt,doc.updatedAt).run();
  db.prepare(`INSERT INTO payment_orders(id,operation_id,document_id,owner,active_document,amount,terminal_key,payment_id,
    status,status_rank,created_at,updated_at,package_snapshot) VALUES(?,?,?,?,?,?,?,?,'NEW',1,?,?,?)`)
    .bind(id,'o_'+randomUUID(),doc.id,owner,doc.id,pack.amount,terminal,paymentId,now,now,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Synthetic terms']})).run();
  const order={id,path,paymentId,document:'/api/documents/'+doc.id,refund:'/api/admin/orders/'+id+'/refund-access'};
  await notify(order,'CONFIRMED');
  await request(path+'/review',owner,'POST',{number:1,revision:1,requestId:randomUUID()});
  await request(path+'/messages',owner,'POST',{text:'PRIVATE_MESSAGE_'+paymentId,requestId:randomUUID()});
  return order;
}

async function publish(days){
  const start=Math.floor(now/day)*day+days*day+11*3600000;
  const result=await request(schedule,reviewer,'POST',{start,requestId:randomUUID()});
  const slot=result.slots.find(s=>s.start===start);
  assert.equal(slot?.state,'free');
  return slot;
}
const slotState=async slot=>(await request(schedule,reviewer)).slots.find(s=>s.id===slot.id)?.state;
const choice=slot=>({slotId:slot.id,method:'meet',zone,requestId:randomUUID()});
async function reserve(order,from,to){
  const booking=order.path+'/booking',initial=choice(from);
  const booked=await request(booking,owner,'POST',initial);
  assert.equal(booked.booking.start,from.start);
  const move={action:'reschedule',slotId:to.id,version:booked.version,requestId:randomUUID()};
  const result=await request(booking,reviewer,'PATCH',move);
  assert.equal(result.booking.start,to.start);
  assert.equal(result.order.access.consultation,true);
  assert.equal((await request(booking,owner)).booking.start,to.start);
  assert.equal((await request(booking,reviewer)).notification,'pending');
  Object.assign(order,{initial,move,slot:to});
}

function assertReservation(order,released){
  const row=db.prepare(`SELECT b.released_at,e.cancelled_at,b.slot_id,b.start_at,p.consultation_status,
    n.state,n.attempts,n.provider_id FROM consultation_bookings b
    JOIN payment_orders p ON p.id=b.order_id JOIN calendar_mock_events e ON e.id=b.event_id
    JOIN consultation_changes h ON h.order_id=b.order_id AND h.booking_request=b.request_id
    JOIN consultation_notifications n ON n.order_id=h.order_id AND n.request_id=h.request_id
    WHERE b.order_id=? AND h.request_id=?`).bind(order.id,order.move.requestId).first();
  assert.ok(row,'The booking, calendar event, move history and notification must survive a refund');
  assert.equal(row.slot_id,order.slot.id);
  assert.equal(row.start_at,order.slot.start);
  assert.equal(row.consultation_status,released?'revoked':'scheduled');
  assert.equal(row.state,released?'cancelled':'pending');
  assert.equal(row.attempts,0);
  assert.equal(row.provider_id,null);
  for(const time of [row.released_at,row.cancelled_at]){
    if(released)assert.ok(time>=now);
    else assert.equal(time,null);
  }
  return row;
}

async function restricted(order,billing){
  const pending=billing==='refund_pending',retained=billing==='paid',path=order.path;
  const doc=await request(order.document,owner);
  assert.equal(doc.billing.state,billing);
  assert.equal(doc.billing.locked,!retained);
  if(retained)assert.equal(doc.sections[0].content,'PRIVATE_CONTRACT_'+order.paymentId);
  else assert.doesNotMatch(JSON.stringify(doc),/PRIVATE_CONTRACT_/);
  for(const person of [owner,reviewer]){
    const state=await request(path,person);
    assert.deepEqual(state.access,{contract:retained,review:retained,video:false,consultation:false,pending});
    assert.ok(!state.bookingEnabled&&!state.bookingMethod);
    assert.equal(state.consultationAt,null);
    assert.equal(state.timezone,null);
    assert.equal(state.meetingUrl,null);
    await request(path+'/booking',person,'GET',undefined,denied);
    const review=await request(path+'/review',person,'GET',undefined,retained?200:denied);
    if(retained)assert.equal(review.snapshot.sections[0].content,'PRIVATE_CONTRACT_'+order.paymentId);
    const chat=await request(path+'/messages?version=0',person);
    assert.ok(chat.items.some(m=>m.text==='PRIVATE_MESSAGE_'+order.paymentId));
    assert.equal(chat.items.filter(m=>m.kind==='booked').length,1);
    assert.equal(chat.items.filter(m=>m.kind==='rescheduled').length,1);
    assert.equal(chat.updatedOrder.meetingUrl,null);
    assert.equal(chat.updatedOrder.consultationAt,null);
  }
  // Old idempotency keys and new commands with the current version both lose access.
  const {version}=await request(path,owner);
  await request(path+'/booking',owner,'POST',order.initial,denied);
  await request(path+'/booking',reviewer,'PATCH',order.move,denied);
  await request(path+'/booking',owner,'PATCH',{action:'cancel',version,requestId:randomUUID()},denied);
  await request(path,reviewer,'PATCH',{action:'offer',version,timezone:zone,
    at:new Date(order.slot.start).toISOString(),url:'https://example.test/PRIVATE_MEETING'},denied);
  assert.equal((await request(path,owner)).version,version);
}

try{
  for(const person of [owner,reviewer,admin])account(person);
  // Keep the mock reminder queued so the refund always happens before delivery.
  db.prepare(`CREATE TRIGGER defer_reminder AFTER INSERT ON consultation_notifications BEGIN
    UPDATE consultation_notifications SET next_at=NEW.next_at+3600000
      WHERE order_id=NEW.order_id AND request_id=NEW.request_id;
    END`).run();
  const first=await publish(3),second=await publish(4),third=await publish(5);
  const partial=await purchase('995001');
  await reserve(partial,first,second);
  await notify(partial,'PARTIAL_REFUNDED');
  const pending=await request(partial.refund,admin);
  assert.equal(pending.pending,true);
  assert.ok(pending.included.includes('consultation'));
  assert.equal(pending.history.length,0);
  await notify(partial,'PARTIAL_REFUNDED');
  assert.deepEqual(await request(partial.refund,admin),pending);
  await restricted(partial,'refund_pending');
  assert.equal(await slotState(second),'booked');
  assertReservation(partial,false);

  // The next move wakes up the mail worker while the first reminder is due but suspended.
  db.prepare('UPDATE consultation_notifications SET next_at=0 WHERE order_id=?').bind(partial.id).run();
  const full=await purchase('995002');
  await reserve(full,first,third);
  assertReservation(partial,false);
  assertReservation(full,false);

  const decision={version:pending.version,requestId:randomUUID(),revoked:['consultation'],
    reason:'Возврат стоимости консультации',confirmed:true};
  await request(partial.refund,reviewer,'POST',decision,403);
  const resolved=await request(partial.refund,admin,'POST',decision);
  assert.equal(resolved.pending,false);
  assert.deepEqual(resolved.revoked,['consultation']);
  assert.equal(resolved.history.length,1);
  assert.deepEqual(await request(partial.refund,admin,'POST',decision),resolved);
  await restricted(partial,'paid');
  const released=assertReservation(partial,true);
  assert.equal(await slotState(second),'free');
  assert.equal(await slotState(third),'booked');
  await notify(partial,'PARTIAL_REFUNDED');
  await notify(partial,'CONFIRMED');
  assert.deepEqual(await request(partial.refund,admin),resolved);
  assert.deepEqual(assertReservation(partial,true),released);

  // A new customer order can actually book the released time, including in the mock calendar.
  const next=await purchase('995003');
  const reused=await request(next.path+'/booking',owner,'POST',choice(second));
  assert.equal(reused.booking.start,second.start);
  assert.equal(reused.booking.status,'scheduled');
  await notify(full,'REFUNDED');
  await restricted(full,'refunded');
  const cancelled=assertReservation(full,true);
  assert.equal(await slotState(third),'free');
  await notify(full,'REFUNDED');
  await notify(full,'CONFIRMED');
  await request(full.refund,admin,'GET',undefined,409);
  assert.deepEqual(assertReservation(full,true),cancelled);
  const text='Вопрос после возврата';
  await request(full.path+'/messages',owner,'POST',{text,requestId:randomUUID()});
  const chat=await request(full.path+'/messages',reviewer);
  assert.equal(chat.status,'refunded');
  assert.equal(chat.items.filter(m=>m.kind==='refund').length,1);
  assert.ok(chat.items.some(m=>m.text===text));
  assert.equal((await request(next.path+'/booking',owner)).booking.start,second.start);
  // Amounts alone cannot choose an entitlement. The admin may withdraw the
  // original contract while leaving the paid consultation usable.
  await notify(next,'PARTIAL_REFUNDED');
  const held=await request(next.refund,admin);
  const input={version:held.version,requestId:randomUUID(),confirmed:true,
    reason:'Согласован возврат за исходный договор',revoked:['contract']};
  for(const revoked of [['contract','review','consultation'],['video'],['contract','contract']]){
    await request(next.refund,admin,'POST',{...input,revoked},400);
  }
  await request(next.refund,admin,'POST',{...input,confirmed:false},400);
  const [a,b]=await Promise.all([input,{...input,requestId:randomUUID()}].map(body=>
    request(next.refund,admin,'POST',body,[200,409])));
  assert.equal([a,b].filter(Boolean).length,1);
  const settled=await request(next.refund,admin);
  assert.deepEqual(settled.revoked,['contract']);
  const noContract=await request(next.document,owner);
  assert.equal(noContract.billing.locked,true);
  assert.doesNotMatch(JSON.stringify(noContract),/PRIVATE_CONTRACT_/);
  assert.equal(noContract.order.access.consultation,true);
  await request(next.document+'?preview=1',owner,'GET',undefined,403);
  await request(next.path+'/review',owner,'GET',undefined,404);
  await request(next.document+'/export?format=docx',owner,'GET',undefined,402);
  assert.equal((await request(next.path+'/booking',owner)).booking.start,second.start);

  // A different confirmed event suspends only until a new decision. An old
  // retry must not re-open the contract or reset the second decision.
  await notify(next,'PARTIAL_REFUNDED',20000);
  const further=await request(next.refund,admin);
  assert.equal(further.pending,true);
  assert.deepEqual(further.revoked,['contract']);
  await request(next.refund,admin,'POST',{...input,version:further.version,revoked:[],requestId:randomUUID()},400);
  const restored=await request(next.refund,admin,'POST',{...input,version:further.version,requestId:randomUUID(),
    reason:'Теперь также возвращена проверка',revoked:['contract','review']});
  await notify(next,'PARTIAL_REFUNDED');
  assert.deepEqual(await request(next.refund,admin),restored);
  assert.equal((await request(next.path+'/booking',owner)).booking.start,second.start);
  assert.equal(restored.history.length,2);
  assert.deepEqual(outbound,[]);
  console.log('Refund and consultation checks passed: '+checks+'. Signed callbacks, access, history, reminders and slot reuse verified.');
}finally{
  await app.dispose();
}
