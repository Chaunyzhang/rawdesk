import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { dispatchOwned } from '@rawdesk/assignments/work';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { recheckWait, waitHandlers } from '@rawdesk/command-runtime/wait-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { AgentBindings, HarnessSelection } from '@rawdesk/contracts/harness';
import { queuedDelivery, recordDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { asMember } from '@rawdesk/conversations/members';
import { accountBindingChange, readAccountBinding, registerAccount } from '@rawdesk/occupancy/accounts';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { observeAccountStatus } from '@rawdesk/occupancy/account-status';
import { markMailPending } from '@rawdesk/wakeups/mail';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { companyPlacement } from '../../../src/execution/placement.js';
import { accountRecheckRef, publicAccountRecovery, recheckAccountWake } from '../../../src/execution/account-recovery.js';
import { waitServices } from '../../../src/execution/company-commands.js';
import { recordTerminalLoops, recoverWakeWork, triggerHandlers } from '../../../src/execution/triggers.js';
import { releaseWaitRounds } from '../../../src/execution/wait-boundary.js';
import { consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { agentReaders } from '../../../src/execution/agent-commands.js';
import { missingAccountNotice, refreshExecutionConfig } from '../../../src/execution/account-config.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { assignmentSettings, creatorAgent } from '../../../src/execution/round-config.js';
import { nextMailSelection, prepareMailWake, put, type WakeRequest } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';
import type { Worker } from '@rawdesk/contracts/work';
import { header, link } from '../../stage-2/task-11/fixture.js';
import { business, ceo, company, editor, fixture, global, host, office, owner, studio } from '../../stage-2/task-4/fixture.js';

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const actor = sessionCaller({ ...global, role: ceo, tokenDigest: '1'.repeat(64), execution: host, revoked: false,
  occupancyGeneration: 1, sessionId: 's', tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
function setup() {
  const f = fixture(), root = mkdtempSync(join(tmpdir(), 'rd-ichain-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const profile = { executable: 'fixture', configDir: root, model: 'fixture-model', accountRef: 'legacy-agent',
    accountConfigVersion: '1', driverVersion: 'sdk', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] };
  writeFileSync(join(root, 'execution.json'), JSON.stringify(profile));
  const deps: Parameters<typeof prepareRound>[0] = { company, db: f.db, idle: new Map(), prepareWake: prepareMailWake,
    commit: companyCommit(f.writer, company, owner),
    options: { instance: host, endpoint: { instanceRoot: root } } as Parameters<typeof prepareRound>[0]['options'] };
  return { ...f, root, profile, deps };
}

it('redeems an existing queued Stage-1 dispatch in owner/ceo using the preset PM’s Agent and the original scope', () => {
  const f = setup();
  const commandId = 'old-dispatch';
  const dispatch = { conversationId: 'owner/ceo', messageId: 'old-offer', workspace: office, offeredTo: editor, body: '旧派单正文' };
  f.write(tx => {
    for (const [domain, id] of [['organization.company', company.companyId], ['organization.role', editor.roleId]] as const) {
      const ref = { domain, id };
      put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
    }
    // Persist the original wire shape with the same mailbox and assignment
    // domain writers used before automatic direct routing was introduced.
    const original = dispatchOwned(ceo, global, commandId, dispatch);
    tx.apply(original.changes);
    const mail = sendMessage({ method: 'conversation.send', protocolMajor: 1, target: company, commandId, params: {
      ...global, conversationId: dispatch.conversationId, messageId: dispatch.messageId, workspace: office, body: dispatch.body,
      recipients: [editor], mentions: [editor], causeKind: 'assignment', causeId: original.result.assignmentId,
    } }, { sender: asMember(ceo), workspace: office, hasRole: () => true, commitSequence: tx.commitSequence });
    tx.apply(mail.changes);
    tx.apply(markMailPending(mail.message, editor, 0));
    tx.apply(recordDelivery(tx, queuedDelivery(mail.message, editor)));
    expect(tx.readRow(roundDeliveryRef(dispatch.messageId, editor))?.value.state).toBe('queued');
    expect(nextMailSelection(f.db, tx, editor)).toMatchObject({ scope: global, workspace: office });
  });
  const prepared = prepareRound(f.deps, editor);
  expect(prepared).toMatchObject({ scope: global, config: { accountRef: f.profile.accountRef },
    intent: { conversationId: dispatch.conversationId, messageIds: [dispatch.messageId], workspace: office } });
  // Older writers persisted the intent without a launch profile or a configuration snapshot.
  expect(prepared!.intent.launchProfile).toBeUndefined();
  f.db.prepare("DELETE FROM current_rows WHERE domain='backups.configuration'").run();
  expect(prepareRound(f.deps, editor, prepared!.intent)?.intent).toEqual(prepared!.intent);
});

it('shows the company binding RAW used in the default business even when a handwritten profile is available', async () => {
  const f = setup(), scope = business('a');
  const selection = f.write(tx => {
    for (const ref of [{ domain: 'organization.company', id: company.companyId }, { domain: 'organization.role', id: ceo.roleId }])
      put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
    const registered = registerAccount(tx, { driverId: 'claude', configRef: f.root, execution: host, authMode: 'subscription' });
    tx.apply(registered.changes);
    const selection = { accountRef: registered.result.accountRef, driverId: 'claude', model: 'company-model' };
    tx.apply(accountBindingChange({ role: ceo, scope: global, selection, version: 1, occupancyGeneration: 0 }));
    return selection;
  });
  expect(f.post(scope, 'for-raw', studio, ceo).status).toBe('received');
  expect(prepareRound(f.deps, ceo)).toMatchObject({ scope, config: { accountRef: selection.accountRef, model: selection.model } });

  const bindings = agentReaders(f.deps.options)['agents.bindings']!;
  const read = snapshotReader(f.db), signal = new AbortController().signal;
  const ctx = { signal, caller: owner, company: () => ({ changed: signal, read: async (q = {}) => read(q) }) };
  async function forRaw(params: { scope?: typeof scope }) {
    const pages = [];
    for await (const page of bindings({ protocolMajor: 1, method: 'agents.bindings', params, target: company, commandId: 'read' }, ctx))
      pages.push(page as AgentBindings);
    expect(pages).toHaveLength(1);
    return pages[0]!.roles.find(entry => entry.role.roleId === ceo.roleId);
  }
  expect(await forRaw({ scope })).toMatchObject({ scope, source: 'legacy', bindingVersion: 0,
    selection: { accountRef: f.profile.accountRef } });
  expect(await forRaw({})).toMatchObject({ scope: global, source: 'explicit', bindingVersion: 1, selection });
});

it('copies the creator’s registered selection, accepts an explicit replacement and atomically rejects an unknown Agent', () => {
  const f = setup();
  const [parent, override] = f.write(tx => ['claude', 'codex'].map(driverId => {
    const entry = registerAccount(tx, { driverId, configRef: driverId, execution: host, authMode: 'subscription' });
    tx.apply(entry.changes);
    return { accountRef: entry.result.accountRef, driverId, model: driverId + '-model' };
  })) as [HarnessSelection, HarnessSelection];
  f.write(tx => tx.apply(accountBindingChange({ role: ceo, scope: global, selection: parent, version: 1, occupancyGeneration: 0 })));
  const handler = mailHandlers(presets, company, f.root, creatorAgent(f.root))('organization.create');
  const scope = business('b');
  function create(id: string, selection?: HarnessSelection) {
    return execute(f.writer, { protocolMajor: 1, method: 'organization.create', commandId: id, expectedVersion: 0, target: company,
      params: { kind: 'role', id, displayName: id, executionScope: scope, ...(selection && { selection }) } }, actor, handler);
  }
  expect(create('inherited').status).toBe('applied');
  expect(create('chosen', override).status).toBe('applied');
  expect(create('unknown', { accountRef: 'missing' })).toMatchObject({ error: { code: 'NOT_FOUND' } });
  f.write(tx => {
    expect(readAccountBinding(tx, { ...company, roleId: 'inherited' }, scope)?.selection).toEqual(parent);
    expect(readAccountBinding(tx, { ...company, roleId: 'chosen' }, scope)?.selection).toEqual(override);
    expect(tx.readRow({ domain: 'organization.role', id: 'unknown' })).toBeUndefined();
  });
  // RAW is calling for a different parent role. Its own session chooses the
  // default Agent, even when that role and the worker template use another one.
  const workerScope = business('a');
  f.write(tx => tx.apply(accountBindingChange({ role: editor, scope: workerScope, selection: override, version: 1, occupancyGeneration: 0 })));
  writeFileSync(join(f.root, 'execution.json'), JSON.stringify({ ...f.profile,
    accounts: { claude: { ...f.profile, driverId: 'claude' }, codex: { ...f.profile, driverId: 'codex' } } }));
  refreshExecutionConfig(f.root);
  const spawn = assignmentHandlers({ settingsFor: assignmentSettings({ instance: host, endpoint: { instanceRoot: f.root } } as never, company),
    sessions: {} as never, artifacts: {} as never })['organization.spawnWorker'];
  for (const [id, expected, placement] of [['default-worker', parent, {}], ['chosen-worker', override, { ...host, selection: override }]] as const) {
    const receipt = execute(f.writer, { protocolMajor: 1, commandId: id, method: 'organization.spawnWorker', target: editor,
      params: { displayName: id, presetRoleKey: editor.roleId, ...placement } }, actor, spawn);
    if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
    const worker = (receipt.result as Worker).role;
    f.write(tx => {
      expect(readAccountBinding(tx, worker, workerScope)?.selection).toEqual(expected);
      expect(tx.readRow({ domain: 'occupancy.current', id: worker.roleId })?.value).toMatchObject({ accountRef: expected.accountRef, model: expected.model });
    });
  }
});

it.each(['business', 'company'] as const)('replaces an inherited handwritten Agent through placement in %s scope', async bindingScope => {
  const f = setup();
  const role = { ...company, roleId: 'business-pm' }, scope = business('b'), lookup = creatorAgent(f.root);
  const selected = f.write(tx => {
    for (const ref of [{ domain: 'organization.company', id: company.companyId }, { domain: 'organization.role', id: ceo.roleId }])
      put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
    const driverId = bindingScope === 'business' ? 'codex' : 'claude';
    const agent = registerAccount(tx, { driverId, configRef: f.root, execution: host, authMode: 'subscription' });
    tx.apply(agent.changes);
    return { accountRef: agent.result.accountRef, driverId };
  });
  const create = mailHandlers(presets, company, f.root, lookup)('organization.create');
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'create', method: 'organization.create', target: company,
    expectedVersion: 0, params: { kind: 'role', id: role.roleId, displayName: 'PM', executionScope: scope } }, actor, create).status).toBe('applied');
  f.write(tx => {
    expect(readAccountBinding(tx, role, scope)).toBeUndefined();
    expect(lookup(tx, role, global)).toMatchObject({ accountRef: f.profile.accountRef, driverId: 'claude' });
  });
  const placement = companyPlacement({ ...f.deps, writer: f.writer, liveControls: new Map(), profilesChanged() {},
    closeWorker: f.assignments['occupancy.close'], committed: { postMessage() {} }, schedule() {}, toolDescriptions: () => '' });
  const targetScope = bindingScope === 'business' ? scope : global;
  const expected = bindingScope === 'business' ? selected : { ...selected, model: f.profile.model };
  const bound = await placement.handlers.get('occupancy.bindAccount')!({ protocolMajor: 1, commandId: 'replace',
    method: 'occupancy.bindAccount', target: role, expectedVersion: 0,
    params: { scope: targetScope, selection: selected, occupancyGeneration: 0 } }, owner);
  expect(bound).toMatchObject({ result: { scope: targetScope, selection: expected, version: 1 } });
  f.write(tx => expect(lookup(tx, role, global)).toEqual(expected));
});

it('returns the same conversationId error with and without a membership version', () => {
  const f = setup(), send = mailHandlers(presets, company)('conversation.send');
  for (const recipients of [[], [{ ...editor, companyId: 'elsewhere' }]]) {
    for (const expectedVersion of [undefined, 0]) {
      const commandId = 'invalid-' + recipients.length + '-' + expectedVersion;
      const receipt = execute(f.writer, { protocolMajor: 1, method: 'conversation.send', commandId, target: company,
        ...(expectedVersion !== undefined && { expectedVersion }), params: { recipients, messageId: commandId, body: 'test' } }, owner, send);
      expect(receipt).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.conversationId',
        retry: 'correctInput', correlationId: commandId } });
    }
  }
});

