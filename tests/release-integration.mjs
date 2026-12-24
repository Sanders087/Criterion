import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createFetchMock,createTestApp} from './node-app.mjs';

const origin='https://criterion.test',owner='customer',actor='andrey';
const denied=[401,403,404,409],strangers=['admin2','operator2','support','other'];
const stamp=readFileSync('tests/fixtures/review-test.png');
const hash=data=>createHash('sha256').update(data).digest('hex');
const mock=createFetchMock(),sent=[],unexpected=[],providerIds=new Map();
let loseKey,checks=0;
mock.get('https://api.resend.com').intercept({method:'POST',path:'/emails'}).reply(200,req=>{
  const key=req.headers['idempotency-key'];
  sent.push({key,body:JSON.parse(req.body)});
  if(!providerIds.has(key))providerIds.set(key,randomUUID());
  // Simulate a provider that accepted this key but lost its HTTP response.
  if(loseKey===key){
    loseKey=undefined;
    throw new DOMException('PRIVATE_PROVIDER_TIMEOUT','TimeoutError');
  }
  return JSON.stringify({id:providerIds.get(key)});
}).persist();
const app=await createTestApp({
  bindings:{CRITERION_REVIEWER_ID:actor,CRITERION_ADMIN_IDS:'admin2',
    CRITERION_SUPPORT_IDS:'support',CRITERION_ORDER_OPERATORS:'operator2',
    AUTH_PUBLIC_URL:origin,RESEND_API_KEY:'synthetic-mail',EMAIL_FROM:'Criterion <mail@example.test>'},
  fetchMock:{dispatch(req){
    if(req.url!=='https://api.resend.com/emails'||req.method!=='POST')unexpected.push(new URL(req.url).origin);
    return mock.dispatch(req);
  }},
});
const db=app.database(),cookies=new Map(),now=Date.now();
const documentRow=order=>db.prepare('SELECT * FROM documents WHERE id=?').bind(order.doc.id).first();
const reviewRow=order=>db.prepare('SELECT * FROM order_reviews WHERE order_id=?').bind(order.id).first();
const archive=(order,number)=>db.prepare('SELECT docx,pdf,docx_hash,pdf_hash FROM review_issues WHERE order_id=? AND number=?')
  .bind(order.id,number).first();
const jobs=order=>db.prepare('SELECT * FROM review_issue_mail WHERE order_id=? ORDER BY number').bind(order.id).all().results;
const keyFor=(order,number)=>'criterion-issue-'+order.id+'-'+number;
const grant=()=>db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();

function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
function purchase(){
  const customer=owner,packageId='video';
  const id=randomUUID(),pack=packageById(packageId);
  const doc=makeContract('services','form','Договор оказания услуг № 17 — PRIVATE_TITLE');
  doc.revision=7;
  doc.stage='review';
  doc.messages=[{id:randomUUID(),role:'user',text:'PRIVATE_INTERVIEW',at:doc.createdAt}];
  doc.facts={partyA:'PRIVATE_FACT'};
  doc.sections=[{id:'term',title:'Срок услуги',content:'Срок выполнения по согласованию сторон. PRIVATE_ORIGINAL'}];
  doc.versions.push(snapshot(doc,'PRIVATE_LABEL'));
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state,selected_package)
    VALUES(?,?,?,?,?,?,?,?,?,'paid',?)`).bind(doc.id,customer,doc.title,doc.kind,doc.stage,JSON.stringify(doc),doc.revision,
      doc.createdAt,doc.updatedAt,packageId).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at,package_snapshot)
    VALUES(?,?,?,?,?,'fixture','CONFIRMED',?,?,?)`).bind(id,doc.id,customer,doc.id,pack.amount,now,now,
      JSON.stringify({...pack,contents:packageContents(pack),terms:['Synthetic terms']})).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,now,now+172800000).run();
  return {id,doc,customer};
}

