import test from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from '../db/sqlite.mjs';
import {retentionPreview} from '../lib/criterion/retention-preview.mjs';

const hour=3_600_000, day=24*hour, now=Date.parse('2027-02-28T15:22:11.123Z');
const paid=Date.parse('2024-02-29T15:22:11.123Z');
const message=Date.parse('2026-02-28T15:22:11.123Z');
const policy={guestHours:24,contractYears:3,chatYears:1,videoDays:90,attachmentDays:null,orderDays:null,backupDays:null};
const secret='PRIVATE_Синтетика@example.test';
const size=Buffer.byteLength(secret);

function fixture(t) {
  const db=openDatabase(':memory:');
  t.after(()=>db.close());
  const run=(sql,...args)=>db.prepare(sql).bind(...args).run();
  const one=(sql,...args)=>db.prepare(sql).bind(...args).first();
  const document=(id,owner,state,created)=>{
    run(`INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state)
      VALUES(?,?,'fixture','services','review',?,?,?,?)`,id,owner,secret,
      new Date(created).toISOString(),new Date(now).toISOString(),state);
  };
  const order=(id,owner,status,active=null)=>{
    run(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
      VALUES(?,?,?,?,100,'fixture',?,?,?,?)`,id,id,owner,active,status,paid-day,now,JSON.stringify({name:secret}));
  };
  const review=(id,at)=>{
    document(id,secret,'paid',paid-day);
    order(id,secret,'CONFIRMED',id);
    run('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)',id,at,at+day);
  };
  const read=(changes={},at=now)=>{
    const rows=retentionPreview(one,{...policy,...changes},at);
    assert.deepEqual(rows.map(row=>row.key),['guests','contracts','issues','messages','videos','attachments','orders','deliveries','uploads']);
    assert.ok(!JSON.stringify(rows).includes('PRIVATE_'));
    for (const {key,...stats} of rows) {
      assert.deepEqual(Object.keys(stats),['total','bytes','due','dueBytes','unknown']);
      for(const value of Object.values(stats))assert.ok(value===null||Number.isSafeInteger(value),key);
    }
    return Object.fromEntries(rows.map(row=>[row.key,row]));
  };
  return {run,one,document,order,review,read};
}

test('Guest report protects attached drafts, open payments and locks and uses creation time to the millisecond',t=>{
  const {run,document,order,read}=fixture(t);
  const guest='guest:'+secret;
  for(const id of ['due','pending','locked','active','invalid','closed'])document(id,guest,'unpaid',now-day);
  document('new',guest,'unpaid',now-day+1);
  document('attached',secret,'unpaid',now-5*day);
  order('pending',guest,'INIT_OUTCOME_UNKNOWN');
  order('active',guest,'NEW','active');
  order('closed',guest,'CANCELED');
  run("UPDATE documents SET lock_token='held',lock_until=? WHERE id='locked'",now+day);
  run("UPDATE documents SET created_at='invalid' WHERE id='invalid'");
  assert.deepEqual(read().guests,{key:'guests',total:7,bytes:size*7,due:2,dueBytes:size*2,unknown:4});
  assert.equal(read({},now-1).guests.due,0);
  assert.equal(read({guestHours:23}).guests.due,3);
  assert.equal(read({guestHours:25}).guests.due,0);
  assert.equal(read().orders.due,null);
  assert.equal(read({orderDays:30}).orders.due,1);
  assert.equal(read({orderDays:30}).orders.unknown,2);
});

test('Contract years follow confirmation, leap day and actual issuance; messages and attachments have independent rules',t=>{
  const {run,document,order,review,read}=fixture(t);
  review('review',paid+1);
  run("INSERT INTO payment_events VALUES('event','review','CONFIRMED',100,?)",paid);
  review('recent',paid+1);
  document('no-payment',secret,'refunded',paid-day);
  order('no-payment',secret,'REFUNDED');
  run("INSERT INTO payment_events VALUES('wrong-amount','no-payment','CONFIRMED',20,?)",paid);
  run("UPDATE order_reviews SET snapshot=? WHERE order_id='review'",secret);
  run("INSERT INTO review_drafts VALUES('review',1,?,'request',?,'reviewer')",secret,now);
  for (const n of [1,2]) {
    const at=paid+n-1;
    run(`INSERT INTO review_approvals(order_id,number,revision,reviewer_id,recipient,token,request_id,confirmed_at,body)
      VALUES('review',?,?,'reviewer',?,'token',?,?,?)`,n,n,secret,'request'+n,at,secret);
    run("INSERT INTO review_issues VALUES('review',?,?,?,'hash','hash')",n,Buffer.alloc(10),Buffer.alloc(20));
    run(`INSERT INTO order_messages(order_id,seq,author,kind,text,created_at) VALUES('review',?,'reviewer','text',?,?)`,
      n,secret,message+n-1);
  }
  run("INSERT INTO order_chat_files VALUES('file','review',1,?,'text/plain',99,'hash',?)",secret,Buffer.alloc(7));
  const result=read();
  assert.deepEqual(result.contracts,{key:'contracts',total:3,bytes:5*size,due:1,dueBytes:3*size,unknown:1});
  assert.deepEqual(result.issues,{key:'issues',total:2,bytes:2*(30+size),due:1,dueBytes:30+size,unknown:0});
  assert.deepEqual(result.messages,{key:'messages',total:2,bytes:2*size,due:1,dueBytes:size,unknown:0});
  assert.deepEqual(result.attachments,{key:'attachments',total:1,bytes:7,due:null,dueBytes:null,unknown:0});
  assert.equal(read({attachmentDays:365}).attachments.dueBytes,7);
  assert.equal(read({attachmentDays:366}).attachments.due,0);
  for (const key of ['contracts','issues','messages']) {
    assert.equal(read({},now-1)[key].due,0);
    assert.equal(read({},now+1)[key].due,2);
    assert.equal(read({contractYears:4,chatYears:2})[key].due,0);
  }
});

test('Published videos count actual stored chunks, never estimate expiry from upload start; read-only reports retain queued files',t=>{
  const {run,one,review,read}=fixture(t);
  review('review',paid);
  const published=now-90*day;
  for (const [id,at] of [['old',published],['new',published+1],['legacy',null],['partial',null]]){
    run(`INSERT INTO order_video_uploads(id,order_id,actor,version,size,mime,created_at,published_at)
      VALUES(?,'review','reviewer',1,4096,'video/mp4',?,?)`,id,published-day,at);
    run('INSERT INTO order_video_chunks VALUES(?,0,?)',id,Buffer.alloc(11));
    if(id!=='partial')run('INSERT INTO order_video_chunks VALUES(?,1,?)',id,Buffer.alloc(22));
  }
  run("UPDATE payment_orders SET video_upload_id='legacy' WHERE id='review'");
  run("INSERT INTO contract_mail(order_id,state,attachment,next_at,created_at,updated_at) VALUES('review','pending',?,?,?,?)",
    Buffer.alloc(42),now,paid,now);
  assert.equal(read().videos.unknown,1);
  run("INSERT INTO order_service_events VALUES('x','review','reviewer','video',?)",published+1);
  const changes=one('SELECT total_changes() AS n');
  run('PRAGMA trusted_schema=OFF');
  run('PRAGMA query_only=ON');
  const result=read();
  assert.deepEqual(result.videos,{key:'videos',total:3,bytes:99,due:1,dueBytes:33,unknown:0});
  assert.deepEqual(result.uploads,{key:'uploads',total:1,bytes:11,due:null,dueBytes:null,unknown:0});
  assert.deepEqual(result.deliveries,{key:'deliveries',total:1,bytes:42,due:null,dueBytes:null,unknown:0});
  assert.equal(read({},now-1).videos.due,0);
  assert.equal(read({videoDays:89}).videos.due,3);
  assert.equal(read({videoDays:91}).videos.due,0);
  assert.deepEqual(one('SELECT total_changes() AS n'),changes);
  assert.equal(one('SELECT count(*) AS n FROM order_video_chunks').n,7);
  assert.equal(one('SELECT length(attachment) AS bytes FROM contract_mail').bytes,42);
});
