// Offline aggregate inventory. Work only with an explicitly selected,
// self-contained SQLite backup. No credentials, startup hooks or migrations.
import { closeSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {retentionPreview} from '../lib/criterion/retention-preview.mjs';
import {defaultPolicy,migrationBackups} from '../lib/criterion/retention-policy.mjs';

const hour = 3600000, day = 24 * hour;
const limits = { openOrderDays: 7, confirmedHours: 12, unfinishedVideoHours: 2, regularBackupDays: 14 };
const unspecified = 'not_set';

function checkSnapshot(path) {
  // Even a read-only connection can create -shm next to a WAL database.
  // Both backup helpers publish verified single files in DELETE mode.
  if (!lstatSync(path).isFile() ||
      ['-wal', '-shm', '-journal'].some(s => lstatSync(path + s, { throwIfNoEntry: false }))) {
    throw new Error('Standalone snapshot required');
  }
  const fd = openSync(path, 'r');
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, 20, 0) !== 20 || header.toString('latin1', 0, 16) !== 'SQLite format 3\0' ||
        header[18] !== 1 || header[19] !== 1) throw new Error('Invalid snapshot');
  } finally { closeSync(fd); }
}

function backupInventory(folder, now) {
  if (!folder) return { status: 'not_checked' };
  const path = resolve(folder);
  if (!lstatSync(path).isDirectory()) throw new Error('Not a directory');
  const regular = { count: 0, bytes: 0, ageLimitDays: limits.regularBackupDays, atAgeLimit: 0 };
  const beforeMigration = { count: 0, bytes: 0, retention: unspecified };
  let unclassified = 0;
  // Metadata only; do not recurse into unknown subdirectories or follow links.
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    const match = /^criterion-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})\d{3}Z\.sqlite$/.exec(entry.name);
    if (entry.isFile() && match) {
      const [, y, m, d, h, min, s, ms] = match;
      const iso = y + '-' + m + '-' + d + 'T' + h + ':' + min + ':' + s + '.' + ms + 'Z';
      const time = Date.parse(iso);
      const info = lstatSync(file);
      if (info.isFile() && Number.isFinite(time) && new Date(time).toISOString() === iso) {
        regular.count++;
        regular.bytes += info.size;
        if (time <= now - limits.regularBackupDays * day) regular.atAgeLimit++;
        continue;
      }
    } else if (entry.isDirectory() && /^before-migration-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      const files = readdirSync(file);
      if (files.length === 1 && files[0] === 'criterion.sqlite') {
        const info = lstatSync(join(file, 'criterion.sqlite'));
        if (info.isFile()) {
          beforeMigration.count++;
          beforeMigration.bytes += info.size;
          continue;
        }
      }
    } else if (entry.isFile() && entry.name === 'status.json') continue;
    unclassified++;
  }
  return { status: 'metadata_only', regular, beforeMigration, unclassified };
}

function analytics(db, now) {
  // Snapshots from before 0012 or 0013 lack one or both outboxes.
  const present = table => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  // Count rows per queue, not unique visitors. Only the aggregate counters
  // cross the database boundary. Legacy goal rows may still carry an ID.
  const queue = source => db.prepare('WITH queue AS (' + source + ')' + `
    SELECT count(*) AS rows,
      count(*) FILTER(WHERE has_id) AS withClientId,
      count(*) FILTER(WHERE has_id AND retired) AS afterUse,
      count(*) FILTER(WHERE has_id AND NOT retired AND confirmed IS NULL AND created<=?) AS openAtLimit,
      count(*) FILTER(WHERE has_id AND NOT retired AND confirmed<=?) AS confirmedAtLimit,
      count(*) FILTER(WHERE has_id AND NOT retired AND confirmed>? AND confirmed-created>=?) AS lateConfirmation,
      count(*) FILTER(WHERE has_id AND (created IS NULL OR missing_event)) AS incompleteEvidence
    FROM queue`).get(now - limits.openOrderDays * day, now - limits.confirmedHours * hour,
      now - limits.confirmedHours * hour, limits.openOrderDays * day);
  const closed = "p.is_test=1 OR p.status IN ('INIT_FAILED','REJECTED','CANCELED','DEADLINE_EXPIRED','REVERSED','REFUNDED','PARTIAL_REFUNDED')";
  const purchases = !present('metrika_purchases') ? { status:'not_in_schema' } : queue(`SELECT m.client_id IS NOT NULL AS has_id, m.created_at AS created, m.confirmed_at AS confirmed,
      p.id IS NULL OR (p.status='CONFIRMED' AND m.confirmed_at IS NULL) AS missing_event,
      (${closed}) AS retired FROM metrika_purchases m LEFT JOIN payment_orders p ON p.id=m.order_id`);
  const paymentGoals = !present('metrika_payments') ? { status:'not_in_schema' } : queue(`SELECT m.client_id IS NOT NULL AS has_id, p.created_at AS created, e.created_at AS confirmed,
      p.id IS NULL OR (p.status='CONFIRMED' AND e.created_at IS NULL) AS missing_event,
      (m.state<>'pending' OR ${closed}) AS retired FROM metrika_payments m
      LEFT JOIN payment_orders p ON p.id=m.order_id
      LEFT JOIN payment_events e ON e.order_id=p.id AND e.status='CONFIRMED' AND e.amount=p.amount`);
  return { openOrderDays: limits.openOrderDays, confirmedHours: limits.confirmedHours, purchases, paymentGoals };
}

