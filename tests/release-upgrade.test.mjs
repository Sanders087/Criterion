import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDatabase } from '../db/sqlite.mjs';
import { backupBeforeMigration } from '../scripts/backup-before-migration.mjs';

function fixture(t, through) {
  const root = mkdtempSync(join(tmpdir(), 'criterion-upgrade-'));
  t.after(() => rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const migrationsDir = join(root, 'drizzle');
  mkdirSync(migrationsDir);
  for (const file of readdirSync('drizzle').filter(name => /^\d{4}_.*\.sql$/.test(name))) {
    if (Number(file.slice(0, 4)) <= through) copyFileSync(join('drizzle', file), join(migrationsDir, file));
  }
  const path = join(root, 'criterion.sqlite');
  return {root, path, migrationsDir, backups: join(root, 'backups')};
}

function seed(path, migrationsDir) {
  const db = openDatabase(path, {migrationsDir});
  db.prepare("INSERT INTO accounts(id,email,password_hash,salt,recovery_hash,created_at) VALUES('owner','fixture@example.test','hash','salt','recovery',1)").run();
  db.prepare("INSERT INTO sessions(token_hash,account_id,expires_at) VALUES('fixture-session','owner',9999999999999)").run();
  for (const [id, billing, status] of [['paid','paid','CONFIRMED'], ['pending','unpaid','INIT_OUTCOME_UNKNOWN']]) {
    db.prepare('INSERT INTO documents(id,owner,title,kind,stage,body,revision,created_at,updated_at,billing_state) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .bind(id, 'owner', id, 'services', 'draft', JSON.stringify({id, sections:[{content:'Fixture contract'}]}), 4, 1, 2, billing).run();
    db.prepare('INSERT INTO payment_orders(id,document_id,owner,active_document,amount,terminal_key,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind('order-' + id, id, 'owner', id, 19900, 'fixture', status, 1, 2).run();
  }
  return db;
}

function readState(path, hasAdmin = false) {
  const db = new DatabaseSync(path, {readOnly: true});
  try {
    const state = {
      accounts: db.prepare('SELECT id,email,password_hash,salt,recovery_hash,created_at,email_verified_at FROM accounts').all(),
      // Upgrading a password-only release must preserve each session as a password session.
      sessions: db.prepare('SELECT * FROM sessions').all().map(row=>({login_method:'password',...row})),
      documents: db.prepare('SELECT id,owner,body,revision,billing_state FROM documents ORDER BY id').all(),
      payments: db.prepare('SELECT id,amount,status FROM payment_orders ORDER BY id').all(),
    };
    if (hasAdmin) {
      state.roles = db.prepare('SELECT * FROM staff_roles').all();
      state.orders = db.prepare('SELECT id, video_upload_id, package_snapshot FROM payment_orders ORDER BY id').all();
      state.video = db.prepare('SELECT * FROM order_video_uploads').all().map(row=>({circle:0,published_at:null,duration_ms:null,expires_at:null,...row}));
      state.chunks = db.prepare('SELECT * FROM order_video_chunks').all();
    }
    return state;
  } finally { db.close(); }
}

// Use the actual startup entrypoint with an empty site module. No HTTP or providers are needed.
function boot(f, migrationsDir) {
  const site = join(f.root, 'site.mjs');
  writeFileSync(site, "console.log('fixture site ready');");
  return spawnSync(process.execPath, [resolve('scripts/start-site.mjs'), site], {
    encoding: 'utf8', windowsHide: true, env: {
      SystemRoot: process.env.SystemRoot || '', NODE_ENV: 'production',
      AUTH_PUBLIC_URL: 'https://criterion.test', DATABASE_PATH: f.path, MIGRATIONS_DIR: migrationsDir,
    },
  });
}

function verifiedSnapshot(f) {
  const backups = readdirSync(f.backups);
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^before-migration-/);
  return join(f.backups, backups[0], 'criterion.sqlite');
}

test('1.19 preserves the released 1.18 purchase queue and adds an empty goal queue', t => {
  const f = fixture(t, 12);
  const existing = seed(f.path, f.migrationsDir);
  try {
    existing.prepare('INSERT INTO metrika_purchases(order_id,client_id,transaction_id,created_at) VALUES(?,?,?,?)')
      .bind('order-pending','1710232430899999999','analytics-transaction',Date.now()).run();
    const purchases = existing.prepare('SELECT * FROM metrika_purchases').all().results;
    const before = readState(f.path);
    const result = boot(f, resolve('drizzle'));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readState(verifiedSnapshot(f)), before);
    assert.deepEqual(readState(f.path), before);
    assert.deepEqual(existing.prepare('SELECT * FROM metrika_purchases').all().results, purchases);
    assert.equal(existing.prepare('SELECT count(*) AS n FROM metrika_payments').first().n, 0);
    assert.equal(boot(f, resolve('drizzle')).status, 0);
  } finally { existing.close(); }
});

test('startup backs up Amvera 0005 and migrates paid and unresolved orders as real orders', async t => {
  const f = fixture(t, 5);
  const writer = seed(f.path, f.migrationsDir);
  try {
    const expected = readState(f.path);
    const result = boot(f, resolve('drizzle'));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pre-migration database backup verified/);
    assert.deepEqual(readState(verifiedSnapshot(f)), expected);
    assert.deepEqual(readState(f.path), expected);
    const migrated = writer.prepare('SELECT name FROM _criterion_migrations ORDER BY name DESC LIMIT 1').first();
    assert.equal(migrated.name, readdirSync(resolve('drizzle')).filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().at(-1));
    assert.deepEqual({...writer.prepare("SELECT status,management_version FROM accounts WHERE id='owner'").first()},
      {status:'active',management_version:0});
    assert.equal(writer.prepare('SELECT count(*) AS n FROM payment_orders WHERE is_test=0').first().n,2);
    assert.equal(writer.prepare('SELECT count(*) AS n FROM documents WHERE is_test=0').first().n,2);
    assert.equal(JSON.parse(writer.prepare("SELECT package_snapshot FROM payment_orders WHERE id='order-paid'").first().package_snapshot).amount, 19900);
    assert.equal(await backupBeforeMigration(f.path, resolve('drizzle')), null);
  } finally { writer.close(); }
});

