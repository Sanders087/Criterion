import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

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
function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(hash(token),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
const grant=()=>db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();
function purchase({user=owner,packageId='consultation'}={}){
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
const cardCount=order=>db.prepare("SELECT count(*) n FROM order_messages WHERE order_id=? AND kind='booked'").bind(order.id).first().n;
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
const publish=(start,options={})=>schedule({method:'POST',body:{start,requestId:randomUUID()},...options});
const unpublish=(id,options={})=>schedule({method:'DELETE',body:{id},...options});
const submit=order=>request(path(order)+'/review',order.user,{method:'POST',body:{number:1,revision:1,requestId:randomUUID()}});
const view=(order,{who=order.user,...options}={})=>request(path(order)+'/booking',who,options);
const choice=(slot,method='meet')=>({slotId:slot.id,zone,method,requestId:randomUUID()});
const book=(order,body,options={})=>view(order,{method:'POST',body,...options});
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

try{
  for(const person of [actor,owner,...strangers.filter(Boolean)])account(person);
  grant();
  const foreign={headers:{origin:'https://outside.test'},status:403};
  const first=purchase(),other=purchase({user:'other'});
  const post={method:'POST',body:{start:base,requestId:randomUUID()}};
  for(const who of [owner,...strangers]){
    await request(admin,who,{status:denied});
    await request(admin,who,{...post,status:denied});
  }
  await publish(base,foreign);
  assert.equal((await schedule()).slots.length,0);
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
  // Changing the active reviewer role hides both calendars, including on an open page.
  db.prepare("DELETE FROM staff_roles WHERE account_id=?").bind(actor).run();
  await schedule({status:denied});
  await view(third,{status:denied});
  await book(third,delayed,{status:denied});
  grant();
  assert.equal((await view(third)).booking.status,'scheduled');
  // A local app without the switch keeps the existing manual flow.
  const disabled=await createTestApp({bindings:{...bindings,DATABASE_PATH:file,CRITERION_CALENDAR_MODE:''},fetchMock});
  try{
    await schedule({server:disabled,status:404});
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
  console.log('Schedule passed:',checks,'HTTP checks for access, time windows, concurrency, retries, mock calendar, chat and refunds.');
}finally{
  await peer?.dispose();
  await app.dispose();
}
