import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { databaseFailure } from '../lib/diagnostic-storage.mjs';
import { startBackupSchedule } from './backup-schedule.mjs';
import { backupBeforeMigration } from './backup-before-migration.mjs';
import { startStorageMonitor } from '../lib/storage-monitor.mjs';
import { getDatabase } from '../db/sqlite.mjs';
import { diagnostic, safeErrorCode, storageSnapshot, integrationConfiguration } from '../lib/diagnostics.mjs';
import { flushMetrikaPurchases } from '../lib/metrika-purchases.mjs';
import {startMetrikaPayments,forgetExpiredGoalIds} from '../lib/metrika-payments.mjs';

// Schedule the next batch after this one settles, including after a transport failure.
function startPurchaseReporting(productionAnalytics) {
  async function run() {
    try {
      const result = await flushMetrikaPurchases({ db: getDatabase(), token: productionAnalytics ? process.env.METRIKA_MEASUREMENT_TOKEN : undefined });
      if (result.sent || result.retried || result.dropped) {
        diagnostic('metrika.purchases_batch', result, result.retried || result.dropped ? 'warn' : 'info');
      }
    } catch {
      diagnostic('metrika.purchases_worker_failed', {}, 'error');
    } finally {
      setTimeout(run, 15_000).unref();
    }
  }
  void run();
}

let phase = 'configuration';
try {
  const url = new URL(process.env.AUTH_PUBLIC_URL || '');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw new Error('Invalid AUTH_PUBLIC_URL');
  }
  integrationConfiguration();
  const configuredPath = process.env.DATABASE_PATH || (process.env.NODE_ENV === 'production' ? '' : 'work/criterion.sqlite');
  const beforeOpen = configuredPath ? storageSnapshot(configuredPath, 'before_open') : null;
  process.env.MIGRATIONS_DIR ||= resolve('drizzle');
  phase = 'backup_before_migrations';
  if (configuredPath && await backupBeforeMigration(configuredPath, process.env.MIGRATIONS_DIR)) {
    console.log('Criterion: pre-migration database backup verified.');
  }
  phase = 'database_open_and_migrations';
  const database = getDatabase();
  try {
    const actual = database.prepare('PRAGMA database_list').all().results.find(row => row.name === 'main');
    const queryOk = database.prepare('SELECT 1 AS ready').first().ready === 1;
    const journalMode = database.prepare('PRAGMA journal_mode').first().journal_mode;
    diagnostic('database.ready', { databasePath: actual.file, existedBeforeOpen: beforeOpen?.database.exists ?? null, queryOk, migrationsOk: true, journalMode });
    storageSnapshot(actual.file, 'after_open');
    // A restart or a restore must not revive expired analytics identifiers.
    // These passes are local even if a production token is present.
    forgetExpiredGoalIds(database);
    await flushMetrikaPurchases({db:database,token:undefined});
    startStorageMonitor(actual.file);
    startBackupSchedule(actual.file);
  } finally {
    database.close();
    delete globalThis[Symbol.for('criterion.sqlite.connection')];
  }
  console.log('Criterion: database migrations ready.');
  phase = 'site_start';
  diagnostic('site.starting');
  await import(pathToFileURL(resolve(process.argv[2] || '.next/standalone/server.js')).href);
  startPurchaseReporting(url.origin === 'https://criterion.andreyvitko.com');
  startMetrikaPayments(getDatabase);
} catch (error) {
  const databaseCode = ['database_open_and_migrations', 'backup_before_migrations'].includes(phase)
    ? databaseFailure(error)?.errorCode : undefined;
  diagnostic('startup.failed', { phase, errorCode: databaseCode || safeErrorCode(error) }, 'error');
  console.error('Criterion: site startup failed. Check AUTH_PUBLIC_URL, database permissions and migration files.');
  process.exitCode = 1;
}
