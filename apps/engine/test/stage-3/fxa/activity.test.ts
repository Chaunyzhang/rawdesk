import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { trustRef } from '@rawdesk/privacy/device-trust';
import type { ActivitySnapshot } from '@rawdesk/contracts/base';
import { put } from '../../../src/execution/wake.js';
import { readWorldActivity } from '../../../src/runtime/world-views.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { world, fixture, owner } from '../task-21/fixture.js';

it('shows revoked trust when the original address is paired with a different world', () => {
  const f = fixture();
  try {
    const destination = { deviceId: 'b', instanceId: 'b-instance', worldId: 'original' };
    const { index } = worldPeerMail(f.db, world, f.writer, worldCommit(f.writer, world, owner));
    expect(execute(f.writer, { method: 'conversation.send', protocolMajor: 1, commandId: 'letter', target: world,
      params: { destination, message: { conversationId: 'original-desk', messageId: 'letter', body: 'work',
        recipients: [{ ...destination, roleId: 'editor' }] } } }, owner,
    peerSendHandler({ index, route: () => ({ source: world, target: destination, sourceGeneration: 1 }) }))).toMatchObject({ status: 'received' });
    f.write(tx => put(tx, trustRef(destination), { paired: true, decisionId: 'new-pair', connectionGeneration: 2,
      peer: { address: { deviceId: destination.deviceId, instanceId: destination.instanceId }, mode: 'world', worldId: 'different', fingerprint: 'b'.repeat(64) } }));
    const snapshot = readWorldActivity(f.db, world, { request: { protocolMajor: 1, commandId: 'view', method: 'activity.query', target: world,
      params: {} }, caller: owner, trustedOwner: true }, { connectionGeneration: 1 }) as ActivitySnapshot;
    expect(snapshot.events.find(event => event.commandId === 'letter' && event.kind === 'devices.deliveryChanged')?.data)
      .toMatchObject({ sendStatus: 'queued', waitingReason: 'trustRevoked' });
  } finally { f.db.close(); }
});
