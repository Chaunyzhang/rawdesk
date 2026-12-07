import type { DatabaseSync } from 'node:sqlite';
import type { Message, WorldAddress } from '@rawdesk/contracts/base';
import type { Correction } from '@rawdesk/contracts/intervention';
import type { MailContext } from '@rawdesk/contracts/original';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { Assignment } from '@rawdesk/contracts/work';
import { originalId } from '@rawdesk/memory/originals';
import { originalOwnership, type FinalEvidence } from './consume-final.js';

export function mailEvidence(db: DatabaseSync, worldId: string): FinalEvidence['mail'] {
  const get = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
  function row<T>(domain: string, id: string): T | undefined {
    const value = get.get(domain, id);
    return value && JSON.parse(String(value.value_json));
  }
  const deliveryOf = db.prepare(`SELECT id FROM current_rows WHERE domain='assignments.delivery'
    AND json_extract(value_json,'$.mail.messageId')=?`);

  return (id, sequence) => {
    const mail = row<Message>('conversations.message', id);
    if (!mail || mail.commitSequence !== sequence) throw new Error('Missing committed mail: ' + id);
    const reply = row<OriginalSource & MailContext>('execution.mailSource', id);
    const correction = row<Correction>('conversations.correction', id)?.originalAction;
    const mailContext = row<MailContext>('execution.mailContext', id);
    const context = reply ?? mailContext;
    if (!context) throw new Error('Missing original mail time: ' + id);
    const source = correction ?? reply;
    const role = source?.round.role ?? context.role;
    if (!role) throw new Error('Missing original mail role: ' + id);

    let replyTo = context.replyTo ?? mailContext?.replyTo;
    if (mail.causeKind === 'message' && mail.causeId) {
      const original = row<Message>('conversations.message', mail.causeId);
      if (original) {
        const assignment = original.causeKind === 'assignment' && original.causeId
          ? row<Assignment>('assignments.assignment', original.causeId) : undefined;
        const delivery = original.causeKind === 'assignment' && deliveryOf.get(original.messageId);
        const sourceId = assignment?.origin.messageId === original.messageId ? assignment.assignmentId :
          delivery ? String(delivery.id) : original.messageId;
        const target = { holder: { deviceId: role.deviceId, instanceId: role.instanceId }, sourceId };
        replyTo = { ...target, ...(replyTo?.recordId === originalId(target) && { recordId: replyTo.recordId }) };
      }
    }
    return { ...originalOwnership(worldId, mail.scope ? mail : context), occurredAtMs: context.occurredAtMs, role,
      ...(source ? { round: source.round, settingsVersion: source.settingsVersion } :
        context.round && { round: context.round, settingsVersion: context.settingsVersion }),
      ...(replyTo && { replyTo }) };
  };
}
