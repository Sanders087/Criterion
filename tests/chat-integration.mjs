import {readFileSync} from 'node:fs';
import {publishVideoFile} from './publish-video.mjs';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createFetchMock,createTestApp} from './node-app.mjs';

const origin='https://criterion.test',owner='customer',reviewer='andrey';
const strangers=['other','admin2','support','operator2',null];
const denied=[401,403,404,409],invalid=[400,413,415,422];
const pdf=Buffer.from('%PDF-1.7\n%PRIVATE_ATTACHMENT\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
const sent=[],releaseMail=[],unexpected=[],mock=createFetchMock();
let checks=0,loseReply=false;
mock.get('https://api.resend.com').intercept({method:'POST',path:'/emails'}).reply(200,req=>{
  const id=randomUUID(),key=req.headers['idempotency-key'];
  const event={body:JSON.parse(req.body),key,id};
  if(key?.startsWith('criterion-issue-')){
    releaseMail.push(event);
  }else if(key?.startsWith('criterion-chat-')){
    sent.push(event);
    if(loseReply)throw new DOMException('PRIVATE_PROVIDER_TIMEOUT','TimeoutError');
  }else unexpected.push('Unexpected notification type');
  return JSON.stringify({id});
}).persist();
const app=await createTestApp({
  bindings:{CRITERION_REVIEW_MARK_BASE64:readFileSync('tests/fixtures/review-test.png').toString('base64'),
    CRITERION_REVIEWER_ID:reviewer,CRITERION_ORDER_OPERATORS:'operator2',
    CRITERION_ADMIN_IDS:'admin2',CRITERION_SUPPORT_IDS:'support',
    AUTH_PUBLIC_URL:origin,RESEND_API_KEY:'synthetic-mail',EMAIL_FROM:'Criterion <mail@example.test>'},
  fetchMock:{dispatch(req){
    if(req.url!=='https://api.resend.com/emails'||req.method!=='POST')unexpected.push(new URL(req.url).origin);
    return mock.dispatch(req);
  }},
});
const db=app.database(),cookies=new Map(),now=Date.now();
function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
function grant(){
  db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(reviewer).run();
}
function fixture(who=owner,packageId='video',paid=true){
  const doc=makeContract('services','form','PRIVATE_TITLE'),id=randomUUID(),pack=packageById(packageId);
  doc.revision=1;
  doc.stage='review';
  doc.messages=[{id:randomUUID(),role:'user',text:'PRIVATE_INTERVIEW',at:doc.createdAt}];
  doc.sections=[{id:'subject',title:'Предмет договора',content:'PRIVATE_CONTRACT'}];
  doc.versions.push(snapshot(doc,'Черновик'));
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(doc.id,who,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,paid?'paid':'unpaid',packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture',?,?,?,?)`).bind(id,doc.id,who,doc.id,pack.amount,paid?'CONFIRMED':'NEW',now,now,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Synthetic terms']})).run();
  if(paid&&pack.signature)db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)')
    .bind(id,now,now+172800000).run();
  return {id,who,doc};
}

