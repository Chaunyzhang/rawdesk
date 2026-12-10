import { expect, it } from 'vitest';
import type { FormPending } from '@rawdesk/contracts/driver';
import { checkExecutionFrame, type FormAnswer } from '@rawdesk/contracts/harness';
import { grantRef } from '@rawdesk/privacy/grant';
import { takeFormReply, recordProviderReply, takePermissionReply } from '../../src/execution/provider-requests.js';
import { put } from '../../src/execution/wake.js';
import { editor, host, repo, world } from '../stage-2/task-4/fixture.js';
import { decide, header, link, requested, running, scope } from '../stage-2/task-11/fixture.js';

it('answers the live form by option ID and granted credential reference while preserving safe evidence', () => {
  const f = running();
  const form: FormPending = { kind: 'driver.formPending', header: header('form'), session: f.session, target: f.target,
    parameterDigest: 'fields', vendorRequestId: 'form-request', sourceRef: 'raw/form', fields: [
      { fieldId: 'channel', label: '渠道', kind: 'choice', options: [{ label: '内测', optionId: 'preview' }] },
      { fieldId: 'title', label: '标题', kind: 'text' }, { fieldId: 'token', label: 'private-label', kind: 'secret' }] };
  f.report(form);
  const answer = (id: string, answers: FormAnswer[]) => f.write(tx => takeFormReply(tx, link, form, id, answers));
  const requestKey = JSON.stringify([f.round.attemptId, form.vendorRequestId]);
  const itemId = JSON.stringify(['execution.formPending', requestKey]);
  expect(f.row('execution.providerRequest', requestKey)).toMatchObject({ form: { fields: [
    form.fields[0], form.fields[1], { fieldId: 'token', label: 'token', kind: 'secret' }] } });
  expect(f.row('owner-inbox.item', itemId)).toMatchObject({ status: 'open', conversationId: f.intent.conversationId,
    body: expect.stringContaining('token（待处理）') });
  expect(() => answer('invalid', [{ fieldId: 'channel', optionId: '内测' }])).toThrow();
  expect(() => answer('raw', [{ fieldId: 'token', text: 'test-secret-text' }])).toThrow();
  expect(() => answer('foreign', [{ fieldId: 'token', credentialRef: 'other' }])).toThrow();
  const values = [{ fieldId: 'channel', optionId: 'preview' }, { fieldId: 'title', text: 'answer-text' }, { fieldId: 'token', credentialRef: 'ref' }];
  expect(answer('incomplete', [{ fieldId: 'channel', optionId: 'preview' }])).toBeUndefined();
  const first = answer('first', values)!.frame;
  expect(first).toMatchObject({ originalRequestId: form.vendorRequestId, parameterDigest: 'fields', intent: { kind: 'formReply', answers: values } });
  const unwritten = { state: 'notSent' as const, sourceRef: 'host/unwritten' };
  f.write(tx => recordProviderReply(tx, first, unwritten));
  f.write(tx => recordProviderReply(tx, first, unwritten));
  const next = answer('second', values)!.frame;
  f.write(tx => recordProviderReply(tx, next, { state: 'possiblySent', sourceRef: 'host/write' }));
  expect(() => f.write(tx => recordProviderReply(tx, next, unwritten))).toThrow('Conflicting provider reply receipt');
  expect(answer('duplicate', values)).toBeUndefined();
  expect(f.check(form.vendorRequestId)).toMatchObject({ result: { state: 'unknown' } });
  f.write(tx => recordProviderReply(tx, next, { state: 'vendorAccepted', sourceRef: 'vendor/form' }));
  expect(f.row('owner-inbox.item', itemId)?.status).toBe('resolved');
  expect(f.check(form.vendorRequestId)).toMatchObject({ result: { state: 'confirmed', sourceRef: 'vendor/form' } });
  f.report({ ...form, vendorRequestId: 'new-form', header: header('new-form') });
  f.write(tx => put(tx, grantRef({ execution: host, scope: 'node', worldId: world.worldId, scopeId: 'a', credentialRef: 'ref' }), { granted: false }));
  expect(() => f.write(tx => takeFormReply(tx, link, { ...form, vendorRequestId: 'new-form' }, 'revoked', values))).toThrow();
  const data = JSON.stringify(f.db.prepare('SELECT value_json FROM current_rows').all()) +
    JSON.stringify(f.db.prepare('SELECT event_json FROM events').all());
  for (const marker of ['private-label', 'test-secret-text', 'answer-text']) expect(data).not.toContain(marker);
});

