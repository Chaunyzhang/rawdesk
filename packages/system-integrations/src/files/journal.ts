import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { FileIdentity, WorkspaceFileContents, WorkspaceFileVersion, WorkspaceLocation, WorkspaceWriteReceipt } from '@rawdesk/contracts/work';
import { conflict } from './guard.js';

export const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

export interface Intent {
  parameterDigest: string;
  location: WorkspaceLocation;
  parent: FileIdentity;
  current?: WorkspaceFileVersion;
  proposed: WorkspaceFileVersion;
  targetParent: FileIdentity;
  name: string;
  publishedCreate?: boolean;
  displaced?: WorkspaceFileVersion;
  displacedDuringRestore?: WorkspaceFileVersion;
  stage: string;
  stageOnTarget: boolean;
}

// This is the holder's local action evidence and immutable file content.
// It contains no world state. SQLite commits serialize command claims
// across callers and publish both conflict references in a single receipt.
export class FileJournal {
  private db: DatabaseSync;
  private versions: DatabaseSync;
  constructor(directory: string, skipSync = false) {
    const durability = skipSync ? 'PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY;' : 'PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;';
    this.db = new DatabaseSync(join(directory, 'actions.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=5000; ${durability}
      CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY, intent TEXT NOT NULL, receipt TEXT);
      CREATE TABLE IF NOT EXISTS staging(volume TEXT, directory TEXT, name TEXT, PRIMARY KEY(volume,directory,name));`);
    this.versions = new DatabaseSync(join(directory, 'versions.sqlite'));
    this.versions.exec(`PRAGMA busy_timeout=5000; ${durability}
      CREATE TABLE IF NOT EXISTS contents(digest TEXT PRIMARY KEY, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS revisions(version INTEGER PRIMARY KEY, location TEXT NOT NULL,
        identity TEXT NOT NULL, parent TEXT NOT NULL, digest TEXT NOT NULL, stamp TEXT NOT NULL, UNIQUE(location, identity, parent, digest, stamp));`);
  }
  reserveStage(parent: FileIdentity, name: string) {
    this.db.prepare('INSERT INTO staging VALUES (?,?,?)').run(parent.volumeId, parent.fileId, name);
  }
  hidesStage(parent: FileIdentity, name: string) {
    return !!this.db.prepare('SELECT 1 FROM staging WHERE volume=? AND directory=? AND name=?').get(parent.volumeId, parent.fileId, name);
  }
  freeStage(parent: FileIdentity, name: string) {
    this.db.prepare('DELETE FROM staging WHERE volume=? AND directory=? AND name=?').run(parent.volumeId, parent.fileId, name);
  }
  snapshot(location: WorkspaceLocation, id: FileIdentity, parent: FileIdentity, bytes: Buffer, stamp: bigint): WorkspaceFileVersion {
    const hash = digest(bytes);
    const args = [canonicalJson(location), canonicalJson(id), canonicalJson(parent), hash, String(stamp)];
    this.versions.prepare('INSERT OR IGNORE INTO contents VALUES (?,?)').run(hash, bytes);
    this.versions.prepare('INSERT OR IGNORE INTO revisions(location,identity,parent,digest,stamp) VALUES (?,?,?,?,?)').run(...args);
    const row = this.versions.prepare('SELECT version FROM revisions WHERE location=? AND identity=? AND parent=? AND digest=? AND stamp=?').get(...args)!;
    return { location, identity: id, version: Number(row.version), digest: hash };
  }
  watermark() {
    return Number(this.versions.prepare('SELECT COALESCE(MAX(version), 0) AS watermark FROM revisions').get()!.watermark);
  }
  sameObservation(a: WorkspaceFileVersion, b: WorkspaceFileVersion) {
    const stamp = this.versions.prepare('SELECT stamp FROM revisions WHERE version=?');
    return isDeepStrictEqual(a.identity, b.identity) && a.digest === b.digest &&
      stamp.get(a.version)?.stamp === stamp.get(b.version)?.stamp;
  }
  read(revision: WorkspaceFileVersion): WorkspaceFileContents {
    const row = this.versions.prepare(`SELECT parent,bytes FROM revisions JOIN contents USING(digest)
      WHERE version=? AND location=? AND identity=? AND digest=?`).get(revision.version, canonicalJson(revision.location),
      canonicalJson(revision.identity), revision.digest);
    if (!row) conflict();
    return { revision, parent: JSON.parse(String(row.parent)), bytesBase64: Buffer.from(row.bytes as Uint8Array).toString('base64') };
  }
  get(id: string): { intent: Intent; receipt?: WorkspaceWriteReceipt } | undefined {
    const row = this.db.prepare('SELECT intent,receipt FROM actions WHERE id=?').get(id);
    if (row) return { intent: JSON.parse(String(row.intent)), ...(row.receipt ? { receipt: JSON.parse(String(row.receipt)) } : {}) };
  }
  claim(id: string, intent: Intent, receipt?: WorkspaceWriteReceipt) {
    return this.db.prepare('INSERT OR IGNORE INTO actions(id,intent,receipt) VALUES (?,?,?)').run(id, JSON.stringify(intent), receipt ? JSON.stringify(receipt) : null).changes === 1;
  }
  discardUnpublished(id: string) {
    this.db.prepare('DELETE FROM actions WHERE id=? AND receipt IS NULL').run(id);
  }
  updateIntent(id: string, intent: Intent) {
    this.db.prepare('UPDATE actions SET intent=? WHERE id=?').run(JSON.stringify(intent), id);
  }
  finish(id: string, receipt: WorkspaceWriteReceipt) {
    this.db.prepare('UPDATE actions SET receipt=? WHERE id=? AND receipt IS NULL').run(JSON.stringify(receipt), id);
    return this.get(id)!.receipt!;
  }
  close() {
    if (this.db.isOpen) this.db.close();
    if (this.versions.isOpen) this.versions.close();
  }
}
