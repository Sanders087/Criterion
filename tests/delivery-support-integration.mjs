import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test',bankOrigin='https://securepay.tinkoff.ru';
const terminal='fixtureDEMO',secret='fixture-support-only';
const denied=[401,403,404],invalid=[400,409];
const hash=value=>createHash('sha256').update(value).digest('hex');
const bank=new Map(),mail=[],accepted=new Map(),unexpected=[];
function sign(data){
  const values={...data,Password:secret};
  return hash(Object.keys(values).sort().filter(k=>k!=='Token'&&['string','boolean','number'].includes(typeof values[k]))
    .map(k=>String(values[k])).join(''));
}
const reply=(body,status=200)=>({status,body:JSON.stringify(body),headers:{'content-type':'application/json'}});
const letters=(address,files=1)=>mail.filter(m=>m.to[0]===address&&m.attachments?.length===files);
let nextResult='ok',checks=0;

// Only the child app makes HTTP requests. Every provider call is answered in memory.
const app=await createTestApp({bindings:{
  AUTH_PUBLIC_URL:origin,EMAIL_FROM:'Criterion <fixture@example.test>',RESEND_API_KEY:'synthetic-mail-key',
  TBANK_ENABLED:'true',TBANK_TERMINAL_KEY:terminal,TBANK_PASSWORD:secret,TBANK_PUBLIC_URL:origin,
  TBANK_RECEIPT_MODE:'bank',TBANK_TAXATION:'usn_income',TBANK_TAX:'none',TBANK_PAYMENT_METHOD:'full_payment',
  TBANK_PAYMENT_OBJECT:'intellectual_activity',PAYMENT_RECONCILIATION_ENABLED:'false',
  CRITERION_ADMIN_IDS:'admin',CRITERION_SUPPORT_IDS:'support',CRITERION_ORDER_OPERATORS:'reviewer',
  CRITERION_REVIEWER_ID:'reviewer',CRITERION_SERVICES_ENABLED:'true',
  CRITERION_SIGNATURE_TERMS:'Тестовая подпись.',CRITERION_VIDEO_TERMS:'Тестовое видео.',
  CRITERION_CONSULTATION_TERMS:'Тестовая консультация.',
  CRITERION_REVIEW_MARK_BASE64:readFileSync(new URL('./fixtures/review-test.png',import.meta.url),'base64'),
},fetchMock:{async dispatch(req){
  const body=JSON.parse(req.body || '{}');
  if(req.method==='POST'&&req.url===bankOrigin+'/v2/Init'){
    assert.equal(body.TerminalKey,terminal);
    assert.equal(body.Token,sign(body));
    const payment={TerminalKey:terminal,OrderId:body.OrderId,PaymentId:String(76000+bank.size),
      Success:true,ErrorCode:'0',Status:'NEW',Amount:body.Amount,PaymentURL:bankOrigin+'/'+body.OrderId};
    bank.set(body.OrderId,payment);
    return reply(payment);
  }
  if(req.method==='POST'&&req.url==='https://api.resend.com/emails'){
    const key=req.headers['idempotency-key'];
    const result=body.attachments?.length?nextResult:'ok';
    if(body.attachments?.length)nextResult='ok';
    mail.push({...body,key});
    if(result==='reject')return reply({message:'PRIVATE_REJECTION'},422);
    if(result==='timeout')throw new DOMException('PRIVATE_TIMEOUT','TimeoutError');
    const previous=accepted.get(key);
    if(!key||previous&&previous.digest!==hash(req.body)){
      unexpected.push('missing key or changed body under an accepted key');
      return reply({},409);
    }
    const receipt=previous??{digest:hash(req.body),id:randomUUID()};
    accepted.set(key,receipt);
    if(result==='lost')throw new DOMException('PRIVATE_LOST_REPLY','TimeoutError');
    return reply({id:receipt.id});
  }
  unexpected.push(new URL(req.url).origin);
  throw new Error('Unmocked outbound request');
}}});
const db=app.database();
const one=(sql,...args)=>db.prepare(sql).bind(...args).first();
const account=email=>one('SELECT * FROM accounts WHERE email=?',email);
const documentOwner=o=>one('SELECT owner FROM documents WHERE id=?',o.doc).owner;
const job=(o,kind='contract')=>one(kind==='contract'
  ?'SELECT * FROM contract_mail WHERE order_id=?'
  :'SELECT * FROM review_issue_mail WHERE order_id=? AND number=1',o.id);