test('0008 preserves roles, payments and video bytes in the pre-migration snapshot and after restart', t => {
  const f = fixture(t, 8);
  const writer = seed(f.path, f.migrationsDir);
  try {
    writer.prepare("INSERT INTO staff_roles(account_id,role) VALUES('owner','operator')").run();
    writer.prepare("INSERT INTO order_video_uploads(id,order_id,actor,version,size,mime,created_at) VALUES('video','order-paid','owner',1,5,'video/webm',1)").run();
    writer.prepare("INSERT INTO order_video_chunks(upload_id,chunk_index,bytes) VALUES('video',0,X'00010203FF')").run();
    writer.prepare("UPDATE payment_orders SET video_upload_id='video' WHERE id='order-paid'").run();
    const expected = readState(f.path, true);
    const result = boot(f, resolve('drizzle'));
    assert.equal(result.status, 0, result.stderr);
    const snapshot = verifiedSnapshot(f);
    assert.deepEqual(readState(snapshot, true), expected);
    const restored = new DatabaseSync(snapshot, {readOnly: true});
    try { assert.equal(restored.prepare("SELECT name FROM pragma_table_info('payment_orders') WHERE name='is_test'").get(), undefined); }
    finally { restored.close(); }
    assert.deepEqual(readState(f.path, true), expected);
    assert.equal(writer.prepare("SELECT is_test FROM payment_orders WHERE id='order-paid'").first().is_test, 0);
    const restart = boot(f, resolve('drizzle'));
    assert.equal(restart.status, 0, restart.stderr);
    assert.doesNotMatch(restart.stdout, /pre-migration database backup verified/);
    assert.equal(verifiedSnapshot(f), snapshot);
  } finally { writer.close(); }
});

