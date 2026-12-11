import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFinished, vi } from 'vitest';
import type { AccountCommandPorts } from '@rawdesk/command-runtime/account-commands';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { registerSessionToken } from '@rawdesk/command-runtime/session-caller';
import { platformLayout, type Receipt, type RoleAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { accountBindingChange, readRegisteredAccount, registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant, type Occupant } from '@rawdesk/occupancy/attempt';
import type { FirstInput, SummaryHandoff } from '@rawdesk/occupancy/handoff';
import { summaryHandoffInput, summaryRoom, type CarryTarget, type HandoffEncoder } from '@rawdesk/occupancy/handoff-input';
import type { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { setServerRows } from '@rawdesk/extensions/mcp-servers';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { handoffPrompt } from '../../src/execution/handoff-material.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { recordResumeRefusal, selectLocalMail } from '../../src/execution/round-admission.js';
import { prepareLocalInput, type IdleRound } from '../../src/execution/round-preparation.js';
import { mailSchedule } from '../../src/execution/schedule.js';
import { recoverWakeWork } from '../../src/execution/triggers.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { available, prepareMailWake, type MailIntent } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { account, business, editor, fixture, host, owner, studio, world } from '../support/world.js';
import { borrowDiskWorldDb, drainDbPools } from '../support/db-pool.js';

afterAll(() => { drainDbPools(); });

const scope = business('a');
const capacity: CarryTarget = { configurationDigest: 'target-config', contextTokens: 6000, outputReserveTokens: 100,
  estimateMarginTokens: 50, toolDescriptions: 'memory.graph' };
const minute = 60_000;
const unused = (): never => { throw new Error('Unexpected external operation'); };
const estimate = (intentId: string) => ({ intentId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }],
  basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' } });

type Services = Parameters<typeof placementExecution>[3];
// The world writer with the placement commands, a fake target resolver and a controllable clock.
function proof(target: { capacity?: CarryTarget; encoder?: HandoffEncoder; withTarget?: Services['withTarget'] } = { capacity }, local?: string, pooledDb?: ReturnType<typeof openWorldDatabase>) {
  const f = fixture(pooledDb);
  if (!pooledDb) onTestFinished(() => f.db.close());
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  const old = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } });
  const clock = { now: 1_000_000 };
  const releases: unknown[] = [];
  const services: Services & Pick<AccountCommandPorts, 'agentLogin'> = {
    closeWorker: old['occupancy.close'], now: () => clock.now, canReadArtifact: () => true,
    agentLogin: (tx, agent, _prev, loginRef) => {
      if (loginRef !== undefined) {
        const found = readRegisteredAccount(tx, loginRef)?.account;
        return found && { registration: found.registration, accountRef: found.accountRef };
      }
      return { registration: { ...agent, configRef: 'login-' + agent.driverId, authMode: 'subscription' } };
    },
    resolveTarget(_tx, wanted) {
      const driverId = wanted.account?.registration.driverId ?? 'fixture';
      return { ...account, accountRef: wanted.selection.accountRef, driverId, model: wanted.selection.model ?? driverId + '-default',
        ...(wanted.workspace && { workspace: wanted.workspace }),
        ...(target.capacity && { carry: target.capacity }), ...(target.encoder && { encoder: target.encoder }) };
    }, ...(target.withTarget && { withTarget: target.withTarget }) };
  const placement = placementExecution(f.db, writer, commit, services, async seat => { releases.push(seat); });
  const register = (driverId: string) => commit('test.register', tx => {
    const decision = registerAccount(tx, { driverId, configRef: driverId + '-root', authMode: 'subscription', execution: host });
    tx.apply(decision.changes);
    return decision.result.accountRef;
  });
  const next = register('next');
  // With a local instance root, the role's explicit Agent runs on this instance from its execution.json profile.
  const seat = local ? f.write(tx => {
    writeFileSync(join(local, 'execution.json'), JSON.stringify({ accounts: { local: { driverId: 'claude', executable: 'fixture', configDir: 'local',
      model: account.model, driverVersion: account.driverVersion, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [] } } }));
    const registered = registerAccount(tx, { driverId: 'claude', configRef: 'local', authMode: 'subscription', execution: host });
    tx.apply(registered.changes);
    const { accountRef } = registered.result;
    tx.apply(accountBindingChange({ role: editor, scope, version: 1, occupancyGeneration: 1, selection: { accountRef } }));
    return { accountRef, accountConfigVersion: String(readRegisteredAccount(tx, accountRef)!.account.version) };
  }) : {};
  // The outgoing occupant holds generation 1 in its original session.
  f.write(tx => tx.apply(assignOccupant(tx, editor, { ...scope, ...account, ...seat, sessionId: 'old', settingsVersion: 'old', relationVersion: 0 }, 0)));
  const send = (method: string, params: Record<string, unknown>, options: { id?: string | undefined; version?: number; target?: RoleAddress } = {}) =>
    placement.handlers.get(method)!({ method, commandId: options.id ?? randomUUID(), protocolMajor: 1, target: options.target ?? editor, params,
      ...(options.version !== undefined && { expectedVersion: options.version }) } as WireCommandEnvelope, owner);
  const entries = {
    replace: (carryContext: boolean | undefined, id?: string) => send('occupancy.replace',
      { occupancyGeneration: 1, selection: { accountRef: next }, ...(carryContext !== undefined && { carryContext }) }, { id }),
    selectAgent: (carryContext: boolean | undefined, id?: string) => send('occupancy.selectAgent',
      { scope, occupancyGeneration: 1, agent: { driverId: 'chosen', execution: host }, ...(carryContext !== undefined && { carryContext }) }, { id, version: 0 }),
  };
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  const stored = (commandId: string) => JSON.parse(String(f.db.prepare('SELECT receipt_json FROM command_receipts WHERE command_id=?').get(commandId)!.receipt_json)) as Receipt;
  const advance = () => placement.advance(clock.now);
  return { f, clock, releases, entries, send, row, stored, advance, placement, seat, next, commit };
}
type Proof = ReturnType<typeof proof>;

