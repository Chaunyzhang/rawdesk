import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { RemoteDeliveryLink } from '@rawdesk/contracts/collaboration';
import { company, samples } from './samples.js';

const migrations = new URL('../../../../sqlite-store/migrations/', import.meta.url);

it('upgrades a populated v13 company, preserves the original order and approval, and joins the same remote attempt to its evidence', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const migrate = (file: string) => db.exec(readFileSync(new URL(file, migrations), 'utf8'));
    for (const file of readdirSync(migrations).filter(f => /^\d+-/.test(f) && f < '014-').sort()) migrate(file);
    db.prepare('INSERT INTO company_state(singleton,device_id,instance_id,company_id) VALUES(1,?,?,?)')
      .run(company.deviceId, company.instanceId, company.companyId);
    const insert = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
    const put = (domain: string, id: string, value: object, at: number) => insert.run(domain, id, JSON.stringify(value), at);
    const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?');
    const local = samples.localOpen;
    const round = { ...local.permit.binding.round, roundId: 'round-old', attemptId: 'attempt-old' };
    const mail = { role: round.role, conversationId: 'role-chat', messageId: 'mail-1' };
    const order = { assignmentId: 'order-1', dispatchCommandId: 'dispatch-1', origin: mail, businessId: 'books', workspace: local.workspace };
    const actionId = 'action-old', itemId = 'item-old', approvalId = 'approval-old';
    const binding = { actionId, execution: local.header.receiver, mailbox: { ...mail, messageId: 'approval-letter' },
      businessId: 'books', operation: 'publish', target: { kind: 'object', objectId: 'draft', version: 'v1' },
      originalAction: { sourceId: 'source-1', commandId: 'action-cmd', round, holder: local.header.sender,
        causeId: 'mail-1', settingsVersion: 'settings-4', originalRef: 'original-1' },
      request: { kind: 'session', connectionId: 'session-link', requestId: 'call-old' },
      parameterDigest: 'e'.repeat(64), grantVersion: 2, ruleVersion: 1, expiresAtMs: 100 };
    const action = { binding, bindingDigest: createHash('sha256').update(canonicalJson(binding)).digest('hex'), coverage: [] };
    const item = { itemId, kind: 'approval', visibility: 'business', businessId: 'books', sourceRole: round.role,
      conversationId: mail.conversationId, sourceId: actionId, body: 'Publish this draft?', status: 'open', createdAtMs: 8 };
    const approval = { approvalId, actionId, itemId, state: 'pending' };
    put('assignments.assignment', order.assignmentId, order, 7);
    put('approvals.action', actionId, action, 8);
    put('owner-inbox.item', itemId, item, 8);
    put('approvals.approval', approvalId, approval, 8);

    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(13);
    const minimum = db.prepare('SELECT minimum_engine_version FROM company_state').get();
    db.exec('BEGIN IMMEDIATE');
    migrate('014-remote-execution.sql');
    db.exec('COMMIT');
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
    expect(db.prepare('SELECT minimum_engine_version FROM company_state').get()).toEqual(minimum);
    for (const [domain, id, value] of [
      ['assignments.assignment', order.assignmentId, order], ['approvals.action', actionId, action],
      ['approvals.approval', approvalId, approval], ['owner-inbox.item', itemId, item],
    ] as const) expect(row.get(domain, id)?.value_json).toBe(JSON.stringify(value));

    // An old writer can still use the original approval and append a local delivery.
    db.prepare("UPDATE current_rows SET version=2,value_json=json_set(value_json,'$.state','expired'),commit_sequence=9 WHERE domain='approvals.approval' AND id=?")
      .run(approvalId);
    const delivery = { assignmentId: order.assignmentId, deliveryId: 'delivery-1', commandId: 'deliver-1',
      mail: { ...mail, messageId: 'delivery-letter' }, sender: { role: round.role, occupancyGeneration: 4 },
      initiator: { ...company, kind: 'owner', subjectId: 'owner' }, artifacts: [] };
    put('assignments.delivery', delivery.deliveryId, delivery, 10);
    expect(JSON.parse(String(row.get('approvals.approval', approvalId)?.value_json))).toEqual({ ...approval, state: 'expired' });
    expect(row.get('assignments.delivery', delivery.deliveryId)?.value_json).toBe(JSON.stringify(delivery));

    const { launch } = samples.remoteOpen;
    const source = { origin: samples.segment.origin, originalRequestId: 'deliver-remote', consumptionId: launch.permit.consumptionId };
    const link: RemoteDeliveryLink = { remoteSource: source, assignmentId: order.assignmentId, deliveryId: 'delivery-remote' };
    put('execution.remoteLaunch', source.origin.round.attemptId, launch, 11);
    put('artifacts.remoteSegment', 'segment-3', samples.segment, 12);
    put('artifacts.remoteArchive', 'archive-raw', samples.archiveAck, 13);
    put('assignments.delivery', link.deliveryId, { ...delivery, deliveryId: link.deliveryId, commandId: source.originalRequestId,
      sender: { role: source.origin.round.role, occupancyGeneration: 4, round: source.origin.round },
      initiator: { ...company, kind: 'role', subjectId: source.origin.round.role.roleId },
      mail: { ...mail, messageId: 'remote-letter' } }, 14);
    put('assignments.remoteDelivery', link.deliveryId, link, 14);
    expect(() => put('execution.remoteLaunch', 'another', launch, 15)).toThrow(/UNIQUE/);
    expect(() => put('artifacts.remoteSegment', 'duplicate', samples.segment, 15)).toThrow(/UNIQUE/);
    expect(() => put('artifacts.remoteArchive', 'duplicate', samples.archiveAck, 15)).toThrow(/UNIQUE/);
    const evidence = db.prepare(`SELECT a.value_json ->> '$.contiguousThrough' AS archived,
      l.value_json ->> '$.permit.consumptionId' AS consumption, d.value_json ->> '$.mail.messageId' AS message
      FROM current_rows l JOIN current_rows a ON a.domain='artifacts.remoteArchive' AND a.value_json ->> '$.origin.round.attemptId'=l.id
      JOIN current_rows r ON r.domain='assignments.remoteDelivery' AND r.value_json ->> '$.remoteSource.origin.round.attemptId'=l.id
        AND r.value_json ->> '$.remoteSource.consumptionId'=l.value_json ->> '$.permit.consumptionId'
      JOIN current_rows d ON d.domain='assignments.delivery' AND d.id=r.value_json ->> '$.deliveryId'
      WHERE l.domain='execution.remoteLaunch' AND l.id=? AND r.value_json ->> '$.assignmentId'=?`);
    expect(evidence.all('attempt-8', 'order-1')).toEqual([{ archived: 1, consumption: 'usage-8', message: 'remote-letter' }]);
  } finally { db.close(); }
});
