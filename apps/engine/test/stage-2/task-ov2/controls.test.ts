import { createHash } from 'node:crypto';
import { interceptManagedAction } from '@rawdesk/command-runtime/managed-action';
import { grantRef } from '@rawdesk/privacy/grant';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { controls, maxControlIdBytes } from '../../../src/runtime/owner-control.js';
import { worldReaders } from '../../../src/runtime/readers.js';
import { workCommands } from '../../../src/execution/work-commands.js';
import { approvalDecisionCommands } from '../../../src/execution/approval-commands.js';
import { interruptHandler, issuedIntervention, lookupIssuedIntervention } from '../../../src/execution/intervene.js';
import { roundPermitMessages, type RoundMessageContext } from '../../../src/execution/round-messages.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../../src/server.js';
import { nativePermission, takeNativePermissions } from '../../../src/execution/provider-requests.js';
import { put, reconnectRef } from '../../../src/execution/wake.js';
import { world, editor, host, owner } from '../task-4/fixture.js';
import { header, link, requested, running, signedDecision } from '../task-11/fixture.js';
import * as transport from '../../../src/execution/broker.js';

vi.mock('../../../src/execution/broker.js', async original => ({ ...await original<typeof transport>(), broker: vi.fn() }));
const options = { instance: host, endpoint: { instanceRoot: '/unused-ov2-fixture' } } as never;

function formFixture() {
  const f = running();
  const form: import('@rawdesk/contracts/driver').FormPending = { kind: 'driver.formPending' as const, header: header('form'), session: f.session, target: f.target,
    parameterDigest: 'fields', vendorRequestId: 'form-request', sourceRef: 'raw/form',
    fields: [{ fieldId: 'pick', kind: 'choice' as const, label: '选择', options: [{ optionId: 'p', label: '预览' }] },
      { fieldId: 'secret', kind: 'secret', label: 'secret' }] };
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.session.tree.launchId },
    { tree: f.session.tree, link, capabilities: { permissionReply: false, formReply: true, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false } }));
  f.report(form);
  const itemId = JSON.stringify(['execution.formPending', JSON.stringify([f.round.attemptId, form.vendorRequestId])]);
  return { ...f, form, itemId };
}

it('F-04 shows the owner-only inbox item before hardware enrollment', async () => {
  const f = formFixture();
  const control = controls(options, new SharedArrayBuffer(4 + maxControlIdBytes + 65));
  const readers = worldReaders(options, control, { finalReader: () => ({
    request: (query: Parameters<typeof readWorldView>[2]) => f.write(tx => readWorldView(f.db, tx, query)),
  }) } as never);
  const wire = { protocolMajor: 1, commandId: 'list', method: 'inbox.list', target: world, params: {} };
  for (const caller of [owner, { ...owner, principal: 'role' as const, subjectId: editor.roleId }]) {
    const list = readers[wire.method]!(wire, { world() {}, caller } as never);
    const { value: page } = await list[Symbol.asyncIterator]().next() as { value: { items: { itemId: string }[] } };
    expect(page.items.some(i => i.itemId === f.itemId)).toBe(caller.principal === 'owner');
  }
});

function work(f: ReturnType<typeof running>, { liveControls = new Map(), broadcast = vi.fn(), postMessage = vi.fn() }:
  { liveControls?: Parameters<typeof workCommands>[0]['liveControls']; broadcast?: () => void; postMessage?: (value: number) => void } = {}) {
  const mutations = worldMutations(f.db, mailHandlers(new URL('../../../../../presets/', import.meta.url).pathname, world), caller => caller.principal === 'owner');
  return workCommands({ options, world, db: f.db, writer: f.writer, liveControls, decisionsChanged: broadcast,
    artifactStore: {} as never, commit: worldCommit(f.writer, world, owner), committed: { postMessage } as never,
    schedule() {}, mutations: new Map(Object.entries({ ...mutations, 'occupancy.interrupt': interruptHandler })) });
}