// One round of the current seat, opened from mail, confirmed and reported like a local driver.
function open(p: Proof, intent?: (tx: Parameters<Parameters<Proof['f']['write']>[0]>[0]) => MailIntent | undefined, vendorSessionId = 'old') {
  const { f } = p;
  return f.write(tx => {
    let opened = intent?.(tx);
    if (intent && !opened) return;
    const seat = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
    const round = opened?.round ?? { role: editor, sessionId: seat.sessionId!, occupancyGeneration: seat.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
    const tree = opened?.tree ?? { treeId: round.attemptId, launchId: round.attemptId, treeGeneration: 1 };
    opened ??= prepareMailWake(f.db, tx, f.budget, { round, tree, workspace: studio, credentialRefs: [], estimate: estimate(round.attemptId) });
    if (!opened) return;
    const header = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
    const link = { local: host, peer: host, ...header };
    const frame = takeOpen(tx, round.attemptId, link, { header, kind: 'tree.challenge', challenge: 'nonce', tree }, 'build')!;
    consumeOpenPermit(tx, f.budget, frame.permit);
    confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce', bootId: 'boot',
      executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 }, proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    return { round, tree, frame, link, intent: opened, target: { round, vendorSessionId, vendorConnectionGeneration: opened.resume?.generation ?? 1 } };
  });
}
type Opened = NonNullable<ReturnType<typeof open>>;

function report(p: Proof, opened: Opened, fact: Record<string, unknown>) {
  return p.f.write(tx => ingestInterventionReport(p.f.db, tx, p.f.budget, opened.link, opened.tree,
    { header: { ...opened.frame.header, sender: host, receiver: host, requestId: randomUUID() }, target: opened.target, ...fact } as Parameters<typeof ingestInterventionReport>[5]));
}
const openedReport = (opened: Opened) => ({ kind: 'driver.roundOpenedV2', openRequestId: opened.frame.header.requestId, sourceRef: 'open/' + opened.round.attemptId,
  workspaceIdentity: { workspace: studio, volumeId: 'volume', fileId: studio.relativePath },
  session: { tree: opened.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
  runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription', accountRef: opened.frame.permit.binding.accountRef,
    accountConfigVersion: opened.frame.permit.binding.accountConfigVersion, actualDriverVersion: opened.frame.permit.binding.driverVersion,
    configurationDigest: 'cfg' }, actualModel: opened.frame.permit.binding.model });
const terminal = (opened: Opened, fields: Record<string, unknown>) => ({ kind: 'driver.terminal', sourceRef: 'end/' + opened.round.attemptId, ...fields });

// The outgoing occupant establishes its vendor session in one ordinary round and goes idle.
function establish(p: Proof) {
  p.f.post(scope, 'first', studio, editor);
  const first = open(p)!;
  report(p, first, openedReport(first));
  report(p, first, terminal(first, { state: 'completed', finalText: 'first done' }));
  return first;
}

// The writing round, admitted only through the held dispatch, with the summary frozen in its intent.
function openSummary(p: Proof, handoffId: string) {
  return open(p, tx => {
    const round = { role: editor, sessionId: 'old', occupancyGeneration: 1, attemptId: randomUUID(), roundId: randomUUID() };
    return prepareMailWake(p.f.db, tx, p.f.budget, { round, tree: { treeId: round.attemptId, launchId: round.attemptId, treeGeneration: 1 },
      workspace: studio, credentialRefs: [], summary: { handoffId, nowMs: p.clock.now }, resume: { vendorSessionId: 'old', generation: 2 },
      estimate: estimate(round.attemptId) });
  });
}

const failedAt = (reason: string) => ({ status: 'failed', error: { location: 'handoff.summary.' + reason, retry: reason === 'accountOffline' ? 'loginAgain' : 'correctInput' } });

it.each(['replace', 'selectAgent'] as const)('accepts boolean carryContext (true=carry, false=summary) and rejects old mode on an occupied seat through %s', async entry => {
  for (const carryContext of [true, false]) {
    const p = proof();
    const receipt = await p.entries[entry](carryContext);
    expect(receipt).toMatchObject({ status: carryContext ? 'applied' : 'received', actionId: expect.any(String) });
    const id = String((receipt as { actionId: string }).actionId);
    if (!carryContext) {
      // The outgoing Agent keeps its seat, session and tokens. Only ordinary dispatch is held.
      expect(p.row('occupancy.summary', editor.roleId)).toMatchObject({ handoffId: id, phase: 'waiting', session: { sessionId: 'old' } });
      expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1, sessionId: 'old' });
      expect(p.row('occupancy.dispatch', editor.roleId)).toMatchObject({ paused: true });
      expect(p.row('occupancy.handoff', id)).toBeUndefined();
      // Any second change waits for this handoff to close.
      expect(await p.entries.replace(true)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    } else {
      expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 2 });
      expect(p.row('occupancy.handoffInput', id)).toMatchObject({ input: { mode: 'carry' } });
      expect(p.row('occupancy.handoff', id)).toBeUndefined();
    }
  }
  // Both entries share the carryContext boolean schema and reject the removed mode enum.
  const replace = devicesValidator('#');
  const harness = harnessValidator('#');
  const wire = (method: string, params: Record<string, unknown>) => ({ protocolMajor: 1, commandId: 'c', method, target: editor, params,
    ...(method !== 'occupancy.replace' && { expectedVersion: 0 }) });
  const params = { replace: { occupancyGeneration: 1, selection: { accountRef: 'a' } },
    selectAgent: { scope, occupancyGeneration: 1, agent: { driverId: 'd', execution: host } } }[entry];
  const check = entry === 'replace' ? replace : harness;
  const method = 'occupancy.' + entry;
  for (const carryContext of [true, false]) expect(check(wire(method, { ...params, carryContext }))).toBe(true);
  expect(check(wire(method, { ...params, carryContext: 'true' }))).toBe(false);
  for (const oldMode of ['carry', 'summary', 'clear']) {
    expect(check(wire(method, { ...params, mode: oldMode }))).toBe(false);
  }
  if (entry === 'replace') expect(replace(wire(method, { ...params, carryContext: false, deviceId: host.deviceId, instanceId: host.instanceId,
    workspace: studio }))).toBe(true);
});

