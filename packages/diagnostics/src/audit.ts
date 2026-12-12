import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanFields, digest } from './fields.js';

// The protected local audit record. Rows can be added and read; a trigger refuses
// every update and delete, as the world database does for owner evidence, and a
// hash chain makes any change made around SQLite visible on read.
export const auditKinds = ['owner', 'signedBuild', 'credentialInjection', 'destruction', 'deviceTrust'] as const;
export type AuditKind = typeof auditKinds[number];
export const actorKinds = ['owner', 'role', 'device', 'system', 'updater', 'plugin'] as const;
export type ActorKind = typeof actorKinds[number];

export interface AuditEntry {
  auditId: string;
  atMs: number;
  kind: AuditKind;
  actorKind: ActorKind;
  actorRef?: string | undefined;
  targetRef: string;
  operation: string;
  // Where the authority came from: a control id, a grant decision, a build signature.
  authorization?: string | undefined;
  result: string;
  ruleVersion?: number | undefined;
  commandId?: string | undefined;
  // Destruction receipts carry a random scope and a generation, never what was removed.
  scope?: string | undefined;
  generation?: number | undefined;
}

const schema = `
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id TEXT NOT NULL UNIQUE,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_ref TEXT,
  target_ref TEXT NOT NULL,
  operation TEXT NOT NULL,
  authorization TEXT,
  result TEXT NOT NULL,
  rule_version INTEGER,
  command_id TEXT,
  scope TEXT,
  generation INTEGER,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_time ON audit(at_ms);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_owner_not_plugin BEFORE INSERT ON audit WHEN NEW.kind = 'owner' AND NEW.actor_kind = 'plugin'
  BEGIN SELECT RAISE(ABORT, 'plugins cannot write owner audit'); END;
`;

const databases = new Map<string, DatabaseSync>();
function open(root: string) {
  let db = databases.get(root);
  if (db) return db;
  const dir = join(root, 'audit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  db = new DatabaseSync(join(dir, 'audit.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;');
  db.exec(schema);
  databases.set(root, db);
  return db;
}

export function closeAuditForTest() { for (const db of databases.values()) db.close(); databases.clear(); auditRoot = undefined; }

const ref = (value: string | undefined) => value === undefined ? null : cleanFields({ callId: value }).callId ?? digest(value);
const word = (value: string | undefined) => value === undefined ? null : cleanFields({ result: value }).result ?? digest(value);

export function appendAudit(root: string, entry: AuditEntry) {
  if (!auditKinds.includes(entry.kind) || !actorKinds.includes(entry.actorKind)) throw new Error('Unknown audit kind');
  if (entry.kind === 'owner' && entry.actorKind === 'plugin') throw new Error('Plugins cannot write owner audit');
  const db = open(root);
  const row = {
    audit_id: ref(entry.auditId)!, at_ms: Math.round(entry.atMs), kind: entry.kind, actor_kind: entry.actorKind, actor_ref: ref(entry.actorRef),
    target_ref: ref(entry.targetRef)!, operation: word(entry.operation)!, authorization: ref(entry.authorization), result: word(entry.result)!,
    rule_version: entry.ruleVersion ?? null, command_id: ref(entry.commandId), scope: ref(entry.scope), generation: entry.generation ?? null,
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get() as { hash?: string } | undefined;
    const prev = previous?.hash ?? '';
    const hash = createHash('sha256').update(prev + JSON.stringify(row)).digest('hex');
    db.prepare(`INSERT OR IGNORE INTO audit (audit_id, at_ms, kind, actor_kind, actor_ref, target_ref, operation, authorization, result,
      rule_version, command_id, scope, generation, prev_hash, hash) VALUES (:audit_id, :at_ms, :kind, :actor_kind, :actor_ref, :target_ref,
      :operation, :authorization, :result, :rule_version, :command_id, :scope, :generation, :prev, :hash)`).run({ ...row, prev, hash });
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

// Producers deep in shared code (the owner check, credential injection) record
// through the root their thread was given. Without one nothing is written.
let auditRoot: string | undefined;
export function setAuditRoot(root: string | undefined) { auditRoot = root; }

// An audit write must not undo the business decision it records, so a failure is
// reported as a fault by the caller's diagnostics and the decision stands.
export function recordAudit(entry: AuditEntry, onError?: (error: unknown) => void) {
  if (!auditRoot) return false;
  try { appendAudit(auditRoot, entry); return true; } catch (error) { onError?.(error); return false; }
}

export interface AuditFilter { since?: number; until?: number; actor?: string; target?: string; kind?: string; limit?: number }

export async function readAudit(root: string, filter: AuditFilter = {}) {
  const db = open(root);
  const rows = db.prepare(`SELECT * FROM audit WHERE at_ms >= ? AND at_ms <= ? ORDER BY seq`).all(filter.since ?? 0, filter.until ?? Number.MAX_SAFE_INTEGER) as Record<string, unknown>[];
  let chain = '';
  const out = [];
  for (const row of db.prepare('SELECT * FROM audit ORDER BY seq').iterate() as Iterable<Record<string, unknown>>) {
    const { seq: _seq, prev_hash, hash, ...fields } = row;
    const expected = createHash('sha256').update(chain + JSON.stringify(fields)).digest('hex');
    if (prev_hash !== chain || hash !== expected) return [{ chainBroken: true, at: row.seq }];
    chain = String(hash);
  }
  for (const row of rows) {
    if (filter.actor && row.actor_ref !== filter.actor && row.actor_kind !== filter.actor) continue;
    if (filter.target && row.target_ref !== filter.target) continue;
    if (filter.kind && row.kind !== filter.kind) continue;
    out.push({ time: new Date(Number(row.at_ms)).toISOString(), kind: row.kind, actorKind: row.actor_kind,
      ...(row.actor_ref !== null && { actor: row.actor_ref }), target: row.target_ref, operation: row.operation,
      ...(row.authorization !== null && { authorization: row.authorization }), result: row.result,
      ...(row.rule_version !== null && { ruleVersion: row.rule_version }), ...(row.command_id !== null && { commandId: row.command_id }),
      ...(row.scope !== null && { scope: row.scope }), ...(row.generation !== null && { generation: row.generation }), auditId: row.audit_id });
  }
  return out.slice(-(filter.limit ?? 200));
}
