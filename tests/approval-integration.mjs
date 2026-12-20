import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test',owner='customer',actor='andrey';
const strangers=['admin2','operator2','support','other'];
const denied=[401,403,404,409],uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const tokens=new Set();
let outbound=0,checks=0;
const app=await createTestApp({
  bindings:{CRITERION_REVIEW_MARK_BASE64:readFileSync('tests/fixtures/review-test.png').toString('base64'),
    CRITERION_REVIEWER_ID:actor,CRITERION_ADMIN_IDS:'admin2',
    CRITERION_SUPPORT_IDS:'support',CRITERION_ORDER_OPERATORS:'operator2'},
  fetchMock:{async dispatch(){outbound++;throw new Error('Review approval must not contact external providers');}},
});
const db=app.database(),cookies=new Map(),now=Date.now();
const approvals=order=>db.prepare(`SELECT number,revision,reviewer_id,request_id,confirmed_at
  FROM review_approvals WHERE order_id=?`).bind(order.id).all().results;
const documentRow=order=>db.prepare('SELECT * FROM documents WHERE id=?').bind(order.doc.id).first();
const original=order=>db.prepare('SELECT snapshot FROM order_reviews WHERE order_id=?').bind(order.id).first().snapshot;
const grant=()=>db.prepare("INSERT INTO staff_roles(account_id,role) VALUES(?,'operator')").bind(actor).run();

function account(id){
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
  cookies.set(id,'__Host-criterion_session='+token);
}
function purchase(customer=owner,packageId='video'){
  const id=randomUUID(),pack=packageById(packageId);
  const doc=makeContract('services','form','PRIVATE_TITLE');
  doc.revision=7;
  doc.stage='review';
  doc.messages=[{id:randomUUID(),role:'user',text:'PRIVATE_INTERVIEW',at:doc.createdAt}];
  doc.facts={partyA:'PRIVATE_FACT'};
  doc.sections=[{id:'term',title:'Срок услуги',content:'PRIVATE_ORIGINAL'}];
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
  const url=origin+'/api/service-orders/'+order.id+(endpoint?'/'+endpoint:'');
  const response=await app.dispatchFetch(url,{method,headers:{
    origin,cookie:cookies.get(who)||'','content-type':'application/json',...headers,
  },body:JSON.stringify(payload)});
  checks++;
  assert.ok([status].flat().includes(response.status),method+' '+endpoint+' as '+who+' returned '+response.status+', expected '+status);
  const body=await response.text();
  if(!response.ok){
    assert.doesNotMatch(body,/PRIVATE_|@example\.test|%PDF|word\/document\.xml/);
    if(payload?.token)assert.ok(!body.includes(payload.token));
    return {status:response.status};
  }
  assert.match(response.headers.get('cache-control'),/no-store/);
  const data=JSON.parse(body);
  if(data.preview)tokens.add(data.preview.token);
  const logs=app.logs();
  assert.doesNotMatch(logs,/PRIVATE_|@example\.test/);
  for(const token of tokens)assert.ok(!logs.includes(token),'preview token must not enter application logs');
  return {status:response.status,...data};
}
const submit=order=>request(order,'review',{number:1,revision:order.doc.revision,requestId:randomUUID()},{who:order.customer});
const start=order=>request(order,'review',{action:'start'},{method:'PATCH'});
const confirm=preview=>({token:preview.token,revision:preview.revision,requestId:randomUUID(),confirm:true});
const edit=(order,revision,status=200)=>request(order,'editor',{
  revision,requestId:randomUUID(),title:'PRIVATE_EDITED_TITLE',sections:[{id:'term',title:'Новые сроки',content:'PRIVATE_DRAFT'}],
},{method:'PATCH',status});
async function preview(order,revision,recipient,source){
  const {preview}=await request(order,'preview',{revision});
  assert.match(preview.token,uuid);
  assert.equal(preview.recipient,recipient);
  assert.equal(preview.revision,revision);
  assert.equal(preview.number,1);
  assert.equal(preview.sourceVersion,1);
  assert.equal(preview.title,source.title);
  assert.deepEqual(preview.sections,source.sections);
  assert.doesNotMatch(JSON.stringify(preview),/PRIVATE_(INTERVIEW|FACT|LABEL)|%PDF|data:image|signature_file|word\/document\.xml/);
  assert.equal(approvals(order).length,0);
  return preview;
}
async function cannotApprove(order,who,choice){
  await request(order,'preview',{revision:choice.revision},{who,status:denied});
  await request(order,'issue',choice,{who,status:denied});
  assert.equal(approvals(order).length,0);
}
function verifyApproval(order,choice,result){
  const {approval}=result;
  assert.ok(Number.isSafeInteger(approval.confirmedAt)&&approval.confirmedAt>=now);
  assert.equal(approval.revision,choice.revision);
  assert.equal(approval.number,1);
  assert.doesNotMatch(JSON.stringify(approval),/PRIVATE_|@example\.test/);
  assert.ok(!JSON.stringify(approval).includes(choice.token));
  const rows=approvals(order);
  assert.equal(rows.length,1);
  assert.equal(rows[0].number,1);
  assert.equal(rows[0].revision,choice.revision);
  assert.equal(rows[0].reviewer_id,actor);
  assert.equal(rows[0].request_id,choice.requestId);
  assert.equal(rows[0].confirmed_at,approval.confirmedAt);
  const files=db.prepare('SELECT count(*) AS total FROM review_issues WHERE order_id=? AND length(docx)>0 AND length(pdf)>0')
    .bind(order.id).first();
  assert.equal(files.total,1);
  assert.equal(db.prepare('SELECT state FROM order_reviews WHERE order_id=?').bind(order.id).first().state,'issued');
}

