import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const hour=3_600_000, now=Date.now(), reviewer='reviewer', origin='https://criterion.test';
const bindings={
  CRITERION_REVIEWER_ID:reviewer, CRITERION_ORDER_OPERATORS:reviewer,
  CRITERION_DEADLINE_REMINDERS_ENABLED:'true', PAYMENT_RECONCILIATION_ENABLED:'false',
  AUTH_PUBLIC_URL:origin, RESEND_API_KEY:'PRIVATE_RESEND_KEY', EMAIL_FROM:'Criterion <mail@example.test>',
};
const email=id=>id+'@example.test';
const ids=new Map();
function id(key){
  if(!ids.has(key))ids.set(key,randomUUID());
  return ids.get(key);
}
const attempts=[], unexpected=[];
const failOnce=['retry','refund','held','finished','submitted'];
const fetchMock={dispatch(request){
  if(request.method!=='POST'||request.url!=='https://api.resend.com/emails'){
    unexpected.push(request.method);
    throw new Error('Unexpected outbound request');
  }
  const mail=JSON.parse(request.body),key=request.headers['idempotency-key'];
  const fail=failOnce.some(name=>mail.to[0]===email(name))&&!attempts.some(a=>a.mail.to[0]===mail.to[0]);
  const provider=fail?null:randomUUID();
  attempts.push({mail,key,provider});
  return {status:fail?503:200,body:JSON.stringify(fail?{error:'PRIVATE_RESEND_FAILURE'}:{id:provider}),
    headers:{'content-type':'application/json'}};
}};

function fixtures(db){
  function account(name){
    db.prepare(`INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at)
      VALUES(?,?,'fixture','fixture','fixture',?,?)`).bind(name,email(name),now-72*hour,now-72*hour).run();
  }
  function purchase(name,remaining,{state='waiting',guest=false,test=0,status='CONFIRMED',hold=false,
    finished=false,pack='video'}={}){
    account(name);
    const order=id(name), document=id('doc-'+name), owner=guest?'guest:'+id('guest-'+name):name;
    const due=now+remaining*hour, paid=due-48*hour, date=new Date(paid).toISOString();
    const product=packageById(pack);
    const offer=JSON.stringify({...product,contents:packageContents(product),terms:['PRIVATE_TERMS']});
    const body=JSON.stringify({title:'PRIVATE_TITLE',sections:[{content:'PRIVATE_CONTRACT'}]});
    db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state,selected_package,is_test)
      VALUES(?,?,'PRIVATE_TITLE','services','review',?,?,?,?,?,?)`)
      .bind(document,owner,body,date,date,status==='REFUNDED'?'refunded':'paid',pack,test).run();
    db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,
      updated_at,package_snapshot,is_test) VALUES(?,?,?,?,?,'PRIVATE_TERMINAL',?,?,?,?,?)`)
      .bind(order,document,owner,document,product.amount,status,paid,paid,offer,test).run();
    db.prepare('INSERT INTO checkout_emails(order_id,account_id,email) VALUES(?,?,?)').bind(order,name,email(name)).run();
    if(hold)db.prepare('INSERT INTO delivery_controls(order_id,held) VALUES(?,1)').bind(order).run();
    if(!state)return;
    const handed=state!=='waiting';
    db.prepare(`INSERT INTO order_reviews(order_id,reviewer_id,state,paid_at,due_at,submitted_at,version_number,snapshot)
      VALUES(?,?,?,?,?,?,?,?)`).bind(order,handed?reviewer:null,state,paid,due,handed?paid+1000:null,
        handed?1:null,handed?body:null).run();
    if(finished)db.prepare(`INSERT INTO order_service_events(id,order_id,actor,action,created_at)
      VALUES(?,?,?,'video',?)`).bind(id('event-'+name),order,reviewer,now-1000).run();
  }
  account(reviewer);
  return purchase;
}