export function retentionReport(snapshot, backups, now = Date.now()) {
  const file = resolve(snapshot);
  checkSnapshot(file);
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
    const one = (sql, ...args) => db.prepare(sql).get(...args);
    const accounts = one("SELECT count(*) AS rows, count(*) FILTER(WHERE status='archived') AS archived FROM accounts");
    const materials = one(`SELECT count(*) AS rows, coalesce(sum(length(CAST(m.body AS BLOB))),0) AS bytes,
      count(*) FILTER(WHERE a.status='archived') AS archivedOwners
      FROM materials m LEFT JOIN accounts a ON a.id=m.owner`);
    // Snapshot volume is part of the document volume, not additional storage.
    const documents = one(`SELECT count(*) AS rows, coalesce(sum(length(CAST(body AS BLOB))),0) AS bytes,
      count(*) FILTER(WHERE NOT json_valid(body)) AS malformed,
      count(*) FILTER(WHERE snapshot IS NOT NULL) AS materialSnapshots,
      coalesce(sum(length(CAST(snapshot AS BLOB))),0) AS materialSnapshotBytes
      FROM (SELECT body, CASE WHEN json_valid(body) THEN json_extract(body, '$.materialsSnapshot') END AS snapshot
            FROM documents)`);
    const orders = one(`SELECT count(*) AS rows, count(signature_file) AS signedFiles,
      coalesce(sum(length(signature_file)),0) AS signedBytes, count(video_url) AS videoLinks
      FROM payment_orders`);
    const chatVideo=db.prepare("SELECT 1 FROM pragma_table_info('order_video_uploads') WHERE name='published_at'").get();
    const videos = one(`WITH uploads AS (
        SELECT (p.video_upload_id IS v.id${chatVideo?' OR v.published_at IS NOT NULL':''}) AS published, v.created_at,
          coalesce((SELECT sum(length(c.bytes)) FROM order_video_chunks c WHERE c.upload_id=v.id),0) AS stored
        FROM order_video_uploads v LEFT JOIN payment_orders p ON p.id=v.order_id)
      SELECT count(*) AS uploads, coalesce(sum(stored),0) AS storedBytes,
        count(*) FILTER(WHERE published) AS published,
        coalesce(sum(stored) FILTER(WHERE published),0) AS publishedBytes,
        count(*) FILTER(WHERE NOT published AND created_at<=?) AS unfinishedAtLimit
      FROM uploads`, now - limits.unfinishedVideoHours * hour);
    const configured=one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='retention_policies'")
      ? one('SELECT version,policy FROM retention_policies ORDER BY version DESC LIMIT 1'):null;
    const policy=configured?JSON.parse(configured.policy):defaultPolicy;
    const inventory=migrationBackups(backups,policy.backupDays,now);
    const preview=one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='consultation_notifications'")
      ? {version:configured?.version??0,policy,asOf:now,backupsAvailable:inventory.backupsAvailable,
          rows:[...retentionPreview(one,policy,now),inventory.row]}
      : {status:'not_in_schema'};
    const report = {preview,
      mode: 'report_only', accounts: { retention: unspecified, ...accounts },
      materials: { retention: unspecified, ...materials }, documents: { retention: unspecified, ...documents },
      orders: { retention: unspecified, ...orders },
      videos: { publishedRetention: unspecified, unfinishedHours: limits.unfinishedVideoHours, ...videos },
      analytics: analytics(db, now),
    };
    db.exec('ROLLBACK');
    return { ...report, backups: backupInventory(backups, now) };
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (![2, 4].includes(args.length) || args[0] !== '--snapshot' || !args[1] ||
      (args.length === 4 && (args[2] !== '--backups' || !args[3]))) {
    console.error('Usage: node scripts/retention-report.mjs --snapshot <copy.sqlite> [--backups <directory>]');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(retentionReport(args[1], args[3]), null, 2));
    } catch {
      console.error('Criterion: retention report unavailable. Check standalone backup, schema and access.');
      process.exitCode = 1;
    }
  }
}
