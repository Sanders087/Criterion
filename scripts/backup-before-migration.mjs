import { DatabaseSync, backup } from 'node:sqlite';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pendingMigrations } from '../db/sqlite.mjs';

// Keep a consistent, private copy of existing data before applying new SQL.
export async function backupBeforeMigration(path, migrationsDir) {
  const file = lstatSync(path, {throwIfNoEntry: false});
  if (!file) return null;
  if (!file.isFile()) throw new Error('Expected a regular database file');
  const source = new DatabaseSync(path, {readOnly: true});
  try {
    const tracked = source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='_criterion_migrations'").get();
    if (!tracked) {
      if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) return null;
      throw new Error('Existing database has no migration history');
    }
    if (!pendingMigrations(source, migrationsDir).length) return null;
    const folder = join(dirname(path), 'backups');
    mkdirSync(folder, {recursive: true, mode: 0o700});
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== process.geteuid() || (stat.mode & 0o077)))) {
      throw new Error('A private backup directory is required');
    }
    const directory = mkdtempSync(join(folder, 'before-migration-'));
    const temporary = join(directory, 'pending.sqlite');
    const target = join(directory, 'criterion.sqlite');
    try {
      await backup(source, temporary);
      chmodSync(temporary, 0o600);
      const check = new DatabaseSync(temporary);
      try {
        check.exec('PRAGMA journal_mode=DELETE');
        const integrity = check.prepare('PRAGMA integrity_check').all();
        if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' || check.prepare('PRAGMA foreign_key_check').get()) {
          throw new Error('Backup verification failed');
        }
      } finally { check.close(); }
      renameSync(temporary, target);
      return target;
    } catch (error) {
      rmSync(directory, {recursive: true, force: true});
      throw error;
    }
  } finally { source.close(); }
}
