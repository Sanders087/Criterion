import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {app,db,origin,reviewer,hour,day,now,account,purchase,cookies,letters,messages,unexpected,email} from './handoff-fixture.mjs';

let checks=0;
async function request(path,actor=reviewer,body,expected=200,source=origin){
  const response=await app.dispatchFetch(origin+path,{
    method:body?'POST':'GET',headers:{cookie:cookies.get(actor)||'',origin:source,'content-type':'application/json'},
    body:JSON.stringify(body),
  });
  const data=await response.json();
  checks++;
  assert.ok([expected].flat().includes(response.status),actor+' '+path+' returned '+response.status+', expected '+expected);
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE_CONTRACT|PRIVATE_PROVIDER_FAILURE|provider_id|fingerprint/);
  return {status:response.status,data};
}
const detail=async(order,actor)=>(await request(order.task,actor)).data;
const remind=(order,requestId=randomUUID(),expected=200,actor=reviewer,source=origin)=>
  request(order.task,actor,{action:'remind',requestId},expected,source);
const jobs=order=>db.prepare('SELECT * FROM handoff_reminders WHERE order_id=? ORDER BY created_at').bind(order.id).all().results;
const review=order=>db.prepare('SELECT * FROM order_reviews WHERE order_id=?').bind(order.id).first();
async function until(test,label){
  const end=Date.now()+25_000;
  while(!test()){
    assert.ok(Date.now()<end,'Timed out waiting for '+label);
    await wait(35);
  }
}
function waiting(order){
  const row=review(order);
  assert.equal(row.state,'waiting');
  assert.equal(row.snapshot,null);
  assert.equal(row.version_number,null);
  assert.equal(row.reviewer_id,null);
  assert.equal(row.due_at,order.due);
  assert.equal(row.paid_at,order.paid);
  assert.equal(db.prepare('SELECT 1 FROM order_messages WHERE order_id=?').bind(order.id).first(),null);
}

