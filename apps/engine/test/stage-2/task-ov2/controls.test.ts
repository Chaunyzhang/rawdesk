import { createHash } from 'node:crypto';
import { grantRef } from '@rawdesk/privacy/grant';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readCompanyView } from '../../../src/runtime/company-views.js';
import { controls, maxControlIdBytes } from '../../../src/runtime/owner-control.js';
import { companyReaders } from '../../../src/runtime/readers.js';
import { workCommands } from '../../../src/execution/work-commands.js';
import { approvalDecisionCommands } from '../../../src/execution/approval-commands.js';
import { interruptHandler, issuedIntervention, lookupIssuedIntervention } from '../../../src/execution/intervene.js';
import { companyMutations } from '../../../src/execution/company-commands.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../../src/server.js';
import { put } from '../../../src/execution/wake.js';
import { company, editor, host, owner } from '../task-4/fixture.js';
import { header, link, requested, running } from '../task-11/fixture.js';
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
    { tree: f.session.tree, link, commandVersions: { 'harness.formReply': 1 } }));
  f.report(form);
  const itemId = JSON.stringify(['execution.formPending', JSON.stringify([f.round.attemptId, form.vendorRequestId])]);
  return { ...f, form, itemId };
}

it('F-04 shows the owner-only inbox item before hardware enrollment', async () => {
  const f = formFixture();
  const control = controls(options, new SharedArrayBuffer(4 + maxControlIdBytes + 65));
  const readers = companyReaders(options, control, { finalReader: () => ({
    request: (query: Parameters<typeof readCompanyView>[2]) => f.write(tx => readCompanyView(f.db, tx, query)),
  }) } as never);
  const wire = { protocolMajor: 1, commandId: 'list', method: 'inbox.list', target: company, params: {} };
  for (const caller of [owner, { ...owner, principal: 'role' as const, subjectId: editor.roleId }]) {
    const list = readers[wire.method]!(wire, { company() {}, caller } as never);
    const { value: page } = await list[Symbol.asyncIterator]().next() as { value: { items: { itemId: string }[] } };
    expect(page.items.some(i => i.itemId === f.itemId)).toBe(caller.principal === 'owner');
  }
});

function work(f: ReturnType<typeof running>, liveControls = new Map(), broadcast = vi.fn()) {
  const mutations = companyMutations(f.db, mailHandlers(new URL('../../../../../presets/', import.meta.url).pathname, company), caller => caller.principal === 'owner');
  return workCommands({ options, company, db: f.db, writer: f.writer, liveControls, decisionsChanged: broadcast,
    artifactStore: {} as never, commit: companyCommit(f.writer, company, owner), committed: { postMessage() {} } as never,
    schedule() {}, mutations: new Map(Object.entries({ ...mutations, 'occupancy.interrupt': interruptHandler })) });
}

it.each([false, true])('F-05 answers through the original host and verifies the live grant (revoked=%s)', async revoked => {
  const f = formFixture();
  const answers = [{ fieldId: 'pick', optionId: 'p' }, { fieldId: 'secret', credentialRef: 'ref' }];
  const key = createHash('sha256').update(JSON.stringify([company.companyId, 'a', host.deviceId, host.instanceId, 'ref'])).digest('hex');
  vi.stubEnv('RAWDESK_CREDENTIAL_' + key, 'fixture-only-value');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const command = { method: 'inbox.reply', protocolMajor: 1, target: company, commandId: 'answer', expectedVersion: 1,
    params: { kind: 'answer', itemId: f.itemId, messageId: 'answer-mail', causeKind: 'action', causeId: f.form.sourceRef,
      body: JSON.stringify(answers) } };
  let intent, protectedResult, refused;
  const send = vi.mocked(transport.broker).mockReset().mockImplementation(async (_o, payload: any) => {
    const { frame } = payload.control.message;
    intent = f.write(tx => issuedIntervention(tx, frame.header.requestId, f.round, link))?.intent;
    if (revoked) f.write(tx => put(tx, grantRef({ execution: host, businessId: 'a', credentialRef: 'ref' }), { granted: false }));
    const query = { requestId: frame.header.requestId, resolveFormCredentials: true as const };
    try { protectedResult = f.write(tx => lookupIssuedIntervention(tx, query, f.round, link)); }
    catch (error) { refused = error; return { state: 'notSent', sourceRef: frame.header.requestId }; }
    return { state: 'vendorAccepted', sourceRef: 'vendor/response' };
  });
  const reply = work(f).handlers.get(command.method)!;
  expect(await reply(command, owner)).toMatchObject({ status: 'received' });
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
  const controls = new Map([[editor.roleId, { attemptId: f.round.attemptId, permissions, drive() {} }],
    ['other', { attemptId: 'other', permissions: other, drive() {} }]]);
  const command = { method: 'occupancy.interrupt', protocolMajor: 1, commandId: 'stop', target: editor, params: { round: f.round } };
  expect(await work(f, controls, broadcast).handlers.get(command.method)!(command, owner)).toMatchObject({ status: 'applied' });
  expect(f.row('approvals.approval', 'approval/' + f.action.binding.actionId)?.state).toBe('requestClosed');
  expect(send.mock.calls.map(([, payload]) => payload)).toEqual([{ approval: { company, actionId: f.action.binding.actionId, changed: true } }]);
  expect(permissions).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(broadcast).not.toHaveBeenCalled();
});

it('F-10 rejects an unauthenticated decision before contacting the holder', async () => {
  const f = running();
  const send = vi.mocked(transport.broker).mockReset().mockRejectedValue(Error('unexpected observation'));
  const commands = approvalDecisionCommands({ options, company, db: f.db, writer: f.writer, committed: {} as never,
    decisionsChanged() {}, schedule() {} });
  const receipt = await commands['approvals.reject']!({ protocolMajor: 1, method: 'approvals.reject', commandId: 'reject',
    target: company, expectedVersion: 1, params: { approvalId: 'approval/x', actionId: 'x', reason: 'stop' } }, owner);
  expect(receipt).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(send).not.toHaveBeenCalled();
});
