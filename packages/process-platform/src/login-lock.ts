import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

// SQLite rollback-mode locks are shared across threads, processes and instance
// roots, and released by the OS on exit. This file never holds account data.
export function loginLock(mode: 'round' | 'switch' | 'settings', directory = process.platform === 'win32' ? tmpdir() : '/tmp') {
  const root = join(directory, 'rawdesk-login-' + (process.getuid?.() ?? 'user'));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const meta = lstatSync(root);
  if (!meta.isDirectory() || process.getuid && (meta.uid !== process.getuid() || meta.mode & 0o077))
    throw Error('Invalid login lock directory');
  const db = new DatabaseSync(join(root, mode === 'settings' ? 'settings.db' : 'agy.db'));
  try {
    db.exec(mode === 'round' ? 'BEGIN; SELECT count(*) FROM sqlite_schema' : 'BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return;
    throw error;
  }
}
