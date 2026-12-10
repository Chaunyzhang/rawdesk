import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import { deliveryCommands, editor, fixture, opened, world } from '../stage-3/task-21/fixture.js';
import { put } from '../../src/execution/wake.js';

it('settles concurrent returns and a restarted delivery against the original budget consumption and one received commit', async () => {
  const f = fixture();
  try {
    const { assignmentId, caller, launch, permit, round } = opened(f);
    const wire = { protocolMajor: 1, method: 'assignments.deliver', commandId: 'worker-return', target: editor,
      params: { assignmentId, messageId: 'original-result', body: '样本甲核对通过。', reported: { commit: 'a'.repeat(40) }, artifacts: [] } };
    const reference = createHash('sha256').update(canonicalJson([world, assignmentId, round.attemptId, wire.commandId])).digest('hex');
    const proof = { ref: 'refs/heads/rawdesk-delivery/' + reference, commit: wire.params.reported.commit };
    const transferStarted = Promise.withResolvers<void>(), transferReply = Promise.withResolvers<typeof proof>();
    const transfer = vi.fn(async () => { transferStarted.resolve(); return transferReply.promise; });
    const commands = deliveryCommands(f, '', transfer);
    const first = commands.run(wire, caller), duplicate = commands.run(wire, caller);
    await transferStarted.promise;
    transferReply.resolve(proof);
    const receipts = await Promise.all([first, duplicate]);
    expect(receipts[0]).toMatchObject({ status: 'applied', result: { assignmentId, commandId: wire.commandId } });
    expect(receipts[1]).toEqual(receipts[0]);
    expect(await deliveryCommands(f, '', transfer).run(wire, caller)).toEqual(receipts[0]);
    expect(transfer).toHaveBeenCalledOnce();
    const read = (domain: string) => f.db.prepare('SELECT commit_sequence AS seq, value_json AS value FROM current_rows WHERE domain=?').all(domain);
    const [returnMail] = f.db.prepare("SELECT commit_sequence AS seq FROM current_rows WHERE domain='conversations.message' AND id=?").all(wire.params.messageId);
    for (const domain of ['assignments.delivery', 'assignments.remoteDelivery', 'artifacts.deliveryReceipt'])
      expect(read(domain)).toMatchObject([{ seq: returnMail!.seq }]);
    expect(JSON.parse(String(read('assignments.remoteDelivery')[0]!.value))).toMatchObject({
      assignmentId, remoteSource: { origin: { round }, consumptionId: permit.consumptionId, originalRequestId: wire.commandId } });
    expect(JSON.parse(String(read('artifacts.deliveryReceipt')[0]!.value))).toMatchObject({ assignmentId, received: proof });
    expect(JSON.parse(String(read('budget.permitUse')[0]!.value))).toMatchObject({ consumptionId: permit.consumptionId, attemptId: round.attemptId });
    expect(read('budget.permitUse')).toHaveLength(1);
    const reservation = f.write(tx => tx.readRow({ domain: 'budget.reservation', id: permit.intentId })!);
    expect(reservation.value).toMatchObject({ permit: launch.permit, state: 'reserved' });
  } finally { f.db.close(); }
});

it('refuses to attribute a return to a different budget consumption on the recorded launch', async () => {
  const f = fixture();
  try {
    const { assignmentId, caller, launch, permit, round } = opened(f);
    f.write(tx => put(tx, { domain: 'execution.remoteLaunch', id: round.attemptId }, {
      ...launch, permit: { ...permit, consumptionId: 'unrelated-charge' } }));
    const ref = createHash('sha256').update(canonicalJson([world, assignmentId, round.attemptId, 'late-return'])).digest('hex');
    const transfer = vi.fn(async () => ({ commit: 'a'.repeat(40), ref: 'refs/heads/rawdesk-delivery/' + ref }));
    const { run } = deliveryCommands(f, '', transfer);
    expect(await run({ protocolMajor: 1, commandId: 'late-return', target: editor, method: 'assignments.deliver',
      params: { assignmentId, messageId: 'return', artifacts: [], body: '验收记录', reported: { commit: 'a'.repeat(40) } } }, caller))
      .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
    expect(transfer).not.toHaveBeenCalled();
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='assignments.delivery'").all()).toEqual([]);
  } finally { f.db.close(); }
});
