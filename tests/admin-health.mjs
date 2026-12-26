import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestApp } from './node-app.mjs';
import { bindingsGoogle, calendarFake } from './google-fixture.mjs';

const origin = 'https://criterion.test';
const endpoint = origin + '/api/admin/health/test';
const modelUrl = 'https://api.openai.com/v1/models/gpt-4.1';
const mailUrl = 'https://api.resend.com/domains?limit=1';
const gatewayUrl = 'https://srv678677.hstgr.cloud/criterion-tbank/';
const tokens = {admin:'a', admin2:'b', support:'c', operator:'d', customer:'e', admin3:'f'};
const privateText = 'SYNTHETIC-PRIVATE-RESPONSE';
const modelKey = 'synthetic-model-key';
const mailKey = 'synthetic-mail-key';
const terminal = 'fixtureDEMO';
const password = 'fixture-password';
const piiToken = 'synthetic-detector-token-123456789';
const calls = [];
let mailStatus = 403;
let modelBody = JSON.stringify({object:'model',id:'gpt-4.1'});
let contradictBank = false;
let gatewayMode = 'demo';
const reply = (status, body) => ({status,body,headers:{'content-type':'application/json'}});

// Even unexpected requests are recorded and rejected; a regression cannot contact a real provider.
const fetchMock = {dispatch(message) {
  const {url,method,headers,body} = message;
  calls.push({url,method});
  switch (url) {
    case 'http://127.0.0.1:8100/health':
      assert.equal(method,'GET');
      return reply(200,'{"status":"ready","profile":"ru-contract-v2"}');
    case 'http://127.0.0.1:8100/analyze': {
      assert.equal(method,'POST');
      assert.equal(headers.authorization,'Bearer '+piiToken);
      const {texts} = JSON.parse(body);
      const email = 'quality@example.test';
      const spans = texts.flatMap((text,textIndex) => {
        const start = text.indexOf(email);
        return start<0 ? [] : [{textIndex,start,end:start+email.length,entityType:'EMAIL'}];
      });
      return reply(200,JSON.stringify({profile:'ru-contract-v2',offsetUnit:'utf16',spans}));
    }
    case modelUrl:
      assert.equal(method,'GET');
      assert.equal(headers.authorization,'Bearer '+modelKey);
      return reply(200,modelBody);
    case mailUrl:
      assert.equal(method,'GET');
      assert.equal(headers.authorization,'Bearer '+mailKey);
      return reply(mailStatus,mailStatus===200 ? '{"data":[]}' : privateText);
    case gatewayUrl+'health':
      assert.equal(method,'GET');
      assert.equal(headers.authorization,undefined);
      return reply(200,JSON.stringify({ok:true,mode:gatewayMode}));
    case gatewayUrl+'bank/CheckOrder': {
      assert.equal(method,'POST');
      const data = JSON.parse(body);
      assert.deepEqual(Object.keys(data).sort(),['OrderId','TerminalKey','Token']);
      assert.equal(data.TerminalKey,terminal);
      assert.match(data.OrderId,/^[a-f0-9-]{36}$/);
      const hash = createHash('sha256').update(data.OrderId+password+terminal).digest('hex');
      assert.equal(data.Token,hash);
      return reply(200,JSON.stringify({Success:false,ErrorCode:'335',OrderId:contradictBank?'different':data.OrderId}));
    }
    default: throw new Error('Unexpected request in admin health test');
  }
}};

const staff = {CRITERION_ADMIN_IDS:'admin,admin2,admin3',CRITERION_SUPPORT_IDS:'support',CRITERION_ORDER_OPERATORS:'operator'};
const app = await createTestApp({fetchMock,bindings:{...staff,
  OPENAI_API_KEY:modelKey, RESEND_API_KEY:mailKey, EMAIL_FROM:'mail@example.test',
  PII_ANALYZER_URL:'http://127.0.0.1:8100/analyze',PII_ANALYZER_TOKEN:piiToken,
  TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:password,TBANK_GATEWAY_URL:gatewayUrl,
  TBANK_GATEWAY_SECRET:'a'.repeat(64),TBANK_PUBLIC_URL:origin,TBANK_RECEIPT_MODE:'external',
}});

