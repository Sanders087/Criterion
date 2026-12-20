import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test',tasks='/api/admin/tasks',orders='/api/service-orders/';
const app=await createTestApp({bindings:{
  CRITERION_REVIEWER_ID:'reviewer',CRITERION_ORDER_OPERATORS:'reviewer',CRITERION_SUPPORT_IDS:'support',
}});
const db=app.database(),cookies=new Map(),now=Date.now(),hour=3_600_000;
let checks=0;

function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600_000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}

function fixture(title,dueAt,{kind='video',state='waiting',status='CONFIRMED',revoked,appointment,events=[]}={}){
  const id=randomUUID(),pack=packageById(kind),paidAt=dueAt-48*hour;
  const doc=makeContract('services','form',title);
  doc.stage='review';
  doc.sections=[{id:'term',title:'Предмет',content:'PRIVATE_DEADLINE_TEXT'}];
  doc.versions.push(snapshot(doc,'Договор'));
  const purchase={...pack,contents:packageContents(pack),terms:['Synthetic terms']};
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state,selected_package)
    VALUES(?,'buyer',?,?,?,?,?,?,?,?)`).bind(doc.id,title,doc.kind,doc.stage,JSON.stringify(doc),doc.createdAt,
    doc.updatedAt,status==='REFUNDED'?'refunded':status==='NEW'?'unpaid':'paid',kind).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,
    package_snapshot,consultation_status,consultation_at,consultation_timezone)
    VALUES(?,?,'buyer',?,?,'fixture',?,?,?,?,?,?,?)`).bind(id,doc.id,doc.id,pack.amount,status,paidAt,now,JSON.stringify(purchase),
    appointment?'offered':'pending',appointment??null,appointment?'Asia/Bangkok':null).run();
  if(state){
    const handed=state!=='waiting';
    db.prepare(`INSERT INTO order_reviews(order_id,reviewer_id,state,paid_at,due_at,submitted_at,version_number,snapshot)
      VALUES(?,?,?,?,?,?,?,?)`).bind(id,handed?'reviewer':null,state,paidAt,dueAt,handed?paidAt+1000:null,handed?1:null,
      handed?JSON.stringify({number:1,title,at:doc.createdAt,sections:doc.sections}):null).run();
  }
  if(revoked)db.prepare(`INSERT INTO refund_access(order_id,version,pending,revoked,updated_at,rule_version)
    VALUES(?,2,0,?,?,1)`).bind(id,JSON.stringify(revoked),now).run();
  for(const action of events)db.prepare('INSERT INTO order_service_events(id,order_id,actor,action,created_at) VALUES(?,?,?,?,?)')
    .bind(randomUUID(),id,'reviewer',action,now-1000).run();
  return {id,doc:doc.id,dueAt,paidAt};
}

async function request(path,user='reviewer',body,expected=200,method=body?'POST':'GET',source=origin){
  const response=await app.dispatchFetch(origin+path,{
    method,headers:{cookie:cookies.get(user)||'',origin:source,'content-type':'application/json'},
    body:JSON.stringify(body),
  });
  assert.equal(response.status,expected,method+' '+path+' as '+user);
  const data=await response.json();
  if(path.startsWith(tasks)||path==='/api/workspace'||!response.ok)
    assert.doesNotMatch(JSON.stringify(data),/PRIVATE_DEADLINE_TEXT/);
  checks++;
  return data;
}
const detail=order=>request(tasks+'/'+order.id);
const ids=page=>page.items.map(item=>item.id);
function verify(order,fixture,services){
  if(!services){
    assert.equal(order.deadlines,undefined,fixture.id);
    return;
  }
  assert.ok(Array.isArray(order.deadlines));
  assert.equal(order.deadlines.length,Object.keys(services).length);
  for(const [service,done] of Object.entries(services)){
    assert.deepEqual(order.deadlines.find(item=>item.service===service),{service,done,dueAt:fixture.dueAt});
  }
}