it('requires an explicit carryContext on an occupied seat change and allows omitting it for a first binding or Agent', async () => {
  const p = proof();
  // occupancy.replace requires carryContext on the device schema; occupancy.selectAgent rejects missing carryContext when changing account.
  expect(await p.entries.replace(undefined)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params' } });
  expect(await p.entries.selectAgent(undefined)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.carryContext' } });
  expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1, sessionId: 'old' });
  const idle = { ...editor, roleId: 'idle' };
  p.f.write(tx => p.f.configure(tx, idle, scope, '空岗', 1));
  expect(await p.send('occupancy.selectAgent', { scope, occupancyGeneration: 0, agent: { driverId: 'first', execution: host }, loginRef: 'unknown' }, { version: 0, target: idle }))
    .toMatchObject({ error: { code: 'NOT_FOUND' } });
  const selected = await p.send('occupancy.selectAgent', { scope, occupancyGeneration: 0, agent: { driverId: 'first', execution: host } },
    { version: 0, target: idle });
  expect(selected).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });
  expect(selected).not.toHaveProperty('actionId');
});

// Fixed input: 6000 context units, 100 output reserve, 50 estimate margin, tools 'memory.graph' (12 characters and bytes),
// settings '岗位设置' (4 characters, 12 bytes) and the heading below (29 characters, 71 bytes).
// By the encoder: 6000 - 4 - 12 - 100 - 29 = 5855. By bytes: 6000 - 12 - 12 - 100 - 50 - 71 = 5755.
const heading = '交接摘要（上一任 Agent 在原会话写的进度和下一步）\n';
it.each([['encoder', { version: 'enc-v1', count: (text: string) => [...text].length }, 5855], ['bytes', undefined, 5755]] as const)(
  'fits a summary that exactly fills the room and rejects one unit more (%s)', (_name, encoder, room) => {
    const input = { settings: '岗位设置', settingsVersion: 'v1', mailbox: editor, memoryTools: ['memory.graph'] };
    expect(summaryRoom(capacity, input, encoder)).toBe(room);
    const fits = 'a'.repeat(room);
    const ok = summaryHandoffInput({ handoffId: 'h', target: capacity, input, reply: fits }, encoder);
    expect(ok).toMatchObject({ ok: true, mode: 'summary', measurement: encoder ? { kind: 'encoder', version: 'enc-v1' } :
      { kind: 'estimate', version: 'utf8-bytes-v1' }, input: { mode: 'summary', body: heading + fits } });
    expect(summaryHandoffInput({ handoffId: 'h', target: capacity, input, reply: fits + 'a' }, encoder)).toMatchObject({ ok: false, reason: 'inputTooLarge' });
    expect(summaryHandoffInput({ handoffId: 'h', target: capacity, input, reply: ' \n ' }, encoder)).toEqual({ ok: false, reason: 'emptyReply' });
  });

it('writes the summary in the original session, keeps mail queued and hands the verbatim reply to the successor', async () => {
  const p = proof();
  establish(p);
  p.f.post(scope, 'waiting', studio, editor);
  const receipt = await p.entries.replace(false, 'switch');
  const id = String((receipt as { actionId: string }).actionId);
  expect(p.advance()).toBe(p.clock.now + 30 * minute);
  // Ordinary dispatch stays held: an ordinary wake admits nothing.
  expect(open(p)).toBeUndefined();
  const writing = openSummary(p, id)!;
  const summaryRow = p.row('occupancy.summary', editor.roleId) as SummaryHandoff;
  expect(summaryRow).toMatchObject({ phase: 'opening', attemptId: writing.round.attemptId, writeUntil: p.clock.now + 10 * minute });
  // The only input is the writing request under the handoff ID; the queued letter is not taken.
  expect(writing.frame.inputs).toEqual([{ kind: 'occurrence', occurrenceId: id, scope, prompt: summaryRow.prompt }]);
  expect(summaryRow.prompt).toContain('不能超过 ' + summaryRow.capacity!.room + ' 个计量单位');
  expect(p.row('execution.mailIntent', writing.round.attemptId)).toMatchObject({ messageIds: [], summary: { handoffId: id } });
  report(p, writing, openedReport(writing));
  expect(p.row('occupancy.summary', editor.roleId)).toMatchObject({ phase: 'opening' });
  report(p, writing, { kind: 'driver.cancelReady', evidenceRef: 'ready/' + id });
  expect(p.row('occupancy.summary', editor.roleId)).toMatchObject({ phase: 'writing' });
  const reply = '在做：校对第三章。做到：第 12 页。接下来：把批注发回作者。';
  report(p, writing, terminal(writing, { state: 'completed', finalText: reply }));
  p.advance();
  await p.placement.resume(id);
  // One appointment, published with the summary as its first input. The step is gone and the receipt is terminal.
  expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 2 });
  expect(p.releases).toHaveLength(1);
  expect(p.row('occupancy.summary', editor.roleId)).toBeUndefined();
  expect(p.row('occupancy.handoff', id)).toBeUndefined();
  const terminalReceipt = p.stored('switch');
  expect(terminalReceipt).toMatchObject({ status: 'applied', actionId: id, result: { state: 'active', occupancyGeneration: 2 } });
  expect(await p.entries.replace(false, 'switch')).toEqual(terminalReceipt);
  const first = p.row('occupancy.handoffInput', id)!.input as FirstInput;
  expect(first).toMatchObject({ mode: 'summary', handoffId: id, input: { body: heading + reply } });
  expect(handoffPrompt(first)).toContain(heading + reply);
  // The reply stays as the original of the outgoing round; the letter is still waiting for the successor.
  expect(p.f.db.prepare("SELECT value_json->>'$.body' AS body FROM current_rows WHERE domain='execution.finalEvidence' AND value_json->>'$.kind'='reply' AND value_json->>'$.round.attemptId'=?")
    .get(writing.round.attemptId)?.body).toBe(reply);
  const delivery = p.row('conversations.roundDelivery', roundDeliveryRef('waiting', editor).id);
  expect(delivery).toMatchObject({ state: 'queued' });
  expect(delivery).not.toHaveProperty('round');
  expect(available(p.f.db, editor).map(m => m.messageId)).toEqual(['waiting']);
  expect(p.row('occupancy.dispatch', editor.roleId)).toMatchObject({ paused: false });
  // The successor's first round takes the letter with the summary; delivery confirmed, the pending input is cleared.
  const successor = open(p, undefined, 'fresh')!;
  expect(successor.round).toMatchObject({ occupancyGeneration: 2 });
  expect(successor.intent.messageIds).toEqual(['waiting']);
  expect(p.row('occupancy.handoffInput', id)).toMatchObject({ attemptId: successor.round.attemptId });
  report(p, successor, openedReport(successor));
  report(p, successor, { kind: 'driver.consumed', messageIds: ['waiting'], vendorRequestId: 'input/next', evidenceRef: 'echo/next' });
  expect(p.row('occupancy.handoffInput', id)).toBeUndefined();
  expect(p.f.db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.finalEvidence' AND value_json->>'$.body'=?").get(reply)).toBeDefined();
});