test('upgrade from 0011 snapshots production data without reporting historical purchases', t => {
  const fixture118 = fixture(t, 11);
  const existing = seed(fixture118.path, fixture118.migrationsDir);
  try {
    const expected = readState(fixture118.path, true);
    const firstBoot = boot(fixture118, resolve('drizzle'));
    assert.equal(firstBoot.status, 0, firstBoot.stderr);
    assert.deepEqual(readState(verifiedSnapshot(fixture118), true), expected);
    assert.deepEqual(readState(fixture118.path, true), expected);
    assert.equal(existing.prepare('SELECT COUNT(*) AS n FROM metrika_purchases').first().n, 0);
    const secondBoot = boot(fixture118, resolve('drizzle'));
    assert.equal(secondBoot.status, 0, secondBoot.stderr);
    assert.doesNotMatch(secondBoot.stdout, /pre-migration database backup verified/);
  } finally { existing.close(); }
});

test('0014 gives old payments independent traces without changing their order IDs, links or statuses', t => {
  const f = fixture(t,13);
  const writer = seed(f.path,f.migrationsDir);
  try {
    writer.prepare("UPDATE payment_orders SET payment_url='https://securepay.tinkoff.ru/fixture', payment_id='9191' WHERE id='order-pending'").run();
    const before = readState(f.path,true);
    const first = boot(f,resolve('drizzle'));
    assert.equal(first.status,0,first.stderr);
    assert.deepEqual(readState(verifiedSnapshot(f),true),before);
    assert.deepEqual(readState(f.path,true),before);
    const read = () => writer.prepare('SELECT id,operation_id,payment_url,payment_id FROM payment_orders ORDER BY id').all().results;
    const records=read();
    assert.equal(records.length,2);
    assert.equal(records[1].payment_url,'https://securepay.tinkoff.ru/fixture');
    assert.equal(records[1].payment_id,'9191');
    assert.notEqual(records[0].operation_id,records[1].operation_id);
    for (const row of records) {
      assert.match(row.operation_id,/^o_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      assert.ok(!row.operation_id.includes(row.id));
    }
    const restarted=boot(f,resolve('drizzle'));
    assert.equal(restarted.status,0,restarted.stderr);
    assert.deepEqual(read(),records);
  } finally { writer.close(); }
});

test('0015 preserves order evidence and reapplies expiry after snapshot restore', t=>{
  const f=fixture(t,14);
  const existing=seed(f.path,f.migrationsDir);
  const cid='1710232430899999999', now=Date.now();
  try {
    existing.prepare("UPDATE payment_orders SET created_at=? WHERE id='order-pending'").bind(now).run();
    const add=existing.prepare('INSERT INTO metrika_payments(order_id,client_id,state,updated_at) VALUES(?,?,?,?)');
    add.bind('order-paid',cid,'uncertain',now).run();
    add.bind('order-pending',cid,'pending',now).run();
    existing.prepare("INSERT INTO metrika_purchases(order_id,client_id,transaction_id,created_at) VALUES('order-paid',?,'old-transaction',1)").bind(cid).run();
    const before=readState(f.path,true);
    const check = (target) => {
      const result=boot(target,resolve('drizzle'));
      assert.equal(result.status,0,result.stderr);
      const db=new DatabaseSync(target.path,{readOnly:true});
      try {
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
        assert.equal(db.prepare('SELECT count(*) AS n FROM metrika_purchases').get().n,0);
        const done=db.prepare("SELECT state,client_id FROM metrika_payments WHERE order_id='order-paid'").get();
        assert.equal(done.client_id,null); assert.equal(done.state,'uncertain');
        const pending=db.prepare("SELECT state,client_id FROM metrika_payments WHERE order_id='order-pending'").get();
        assert.equal(pending.client_id,cid); assert.equal(pending.state,'pending');
      } finally { db.close(); }
      assert.deepEqual(readState(target.path,true),before);
    };
    check(f);
    const snapshot=verifiedSnapshot(f);
    const original=new DatabaseSync(snapshot,{readOnly:true});
    try {assert.equal(original.prepare('SELECT count(client_id) AS n FROM metrika_payments').get().n,2)}
    finally {original.close()}
    const rerun=fixture(t,14);
    copyFileSync(snapshot,rerun.path);
    check(rerun);
    check(rerun);
  }finally{existing.close()}
});

test('backup failure stops startup before a pending migration; incompatible histories never create copies', async t => {
  const f = fixture(t, 5);
  seed(f.path, f.migrationsDir).close();
  writeFileSync(f.backups, 'fixture: backup directory is unavailable');
  const failed = boot(f, resolve('drizzle'));
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /backup_before_migrations/);
  assert.doesNotMatch(failed.stdout, /fixture site ready/);
  const db = new DatabaseSync(f.path, {readOnly: true});
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM _criterion_migrations').get().n, 6); }
  finally { db.close(); }
  rmSync(f.backups);
  const original = join(f.migrationsDir, '0005_payment_reconciliation.sql');
  writeFileSync(join(f.migrationsDir, '0006_fixture.sql'), 'SELECT 1;');
  writeFileSync(original, 'SELECT 2;');
  await assert.rejects(backupBeforeMigration(f.path, f.migrationsDir), /Applied migration changed/);
  rmSync(original);
  await assert.rejects(backupBeforeMigration(f.path, f.migrationsDir), /An applied migration is missing/);
  assert.equal(existsSync(f.backups), false);
});