const answers = [{ fieldId: 'pick', optionId: 'p' }, { fieldId: 'secret', credentialRef: 'ref' }];
function formAnswer(f: ReturnType<typeof formFixture>) {
  return { method: 'inbox.reply', protocolMajor: 1, target: world, commandId: 'answer', expectedVersion: 1,
    params: { kind: 'answer', itemId: f.itemId, messageId: 'answer-mail', causeKind: 'action', causeId: f.form.sourceRef,
      body: JSON.stringify(answers) } };
}

it('F-05 returns a correlated error for an unknown issued command on the live round', () => {
  const f = formFixture();
  const context = { handshaken: true, intent: f.intent, link, commit: worldCommit(f.writer, world, owner) } as RoundMessageContext;
  expect(roundPermitMessages.issuedIntervention!(context, { method: 'issuedIntervention', id: 'lookup', params: 'unknown' }))
    .toEqual({ id: 'lookup', error: 'Issued intervention lookup failed' });
});

it.each([{ instanceId: 'other' }, { deviceId: 'other' }])('F-05 rejects a form reply addressed to %o', async other => {
  const f = formFixture();
  const send = vi.mocked(transport.broker).mockReset().mockResolvedValue({ state: 'vendorAccepted', sourceRef: 'unused' });
  const command = { ...formAnswer(f), target: { ...world, ...other } };
  const reply = work(f).handlers.get(command.method)!;
  const write = vi.spyOn(f.writer, 'commit');
  const receipt = await reply(command, owner);
  expect(receipt).toMatchObject({ status: 'failed', error: { code: 'INSTANCE_MISMATCH', location: 'target' } });
  expect(write).not.toHaveBeenCalled();
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('open');
  expect(send).not.toHaveBeenCalled();
});

