import type { OriginalSource } from '@rawdesk/contracts/round';
import type { SourceKey } from '@rawdesk/memory/originals';
import { finalRoundSource } from '../memory/consume-final.js';
import type { DatabaseSync } from 'node:sqlite';
import { readExecutionScope, type WorldAddress } from '@rawdesk/contracts/base';

// Dispatch and delivery letters are indexed under their work records' original IDs.
export function messageSource(db: DatabaseSync, world: WorldAddress, messageId: string) {
  const mapped = db.prepare(`SELECT holder_device_id, holder_instance_id, source_id FROM memory_message_map WHERE message_id=?`)
    .get(messageId);
  if (mapped) {
    return {
      holder: { deviceId: String(mapped.holder_device_id), instanceId: String(mapped.holder_instance_id) },
      sourceId: String(mapped.source_id),
    };
  }
  const pending = db.prepare(`SELECT holder_device_id, holder_instance_id, source_id FROM memory_pending_sources
    WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`).get(messageId);
  if (pending) {
    return {
      holder: { deviceId: String(pending.holder_device_id), instanceId: String(pending.holder_instance_id) },
      sourceId: String(pending.source_id),
    };
  }
  const mail = db.prepare(`SELECT value_json ->> '$.causeKind' AS kind,value_json ->> '$.causeId' AS cause_id
    FROM current_rows WHERE domain='conversations.message' AND id=?`).get(messageId);
  if (!mail) throw new Error('Missing source message ' + messageId);
  let sourceId = messageId;
  if (mail.kind === 'assignment' && mail.cause_id) {
    const assignment = db.prepare(`SELECT id FROM current_rows WHERE domain='assignments.assignment' AND id=?
      AND value_json ->> '$.origin.messageId'=?`).get(mail.cause_id, messageId);
    const work = assignment ?? db.prepare(`SELECT id FROM current_rows WHERE domain='assignments.delivery'
      AND value_json ->> '$.mail.messageId'=?`).get(messageId);
    if (work) sourceId = String(work.id);
  }
  return { holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId };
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
