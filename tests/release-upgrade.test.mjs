import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdtempSync,mkdirSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openDatabase} from '../db/sqlite.mjs';
import {backupBeforeMigration} from '../scripts/backup-before-migration.mjs';

test('1.17 backs up and upgrades the deployed schema without changing accounts, documents or payment states',async t=>{
 const folder=mkdtempSync(join(tmpdir(),'criterion-117-upgrade-'));
 t.after(()=>rmSync(folder,{recursive:true,force:true}));
 const migrationsDir=join(folder,'migrations');mkdirSync(migrationsDir);
 for(const file of readdirSync('drizzle').filter(f=>/^000[0-5]_.*\.sql$/.test(f)))copyFileSync(join('drizzle',file),join(migrationsDir,file));
 const path=join(folder,'criterion.sqlite'),db=openDatabase(path,{migrationsDir});
 db.prepare('INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES(?,?,?,?,?,?)').bind('owner','fixture@example.test','hash','salt','recovery',1).run();
 db.prepare('INSERT INTO sessions(token_hash,account_id,expires_at) VALUES(?,?,?)').bind('existing-session','owner',9999999999999).run();
 for(const [id,billing,status] of [['paid','paid','CONFIRMED'],['waiting','unpaid','INIT_OUTCOME_UNKNOWN']]){
  db.prepare('INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,'owner',id,'services','draft',JSON.stringify({id,sections:[{content:'Existing contract'}]}),4,1,2,billing).run();
  db.prepare('INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').bind('order-'+id,id,'owner',id,19900,'fixture',status,1,2).run();
 }
 const before=Object.fromEntries(['accounts','sessions','documents','payment_orders'].map(table=>[table,db.prepare('SELECT * FROM '+table).all().results]));
 const backupPath=await backupBeforeMigration(path,resolve('drizzle'));
 assert.ok(backupPath);db.close();
 const saved=new DatabaseSync(backupPath,{readOnly:true});
 try{for(const [table,rows] of Object.entries(before))assert.deepEqual(saved.prepare('SELECT * FROM '+table).all(),rows);}finally{saved.close();}
 const upgraded=openDatabase(path);
 try{
  for(const table of ['accounts','sessions'])assert.deepEqual(upgraded.prepare('SELECT * FROM '+table).all().results,before[table]);
  for(const table of ['documents','payment_orders'])for(const row of upgraded.prepare('SELECT * FROM '+table).all().results){
   const old=before[table].find(v=>v.id===row.id);for(const [key,value] of Object.entries(old))assert.deepEqual(row[key],value);
   if(table==='documents')assert.equal(row.selected_package,'contract');else assert.equal(JSON.parse(row.package_snapshot).amount,19900);
  }
  assert.equal(upgraded.prepare('PRAGMA integrity_check').first().integrity_check,'ok');
 }finally{upgraded.close();}
 assert.equal(await backupBeforeMigration(path,resolve('drizzle')),null);
});
