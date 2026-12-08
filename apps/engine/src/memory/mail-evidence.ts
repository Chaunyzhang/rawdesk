import type { DatabaseSync } from 'node:sqlite';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { Message, RecordSourceRef, RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment } from '@rawdesk/contracts/work';
import { sameWorld } from '@rawdesk/conversations/members';
import { originalId } from '@rawdesk/memory/originals';
import { missingSourceError, originalOwnership, type FinalEvidence } from './consume-final.js';

type PendingPayload = {
  occurredAtMs?: number;
  role?: RoleAddress;
  round?: RoundRef;
  settingsVersion?: string;
  replyTo?: RecordSourceRef;
};

export function mailEvidence(db: DatabaseSync, worldId: string): FinalEvidence['mail'] {
  const get = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
  function row<T>(domain: string, id: string): T | undefined {
    const value = get.get(domain, id);
    return value && JSON.parse(String(value.value_json));
  }
  const state = db.prepare('SELECT device_id, instance_id, world_id FROM world_state').get() as
    { device_id?: unknown; instance_id?: unknown; world_id?: unknown } | undefined;
  const localWorld: WorldAddress = {
    deviceId: state ? String(state.device_id) : '',
    instanceId: state ? String(state.instance_id) : '',
    worldId: state ? String(state.world_id) : worldId,
  };
  const deliveryOf = db.prepare(`SELECT id FROM current_rows WHERE domain='assignments.delivery'
    AND json_extract(value_json,'$.mail.messageId')=?`);
  const mappedStmt = db.prepare(`SELECT holder_device_id, holder_instance_id, source_id, record_id,
    role_id, occurred_at_ms, scope, scope_id, world_id
    FROM memory_message_map WHERE message_id=?`);
  const pendingStmt = db.prepare(`SELECT holder_device_id, holder_instance_id, role_id, scope, scope_id, world_id, payload_json
    FROM memory_pending_sources WHERE message_id=? AND category IN ('message','assignment','delivery','correction') LIMIT 1`);
  const originalStmt = db.prepare(`SELECT value_json FROM current_rows WHERE domain='memory.original' AND id=?`);

  return (id, sequence) => {
    const mail = row<Message>('conversations.message', id);
    if (!mail || mail.commitSequence !== sequence) {
      throw missingSourceError('Missing committed mail: ' + id, { domain: 'conversations.message', id });
    }
    const reply = row<OriginalSource & { occurredAtMs: number; role?: RoleAddress; replyTo?: RecordSourceRef }>('execution.mailSource', id);
    const correction = row<Correction>('conversations.correction', id)?.originalAction;
    const mapped = mappedStmt.get(id) as {
      holder_device_id?: unknown; holder_instance_id?: unknown; record_id?: unknown; role_id?: unknown; occurred_at_ms?: unknown;
    } | undefined;
    const pending = pendingStmt.get(id) as { payload_json?: unknown } | undefined;
    let payload: PendingPayload | undefined;
    if (pending && typeof pending.payload_json === 'string') {
      try { payload = JSON.parse(pending.payload_json) as PendingPayload; } catch { /* ignore */ }
    }
    const existingRec = mapped?.record_id
      ? (() => {
          const r = originalStmt.get(String(mapped.record_id));
          return r && JSON.parse(String(r.value_json)) as OriginalRecord;
        })()
      : undefined;

    const occurredAtMs = reply?.occurredAtMs ?? payload?.occurredAtMs ??
      (mapped?.occurred_at_ms !== undefined ? Number(mapped.occurred_at_ms) : undefined) ??
      existingRec?.occurredAtMs;
    if (occurredAtMs === undefined) {
      throw missingSourceError('Missing original mail time: ' + id, { domain: 'conversations.message', id });
    }

    const actionOrigin = mail.causeKind === 'action' && mail.causeId && !mail.recipients.length
      ? (() => {
          const action = row<ManagedAction>('approvals.action', mail.causeId);
          return action?.binding.mailbox.conversationId === mail.conversationId ? action.binding.originalAction : undefined;
        })()
      : undefined;
    const source = correction ?? actionOrigin ?? reply;
    const localRecipient = mail.recipients.find(r => sameWorld(r, localWorld));
    const role: RoleAddress | undefined = source?.round.role
      ?? payload?.role
      ?? existingRec?.role
      ?? (mapped?.role_id ? { ...localWorld, roleId: String(mapped.role_id) } : undefined)
      ?? (mail.sender.kind === 'role' && sameWorld(mail.sender, localWorld)
        ? { ...localWorld, roleId: mail.sender.subjectId }
        : localRecipient);

    let replyTo = reply?.replyTo ?? payload?.replyTo;
    if (!replyTo && mail.causeKind === 'message' && mail.causeId) {
      const originMapped = mappedStmt.get(mail.causeId) as {
        holder_device_id?: unknown; holder_instance_id?: unknown; source_id?: unknown; record_id?: unknown;
      } | undefined;
      if (originMapped && 'source_id' in originMapped) {
        const target = {
          holder: { deviceId: String(originMapped.holder_device_id), instanceId: String(originMapped.holder_instance_id) },
          sourceId: String(originMapped.source_id),
        };
        replyTo = { ...target, ...(originMapped.record_id ? { recordId: String(originMapped.record_id) } : {}) };
      } else {
        const original = row<Message>('conversations.message', mail.causeId);
        if (original) {
          const assignment = original.causeKind === 'assignment' && original.causeId
            ? row<Assignment>('assignments.assignment', original.causeId) : undefined;
          const delivery = original.causeKind === 'assignment' && deliveryOf.get(original.messageId);
          const sourceId = assignment?.origin.messageId === original.messageId ? assignment.assignmentId :
            delivery ? String(delivery.id) : original.messageId;
          const holderRef = role ?? localWorld;
          const target = { holder: { deviceId: holderRef.deviceId, instanceId: holderRef.instanceId }, sourceId };
          replyTo = { ...target };
        }
      }
    }
    const round = source?.round ?? payload?.round ?? existingRec?.round;
    const settingsVersion = source?.settingsVersion ?? payload?.settingsVersion ?? existingRec?.settingsVersion;
    return {
      ...originalOwnership(worldId, mail),
      occurredAtMs,
      ...(role && { role }),
      ...(round && settingsVersion !== undefined && { round, settingsVersion }),
      ...(replyTo && { replyTo }),
    };
  };
}
