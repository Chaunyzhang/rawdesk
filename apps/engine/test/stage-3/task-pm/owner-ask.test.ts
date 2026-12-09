import { expect, it } from 'vitest';
import type * as D from '@rawdesk/contracts/driver';
import { checkExecutionFrame } from '@rawdesk/contracts/harness';
import { answerInboxPermission, takePermissionReply } from '../../../src/execution/provider-requests.js';
import { put } from '../../../src/execution/wake.js';
import { world } from '../../stage-2/task-4/fixture.js';
import { header, link, running } from '../../stage-2/task-11/fixture.js';

const capabilities: D.DriverCapabilities = { permissionReply: false, ownerAskReply: true, formReply: false, interrupt: true,
  intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };

// A round whose host answers only the questions it marks ownerAsk, as Claude's host does.
function asking(flags: Partial<Pick<D.ApprovalPending, 'ownerAsk' | 'brakeChecked'>> = { ownerAsk: true, brakeChecked: true }) {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { capabilities, link, tree: f.frame.tree }));
  const permission: D.ApprovalPending = { ...f.permission, toolName: 'Write', input: { file_path: '/repo/a.txt' }, ...flags };
  f.report(permission);
  const key = JSON.stringify([f.round.attemptId, permission.vendorRequestId]);
  const itemId = JSON.stringify(['execution.permissionPending', key]);
  const take = (id: string, nowMs = 1000) => f.write(tx => takePermissionReply(tx, link, f.session, permission, f.action, undefined, id, nowMs));
  const answer = (option: string) => f.write(tx => {
    const item = tx.readRow({ domain: 'owner-inbox.item', id: itemId })!.value;
    return answerInboxPermission(tx, { protocolMajor: 1, target: world, commandId: 'answer-' + option, method: 'inbox.reply',
      params: { kind: 'answer', itemId, messageId: 'reply', causeKind: 'action', causeId: f.action.binding.actionId, option } }, item);
  });
  return { ...f, permission, key, itemId, take, answer };
}

it('puts an unlisted question of the chosen mode to the owner and sends the owner\'s answer', () => {
  const f = asking();
  expect(f.take('waiting')).toBeUndefined();
  expect(f.row('owner-inbox.item', f.itemId)).toMatchObject({ kind: 'execution.permissionPending', status: 'open',
    sourceId: f.action.binding.actionId, conversationId: f.intent.conversationId, body: expect.stringContaining('Write') });
  expect(f.row('approvals.approval', 'approval/' + f.action.binding.actionId)).toBeUndefined();
  // Asking again keeps the one card.
  expect(f.take('still-waiting')).toBeUndefined();
  expect(f.answer('maybe')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  expect(f.answer('deny')).toMatchObject({ role: f.round.role });
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('resolved');
  expect(f.row('execution.providerRequest', f.key)).toMatchObject({ ownerAnswer: 'deny' });
  expect(f.answer('allow')).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  const reply = f.take('answer')!;
  expect(reply.frame.intent).toMatchObject({ kind: 'permissionReply', basis: 'ownerAnswer', decision: 'deny' });
  expect(checkExecutionFrame({ ...link, local: link.peer, peer: link.local }, reply.frame, reply.live)).toBeUndefined();
  expect(f.take('again')).toBeUndefined();
});

it('lets the owner allow, and closes the card when the Agent withdraws its question', () => {
  const f = asking();
  f.take('waiting');
  f.answer('allow');
  expect(f.take('answer')!.frame.intent).toMatchObject({ basis: 'ownerAnswer', decision: 'allow' });
  const g = asking();
  g.take('waiting');
  g.report({ kind: 'driver.vendorReply', outcome: 'cancelled', header: header('cancel'), target: g.target,
    vendorRequestId: g.permission.vendorRequestId, sourceRef: 'vendor/cancel' });
  expect(g.row('owner-inbox.item', g.itemId)?.status).toBe('resolved');
});

it('keeps the irreversible list first, unless the same call already went through it', () => {
  const listed = asking({ ownerAsk: true });
  listed.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: listed.action.binding.operation }] }));
  expect(listed.take('waiting')).toBeUndefined();
  expect(listed.row('approvals.approval', 'approval/' + listed.action.binding.actionId)).toMatchObject({ state: 'pending' });
  expect(listed.row('owner-inbox.item', listed.itemId)).toBeUndefined();
  const checked = asking();
  checked.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: checked.action.binding.operation }] }));
  expect(checked.take('waiting')).toBeUndefined();
  expect(checked.row('approvals.approval', 'approval/' + checked.action.binding.actionId)).toBeUndefined();
  expect(checked.row('owner-inbox.item', checked.itemId)).toMatchObject({ status: 'open' });
});

it('refuses an unanswered question when it expires, and answers a question of no chosen mode as before', () => {
  const f = asking();
  f.take('waiting');
  expect(f.take('late', f.action.binding.expiresAtMs)!.frame.intent).toMatchObject({ basis: 'expired', decision: 'deny' });
  const legacy = asking({});
  expect(legacy.take('reply')!.frame.intent).toMatchObject({ basis: 'notListed', decision: 'allow' });
  expect(legacy.row('owner-inbox.item', legacy.itemId)).toBeUndefined();
});