try{
  for(const id of [owner,actor,...strangers])account(id);
  grant();
  const order=purchase(),other=purchase('other','consultation');
  const unknown=confirm({token:randomUUID(),revision:0});
  await cannotApprove(order,actor,unknown);
  await submit(order);
  await cannotApprove(order,actor,unknown);
  await start(order);
  await submit(other);
  await start(other);
  const initialDocument=documentRow(order),initialSelection=original(order);
  const crossSite={status:403,headers:{origin:'https://other.test'}};
  await request(order,'preview',{revision:0},crossSite);
  await request(order,'preview',{revision:0,recipient:'forged@example.test'},{status:400});
  await request(order,'preview',{revision:1},{status:409});
  const first=await preview(order,0,'customer@example.test',order.doc);
  const choice=confirm(first);
  await request(order,'issue',choice,crossSite);
  await request(order,'issue',unknown,{status:denied});
  for(const who of [null,owner,...strangers])await cannotApprove(order,who,choice);
  await request(other,'issue',choice,{status:denied});
  assert.equal(approvals(other).length,0);
  for(const invalid of [{confirm:undefined},{confirm:false},{confirm:'true'},{token:undefined},{requestId:undefined},
    {recipient:'forged@example.test'},{sections:order.doc.sections},{reviewerId:actor}]){
    await request(order,'issue',{...choice,...invalid},{status:400});
  }
  assert.equal(approvals(order).length,0);

  // Neither changing the revision in the request nor reusing an old token can bypass a new preview.
  const {draft}=await edit(order,0);
  assert.equal(draft.revision,1);
  await request(order,'issue',choice,{status:409});
  await request(order,'issue',{...choice,revision:1},{status:409});
  const edited=await preview(order,1,'customer@example.test',draft);
  assert.notEqual(edited.token,first.token);
  db.prepare('UPDATE accounts SET email=? WHERE id=?').bind('new-owner@example.test',owner).run();
  await request(order,'issue',confirm(edited),{status:409});
  const refreshed=await preview(order,1,'new-owner@example.test',draft);
  assert.notEqual(refreshed.token,edited.token);
  const approved=confirm(refreshed);

  // Both the preview and the final acknowledgement require the current reviewer role.
  db.prepare("DELETE FROM staff_roles WHERE account_id=? AND role='operator'").bind(actor).run();
  await cannotApprove(order,actor,approved);
  grant();
  db.prepare('UPDATE accounts SET email_verified_at=NULL WHERE id=?').bind(actor).run();
  await cannotApprove(order,actor,approved);
  db.prepare('UPDATE accounts SET email_verified_at=? WHERE id=?').bind(now,actor).run();

  const duplicate=await Promise.all([request(order,'issue',approved),request(order,'issue',approved)]);
  verifyApproval(order,approved,duplicate[0]);
  assert.deepEqual(duplicate[1].approval,duplicate[0].approval);
  await request(order,'issue',confirm(refreshed),{status:409});
  const current=await request(order,'',undefined,{method:'GET',who:owner});
  assert.equal(current.review.status,'issued');
  assert.equal(current.signatureReady,true);
  await edit(order,1,denied);
  await request(order,'issue',approved,{who:owner,status:denied});
  const retry=await request(order,'issue',approved);
  assert.deepEqual(retry.approval,duplicate[0].approval);
  verifyApproval(order,approved,retry);
  assert.deepEqual(documentRow(order),initialDocument);
  assert.equal(original(order),initialSelection);

  // Untouched drafts also qualify. Two independent commands cannot approve the same edition twice.
  const unchanged=await preview(other,0,'other@example.test',other.doc);
  const candidates=[confirm(unchanged),confirm(unchanged)];
  const race=await Promise.all(candidates.map(body=>request(other,'issue',body,{status:[200,409]})));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=race.findIndex(r=>r.status===200);
  verifyApproval(other,candidates[winner],race[winner]);
  await edit(other,0,denied);

  // If the order has been refunded since previewing it, no final approval can be recorded.
  const refunded=purchase('other');
  await submit(refunded);
  await start(refunded);
  const revoked=await preview(refunded,0,'other@example.test',refunded.doc);
  db.prepare("UPDATE payment_orders SET status='REFUNDED' WHERE id=?").bind(refunded.id).run();
  await cannotApprove(refunded,actor,confirm(revoked));
  assert.equal(outbound,0);
  console.log('Approval passed: '+checks+' local HTTP checks for consent, stale previews, permissions, concurrent commands and refunds.');
}finally{
  await app.dispose();
}