async function request(order,endpoint,payload,{who=actor,method='POST',status=200,headers={}}={}){
  const url=origin+'/api/service-orders/'+order.id+'/'+endpoint;
  const response=await app.dispatchFetch(url,{method,headers:{
    origin,cookie:cookies.get(who)||'','content-type':'application/json',...headers,
  },body:Buffer.isBuffer(payload)?payload:JSON.stringify(payload)});
  checks++;
  assert.ok([status].flat().includes(response.status),method+' '+endpoint+' as '+who+' returned '+response.status+', expected '+status);
  if(!response.ok){
    const text=await response.text();
    assert.doesNotMatch(text,/PRIVATE_|@example\.test|%PDF|word\/document\.xml|PK\x03\x04/);
    if(payload?.token)assert.ok(!text.includes(payload.token));
    return;
  }
  assert.match(response.headers.get('cache-control'),/no-store/);
  if(method==='GET'&&endpoint.startsWith('issues/')){
    const pdf=endpoint.endsWith('/pdf');
    assert.match(response.headers.get('content-type'),pdf?/^application\/pdf/:/wordprocessingml\.document/);
    assert.equal(response.headers.get('x-content-type-options'),'nosniff');
    assert.match(response.headers.get('content-disposition'),/^attachment/i);
    assert.match(response.headers.get('content-disposition'),pdf?/\.pdf/i:/\.docx/i);
    return Buffer.from(await response.arrayBuffer());
  }
  return response.json();
}
const list=(order,who,status=200)=>request(order,'issues',undefined,{method:'GET',who,status});
const file=(order,who,number,type,status=200)=>request(order,'issues/'+number+'/'+type,undefined,{method:'GET',who,status});
const edit=(order,revision,text,status=200)=>request(order,'editor',{
  revision,requestId:randomUUID(),title:order.doc.title,sections:[{id:'term',title:'Срок услуги',content:text}],
},{method:'PATCH',status});
async function preview(order,revision,number){
  const {preview}=await request(order,'preview',{revision});
  assert.equal(preview.number,number);
  assert.equal(preview.revision,revision);
  assert.equal(preview.recipient,owner+'@example.test');
  return {token:preview.token,revision,requestId:randomUUID(),confirm:true};
}
async function forbidManualSignature(order){
  const version=db.prepare('SELECT fulfillment_revision AS rev FROM payment_orders WHERE id=?').bind(order.id).first().rev;
  const bytes=Buffer.from('%PDF-1.7\n%PRIVATE_MANUAL\n%%EOF\n');
  await request(order,'signature',bytes,{method:'PUT',status:denied,
    headers:{'content-type':'application/pdf','x-order-version':String(version)}});
}
async function waitJob(order,number,state,attempts){
  const until=Date.now()+23000;
  do{
    const row=jobs(order).find(job=>job.number===number);
    if(row?.state===state&&row.attempts===attempts)return;
    await delay(40);
  }while(Date.now()<until);
  assert.fail('Expected issue '+number+' delivery '+state+' on attempt '+attempts);
}
async function verifyPair(order,approval,marker){
  const {number,revision,confirmedAt}=approval;
  const [docx,pdf]=await Promise.all([file(order,owner,number,'word'),file(order,owner,number,'pdf')]);
  assert.equal(docx.readUInt32LE(0),0x04034b50);
  assert.ok(docx.includes(Buffer.from('word/document.xml')));
  assert.ok(docx.includes(Buffer.from(marker)),'Word must contain the reviewed text');
  assert.doesNotMatch(docx.toString('utf8'),/PRIVATE_(FACT|INTERVIEW|LABEL|ORIGINAL)|word\/media\/|\.png|<w:drawing/);
  assert.match(pdf.subarray(0,8).toString(),/^%PDF-/);
  assert.match(pdf.subarray(-128).toString('latin1'),/%%EOF\s*$/);
  assert.ok(pdf.includes(Buffer.from('/Subtype /Image')),'PDF must include the review mark');
  assert.ok(!docx.includes(stamp)&&!pdf.includes(stamp),'Do not attach a separate original PNG');
  const stored=archive(order,number);
  assert.ok(docx.equals(stored.docx)&&pdf.equals(stored.pdf));
  assert.equal(stored.docx_hash,hash(docx));
  assert.equal(stored.pdf_hash,hash(pdf));
  for(const user of [owner,actor]){
    const {issues}=await list(order,user);
    const item=issues.find(i=>i.number===number);
    assert.equal(item.revision,revision);
    assert.equal(item.confirmedAt,confirmedAt);
    assert.equal(item.docxHash,hash(docx));
    assert.equal(item.pdfHash,hash(pdf));
    assert.doesNotMatch(JSON.stringify(issues),/PRIVATE_|@example\.test|%PDF|word\/document\.xml/);
  }
  assert.ok(docx.equals(await file(order,actor,number,'word')));
  assert.ok(pdf.equals(await file(order,actor,number,'pdf')));
  return {docx,pdf};
}
function verifyDelivery(order,number,pair,count){
  const messages=sent.filter(m=>m.key===keyFor(order,number));
  assert.equal(messages.length,count);
  for(const {body} of messages){
    assert.deepEqual(body.to,[owner+'@example.test']);
    const {attachments,...mail}=body;
    assert.doesNotMatch(JSON.stringify(mail),/PRIVATE_|%PDF|word\/document\.xml/);
    assert.equal(attachments.length,2);
    for(const extension of ['docx','pdf']){
      const attachment=attachments.find(a=>a.filename.toLowerCase().endsWith('.'+extension));
      assert.ok(attachment);
      assert.ok(Buffer.from(attachment.content,'base64').equals(pair[extension]),'Emailed '+extension+' must equal downloaded bytes');
    }
    assert.equal(hash(JSON.stringify(body)),hash(JSON.stringify(messages[0].body)),'Retry must reproduce the same message');
  }
}
async function denyFiles(order,who,number){
  await file(order,who,number,'word',denied);
  await file(order,who,number,'pdf',denied);
}