try{
  for(const role of ['reviewer','support','buyer','other'])account(role);
  const waiting=fixture('Ждём клиента',now+8*hour);
  const stale=fixture('Срочный разбор',now-hour,{state:'submitted'});
  const appointment=new Date(now+5*24*hour).toISOString();
  const meeting=fixture('Срочная встреча',now+2*hour,{kind:'consultation',state:'issued',appointment});
  const partial=fixture('Срочный частичный возврат',now,{status:'PARTIAL_REFUNDED',state:'working',revoked:['video']});
  const videoOnly=fixture('Осталось видео',now+hour,{status:'PARTIAL_REFUNDED',state:'submitted',revoked:['review']});
  const later=fixture('Следующий день',now+9*hour);
  const completed=fixture('Исполнено',now-hour,{state:'issued',events:['review_confirmed','video']});
  const refunded=fixture('Возврат',now-hour,{status:'REFUNDED'});
  const paused=fixture('Сверка',now+hour,{status:'PARTIAL_REFUNDED'});
  const old=fixture('Старый заказ',now-hour,{state:null});
  const contract=fixture('Договор',now-hour,{kind:'contract',state:null});
  const unpaid=fixture('Не оплачен',now+hour,{state:null,status:'NEW'});

  await request(tasks+'?stage=soon','buyer',undefined,403);
  await request(tasks+'?stage=overdue','support',undefined,403);
  await request(tasks,'reviewer',{q:'срочный',stage:'soon'},403,'POST','https://outside.test');
  await request(orders+waiting.id,'other',undefined,404);
  const soon=await request(tasks+'?stage=soon');
  const overdue=await request(tasks+'?stage=overdue');
  assert.deepEqual(ids(soon),[videoOnly.id,meeting.id,waiting.id]);
  assert.deepEqual(ids(overdue),[stale.id,partial.id]);
  assert.ok(soon.items.every(item=>item.dueAt>soon.asOf&&item.dueAt<=soon.asOf+8*hour));
  assert.ok(overdue.items.every(item=>item.dueAt<=overdue.asOf));
  assert.equal(soon.items.find(item=>item.id===waiting.id).step,'version');
  assert.deepEqual(ids(await request(tasks+'?stage=soon&packageId=consultation')),[meeting.id]);
  assert.deepEqual(ids(await request(tasks,'reviewer',{q:'сРОЧНЫЙ',packageId:'video',stage:'overdue'})),ids(overdue));
  assert.deepEqual(ids(await request(tasks,'reviewer',{q:'сроч',stage:'soon',sort:'activity'})),[meeting.id]);
  assert.equal((await detail(waiting)).documentAvailable,false);

  // The client may accept a meeting outside the initial term. Acceptance must
  // not restart the clock, nor complete a service before it has taken place.
  const scheduled=await request(orders+meeting.id,'buyer',{action:'accept',version:0},200,'PATCH');
  assert.equal(scheduled.consultationStatus,'scheduled');
  assert.equal(scheduled.consultationAt,appointment);
  verify(scheduled,meeting,{review:true,consultation:false});
  assert.equal((await detail(meeting)).context.paidAt,meeting.paidAt);
  assert.deepEqual(ids(await request(tasks+'?stage=soon')),ids(soon));

  // A delayed handoff never replaces the deadline frozen at payment.
  await request(orders+waiting.id+'/review','buyer',{requestId:randomUUID(),number:1,revision:0});
  assert.equal((await detail(waiting)).order.review.dueAt,waiting.dueAt);
  const workspace=await request('/api/workspace','buyer');
  const summary=order=>workspace.documents.find(item=>item.id===order.doc).order;
  assert.equal(summary(meeting).consultationAt,appointment);
  assert.equal(summary(completed).complete,true);
  assert.equal(summary(completed).signatureReady,false);
  assert.equal(summary(completed).videoReady,false);
  assert.equal(summary(paused).access.pending,true);
  for(const [order,expected] of [
    [waiting,{review:false,video:false}],[stale,{review:false,video:false}],
    [meeting,{review:true,consultation:false}],[completed,{review:true,video:true}],
    [partial,{review:false}],[videoOnly,{video:false}],[later,{review:false,video:false}],
    [refunded,null],[paused,null],[old,null],[contract,null],[unpaid,null],
  ]){
    verify(summary(order),order,expected);
    verify(await request(orders+order.id,'buyer'),order,expected);
    verify((await request('/api/documents/'+order.doc,'buyer')).order,order,expected);
    if(order!==contract&&order!==unpaid)verify((await detail(order)).order,order,expected);
  }

  // A missed handoff stays payable and private until the owner actually submits.
  const lost=fixture('Долго нет версии',now-9*24*hour,{kind:'consultation'});
  await request(tasks+'?stage=awaiting_client','support',undefined,403);
  const clients=await request(tasks+'?stage=awaiting_client');
  assert.equal(clients.awaitingClientCount,1);
  assert.deepEqual(ids(clients),[lost.id]);
  assert.equal(clients.items[0].step,'version');
  const empty=await request(tasks,'reviewer',{q:'Долго нет',stage:'active'});
  assert.deepEqual(empty.items,[]);
  assert.equal(empty.awaitingClientCount,1,'separate list must be visible from an empty queue');
  assert.equal((await request(tasks+'?packageId=video')).awaitingClientCount,0);
  assert.ok(!ids(await request(tasks+'?stage=overdue')).includes(lost.id));
  assert.ok(ids(await request(tasks+'?stage=version')).includes(lost.id));
  assert.ok(ids(await request(tasks+'?stage=all')).includes(lost.id));
  assert.equal((await detail(lost)).documentAvailable,false);
  const saved=()=>db.prepare('SELECT * FROM order_reviews WHERE order_id=?').bind(lost.id).first();
  assert.equal(saved().snapshot,null);
  assert.equal(saved().reviewer_id,null);
  assert.equal(db.prepare('SELECT 1 FROM order_messages WHERE order_id=?').bind(lost.id).first(),null);
  const submit=orders+lost.id+'/review';
  await request(submit,'reviewer',undefined,404);
  await request(submit,'reviewer',{action:'start'},404,'PATCH');
  await request(submit,'other',{number:1,revision:0,requestId:randomUUID()},404);
  const choice={number:1,revision:0,requestId:randomUUID()};
  await request(submit,'buyer',choice);
  await request(submit,'buyer',choice);
  assert.equal(saved().due_at,lost.dueAt);
  assert.equal(saved().paid_at,lost.paidAt);
  assert.equal(saved().version_number,1);
  assert.equal(saved().reviewer_id,'reviewer');
  assert.equal(db.prepare("SELECT count(*) n FROM order_messages WHERE order_id=? AND kind='submitted'").bind(lost.id).first().n,1);
  assert.equal((await request(tasks+'?stage=awaiting_client')).awaitingClientCount,0);
  assert.ok(ids(await request(tasks+'?stage=overdue')).includes(lost.id));
  assert.equal((await detail(lost)).documentAvailable,true);

  // Search and package filters run before pagination, including each deadline band.
  for(const [stage,offset] of [['awaiting_client',-2*hour],['soon',4*hour],['overdue',-3*hour]]){
    const state=stage==='overdue'?'submitted':'waiting';
    const expected=Array.from({length:22},(_,i)=>fixture('Пакетный поиск '+i,now+offset+i*1000,{state}).id);
    fixture('Пакетный поиск другой тариф',now+offset,{kind:'consultation'});
    const filter={stage,packageId:'video',q:'Пакетный поиск'};
    const first=await request(tasks,'reviewer',{...filter,page:1});
    const second=await request(tasks,'reviewer',{...filter,page:2});
    if(stage==='awaiting_client')assert.equal(first.awaitingClientCount,22);
    assert.equal(first.items.length,20);
    assert.ok(first.hasMore&&!second.hasMore);
    assert.deepEqual([...ids(first),...ids(second)],expected);
  }
  // More than 200 newer documents must not strand an old paid order.
  const outside=fixture('Ранее оплаченный',now-90*24*hour,{status:'PARTIAL_REFUNDED',revoked:['contract','review']});
  db.prepare("UPDATE documents SET updated_at='2025-01-01T00:00:00Z' WHERE id=?").bind(outside.doc).run();
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
    INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at)
    SELECT 'filler-'||i,'buyer','Новый документ','services','review','{}','2030-01-01','2030-01-01' FROM n`).run();
  const older=async()=> (await request('/api/workspace','buyer')).documents;
  const docs=await older();
  assert.equal(docs.filter(d=>d.id.startsWith('filler-')).length,200);
  assert.equal(docs.find(d=>d.id===outside.doc).order.review.status,'waiting');
  assert.ok(!docs.find(d=>d.id===completed.doc));
  assert.equal((await request('/api/workspace','other')).documents.length,0);
  await request(orders+outside.id+'/review','buyer',{...choice,requestId:randomUUID()});
  assert.equal((await older()).find(d=>d.id===outside.doc).order.review.status,'submitted');
  assert.doesNotMatch(app.logs(),/PRIVATE_DEADLINE_TEXT/);
  console.log('Deadline controls passed:',checks,'HTTP checks for queue filters, pagination, late handoff, appointments, history and per-service rights.');
}finally{
  await app.dispose();
}