function appointEditor(f: ReturnType<typeof setup>) {
  const registration = { execution: host, driverId: 'claude', configRef: f.root, authMode: 'subscription' as const };
  const identity = { registration, subjectId: 'editor-account', sourceRef: 'verified/editor' };
  const accountRef = f.write(tx => {
    const registered = registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity);
    tx.apply(registered.changes);
    const { accountRef } = registered.result;
    tx.apply(accountBindingChange({ role: editor, scope: business('a'), version: 1, occupancyGeneration: 0,
      selection: { accountRef, driverId: 'claude' } }));
    return accountRef;
  });
  return { accountRef, identity };
}

it('clears only the missing-Agent reminder for the dispatched role and work scope in the opening commit', () => {
  const f = setup();
  expect(f.offer(global, 'offer', office, editor).status).toBe('applied');
  expect(prepareRound(f.deps, editor)).toBeUndefined();
  f.write(tx => {
    tx.apply(missingAccountNotice(tx, editor, business('b')));
    tx.apply(missingAccountNotice(tx, ceo, global));
  });
  const item = (roleId: string, businessId: string | null) => JSON.stringify(['execution.accountMissing', businessId, roleId]);
  const reminder = item(editor.roleId, null);
  const row = f.db.prepare("SELECT commit_sequence, value_json->>'$.status' AS status FROM current_rows WHERE domain=? AND id=?");
  const readReminder = (id: string) => row.get('owner-inbox.item', id);
  expect(readReminder(reminder)?.status).toBe('open');
  const { accountRef } = appointEditor(f);
  expect(readReminder(reminder)?.status).toBe('open');

  const opened = prepareRound(f.deps, editor)!;
  expect(opened).toMatchObject({ scope: global, config: { accountRef }, intent: { workspace: office, messageIds: ['offer'] } });
  const intent = row.get('execution.mailIntent', opened.intent.round.attemptId)!;
  expect(readReminder(reminder)).toEqual({ status: 'resolved', commit_sequence: intent.commit_sequence });
  expect(readReminder(item(editor.roleId, 'b'))?.status).toBe('open');
  expect(readReminder(item(ceo.roleId, null))?.status).toBe('open');
  expect(readReminder(item(editor.roleId, 'a'))).toBeUndefined();
});

