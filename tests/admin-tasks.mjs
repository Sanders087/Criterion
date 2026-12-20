import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createTestApp } from './node-app.mjs';

const origin='https://criterion.test';
const site=await createTestApp({bindings:{
  CRITERION_ORDER_OPERATORS:'operator', CRITERION_ADMIN_IDS:'admin', CRITERION_SUPPORT_IDS:'support',
}});
const db=site.database();
const now=Date.now();
const cookies=new Map();
async function request(path,user,post,expected=200,requestOrigin=origin) {
  const headers={};
  if(user) headers.cookie=cookies.get(user);
  if(post) Object.assign(headers,{'Content-Type':'application/json',Origin:requestOrigin});
  const response=await site.dispatchFetch(origin+path,{
    method:post?'POST':'GET',headers,body:post?JSON.stringify(post):undefined,
  });
  assert.equal(response.status,expected,path+' '+user);
  return response.json();
}
function addOrder(id,packageId,status,options={}) {
  const snapshot={id:packageId,name:packageId,signature:packageId!=='contract',video:packageId==='video',
    consultationMinutes:packageId==='consultation'?60:0,contents:[],terms:[]};
  const docId=randomUUID(),owner=options.owner||'customer',at=options.at||now;
  db.prepare('INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(docId,owner,options.title||'Test document '+id,'services','final','{"private":"Synthetic document body"}',String(at),String(at)).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at,
    package_snapshot,signature_file,video_url,consultation_status,consultation_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id,docId,owner,19900,'fixture',status,at,at,JSON.stringify(snapshot),options.signed?Buffer.from('fixture'):null,
      options.videoUrl||null,options.consultation||'pending',options.time||null).run();
  return docId;
}

try {
  for(const [index,id] of ['operator','admin','support','customer'].entries()){
    const token=String(index+1).repeat(64);
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(id,id+'@example.test','fixture','fixture','fixture',now).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
      .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
    cookies.set(id,'__Host-criterion_session='+token);
  }
  addOrder('base','contract','CONFIRMED',{owner:'operator'});
  addOrder('unpaid','video','NEW',{owner:'operator'});
  addOrder('refund','video','REFUNDED',{signed:true,videoUrl:'https://private.example.test/marker'});
  addOrder('awaiting-refund','video','PARTIAL_REFUNDED',{signed:true,videoUrl:'https://private.example.test/marker'});
  addOrder('needs-video','video','CONFIRMED',{signed:true,at:now-86400000,title:'Обслуживание компьютеров'});
  addOrder('done','video','CONFIRMED',{signed:true,videoUrl:'https://private.example.test/marker'});
  addOrder('waiting','consultation','CONFIRMED',{signed:true,consultation:'offered',time:new Date(now+7200000).toISOString()});
  addOrder('expired','consultation','CONFIRMED',{signed:true,consultation:'offered',time:new Date(now-7200000).toISOString()});
  addOrder('held','consultation','CONFIRMED',{signed:true,consultation:'scheduled',time:new Date(now-7200000).toISOString()});
  addOrder('scheduled','consultation','CONFIRMED',{signed:true,consultation:'scheduled',time:new Date(now+7200000).toISOString()});
  addOrder('needs-offer','consultation','CONFIRMED',{signed:true});
  addOrder('needs-pdf','video','CONFIRMED');
  db.prepare('INSERT INTO payment_events(id,order_id,status,amount,created_at) VALUES(?,?,?,?,?)')
    .bind(randomUUID(),'needs-video','CONFIRMED',19900,now-3600000).run();
  db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
    .bind(randomUUID(),'needs-video','operator','signature',now-2000).run();
  const path='/api/admin/tasks';
  await request(path,null,undefined,401);
  for(const role of ['support','customer']){
    await request(path,role,undefined,403);
    await request(path+'/needs-video',role,undefined,403);
  }
  await request(path,'operator',{q:'customer'},403,'https://different.example.test');
  await request(path+'?page=0','operator',undefined,400);
  await request(path+'?q=customer','operator',undefined,400);
  await request(path+'?stage=wrong','operator',undefined,400);

  const queue=await request(path,'operator');
  const ordinary=queue.items.filter(item=>item.step!=='refund_pending');
  assert.deepEqual(ordinary.slice(0,2).map(r=>r.step).sort(),['finish','reschedule']);
  assert.equal(queue.items.find(item=>item.id==='awaiting-refund').step,'refund_pending');
  const held=await request(path+'?stage=refund_pending','operator');
  assert.deepEqual(held.items.map(item=>item.id),['awaiting-refund']);
  const pending=await request(path+'/awaiting-refund','operator');
  assert.equal(pending.order.paid,true);
  assert.deepEqual(pending.order.access,{contract:false,review:false,video:false,consultation:false,pending:true});
  assert.equal(pending.order.videoUrl,null);
  assert.equal(pending.order.signatureReady,false);
  assert.equal(pending.documentAvailable,false);
  assert.ok(!JSON.stringify(pending).includes('private.example.test'));
  assert.deepEqual(new Set(queue.items.map(r=>r.step)),new Set(['finish','reschedule','offer','signature','video','scheduled','waiting','refund_pending']));
  assert.equal(queue.items.find(r=>r.id==='needs-video').paidAt,now-3600000);
  assert.ok(!JSON.stringify(queue).includes('Synthetic document body'));
  const all=await request(path+'?stage=all','admin');
  assert.ok(all.items.some(r=>r.id==='done') && all.items.some(r=>r.id==='refund'));
  assert.ok(!JSON.stringify(all).includes('private.example.test'));
  const byTitle=await request(path,'operator',{q:'оБсЛуЖИвание КОМПЬЮТЕРОВ'});
  assert.deepEqual(byTitle.items.map(r=>r.id),['needs-video']);
  const search=await request(path,'operator',{q:'CUSTOMER@example.test',stage:'video'});
  assert.deepEqual(search.items.map(r=>r.id),['needs-video']);
  assert.equal((await request(path,'operator',{q:'%'})).items.length,0);
  for(const hidden of ['base','unpaid','unknown']){
    await request(path+'/'+hidden,'operator',undefined,404);
    assert.ok(!all.items.some(r=>r.id===hidden));
  }
  const detail=await request(path+'/needs-video','operator');
  assert.ok(detail.documentAvailable);
  assert.deepEqual(detail.context,{title:'Обслуживание компьютеров',email:'customer@example.test',paidAt:now-3600000});
  assert.equal(detail.order.signatureReady,true);
  assert.equal(detail.history[0].actorName,'operator@example.test');
  assert.equal(detail.history[0].action,'signature');
  assert.equal((await request(path+'/refund','operator')).order.videoUrl,null);
  for(let i=0;i<22;i++) addOrder('paged-'+String(i).padStart(2,'0'),'video','CONFIRMED');
  const first=await request(path,'operator',{q:'paged-',page:1});
  const second=await request(path,'operator',{q:'paged-',page:2});
  assert.equal(first.items.length,20);
  assert.ok(first.hasMore && !second.hasMore);
  assert.equal(second.items.length,2);
  assert.equal(new Set([...first.items,...second.items].map(r=>r.id)).size,22);
  console.log('Admin fulfillment tasks passed: staff roles, eligible orders, priorities, stage transitions, search, pagination and history.');
} finally { await site.dispose(); }
