import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';
import {bindingsGoogle,calendarFake} from './google-fixture.mjs';
import {bangkokDate} from '../lib/criterion/availability.ts';

const origin='https://criterion.test',owner='customer',actor='andrey';
const denied=[401,403,404,409],strangers=['admin2','operator2','support','other',null],outbound=[];
const bindings={CRITERION_REVIEWER_ID:actor,CRITERION_ADMIN_IDS:'admin2',CRITERION_SUPPORT_IDS:'support',
  CRITERION_ORDER_OPERATORS:'operator2',CRITERION_CALENDAR_MODE:'mock'};
const fetchMock={dispatch(req){outbound.push(new URL(req.url).origin);throw new Error('No external providers expected');}};
const app=await createTestApp({bindings,fetchMock});
let peer;
const db=app.database(),cookies=new Map(),now=Date.now();
let checks=0;
const hash=value=>createHash('sha256').update(value).digest('hex');
function account(id,db=app.database()){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(hash(token),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
const grant=()=>db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();
function purchase({user=owner,packageId='consultation',db=app.database()}={}){
  const id=randomUUID(),pack=packageById(packageId);
  const doc=makeContract('services','form','PRIVATE_SCHEDULE_TITLE');
  doc.revision=1;
  doc.stage='review';
  doc.sections=[{id:'term',title:'Срок',content:'Срок выполнения — три дня.'}];
  doc.versions.push(snapshot(doc,'PRIVATE_SCHEDULE_VERSION'));
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,user,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,user,doc.id,pack.amount,now,now,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Synthetic terms']})).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,now,now+172800000).run();
  if(user.startsWith('guest:'))db.prepare('INSERT INTO checkout_emails(order_id,account_id,email) VALUES(?,?,?)')
    .bind(id,owner,owner+'@example.test').run();
  return {id,user,documentId:doc.id};
}

const minute=60000,hour=60*minute,day=24*hour,zone='Europe/Moscow';
// Anchor 18:00 in Bangkok (14:00 Moscow) three days ahead without a dependency on the system time zone.
const base=Math.floor(now/day)*day+3*day+11*hour;
const admin='/api/admin/schedule',path=order=>'/api/service-orders/'+order.id;
const count=sql=>db.prepare(sql).first().n;
const eventCount=()=>count('SELECT count(*) n FROM calendar_mock_events');
const cardCount=(order,kind='booked')=>db.prepare('SELECT count(*) n FROM order_messages WHERE order_id=? AND kind=?').bind(order.id,kind).first().n;
const booking=order=>db.prepare('SELECT * FROM consultation_bookings WHERE order_id=?').bind(order.id).first();
const version=order=>db.prepare('SELECT fulfillment_revision AS rev FROM payment_orders WHERE id=?').bind(order.id).first().rev;
function refund(order){
  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(order.id).run();
  db.prepare("UPDATE documents SET billing_state='refunded' WHERE id=?").bind(order.documentId).run();
}

async function request(url,who,{server=app,method='GET',body,status=200,headers={}}={}){
  const res=await server.dispatchFetch(origin+url,{method,headers:{
    origin,cookie:cookies.get(who)||'','content-type':'application/json',...headers,
  },body:JSON.stringify(body)});
  const raw=await res.text();
  checks++;
  assert.ok([status].flat().includes(res.status),method+' '+url+' as '+who+' returned '+res.status+', expected '+status);
  if(!res.ok){
    assert.doesNotMatch(raw,/PRIVATE_|@example\.test|event_id|meet\.google|SQLITE_|consultation_bookings|calendar_mock_events/i);
    return {http:res.status};
  }
  return {...JSON.parse(raw),http:res.status};
}
const schedule=(options={})=>request(admin,actor,options);
async function assertAdminView(server,who,source){
  const result=await request(admin,who,{server});
  assert.ok(Number.isFinite(result.now));
  // Only public times and their state are needed for this view. In particular
  // it must not expose slot IDs, client details, meeting links or job counters.
  assert.deepEqual(result,{
    http:200,now:result.now,readOnly:true,
    plan:{weekly:source.plan.weekly,closedDates:source.plan.closedDates},
    slots:source.slots.map(({start,state,weekly})=>({start,state,...(weekly?{weekly}:{})})),
    ...(source.google?{google:{unavailable:source.google.unavailable}}:{}),
  });
}
const publish=(start,options={})=>schedule({method:'POST',body:{start,requestId:randomUUID()},...options});
const unpublish=(id,options={})=>schedule({method:'DELETE',body:{id},...options});
const submit=order=>request(path(order)+'/review',order.user,{method:'POST',body:{number:1,revision:1,requestId:randomUUID()}});
const view=(order,{who=order.user,...options}={})=>request(path(order)+'/booking',who,options);
const choice=(slot,method='meet')=>({slotId:slot.id,zone,method,requestId:randomUUID()});
const book=(order,body,options={})=>view(order,{method:'POST',body,...options});
const patch=(order,body,options={})=>view(order,{method:'PATCH',body,...options});
const reschedule=(order,slot)=>({action:'reschedule',slotId:slot.id,version:version(order),requestId:randomUUID()});
const cancel=order=>({action:'cancel',version:version(order),requestId:randomUUID()});
const has=(response,slot)=>response.slots.some(s=>s.id===slot.id);
async function slotAt(start){
  const slot=(await publish(start)).slots.find(s=>s.start===start);
  assert.ok(slot?.id,'published slot missing');
  return slot;
}
function assertScheduled(order,slot,body,result){
  const info=booking(order);
  assert.equal(info.slot_id,slot.id);
  assert.equal(info.start_at,slot.start);
  assert.equal(info.request_id,body.requestId);
  assert.equal(info.status,'scheduled');
  assert.equal(result.booking.status,'scheduled');
  assert.equal(result.booking.start,slot.start);
  assert.equal(result.booking.zone,body.zone);
  assert.equal(result.booking.method,body.method);
  assert.equal(result.order.consultationStatus,'scheduled');
  assert.equal(Date.parse(result.order.consultationAt),slot.start);
  if(body.method!=='meet')assert.equal(result.order.meetingUrl,null);
  const event=db.prepare('SELECT * FROM calendar_mock_events WHERE id=?').bind(info.event_id).first();
  assert.equal(event.start_at,slot.start);
  assert.equal(event.end_at,slot.start+hour);
  assert.equal(cardCount(order),1);
}

// In this fixture an order already has a confirmed, paid appointment. Move every
// representation together to test the previous appointment's notice window.
function shiftStart(order,start){
  const row=booking(order);
  db.writeTransaction(()=>{
    db.prepare('UPDATE consultation_slots SET start_at=? WHERE id=?').bind(start,row.slot_id).run();
    db.prepare('UPDATE consultation_bookings SET start_at=? WHERE order_id=?').bind(start,order.id).run();
    db.prepare('UPDATE payment_orders SET consultation_at=? WHERE id=?').bind(new Date(start).toISOString(),order.id).run();
    db.prepare('UPDATE calendar_mock_events SET start_at=?,end_at=? WHERE id=?').bind(start,start+hour,row.event_id).run();
  });
}

async function appointmentChanges(legacy,refunded,foreign){
  const order=purchase(),otherOrder=purchase({user:'other'});
  await Promise.all([submit(order),submit(otherOrder)]);
  const initial=await slotAt(base+4*day),target=await slotAt(base+5*day),another=await slotAt(base+6*day);
  const channel=choice(initial,'teams'),start=await book(order,channel);
  const original=booking(order),events=eventCount();
  const current=await view(order);
  assert.equal(current.version,start.order.version);
  assert.equal(current.cancelled,false);
  assert.equal(current.canReschedule,true);
  assert.equal(current.canCancel,true);
  assert.ok(has(current,target)&&has(current,another)&&!has(current,initial));
  const move=reschedule(order,target);
  await patch(order,move,foreign);
  for(const who of strangers)await patch(order,move,{who,status:denied});
  await patch(order,cancel(order),{who:actor,status:denied});
  await patch(legacy,reschedule(legacy,target),{status:denied});
  await patch(refunded,cancel(refunded),{status:denied});
  await patch(refunded,reschedule(refunded,target),{who:actor,status:denied});
  assert.equal((await view(order,{who:actor})).canCancel,false);

  // The slot disappears after opening the picker. A provider failure must also
  // leave the original meeting usable, with no change to the revision or chat.
  const external=randomUUID();
  db.prepare('INSERT INTO calendar_mock_events(id,start_at,end_at) VALUES(?,?,?)').bind(external,target.start,target.start+hour).run();
  await patch(order,reschedule(order,target),{status:409});
  db.prepare('DELETE FROM calendar_mock_events WHERE id=?').bind(external).run();
  db.prepare("CREATE TRIGGER reject_move BEFORE UPDATE ON calendar_mock_events BEGIN SELECT RAISE(ABORT,'PRIVATE_MOVE_FAILURE'); END").run();
  await patch(order,move,{status:503});
  db.prepare('DROP TRIGGER reject_move').run();
  assert.deepEqual(booking(order),original);
  assert.equal(version(order),current.version);
  assert.equal(cardCount(order,'rescheduled'),0);
  const [preserved,card]=await Promise.all([view(order),request(path(order),owner)]);
  assertScheduled(order,initial,channel,{...preserved,order:card});

  // Two copies of the same operation can arrive on separate app instances.
  const [moved]=await Promise.all([patch(order,move),patch(order,move,{server:peer})]);
  assert.equal(moved.version,current.version+1);
  assert.equal(moved.order.version,moved.version);
  assert.equal(moved.booking.start,target.start);
  assert.equal(moved.booking.method,channel.method);
  assert.equal(moved.booking.zone,channel.zone);
  assert.equal(booking(order).event_id,original.event_id);
  assert.equal(db.prepare('SELECT start_at FROM calendar_mock_events WHERE id=?').bind(original.event_id).first().start_at,target.start);
  assert.equal(eventCount(),events);
  assert.ok(has(await view(otherOrder),initial));
  assert.equal(cardCount(order,'rescheduled'),1);
  await patch(order,{...move,slotId:another.id},{status:409});
  await patch(order,{...move,slotId:another.id,requestId:randomUUID()},{status:409});
  assert.equal(booking(order).slot_id,target.id);

  const stop=cancel(order);
  db.prepare("CREATE TRIGGER reject_cancel BEFORE DELETE ON calendar_mock_events BEGIN SELECT RAISE(ABORT,'PRIVATE_CANCEL_FAILURE'); END").run();
  await patch(order,stop,{status:503});
  db.prepare('DROP TRIGGER reject_cancel').run();
  assert.equal(version(order),moved.version);
  assert.equal(booking(order).event_id,original.event_id);
  assert.equal(eventCount(),events);
  assert.equal(cardCount(order,'cancelled'),0);
  const stopped=await patch(order,stop);
  assert.equal(stopped.booking,null);
  assert.equal(stopped.cancelled,true);
  assert.equal(stopped.version,moved.version+1);
  assert.equal(stopped.order.consultationStatus,'cancelled');
  assert.equal(stopped.order.consultationAt,null);
  assert.equal(stopped.order.paid,true);
  assert.equal(stopped.order.paymentStatus,'CONFIRMED');
  assert.ok(has(await view(otherOrder),target));
  assert.equal(eventCount(),events-1);
  assert.equal(cardCount(order,'cancelled'),1);
  await patch(order,move,{server:peer});
  assert.equal((await view(order)).cancelled,true);
  const again=choice(initial,'telegram');
  await book(order,again,{status:409});
  await book(order,{...again,version:moved.version},{status:409});
  const rebooked=await book(order,{...again,version:stopped.version});
  assert.equal(rebooked.cancelled,false);
  assert.equal(rebooked.booking.start,initial.start);
  assert.notEqual(booking(order).event_id,original.event_id);
  await patch(order,stop,{server:peer});
  assert.equal(version(order),rebooked.version);
  assert.equal(booking(order).slot_id,initial.id);
  assert.equal(cardCount(order,'cancelled'),1);
  assert.equal(cardCount(order,'rescheduled'),1);
  assert.equal(eventCount(),events);

  // Less than 24 hours left, only the reviewer can move the meeting.
  const late=Math.floor(Date.now()/minute)*minute+day-minute;
  shiftStart(order,late);
  const [client,reviewer]=await Promise.all([view(order),view(order,{who:actor})]);
  assert.ok(!client.canReschedule&&!client.canCancel);
  assert.ok(reviewer.canReschedule&&has(reviewer,target));
  await patch(order,cancel(order),{status:409});
  await patch(order,reschedule(order,target),{status:409});
  assert.equal(booking(order).start_at,late);
  // Fail the first receipt write after provider acceptance. The confirmed
  // change and customer message survive, and a second process can resume it.
  const ownerMove=reschedule(order,target);
  const job=()=>db.prepare('SELECT * FROM consultation_notifications WHERE order_id=? AND request_id=?')
    .bind(order.id,ownerMove.requestId).first();
  const waitFor=async state=>{
    const limit=Date.now()+5000;
    while(job()?.state!==state && Date.now()<limit)await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(job()?.state,state);
  };
  db.prepare(`CREATE TRIGGER reject_notice BEFORE UPDATE OF state ON consultation_notifications
    WHEN NEW.state='accepted' BEGIN SELECT RAISE(ABORT,'PRIVATE_NOTICE_FAILURE'); END`).run();
  const adjusted=await patch(order,ownerMove,{who:actor});
  assert.equal(adjusted.booking.start,target.start);
  assert.equal(cardCount(order,'rescheduled'),2);
  await waitFor('pending');
  assert.equal(job().attempts,1);
  assert.ok(job().next_at>job().updated_at);
  assert.equal((await view(order,{who:actor})).notification,'pending');
  assert.equal((await view(order)).notification,undefined);
  const note=db.prepare("SELECT text FROM order_messages WHERE order_id=? AND kind='rescheduled' ORDER BY seq DESC LIMIT 1").bind(order.id).first();
  assert.match(note.text,/Europe\/Moscow/);
  assert.match(note.text,/14:00/);
  db.prepare('DROP TRIGGER reject_notice').run();
  db.prepare('UPDATE consultation_notifications SET next_at=0 WHERE order_id=? AND request_id=?').bind(order.id,ownerMove.requestId).run();
  await patch(order,ownerMove,{who:actor,server:peer});
  await waitFor('accepted');
  assert.equal(job().attempts,2);
  assert.ok(job().provider_id);
  assert.equal((await view(order,{who:actor})).notification,'accepted');
  assert.equal(cardCount(order,'rescheduled'),2);

  // Competing moves to the same free hour must preserve the loser's old event.
  const common=await slotAt(base+7*day);
  await book(otherOrder,choice(another));
  const contenders=[order,otherOrder],prior=contenders.map(booking);
  const race=await Promise.all(contenders.map((item,k)=>patch(item,reschedule(item,common),
    {server:k?peer:app,status:[200,409]})));
  assert.deepEqual(race.map(r=>r.http).sort(),[200,409]);
  for(const [k,item] of contenders.entries()){
    const expected=race[k].http===200?common.start:prior[k].start_at;
    assert.equal(booking(item).start_at,expected);
    assert.equal(booking(item).event_id,prior[k].event_id);
    assert.equal(db.prepare('SELECT start_at FROM calendar_mock_events WHERE id=?').bind(prior[k].event_id).first().start_at,expected);
  }
  assert.equal(eventCount(),events+1);
}

const absence=order=>({action:'no_show',version:version(order),requestId:randomUUID()});
const finish=(order,status=200)=>request(path(order),actor,{method:'PATCH',body:{action:'complete',version:version(order)},status});

// The actual publication flow is covered in release-integration. Here we only
// need both states of the independent signed-document requirement.
function issuedPair(order){
  const pdf=Buffer.from('%PDF-fixture'),word=Buffer.from('PK fixture');
  db.writeTransaction(()=>{
    db.prepare(`INSERT INTO review_approvals(order_id,number,revision,reviewer_id,recipient,token,request_id,confirmed_at,body)
      SELECT order_id,1,1,reviewer_id,?,?,?,?,snapshot FROM order_reviews WHERE order_id=?`)
      .bind(owner+'@example.test',randomUUID(),randomUUID(),Date.now(),order.id).run();
    db.prepare('INSERT INTO review_issues(order_id,number,docx,pdf,docx_hash,pdf_hash) VALUES(?,1,?,?,?,?)')
      .bind(order.id,word,pdf,hash(word),hash(pdf)).run();
    db.prepare("UPDATE order_reviews SET state='issued' WHERE order_id=?").bind(order.id).run();
    db.prepare('UPDATE payment_orders SET fulfillment_revision=fulfillment_revision+1 WHERE id=?').bind(order.id).run();
  });
}

async function missedAppointments(guest,foreign){
  const order=purchase(),guestOrder=purchase({user:guest});
  await Promise.all([submit(order),submit(guestOrder)]);
  const initial=await slotAt(base+9*day),replacement=await slotAt(base+10*day),manual=await slotAt(base+10*day+2*hour);
  const channel=choice(initial,'telemost');
  const scheduled=await book(order,channel);
  const events=eventCount(),paymentCount=count('SELECT count(*) n FROM payment_orders');
  assert.equal(scheduled.booking.status,'scheduled');
  assert.equal(scheduled.noShowCount,0);
  assert.equal(scheduled.canMarkNoShow,false);
  const mark=absence(order);
  const clock=Date.now();
  shiftStart(order,clock-14*minute);
  assert.equal((await view(order,{who:actor})).canMarkNoShow,false);
  await patch(order,mark,{who:actor,status:409});
  assert.equal(version(order),mark.version);
  assert.equal(cardCount(order,'no_show'),0);

  shiftStart(order,clock-15*minute);
  const [customer,reviewer]=await Promise.all([view(order),view(order,{who:actor})]);
  assert.equal(customer.canMarkNoShow,false);
  assert.equal(reviewer.canMarkNoShow,true);
  for(const who of [owner,...strangers])await patch(order,mark,{who,status:denied});
  await patch(order,mark,{who:actor,...foreign});
  // A retry on another instance must not count as a second absence.
  const [missed]=await Promise.all([app,peer].map(server=>patch(order,mark,{who:actor,server})));
  assert.equal(missed.version,mark.version+1);
  assert.equal(missed.noShowCount,1);
  assert.equal(missed.booking.status,'no_show');
  assert.equal(missed.order.consultationStatus,'no_show');
  assert.equal(missed.order.complete,false);
  assert.equal(missed.canMarkNoShow,false);
  assert.equal(missed.canReschedule,true);
  assert.equal(cardCount(order,'no_show'),1);
  assert.ok((await request('/api/admin/tasks?stage=no_show',actor)).items.some(item=>item.id===order.id));
  assert.equal(cardCount(order,'manual_review'),0);
  await patch(order,{...mark,requestId:randomUUID()},{who:actor,status:409});
  await patch(order,absence(order),{who:actor,status:409});
  await patch(order,cancel(order),{status:409});
  // A missed meeting cannot be closed through the normal completion route,
  // even when the entire hour has now elapsed.
  shiftStart(order,clock-65*minute);
  await finish(order,409);
  const options=await view(order);
  assert.equal(options.canCancel,false);
  assert.ok(options.freeRescheduleAvailable&&options.canReschedule&&has(options,replacement));

  // Failed provider write leaves the one free move intact. A concurrent retry
  // spends it exactly once and the old mark can never affect the new time.
  const move=reschedule(order,replacement);
  db.prepare("CREATE TRIGGER reject_free_move BEFORE UPDATE ON calendar_mock_events BEGIN SELECT RAISE(ABORT,'PRIVATE_MOVE_FAILURE'); END").run();
  await patch(order,move,{status:503});
  db.prepare('DROP TRIGGER reject_free_move').run();
  const afterFailure=await view(order);
  assert.equal(afterFailure.version,move.version);
  assert.equal(afterFailure.booking.status,'no_show');
  assert.equal(afterFailure.freeRescheduleAvailable,true);
  assert.equal(cardCount(order,'rescheduled'),0);
  const [moved]=await Promise.all([app,peer].map(server=>patch(order,move,{server})));
  assert.equal(moved.version,move.version+1);
  assert.equal(moved.freeRescheduleAvailable,false);
  assert.equal(moved.noShowCount,1);
  assert.equal(moved.booking.status,'scheduled');
  assert.equal(moved.booking.start,replacement.start);
  assert.equal(moved.booking.method,channel.method);
  assert.equal(cardCount(order,'rescheduled'),1);
  await patch(order,mark,{who:actor,server:peer});
  assert.equal(version(order),moved.version);
  assert.equal(booking(order).status,'scheduled');

  shiftStart(order,clock-16*minute);
  const second=absence(order);
  await patch(order,{...second,requestId:mark.requestId},{who:actor,status:409});
  const pending=await patch(order,second,{who:actor});
  assert.equal(pending.booking.status,'manual_review');
  assert.equal(pending.order.consultationStatus,'manual_review');
  assert.equal(pending.order.paymentStatus,'CONFIRMED');
  assert.equal(pending.order.complete,false);
  assert.equal(pending.noShowCount,2);
  assert.ok((await request('/api/admin/tasks?stage=manual_review',actor)).items.some(item=>item.id===order.id));
  assert.ok(pending.canReschedule&&has(pending,manual));
  assert.equal(pending.freeRescheduleAvailable,false);
  await patch(order,second,{who:actor,server:peer});
  const restricted=await view(order);
  assert.equal(restricted.version,second.version+1);
  assert.equal(restricted.canReschedule,false);
  assert.equal(restricted.canCancel,false);
  assert.equal(restricted.freeRescheduleAvailable,false);
  assert.equal(restricted.slots.length,0);
  await patch(order,cancel(order),{status:409});
  await patch(order,reschedule(order,manual),{status:409});
  await book(order,choice(manual),{status:409});
  shiftStart(order,clock-66*minute);
  await finish(order,409);
  assert.equal(cardCount(order,'no_show'),1);
  assert.equal(cardCount(order,'manual_review'),1);
  assert.equal(count('SELECT count(*) n FROM payment_orders'),paymentCount);
  assert.equal(eventCount(),events);

  const arranged=await patch(order,reschedule(order,manual),{who:actor});
  assert.equal(arranged.booking.status,'scheduled');
  assert.ok(!(await request('/api/admin/tasks?stage=manual_review',actor)).items.some(item=>item.id===order.id));
  assert.equal(arranged.booking.start,manual.start);
  assert.equal(arranged.freeRescheduleAvailable,false);
  assert.equal(cardCount(order,'rescheduled'),2);
  shiftStart(order,Date.now()-59*minute);
  await finish(order,409);
  shiftStart(order,Date.now()-hour);
  const held=await finish(order);
  assert.equal(held.consultationStatus,'completed');
  assert.equal(held.signatureReady,false);
  assert.equal(held.complete,false);
  await patch(order,absence(order),{who:actor,status:409});
  assert.equal((await view(order,{who:actor})).canMarkNoShow,false);
  issuedPair(order);
  assert.equal((await request(path(order),owner)).complete,true);

  // The guest owns this paid order and still cannot mark a no-show. The
  // reviewer may apply the first free move on their behalf after the mark.
  const guestSlot=await slotAt(base+9*day+2*hour),guestTarget=await slotAt(base+9*day+4*hour);
  await book(guestOrder,choice(guestSlot));
  issuedPair(guestOrder);
  shiftStart(guestOrder,clock-17*minute);
  await patch(guestOrder,absence(guestOrder),{status:denied});
  const missedGuest=await patch(guestOrder,absence(guestOrder),{who:actor});
  assert.equal(missedGuest.order.signatureReady,true);
  assert.equal(missedGuest.order.complete,false);
  const rebooked=await patch(guestOrder,reschedule(guestOrder,guestTarget),{who:actor});
  assert.equal(rebooked.booking.start,guestTarget.start);
  assert.equal(rebooked.freeRescheduleAvailable,false);
  shiftStart(guestOrder,clock-3*hour);
  assert.equal((await finish(guestOrder)).complete,true);
}

// Exercise the planner in a separate database. A real Google connection is
// never needed and planning itself cannot create or change Google events.
async function plannerCases() {
  const google=calendarFake();
  const server=await createTestApp({bindings:{...bindings,...bindingsGoogle},fetchMock:google});
  const db=server.database();
  const get=()=>schedule({server});
  const post=(body,options={})=>schedule({server,method:'POST',body,...options});
  const remove=(slot,status=200)=>unpublish(slot.id,{server,status});
  const states=result=>result.batch.map(x=>x.state);
  const date=bangkokDate(base),weekday=new Date(date+'T00:00Z').getUTCDay()||7;
  const weekly=[{day:weekday,from:'18:00',to:'22:00'}];
  const plan={action:'weekly',version:0,weekly,closedDates:[]};
  const preview={action:'preview',starts:[base-day,base-day+hour,base-day+90*minute,base+15*day]};
  const bad={status:[400,422]};
  try{
    for(const user of [owner,actor,'admin2','operator2'])account(user,db);
    db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();
    for(const who of [owner,'operator2','admin2',null]){
      await request(admin,who,{server,method:'POST',body:preview,status:denied});
      await request(admin,who,{server,method:'POST',body:plan,status:denied});
    }
    await post(plan,{headers:{origin:'https://outside.test'},status:403});
    assert.equal(google.requests.length,0);
    const empty=await get();
    assert.deepEqual(empty.plan,{version:0,weekly:[],closedDates:[]});
    for(const starts of [[],[base,base],[base+1],Array.from({length:241},(_,i)=>base+i*minute)])
      await post({...preview,starts},bad);
    for(const ranges of [[...weekly,...weekly],[{day:0,from:'01:00',to:'02:00'}],
      [{day:2,from:'23:30',to:'24:00'}],Array.from({length:29},()=>weekly[0])])
      await post({...plan,weekly:ranges},bad);
    for(const closedDates of [['2027-02-29'],[date,date],[bangkokDate(now-day)],[bangkokDate(now+366*day)]])
      await post({...plan,closedDates},bad);
    assert.equal((await get()).plan.version,0);
    assert.deepEqual(states(await post(preview)),['available','overlap','available','outside']);
    assert.equal((await get()).slots.length,0);
    const publishHours={action:'publish',starts:[base-day,base-day+90*minute],requestId:randomUUID()};
    google.offline=true;
    await post(publishHours,{status:503});
    google.offline=false;
    // A provider event appeared since the preview. Commit only the other hour.
    google.busy=[{start:base-day,end:base-day+hour}];
    const publication=await post(publishHours);
    assert.deepEqual(states(publication),['busy','added']);
    assert.equal(publication.slots.length,1);
    const manual=publication.slots[0];
    google.busy=[];
    assert.deepEqual((await post(publishHours)).batch,publication.batch);
    await post({...publishHours,starts:[base]},{status:409});
    assert.deepEqual(states(await post({...preview,starts:[manual.start]})),['published']);
    const check=await post({...plan,action:'previewWeekly'});
    assert.equal(check.batch.filter(t=>t.state==='available').length,6);
    assert.deepEqual((await get()).slots,[manual]);
    const active=await post(plan);
    assert.equal(active.plan.version,1);
    // Both configured and delegated administrators see the reviewer's actual
    // schedule, including busy hours, but cannot prepare or apply changes.
    db.prepare("INSERT INTO staff_roles(account_id,role) VALUES('operator2','admin')").run();
    google.busy=[{start:base,end:base+hour}];
    const occupied=await get();
    assert.equal(occupied.slots.find(s=>s.start===base).state,'busy');
    for(const who of ['admin2','operator2']){
      const tasks=await request('/api/admin/tasks',who,{server});
      assert.equal(tasks.canViewSlots,true);
      assert.ok(!tasks.canPublishSlots);
      await assertAdminView(server,who,occupied);
      for(const body of [preview,publishHours,{...plan,action:'previewWeekly'},plan,
        {start:base+day,requestId:randomUUID()}]){
        await request(admin,who,{server,method:'POST',body,status:403});
      }
      await request(admin,who,{server,method:'DELETE',body:{id:manual.id},status:403});
    }
    // A grant can be revoked while the request awaits Google's availability.
    const dispatch=google.dispatch;
    let revoked=false;
    google.dispatch=req=>{
      const result=dispatch(req);
      if(new URL(req.url).pathname==='/calendar/v3/freeBusy'){
        db.prepare("DELETE FROM staff_roles WHERE account_id='operator2' AND role='admin'").run();
        revoked=true;
      }
      return result;
    };
    try{
      await request(admin,'operator2',{server,status:403});
      assert.equal(revoked,true);
    }finally{google.dispatch=dispatch;}
    await request(admin,'operator2',{server,status:403});
    assert.ok(!(await request('/api/admin/tasks','operator2',{server})).canViewSlots);
    google.busy=[];
    assert.deepEqual((await get()).slots,active.slots);
    assert.equal((await post(plan)).plan.version,1);
    await post({...plan,weekly:[]},{status:409});
    const [slot,withdraw,move]=active.slots.filter(t=>t.weekly);
    assert.equal(slot.start,base);
    assert.equal(move.start,base+3*hour);
    assert.equal(google.events.size,0);
    assert.equal(db.prepare('SELECT count(*) n FROM consultation_slots').first().n,1);
    await remove(withdraw);
    assert.ok(!has(await get(),withdraw));
    const order=purchase({db});
    await request(path(order)+'/review',owner,{server,method:'POST',body:{number:1,revision:1,requestId:randomUUID()}});
    const visible=await view(order,{server});
    assert.ok(has(visible,slot));
    assert.ok(!has(visible,withdraw));
    assert.equal(visible.plan,undefined);
    for(const item of visible.slots)assert.deepEqual(Object.keys(item).sort(),['id','start']);
    // Closing a day hides one-off offers too, including a stale request from
    // a customer who has kept the earlier timetable open in another tab.
    const closed={...plan,version:1,closedDates:[date,bangkokDate(manual.start)]};
    const upcoming=await post({...closed,action:'previewWeekly'});
    assert.ok(upcoming.batch.some(item=>item.start===manual.start&&item.state==='withdrawn'));
    await assertAdminView(server,'admin2',await post(closed));
    assert.ok(!has(await view(order,{server}),manual));
    await book(order,choice(manual),{server,status:409});
    await book(order,choice(slot),{server,status:409});
    await publish(base+hour,{server,status:409});
    assert.deepEqual(states(await post({...preview,starts:[base]})),['closed']);
    assert.equal(google.events.size,0);
    const open=await post({...plan,version:2});
    assert.ok(has(open,manual));
    assert.ok(!open.slots.some(item=>item.start===withdraw.start));
    const offers=await view(order,{server});
    const current=offers.slots.find(item=>item.start===base);
    const later=offers.slots.find(item=>item.start===move.start);
    await book(order,choice(current),{server});
    await assertAdminView(server,'admin2',await get());
    await view(order,{server,who:'admin2',status:denied});
    await remove(current,409);
    assert.equal(google.events.size,1);
    const change=await patch(order,{action:'reschedule',slotId:later.id,version:(await view(order,{server})).version,
      requestId:randomUUID()},{server});
    assert.equal(change.booking.start,later.start);
    const stop=await post({...plan,version:3,weekly:[],closedDates:[date]});
    assert.equal(stop.slots.find(s=>s.id===later.id)?.state,'booked');
    assert.equal((await view(order,{server})).booking.start,later.start);
    await remove(later,409);
    assert.equal(google.events.size,1);
    await patch(order,{action:'cancel',version:(await view(order,{server})).version,requestId:randomUUID()},{server});
    assert.equal(google.events.size,0);
    assert.deepEqual((await get()).slots,[manual]);
    await post({...plan,version:4,weekly:[]});
    // A cancelled weekly booking leaves an FK history but not a phantom hour.
    const explicit=await publish(later.start,{server});
    assert.equal(explicit.slots.find(s=>s.start===later.start)?.weekly,undefined);
    await remove(manual);
    await post(publishHours);
    assert.ok(!(await get()).slots.some(s=>s.start===manual.start));
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().results.length,0);
  }finally{await server.dispose();}
}

try{
  for(const person of [actor,owner,...strangers.filter(Boolean)])account(person);
  grant();
  const foreign={headers:{origin:'https://outside.test'},status:403};
  const first=purchase(),other=purchase({user:'other'});
  const post={method:'POST',body:{start:base,requestId:randomUUID()}};
  for(const who of [owner,...strangers]){
    if(who!=='admin2')await request(admin,who,{status:denied});
    await request(admin,who,{...post,status:denied});
  }
  await publish(base,foreign);
  assert.equal((await schedule()).slots.length,0);
  assert.equal((await request('/api/admin/tasks',actor)).canPublishSlots,true);
  await assertAdminView(app,'admin2',await schedule());
  const rounded=Math.floor(now/minute)*minute;
  for(const start of [rounded+day-minute,rounded+14*day+2*minute,base+1])await publish(start,{status:[400,409,422]});
  const drop=await slotAt(rounded+day+5*minute);
  await request(admin,owner,{method:'DELETE',body:{id:drop.id},status:denied});
  await unpublish(drop.id,foreign);
  assert.ok(has(await schedule(),drop));
  assert.ok(!has(await unpublish(drop.id),drop));
  const far=await slotAt(rounded+14*day);
  await unpublish(far.id);

  const firstSlot=(await schedule(post)).slots.find(s=>s.start===base);
  assert.equal(firstSlot.state,'free');
  await publish(base,{status:409});
  await schedule({...post,body:{...post.body,start:base+day},status:409});
  const repeated=await schedule(post);
  assert.deepEqual(repeated.slots.filter(s=>s.start===base),[firstSlot]);
  const next=await slotAt(base+90*minute);
  const tooClose=await slotAt(base+89*minute);
  const earlier=await slotAt(base-89*minute);
  await book(first,choice(firstSlot),{status:denied});
  await Promise.all([submit(first),submit(other)]);
  for(const who of strangers){
    await view(first,{who,status:denied});
    await book(first,choice(firstSlot),{who,status:denied});
  }
  await book(first,choice(firstSlot),{who:actor,status:denied});
  await book(first,choice(firstSlot),foreign);
  for(const bad of [{method:'custom'},{zone:'Not/AZone'},{slotId:'123'},{requestId:'x'},{start:base}]){
    await book(first,{...choice(firstSlot),...bad},{status:[400,422]});
  }
  await book(first,choice(drop),{status:[404,409]});
  const video=purchase({packageId:'video'});
  await submit(video);
  await book(video,choice(firstSlot),{status:denied});
  const free=await view(first);
  assert.equal(free.booking,null);
  assert.ok(Number.isFinite(free.now));
  assert.ok(has(free,firstSlot));
  for(const item of free.slots)assert.deepEqual(Object.keys(item).sort(),['id','start']);
  assert.doesNotMatch(JSON.stringify(free),/PRIVATE_|@example\.test|reviewer|requestId|eventId|meetingUrl/i);
  assert.equal(eventCount(),0);

  // The competing requests run on separate Next.js processes connected to the same SQLite file.
  const file=db.prepare('PRAGMA database_list').first().file;
  assert.ok(file);
  peer=await createTestApp({bindings:{...bindings,DATABASE_PATH:file},fetchMock});
  const contenders=[first,other],attempts=[choice(firstSlot),choice(firstSlot)];
  const race=await Promise.all(contenders.map((order,i)=>book(order,attempts[i],{server:i?peer:app,status:[200,409]})));
  assert.deepEqual(race.map(r=>r.http).sort(),[200,409]);
  const i=race.findIndex(r=>r.http===200),winner=contenders[i],loser=contenders[1-i];
  assertScheduled(winner,firstSlot,attempts[i],race[i]);
  assert.ok(!booking(loser));
  assert.equal(cardCount(loser),0);
  const replay=await book(winner,attempts[i],{server:i?app:peer});
  assertScheduled(winner,firstSlot,attempts[i],replay);
  assert.deepEqual((await view(winner,{who:actor})).booking,replay.booking);
  const chat=await request(path(winner)+'/messages',winner.user);
  assert.equal(chat.items.filter(m=>m.kind==='booked').length,1);
  await book(winner,choice(next),{status:409});
  await book(winner,{...attempts[i],slotId:next.id},{status:409});
  await unpublish(firstSlot.id,{status:409});
  const remaining=await view(loser);
  assert.ok(has(remaining,next));
  for(const blocked of [firstSlot,tooClose,earlier]){
    assert.ok(!has(remaining,blocked));
    await book(loser,choice(blocked),{status:409});
  }
  assert.equal(eventCount(),1);
  assert.equal(booking(winner).slot_id,firstSlot.id);
  assert.equal((await schedule()).slots.find(s=>s.id===firstSlot.id).state,'booked');
  const adjacent=choice(next,'teams');
  assertScheduled(loser,next,adjacent,await book(loser,adjacent));
  assert.equal(eventCount(),2);

  // An old agreement is not a new booking, but still occupies both sides of the buffer.
  const legacy=purchase(),oldTime=base+day;
  const before=await slotAt(oldTime-90*minute),after=await slotAt(oldTime+90*minute);
  const left=await slotAt(oldTime-89*minute),right=await slotAt(oldTime+89*minute);
  db.prepare('DELETE FROM order_reviews WHERE order_id=?').bind(legacy.id).run();
  db.prepare("UPDATE payment_orders SET consultation_status='scheduled',consultation_at=?,consultation_timezone=? WHERE id=?")
    .bind(new Date(oldTime).toISOString(),zone,legacy.id).run();
  const third=purchase();
  await submit(third);
  const withLegacy=await view(third);
  assert.ok(has(withLegacy,before)&&has(withLegacy,after));
  for(const blocked of [left,right]){
    assert.ok(!has(withLegacy,blocked));
    await book(third,choice(blocked),{status:409});
  }
  await book(legacy,choice(after),{status:denied});
  const offer={action:'offer',at:new Date(oldTime).toISOString(),timezone:zone,url:'https://example.test/PRIVATE_MEETING'};
  await request(path(third),actor,{method:'PATCH',body:{...offer,version:version(third)},status:denied});
  await request(path(winner),actor,{method:'PATCH',body:{...offer,version:version(winner)},status:denied});
  const offered=purchase();
  await submit(offered);
  db.prepare("UPDATE payment_orders SET consultation_status='offered',consultation_at=? WHERE id=?")
    .bind(new Date(firstSlot.start).toISOString(),offered.id).run();
  await book(offered,choice(after),{status:denied});
  await request(path(offered),owner,{method:'PATCH',body:{action:'accept',version:version(offered)},status:denied});
  assert.equal(eventCount(),2);

  // An external appointment added after loading the list invalidates that exact choice.
  const occupied=randomUUID();
  db.prepare('INSERT INTO calendar_mock_events(id,start_at,end_at) VALUES(?,?,?)').bind(occupied,after.start,after.start+hour).run();
  assert.ok(!has(await view(third),after));
  await book(third,choice(after),{status:409});
  assert.ok(!booking(third));
  assert.equal(cardCount(third),0);
  db.prepare('DELETE FROM calendar_mock_events WHERE id=?').bind(occupied).run();
  assert.ok(has(await view(third),after));

  // The provider outage leaves a reservation only. A retry must reuse it without duplicating chat or events.
  const delayed=choice(after,'telemost'),fourth=purchase();
  await submit(fourth);
  db.prepare("CREATE TRIGGER reject_event BEFORE INSERT ON calendar_mock_events BEGIN SELECT RAISE(ABORT,'PRIVATE_MOCK_FAILURE'); END").run();
  const beforeRetry=version(third);
  const waiting=await book(third,delayed,{status:202});
  assert.equal(waiting.order.bookingPending,true);
  assert.equal(waiting.order.version,beforeRetry+1);
  assert.equal((await view(third)).booking.requestId,delayed.requestId);
  assert.equal((await view(third,{who:actor})).booking.requestId,undefined);
  await book(third,delayed,{status:202,server:peer});
  assert.equal(version(third),beforeRetry+1);
  assert.equal(count("SELECT count(*) n FROM order_messages WHERE kind='booking_pending'"),1);
  assert.equal(waiting.booking.status,'pending');
  await patch(third,cancel(third),{status:409});
  await patch(third,reschedule(third,before),{status:409});
  assert.equal(booking(third).status,'pending');
  assert.equal(cardCount(third),0);
  assert.equal(eventCount(),2);
  assert.ok(!has(await view(fourth),after));
  await book(fourth,choice(after),{server:peer,status:409});
  await book(third,choice(before),{status:409});
  await unpublish(after.id,{status:409});
  db.prepare('DROP TRIGGER reject_event').run();
  // The provider succeeded after the timeout. No second insert is allowed.
  db.prepare('INSERT INTO calendar_mock_events(id,start_at,end_at) VALUES(?,?,?)')
    .bind(booking(third).event_id,after.start,after.start+hour).run();
  const resumed=await book(third,delayed,{server:peer});
  assertScheduled(third,after,delayed,resumed);
  assert.equal(eventCount(),3);

  // The same protected endpoints also work for a guest before their first sign-in.
  const key=randomBytes(32).toString('hex'),guest='guest:'+hash(key);
  cookies.set(guest,'__Host-criterion_guest='+key);
  const guestOrder=purchase({user:guest});
  await submit(guestOrder);
  assert.ok(has(await view(guestOrder),before));
  await view(guestOrder,{who:'other',status:denied});
  await view(third,{who:guest,status:denied});
  const guestChoice={...choice(before,'whatsapp'),zone:'Pacific/Auckland'};
  assertScheduled(guestOrder,before,guestChoice,await book(guestOrder,guestChoice));
  const guestSlot=await slotAt(base+8*day);
  const guestMove=await patch(guestOrder,reschedule(guestOrder,guestSlot));
  assert.equal(guestMove.booking.start,guestSlot.start);
  assert.equal(guestMove.booking.zone,guestChoice.zone);
  assert.equal(cardCount(guestOrder,'rescheduled'),1);
  assert.equal(eventCount(),4);

  // A single order cannot consume two different times, even when both were still free.
  const a=await slotAt(base+2*day),b=await slotAt(base+3*day);
  const alternatives=[a,b].map(slot=>choice(slot,'telegram'));
  const paired=await Promise.all(alternatives.map((body,j)=>book(fourth,body,{server:j?peer:app,status:[200,409]})));
  assert.deepEqual(paired.map(r=>r.http).sort(),[200,409]);
  const j=paired.findIndex(r=>r.http===200);
  assertScheduled(fourth,[a,b][j],alternatives[j],paired[j]);
  const spare=[a,b][1-j];
  assert.equal(eventCount(),5);
  const stale=purchase();
  await submit(stale);
  assert.ok(has(await view(stale),spare));
  refund(stale);
  await book(stale,choice(spare),{status:denied});
  assert.ok(!booking(stale));
  refund(guestOrder);
  await book(guestOrder,guestChoice,{status:denied});
  assert.equal(cardCount(guestOrder),1);
  assert.equal(eventCount(),5);
  assert.equal(count('SELECT count(*) n FROM consultation_bookings'),5);
  await appointmentChanges(legacy,guestOrder,foreign);
  await missedAppointments(guest,foreign);
  // Changing the active reviewer role hides both calendars, including on an open page.
  db.prepare("DELETE FROM staff_roles WHERE account_id=?").bind(actor).run();
  await schedule({status:denied});
  await request(admin,'admin2',{status:503});
  await view(third,{status:denied});
  await book(third,delayed,{status:denied});
  grant();
  assert.equal((await view(third)).booking.status,'scheduled');
  // A local app without the switch keeps the existing manual flow.
  const disabled=await createTestApp({bindings:{...bindings,DATABASE_PATH:file,CRITERION_CALENDAR_MODE:''},fetchMock});
  try{
    await schedule({server:disabled,status:404});
    await request(admin,'admin2',{server:disabled,status:404});
    assert.ok(!(await request('/api/admin/tasks','admin2',{server:disabled})).canViewSlots);
    await view(third,{server:disabled,status:404});
    const unchanged=purchase();
    await submit(unchanged);
    const card=await request(path(unchanged),owner,{server:disabled});
    assert.equal(card.bookingEnabled,undefined);
    await request(path(unchanged),actor,{server:disabled,method:'PATCH',
      body:{...offer,at:new Date(spare.start).toISOString(),version:version(unchanged)}});
  }finally{await disabled.dispose();}
  assert.deepEqual(outbound,[]);
  for(const server of [app,peer])assert.doesNotMatch(server.logs(),/PRIVATE_|@example\.test|meet\.google|guest:[a-f0-9]+/i);
  await plannerCases();
  console.log('Schedule passed:',checks,'HTTP checks for access, time windows, concurrency, retries, rescheduling, cancellation, missed appointments, mock calendar, chat and refunds.');
}finally{
  await peer?.dispose();
  await app.dispose();
}
