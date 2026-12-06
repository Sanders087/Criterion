import assert from 'node:assert/strict';
import {createHash, pbkdf2Sync, randomBytes} from 'node:crypto';
import {createTestApp} from './node-app.mjs';
import {insertCredentialSession} from '../lib/credential-session.mjs';

const origin='https://criterion.test';
const app=await createTestApp({bindings:{CRITERION_ADMIN_IDS:'root',CRITERION_SUPPORT_IDS:'desk',CRITERION_ORDER_OPERATORS:'operator'}});
const db=app.database(), tokens=new Map();
const sha=value=>createHash('sha256').update(value).digest('hex');
const password='Only-A-Synthetic-Password-2026', recovery='Synthetic-recovery';
let checks=0;
function seed(id){
  const salt=randomBytes(16).toString('hex'), token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,email_verified_at,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(id,id+'@example.test',pbkdf2Sync(password,salt,100000,32,'sha256').toString('hex'),salt,sha(recovery),Date.now(),Date.now()).run();
  db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind(sha(token),id,Date.now()+3600000).run();
  tokens.set(id,token);
}
async function request(path,actor,body,status,source=origin){
  const headers={'Content-Type':'application/json',Origin:source};
  if(actor)headers.Cookie='__Host-criterion_session='+tokens.get(actor);
  const response=await app.dispatchFetch(origin+path,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined});
  const data=await response.json(); assert.equal(response.status,status,JSON.stringify(data)); checks++;return data;
}
const command=(action,expectedVersion)=>({action,expectedVersion,reason:'support_request'});
const path=id=>'/api/admin/users/'+id;
try{
  for(const id of ['root','desk','operator','client','empty','buyer','author','delegated'])seed(id);
  await request(path('client'),null,null,401);
  for(const actor of ['desk','operator','client']){
    await request(path('buyer'),actor,null,403);await request(path('buyer'),actor,command('block',0),403);
  }
  db.prepare("INSERT INTO staff_roles(account_id,role) VALUES('delegated','admin')").run();
  for(const id of ['root','desk','operator','delegated']){
    const {account}=await request(path(id),'root',null,200);
    assert.deepEqual(account.allowedActions,[]);
    await request(path(id),'root',command('block',0),409);
  }
  const {account}=await request(path('client'),'root',null,200);
  assert.deepEqual(account.allowedActions,['block','archive','revokeSessions']);
  assert.equal(account.activeSessions,1);assert.equal(account.version,0);
  assert.equal('password_hash' in account,false);assert.equal('salt' in account,false);
  await request(path('client'),'root',command('block',0),403,'https://different.example.test');
  await request(path('client'),'root',{...command('block',0),reason:'private free text'},400);
  const credential=db.prepare("SELECT id,password_hash,management_version FROM accounts WHERE id='client'").first();
  const resetToken=randomBytes(32).toString('hex');
  db.prepare("INSERT INTO email_tokens(token_hash,account_id,email,purpose,credential_hash,expires_at) VALUES(?,?,?,'reset',?,?)")
    .bind(sha(resetToken),'client',account.email,credential.password_hash,Date.now()+120000).run();
  const blocked=(await request(path('client'),'root',command('block',0),200)).account;
  assert.equal(blocked.status,'blocked');assert.equal(blocked.version,1);assert.equal(blocked.activeSessions,0);
  assert.equal((await request('/api/auth','client',null,200)).user,null);
  await request('/api/auth',null,{action:'login',email:account.email,password},401);
  await request('/api/auth',null,{action:'recover',email:account.email,password,recoveryCode:recovery},401);
  await request(path('client'),'root',command('unblock',0),409);
  await request(path('client'),'root',command('unblock',1),200);
  assert.equal(insertCredentialSession(db,credential,sha('obsolete-login'),Date.now()+60000),false);
  await request('/api/auth/email',null,{action:'reset',token:resetToken,password},400);
  await request('/api/auth',null,{action:'login',email:account.email,password},200);
  assert.equal((await request(path('client'),'root',null,200)).account.activeSessions,1);
  const revoked=(await request(path('client'),'root',command('revokeSessions',2),200)).account;
  assert.equal(revoked.activeSessions,0);assert.equal(revoked.status,'active');
  await request(path('client'),'root',command('revokeSessions',2),409);
  assert.equal(db.prepare("SELECT count(*) n FROM admin_events WHERE action='account.revokeSessions' AND target='client' AND reason_code='support_request'").first().n,1);
  db.prepare("INSERT INTO staff_roles(account_id,role) VALUES('client','operator')").run();
  await request(path('client'),'root',command('archive',3),200);
  await request('/api/auth',null,{action:'login',email:account.email,password},401);
  await request(path('client'),'root',command('restore',4),200);
  assert.equal(db.prepare("SELECT 1 FROM staff_roles WHERE account_id='client'").first(),null);
  await request(path('empty'),'root',command('delete',0),409);
  await request(path('empty'),'root',command('archive',0),200);
  assert.deepEqual(await request(path('empty'),'root',command('delete',1),200),{account:null,deleted:true});
  await request(path('empty'),'root',null,404);
  assert.equal(db.prepare("SELECT 1 FROM admin_events WHERE target='empty' AND action='account.delete'").first()!==null,true);
  db.prepare("INSERT INTO payment_orders(id,document_id,owner,amount,terminal_key,status,created_at,updated_at) VALUES('sale','doc','buyer',19900,'fixture','CONFIRMED',1,1)").run();
  const archived=(await request(path('buyer'),'root',command('archive',0),200)).account;
  assert.equal(archived.orderCount,1);assert.equal(archived.allowedActions.includes('delete'),false);
  await request(path('buyer'),'root',command('delete',1),409);
  assert.equal(db.prepare("SELECT status FROM payment_orders WHERE id='sale'").first().status,'CONFIRMED');
  db.prepare("INSERT INTO materials(owner,body,updated_at) VALUES('author','{}','1')").run();
  const author=(await request(path('author'),'root',command('archive',0),200)).account;
  assert.equal(author.hasMaterials,true);assert.equal(author.allowedActions.includes('delete'),false);
  assert.equal(db.prepare("SELECT count(*) n FROM admin_events WHERE target='client' AND action='account.block'").first().n,1);
  console.log('Account management passed:',checks,'HTTP checks including archive, deletion guards, audit, access and session recovery.');
} finally {await app.dispose();}