test('0027 keeps prior payments and assets, marks old unallocated refunds and releases future appointments once', t=>{
  const f=fixture(t,26);
  const db=seed(f.path,f.migrationsDir);
  const start=Date.now()+3*86400000;
  db.prepare("UPDATE payment_orders SET status='PARTIAL_REFUNDED',signature_file=x'0102',video_url='https://example.test/clip' WHERE id='order-paid'").run();
  db.prepare("UPDATE payment_orders SET status='REFUNDED',consultation_status='scheduled',package_snapshot=? WHERE id='order-pending'")
    .bind('{"id":"consultation","signature":true,"consultationMinutes":60}').run();
  db.prepare("INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES('order-pending',1,2)").run();
  db.prepare("INSERT INTO consultation_slots(id,reviewer_id,start_at,request_id,created_at) VALUES('slot','reviewer',?,'slotkey',1)").bind(start).run();
  db.prepare("INSERT INTO consultation_bookings(order_id,slot_id,start_at,zone,method,status,request_id,event_id,created_at,updated_at) VALUES('order-pending','slot',?,'UTC','meet','scheduled','hold','event',1,1)").bind(start).run();
  db.prepare("INSERT INTO calendar_mock_events(id,start_at,end_at) VALUES('event',?,?)").bind(start,start+3600000).run();
  db.close();
  for(let i=0;i<2;i++){
    const upgraded=openDatabase(f.path);
    try{
      assert.equal(upgraded.prepare("SELECT pending FROM refund_access WHERE order_id='order-paid'").first().pending,1);
      assert.equal(upgraded.prepare("SELECT hex(signature_file) saved FROM payment_orders WHERE id='order-paid'").first().saved,'0102');
      assert.equal(upgraded.prepare("SELECT count(*) n FROM order_service_events WHERE order_id='order-paid' AND action IN ('signature_recorded','video_recorded')").first().n,2);
      assert.ok(upgraded.prepare("SELECT released_at FROM consultation_bookings WHERE slot_id='slot'").first().released_at);
      assert.ok(upgraded.prepare("SELECT cancelled_at FROM calendar_mock_events WHERE id='event'").first().cancelled_at);
      assert.equal(upgraded.prepare('PRAGMA foreign_key_check').all().results.length,0);
      assert.equal(upgraded.prepare('PRAGMA integrity_check').first().integrity_check,'ok');
    }finally{upgraded.close();}
  }
});

test('0030 preserves the original review clock and a single receipt per order and threshold across restarts',t=>{
  const f=fixture(t,29),before=seed(f.path,f.migrationsDir);
  before.prepare("INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES('order-paid',123,172800123)").run();
  before.close();
  const insert=`INSERT INTO deadline_reminders(order_id,kind,state,attempts,next_at,created_at,updated_at,fingerprint)
    VALUES('order-paid',?,'accepted',1,12,10,11,'fixture')`;
  for(let turn=0;turn<2;turn++){
    const db=openDatabase(f.path);
    try{
      const clock=db.prepare("SELECT paid_at,due_at,deadline_rule FROM order_reviews WHERE order_id='order-paid'").first();
      assert.equal(clock.paid_at,123);
      assert.equal(clock.due_at,172800123);
      assert.equal(clock.deadline_rule,'weekdays-msk-2-v1');
      assert.equal(db.prepare('SELECT count(*) n FROM deadline_reminders').first().n,turn*2);
      if(!turn)for(const kind of ['reviewer_soon','customer_soon'])db.prepare(insert).bind(kind).run();
      assert.throws(()=>db.prepare(insert).bind('reviewer_soon').run(),/UNIQUE/);
      assert.throws(()=>db.prepare(insert).bind('invalid').run(),/CHECK/);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
      assert.equal(db.prepare('PRAGMA integrity_check').first().integrity_check,'ok');
    }finally{db.close();}
  }
});