it.each(['wait', 'loop'] as const)('opens the company-scope %s on the business Agent after the original round ends', async kind => {
  const f = setup(), { accountRef } = appointEditor(f);
  expect(f.post(global, 'start', office, editor).status).toBe('received');
  const { intent: { round, tree, intentId } } = prepareRound(f.deps, editor)!;
  const frame = f.write(tx => {
    const opened = takeOpen(tx, round.attemptId, link, { kind: 'tree.challenge', tree, header: header(intentId), challenge: 'nonce' }, 'fixture')!;
    consumeOpenPermit(tx, f.budget, opened.permit);
    return opened;
  });
  expect(frame.permit.binding.accountRef).toBe(accountRef);
  f.accept(frame);
  const services = waitServices(f.db, () => 100);
  const method = kind === 'wait' ? 'wakeups.wait' : 'wakeups.setLoop';
  const params = kind === 'wait' ? { waitId: 'deadline', condition: { kind: 'deadline', atMs: 110 }, scope: global }
    : { loopId: 'next', active: true, scope: global };
  const handler: CommandHandler = kind === 'wait' ? waitHandlers(services)['wakeups.wait'] : triggerHandlers(() => 100)['wakeups.setLoop'];
  expect(execute(f.writer, { protocolMajor: 1, method, commandId: 'register', target: editor,
    params }, { ...owner, principal: 'role', subjectId: editor.roleId, sourceGeneration: round.occupancyGeneration }, handler).status).toBe('applied');
  f.write(tx => {
    ingestInterventionReport(f.db, tx, f.budget, link, tree, { kind: 'driver.terminal',
      header: header('terminal'), state: 'completed',
      target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 }, sourceRef: 'finished' }, 110);
    if (kind === 'loop') recordTerminalLoops(f.db, tx, editor);
    else recheckWait(tx, waitServices(f.db, () => 110), 'deadline', 'scan');
  });
  await releaseWaitRounds(f.db, f.deps.commit, { active: () => true, release: async () => ({ disposition: 'retained' }), forget() {} });
  const [occurrence] = recoverWakeWork(f.db, 110).occurrences;
  expect(occurrence).toMatchObject({ kind, scope: global });
  const prepared = prepareRound(f.deps, editor, undefined, { id: occurrence!.occurrenceId, nowMs: 110,
    commandVersions: { 'driver.openRoundV2': 1 } });
  expect(prepared).toMatchObject({ scope: global, config: { accountRef }, intent: { workspace: office,
    occurrence: { occurrenceId: occurrence!.occurrenceId } } });
});

