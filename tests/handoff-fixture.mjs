import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {makeContract,snapshot} from '../lib/criterion/domain.ts';
import {packageById,packageContents} from '../lib/criterion/packages.ts';
import {createTestApp} from './node-app.mjs';

const origin='https://criterion.test', reviewer='reviewer', hour=3_600_000, day=24*hour;
const bindings={
  CRITERION_REVIEWER_ID:reviewer, CRITERION_ORDER_OPERATORS:'reviewer,operator',
  CRITERION_ADMIN_IDS:'admin', CRITERION_SUPPORT_IDS:'support',
  CRITERION_DEADLINE_REMINDERS_ENABLED:'true', PAYMENT_RECONCILIATION_ENABLED:'false',
  AUTH_PUBLIC_URL:origin, RESEND_API_KEY:'PRIVATE_KEY', EMAIL_FROM:'Criterion <mail@example.test>',
};
const email=name=>name+'@example.test';
const messages=[],unexpected=[],cookies=new Map();
const letters=name=>messages.filter(({body})=>body.to[0]===email(name));
const fetchMock={dispatch(request){
  if(request.method!=='POST'||request.url!=='https://api.resend.com/emails'){
    unexpected.push(request.method);
    throw new Error('Unmocked transport');
  }
  const body=JSON.parse(request.body),key=request.headers['idempotency-key'];
  const transient=['retry','submit'].some(name=>body.to[0]===email(name)&&!letters(name).length);
  const status=transient?503:body.to[0]===email('rejected')?422:200;
  const id=status===200?randomUUID():null;
  messages.push({body,key,status,id});
  return {status,body:JSON.stringify(id?{id}:{message:'PRIVATE_PROVIDER_FAILURE'}),
    headers:{'content-type':'application/json'}};
}};

const app=await createTestApp({bindings,fetchMock});
const db=app.database(),now=Date.now();
function account(name){
  const token=randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at)
    VALUES(?,?,'fixture','fixture','fixture',?,?)`).bind(name,email(name),now-8*day,now-8*day).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
    .bind(createHash('sha256').update(token).digest('hex'),name,now+600_000).run();
  cookies.set(name,'__Host-criterion_session='+token);
}
function purchase(name,{due=now-4*day,kind='video',status='CONFIRMED',guest=false,test=0,held=false,revoked}={}){
  account(name);
  const owner=guest?'guest:'+randomUUID():name;
  const id=randomUUID(),paid=due-2*day,at=new Date(paid).toISOString();
  const doc=makeContract('services','form','PRIVATE_TITLE');
  doc.stage='review';
  doc.sections=[{id:'term',title:'Предмет',content:'PRIVATE_CONTRACT'}];
  doc.versions.push(snapshot(doc,'Договор'));
  const pack=packageById(kind),offer={...pack,contents:packageContents(pack),terms:['PRIVATE_TERMS']};
  db.prepare(`INSERT INTO documents(id,owner,title,kind,stage,body,created_at,updated_at,billing_state,selected_package,is_test)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(doc.id,owner,doc.title,doc.kind,doc.stage,JSON.stringify(doc),at,at,
    status==='REFUNDED'?'refunded':'paid',kind,test).run();
  db.prepare(`INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,
    updated_at,package_snapshot,is_test) VALUES(?,?,?,?,?,'PRIVATE_TERMINAL',?,?,?,?,?)`)
    .bind(id,doc.id,owner,doc.id,pack.amount,status,paid,paid,JSON.stringify(offer),test).run();
  db.prepare('INSERT INTO checkout_emails(order_id,account_id,email) VALUES(?,?,?)').bind(id,name,email(name)).run();
  db.prepare('INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES(?,?,?)').bind(id,paid,due).run();
  if(held)db.prepare('INSERT INTO delivery_controls(order_id,held) VALUES(?,1)').bind(id).run();
  if(revoked)db.prepare(`INSERT INTO refund_access(order_id,version,pending,revoked,updated_at,rule_version)
    VALUES(?,2,0,?,?,1)`).bind(id,JSON.stringify(revoked),now).run();
  return {id,name,paid,due,docId:doc.id,task:'/api/admin/tasks/'+id,review:'/api/service-orders/'+id+'/review'};
}

export {app,db,origin,reviewer,hour,day,now,account,purchase,cookies,letters,messages,unexpected,email};