const staffPath=o=>'/api/admin/orders/'+o.id+'/delivery';
const guestPath=o=>'/api/documents/'+o.doc+'/delivery';
const cookie=res=>res.headers.get('set-cookie')?.split(';')[0];
function session(id){
  const token=randomBytes(32).toString('hex'),now=Date.now();
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test','fixture','fixture','fixture',now,now).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(hash(token),id,now+600000).run();
  return '__Host-criterion_session='+token;
}
async function request(path,who,body,expected=200,headers={},method=body?'POST':'GET'){
  const res=await app.dispatchFetch(origin+path,{method,headers:{origin,cookie:who,'content-type':'application/json',...headers},
    body:JSON.stringify(body)});
  checks++;
  assert.ok([expected].flat().includes(res.status),method+' '+path+' returned '+res.status+', expected '+expected);
  assert.doesNotMatch(app.logs(),/PRIVATE_|@example\.test|synthetic-mail-key|fixture-support-only|\/auth#action=login/);
  if(!res.ok){
    assert.doesNotMatch(await res.text(),/PRIVATE_|@example\.test|word\/document\.xml|%PDF|SQLITE/i);
  }
  return res;
}
async function json(...args){return (await request(...args)).json();}
async function until(read,label){
  const deadline=Date.now()+22000;
  do{
    const value=read();
    if(value)return value;
    await delay(35);
  }while(Date.now()<deadline);
  assert.fail('Timed out waiting for '+label);
}
async function login(email){
  const start=mail.length;
  await request('/api/auth/link','',{action:'request',email});
  const message=await until(()=>mail.slice(start).find(m=>m.to[0]===email&&m.text.includes('/auth#action=login')),'sign-in link');
  const token=message.text.match(/action=login&token=([a-f0-9]{64})/)?.[1];
  assert.ok(token);
  const auth=cookie(await request('/api/auth/link','',{action:'consume',token}));
  assert.match(auth,/^__Host-criterion_session=/);
  return auth;
}
async function checkout(email,packageId='contract'){
  const response=await request('/api/documents','',{mode:'form',kind:'services'},201,{'X-Criterion-Guest':'1'});
  const guest=cookie(response),doc=(await response.json()).id;
  const row=one('SELECT owner,body FROM documents WHERE id=?',doc);
  assert.match(row.owner,/^guest:/);
  const data=JSON.parse(row.body);
  data.sections=[{id:'term',title:'Срок услуги',content:'PRIVATE_PAID_VERSION_'+bank.size}];
  data.stage='review';
  db.prepare("UPDATE documents SET body=?,stage='review' WHERE id=?").bind(JSON.stringify(data),doc).run();
  const {packages}=await json('/api/workspace',guest);
  const choice={documentId:doc,packageId,offerKey:packages[packageId].offerKey};
  await request('/api/payments/package',guest,{...choice,acknowledge:true});
  await request('/api/payments/checkout',guest,{...choice,receiptEmail:email,revision:0});
  const {id}=one('SELECT id FROM payment_orders WHERE document_id=?',doc);
  assert.equal(bank.get(id).Amount,packageId==='video'?99900:19900);
  const {sha256}=one('SELECT sha256 FROM checkout_documents WHERE order_id=?',id);
  return {id,email,guest,doc,owner:row.owner,sha256};
}
async function notify(o,Status='CONFIRMED'){
  const notice={...bank.get(o.id),Status};
  delete notice.PaymentURL;
  const response=await request('/api/payments/tbank/notification','',{...notice,Token:sign(notice)});
  assert.equal(await response.text(),'OK');
}
async function publish(o,reviewer){
  const base='/api/service-orders/'+o.id+'/';
  await request(base+'review',o.guest,{requestId:randomUUID(),revision:0,number:1});
  await request(base+'review',reviewer,{action:'start'},200,{},'PATCH');
  const {preview}=await json(base+'preview',reviewer,{revision:0});
  assert.equal(preview.recipient,o.email);
  const {approval}=await json(base+'issue',reviewer,{revision:0,token:preview.token,requestId:randomUUID(),confirm:true});
  assert.equal(approval.number,1);
  return one('SELECT docx_hash,pdf_hash FROM review_issues WHERE order_id=? AND number=1',o.id);
}
const visible=async(o,who)=>(await json('/api/workspace',who)).documents.some(d=>d.id===o.doc);
const report=email=>({email,confirmed:true,requestId:randomUUID()});
const command=(state,action,params={})=>({action,version:state.version,requestId:randomUUID(),
  reason:'Проверено по обращению клиента',confirmed:true,...params});
const wordHash=m=>hash(Buffer.from(m.attachments[0].content,'base64'));

try{
  const admin=session('admin'),support=session('support'),reviewer=session('reviewer'),other=session('other');
  const status=async(o,who=admin)=>{
    const state=await json(staffPath(o),who);
    assert.ok(Number.isSafeInteger(state.version));
    assert.doesNotMatch(JSON.stringify(state),/PRIVATE_|@example\.test|word\/document\.xml|%PDF|provider_id|credential_hash/);
    return state;
  };
  const act=(o,body,expected=200,who=admin,headers={})=>request(staffPath(o),who,body,expected,headers);
  const wait=(o,state,kind='contract')=>until(()=>job(o,kind)?.state===state,kind+' '+state);
  const crossSite={origin:'https://outside.test'};
  const corrected='customer@example.test',wrong='custmoer@example.test';

  // An old link can settle while support is checking a typo. Hold both the
  // document mail and the automatic claim at login or workspace refresh.
  const first=await checkout(wrong);
  const change=report(corrected);
  await request(guestPath(first),other,change,denied);
  await request(guestPath(first),first.guest,change,403,crossSite);
  await request(guestPath(first),first.guest,{...change,confirmed:false},invalid);
  await request(guestPath(first),first.guest,report('invalid'),invalid);
  for(const who of ['',first.guest,other,reviewer])await request(staffPath(first),who,undefined,denied);
  const initial=await status(first);
  assert.equal(initial.held,false);
  const direct=command(initial,'correct',{email:corrected});
  await act(first,direct,invalid);
  await act(first,command(initial,'hold'),403,support);
  await act(first,command(initial,'hold'),403,admin,crossSite);
  assert.equal((await status(first)).version,initial.version);
  const submitted=await json(guestPath(first),first.guest,change);
  assert.deepEqual(submitted,{held:true,orderId:first.id});
  assert.deepEqual(await json(guestPath(first),first.guest,change),submitted);
  assert.equal((await status(first,support)).held,true);
  await notify(first);
  await notify(first);
  const pending=await status(first);
  assert.ok(pending.held&&pending.correctionRequested);
  assert.equal(pending.contract.attempts,0);
  assert.equal(pending.documentRevision,0);
  assert.equal(pending.verification,'matched');
  assert.equal(job(first).state,'pending');
  assert.equal(letters(wrong).length,0);
  const old=await login(wrong);
  assert.equal(await visible(first,old),false);
  assert.equal(documentOwner(first),first.owner);
  await request('/api/documents/'+first.doc,old,undefined,denied);
  const oldIdentity=account(wrong);
  const required=command(await status(first),'correct',{email:corrected});
  await act(first,required,409); // no proof of ownership of the new mailbox yet
  const buyer=await login(corrected);
  const target=account(corrected);
  assert.ok(target.email_verified_at);
  assert.equal(await visible(first,buyer),false);
  const eligible=await status(first);
  assert.equal(eligible.canCorrect,true);
  await act(first,command(eligible,'correct',{email:'other@example.test'}),409);
  await act(first,command(eligible,'correct',{email:'admin@example.test'}),409);
  await act(first,command(eligible,'correct',{email:corrected,reason:wrong}),invalid);
  await act(first,command(eligible,'correct',{email:corrected,confirmed:false}),invalid);
  const correction=command(eligible,'correct',{email:corrected});
  await act(first,correction,403,support);
  await act(first,correction);
  const fixed=await status(first);
  assert.equal(fixed.held,true);
  assert.equal(fixed.canResume,true);
  assert.equal(fixed.canCorrect,false);
  assert.ok(fixed.history.length);
  assert.equal(job(first).attempts,0);
  await act(first,command(eligible,'resume'),409);
  await act(first,command(fixed,'resume'));
  await wait(first,'accepted');
  assert.equal(await visible(first,buyer),true);
  assert.equal(await visible(first,old),false);
  assert.equal(documentOwner(first),target.id);
  assert.equal(one('SELECT owner FROM payment_orders WHERE id=?',first.id).owner,target.id);
  assert.deepEqual(account(wrong),oldIdentity);
  assert.deepEqual(account(corrected),target);
  await request(guestPath(first),first.guest,report('other@example.test'),[...denied,409]);
  await notify(first);
  assert.equal(letters(corrected).length,1);
  assert.equal(wordHash(letters(corrected)[0]),first.sha256);
  assert.equal(letters(wrong).length,0);
  assert.equal((await status(first)).contract.canRetry,false);
  await act(first,command(await status(first),'retry_contract'),invalid);

  // A definite rejection leaves an immutable attachment. Hold and release
  // do not revive failed jobs. Concurrent repeats issue one logical delivery.
  const rejected=await checkout('declined@example.test','video');
  nextResult='reject';
  await notify(rejected);
  await wait(rejected,'failed');
  const failed=await status(rejected);
  assert.equal(failed.contract.canRetry,true);
  assert.equal(failed.contract.uncertain,false);
  assert.equal(failed.contract.error,'MAIL_PROVIDER_REJECTED');
  await act(rejected,command(failed,'hold'));
  const paused=await status(rejected);
  assert.ok(paused.held&&!paused.contract.canRetry);
  await act(rejected,command(paused,'retry_contract'),invalid);
  await act(rejected,command(paused,'resume'));
  assert.equal(letters(rejected.email).length,1);
  assert.equal(job(rejected).state,'failed');
  db.prepare("UPDATE documents SET body=replace(body,'PRIVATE_PAID_VERSION','PRIVATE_LATER_EDIT') WHERE id=?")
    .bind(rejected.doc).run();
  const retry=command(await status(rejected),'retry_contract');
  await Promise.all([act(rejected,retry),act(rejected,retry,[200,409])]);
  await wait(rejected,'accepted');
  const attempts=letters(rejected.email);
  assert.equal(attempts.length,2);
  assert.ok(attempts.every(m=>wordHash(m)===rejected.sha256));
  assert.equal(new Set(attempts.map(m=>m.key).filter(key=>accepted.has(key))).size,1);

  // A retry after review uses the exact released Word/PDF pair, without
  // regenerating the stamp, charging again, or issuing a second revision.
  nextResult='reject';
  const archive=await publish(rejected,reviewer);
  await wait(rejected,'failed','issue');
  const failedPair=await status(rejected);
  assert.equal(failedPair.issue.number,1);
  assert.ok(failedPair.issue.canRetry&&!failedPair.issue.uncertain);
  await act(rejected,command(failedPair,'hold'));
  const pairPaused=await status(rejected);
  assert.ok(pairPaused.held&&!pairPaused.issue.canRetry);
  await act(rejected,command(pairPaused,'retry_issue'),invalid);
  await act(rejected,command(pairPaused,'resume'));
  assert.equal(letters(rejected.email,2).length,1);
  const retryIssue=command(await status(rejected),'retry_issue');
  await act(rejected,retryIssue,403,reviewer);
  await act(rejected,retryIssue);
  await wait(rejected,'accepted','issue');
  const pairs=letters(rejected.email,2);
  assert.equal(pairs.length,2);
  for(const pair of pairs){
    const digests=pair.attachments.map(f=>hash(Buffer.from(f.content,'base64')));
    assert.deepEqual(digests.sort(),[archive.docx_hash,archive.pdf_hash].sort());
  }
  assert.equal(one('SELECT count(*) AS n FROM review_issues WHERE order_id=?',rejected.id).n,1);
  assert.equal((await status(rejected)).issue.canRetry,false);
  await act(rejected,command(await status(rejected),'retry_issue'),invalid);

  // Both of these provider replies disappear. Only the first provider call
  // actually accepted the message. An explicit reconciliation is required.
  for(const outcome of ['lost','timeout']){
    const o=await checkout(outcome+'@example.test');
    nextResult=outcome;
    await notify(o);
    await until(()=>job(o)?.last_error==='MAIL_OUTCOME_UNKNOWN','indeterminate provider result');
    const unresolved=await status(o);
    assert.ok(unresolved.contract.uncertain&&unresolved.contract.canDismiss);
    for(const action of ['retry_contract','dismiss_contract']){
      await act(o,command(unresolved,action),invalid);
    }
    const delivered=outcome==='lost';
    const action=delivered?'dismiss_contract':'retry_contract';
    const resolve=command(unresolved,action,{providerChecked:true});
    await act(o,resolve);
    await act(o,resolve,[200,409]);
    if(!delivered)await wait(o,'accepted');
    await notify(o);
    const resolved=await status(o);
    assert.ok(!resolved.contract.canDismiss&&!resolved.contract.canRetry&&!resolved.contract.uncertain);
    assert.equal(letters(o.email).length,delivered?1:2);
    assert.ok(letters(o.email).every(m=>wordHash(m)===o.sha256));
    assert.equal(new Set(letters(o.email).map(m=>m.key).filter(key=>accepted.has(key))).size,1);
  }

  // A change of mailbox must not redirect a signed result that the reviewer
  // approved for the old address. Its original files remain in the new account.
  const signed=await checkout('old-pair@example.test','video');
  await notify(signed);
  await wait(signed,'accepted');
  nextResult='reject';
  const original=await publish(signed,reviewer);
  await wait(signed,'failed','issue');
  await request(guestPath(signed),signed.guest,report(corrected));
  const held=await status(signed);
  assert.ok(held.held&&held.canCorrect);
  await act(signed,command(held,'retry_issue'),invalid);
  await act(signed,command(held,'correct',{email:corrected}));
  await act(signed,command(await status(signed),'resume'));
  assert.ok(await visible(signed,buyer));
  const current=await status(signed);
  assert.equal(current.issue.canRetry,false);
  await act(signed,command(current,'retry_issue'),invalid);
  assert.equal(one('SELECT recipient FROM review_approvals WHERE order_id=? AND number=1',signed.id).recipient,signed.email);
  for(const [format,digest] of [['word',original.docx_hash],['pdf',original.pdf_hash]]){
    const res=await request('/api/service-orders/'+signed.id+'/issues/1/'+format,buyer);
    assert.equal(hash(Buffer.from(await res.arrayBuffer())),digest);
  }
  assert.equal(letters(signed.email,2).length,1);
  assert.equal(letters(corrected,2).length,0);

  // Refunds and test orders must never be recoverable through delivery support.
  const refunded=await checkout('refunded@example.test');
  nextResult='reject';
  await notify(refunded);
  await wait(refunded,'failed');
  const stale=command(await status(refunded),'retry_contract');
  await notify(refunded,'REFUNDED');
  await act(refunded,stale,[404,409]);
  await request(guestPath(refunded),refunded.guest,report(corrected),[...denied,409]);
  assert.equal(letters(refunded.email).length,1);
  const test=await json('/api/admin/test-orders',admin,{requestId:randomUUID(),ownerId:'other',packageId:'contract'},201);
  await act({id:test.orderId},command({version:0},'retry_contract'),[404,409]);
  assert.equal(letters('other@example.test').length,0);
  assert.equal(letters(wrong).length,0);
  assert.equal(letters(corrected).length,1);
  assert.equal(letters(corrected,2).length,0);
  // A later rejection cannot disprove earlier acceptance after a lost response.
  const mixed=await checkout('mixed@example.test');
  nextResult='lost';
  await notify(mixed);
  await until(()=>job(mixed)?.last_error==='MAIL_OUTCOME_UNKNOWN','initial ambiguous response');
  await act(mixed,command(await status(mixed),'hold'));
  db.prepare('UPDATE contract_mail SET next_at=0 WHERE order_id=?').bind(mixed.id).run();
  nextResult='reject';
  await act(mixed,command(await status(mixed),'resume'));
  await wait(mixed,'failed');
  const mixedStatus=await status(mixed);
  assert.equal(mixedStatus.contract.uncertain,true);
  await act(mixed,command(mixedStatus,'retry_contract'),invalid);
  await act(mixed,command(mixedStatus,'dismiss_contract',{providerChecked:true}));
  assert.equal(letters(mixed.email).length,2);
  assert.equal(letters(mixed.email)[0].key,letters(mixed.email)[1].key);

  // Refunds revoke delivery without blocking a legitimate claim to the history.
  const history=await checkout('wrong-history@example.test','video');
  await request(guestPath(history),history.guest,report(corrected));
  await notify(history);
  await request('/api/service-orders/'+history.id+'/review',history.guest,{requestId:randomUUID(),number:1,revision:0});
  await request('/api/service-orders/'+history.id+'/messages',history.guest,{requestId:randomUUID(),text:'Вопрос до возврата'});
  await notify(history,'REFUNDED');
  assert.equal(job(history).state,'cancelled');
  await act(history,command(await status(history),'correct',{email:corrected}));
  await act(history,command(await status(history),'resume'));
  await json('/api/workspace',buyer);
  assert.equal(documentOwner(history),target.id);
  const thread=await json('/api/service-orders/'+history.id+'/messages',buyer);
  assert.ok(thread.items.some(m=>m.text==='Вопрос до возврата'));
  await request('/api/documents/'+history.doc+'/export?format=docx',buyer,undefined,402);
  assert.equal(letters(corrected).length,1);
  assert.equal(letters(history.email).length,0);
  assert.equal(bank.size,8);
  assert.deepEqual(unexpected,[]);
  console.log('Delivery support passed:',checks,'HTTP checks for typo holds, ownership, staff access, retries, uncertain outcomes, immutable files and refunds. Mock providers only.');
}finally{
  await app.dispose();
}
