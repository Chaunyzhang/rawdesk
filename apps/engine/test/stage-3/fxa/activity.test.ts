import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { trustRef } from '@rawdesk/privacy/device-trust';
import type { ActivitySnapshot } from '@rawdesk/contracts/base';
import { put } from '../../../src/execution/wake.js';
import { readCompanyActivity } from '../../../src/runtime/company-views.js';
import { companyPeerMail } from '../../../src/execution/peer-receive.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { company, fixture, owner } from '../task-21/fixture.js';

it('shows revoked trust when the original address is paired with a different company', () => {
  const f = fixture();
  try {
    const destination = { deviceId: 'b', instanceId: 'b-instance', companyId: 'original' };
    const { index } = companyPeerMail(f.db, company, f.writer, companyCommit(f.writer, company, owner));
    expect(execute(f.writer, { method: 'conversation.send', protocolMajor: 1, commandId: 'letter', target: company,
      params: { destination, message: { conversationId: 'original-desk', messageId: 'letter', body: 'work',
        recipients: [{ ...destination, roleId: 'editor' }] } } }, owner,
    peerSendHandler({ index, route: () => ({ source: company, target: destination, sourceGeneration: 1 }) }))).toMatchObject({ status: 'received' });
    f.write(tx => put(tx, trustRef(destination), { paired: true, decisionId: 'new-pair', connectionGeneration: 2,
      peer: { address: { deviceId: destination.deviceId, instanceId: destination.instanceId }, mode: 'company', companyId: 'different', fingerprint: 'b'.repeat(64) } }));
    const snapshot = readCompanyActivity(f.db, company, { request: { protocolMajor: 1, commandId: 'view', method: 'activity.query', target: company,
      params: {} }, caller: owner, trustedOwner: true }, { connectionGeneration: 1 }) as ActivitySnapshot;
    expect(snapshot.events.find(event => event.commandId === 'letter' && event.kind === 'devices.deliveryChanged')?.data)
      .toMatchObject({ sendStatus: 'queued', waitingReason: 'trustRevoked' });
  } finally { f.db.close(); }
});