test('0031 preserves the waiting order and old cooldown, allows only one active prompt and retains receipts', t=>{
  const f=fixture(t,30),before=seed(f.path,f.migrationsDir);
  before.prepare("INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES('order-paid',11,22)").run();
  before.prepare(`INSERT INTO deadline_reminders(order_id,kind,state,attempts,next_at,created_at,updated_at,fingerprint)
    VALUES('order-paid','customer_soon','accepted',1,21,19,20,'prior')`).run();
  before.close();
  const insert=`INSERT INTO handoff_reminders(order_id,request_id,actor,created_at,updated_at,next_at,state,fingerprint)
    VALUES('order-paid',?,'reviewer',30,30,30,'pending','mock')`;
  for(let turn=0;turn<2;turn++){
    const db=openDatabase(f.path);
    try{
      const order=db.prepare("SELECT * FROM order_reviews WHERE order_id='order-paid'").first();
      assert.equal(order.state,'waiting');
      assert.equal(order.snapshot,null);
      assert.equal(order.due_at,22);
      assert.equal(order.paid_at,11);
      assert.equal(db.prepare('SELECT updated_at FROM deadline_reminders').first().updated_at,20);
      if(!turn){
        assert.equal(db.prepare('SELECT count(*) n FROM handoff_reminders').first().n,0);
        db.prepare(insert).bind('a').run();
        assert.throws(()=>db.prepare(insert).bind('b').run(),/UNIQUE/);
        db.prepare("UPDATE handoff_reminders SET state='accepted'").run();
        db.prepare(insert).bind('b').run();
      }
      assert.equal(db.prepare('SELECT count(*) n FROM handoff_reminders').first().n,2);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
      assert.equal(db.prepare('PRAGMA integrity_check').first().integrity_check,'ok');
    }finally{db.close();}
  }
});

test('0032 keeps existing appointments local and preserves pending Google operations across restart',t=>{
  const f=fixture(t,31),old=seed(f.path,f.migrationsDir);
  old.prepare("INSERT INTO order_reviews(order_id,paid_at,due_at) VALUES('order-paid',11,22)").run();
  old.prepare("INSERT INTO consultation_slots(id,reviewer_id,start_at,request_id,created_at) VALUES('s','reviewer',60,'r',1)").run();
  old.prepare(`INSERT INTO consultation_bookings(order_id,slot_id,start_at,zone,method,status,request_id,event_id,created_at,updated_at)
    VALUES('order-paid','s',60,'Asia/Bangkok','meet','scheduled','r','old',1,1)`).run();
  old.close();
  const insert=`INSERT INTO calendar_jobs(event_id,order_id,calendar_hash,action,state,start_at,request_id,version,actor,meet,next_at,updated_at)
    VALUES(?,'order-paid','hash','create','pending',60,'key',1,'customer','pending',30,20)`;
  for(let turn=0;turn<2;turn++){
    const db=openDatabase(f.path);
    try{
      assert.equal(db.prepare('SELECT event_id FROM consultation_bookings').first().event_id,'old');
      if(!turn){
        assert.equal(db.prepare('SELECT count(*) n FROM calendar_jobs').first().n,0);
        db.prepare(insert).bind('new').run();
      }
      assert.equal(db.prepare('SELECT event_id FROM calendar_jobs').first().event_id,'new');
      assert.throws(()=>db.prepare(insert).bind('duplicate').run());
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
    }finally{db.close();}
  }
});