async function request(order,who,method,endpoint,body,expected=200,extra={}){
  const url=origin+'/api/service-orders/'+order.id+(endpoint?'/'+endpoint:'');
  const multipart=body instanceof FormData,raw=Buffer.isBuffer(body);
  const headers={origin,cookie:cookies.get(who)||'',...extra};
  if(body!==undefined&&!multipart)headers['content-type']=raw?'application/pdf':'application/json';
  const response=await app.dispatchFetch(url,{method,headers,body:multipart||raw?body:JSON.stringify(body)});
  checks++;
  assert.ok([expected].flat().includes(response.status),method+' '+endpoint+' as '+who+' returned '+response.status+', expected '+expected);
  if(!response.ok){
    assert.doesNotMatch(await response.text(),/PRIVATE_|@example\.test|%PDF/);
    return;
  }
  if(endpoint.startsWith('attachments/')){
    assert.match(response.headers.get('cache-control'),/no-store/);
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.match(response.headers.get('content-disposition'),/^attachment/i);
    assert.match(response.headers.get('content-type'),/^application\/pdf/);
    return Buffer.from(await response.arrayBuffer());
  }
  return response.json();
}
const submit=order=>request(order,order.who,'POST','review',{number:1,revision:order.doc.revision,requestId:randomUUID()});
const message=text=>({requestId:randomUUID(),text});
const send=(order,who,body,status,headers)=>request(order,who,'POST','messages',body,status,headers);
const list=(order,who,query='',status)=>request(order,who,'GET','messages'+query,undefined,status);
const mark=(order,who,seq,status)=>request(order,who,'PATCH','messages',{readThrough:seq},status);
const upload=(order,who,form,status,headers)=>request(order,who,'POST','attachments',form,status,headers);
const download=(order,who,id,status)=>request(order,who,'GET','attachments/'+id,undefined,status);
function attachment({requestId=randomUUID(),bytes=pdf,name='review.pdf',type='application/pdf'}={}){
  const form=new FormData();
  form.set('requestId',requestId);
  form.set('text','PRIVATE_CAPTION');
  form.set('file',new Blob([bytes],{type}),name);
  return form;
}
const mailJobs=order=>db.prepare('SELECT * FROM order_chat_mail WHERE order_id=? ORDER BY seq').bind(order.id).all().results;
async function waitMail(order,seq,state){
  const until=Date.now()+5000;
  do{
    const row=mailJobs(order).find(job=>job.seq===seq);
    if(row?.state===state&&row.attempts>0)return row;
    await delay(25);
  }while(Date.now()<until);
  assert.fail('Expected chat notification '+state+' for #'+seq);
}
function checkMail({body,key},order,seq){
  assert.equal(key,'criterion-chat-'+order.id+'-'+seq);
  assert.deepEqual(body.to,[reviewer+'@example.test']);
  assert.ok(body.subject);
  const link=new URL(body.text.match(/https:\/\/[^\s]+/)?.[0]);
  assert.equal(link.origin,origin);
  assert.equal(link.pathname,'/admin');
  assert.equal(link.searchParams.get('tab'),'tasks');
  assert.equal(link.searchParams.get('task'),order.id);
  assert.doesNotMatch(JSON.stringify(body),/PRIVATE_|customer@example\.test|other@example\.test|%PDF|__Host-|#action=login/);
  assert.equal(body.attachments?.length||0,0);
}

try{
  for(const id of [owner,reviewer,...strangers.filter(Boolean)])account(id);
  grant();
  const order=fixture(),other=fixture('other','consultation');
  for(const unavailable of [order,fixture(owner,'contract'),fixture(owner,'video',false)]){
    await list(unavailable,owner,'',denied);
    await send(unavailable,owner,message('PRIVATE_NOT_SENT'),denied);
    await list(unavailable,reviewer,'',denied);
  }
  await submit(order);
  await submit(other);
  const initial=await list(order,owner);
  assert.equal(initial.status,'submitted');
  assert.equal(initial.unread,0);
  assert.ok(initial.items.some(i=>i.kind==='submitted'&&i.author==='system'));
  assert.doesNotMatch(JSON.stringify(initial),/PRIVATE_(TITLE|INTERVIEW|CONTRACT)/);
  assert.equal((await list(order,reviewer)).unread,0);
  const forged={origin:'https://wrong.test'};
  await send(order,owner,message('PRIVATE_NOT_SENT'),403,forged);
  await send(order,owner,message('   '),400);
  await send(order,owner,message('x'.repeat(4001)),invalid);
  await send(order,owner,{...message('PRIVATE_NOT_SENT'),author:'reviewer'},400);
  for(const id of strangers){
    await list(order,id,'',denied);
    await send(order,id,message('PRIVATE_NOT_SENT'),denied);
    await mark(order,id,initial.items[0].seq,denied);
  }
  assert.equal(sent.length,0);

  // The same request can be retried concurrently. It must create one chat entry and one mail job.
  const body=message('PRIVATE_CLIENT_TEXT — проверьте пункт 2');
  const [a,b]=await Promise.all([send(order,owner,body),send(order,owner,body)]);
  const posted=a.item;
  assert.equal(posted.kind,'text');
  assert.equal(posted.author,'customer');
  assert.equal(posted.text,body.text);
  assert.ok(posted.at>0&&Number.isSafeInteger(posted.seq));
  assert.deepEqual(b.item,posted);
  await send(order,owner,{...body,text:'PRIVATE_CHANGED_TEXT'},409);
  const firstMail=await waitMail(order,posted.seq,'accepted');
  assert.equal(mailJobs(order).length,1);
  assert.equal(sent.length,1);
  checkMail(sent[0],order,posted.seq);
  assert.equal(firstMail.provider_id,sent[0].id);
  assert.doesNotMatch(JSON.stringify(firstMail),/PRIVATE_|@example\.test/);
  const getAs=async (path,who)=>{
    const res=await app.dispatchFetch(origin+path,{headers:{cookie:cookies.get(who)}});
    assert.equal(res.status,200);checks++;
    return res.json();
  };
  const tasks='/api/admin/tasks?packageId=video&sort=activity';
  const queue=await getAs(tasks,reviewer);
  assert.equal(queue.items.find(t=>t.id===order.id).unread,1);
  assert.equal((await getAs(tasks,'admin2')).items.find(t=>t.id===order.id).unread,0);
  assert.ok(!JSON.stringify(queue).includes('PRIVATE_CLIENT_TEXT'));
  const incoming=await list(order,reviewer);
  assert.equal(incoming.unread,1);
  assert.equal(incoming.items.filter(i=>i.text===body.text).length,1);
  assert.equal((await list(order,owner)).unread,0);
  for(const who of ['other',reviewer]){
    const separate=await list(other,who);
    assert.equal(separate.unread,0);
    assert.ok(!JSON.stringify(separate).includes(body.text));
  }
  await list(other,owner,'',denied);
  assert.equal((await list(order,reviewer)).unread,1,'GET alone cannot mark messages read');
  await request(order,reviewer,'PATCH','messages',{readThrough:posted.seq},403,forged);
  assert.equal((await mark(order,reviewer,posted.seq)).ok,true);
  const read=await list(order,reviewer);
  assert.equal(read.unread,0);
  assert.equal(read.readThrough,posted.seq);
  await mark(order,reviewer,initial.items[0].seq);
  assert.equal((await list(order,reviewer)).readThrough,posted.seq,'a stale tab cannot rewind read receipts');

  await request(order,reviewer,'PATCH','review',{action:'start'});
  const started=await list(order,owner);
  assert.equal(started.status,'working');
  assert.ok(started.items.some(i=>i.author==='system'&&i.kind==='working'));
  assert.equal(started.unread,0);
  const reply=(await send(order,reviewer,message('PRIVATE_REVIEWER_TEXT'))).item;
  assert.equal(reply.author,'reviewer');
  assert.equal((await list(order,owner)).unread,1);
  assert.equal((await list(order,reviewer)).unread,0);

  // A file in the conversation never counts as delivery of the paid package.
  for(const id of [owner,...strangers])await upload(order,id,attachment(),denied);
  await upload(order,reviewer,attachment(),403,forged);
  await upload(order,reviewer,attachment({bytes:Buffer.from('PRIVATE_BAD_FILE')}),invalid);
  await upload(order,reviewer,attachment({name:'file.png',type:'image/png'}),invalid);
  const oversized=Buffer.concat([pdf,Buffer.alloc(5*1024*1024),Buffer.from('%%EOF\n')]);
  await upload(order,reviewer,attachment({bytes:oversized}),413);
  const fileKey=randomUUID();
  const {item:file}=await upload(order,reviewer,attachment({requestId:fileKey}));
  assert.deepEqual((await upload(order,reviewer,attachment({requestId:fileKey}))).item,file);
  assert.equal(file.author,'reviewer');
  assert.equal(file.kind,'file');
  assert.equal(file.text,'PRIVATE_CAPTION');
  assert.equal(file.file.name,'review.pdf');
  assert.equal(file.file.size,pdf.byteLength);
  assert.ok(file.file.id);
  for(const who of [owner,reviewer])assert.deepEqual(await download(order,who,file.file.id),pdf);
  for(const who of strangers)await download(order,who,file.file.id,denied);
  for(const who of [reviewer,'other'])await download(other,who,file.file.id,denied);
  const withFile=await list(order,owner);
  assert.equal(withFile.unread,2);
  const customerDocs=await getAs('/api/workspace',owner);
  assert.equal(customerDocs.documents.find(d=>d.id===order.doc.id).order.unread,2);
  assert.equal(withFile.items.filter(i=>i.kind==='file').length,1);
  assert.equal(withFile.status,'working');
  const service=await request(order,owner,'GET','');
  assert.ok(!service.signatureReady&&!service.complete);
  assert.equal(sent.length,1);
  assert.equal(mailJobs(order).length,1);
  await mark(order,owner,file.seq);
  assert.equal((await list(order,owner)).unread,0);

  // Access to previously downloaded material must be rechecked after revocation.
  db.prepare("DELETE FROM staff_roles WHERE account_id=? AND role='operator'").bind(reviewer).run();
  await list(order,reviewer,'',denied);
  await download(order,reviewer,file.file.id,denied);
  await send(order,reviewer,message('PRIVATE_NOT_SENT'),denied);
  grant();
  db.prepare('UPDATE accounts SET email_verified_at=NULL WHERE id=?').bind(reviewer).run();
  await list(order,reviewer,'',denied);
  await download(order,reviewer,file.file.id,denied);
  db.prepare('UPDATE accounts SET email_verified_at=? WHERE id=?').bind(now,reviewer).run();

  // Both cursor directions are exclusive, chronologically ordered and independent of read receipts.
  const trail=[];
  for(let i=0;i<32;i++)trail.push((await send(order,reviewer,message('PRIVATE_REPLY_'+i))).item.seq);
  const recent=await list(order,owner);
  const ids=page=>page.items.map(i=>i.seq);
  assert.deepEqual(ids(recent),trail.slice(-30));
  assert.equal(recent.hasMore,true);
  assert.equal(recent.unread,32);
  const previous=await list(order,owner,'?before='+recent.items[0].seq);
  assert.equal(previous.hasMore,false);
  assert.deepEqual(ids(previous),[...ids(withFile),...trail.slice(0,2)]);
  const forward=await list(order,owner,'?after='+file.seq);
  assert.deepEqual(ids(forward),trail.slice(0,30));
  assert.equal(forward.hasMore,true);
  const newest=await list(order,owner,'?after='+forward.items.at(-1).seq);
  assert.deepEqual(ids(newest),trail.slice(30));
  assert.equal(newest.hasMore,false);
  assert.deepEqual(ids(await list(order,owner,'?after='+trail.at(-1))),[]);
  await mark(order,owner,trail.at(-1));
  assert.equal((await list(order,owner)).unread,0);
  assert.equal(sent.length,1);

  await request(order,reviewer,'PUT','signature',pdf,409,{'x-order-version':String(service.version)});
  const {preview}=await request(order,reviewer,'POST','preview',{revision:0});
  const {approval}=await request(order,reviewer,'POST','issue',{
    token:preview.token,revision:0,requestId:randomUUID(),confirm:true,
  });
  assert.equal(approval.number,1);
  const signed=await request(order,reviewer,'GET','');
  assert.equal(signed.signatureReady,true);
  const deadline=Date.now()+5000;
  while(!releaseMail.length&&Date.now()<deadline)await delay(25);
  assert.equal(releaseMail.length,1);
  assert.equal(releaseMail[0].key,'criterion-issue-'+order.id+'-1');
  assert.deepEqual(releaseMail[0].body.to,[owner+'@example.test']);
  assert.equal(releaseMail[0].body.attachments.length,2);
  assert.equal(sent.length,1,'a system card does not send a message notification to the reviewer');
  assert.equal((await list(order,owner)).status,'issued');
  await request(order,reviewer,'PATCH','',{action:'video',version:signed.version,url:'https://example.test/PRIVATE_VIDEO'},409);
  assert.equal((await list(order,owner)).status,'issued');
  const complete=await publishVideoFile(app,order.id,signed.version,{origin,cookie:cookies.get(reviewer)});
  assert.equal(complete.complete,true);
  const done=await list(order,owner);
  assert.equal(done.status,'complete');
  assert.equal(done.unread,0);
  assert.deepEqual(done.items.filter(i=>i.kind==='issue').map(i=>i.issueNumber),[1]);
  for(const kind of ['issue','video'])assert.ok(done.items.some(i=>i.author==='system'&&i.kind===kind));
  const later=(await send(order,owner,message('PRIVATE_AFTER_COMPLETION'))).item;
  await waitMail(order,later.seq,'accepted');
  assert.equal(sent.length,2);
  assert.notEqual(sent[0].key,sent[1].key);
  checkMail(sent[1],order,later.seq);
  assert.equal((await list(order,reviewer)).unread,1);
  const after=(await send(order,reviewer,message('PRIVATE_FINAL_ANSWER'))).item;
  assert.equal((await list(order,owner)).items.at(-1).seq,after.seq);
  assert.equal(mailJobs(order).length,2);

  // The provider may accept a notification but lose the reply. The chat still succeeds.
  loseReply=true;
  const lost=message('PRIVATE_LOST_RESPONSE');
  const saved=(await send(other,'other',lost)).item;
  const pending=await waitMail(other,saved.seq,'pending');
  assert.ok(pending.next_at>pending.created_at);
  assert.equal(sent.length,3);
  checkMail(sent[2],other,saved.seq);
  assert.deepEqual((await send(other,'other',lost)).item,saved);
  assert.equal(mailJobs(other).length,1);
  assert.equal((await list(other,reviewer)).items.filter(i=>i.text===lost.text).length,1);
  assert.ok(!(await list(order,reviewer)).items.some(i=>i.text===lost.text));
  assert.equal(new Set(sent.slice(2).map(m=>m.key)).size,1);

  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(order.id).run();
  db.prepare("UPDATE documents SET billing_state='refunded' WHERE id=?").bind(order.doc.id).run();
  for(const who of [owner,reviewer]){
    const refunded=await list(order,who);
    assert.equal(refunded.status,'refunded');
    assert.ok(!refunded.items.some(item=>item.issueNumber));
    assert.ok(refunded.items.some(i=>i.text===after.text));
    await download(order,who,file.file.id,denied);
  }
  await upload(order,reviewer,attachment(),denied);
  const trial=fixture();
  db.prepare("UPDATE payment_orders SET is_test=1 WHERE id=?").bind(trial.id).run();
  db.prepare("UPDATE documents SET is_test=1 WHERE id=?").bind(trial.doc.id).run();
  await submit(trial);
  const mailCount=sent.length;
  await send(trial,owner,message('PRIVATE_TEST_ORDER'));
  assert.equal(mailJobs(trial).length,0);
  assert.equal(sent.length,mailCount);
  const afterRefund=await send(order,reviewer,message('PRIVATE_AFTER_REFUND'));
  assert.ok((await list(order,owner)).items.some(m=>m.seq===afterRefund.item.seq));
  const original=JSON.parse(db.prepare('SELECT body FROM documents WHERE id=?').bind(order.doc.id).first().body);
  assert.deepEqual(original.messages,order.doc.messages,'the customer conversation is not part of the AI interview');
  assert.doesNotMatch(app.logs(),/PRIVATE_|@example\.test|%PDF/);
  assert.equal(releaseMail.length,1);
  assert.deepEqual(unexpected,[]);
  console.log('Order chat passed: '+checks+' HTTP checks for access, notifications, retries, history, uploads, completion and refund.');
}finally{
  await app.dispose();
}