it.each([
  ['interrupted', { state: 'interrupted' }],
  ['emptyReply', { state: 'completed', finalText: '   ' }],
  ['accountOffline', { state: 'failed', error: { code: 'ACCOUNT_LOGIN_REQUIRED', vendorReason: 'logged out', evidenceLevel: 'direct' } }],
  ['roundFailed', { state: 'failed', error: { code: 'VENDOR_ERROR', vendorReason: 'overloaded', evidenceLevel: 'direct' } }],
  ['inputTooLarge', { state: 'completed', finalText: '长'.repeat(3000) }],
] as const)('fails a summary that ends %s and keeps the original appointment', async (reason, fields) => {
  const p = proof();
  establish(p);
  // Some seats were already paused by the owner. A failure restores exactly the earlier setting.
  const paused = reason === 'interrupted' || reason === 'inputTooLarge';
  if (paused) p.f.write(tx => tx.apply({ rows: [{ ref: { domain: 'occupancy.dispatch', id: editor.roleId }, expectedVersion: 0,
    next: { version: 1, value: { role: editor, paused: true, version: 1 } } }] }));
  const receipt = await p.entries.replace(false, 'switch');
  const id = String((receipt as { actionId: string }).actionId);
  const writing = openSummary(p, id)!;
  report(p, writing, openedReport(writing));
  report(p, writing, terminal(writing, fields));
  // A first terminal decides the handoff directly; it never passes through writing.
  expect(p.row('occupancy.summary', editor.roleId)).toMatchObject({ phase: 'opening' });
  p.advance();
  expect(p.stored('switch')).toMatchObject({ ...failedAt(reason), actionId: id });
  expect(await p.entries.replace(false, 'switch')).toEqual(p.stored('switch'));
  expect(p.row('occupancy.summary', editor.roleId)).toBeUndefined();
  expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1, sessionId: 'old' });
  // The owner's earlier setting is kept; the initiator can choose carryContext: true without automatic fallback.
  expect(p.row('occupancy.dispatch', editor.roleId)).toMatchObject({ paused });
  if (reason === 'inputTooLarge') expect(p.f.db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.finalEvidence' AND value_json->>'$.kind'='reply' AND value_json->>'$.body'=?")
    .get(fields.finalText)).toBeDefined();
  expect(await p.entries.replace(true)).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
});

