import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {appointmentLabel} from '../lib/criterion/consultation-notices.ts';
import {createTestApp} from './node-app.mjs';
import {bindingsGoogle,calendarFake} from './google-fixture.mjs';

const origin='https://criterion.test',owner='buyer',actor='reviewer',zone='Europe/Moscow';
const hour=3_600_000,day=24*hour,now=Date.now(),base=Math.floor(now/day)*day+3*day+11*hour;
const google=calendarFake();
const terminal='fixtureDEMO',password='fixture-google-auth';
const bindings={TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:password,TBANK_PUBLIC_URL:origin,
  TBANK_RECEIPT_MODE:'external',...bindingsGoogle,CRITERION_REVIEWER_ID:actor,CRITERION_ORDER_OPERATORS:'operator',
  CRITERION_ADMIN_IDS:'admin',RESEND_API_KEY:'FAKE_CALENDAR_MAIL',EMAIL_FROM:'Criterion <mail@example.test>'};
const app=await createTestApp({bindings,fetchMock:google});
const db=app.database(),cookies=new Map(),id=randomUUID(),admin='/api/admin/schedule';
const order='/api/service-orders/'+id,booking=order+'/booking',denied=[401,403,404,409];
let checks=0;

function account(name){
  const token=randomBytes(32).toString('hex');
  db.prepare("INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,'fixture','fixture','fixture',?,?)")
    .bind(name,name+'@example.test',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),name,now+600_000).run();
  cookies.set(name,'__Host-criterion_session='+token);
}

function purchase(){
  const pack=packageById('consultation');
  const doc=makeContract('services','form','PRIVATE_CALENDAR_TITLE');
  doc.revision=1;
  doc.stage='review';
  doc.sections=[{id:'term',title:'Предмет',content:'PRIVATE_CALENDAR_CONTRACT'}];
  doc.versions.push(snapshot(doc,'PRIVATE_CALENDAR_VERSION'));
  db.prepare("INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package) VALUES(?,?,?,?,?,?,1,?,?,'paid','consultation')")
    .bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,doc.updatedAt).run();
  db.prepare("INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot) VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)")
    .bind(id,doc.id,owner,doc.id,pack.amount,now,now,JSON.stringify({...pack,contents:packageContents(pack),terms:['PRIVATE_CALENDAR_TERMS']})).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,now,now+2*day).run();
}

async function request(path,who=owner,{method='GET',body,status=200,from=origin}={}){
  const res=await app.dispatchFetch(origin+path,{
    method,headers:{origin:from,cookie:cookies.get(who)||'','content-type':'application/json'},body:JSON.stringify(body),
  });
  const raw=await res.text();
  checks++;
  assert.ok([status].flat().includes(res.status),method+' '+path+' as '+who+' returned '+res.status+', expected '+status);
  assert.doesNotMatch(raw,/FAKE_CALENDAR|SYNTHETIC_PROVIDER_ERROR|consultations@example\.test|extra@example\.test|criterionEvent|calendar_hash|calendar_jobs/);
  if(!res.ok){
    assert.doesNotMatch(raw,/PRIVATE_CALENDAR|@example\.test|meet\.google\.com|SQLITE_|event_id/);
    return;
  }
  return JSON.parse(raw);
}

const current=()=>db.prepare('SELECT * FROM consultation_bookings WHERE order_id=? AND released_at IS NULL').bind(id).first();
const version=()=>db.prepare('SELECT fulfillment_revision AS rev FROM payment_orders WHERE id=?').bind(id).first().rev;
const cards=kind=>db.prepare('SELECT count(*) n FROM order_messages WHERE order_id=? AND kind=?').bind(id,kind).first().n;
const writes=method=>google.requests.filter(r=>r.method===method&&new URL(r.url).pathname.includes('/events'));
const choose=(slot,method='meet')=>({slotId:slot.id,requestId:randomUUID(),zone,method,version:version()});
const book=(body,status=200)=>request(booking,owner,{method:'POST',body,status});
const command=(action,slot)=>({action,requestId:randomUUID(),version:version(),...(slot?{slotId:slot.id}:{})});
const patch=(who,body,status=200)=>request(booking,who,{method:'PATCH',body,status});
const sync=()=>patch(actor,command('sync'));
async function publish(start){
  const result=await request(admin,actor,{method:'POST',body:{start,requestId:randomUUID()}});
  assert.equal(result.google.unavailable,false);
  const slot=result.slots.find(s=>s.start===start);
  assert.equal(slot?.state,'free');
  return slot;
}
async function waitForMail(requestId){
  const job=()=>db.prepare('SELECT state FROM consultation_notifications WHERE order_id=? AND request_id=?').bind(id,requestId).first();
  const limit=Date.now()+5000;
  while(job()?.state!=='accepted'&&Date.now()<limit)await new Promise(r=>setTimeout(r,25));
  assert.equal(job()?.state,'accepted');
}

