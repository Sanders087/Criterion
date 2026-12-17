// Only synthetic SQLite copies in fresh test directories. Nothing reads DATABASE_PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { retentionReport } from '../scripts/retention-report.mjs';

const script = fileURLToPath(new URL('../scripts/retention-report.mjs', import.meta.url));
const marker = 'SYNTHETIC_UNDISCLOSED', client = '1710232430899999999';
const hour = 3600000, now = Date.UTC(2026, 11, 17, 12);
function fresh(t) {
  const dir = mkdtempSync(join(tmpdir(), 'criterion-retention-'));
  t.after(() => rmSync(dir, { recursive:true, force:true, maxRetries:3 }));
  return dir;
}
function cli(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {encoding:'utf8', windowsHide:true,
    env:{SystemRoot:process.env.SystemRoot || '', DATABASE_PATH:marker, OPENAI_API_KEY:marker}});
  assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_UNDISCLOSED|1710232430899999999|example\.test/);
  return result;
}
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');

async function fixture(t) {
  const dir=fresh(t), snapshot=join(dir, marker+'.sqlite'), source=join(dir,'fixture.sqlite');
  const db=new DatabaseSync(source);
  const materials=JSON.stringify({prompt:marker,sources:'Синтетический текст'});
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE accounts(id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE materials(owner TEXT PRIMARY KEY, body TEXT);
      CREATE TABLE documents(body TEXT);
      CREATE TABLE payment_orders(id TEXT PRIMARY KEY, is_test INTEGER, status TEXT, created_at INTEGER,
        amount INTEGER, signature_file BLOB, video_url TEXT, video_upload_id TEXT);
      CREATE TABLE order_video_uploads(id TEXT PRIMARY KEY, order_id TEXT, created_at INTEGER);
      CREATE TABLE order_video_chunks(upload_id TEXT, bytes BLOB);
      CREATE TABLE payment_events(order_id TEXT,status TEXT,amount INTEGER,created_at INTEGER);
      CREATE TABLE metrika_purchases(order_id TEXT PRIMARY KEY, client_id TEXT, created_at INTEGER, confirmed_at INTEGER);
      CREATE TABLE metrika_payments(order_id TEXT PRIMARY KEY, client_id TEXT, state TEXT);`);
    db.prepare("INSERT INTO accounts VALUES(?,'archived')").run(marker);
    db.prepare('INSERT INTO materials VALUES(?,?)').run(marker,materials);
    db.prepare('INSERT INTO documents VALUES(?),(?),(?)').run(
      JSON.stringify({materialsSnapshot:JSON.parse(materials)}), '{}', marker);
    function order(id, ageHours, confirmedHours, status='CONFIRMED', state='pending', cid=client) {
      const start = now-ageHours*hour, paid=confirmedHours===null ? null : now-confirmedHours*hour;
      db.prepare('INSERT INTO payment_orders(id,is_test,status,created_at,amount) VALUES(?,0,?,?,100)').run(id,status,start);
      db.prepare('INSERT INTO metrika_payments VALUES(?,?,?)').run(id,cid,state);
      db.prepare('INSERT INTO metrika_purchases VALUES(?,?,?,?)').run(id,client,start,paid);
      if (paid!==null) db.prepare("INSERT INTO payment_events VALUES(?,'CONFIRMED',100,?)").run(id,paid);
    }
    order(marker, 48, 12);
    order('new', 24, 11);
    order('open', 168, null, 'NEW');
    order('active', 167, null, 'NEW');
    order('late', 169, 1);
    order('refunded', 23, 1, 'REFUNDED', 'expired', null);
    order('sent', 12, 1, 'CONFIRMED', 'sent');
    order('uncertain', 12, 1, 'CONFIRMED', 'uncertain');
    order('mismatch', 12, null);
    db.prepare("INSERT INTO payment_events VALUES('mismatch','CONFIRMED',1,?)").run(now-16*hour);
    db.prepare("UPDATE payment_orders SET signature_file=?,video_upload_id='published' WHERE id=?")
      .run(Buffer.from(marker),marker);
    db.prepare("UPDATE payment_orders SET video_url=? WHERE id='new'").run('https://example.test/'+marker);
    db.prepare("INSERT INTO order_video_uploads VALUES('published',?,?),('old',?,?),('active',?,?)")
      .run(marker,now-200*hour,marker,now-2*hour,marker,now-1);
    db.exec("INSERT INTO order_video_chunks VALUES('published',x'0001'),('published',x'02'),('old',x'0102')");
    await backup(db,snapshot);
  } finally { db.close(); }
  // The actual pre-migration and scheduled backup helpers both enforce DELETE mode.
  const copy=new DatabaseSync(snapshot);
  try { copy.exec('PRAGMA journal_mode=DELETE'); } finally { copy.close(); }
  return {dir,snapshot,materials};
}

test('retention inventory reads an isolated snapshot, only reports aggregates and preserves every file',async t=>{
  const {dir,snapshot,materials}=await fixture(t);
  const before = readdirSync(dir);
  const original=digest(snapshot);
  const report=retentionReport(snapshot,undefined,now);
  assert.equal(report.mode,'report_only');
  assert.equal(report.backups.status,'not_checked');
  assert.equal(report.accounts.archived,1);
  assert.equal(report.materials.retention,'not_set');
  assert.equal(report.materials.archivedOwners,1);
  assert.equal(report.materials.bytes,Buffer.byteLength(materials));
  assert.equal(report.documents.materialSnapshots,1);
  assert.equal(report.documents.materialSnapshotBytes,Buffer.byteLength(materials));
  assert.equal(report.documents.malformed,1);
  assert.equal(report.orders.signedBytes,Buffer.byteLength(marker));
  assert.equal(report.orders.videoLinks,1);
  assert.equal(report.videos.published,1);
  assert.equal(report.videos.publishedBytes,3);
  assert.equal(report.videos.storedBytes,5);
  assert.equal(report.videos.unfinishedAtLimit,1);
  const {paymentGoals,purchases}=report.analytics;
  for (const queue of [paymentGoals,purchases]) {
    assert.equal(queue.rows,9);
    assert.equal(queue.openAtLimit,1);
    assert.equal(queue.confirmedAtLimit,1);
    assert.equal(queue.lateConfirmation,1);
    assert.equal(queue.incompleteEvidence,1);
  }
  assert.equal(paymentGoals.withClientId,8);
  assert.equal(paymentGoals.afterUse,2);
  assert.equal(purchases.withClientId,9);
  assert.equal(purchases.afterUse,1);
  assert.deepEqual(retentionReport(snapshot,undefined,now),report);
  const result=cli('--snapshot',snapshot);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).mode,'report_only');
  assert.equal(digest(snapshot),original);
  assert.deepEqual(readdirSync(dir),before);
});

test('a pre-migration copy can lack analytics queues, and no tables are added', async t=>{
  const {snapshot}=await fixture(t);
  const seed=new DatabaseSync(snapshot);
  try { seed.exec('DROP TABLE metrika_payments'); } finally { seed.close(); }
  const before=digest(snapshot);
  const report=retentionReport(snapshot);
  assert.equal(report.analytics.paymentGoals.status,'not_in_schema');
  assert.equal(report.analytics.purchases.rows,9);
  assert.equal(digest(snapshot),before);
});

test('metadata report leaves old copies untouched and excludes unrecognized files and symlinks',async t=>{
  const {dir,snapshot}=await fixture(t);
  const backups=join(dir,'backups'), before=join(backups,'before-migration-ab0123');
  mkdirSync(before,{recursive:true});
  copyFileSync(snapshot,join(before,'criterion.sqlite'));
  const old=join(backups,'criterion-20261203T120000000000Z.sqlite');
  copyFileSync(snapshot,old);
  copyFileSync(snapshot,join(backups,'criterion-20261217T090000000000Z.sqlite'));
  writeFileSync(join(backups,marker+'.sqlite'),marker);
  writeFileSync(join(backups,'status.json'),marker);
  if(process.platform!=='win32') symlinkSync(before,join(backups,'before-migration-zzzzzz'));
  const report=retentionReport(snapshot,backups,now);
  assert.equal(report.backups.regular.count,2);
  assert.equal(report.backups.regular.atAgeLimit,1);
  assert.equal(report.backups.regular.bytes,2*statSync(snapshot).size);
  assert.equal(report.backups.beforeMigration.count,1);
  assert.equal(report.backups.beforeMigration.retention,'not_set');
  assert.equal(report.backups.unclassified,process.platform==='win32'?1:2);
  assert.equal(cli('--snapshot',snapshot,'--backups',backups).status,0);
  assert.equal(digest(old),digest(snapshot));
});

test('CLI fails closed on missing, incompatible, WAL and ambiguous inputs; no migration or implicit path', t=>{
  const dir=fresh(t), path=join(dir, marker+'.sqlite');
  for(const args of [[],['--snapshot',path,'--apply'],['--delete',path]])assert.equal(cli(...args).status,2);
  assert.equal(cli('--snapshot',path).status,1);
  assert.equal(existsSync(path),false);
  writeFileSync(path,marker);
  assert.equal(cli('--snapshot',path).status,1);
  assert.equal(readFileSync(path,'utf8'),marker);
  const file=join(dir,'blank.sqlite');
  const db=new DatabaseSync(file);
  try { db.exec('CREATE TABLE fixture(value TEXT)'); } finally { db.close(); }
  const original=digest(file);
  assert.equal(cli('--snapshot',file).status,1);
  assert.equal(digest(file),original);
  const wal=new DatabaseSync(file);
  try { wal.exec('PRAGMA journal_mode=WAL'); } finally { wal.close(); }
  const before=readdirSync(dir);
  assert.equal(cli('--snapshot',file).status,1);
  assert.deepEqual(readdirSync(dir),before);
});
