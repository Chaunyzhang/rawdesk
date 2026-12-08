import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AssignmentView } from '@rawdesk/contracts/work';
import type { ConversationSnapshot } from '@rawdesk/contracts/base';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { business, ceo, fixture, office, owner, world } from '../../stage-2/task-4/fixture.js';

for (const hint of [undefined, 'owner/ceo']) {
  const name = hint === undefined ? 'U19a PM reads the default dispatch body by its original assignment ID'
    : 'the legacy owner chat hint returns the actual dispatch conversation';
  it(name, () => {
    const f = fixture();
    try {
      const pm = { ...world, roleId: 'studio-pm' };
      f.write(tx => f.configure(tx, pm, business('b'), 'PM', 1));
      const actor = (subjectId: string) => ({ ...owner, principal: 'role' as const, subjectId });
      const body = '请 PM 核对需求并安排执行。';
      const request = { protocolMajor: 1, commandId: 'raw-dispatch', method: 'assignments.dispatch', target: ceo,
        params: { offeredTo: pm, messageId: 'offer', body, workspace: office, ...(hint && { conversationId: hint }) } };
      const send = () => execute(f.writer, request, actor(ceo.roleId), f.assignments['assignments.dispatch']);
      const receipt = send();
      if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
      const { assignment } = receipt.result as AssignmentView;
      const chat = 'direct/["ceo","studio-pm"]';
      expect(assignment).toMatchObject({ scope: 'world', worldId: world.worldId, offeredTo: pm,
        origin: { role: ceo, messageId: 'offer', conversationId: chat } });
      expect(send()).toEqual(receipt);
      const page = f.write(tx => readWorldView(f.db, tx, { caller: actor(pm.roleId), trustedOwner: false,
        request: { protocolMajor: 1, commandId: 'pm-inbox', method: 'conversation.read', target: pm, params: {} } })) as ConversationSnapshot;
      const offers = page.entries.filter(e => e.kind === 'message' && e.value.causeId === assignment.assignmentId);
      expect(offers.map(e => e.value)).toEqual([expect.objectContaining({
        body, commandId: receipt.commandId, messageId: 'offer', conversationId: chat,
        recipients: [pm], mentions: [pm], commitSequence: receipt.commitSequence,
      })]);
      expect(offers[0]?.deliveries).toMatchObject([{ messageId: 'offer', recipient: pm, status: 'pending', commitSequence: receipt.commitSequence }]);
      expect(f.write(tx => tx.readRow({ domain: 'wakeups.mail', id: pm.roleId }))).toMatchObject({
        version: 1, value: { messageId: 'offer', throughSequence: receipt.commitSequence } });
      expect(f.write(tx => tx.readRow({ domain: 'wakeups.mail', id: ceo.roleId }))).toBeUndefined();
    } finally { f.db.close(); }
  });
}