it('fails on its deadlines, without target capacity, and when the original session refuses to continue', async () => {
  // Waiting: the original round is still running when the wait deadline passes.
  const busy = proof();
  busy.f.post(scope, 'first', studio, editor);
  const running = open(busy)!;
  report(busy, running, openedReport(running));
  const waiting = await busy.entries.replace(false, 'wait');
  expect(openSummary(busy, String((waiting as { actionId: string }).actionId))).toBeUndefined();
  busy.clock.now += 30 * minute - 1;
  busy.advance();
  expect(busy.row('occupancy.summary', editor.roleId)).toMatchObject({ phase: 'waiting' });
  busy.clock.now += 1;
  busy.advance();
  expect(busy.stored('wait')).toMatchObject(failedAt('waitTimeout'));
  expect(busy.row('occupancy.dispatch', editor.roleId)).toMatchObject({ paused: false });
  expect(busy.row('occupancy.placement', editor.roleId)?.dispatchAfterRelease).toBeUndefined();
  // The running round continues and still reports into its seat.
  report(busy, running, terminal(running, { state: 'completed', finalText: 'done' }));
  expect(busy.row('occupancy.attempt', running.round.attemptId)).toMatchObject({ terminalSourceId: 'end/' + running.round.attemptId });

  // Writing: the summary round opened but produced nothing in time. Late evidence is kept on the round only.
  const slow = proof();
  establish(slow);
  const late = await slow.entries.replace(false, 'slow');
  const writing = openSummary(slow, String((late as { actionId: string }).actionId))!;
  slow.clock.now += 10 * minute;
  slow.advance();
  expect(slow.stored('slow')).toMatchObject(failedAt('writingTimeout'));
  report(slow, writing, terminal(writing, { state: 'completed', finalText: 'late summary' }));
  slow.advance();
  expect(slow.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1 });
  expect(slow.stored('slow')).toMatchObject(failedAt('writingTimeout'));

  // No capacity evidence for the target: rejected before acceptance without pausing dispatch.
  const unknown = proof({});
  establish(unknown);
  const rejectedUnknown = await unknown.entries.selectAgent(false, 'unknown');
  expect(rejectedUnknown).toMatchObject(failedAt('capacityUnknown'));
  expect(rejectedUnknown).not.toHaveProperty('actionId');
  expect(unknown.row('occupancy.summary', editor.roleId)).toBeUndefined();
  expect(unknown.row('occupancy.dispatch', editor.roleId)).toBeUndefined();
  expect(unknown.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1 });

  // The target leaves no room for any summary: rejected before acceptance without pausing dispatch.
  const tight = proof({ capacity: { ...capacity, contextTokens: 200 } });
  establish(tight);
  const full = await tight.entries.replace(false, 'tight');
  expect(full).toMatchObject(failedAt('inputTooLarge'));
  expect(full).not.toHaveProperty('actionId');
  expect(tight.row('occupancy.summary', editor.roleId)).toBeUndefined();
  expect(tight.row('occupancy.dispatch', editor.roleId)).toBeUndefined();
  expect(openSummary(tight, 'tight')).toBeUndefined();
  expect(tight.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1 });

  // The executor proved the original session cannot continue: the session is reported unavailable.
  const refused = proof();
  establish(refused);
  const gone = await refused.entries.selectAgent(false, 'gone');
  const opened = openSummary(refused, String((gone as { actionId: string }).actionId))!;
  refused.f.write(tx => recordResumeRefusal(tx, tx.readRow({ domain: 'execution.mailIntent', id: opened.round.attemptId })!.value as MailIntent,
    { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing', correlationId: 'x', retry: 'none' }));
  refused.advance();
  expect(refused.stored('gone')).toMatchObject(failedAt('sessionUnavailable'));
  expect(refused.f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.sourceId'=?")
    .get(opened.round.attemptId)?.n).toBe(0);
});

it('prepares the local summary round in the original session: the live idle tree, else a cold resume, never a blank session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g18-local-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const p = proof({ capacity }, root);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'engine', buildId: 'build' } as Start;
  const prepare = (idle = new Map<string, IdleRound>()) => p.f.write(tx => {
    const source = selectLocalMail(p.f.db, tx, editor);
    const prepared = source && prepareLocalInput({ options, db: p.f.db, idle }, tx, editor, source);
    return prepared && { request: prepared.request, finished: prepared.finish({} as MailIntent) };
  });
  const id = async (commandId: string) => String((await p.entries.replace(false, commandId) as { actionId: string }).actionId);

  // The original generation never opened a vendor session: the handoff fails with no round, attempt or reservation.
  await id('never');
  expect(prepare()).toBeUndefined();
  p.advance();
  expect(p.stored('never')).toMatchObject(failedAt('sessionNotEstablished'));
  expect(p.f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain IN ('occupancy.attempt','budget.reservation')").get()?.n).toBe(0);

  // No live tree: a new tree resumes the last verified handle with the next connection generation.
  const first = establish(p);
  const handoffId = await id('cold');
  const cold = prepare()!;
  expect(cold.request).toMatchObject({ round: { role: editor, sessionId: 'old', occupancyGeneration: 1 }, summary: { handoffId },
    resume: { vendorSessionId: 'old', generation: 2 } });
  expect(cold.request.tree.launchId).not.toBe(first.tree.launchId);
  expect(cold.finished.reuse).toBeUndefined();
  // A live idle tree of the same session and configuration is used as it is, without a resume.
  const tree = { treeId: 'idle', launchId: 'idle', treeGeneration: 1 };
  const live: IdleRound = { tree, generation: 1, proxyHeader: first.frame.header, configuration: cold.finished.configuration, systemPrompt: 'kept',
    through: 0, cliSecret: 'secret', occupancyGeneration: 1 };
  const reused = prepare(new Map([[editor.roleId, live]]))!;
  expect(reused.request.tree).toEqual(tree);
  expect(reused.request).not.toHaveProperty('resume');
  expect(reused.finished).toMatchObject({ reuse: live, systemPrompt: 'kept' });
  // A local profile that no longer matches the seat cannot continue the session. Logging in again would not help.
  const file = join(root, 'execution.json'), saved = readFileSync(file, 'utf8');
  const profile = JSON.parse(saved);
  for (const [name, changed] of [['driver', { ...profile, accounts: { local: { ...profile.accounts.local, driverVersion: 'newer' } } }],
    ['missing', { accounts: {} }]] as const) {
    const handoff = name === 'driver' ? 'cold' : name;
    if (name !== 'driver') await id(name);
    writeFileSync(file, JSON.stringify(changed));
    refreshExecutionConfig(root);
    expect(prepare()).toBeUndefined();
    p.advance();
    expect(p.stored(handoff)).toMatchObject(failedAt('sessionUnavailable'));
  }
  writeFileSync(file, saved);
  refreshExecutionConfig(root);
  // Only a logged-out account fails the handoff as offline before any round.
  await id('offline');
  const status = { domain: 'occupancy.accountStatus', id: String((p.seat as { accountRef: string }).accountRef) };
  p.f.write(tx => {
    const version = tx.readRow(status)?.version ?? 0;
    tx.apply({ rows: [{ ref: status, expectedVersion: version, next: { version: version + 1, value: { accountRef: status.id, state: 'loginRequired' } } }] });
  });
  expect(prepare()).toBeUndefined();
  p.advance();
  expect(p.stored('offline')).toMatchObject(failedAt('accountOffline'));
  expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1, sessionId: 'old' });
});