it.each(['cooldown', 'loginRequired'] as const)('redeems the company-scope wake after the business Agent recovers from %s', async state => {
  const f = setup(), { accountRef, identity } = appointEditor(f);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  onTestFinished(() => clock.mockRestore());
  f.write(tx => tx.apply(observeAccountStatus(tx, { accountRef, state, observedAtMs: 100,
    sourceRef: 'stopped', ...(state === 'cooldown' && { retryAtMs: 110 }) }).changes));
  expect(f.offer(global, 'offer', office, editor).status).toBe('applied');
  let wake: WakeRequest | undefined;
  const prepare = () => prepareRound({ ...f.deps, recheck(request) { wake = request; } }, editor);
  if (state === 'cooldown') {
    expect(prepare()).toBeUndefined();
    expect(wake).toBeUndefined();
  }
  clock.mockReturnValue(120);
  expect(prepare()).toBeUndefined();
  expect(wake).toBeDefined();
  const pending = accountRecheckRef(editor, wake!.round.sessionId, global, accountRef);
  expect(f.write(tx => tx.readRow(pending)?.value.pending)).toBe(true);
  const recovery = f.write(tx => publicAccountRecovery(f.db, tx, { method: 'occupancy.recoveryStatus',
    protocolMajor: 1, commandId: 'read', target: editor, params: {} }));
  expect(recovery).toMatchObject({ pendingWakeId: 'offer', account: { accountRef, state } });
  const resumed = await recheckAccountWake(f.db, wake!, { write: f.write, budget: f.budget, readOfficialStatus: async () => ({
    identity, authenticated: true, state: { accountRef, state: state === 'loginRequired' ? 'unknown' : 'available',
      observedAtMs: 120, sourceRef: 'restored' } }) });
  expect(resumed).toMatchObject({ scope: global, workspace: office, messageIds: ['offer'] });
  expect(f.write(tx => tx.readRow(pending)?.value)).toEqual({ pending: false, attemptId: resumed!.round.attemptId });
});