function seed(instance, roles) {
  const db = instance.database();
  for (const role of roles) {
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(role,role+'@example.test','test','test','test',Date.now()).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(
      createHash('sha256').update(tokens[role].repeat(64)).digest('hex'),role,Date.now()+3600000).run();
  }
}
function request(instance, body, {actor='admin',from=origin,method='POST',url=endpoint}={}) {
  const headers = {origin:from,'content-type':'application/json'};
  if (tokens[actor]) headers.cookie='__Host-criterion_session='+tokens[actor].repeat(64);
  return instance.dispatchFetch(url,{method,headers,body:body && JSON.stringify(body)});
}
async function report(target,actor='admin',instance=app) {
  const response = await request(instance,{target},{actor});
  const value = await response.json();
  assert.equal(response.status,200,JSON.stringify(value));
  assert.match(response.headers.get('cache-control'),/no-store/);
  assert.equal(value.target,target);
  if(target==='googleCalendar'||target==='all')assert.equal(value.reviewerReady,false);
  assert.ok(Number.isFinite(Date.parse(value.checkedAt)));
  assert.ok(value.steps.length>=1);
  for (const secret of [privateText,modelKey,mailKey,password,piiToken]) assert.ok(!JSON.stringify(value).includes(secret));
  return value.steps;
}