try{
  for(const name of [actor,owner,'other','admin','operator'])account(name);
  db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();
  purchase();
  const outsiders=['admin','operator','other',null];
  for(const who of [owner,'operator','other',null])await request(admin,who,{status:denied});
  for(const who of [owner,actor,...outsiders])await request(booking,who,{status:denied});
  await book(choose({id:randomUUID()}),denied);
  await request(order+'/review',owner,{method:'POST',body:{number:1,revision:1,requestId:randomUUID()}});
  for(const who of outsiders){
    await request(booking,who,{status:denied});
    await patch(who,command('sync'),denied);
  }
  await request(booking,owner,{method:'POST',body:choose({id:randomUUID()}),from:'https://outside.test',status:403});
  assert.equal(google.requests.filter(r=>new URL(r.url).hostname!=='api.resend.com').length,0);

  assert.equal((await request(order)).google.sync,'idle');
  const first=await publish(base),target=await publish(base+3*hour);
  // A second calendar can be busy up to the exact 30-minute boundary.
  google.busy=[{start:base-90*60_000,end:base-30*60_000}];
  assert.ok((await request(booking)).slots.some(s=>s.id===first.id));
  google.busy[0].end+=60_000;
  const filtered=await request(booking);
  assert.deepEqual(filtered.slots.map(s=>s.id),[target.id]);
  assert.equal((await request(admin,actor)).slots.find(s=>s.id===first.id).state,'busy');
  const overview=await request(admin,'admin');
  assert.equal(overview.readOnly,true);
  assert.deepEqual(overview.google,{unavailable:false});
  assert.deepEqual(overview.slots,[{start:first.start,state:'busy'},{start:target.start,state:'free'}]);
  google.offline=true;
  const offline=await request(booking);
  assert.equal(offline.google.unavailable,true);
  assert.deepEqual(offline.slots,[]);
  assert.equal((await request(admin,actor)).google.unavailable,true);
  assert.deepEqual((await request(admin,'admin')).google,{unavailable:true});
  google.offline=false;
  google.busy=[];
  assert.equal((await request(booking)).slots.length,2);

  // The chosen hour became occupied after the picker was displayed.
  google.busy=[{start:base,end:base+hour}];
  await book(choose(first),409);
  assert.ok(!current());
  assert.equal(writes('POST').length,0);
  assert.equal(cards('booked'),0);
  google.busy=[];

  // Commit an event, then drop the response. A retry must reuse both IDs.
  google.pending=true;
  google.lostWrite=true;
  const initial=choose(first),lost=await book(initial,202);
  assert.equal(lost.google.sync,'pending');
  assert.equal(current().status,'pending');
  assert.equal(google.events.size,1);
  assert.equal(cards('booked'),0);
  const eventId=current().event_id;
  assert.ok(google.events.has(eventId));
  const pending=await book(initial);
  assert.equal(pending.google.sync,'synced');
  assert.equal(pending.google.meet,'pending');
  assert.equal(pending.order.meetingUrl,null);
  assert.equal(pending.booking.status,'scheduled');
  assert.equal(pending.booking.start,base);
  assert.equal(pending.booking.zone,zone);
  assert.equal(current().event_id,eventId);
  assert.equal(cards('booked'),1);
  assert.equal((await book(initial)).booking.start,base);
  assert.equal(writes('POST').length,1);
  assert.equal(cards('booked'),1);
  await patch(owner,command('sync'),denied);

  google.pending=false;
  const ready=await sync();
  assert.equal(ready.google.meet,'ready');
  assert.equal(ready.order.meetingUrl,google.url);
  assert.equal((await request(booking)).google.meetingUrl,google.url);
  for(const who of outsiders)await request(booking,who,{status:denied});
  google.conflict=true;
  const divergent=await sync();
  assert.equal(divergent.google.sync,'conflict');
  assert.equal(divergent.order.meetingUrl,null);
  assert.equal(current().start_at,base);
  assert.equal(writes('PATCH').length,0);
  const changed=await request(booking);
  assert.equal(changed.google.sync,'conflict');
  assert.ok(!changed.google.meetingUrl);
  const file=db.prepare('PRAGMA database_list').first().file;
  const verify=await createTestApp({bindings:{...bindings,DATABASE_PATH:file},fetchMock:google});
  try{
    const alert=()=>google.mail.find(m=>m.to.includes(actor+'@example.test')&&m.subject.includes('Проверьте запись'));
    const limit=Date.now()+5000;
    while(!alert()&&Date.now()<limit)await new Promise(r=>setTimeout(r,25));
    assert.ok(alert());
    assert.doesNotMatch(alert().text,/PRIVATE_CALENDAR|buyer@example\.test|meet\.google\.com/);
    assert.ok((await request(booking)).google.sync==='conflict');
  }finally{await verify.dispose();}
  google.conflict=false;
  assert.equal((await sync()).google.sync,'synced');
  assert.equal((await request(order)).meetingUrl,google.url);

  // Temporary outage while auditing a successful event cannot erase a verified link.
  google.offline=true;
  const unavailable=await sync();
  assert.ok(unavailable.google.unavailable);
  assert.equal(unavailable.order.meetingUrl,google.url);
  google.offline=false;
  await sync();
  // A lost move must not update the customer or send mail until verified.
  const letters=()=>google.mail.filter(m=>m.to.includes(owner+'@example.test'));
  const move=command('reschedule',target);
  // Calendar may update the ETag between reading an event and moving it.
  // A 412 must preserve the original booking and withhold notifications.
  google.reviseBeforePatch=true;
  assert.equal((await patch(actor,move,202)).google.sync,'pending');
  assert.equal(current().start_at,base);
  assert.equal(Date.parse(google.events.get(eventId).start.dateTime),base);
  assert.equal(cards('rescheduled'),0);
  assert.equal(letters().length,0);
  assert.equal(writes('PATCH').length,1);
  google.lostWrite=true;
  assert.equal((await patch(actor,move,202)).google.sync,'pending');
  assert.equal(current().start_at,base);
  assert.equal(Date.parse(google.events.get(eventId).start.dateTime),target.start);
  assert.equal(cards('rescheduled'),0);
  assert.equal(letters().length,0);
  // After a time-only PATCH Google can keep the room but omit createRequest.
  const movedEvent=google.events.get(eventId);
  const withRequest=structuredClone(movedEvent);
  delete movedEvent.conferenceData.createRequest;
  const moved=await sync();
  assert.equal(moved.booking.start,target.start);
  assert.equal(moved.order.meetingUrl,google.url);
  assert.equal((await request(booking)).google.meetingUrl,google.url);
  assert.equal((await sync()).google.meetingUrl,google.url);
  assert.equal(current().event_id,eventId);
  const attempts=writes('PATCH');
  assert.equal(attempts.length,2);
  assert.notEqual(attempts[0].headers['if-match'],attempts[1].headers['if-match']);
  assert.equal(google.events.size,1);
  assert.equal(cards('rescheduled'),1);
  await waitForMail(move.requestId);
  assert.equal(letters().length,1);
  for(const at of [base,target.start])assert.ok(letters()[0].text.includes(appointmentLabel(at,zone)));
  assert.match(letters()[0].text,/Europe\/Moscow/);
  assert.doesNotMatch(letters()[0].text,/PRIVATE_CALENDAR|meet\.google\.com/);

  // A different room without its creation request cannot inherit that trust.
  const substituted='https://meet.google.com/uvw-klmn-opq';
  movedEvent.hangoutLink=substituted;
  movedEvent.conferenceData.entryPoints.find(p=>p.entryPointType==='video').uri=substituted;
  const mismatch=await sync();
  assert.ok(!mismatch.google.meetingUrl);
  assert.equal(mismatch.order.meetingUrl,null);
  const customer=await request(booking);
  assert.ok(!customer.google.meetingUrl);
  assert.ok(!JSON.stringify([mismatch,customer,await request(order)]).includes(substituted));
  google.events.set(eventId,withRequest);
  assert.equal((await sync()).google.meetingUrl,google.url);

  google.lostWrite=true;
  const cancel=command('cancel');
  assert.equal((await patch(owner,cancel,202)).google.sync,'pending');
  assert.equal(current().slot_id,target.id);
  assert.equal(google.events.size,0);
  assert.equal(cards('cancelled'),0);
  const cancelled=await sync();
  assert.equal(cancelled.booking,null);
  assert.equal(cancelled.order.consultationStatus,'cancelled');
  assert.equal(cancelled.order.meetingUrl,null);
  assert.equal(cancelled.order.paid,true);
  assert.equal(cards('cancelled'),1);
  assert.equal(writes('DELETE').length,1);
  assert.ok(!current());

  // A different channel must not reuse the previous Google conference.
  for(const method of ['teams','telemost','whatsapp','telegram']){
    const other=await book(choose(first,method));
    assert.equal(other.booking.method,method);
    assert.equal(other.google.meet,'none');
    assert.equal(other.order.meetingUrl,null);
    assert.ok(!other.google.meetingUrl);
    const raw=google.events.get(current().event_id);
    assert.ok(raw&&raw.id!==eventId);
    assert.equal(raw.conferenceData,undefined);
    assert.equal(google.events.size,1);
    await patch(owner,command('cancel'));
  }
  assert.equal(google.events.size,0);
  assert.equal(letters().length,1);
  assert.equal(db.prepare('SELECT count(*) n FROM calendar_mock_events').first().n,0);

  // The fake reuses an earlier conference URL. An event with a new ID must
  // not grant access to the old room even when Google reports success.
  const reused=await book(choose(first));
  assert.equal(reused.google.meet,'failed');
  assert.equal(reused.order.meetingUrl,null);
  google.failMeet=true;
  const original=current().event_id;
  assert.equal((await sync()).google.meet,'failed');
  google.failMeet=false;
  google.url='https://meet.google.com/xyz-abcd-efg';
  assert.equal((await sync()).google.meetingUrl,google.url);
  assert.equal(current().event_id,original);
  assert.equal(google.events.size,1);

  // A refund is recorded while the response to a Google move is lost.
  // Recovery must cancel the right event at its actual time, never notify
  // the customer about a move or resurrect the order on a late response.
  google.lostWrite=true;
  await patch(actor,command('reschedule',target),202);
  assert.equal(current().start_at,base);
  const paymentId='709127';
  db.prepare("UPDATE payment_orders SET terminal_key=?,payment_id=?,status_rank=5 WHERE id=?")
    .bind(terminal,paymentId,id).run();
  const data={TerminalKey:terminal,OrderId:id,PaymentId:paymentId,Status:'REFUNDED',Amount:packageById('consultation').amount,Success:true,ErrorCode:'0'};
  const signed={...data,Password:password};
  data.Token=createHash('sha256').update(Object.keys(signed).sort().map(k=>String(signed[k])).join('')).digest('hex');
  const refund=await app.dispatchFetch(origin+'/api/payments/tbank/notification',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
  });
  assert.equal(await refund.text(),'OK');
  assert.equal((await request(order)).meetingUrl,null);
  assert.ok(!current());
  await request(booking,owner,{status:denied});
  const peer=await createTestApp({bindings:{...bindings,DATABASE_PATH:file},fetchMock:google});
  try{
    const limit=Date.now()+5000;
    const state=()=>db.prepare('SELECT state FROM calendar_jobs WHERE event_id=?').bind(original).first().state;
    while(state()!=='closed'&&Date.now()<limit)await new Promise(r=>setTimeout(r,25));
    assert.equal(state(),'closed');
    assert.equal(google.events.size,0);
    assert.equal(letters().length,1);
  }finally{await peer.dispose();}
  const transmitted=JSON.stringify(google.requests.filter(r=>new URL(r.url).hostname==='www.googleapis.com'));
  assert.doesNotMatch(transmitted,/PRIVATE_CALENDAR|buyer@example\.test|reviewer@example\.test/);
  assert.ok(!transmitted.includes(id));
  assert.doesNotMatch(app.logs(),/FAKE_CALENDAR|PRIVATE_CALENDAR|meet\.google\.com|buyer@example\.test/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
  console.log('Google calendar passed:',checks,'isolated HTTP checks for access, free/busy, Meet, conflict, lost writes, reschedule mail and alternatives.');
}finally{
  await app.dispose();
}