it('checks the original child and sends an unlisted permission once without opening an approval', () => {
  const f = running();
  const child = { taskId: 'native-task', taskGeneration: 3 };
  f.report({ kind: 'driver.subagent', header: header('sub'), target: f.target, session: f.session, child,
    requestId: f.permission.vendorRequestId, sourceRef: 'raw/sub', event: 'approvalPending' });
  f.report(f.permission);
  const take = (generation: number, digest = f.permission.parameterDigest) => f.write(tx => takePermissionReply(tx, link, f.session,
    { ...f.permission, parameterDigest: digest }, f.action, { ...child, taskGeneration: generation }, 'reply', 1000));
  expect(() => take(2)).toThrow();
  expect(() => take(3, 'different')).toThrow();
  const reply = take(3)!.frame;
  f.write(tx => recordProviderReply(tx, reply, { state: 'possiblySent', sourceRef: 'host/write' }));
  expect(() => f.write(tx => recordProviderReply(tx, reply, { state: 'notSent', sourceRef: 'later' }))).toThrow('Conflicting provider reply receipt');
  expect(reply).toMatchObject({ originalRequestId: 'request', intent: { kind: 'permissionReply', decision: 'allow', basis: 'notListed', child } });
  expect(take(3)).toBeUndefined();
  expect(f.row('approvals.approval', 'approval/' + f.action.binding.actionId)).toBeUndefined();
});

it('keeps a signed rejection and its reason on the original action, separately from a vendor cancellation', () => {
  const f = running();
  requested(f);
  const { decision } = decide(f, 'reject');
  const reply = f.write(tx => takePermissionReply(tx, link, f.session, f.permission, f.action, undefined, 'deny', 1000));
  expect(reply?.frame.intent).toMatchObject({ basis: 'ownerDecision', decision: 'deny', decisionId: decision.decisionId });
  const rejected = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND value_json ->> '$.causeId'=?").all(f.action.binding.actionId)
    .map(row => JSON.parse(String(row.value_json))).find(mail => mail.body.includes('请先核对交付文件'));
  expect(rejected).toMatchObject({ conversationId: f.intent.conversationId, recipients: [editor], causeId: f.action.binding.actionId });
  f.report({ kind: 'driver.vendorReply', outcome: 'cancelled', header: header('cancel'), target: f.target, vendorRequestId: 'request', sourceRef: 'vendor/cancel' });
  expect(f.row('approvals.decision', decision.decisionId)).toMatchObject({ outcome: 'rejected', reason: '请先核对交付文件' });
  expect(f.check('request', 'check', { actionId: f.action.binding.actionId })).toMatchObject({ result: { state: 'notApplied', sourceRef: decision.decisionId } });
  expect(f.check('request')).toMatchObject({ result: { state: 'unknown', sourceRef: 'vendor/cancel' } });
});

it.each(['rule', 'target', 'deadline'] as const)('invalidates a previously approved request when its %s changes', change => {
  const f = running();
  requested(f);
  const { approvalId } = decide(f, 'approve');
  if (change === 'rule') f.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 2, rules: [] }));
  const action = change !== 'target' ? f.action : { ...f.action, binding: { ...f.action.binding,
    target: { kind: 'object' as const, objectId: 'file', version: 'v2' } } };
  const reply = f.write(tx => takePermissionReply(tx, link, f.session, f.permission, action, undefined, 'reply', change === 'deadline' ? 2000 : 1000));
  expect(reply?.frame.intent).toMatchObject({ decision: 'deny', basis: change === 'deadline' ? 'expired' : 'invalid' });
  expect(f.row('approvals.approval', approvalId)?.consumptionId).toBeUndefined();
  expect(f.check('request', 'check', { actionId: action.binding.actionId })).toMatchObject({ result: { state: 'notApplied', sourceRef: approvalId } });
  f.report({ kind: 'driver.vendorReply', outcome: 'cancelled', header: header('closed'), target: f.target,
    vendorRequestId: 'request', sourceRef: 'vendor/closed' });
  expect(f.check('request', 'check', { actionId: action.binding.actionId })).toMatchObject({ result: { sourceRef: 'vendor/closed' } });
});