try {
  seed(app,Object.keys(tokens));
  const db = app.database();
  const page = await request(app,undefined,{url:origin+'/admin?tab=health',method:'GET'});
  const html = await page.text();
  assert.equal(page.status,200);
  assert.match(html,/<option value="googleCalendar">Google Calendar и Meet<\/option>[\s\S]*?<option value="all">Весь цикл<\/option><\/select>/);
  assert.match(html,/>Тест<\/button>/);
  assert.ok(calls.every(call=>call.url==='http://127.0.0.1:8100/health'));
  calls.length=0;
  for (const [actor,status] of [['guest',401],['customer',403],['operator',403],['support',403]]) {
    assert.equal((await request(app,{target:'all'},{actor})).status,status);
  }
  assert.equal((await request(app,undefined,{method:'GET'})).status,405);
  assert.equal((await request(app,{target:'all'},{from:'https://other.example.test'})).status,403);
  for (const body of [{target:'not-a-system'},{target:'bank',url:'https://other.example.test'},{}]) {
    assert.equal((await request(app,body)).status,400);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE action='health.test'").first().n,0);
  assert.equal(calls.length,0);

  const all = await report('all');
  assert.deepEqual(all.map(s=>s.status),['passed','passed','passed','skipped','passed','passed','skipped','passed','passed','passed','passed'],JSON.stringify(all));
  assert.match(all[3].detail,/отправку/);
  assert.deepEqual(calls.map(c=>c.url).sort(),['http://127.0.0.1:8100/analyze',modelUrl,mailUrl,gatewayUrl+'bank/CheckOrder',gatewayUrl+'health'].sort());
  for (const table of ['payment_orders','documents','order_video_uploads','order_video_chunks']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).first().n,0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts').first().n,Object.keys(tokens).length);
  assert.deepEqual(db.prepare('SELECT actor,action,target FROM admin_events').all().results.map(row=>({...row})),
    [{actor:'admin',action:'health.test',target:'all'}]);

  modelBody = privateText.repeat(1500);
  assert.equal((await report('ai'))[0].status,'failed');
  mailStatus = 200;
  assert.equal((await report('resend'))[0].status,'passed');
  mailStatus = 401;
  assert.equal((await report('resend'))[0].status,'failed');
  contradictBank = true;
  assert.equal((await report('bank'))[0].status,'failed');
  gatewayMode = 'live';
  assert.equal((await report('paymentGateway'))[0].status,'failed');
  const before = calls.length;
  for (let i=0;i<8;i++) assert.equal((await report('sqlite','admin2'))[0].status,'passed');
  assert.equal((await request(app,{target:'all'},{actor:'admin2'})).status,429);
  assert.equal(calls.length,before);
} finally { await app.dispose(); }

const direct = await createTestApp({fetchMock,bindings:{...staff,TBANK_TRANSPORT:'direct'}});
try {
  seed(direct,['admin']);
  const before = calls.length;
  const all = await report('all','admin',direct);
  assert.deepEqual(all.map(s=>s.status),['passed','skipped','skipped','skipped','skipped','skipped','skipped','passed','passed','passed','passed'],JSON.stringify(all));
  assert.match(all[5].detail,/напрямую/);
  assert.equal(all[6].label,'Google Calendar и Meet');
  assert.deepEqual(await report('googleCalendar','admin',direct),[all[6]]);
  assert.equal(calls.length,before);
} finally { await direct.dispose(); }
const labels=['Авторизация Google','Занятость календаря','Создание тестовой встречи','Ссылка Google Meet',
  'Перенос встречи','Удаление тестовой встречи'];
const success=['passed','passed','passed','passed','passed','scheduled'];
const denied=['failed','skipped','skipped','skipped','skipped','skipped'];
const incomplete=await createTestApp({fetchMock,bindings:{...staff,CRITERION_CALENDAR_MODE:'google'}});
try {
  seed(incomplete,['admin']);
  const before=calls.length;
  assert.deepEqual((await report('googleCalendar','admin',incomplete)).map(s=>s.status),denied);
  assert.equal(calls.length,before);
} finally { await incomplete.dispose(); }

// The diagnostic must work without a reviewer, a purchase, or a customer record.
const google=calendarFake();
let rejectPath, holdInsert, dropProbeMarker=false, loseDelete=false;
const traffic=[],deleteTimes=[];
const transport={async dispatch(message){
  const {method,url,body}=message;
  if(method==='DELETE')deleteTimes.push(Date.now());
  const path=new URL(url).pathname;
  traffic.push(message);
  if(rejectPath?.(method,path))return reply(403,privateText);
  if(loseDelete&&method==='DELETE')google.lostWrite=true;
  const response=google.dispatch(message);
  if(method==='POST'&&path.endsWith('/events')){
    if(dropProbeMarker)delete google.events.get(JSON.parse(body).id).extendedProperties.private.criterionProbe;
    if(holdInsert){
      holdInsert.entered.resolve();
      await holdInsert.resume.promise;
    }
  }
  return response;
}};
const calendar=await createTestApp({bindings:{...staff,...bindingsGoogle},fetchMock:transport});
try {
  seed(calendar,Object.keys(tokens));
  const db=calendar.database();
  const pending=()=>db.prepare('SELECT * FROM calendar_probes').all().results;
  const file=db.prepare('PRAGMA database_list').first().file;
  const writes=()=>traffic.filter(r=>r.method!=='GET'&&new URL(r.url).pathname.includes('/events'));
  const privateData=/FAKE_CALENDAR|SYNTHETIC_PROVIDER_ERROR|SYNTHETIC-PRIVATE-RESPONSE|meet\.google\.com|@example\.test|criterion-fixture\.apps|criterionProbe|criterionEvent/;
  async function check(actor='admin',target='googleCalendar'){
    const steps=await report(target,actor,calendar);
    assert.doesNotMatch(JSON.stringify(steps),privateData);
    assert.doesNotMatch(calendar.logs(),privateData);
    const rows=target==='all'?steps.slice(6,-4):steps;
    assert.deepEqual(rows.map(s=>s.label),labels);
    assert.ok(rows.every(s=>s.detail?.trim()));
    if(rows[5].status==='scheduled'){
      const [row]=pending();
      assert.deepEqual(rows[5].calendarPreview,{startAt:row.target_at,deleteAt:row.lease_until});
      assert.equal(Date.parse(google.events.get(row.event_id).start.dateTime),row.target_at);
      assert.doesNotMatch(JSON.stringify(row),privateData);
    }
    return rows.map(s=>s.status);
  }
  // Bring the deadline forward in the isolated database. A new process must
  // honor it even when the clock hasn't yet reached the next periodic sweep.
  async function recoverPreview({delay=0,failed=false,protectedEvent=false}={}){
    const deadline=Date.now()+delay;
    assert.equal(db.prepare("UPDATE calendar_probes SET lease_until=? WHERE lease='preview'").bind(deadline).run().meta.changes,1);
    const before=deleteTimes.length;
    const worker=await createTestApp({bindings:{...bindingsGoogle,DATABASE_PATH:file},fetchMock:transport});
    try{
      const until=Date.now()+delay+5000;
      while(pending()[0]?.lease&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,25));
      if(protectedEvent)assert.equal(deleteTimes.length,before,'never delete a repurposed meeting');
      else{
        assert.ok(deleteTimes.length>before);
        assert.ok(deleteTimes[before]>=deadline,'no early deletion on startup');
      }
      if(failed||protectedEvent)assert.equal(pending()[0].lease,'');
      else assert.deepEqual(pending(),[]);
      assert.doesNotMatch(worker.logs(),privateData);
    }finally{await worker.dispose();}
  }
  const selection={target:'googleCalendar'};
  for(const [actor,status] of [['guest',401],['customer',403],['operator',403],['support',403]])
    assert.equal((await request(calendar,selection,{actor})).status,status);
  assert.equal((await request(calendar,selection,{from:'https://other.example.test'})).status,403);
  assert.equal((await request(calendar,{...selection,eventId:'a'.repeat(32)})).status,400);
  assert.equal(traffic.length,0);

  const started=Date.now();
  assert.deepEqual(await check(),success);
  const [preview]=pending();
  assert.ok(preview.lease_until>=started+300000&&preview.lease_until<=Date.now()+300000);
  assert.deepEqual(writes().map(r=>r.method),['POST','PATCH']);
  assert.equal(google.events.size,1);
  assert.equal(google.events.get(preview.event_id).hangoutLink,google.url);
  assert.deepEqual(await check('admin3','all'),['passed','passed','skipped','skipped','skipped','scheduled']);
  assert.deepEqual(pending(),[preview],'repeat must not remove or extend the preview');
  assert.deepEqual(writes().map(r=>r.method),['POST','PATCH']);
  await recoverPreview({delay:3200});
  const [insert,move,remove]=writes();
  assert.deepEqual(writes().map(r=>r.method),['POST','PATCH','DELETE']);
  const event=JSON.parse(insert.body);
  assert.equal(event.summary,'Проверка Criterion');
  assert.equal(event.visibility,'private');
  assert.equal(event.transparency,'transparent');
  assert.deepEqual(event.reminders,{useDefault:false});
  assert.ok(!event.attendees&&!event.description);
  assert.equal(event.extendedProperties.private.criterionEvent,event.id);
  assert.equal(event.extendedProperties.private.criterionProbe,event.id);
  assert.ok(event.conferenceData.createRequest.requestId);
  assert.ok(Date.parse(event.start.dateTime)>Date.now()+14*86400000,'must not occupy a bookable hour');
  assert.notEqual(JSON.parse(move.body).start.dateTime,event.start.dateTime);
  for(const r of writes())assert.equal(new URL(r.url).searchParams.get('sendUpdates'),'none');
  for(const r of [move,remove]){
    assert.equal(new URL(r.url).pathname,new URL(insert.url).pathname+'/'+event.id);
    assert.match(r.headers['if-match'],/^".+"$/);
  }
  assert.notEqual(move.headers['if-match'],remove.headers['if-match']);
  assert.ok(traffic.some(r=>new URL(r.url).pathname.endsWith('/freeBusy')));
  assert.equal(google.events.size,0);
  assert.deepEqual(pending(),[]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_events WHERE action='health.test' AND target='googleCalendar'").first().n,1);

  traffic.length=0;
  assert.deepEqual(await check('admin','all'),success);
  assert.equal(traffic.filter(r=>r.url==='https://oauth2.googleapis.com/token').length,1,'each run checks a fresh grant');
  assert.notEqual(JSON.parse(writes()[0].body).id,event.id);
  await recoverPreview();
  assert.equal(google.events.size,0);

  traffic.length=0;
  rejectPath=(_,path)=>path.endsWith('/token');
  assert.deepEqual(await check(),denied);
  rejectPath=(_,path)=>path.endsWith('/freeBusy');
  assert.deepEqual(await check(),['passed','failed','skipped','skipped','skipped','skipped']);
  assert.equal(writes().length,0);
  rejectPath=(method,path)=>method==='POST'&&path.endsWith('/events');
  assert.deepEqual(await check('admin2'),['passed','passed','failed','skipped','skipped','skipped']);
  assert.deepEqual(writes().map(r=>r.method),['POST']);
  assert.deepEqual(pending(),[]);
  assert.equal(google.events.size,0);
  rejectPath=undefined;
  google.failMeet=true;
  const noMeet=await check();
  assert.equal(noMeet[3],'failed');
  assert.equal(noMeet[5],'passed');
  assert.equal(google.events.size,0);
  google.failMeet=false;

  // A timed-out POST may have succeeded. Find this event by ID instead of inserting a duplicate.
  traffic.length=0;
  google.lostWrite=true;
  assert.deepEqual(await check(),success);
  assert.equal(writes().filter(r=>r.method==='POST').length,1);
  await recoverPreview();
  assert.equal(google.events.size,0);

  // The first conditional PATCH loses a race. The retry must use the current ETag,
  // then prove absence after the provider commits a DELETE and loses the reply.
  traffic.length=0;
  google.reviseBeforePatch=true;
  loseDelete=true;
  assert.deepEqual(await check(),success);
  await recoverPreview();
  loseDelete=false;
  const retried=writes();
  assert.deepEqual(retried.map(r=>r.method),['POST','PATCH','PATCH','DELETE']);
  assert.notEqual(retried[1].headers['if-match'],retried[2].headers['if-match']);
  assert.equal(google.events.size,0);
  assert.deepEqual(pending(),[]);

  // While the server awaits an insert response, even another administrator must not start a second test.
  traffic.length=0;
  holdInsert={entered:Promise.withResolvers(),resume:Promise.withResolvers()};
  const first=check();
  try{
    await Promise.race([holdInsert.entered.promise,first.then(()=>assert.fail('Probe never attempted an insert'))]);
    assert.ok(pending()[0].lease_until>Date.now());
    const parallel=await check('admin2');
    assert.equal(parallel[2],'failed');
    assert.equal(google.events.size,1);
  }finally{holdInsert.resume.resolve();holdInsert=undefined;}
  assert.deepEqual(await first,success);
  assert.equal(writes().filter(r=>r.method==='POST').length,1);
  await recoverPreview();
  assert.equal(google.events.size,0);

  // An unconfirmed deletion must survive the request, blocking more inserts until reconciliation.
  rejectPath=method=>method==='DELETE';
  assert.deepEqual(await check('admin2'),success);
  await recoverPreview({failed:true});
  const [left]=pending();
  assert.doesNotMatch(JSON.stringify(left),privateData);
  assert.equal(left.lease,'');
  assert.equal(google.events.size,1);
  assert.ok(google.events.has(left.event_id));
  traffic.length=0;
  assert.ok((await check('admin2')).includes('failed'));
  assert.ok(!writes().some(r=>r.method==='POST'));
  rejectPath=undefined;
  assert.deepEqual(await check('admin2'),success);
  const removed=writes().findIndex(r=>r.method==='DELETE'&&new URL(r.url).pathname.endsWith('/'+left.event_id));
  assert.ok(removed>=0&&removed<writes().findIndex(r=>r.method==='POST'));
  await recoverPreview();
  assert.equal(google.events.size,0);
  assert.deepEqual(pending(),[]);

  // Simulate process loss with an expired lease. A new process opening the same DB
  // must reconcile the previous probe on startup without another administrator click.
  assert.deepEqual(await check('admin2'),success);
  assert.equal(google.events.size,1);
  traffic.length=0;
  db.prepare("UPDATE calendar_probes SET lease='interrupted',lease_until=0").run();
  const restarted=await createTestApp({bindings:{...bindingsGoogle,DATABASE_PATH:file},fetchMock:transport});
  try{
    const deadline=Date.now()+5000;
    while(pending().length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
    assert.deepEqual(pending(),[]);
    assert.equal(google.events.size,0);
    assert.deepEqual(writes().map(r=>r.method),['DELETE']);
    assert.doesNotMatch(restarted.logs(),privateData);
  }finally{await restarted.dispose();}

  // Someone added an attendee while inspecting the preview. The recovery
  // worker must re-read the current event instead of trusting the old ETag.
  assert.deepEqual(await check('admin3'),success);
  const [protectedMeeting]=google.events.values();
  protectedMeeting.attendees=[{id:'synthetic-guest'}];
  await recoverPreview({protectedEvent:true});
  assert.equal(google.events.size,1);
  delete protectedMeeting.attendees;
  assert.deepEqual(await check('admin3'),success);
  assert.ok(!google.events.has(protectedMeeting.id));
  await recoverPreview();

  // A matching ID alone cannot authorize modifying or deleting an event without the probe marker.
  traffic.length=0;
  dropProbeMarker=true;
  assert.ok((await check('admin2')).includes('failed'));
  assert.deepEqual(writes().map(r=>r.method),['POST']);
  assert.equal(google.events.size,1);
  // Even the original marker is insufficient if someone has repurposed the event.
  const [changed]=google.events.values();
  changed.extendedProperties.private.criterionProbe=changed.id;
  for(const time of [changed.start,changed.end])time.dateTime=new Date(Date.parse(time.dateTime)+86400000).toISOString();
  traffic.length=0;
  assert.equal((await check('admin2'))[5],'failed');
  assert.deepEqual(writes(),[]);
  assert.equal(google.events.size,1);
  assert.equal(google.mail.length,0);
  for(const table of ['payment_orders','documents','consultation_slots','consultation_bookings','calendar_jobs'])
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).first().n,0);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM admin_events WHERE action='health.test'").all().results),privateData);
} finally { await calendar.dispose(); }
console.log('Admin health tests passed: roles, origin, isolated checkout, Google Calendar/Meet lifecycle, recovery, privacy and rate limit.');
