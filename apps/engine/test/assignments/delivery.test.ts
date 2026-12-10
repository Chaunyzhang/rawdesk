import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it, vi } from 'vitest';
import { localFailure } from '@rawdesk/device-transport/local';
import { business, editor, fixture, owner, host, shop } from '../stage-2/task-4/fixture.js';
import { world, opened, deliveryCommands, peer, setExecutionTrust } from '../stage-3/task-21/fixture.js';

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

it('rechecks the pairing after the host effect and before writing the return letter', async () => {
  const f = fixture();
  try {
    const { caller, assignmentId, round } = opened(f);
    const commit = 'b'.repeat(40), commandId = 'return';
    const { run } = deliveryCommands(f, '', async () => {
      setExecutionTrust(f, peer, false);
      const path = createHash('sha256').update(canonicalJson([world, assignmentId, round.attemptId, commandId])).digest('hex');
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