try{
  const markFile=join(dirname(db.prepare('PRAGMA database_list').first().file),'review-mark.png');
  writeFileSync(markFile,stamp,{mode:0o600,flag:'wx'});
  for(const id of [owner,actor,...strangers])account(id);
  grant();
  const order=purchase(),docBefore=documentRow(order);
  await request(order,'review',{number:1,revision:order.doc.revision,requestId:randomUUID()},{who:owner});
  await request(order,'review',{action:'start'},{method:'PATCH'});
  const selected=reviewRow(order).snapshot;
  await forbidManualSignature(order);
  const {draft}=await edit(order,0,'Пять рабочих дней. PRIVATE_FIRST_EDITION');
  const first=await preview(order,draft.revision,1);
  for(const who of [owner,...strangers]){
    await request(order,'issue',first,{who,status:denied});
    await denyFiles(order,who,1);
  }

  // Fail in the write transaction after rendering, then check every externally observable side effect.
  db.prepare("CREATE TRIGGER reject_review_issue BEFORE INSERT ON review_issues BEGIN SELECT RAISE(ABORT,'PRIVATE_ABORT'); END").run();
  try{
    await request(order,'issue',first,{status:[500,502,503]});
  }finally{
    db.prepare('DROP TRIGGER reject_review_issue').run();
  }
  assert.equal(archive(order,1),null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM review_approvals WHERE order_id=?').bind(order.id).first().n,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM order_messages WHERE order_id=? AND kind IN ('signature','issue')").bind(order.id).first().n,0);
  assert.equal(db.prepare('SELECT signature_file FROM payment_orders WHERE id=?').bind(order.id).first().signature_file,null);
  assert.equal(reviewRow(order).state,'working');
  assert.equal(jobs(order).length,0);
  assert.equal(sent.length,0);
  await denyFiles(order,owner,1);

  loseKey=keyFor(order,1);
  const {approval}=await request(order,'issue',first);
  assert.equal(approval.number,1);
  assert.equal(approval.revision,draft.revision);
  await waitJob(order,1,'pending',1);
  const one=await verifyPair(order,approval,'PRIVATE_FIRST_EDITION');
  verifyDelivery(order,1,one,1);
  assert.equal(reviewRow(order).state,'issued');
  assert.equal(jobs(order).length,1);
  assert.deepEqual((await request(order,'issue',first)).approval,approval);
  await request(order,'issue',{...first,requestId:randomUUID()},{status:409});
  await forbidManualSignature(order);
  for(const who of [null,...strangers]){
    await list(order,who,denied);
    await denyFiles(order,who,1);
  }

  // Simulate the retry deadline. The actual periodic worker must reuse the immutable pair and provider key.
  db.prepare("UPDATE review_issue_mail SET next_at=? WHERE order_id=? AND number=1 AND state='pending'")
    .bind(Date.now()-1000,order.id).run();
  await waitJob(order,1,'accepted',2);
  verifyDelivery(order,1,one,2);
  assert.equal(providerIds.size,1);

  const correction={number:1,reason:'PRIVATE_REASON — исправить опечатку в сроке',requestId:randomUUID()};
  for(const who of [null,owner,...strangers])await request(order,'correction',correction,{who,status:denied});
  await request(order,'correction',correction,{headers:{origin:'https://other.test'},status:403});
  await request(order,'correction',{...correction,reason:'   '},{status:400});
  await request(order,'correction',{...correction,number:2},{status:[404,409]});
  db.prepare("DELETE FROM staff_roles WHERE account_id=? AND role='operator'").bind(actor).run();
  await request(order,'correction',correction,{status:denied});
  await denyFiles(order,actor,1);
  grant();
  const begin=await request(order,'correction',correction);
  assert.equal(begin.review.status,'working');
  await request(order,'correction',correction,{status:[200,409]});
  const current=(await request(order,'editor',undefined,{method:'GET'})).draft;
  assert.equal(current.revision,draft.revision+1);
  assert.deepEqual(current.sections,draft.sections);
  assert.deepEqual(await verifyPair(order,approval,'PRIVATE_FIRST_EDITION'),one);
  await denyFiles(order,owner,2);
  await request(order,'issue',{...first,requestId:randomUUID(),revision:current.revision},{status:409});
  await forbidManualSignature(order);

  const corrected=(await edit(order,current.revision,'Семь рабочих дней. PRIVATE_SECOND_EDITION')).draft;
  const second=await preview(order,corrected.revision,2);
  assert.notEqual(first.token,second.token);
  const answer=await request(order,'issue',second);
  assert.equal(answer.approval.number,2);
  assert.equal(answer.approval.revision,corrected.revision);
  await waitJob(order,2,'accepted',1);
  const two=await verifyPair(order,answer.approval,'PRIVATE_SECOND_EDITION');
  assert.notEqual(hash(two.docx),hash(one.docx));
  assert.notEqual(hash(two.pdf),hash(one.pdf));
  assert.ok(!two.docx.includes(Buffer.from('PRIVATE_FIRST_EDITION')));
  assert.deepEqual(await verifyPair(order,approval,'PRIVATE_FIRST_EDITION'),one);
  verifyDelivery(order,1,one,2);
  verifyDelivery(order,2,two,1);
  assert.equal(sent.length,3);
  assert.equal(providerIds.size,2);
  assert.equal(jobs(order).length,2);
  for(const who of [owner,actor])assert.deepEqual((await list(order,who)).issues.map(i=>i.number),[2,1]);
  await request(order,'correction',correction,{status:[200,409]});
  assert.equal(reviewRow(order).state,'issued','replaying an old correction must not open another review');
  assert.deepEqual(documentRow(order),docBefore);
  assert.equal(reviewRow(order).snapshot,selected);
  assert.equal(db.prepare('SELECT count(*) AS n FROM payment_orders WHERE document_id=?').bind(order.doc.id).first().n,1);
  for(const who of strangers)await denyFiles(order,who,2);

  // A fresh server using a snapshot, without the original stamp or mail settings,
  // must serve the identical archive even after subsequent customer edits.
  unlinkSync(markFile);
  db.prepare("UPDATE documents SET body=json_set(body,'$.title','PRIVATE_LATER_EDITS') WHERE id=?").bind(order.doc.id).run();
  const snapshotFile=db.prepare('PRAGMA database_list').first().file+'.restored';
  db.prepare('VACUUM INTO ?').bind(snapshotFile).run();
  for(const secret of ['',Buffer.from('PRIVATE_BROKEN_MARK').toString('base64')]){
    const restored=await createTestApp({bindings:{CRITERION_REVIEWER_ID:actor,DATABASE_PATH:snapshotFile,CRITERION_REVIEW_MARK_BASE64:secret}});
    try{
      const path=origin+'/api/service-orders/'+order.id+'/';
      const post=async(endpoint,payload,status=200)=>{
        const response=await restored.dispatchFetch(path+endpoint,{method:'POST',headers:{origin,cookie:cookies.get(actor),'content-type':'application/json'},body:JSON.stringify(payload)});
        checks++;
        assert.equal(response.status,status,endpoint);
        return response.json();
      };
      for(const [number,pair] of [[1,one],[2,two]]){
        for(const [format,buffer] of [['word',pair.docx],['pdf',pair.pdf]]){
          const response=await restored.dispatchFetch(path+'issues/'+number+'/'+format,{headers:{cookie:cookies.get(owner)}});
          checks++;
          assert.equal(response.status,200);
          assert.deepEqual(Buffer.from(await response.arrayBuffer()),buffer);
        }
      }
      if(!secret)await post('correction',{...correction,number:2,requestId:randomUUID()});
      const revision=corrected.revision+1;
      const {preview}=await post('preview',{revision});
      const result=await post('issue',{token:preview.token,revision,confirm:true,requestId:randomUUID()},503);
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE_|@example\.test/);
      const history=await restored.dispatchFetch(path+'issues',{headers:{cookie:cookies.get(owner)}});
      assert.deepEqual((await history.json()).issues.map(i=>i.number),[2,1]);
      assert.doesNotMatch(restored.logs(),/PRIVATE_|@example\.test/);
    }finally{await restored.dispose();}
  }

  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(order.id).run();
  db.prepare("UPDATE documents SET billing_state='refunded' WHERE id=?").bind(order.doc.id).run();
  for(const who of [owner,actor]){
    await list(order,who,denied);
    for(const number of [1,2])await denyFiles(order,who,number);
  }
  await request(order,'correction',{...correction,number:2,requestId:randomUUID()},{status:denied});
  assert.equal(sent.length,3);
  assert.deepEqual(unexpected,[]);
  const logs=app.logs();
  assert.doesNotMatch(logs,/PRIVATE_|@example\.test|%PDF|word\/document\.xml/);
  for(const value of [first.token,second.token,stamp.toString('base64'),one.pdf.toString('base64'),two.docx.toString('base64')]){
    assert.ok(!logs.includes(value),'Private release data must not enter application logs');
  }
  console.log('Review release passed: '+checks+' HTTP checks for atomic publication, byte-identical downloads, mail retry, correction and refund.');
}finally{
  await app.dispose();
}