it('continues a summary in the live idle tree only while the role\u2019s MCP servers are as that tree has them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-summary-mcp-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const p = proof({ capacity }, root);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'engine', buildId: 'build' } as Start;
  const files = { name: 'files', transport: 'stdio' as const, command: 'files-mcp', args: ['--root', '.'] };
  p.f.write(tx => tx.apply({ rows: setServerRows(tx, files) }));
  p.f.db.prepare("UPDATE current_rows SET value_json=json_set(value_json,'$.organization.settings.mcpServers',json('[\"files\"]')) WHERE domain='organization.role' AND id=?").run(editor.roleId);
  const prepare = (idle = new Map<string, IdleRound>()) => p.f.write(tx => {
    const source = selectLocalMail(p.f.db, tx, editor);
    const prepared = source && prepareLocalInput({ options, db: p.f.db, idle }, tx, editor, source);
    return prepared && prepared.finish({} as MailIntent);
  });
  const first = establish(p);
  await p.entries.replace(false, 'mcp');
  const cold = prepare()!;
  expect(cold.toolServers).toEqual([{ ...files, env: [] }]);
  const live: IdleRound = { tree: { treeId: 'idle', launchId: 'idle', treeGeneration: 1 }, generation: 1, proxyHeader: first.frame.header,
    configuration: cold.configuration, systemPrompt: 'kept', through: 0, cliSecret: 'secret', occupancyGeneration: 1 };
  expect(prepare(new Map([[editor.roleId, live]]))!.reuse).toBe(live);
  // A changed server needs a new tree, which resumes the session with the server as it is now.
  p.f.write(tx => tx.apply({ rows: setServerRows(tx, { ...files, args: ['--root', 'docs'] }) }));
  const changed = prepare(new Map([[editor.roleId, live]]))!;
  expect(changed.reuse).toBeUndefined();
  expect(changed.toolServers).toEqual([{ ...files, args: ['--root', 'docs'], env: [] }]);
});

it('records the successor seat placement only when the summary handoff begins', async () => {
  const p = proof();
  establish(p);
  const params = { occupancyGeneration: 1, selection: { accountRef: p.next }, carryContext: false, deviceId: host.deviceId, instanceId: host.instanceId, workspace: studio };
  const seat = () => p.row('execution.seatPlacement', JSON.stringify([editor.roleId, 2]));
  const run = async (commandId: string, fields: Record<string, unknown>) => {
    const id = String((await p.send('occupancy.replace', params, { id: commandId }) as { actionId: string }).actionId);
    expect(seat()).toBeUndefined();
    const writing = openSummary(p, id)!;
    report(p, writing, openedReport(writing));
    report(p, writing, terminal(writing, fields));
    p.advance();
    await p.placement.resume(id);
  };
  await run('interrupted', { state: 'interrupted' });
  expect(p.stored('interrupted')).toMatchObject(failedAt('interrupted'));
  expect(seat()).toBeUndefined();
  await run('placed', { state: 'completed', finalText: '进度：第 3 章。下一步：交稿。' });
  expect(p.stored('placed')).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });
  expect(seat()).toEqual({ execution: host, workspace: studio });
});

// A received reply waits for the target check. Until it answers, a letter waiting for the seat does not make the
// scheduler launch the seat again and again; the check then closes the handoff as usual.
it('waits for the target check of a received reply without launching the seat again', async () => {
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  const p = proof({ capacity, withTarget: async (_summary, check) => { await answered; return check(); } });
  establish(p);
  const id = String((await p.entries.replace(false, 'switch') as { actionId: string }).actionId);
  p.advance();
  const writing = openSummary(p, id)!;
  report(p, writing, openedReport(writing));
  report(p, writing, terminal(writing, { state: 'completed', finalText: '进度：第 3 章。' }));
  p.f.post(scope, 'waiting', studio, editor);
  expect(recoverWakeWork(p.f.db, p.clock.now).mail).toContainEqual(editor);
  const launches: string[] = [];
  const scheduler = mailSchedule({ options: {} as Start, world, db: p.f.db, state: { active: true, relinquished: false, closing: false },
    commit: p.commit, committed: { postMessage() {} }, recoverPlacement: nowMs => p.placement.advance(nowMs), forget: unused,
    liveControls: new Map(), now: () => p.clock.now, wake: async role => { launches.push(role.roleId); } });
  onTestFinished(() => scheduler.close());
  scheduler.schedule();
  for (let turn = 0; turn < 20; turn++) {
    p.clock.now += minute;
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(launches).toEqual([editor.roleId]);
  expect(p.row('occupancy.summary', editor.roleId)).toMatchObject({ handoffId: id, outcome: { reply: '进度：第 3 章。' } });
  expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 1 });
  answer();
  await vi.waitFor(() => expect(p.stored('switch')).toMatchObject({ status: 'applied', actionId: id, result: { occupancyGeneration: 2 } }));
  expect(p.row('occupancy.summary', editor.roleId)).toBeUndefined();
  // The letter is the successor's.
  scheduler.schedule();
  expect(launches).toEqual([editor.roleId, editor.roleId]);
  expect(available(p.f.db, editor).map(m => m.messageId)).toEqual(['waiting']);
});

