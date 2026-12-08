import type { OriginalSource } from '@rawdesk/contracts/round';
import type { SourceKey } from '@rawdesk/memory/originals';
import { finalRoundSource, letterSource } from '../memory/consume-final.js';
import type { DatabaseSync } from 'node:sqlite';
import { readExecutionScope, type WorldAddress } from '@rawdesk/contracts/base';

// Dispatch and delivery letters are indexed under their work records' original IDs.
export function messageSource(db: DatabaseSync, world: WorldAddress, messageId: string) {
  const source = letterSource(db, world, messageId);
  if (!source) throw new Error('Missing source message ' + messageId);
  return source;
}

// The terminal event is the collection checkpoint for both the vendor fact and the reply.
// Both were committed together. Earlier builds collected legacy replies from a mail row.
export function roundReplyEntry(db: DatabaseSync, world: WorldAddress, sourceId: string) {
  const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND id=?
    AND value_json ->> '$.kind'='reply'`).get(sourceId);
  if (!row) return;
  const { kind, body, conversationId, occurredAtMs, replyTo, ...source } = JSON.parse(String(row.value_json)) as
    OriginalSource & { kind: 'reply'; body: string; conversationId: string; occurredAtMs: number; replyTo?: SourceKey };
  return finalRoundSource(kind, source, { ...readExecutionScope(world.worldId, source), body, conversationId, occurredAtMs,
    author: { ...world, kind: 'role', subjectId: source.round.role.roleId } }, replyTo);
}