it('consumes a signed vendor permission once on the existing ledger and never delivers it on a later attempt', () => {
  const f = running();
  requested(f);
  const { decision, approvalId } = decide(f, 'approve');
  const take = (id: string) => f.write(tx => takePermissionReply(tx, link, f.session, f.permission, f.action, undefined, id, 1000));
  const { frame, live } = take('use')!;
  expect(frame.intent).toMatchObject({ kind: 'permissionReply', basis: 'ownerDecision', decision: 'allow', decisionId: decision.decisionId });
  const permission = live.permission;
  if (permission?.basis !== 'ownerDecision' || !permission.consumption) throw Error('Missing original consumption');
  const use = permission.consumption;
  expect(use).toMatchObject({ approvalId, actionId: f.action.binding.actionId, commandId: 'use', dispatchState: 'releasedUnconfirmed' });
  expect(checkExecutionFrame(link, frame, { ...live, permission: { ...permission,
    consumption: { ...use, dispatchState: 'possiblySent' } } })).toBe('ACCESS_DENIED');
  expect(take('again')).toBeUndefined();
  expect(f.row('approvals.consumption', use.consumptionId)).toEqual(use);
  for (const domain of ['approvals.consumption', 'approvals.audit']) {
    expect(f.db.prepare("SELECT count(*) n FROM current_rows WHERE domain=? AND value_json ->> '$.commandId'=?").get(domain, 'use')?.n).toBe(1);
  }
  expect(f.db.prepare('SELECT command_id FROM command_receipts WHERE command_id IN (?, ?)').all('use', 'again')).toEqual([]);
  expect(f.check('request', 'check', { actionId: f.action.binding.actionId })).toMatchObject({ result: { state: 'unknown', sourceRef: use.consumptionId } });
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end'), state: 'completed', sourceRef: 'end' });
  f.post(scope, 'next', repo, editor);
  const next = f.open(editor, scope, repo);
  f.accept(next.frame);
  expect(() => f.write(tx => takePermissionReply(tx, link, f.session, f.permission, f.action, undefined, 'stale', 1000))).toThrow();
  expect(f.row('occupancy.attempt', next.round.attemptId)).toMatchObject({ state: 'inRound' });
});

it('closes only the explicitly abandoned form and preserves later vendor evidence', () => {
  const f = running();
  const form: FormPending = { kind: 'driver.formPending', header: header('form'), session: f.session, target: f.target,
    parameterDigest: 'fields', vendorRequestId: 'form', sourceRef: 'raw/form', fields: [{ fieldId: 'title', label: '标题', kind: 'text' }] };
  f.report(form);
  const frame = f.write(tx => takeFormReply(tx, link, form, 'send', [{ fieldId: 'title', text: 'answer' }]))!.frame;
  const item = JSON.stringify(['execution.formPending', JSON.stringify([f.round.attemptId, 'form'])]);
  expect(f.row('owner-inbox.item', item)?.status).toBe('open');
  expect(f.check('form', 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
  expect(f.row('owner-inbox.item', item)?.status).toBe('resolved');
  f.write(tx => recordProviderReply(tx, frame, { state: 'notSent', sourceRef: 'late/unwritten' }));
  expect(f.write(tx => takeFormReply(tx, link, form, 'retry', [{ fieldId: 'title', text: 'answer' }]))).toBeUndefined();
  expect(f.row('occupancy.attempt', f.round.attemptId)?.state).toBe('inRound');
  f.report({ kind: 'driver.vendorReply', header: header('ack'), target: f.target, vendorRequestId: 'form',
    outcome: 'acknowledged', sourceRef: 'vendor/ack' });
  expect(f.check('form')).toMatchObject({ result: { state: 'confirmed', sourceRef: 'vendor/ack' } });
});