it('builds successor prompt from prior material for carryContext=true, summary-only for carryContext=false, and blank context for occupancy.reset', async () => {
  const p = proof();
  const initial = establish(p);
  // 1. carryContext=true on occupancy.selectAgent carries prior original reply into the successor's prompt while preserving mailbox & memory.
  const carried = await p.send('occupancy.selectAgent', {
    scope, occupancyGeneration: 1, agent: { driverId: 'chosen', execution: host }, carryContext: true,
  }, { version: 0 });
  expect(carried).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 2 } });
  const carryInput = p.row('occupancy.handoffInput', String((carried as { actionId: string }).actionId))!.input as FirstInput;
  expect(carryInput.mode).toBe('carry');
  expect((carryInput.mode === 'clear' ? carryInput : carryInput.input).memoryTools).toEqual(['memory.graph']);
  expect(handoffPrompt(carryInput)).toContain('first done');

  // 2. Establish generation 2 session, keep unread mail across summary handoff, and verify carryContext=false sends summary only.
  expect(p.f.post(scope, 'gen2-work', studio, editor)).toMatchObject({ status: 'received' });
  const gen2 = open(p, undefined, 'sess-gen2')!;
  report(p, gen2, openedReport(gen2));
  report(p, gen2, terminal(gen2, { state: 'completed', finalText: '第二任工作原文绝不能直接带走' }));
  expect(p.f.post(scope, 'keep-mail', studio, editor)).toMatchObject({ status: 'received' });

  const summarized = await p.send('occupancy.replace', {
    occupancyGeneration: 2, selection: { accountRef: p.next }, carryContext: false,
  }, { id: 'sum-gen2' });
  expect(summarized).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  const sumId = String((summarized as { actionId: string }).actionId);
  const writing = open(p, tx => {
    const cur = tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as Occupant;
    const round = { role: editor, sessionId: String(cur.sessionId), occupancyGeneration: 2,
      attemptId: randomUUID(), roundId: randomUUID() };
    return prepareMailWake(p.f.db, tx, p.f.budget, { round, tree: { treeId: round.attemptId, launchId: round.attemptId, treeGeneration: 1 },
      workspace: studio, credentialRefs: [], summary: { handoffId: sumId, nowMs: p.clock.now }, resume: { vendorSessionId: 'sess-gen2', generation: 2 },
      estimate: estimate(round.attemptId) });
  }, 'sess-gen2')!;
  report(p, writing, openedReport(writing));
  const summaryText = '交接给下任的新进度';
  report(p, writing, terminal(writing, { state: 'completed', finalText: summaryText }));
  p.advance();
  await p.placement.resume(sumId);

  expect(p.row('occupancy.current', editor.roleId)).toMatchObject({ occupancyGeneration: 3 });
  const sumInput = p.row('occupancy.handoffInput', sumId)!.input as FirstInput;
  expect(sumInput.mode).toBe('summary');
  const sumPrompt = handoffPrompt(sumInput);
  expect(sumPrompt).toContain(heading + summaryText);
  expect(sumPrompt).not.toContain('第二任工作原文绝不能直接带走');
  expect(sumPrompt).not.toContain('first done');
  expect(available(p.f.db, editor).map(m => m.messageId)).toEqual(['keep-mail']);
  expect((sumInput.mode === 'clear' ? sumInput : sumInput.input).memoryTools).toEqual(['memory.graph']);
  expect(initial.tree.launchId).toBeTruthy();

  // 3. Independent occupancy.reset clears context (neither prior original nor prior summary), opens new session, and keeps mailbox + memory.
  const reset = await p.send('occupancy.reset', { occupancyGeneration: 3 });
  expect(reset).toMatchObject({ status: 'applied', result: { state: 'active', occupancyGeneration: 4 } });
  const resetInput = p.row('occupancy.handoffInput', String((reset as { actionId: string }).actionId))!.input as FirstInput;
  expect(resetInput.mode).toBe('clear');
  const resetPrompt = handoffPrompt(resetInput);
  expect(resetPrompt).not.toContain(summaryText);
  expect(resetPrompt).not.toContain('第二任工作原文绝不能直接带走');
  expect(resetPrompt).not.toContain('first done');
  expect((resetInput.mode === 'clear' ? resetInput : resetInput.input).memoryTools).toEqual(['memory.graph']);
  expect(available(p.f.db, editor).map(m => m.messageId)).toEqual(['keep-mail']);
});

it('reads terminal applied and failed summary handoff statuses from occupancy.status for carryContext=false', async () => {
  const subPath = platformLayout().worldDatabase('.', world.worldId).replace(/^(?:\.[\\/])+/, '');
  const { root: dir, db: pooledDb, release } = borrowDiskWorldDb('summary:' + world.worldId, world, subPath, [], false);
  const p = proof({ capacity }, dir, pooledDb);
  const readers = createFinalReaders(new URL('../../target/src/main.js', import.meta.url));
  try {
    establish(p);

    // 1. Closed carryContext=false via occupancy.replace -> applied generation 2.
    const appliedCmd = await p.send('occupancy.replace', {
      occupancyGeneration: 1, selection: { accountRef: p.next }, carryContext: false,
    }, { id: 'status-applied' });
    expect(appliedCmd).toMatchObject({ status: 'received' });
    const appliedId = String((appliedCmd as { actionId: string }).actionId);
    const writing = openSummary(p, appliedId)!;
    report(p, writing, openedReport(writing));
    report(p, writing, terminal(writing, { state: 'completed', finalText: '交接摘要内容' }));
    p.advance();
    await p.placement.resume(appliedId);

    // 2. carryContext=true handoff is NOT returned as a summaryHandoff by occupancy.status({ handoffId }).
    const carryCmd = await p.send('occupancy.replace', {
      occupancyGeneration: 2, selection: { accountRef: p.next }, carryContext: true,
    }, { id: 'status-carry' });
    expect(carryCmd).toMatchObject({ status: 'applied' });
    const carryId = String((carryCmd as { actionId: string }).actionId);

    // 3. Closed carryContext=false via occupancy.selectAgent that fails -> failed reason reported truthfully without fallback.
    expect(p.f.post(scope, 'gen3-work', studio, editor)).toMatchObject({ status: 'received' });
    const gen3 = open(p, undefined, 'sess-gen3')!;
    report(p, gen3, openedReport(gen3));
    report(p, gen3, terminal(gen3, { state: 'completed', finalText: 'gen3 ok' }));
    const currentSeat = p.row('occupancy.current', editor.roleId) as Occupant;
    const failedCmd = await p.send('occupancy.selectAgent', {
      scope, occupancyGeneration: 3, agent: { driverId: 'chosen', execution: host }, carryContext: false,
    }, { id: 'status-failed', version: 3 });
    expect(failedCmd, JSON.stringify(failedCmd)).toMatchObject({ status: 'received' });
    const failedId = String((failedCmd as { actionId: string }).actionId);
    p.f.write(tx => {
      const statusRef = { domain: 'occupancy.accountStatus', id: currentSeat.accountRef };
      const version = tx.readRow(statusRef)?.version ?? 0;
      tx.apply({ rows: [{ ref: statusRef, expectedVersion: version, next: { version: version + 1, value: { accountRef: currentSeat.accountRef, state: 'loginRequired' } } }] });
    });
    const options = { instance: host, endpoint: { instanceRoot: dir, instanceId: host.instanceId }, launch: 'rd-reader', buildId: 'b',
      build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, previous: [] } as Start;
    expect(p.f.write(tx => {
      const source = selectLocalMail(p.f.db, tx, editor);
      return source && prepareLocalInput({ options, db: p.f.db, idle: new Map() }, tx, editor, source);
    })).toBeUndefined();
    p.advance();
    expect(p.stored('status-failed')).toMatchObject(failedAt('accountOffline'));

    const client = readers.finalReader(options, world.worldId);
    const readStatus = (handoffId: string) => client.request({
      kind: 'public',
      caller: owner,
      trustedOwner: true,
      request: { protocolMajor: 1, commandId: 'q-' + handoffId, method: 'occupancy.status', target: editor, params: { handoffId } },
    }) as Promise<{ summaryHandoff?: { handoffId: string; phase: string; occupancyGeneration?: number; reason?: string } }>;

    expect((await readStatus(appliedId)).summaryHandoff).toEqual({ handoffId: appliedId, phase: 'applied', occupancyGeneration: 2 });
    expect((await readStatus(failedId)).summaryHandoff).toEqual({ handoffId: failedId, phase: 'failed', reason: 'accountOffline' });
    expect((await readStatus(carryId)).summaryHandoff).toBeUndefined();
  } finally {
    try { await readers.closeFinalReaders(); } finally { release(); }
  }
});