it.each([false, true])('F-05 answers through the original host and verifies the live grant (revoked=%s)', async revoked => {
  const f = formFixture();
  const key = createHash('sha256').update(JSON.stringify(['node', world.worldId, 'a', host.deviceId, host.instanceId, 'ref'])).digest('hex');
  vi.stubEnv('RAWDESK_CREDENTIAL_' + key, 'fixture-only-value');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const command = formAnswer(f);
  const postMessage = vi.fn();
  let intent, protectedResult, refused;
  const send = vi.mocked(transport.broker).mockReset().mockImplementation(async (_o, payload: any) => {
    const { frame } = payload.control.message;
    intent = f.write(tx => issuedIntervention(tx, frame.header.requestId, f.round, link))?.intent;
    if (revoked) f.write(tx => put(tx, grantRef({ execution: host, scope: 'node', worldId: world.worldId, scopeId: 'a', credentialRef: 'ref' }), { granted: false }));
    const query = { requestId: frame.header.requestId, resolveFormCredentials: true as const };
    try { protectedResult = f.write(tx => lookupIssuedIntervention(tx, query, f.round, link)); }
    catch (error) { refused = error; return { state: 'notSent', sourceRef: frame.header.requestId }; }
    return { state: 'vendorAccepted', sourceRef: 'vendor/response' };
  });
  const reply = work(f, { postMessage }).handlers.get(command.method)!;
  const receipt = await reply(command, owner);
  expect(receipt.status).toBe('received');
  if ('error' in receipt) throw Error(receipt.error.location);
  expect(postMessage.mock.calls[0]).toEqual([receipt.commitSequence]);
  expect(postMessage.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
  expect(postMessage.mock.calls[1]![0]).toBeGreaterThan(receipt.commitSequence);
  expect(intent).toEqual({ kind: 'formReply', answers });
  if (revoked) {
    expect(refused).toBeDefined();
    expect(protectedResult).toBeUndefined();
  } else expect(protectedResult).toMatchObject({ credentials: [['ref', 'fixture-only-value']] });
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe(revoked ? 'open' : 'resolved');
  const persisted = [...f.db.prepare('SELECT value_json FROM current_rows').all(), ...f.db.prepare('SELECT event_json FROM events').all()];
  expect(JSON.stringify(persisted)).not.toContain('fixture-only-value');
  await reply(command, owner);
  expect(send).toHaveBeenCalledTimes(1);
});

it('F-10 wakes only the interrupted attempt', async () => {
  const f = running();
  requested(f);
  const send = vi.mocked(transport.broker).mockReset().mockResolvedValue({});
  const permissions = vi.fn(), other = vi.fn(), broadcast = vi.fn();
  const controls = new Map([[editor.roleId, { attemptId: f.round.attemptId, permissions, drive: () => undefined }],
    ['other', { attemptId: 'other', permissions: other, drive: () => undefined }]]);
  const command = { method: 'occupancy.interrupt', protocolMajor: 1, commandId: 'stop', target: editor, params: { round: f.round } };
  expect(await work(f, { liveControls: controls, broadcast }).handlers.get(command.method)!(command, owner)).toMatchObject({ status: 'applied' });
  expect(f.row('approvals.approval', 'approval/' + f.action.binding.actionId)?.state).toBe('requestClosed');
  expect(send.mock.calls.map(([, payload]) => payload)).toEqual([{ approval: { world, actionId: f.action.binding.actionId, changed: true } }]);
  expect(permissions).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(broadcast).not.toHaveBeenCalled();
});

it('F-10 rejects an unauthenticated decision before contacting the holder', async () => {
  const f = running();
  const send = vi.mocked(transport.broker).mockReset().mockRejectedValue(Error('unexpected observation'));
  const commands = approvalDecisionCommands({ options, world, db: f.db, writer: f.writer, committed: {} as never,
    decisionsChanged() {}, schedule() {} });
  const receipt = await commands['approvals.reject']!({ protocolMajor: 1, method: 'approvals.reject', commandId: 'reject',
    target: world, expectedVersion: 1, params: { approvalId: 'approval/x', actionId: 'x', reason: 'stop' } }, owner);
  expect(receipt).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['session', 'rejected'], ['session', 'expired'], ['session', 'targetChanged'],
  ['native', 'requestClosed'], ['managed hook', 'rejected'], ['managed hook', 'requestClosed'],
])('F-10 signed local rejection of %s persists %s', async (source, state) => {
  const f = running();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  onTestFinished(() => { clock.mockRestore(); });
  const rules = [{ ruleId: 'publish', operation: f.action.binding.operation }];
  f.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1, rules }));
  if (source === 'native') {
    f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.session.tree.launchId },
      { tree: f.session.tree, link, capabilities: { permissionReply: true, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false } }));
    f.report({ ...f.permission, toolName: f.action.binding.operation });
    f.write(tx => {
      expect(nativePermission(tx, f.action.binding.actionId)).toBeDefined();
      takeNativePermissions(f.db, tx, f.round, link);
      put(tx, reconnectRef(f.round.attemptId), { hostLost: true });
    });
  } else {
    if (source === 'session') {
      f.action.binding.request = { kind: 'session', connectionId: f.session.tree.launchId, requestId: 'session-request' };
    } else {
      f.report({ ...f.permission, toolName: 'Bash', input: { command: 'publish' } });
    }
    f.write(tx => {
      tx.apply(interceptManagedAction(tx, f.action, Date.now())!.changes);
      if (state === 'requestClosed') put(tx, reconnectRef(f.round.attemptId), { hostLost: true });
      if (state === 'targetChanged') put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 2, rules });
    });
    if (state === 'expired') clock.mockReturnValue(f.action.binding.expiresAtMs);
  }
  const { signed, control, approvalId } = signedDecision(f, 'reject', Date.now);
  const send = vi.mocked(transport.broker).mockReset();
  const commands = approvalDecisionCommands({ options, world, db: f.db, writer: f.writer,
    committed: { postMessage() {} } as never, decisionsChanged() {}, schedule() {} });
  const receipt = await commands['approvals.reject']!(signed, owner, control);
  expect(receipt).toMatchObject(state === 'rejected' ? { result: { outcome: 'rejected' } } :
    { status: 'failed', error: { code: 'WRITE_CONFLICT', location: state } });
  const card = f.row('approvals.approval', approvalId)!;
  expect(card.state).toBe(state);
  expect(f.row('owner-inbox.item', String(card.itemId))?.status).toBe('resolved');
  expect(send).not.toHaveBeenCalled();
});
