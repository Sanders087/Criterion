import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync,utimesSync,statSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {createTestApp} from './node-app.mjs';
import {defaultPolicy} from '../lib/criterion/retention-policy.mjs';

const origin='https://criterion.test',url=origin+'/api/admin/retention';
const app=await createTestApp({bindings:{CRITERION_ADMIN_IDS:'root',CRITERION_ORDER_OPERATORS:'operator',CRITERION_SUPPORT_IDS:'desk'}});
const db=app.database(),cookies=new Map(),now=Date.now();
let checks=0;
function send(id,body,source=origin){
  return app.dispatchFetch(url,{method:body?'POST':'GET',headers:{origin:source,'content-type':'application/json',
    cookie:cookies.get(id)||''},body:body?JSON.stringify(body):undefined});
}
async function request(id,status,body,source){
  const res=await send(id,body,source),raw=await res.text();
  checks++;
  assert.equal(res.status,status,raw.slice(0,200));
  assert.doesNotMatch(raw,/PRIVATE|@example\.test|\.sqlite|guest:/);
  return JSON.parse(raw);
}
const saved={action:'save',version:0,policy:{...defaultPolicy,guestHours:12,backupDays:7,attachmentDays:30}};
try{
  for(const id of ['root','operator','desk','client']){
    const token=randomBytes(32).toString('hex');
    db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)')
      .bind(id,id+'@example.test','fixture','fixture','fixture',now).run();
    db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)')
      .bind(createHash('sha256').update(token).digest('hex'),id,now+600000).run();
    cookies.set(id,'__Host-criterion_session='+token);
  }
  const created=new Date(now-18*3600000).toISOString();
  db.prepare("INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state) VALUES('private','guest:fixture','PRIVATE','sale','review',?,1,?,?,'unpaid')")
    .bind('{"text":"PRIVATE"}',created,created).run();
  const directory=join(dirname(db.prepare('PRAGMA database_list').first().file),'backups','before-migration-123abc');
  mkdirSync(directory,{recursive:true});
  const backup=join(directory,'criterion.sqlite'),old=new Date(now-8*86400000);
  writeFileSync(backup,'PRIVATE');
  utimesSync(backup,old,old);
  const original=db.prepare('SELECT * FROM documents').all().results;
  for(const id of [null,'client','operator','desk']){
    await request(id,id?403:401);
    await request(id,id?403:401,saved);
  }
  await request('root',403,saved,'https://outside.test');
  for(const invalid of [{videoDays:0},{contractYears:1.5},{guestHours:8761},{chatYears:null},{backupDays:-1},{delete:true}])
    await request('root',400,{...saved,policy:{...saved.policy,...invalid}});
  const before=await request('root',200);
  assert.deepEqual(before.current.policy,defaultPolicy);
  assert.equal(before.report.rows.find(r=>r.key==='guests').due,0);
  assert.equal(before.report.rows.find(r=>r.key==='backups').due,null);
  const preview=await request('root',200,{...saved,action:'preview'});
  assert.equal(preview.current.version,0);
  assert.equal(preview.report.rows.find(r=>r.key==='guests').due,1);
  assert.equal(preview.report.rows.find(r=>r.key==='backups').due,1);
  assert.equal(db.prepare('SELECT count(*) n FROM retention_policies').first().n,0);
  const race=await Promise.all([send('root',saved),send('root',saved)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const after=await request('root',200);
  assert.equal(after.current.author,'root');
  assert.equal(after.current.version,1);
  assert.ok(after.current.at>=now);
  assert.deepEqual(after.current.policy,saved.policy);
  await request('root',409,{...saved,action:'preview'});
  const next=await request('root',200,{...saved,version:1,policy:defaultPolicy});
  assert.equal(next.history[1].version,1);
  assert.equal(next.current.version,2);
  assert.deepEqual(db.prepare('SELECT * FROM documents').all().results,original);
  assert.equal(statSync(backup).size,7);
  assert.equal(db.prepare("SELECT count(*) n FROM admin_events WHERE action='retention.publish'").first().n,2);
  console.log('Retention passed:',checks,'HTTP checks, permissions, preview, versions, concurrent saves and no deletion.');
}finally{await app.dispose();}
