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
  if(req.method==='POST'&&req.url===bankOrigin+'/v2/GetState'){
    assert.equal(body.TerminalKey,terminal);
    assert.equal(body.Token,sign(body));
    const payment=[...bank.values()].find(item=>item.PaymentId===body.PaymentId);
    assert.ok(payment);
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

export function simulate(result){nextResult=result;}
export {accepted,account,app,bank,checks,checkout,command,db,denied,documentOwner,guestPath,hash,invalid,job,
  json,letters,login,notify,one,origin,publish,report,request,session,staffPath,unexpected,until,visible,wordHash};
