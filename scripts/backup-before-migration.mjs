import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Keep a consistent, private copy of the existing schema before applying new SQL.
// Failure stops startup; a new empty installation does not need a backup.
export async function backupBeforeMigration(path, migrationsDir) {
  if (!existsSync(path)) return null;
  if (lstatSync(path).isSymbolicLink()) throw new Error('Database symlinks are not supported');
  const source = new DatabaseSync(path, { readOnly:true });
  try {
    const tracked = source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_criterion_migrations'").get();
    if (!tracked) throw new Error('Existing database has no migration history');
    const applied = new Set(source.prepare('SELECT name FROM _criterion_migrations').all().map(row => row.name));
    const pending = readdirSync(migrationsDir).filter(name => /^\d+_[\w-]+\.sql$/.test(name) && !applied.has(name));
    if (!pending.length) return null;
    const folder = join(dirname(path),'backups');
    mkdirSync(folder,{recursive:true,mode:0o700});
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077)))
      throw new Error('A private backup directory is required');
    const target = join(mkdtempSync(join(folder,'before-migration-')),'criterion.sqlite');
    await backup(source,target);
    chmodSync(target,0o600);
    const check = new DatabaseSync(target);
    try {
      check.exec('PRAGMA journal_mode=DELETE');
      if (check.prepare('PRAGMA integrity_check').all().some(row => row.integrity_check !== 'ok') || check.prepare('PRAGMA foreign_key_check').get())
        throw new Error('Backup verification failed');
    } finally { check.close(); }
    return target;
  } finally { source.close(); }
}