try{
  for(const name of [reviewer,'admin','operator','support'])account(name);
  const focus=purchase('customer');
  const start=await detail(focus);
  assert.equal(start.handoff.canRemind,true);
  assert.equal(start.documentAvailable,false);
  await remind(focus,randomUUID(),401,'anonymous');
  for(const actor of ['operator','support','admin',focus.name])await remind(focus,randomUUID(),403,actor);
  assert.ok(!(await detail(focus,'operator')).handoff?.canRemind);
  await remind(focus,randomUUID(),403,reviewer,'https://other.test');
  await request(focus.task,reviewer,{action:'remind',requestId:randomUUID(),email:email('other')},400);
  assert.equal(jobs(focus).length,0);

  const early=purchase('early',{due:now+46*hour}),held=purchase('held',{held:true}),test=purchase('test',{test:1});
  const refunded=purchase('refund',{status:'REFUNDED'}),paused=purchase('paused',{status:'PARTIAL_REFUNDED'});
  for(const order of [early,held,test,refunded,paused]){
    const data=await detail(order);
    if(order===refunded||order===paused)assert.equal(data.handoff,undefined);
    else assert.equal(data.handoff.canRemind,false);
    await remind(order,randomUUID(),409);
    assert.equal(jobs(order).length,0);
    waiting(order);
  }

  // An automatic eight-hour reminder also counts towards the rolling 24-hour limit.
  const recent=purchase('recent',{due:now-2*hour});
  for(const [kind,at] of [['customer_soon',now-10*hour],['reviewer_overdue',now-2*hour]]){
    db.prepare(`INSERT INTO deadline_reminders(order_id,kind,state,attempts,next_at,created_at,updated_at,provider_id,fingerprint)
      VALUES(?,?,'accepted',1,?,?,?,?,'fixture')`).bind(recent.id,kind,at,at,at,randomUUID()).run();
  }
  const limited=(await detail(recent)).handoff;
  assert.equal(limited.canRemind,false);
  assert.equal(limited.availableAt,now+14*hour);
  await remind(recent,randomUUID(),429);
  assert.equal(jobs(recent).length,0);
  assert.equal(messages.length,0);

  // One idempotent command may be retried after losing the HTTP response.
  const key=randomUUID();
  await Promise.all([remind(focus,key),remind(focus,key)]);
  await until(()=>jobs(focus)[0]?.state==='accepted','first acceptance');
  await remind(focus,key);
  await remind(focus,randomUUID(),429);
  assert.equal(jobs(focus).length,1);
  assert.equal(letters(focus.name).length,1);
  const receipt=jobs(focus)[0],limitedAgain=(await detail(focus)).handoff;
  assert.equal(receipt.request_id,key);
  assert.equal(receipt.actor,reviewer);
  assert.equal(receipt.provider_id,letters(focus.name)[0].id);
  assert.equal(limitedAgain.canRemind,false);
  assert.equal(limitedAgain.last.state,'accepted');
  assert.ok(limitedAgain.last.at>=now&&limitedAgain.availableAt>=now+day);
  waiting(focus);

  // Shift only the mail timestamps. A second day opens one slot for both competing operators.
  db.prepare(`UPDATE handoff_reminders SET created_at=created_at-?,updated_at=updated_at-?,next_at=next_at-?
    WHERE order_id=?`).bind(25*hour,25*hour,25*hour,focus.id).run();
  assert.equal((await detail(focus)).handoff.canRemind,true);
  const race=await Promise.all([remind(focus,randomUUID(),[200,429]),remind(focus,randomUUID(),[200,429])]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,429]);
  await until(()=>jobs(focus)[1]?.state==='accepted','second day');
  assert.equal(jobs(focus).length,2);
  assert.equal(letters(focus.name).length,2);
  assert.notEqual(letters(focus.name)[0].key,letters(focus.name)[1].key);
  waiting(focus);

  // A guest may already have lost the browser cookie. Only the checkout mailbox is eligible.
  const guest=purchase('guest',{guest:true,kind:'consultation'});
  const partial=purchase('partial',{status:'PARTIAL_REFUNDED',revoked:['contract','review']});
  for(const order of [guest,partial]){
    await remind(order);
    await until(()=>jobs(order)[0]?.state==='accepted',order.name);
    assert.equal(letters(order.name).length,1);
    waiting(order);
  }

  const rejected=purchase('rejected'),retry=purchase('retry'),submit=purchase('submit');
  await remind(rejected);
  await until(()=>jobs(rejected)[0]?.state==='failed','permanent rejection');
  assert.equal((await detail(rejected)).handoff.last.state,'failed');
  await remind(rejected,randomUUID(),429);
  for(const order of [retry,submit]){
    await remind(order);
    await until(()=>jobs(order)[0]?.state==='pending'&&jobs(order)[0].attempts===1,'temporary failure');
    await remind(order,randomUUID(),429);
  }

  // The actual handoff ends waiting, never the mail job. A double-click cannot duplicate the staff notification.
  const choice={number:1,revision:0,requestId:randomUUID()};
  await Promise.all([request(submit.review,submit.name,choice),request(submit.review,submit.name,choice)]);
  assert.equal((await detail(submit)).handoff,undefined);
  await remind(submit,randomUUID(),409);
  assert.equal(review(submit).state,'submitted');
  assert.equal(review(submit).reviewer_id,reviewer);
  assert.equal(review(submit).due_at,submit.due);
  assert.equal(review(submit).paid_at,submit.paid);
  assert.equal(db.prepare("SELECT count(*) n FROM order_messages WHERE order_id=? AND kind='submitted'").bind(submit.id).first().n,1);

  // Force the durable worker to re-check both orders. Only the still waiting customer receives a retry.
  db.prepare("UPDATE handoff_reminders SET next_at=? WHERE state='pending'").bind(now-1).run();
  await until(()=>jobs(retry)[0]?.state==='accepted'&&jobs(submit)[0]?.state==='cancelled','retry and cancellation');
  await until(()=>letters(reviewer).length>0,'reviewer notification');
  assert.equal(letters('retry').length,2);
  assert.equal(letters('retry')[0].key,letters('retry')[1].key);
  assert.deepEqual(letters('retry')[0].body,letters('retry')[1].body);
  assert.equal(letters('submit').length,1);
  assert.equal(letters('rejected').length,1);
  assert.equal(letters(reviewer).length,1);
  assert.equal(messages.length,9);
  assert.deepEqual(unexpected,[]);
  for(const {body,key} of messages){
    assert.ok(key&&body.subject&&body.text);
    assert.deepEqual(Object.keys(body).sort(),['from','subject','text','to']);
    assert.equal(body.to.length,1);
    const content=body.subject+' '+body.text;
    assert.doesNotMatch(content,/PRIVATE_|@example\.test|token=|password=|meet\.google|\.docx|\.pdf/i);
    const staff=body.to[0]===email(reviewer);
    const links=Array.from(body.text.matchAll(/https?:\/\/[^\s]+/g),m=>m[0]);
    assert.deepEqual(links,[origin+(staff?'/admin?tab=tasks&task='+submit.id:'/documents')]);
    if(!staff)assert.doesNotMatch(content,/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i);
  }
  const saved=db.prepare('SELECT * FROM handoff_reminders').all().results;
  assert.doesNotMatch(JSON.stringify(saved)+app.logs(),/PRIVATE_|@example\.test/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
  console.log('Handoff mail passed:',checks,'HTTP checks for permissions, cooldowns, concurrent commands, stale retries and late submission. Mock mail only.');
}finally{
  await app.dispose();
}
