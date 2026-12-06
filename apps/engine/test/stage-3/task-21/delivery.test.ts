import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it, vi } from 'vitest';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import { getValidator as collab } from '@rawdesk/contracts/collaboration/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { business, editor, fixture, owner, host, shop } from '../../stage-2/task-4/fixture.js';
import { company, opened, deliveryCommands, peer, setExecutionTrust } from './fixture.js';

it('keeps unreceived objects out of the mailbox and accepts text and reported test results', async () => {
  const f = fixture();
  try {
    const { caller, assignmentId } = opened(f);
    const unavailable = vi.fn(async () => { throw localFailure('HOST_OFFLINE'); });
    const { run } = deliveryCommands(f, '', unavailable);
    const wire = { protocolMajor: 1, method: 'assignments.deliver', commandId: 'deliver', target: editor,
      params: { assignmentId, messageId: 'return', body: '成果', reported: { commit: 'a'.repeat(40) }, artifacts: [] } };
    expect(await run({ ...wire, commandId: 'missing', params: { ...wire.params, assignmentId: 'absent' } }, owner))
      .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.assignmentId', retry: 'correctInput' } });
    expect(await run(wire, caller)).toMatchObject({ status: 'failed', error: { code: 'HOST_OFFLINE' } });
    expect(unavailable).toHaveBeenCalledTimes(1);
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='assignments.delivery' OR (domain='conversations.message' AND id='return')").all()).toEqual([]);
    expect(await run({ ...wire, commandId: 'text', params: { ...wire.params, reported: { tests: [{ command: 'test', result: 'failed' }] } } }, caller)).toMatchObject({ status: 'applied' });
    expect(await run({ ...wire, commandId: 'local', params: { ...wire.params, messageId: 'local-message' } }, owner)).toMatchObject({ status: 'applied' });
    expect(unavailable).toHaveBeenCalledTimes(1);
  } finally { f.db.close(); }
});

it('accepts previous request shapes and adds a disjoint versioned execution-file variant', () => {
  const envelope = { commandId: 'original', protocolMajor: 1, target: editor };
  const deliver = { assignmentId: 'a', messageId: 'm', body: '完成', artifacts: [] };
  const ref = { holder: host, artifactId: 'file', version: 1, digest: 'b'.repeat(64) };
  const asset = { version: ref, scope: { companyId: 'studio', scope: 'company' } };
  const executionFile = { version: 1, digest: ref.digest, identity: { volumeId: '1', fileId: '2' },
    location: { holder: host, rootId: 'root', relativePath: 'notes.txt' } };
  const register = (params: object) => ({ ...envelope, method: 'artifacts.register', params });
  const local = { assignmentId: 'a', worktreeId: 'tree', file: { ownerDeviceId: 'mac', rootId: 'root', relativePath: 'out' },
    commit: 'a'.repeat(40), tests: [] };
  const oldPeer = { transfer: { asset, uploadId: 'upload', byteLength: 0, chunks: [] } };
  for (const params of [local, oldPeer, { assignmentId: 'a', executionFile }]) expect(getValidator()(register(params))).toBe(true);
  expect(getValidator()(register({ ...local, executionFile }))).toBe(false);
  for (const params of [deliver, { ...deliver, attachments: [asset] }]) {
    expect(work('#/definitions/DeliverParams')(params)).toBe(true);
    expect(collab('#/definitions/VersionedDeliveryParams')({ ...params, stateVersion: 1 })).toBe(true);
  }
  expect(work('#/definitions/DeliverParams')({ ...deliver, attachments: [ref] })).toBe(false);
});

it('rechecks the pairing after the host effect and before writing the return letter', async () => {
  const f = fixture();
  try {
    const { caller, assignmentId, round } = opened(f);
    const commit = 'b'.repeat(40), commandId = 'return';
    const { run } = deliveryCommands(f, '', async () => {
      setExecutionTrust(f, peer, false);
      const path = createHash('sha256').update(canonicalJson([company, assignmentId, round.attemptId, commandId])).digest('hex');
      return { commit, ref: 'refs/heads/rawdesk-delivery/' + path };
    });
    const wire = { protocolMajor: 1, method: 'assignments.deliver', commandId, target: editor,
      params: { assignmentId, messageId: 'return-letter', body: '交货', reported: { commit }, artifacts: [] } };
    expect(await run(wire, caller)).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
    expect(f.db.prepare("SELECT domain FROM current_rows WHERE domain IN ('assignments.delivery','assignments.remoteDelivery') OR (domain='conversations.message' AND id='return-letter')").all()).toEqual([]);
  } finally { f.db.close(); }
});

it('keeps a business-scoped execution permit bound to its own business', async () => {
  const f = fixture();
  try {
    const { caller } = opened(f);
    const offered = f.offer(business('b'), 'second-business', shop);
    if (!('result' in offered)) throw Error('Expected second business assignment');
    const unavailable = vi.fn(async () => { throw Error('Transfer was not authorized'); });
    const { run } = deliveryCommands(f, '', unavailable);
    const wire = { protocolMajor: 1, method: 'assignments.deliver', commandId: 'wrong-business', target: editor,
      params: { assignmentId: (offered.result.assignment as { assignmentId: string }).assignmentId, messageId: 'return',
        body: '成果', artifacts: [], reported: { commit: 'a'.repeat(40) } } };
    expect(await run(wire, caller)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(unavailable).not.toHaveBeenCalled();
  } finally { f.db.close(); }
});