it('exposes boolean carryContext and independent occupancy.reset over MCP while preserving same-account edits and rejecting legacy mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-sum-mcp-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const p = proof({ capacity }, dir);
  const tools = createSessionTools(publicGroups, p.placement.handlers);
  const byName = new Map((tools.tools as Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>).map(t => [t.name, t]));

  const mcpReplace = byName.get('occupancy_replace')!;
  const mcpSelect = byName.get('occupancy_select_agent')!;
  const mcpReset = byName.get('occupancy_reset')!;
  for (const tool of [mcpReplace, mcpSelect, mcpReset]) {
    const schemaText = JSON.stringify(tool.inputSchema);
    expect(schemaText).not.toContain('"enum":["carry","summary","clear"]');
    expect(tool.description).not.toContain('clear');
  }
  expect(JSON.stringify(mcpReplace.inputSchema)).toContain('"carryContext"');
  expect(JSON.stringify(mcpSelect.inputSchema)).toContain('"carryContext"');
  expect(mcpSelect.description).toContain('carryContext');
  expect(mcpSelect.description).toContain('occupancy_reset');

  const session = {
    ...scope, role: { ...world, roleId: 'ceo' }, execution: host, occupancyGeneration: 1, sessionId: 'ceo-sess',
    tree: { launchId: 'ceo-launch', treeId: 'ceo-tree', treeGeneration: 1 }, tokenDigest: 'secret-token', revoked: false,
  };
  p.f.write(tx => tx.apply(registerSessionToken(session, session.tokenDigest)));
  let rpcSeq = 0;
  async function callMcpTool<T>(name: string, args: Record<string, unknown>, expectRpcError = false): Promise<T> {
    const id = ++rpcSeq;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    const http = 'POST /secret-path HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
    const encoded = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: 'http-' + id }, () => session);
    const json = JSON.parse(Buffer.from(encoded, 'base64').toString().split('\r\n\r\n')[1]!);
    if (expectRpcError) {
      expect(json.error).toBeUndefined();
      expect(json.result?.isError, JSON.stringify(json)).toBe(true);
      return JSON.parse(json.result.content[0].text) as T;
    }
    expect(json.result.isError, JSON.stringify(json.result)).toBe(false);
    return JSON.parse(json.result.content[0].text) as T;
  }

  // Legacy mode rejected by schema validation before handler execution.
  expect(await callMcpTool('occupancy_replace', { target: editor, params: { occupancyGeneration: 1, selection: { accountRef: p.next }, carryContext: true, mode: 'clear' } }, true))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/params/mode' } });
  expect(await callMcpTool('occupancy_select_agent', { target: editor, expectedVersion: 1, params: { agent: { driverId: 'claude', execution: host }, scope, occupancyGeneration: 1, mode: 'carry' } }, true))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/params/mode' } });

  // Same-vendor/account in-session edit without carryContext preserves the existing session and does NOT trigger handoff.
  const kept = await callMcpTool<{ status: string; result: { state: string; sessionId: string; occupancyGeneration: number } }>('occupancy_select_agent', {
    target: editor, expectedVersion: 1, params: { agent: { driverId: 'claude', execution: host }, loginRef: (p.seat as { accountRef: string }).accountRef, scope, occupancyGeneration: 1, reasoningEffort: 'high' },
  });
  expect(kept).toMatchObject({ status: 'applied', result: { state: 'active', sessionId: 'old', occupancyGeneration: 1 } });

  // Account/driver switch without carryContext is rejected at params.carryContext.
  expect(await callMcpTool('occupancy_select_agent', {
    target: editor, expectedVersion: 2, params: { agent: { driverId: 'chosen', execution: host }, scope, occupancyGeneration: 1 },
  }, true)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.carryContext' } });

  // carryContext=true via occupancy_replace and independent occupancy_reset via MCP both succeed.
  expect(p.f.post(scope, 'mcp-mail', studio, editor)).toMatchObject({ status: 'received' });
  const replaced = await callMcpTool<{ status: string; result: { occupancyGeneration: number } }>('occupancy_replace', {
    target: editor, params: { occupancyGeneration: 1, selection: { accountRef: p.next }, carryContext: true },
  });
  expect(replaced).toMatchObject({ status: 'applied', result: { occupancyGeneration: 2 } });

  const reset = await callMcpTool<{ status: string; result: { occupancyGeneration: number; sessionId: string; handoffId: string } }>('occupancy_reset', {
    target: editor, params: { occupancyGeneration: 2 },
  });
  expect(reset).toMatchObject({ status: 'applied', result: { occupancyGeneration: 3 } });
  expect(reset.result.sessionId).not.toBe('old');
  expect(p.row('occupancy.handoffInput', reset.result.handoffId)).toMatchObject({ input: { mode: 'clear' } });
  expect(available(p.f.db, editor).map(m => m.messageId)).toEqual(['mcp-mail']);
});