function seed(db,saved){
  const purchase=fixtures(db), restarted=Boolean(saved);
  purchase('guest',22,{guest:true});
  purchase('urgent',7);
  purchase('working',6,{state:'working'});
  purchase('late',-1,{state:'issued'});
  // A 503 is ambiguous. The next worker must re-check the live order before retrying.
  purchase('retry',21);
  purchase('refund',20,{status:restarted?'REFUNDED':'CONFIRMED'});
  purchase('held',19,{hold:restarted});
  purchase('finished',18,{state:restarted?'issued':'waiting',finished:restarted});
  purchase('submitted',17,{state:restarted?'submitted':'waiting'});
  // Never eligible, even if the worker has capacity on the second startup.
  purchase('test',5,{test:1});
  purchase('pending',4,{status:'PARTIAL_REFUNDED'});
  purchase('done',3,{state:'issued',finished:true});
  purchase('early',25);
  purchase('history',-25);
  purchase('noaction',23,{state:'submitted'});
  purchase('legacy',4,{state:null});
  purchase('base',4,{state:null,pack:'contract'});

  // Recreate the same durable queue in the second isolated test database.
  // Make retries due without changing their fingerprints, attempts or identities.
  for(const row of saved??[])db.prepare(`INSERT INTO deadline_reminders
    (order_id,kind,state,attempts,next_at,created_at,updated_at,provider_id,last_error,fingerprint)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(row.order_id,row.kind,row.state,row.attempts,
      row.state==='pending'?now-1:row.next_at,row.created_at,row.updated_at,row.provider_id,row.last_error,row.fingerprint).run();
}

const expected=[
  ['guest','customer_day'],['urgent','customer_soon'],['urgent','reviewer_soon'],
  ['working','reviewer_soon'],['late','reviewer_overdue'],...failOnce.map(name=>[name,'customer_day']),
];
const find=(rows,name,kind)=>rows.find(row=>row.order_id===id(name)&&row.kind===kind);
async function run(saved){
  const app=await createTestApp({bindings,fetchMock,seed:db=>seed(db,saved)});
  try{
    const read=()=>app.database().prepare('SELECT * FROM deadline_reminders').all().results;
    const end=Date.now()+8000;
    while(Date.now()<end){
      const rows=read();
      if(saved?find(rows,'retry','customer_day')?.state==='accepted':
        expected.every(([name,kind])=>['pending','accepted'].includes(find(rows,name,kind)?.state)
          &&find(rows,name,kind).attempts===1))break;
      await wait(25);
    }
    await wait(100);
    const rows=read();
    assert.deepEqual(unexpected,[]);
    assert.doesNotMatch(app.logs()+JSON.stringify(rows),/PRIVATE_|@example\.test/);
    for(const [name,kind] of expected){
      const row=find(rows,name,kind);
      if(saved&&failOnce.includes(name)&&name!=='retry'){
        assert.ok(!row||row.attempts===1&&row.state!=='accepted',name+' must not be retried');
        continue;
      }
      assert.ok(row,name+' '+kind);
      assert.equal(row.attempts,saved&&name==='retry'?2:1);
      if(!saved&&failOnce.includes(name)){
        assert.equal(row.state,'pending');
        assert.ok(row.next_at>row.updated_at);
        continue;
      }
      assert.equal(row.state,'accepted',name+' '+kind);
      assert.ok(row.provider_id);
      const sent=attempts.find(call=>call.provider===row.provider_id);
      assert.deepEqual(sent?.mail.to,[email(kind.startsWith('reviewer_')?reviewer:name)]);
    }
    return rows;
  }finally{await app.dispose();}
}

// The same paid consultation only warrants a booking reminder when a client
// could actually choose a time. Exercise the real slot and calendar queries.
async function consultations(open){
  const calls=[];
  const app=await createTestApp({
    bindings:{...bindings,CRITERION_CALENDAR_MODE:'mock'},
    seed(db){
      const purchase=fixtures(db);
      const at=hours=>Math.ceil(now/60_000)*60_000+hours*hour;
      function meeting(name,status,offset,remaining=18){
        purchase(name,remaining,{pack:'consultation',state:'issued'});
        db.prepare(`UPDATE payment_orders SET consultation_status=?,consultation_at=?,meeting_url=?
          WHERE id=?`).bind(status,offset==null?null:new Date(at(offset)).toISOString(),
          'https://meet.google.com/PRIVATE_MEETING',id(name)).run();
      }
      meeting('future','offered',72);
      meeting('expired','offered',-1);
      meeting('scheduled','scheduled',96);
      meeting('choose','pending');
      meeting('orphan','offered',120,5);
      db.prepare('UPDATE order_reviews SET reviewer_id=NULL WHERE order_id=?').bind(id('orphan')).run();
      purchase('blocked',20);
      db.prepare("UPDATE accounts SET status='blocked' WHERE id='blocked'").run();
      purchase('rejected',21);
      // One slot is too close, another is occupied in the simulated calendar.
      for(const offset of open?[12,48,144]:[12,48]){
        db.prepare('INSERT INTO consultation_slots(id,reviewer_id,start_at,request_id,created_at) VALUES(?,?,?,?,?)')
          .bind(randomUUID(),reviewer,at(offset),randomUUID(),now).run();
      }
      db.prepare('INSERT INTO calendar_mock_events(id,start_at,end_at) VALUES(?,?,?)')
        .bind(randomUUID(),at(48),at(49)).run();
    },
    fetchMock:{dispatch(request){
      if(request.method!=='POST'||request.url!=='https://api.resend.com/emails'){
        unexpected.push(request.method);
        throw new Error('Unexpected consultation provider');
      }
      const mail=JSON.parse(request.body),provider=randomUUID();
      calls.push({mail,provider});
      const rejected=mail.to[0]===email('rejected');
      return {status:rejected?422:200,body:JSON.stringify(rejected?{message:'PRIVATE_REJECTION'}:{id:provider}),
        headers:{'content-type':'application/json'}};
    }},
  });
  try{
    const read=()=>app.database().prepare('SELECT * FROM deadline_reminders').all().results;
    // The rejection is the last eligible order by due_at. Its terminal state
    // signals that both positive and negative cases have been considered.
    const end=Date.now()+8000;
    while(Date.now()<end&&find(read(),'rejected','customer_day')?.state!=='failed')await wait(25);
    const rows=read(), rejected=find(rows,'rejected','customer_day');
    assert.equal(rejected?.state,'failed');
    assert.equal(rejected.last_error,'MAIL_PROVIDER_REJECTED');
    assert.equal(rejected.attempts,1);
    assert.equal(rejected.provider_id,null);
    assert.deepEqual(unexpected,[]);
    assert.doesNotMatch(app.logs()+JSON.stringify(rows),/PRIVATE_|@example\.test/);
    const recipients=open?['future','choose','rejected']:['future','rejected'];
    assert.equal(rows.length,recipients.length);
    assert.deepEqual(calls.map(c=>c.mail.to[0]).sort(),recipients.map(email).sort());
    for(const name of recipients){
      const row=find(rows,name,'customer_day');
      const {mail,provider}=calls.find(c=>c.mail.to[0]===email(name));
      assert.deepEqual(mail.to,[email(name)]);
      assert.doesNotMatch(JSON.stringify(mail),/PRIVATE_|meet\.google|\/admin|token=|attachments/);
      if(name==='rejected')continue;
      assert.equal(row?.state,'accepted');
      assert.equal(row.provider_id,provider);
      assert.match(mail.text,name==='future'?/предложение о времени консультации/:/выберите свободное время консультации/);
      assert.ok(mail.text.includes(origin+'/documents'));
    }
  }finally{await app.dispose();}
}

// No HTTP traffic after startup. New orders and abandoned leases must still get picked up.
async function periodic(saved,original){
  const messages=[];
  const app=await createTestApp({bindings,fetchMock:{dispatch(request){
    assert.equal(request.url,'https://api.resend.com/emails');
    messages.push({mail:JSON.parse(request.body),key:request.headers['idempotency-key']});
    return {status:200,body:JSON.stringify({id:randomUUID()}),headers:{'content-type':'application/json'}};
  }}});
  try{
    const db=app.database(),purchase=fixtures(db);
    const previous=find(saved,'retry','customer_day');
    // Same payment time but a different mailbox must not receive the old message.
    for(const name of ['retry','inflight','changed']){
      purchase(name,21);
      db.prepare(`INSERT INTO deadline_reminders(order_id,kind,state,attempts,next_at,created_at,updated_at,fingerprint)
        VALUES(?,'customer_day','sending',1,?,?,?,?)`).bind(id(name),name==='inflight'?Date.now()+hour:now-1,
        previous.created_at,previous.updated_at,previous.fingerprint).run();
    }
    // A brand new task must also be discovered by the timer.
    purchase('new',4,{state:'submitted'});
    const state=name=>db.prepare('SELECT state,attempts FROM deadline_reminders WHERE order_id=?').bind(id(name)).first();
    const end=Date.now()+25_000;
    while(Date.now()<end&&state('new')?.state!=='accepted')await wait(100);
    assert.equal(state('new')?.state,'accepted');
    assert.equal(state('retry')?.state,'accepted');
    assert.equal(state('retry').attempts,2);
    assert.equal(state('changed')?.state,'cancelled');
    assert.equal(state('inflight')?.state,'sending');
    assert.equal(state('inflight').attempts,1);
    assert.equal(messages.length,2);
    assert.equal(messages[0].key,original.key);
    assert.deepEqual(messages[0].mail,original.mail);
    assert.deepEqual(messages[1].mail.to,[email(reviewer)]);
    assert.match(messages[1].mail.text,/\/admin\?tab=tasks&task=/);
    assert.match(app.logs(),/mailType.{1,5}deadline/);
    assert.doesNotMatch(app.logs(),/PRIVATE_|@example\.test/);
  }finally{await app.dispose();}
}

const saved=await run();
assert.equal(attempts.length,expected.length);
assert.equal(new Set(attempts.map(a=>a.key)).size,expected.length);
await run(saved);
assert.equal(attempts.length,expected.length+1);
const [initial,retry]=attempts.filter(a=>a.mail.to[0]===email('retry'));
assert.equal(initial.provider,null);
assert.ok(retry.provider);
assert.equal(initial.key,retry.key);
assert.deepEqual(initial.mail,retry.mail);
for(const {mail,key} of attempts){
  assert.ok(key&&mail.subject&&mail.text);
  assert.deepEqual(Object.keys(mail).sort(),['from','subject','text','to']);
  assert.doesNotMatch(key+mail.subject+mail.text,/PRIVATE_|@example\.test|token=|password=|meet\.google|\.docx|\.pdf/i);
  for(const [,link] of mail.text.matchAll(/(https?:\/\/[^\s]+)/g))assert.equal(new URL(link).origin,origin);
}
await consultations(false);
await consultations(true);
await periodic(saved,initial);
console.log('Deadline mail passed: four reminder types, verified recipients, retry safety, restart, periodic sweep, leases, calendar availability and provider rejection.');
