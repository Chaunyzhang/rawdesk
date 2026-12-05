import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { limitTargetId, setLimit, ledgerId } from '@rawdesk/budget/limits';
import { scanSchedules, triggerHandlers, recoverWakeWork } from '../../../src/execution/triggers.js';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkRemoteOpenRound, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { readAccountStatus } from '@rawdesk/occupancy/account-status';
import { invalidReportItemId } from '../../../src/execution/ingest.js';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyPlacement } from '../../../src/execution/placement.js';
import { drivePeerRound, prepareRound, reconcileRetiredLaunch } from '../../../src/execution/prepare-round.js';
import type { Launch, PeerExecutionPort, PeerLink } from '../../../src/execution/peer-placement.js';
import { assignmentSettings, budgetFor } from '../../../src/execution/round-config.js';
import { interventionMailHandler } from '../../../src/execution/intervene.js';
import { prepareMailWake, put } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import type { Start } from '../../../src/runtime/writer-config.js';
import { createSessionTools } from '../../../src/mcp/server.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';
import { business, company, editor, fixture, host, owner, studio } from '../../stage-2/task-4/fixture.js';

const execution = { deviceId: 'linux', instanceId: 'blue' };
const workspace = { ownerDeviceId: execution.deviceId, rootId: 'builds', relativePath: '.' };
const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const unused = (): never => { throw Error('Unexpected service call'); };

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-placement-'));
  const hostRoot = join(root, 'host'), peerRoot = join(root, 'executor');
  mkdirSync(hostRoot); mkdirSync(peerRoot);
  const path = join(hostRoot, 'company.db');
  const seed = fixture();
  try { seed.db.prepare('VACUUM INTO ?').run(path); } finally { seed.db.close(); }
  const db = openCompanyDatabase({ path, company });
  const reader = new DatabaseSync(path, { readOnly: true });
  onTestFinished(() => { reader.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const options = { instance: host, endpoint: { instanceRoot: hostRoot }, launch: 'host-process' } as Start;
  const writer = companyTransactions(db, company);
  const commit = companyCommit(writer, company, owner);
  const state = { active: true, closing: false, relinquished: false };
  const subject = { peer: { address: execution, fingerprint: 'a'.repeat(64), mode: 'executor' as const,
    allowedCompanies: [company] }, connectionGeneration: 1 };
  const account = commit('register', tx => {
    const change = registerAccount(tx, { execution, driverId: 'codex', authMode: 'apiKey', configRef: 'official' });
    tx.apply(change.changes);
    put(tx, trustRef(execution), { ...subject, paired: true, decisionId: 'pair' });
    return change.result.accountRef;
  });
  const selection = { accountRef: account, driverId: 'codex', model: 'remote-model' };
  const link: PeerLink = { accountRef: account, company, execution, subject, trustVersion: 1, engineLaunchId: 'host-process',
    connectionGeneration: 1, commandVersions: { 'execution.openRound': 1 }, driverVersion: 'observed-1',
    estimate: { estimatedMicros: 80, windows: [] } };
  const frames: RemoteOpenRound[] = [], lookups: Launch[] = [];
  function row(domain: string, id: string) {
    const r = reader.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    return r && JSON.parse(String(r.value_json));
  }
  const behavior = { online: true, drop: false, known: true, reject: false };
  const peer: PeerExecutionPort = {
    async connect(c, e, ref) {
      expect([c.companyId, e, ref]).toEqual([company.companyId, execution, account]);
      return behavior.online ? structuredClone(link) : undefined;
    },
    async open(channel, frame) {
      const { launch } = frame, { permit } = launch;
      const issued = row('execution.remoteLaunch', permit.binding.round.attemptId);
      expect(issued).toEqual(launch);
      expect(row('budget.reservation', permit.intentId)).toMatchObject({ permit, state: 'reserved' });
      expect(checkRemoteOpenRound(channel, issued, frame)).toBeUndefined();
      writeFileSync(join(peerRoot, launch.header.requestId), JSON.stringify(launch), { flag: 'wx' });
      frames.push(frame);
      if (behavior.drop) throw Error('Lost reply after durable receipt');
      return { state: 'accepted', launch };
    },
    async lookup(channel, original) {
      expect(channel.connectionGeneration).toBe(link.connectionGeneration);
      expect(JSON.parse(readFileSync(join(peerRoot, original.header.requestId), 'utf8'))).toEqual(original);
      lookups.push(original);
      if (behavior.reject) {
        const { header, permit } = original;
        const rejected = { kind: 'driver.openRejected' as const, dispatch: 'notSent' as const,
          attemptId: permit.binding.round.attemptId, permitId: permit.permitId,
          header: { ...header, sender: header.receiver, receiver: header.sender },
          error: { code: 'PROTOCOL_UNSUPPORTED' as const, location: 'execution.openRound', retry: 'none' as const,
            correlationId: header.requestId } };
        writeFileSync(join(peerRoot, header.requestId + '.rejected'), JSON.stringify(rejected));
        return { launch: original, state: 'rejected', rejection: rejected };
      }
      return { launch: original, state: behavior.known ? 'accepted' : 'unknown' };
    },
    async release(channel, seat) {
      expect(channel.subject).toEqual(link.subject);
      expect(channel.execution).toEqual(seat.execution);
      for (const tree of seat.trees) {
        const frame = frames.find(f => f.launch.tree.launchId === tree.launchId);
        expect(frame?.launch.tree).toEqual(tree);
        expect(frame?.launch.permit.binding.round).toMatchObject({ role: seat.role, occupancyGeneration: seat.occupancyGeneration });
      }
      return { released: seat };
    },
  };
  const assignments = assignmentHandlers({ settingsFor: assignmentSettings(options, company, db),
    sessions: { revoke: unused }, artifacts: { registered: unused } });
  const placed = companyPlacement({ peer, db, options, writer, commit, closeWorker: assignments['occupancy.close'],
    idle: new Map(), liveControls: new Map(), committed: { postMessage() {} }, schedule() {}, toolDescriptions: () => '' });
  async function run(method: string, target: RoleAddress, params: Record<string, unknown>, commandId = randomUUID()) {
    const command: WireCommandEnvelope = { protocolMajor: 1, commandId, method, target, params };
    const groups = publicGroups.filter(g => Object.hasOwn(g.operations, method));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.getValidator()(command)).toBe(true);
    return method === 'organization.spawnWorker' ? execute(writer, command, owner, assignments[method]) :
      placed.handlers.get(method)!(command, owner);
  }
  const mail = interventionMailHandler(mailHandlers(presets, company)('conversation.send'));
  function post(target: RoleAddress, id: string) {
    return execute(writer, { commandId: id, protocolMajor: 1, method: 'conversation.send', target: company,
      params: { ...business('a'), conversationId: 'desk/' + target.roleId, recipients: [target], messageId: id, body: id,
        workspace: studio } }, owner, mail);
  }
  function localConfig() {
    writeFileSync(join(hostRoot, 'execution.json'), JSON.stringify({ executable: 'fixture', configDir: 'local', model: 'local-model',
      accountRef: 'legacy', accountConfigVersion: '1', driverVersion: 'local', currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [] }));
  }
  const deps = { peer, options, company, db, commit, state, prepareWake: prepareMailWake, idle: new Map() };
  return { run, row, post, link, frames, lookups, behavior, hostRoot, localConfig, db, writer, commit, deps, selection,
    params: { ...execution, selection, workspace }, spawn: { displayName: 'Worker', presetRoleKey: 'editor' },
    wake: (role: RoleAddress) => drivePeerRound(deps, role) };
}
function applied(receipt: Receipt) {
  expect(receipt).toMatchObject({ status: 'applied' });
  if ('error' in receipt) throw Error(receipt.error.location);
  return receipt.result;
}

it('opens legacy local work and explicitly replaces an offline remote seat before its first send', async () => {
  const f = setup();
  f.localConfig();
  const worker = applied(await f.run('organization.spawnWorker', editor, f.spawn)).role as RoleAddress;
  expect(f.post(worker, 'legacy-mail').status).toBe('received');
  const local = prepareRound(f.deps, worker);
  expect(local?.intent.execution).toEqual(host);
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  expect(f.post(editor, 'queued').status).toBe('received');
  f.behavior.online = false;
  await f.wake(editor);
  expect(f.frames).toHaveLength(0);
  const localAccount = f.commit('registerLocal', tx => {
    const a = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'local' });
    tx.apply(a.changes); return a.result.accountRef;
  });
  applied(await f.run('occupancy.replace', editor, { ...host, workspace: studio, occupancyGeneration: 1, mode: 'clear',
    selection: { accountRef: localAccount } }));
  expect(f.row('occupancy.current', editor.roleId)).toMatchObject({ execution: host, occupancyGeneration: 2 });
});

it('commits a worker reservation before send and reconciles a lost reply by the original launch across reconnect', async () => {
  const f = setup();
  writeFileSync(join(f.hostRoot, 'execution.json'), 'malformed local-only profile');
  const worker = applied(await f.run('organization.spawnWorker', editor, { ...f.spawn, ...f.params })).role as RoleAddress;
  expect(f.row('occupancy.current', worker.roleId)).not.toHaveProperty('workspace');
  expect(f.post(worker, 'local-letter').status).toBe('received');
  f.behavior.drop = true;
  await f.wake(worker);
  expect(f.frames).toHaveLength(1);
  const { launch, inputs } = f.frames[0]!;
  expect(inputs[0]).toMatchObject({ messageId: 'local-letter', workspace: studio });
  expect(launch.workspace).toEqual(workspace);
  expect(launch.permit.binding).toMatchObject({ execution, businessId: 'a', model: 'remote-model', accountRef: f.selection.accountRef });
  const { round } = launch.permit.binding;
  expect(f.row('occupancy.attempt', round.attemptId)).toMatchObject({ state: 'needsReconciliation', inputState: 'possiblySent' });
  expect(f.row('budget.permitUse', launch.permit.permitId)).toBeUndefined();
  expect(f.row('owner-inbox.item', invalidReportItemId(round.attemptId))).toMatchObject({ status: 'open', visibility: 'owner' });
  f.behavior.known = false;
  f.link.connectionGeneration = f.link.subject.connectionGeneration = 2;
  f.commit('reconnect', tx => put(tx, { ...trustRef(execution), domain: 'devices.connection' }, { trustVersion: 1, connectionGeneration: 2 }));
  await f.wake(worker);
  expect(f.row('budget.reservation', launch.permit.intentId).state).toBe('reserved');
  expect(f.row('execution.mailInput', JSON.stringify(['local-letter', worker.roleId])).attemptId).toBe(round.attemptId);
  f.behavior.known = true;
  await f.wake(worker);
  expect(f.lookups).toEqual([launch, launch]);
  expect(f.row('owner-inbox.item', invalidReportItemId(round.attemptId)).status).toBe('resolved');
  expect(f.row('budget.permitUse', launch.permit.permitId)).toBeDefined();
  expect(f.frames).toHaveLength(1);
  expect(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.reservation'").get()?.n).toBe(1);
});

it('rejects missing workspace, mismatched instance and revoked company grants before placement', async () => {
  const f = setup();
  const start = (params: object) => f.run('occupancy.start', editor, { occupancyGeneration: 0, ...params });
  expect(await start({ ...execution, selection: f.selection })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.workspace' } });
  expect(await start({ ...f.params, instanceId: 'other' })).toMatchObject({ error: { code: 'PEER_IDENTITY_MISMATCH' } });
  f.commit('revoke', tx => put(tx, trustRef(execution), { ...tx.readRow(trustRef(execution))!.value, paired: false }));
  expect(await start(f.params)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(f.row('occupancy.current', editor.roleId)).toBeUndefined();
});

it('applies the company 80/100 thresholds to mail and timers while the original business keeps its worker costs', async () => {
  const f = setup();
  const scope = { kind: 'company' as const, scopeId: company.companyId, currency: 'EUR' };
  f.commit('limit', tx => tx.apply(setLimit(tx, { scope, limit: 100 }, { operation: 'budget.setLimit',
    targetId: limitTargetId(scope), targetVersion: 0, controlId: 'owner', decidedAtMs: 1, commandId: 'limit',
    decisionId: 'decision', challengeId: 'challenge', operationDigest: 'a'.repeat(64) })));
  const spawn = async () => applied(await f.run('organization.spawnWorker', editor, { ...f.spawn, ...f.params })).role as RoleAddress;
  const first = await spawn(), second = await spawn(), third = await spawn();
  // A later change to the supervisor's role cannot move the earlier worker's ledger.
  f.commit('moveParent', tx => {
    const ref = { domain: 'organization.role', id: editor.roleId };
    const role = tx.readRow(ref)!.value;
    const organization = role.organization as { values: Record<string, unknown> };
    put(tx, ref, { ...role, businessId: 'b', organization: { ...organization, values: {
      ...organization.values, executionScope: business('b') } } });
  });
  expect(f.post(first, 'first').status).toBe('received');
  await f.wake(first);
  expect(f.row('budget.ledger', ledgerId(scope))).toMatchObject({ reserved: 80, notified: 80 });
  const at = Date.UTC(2026, 11, 1, 8);
  const method = 'wakeups.schedule';
  const rule = { ruleId: 'morning', scope: business('a'), localTime: '2026-12-01T08:00:00', timeZone: 'UTC',
    overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Prepare report' };
  function schedule(role: RoleAddress) {
    const id = randomUUID();
    const result = execute(f.writer, { target: role, method, protocolMajor: 1, commandId: id, params: { ...rule, ruleId: id } },
      owner, triggerHandlers(() => at - 1)[method]);
    applied(result);
    f.commit('scan', tx => scanSchedules(f.db, tx, at, at - 1, 'scan-' + id));
    return recoverWakeWork(f.db, at).occurrences.find(o => o.ruleId === id)!.occurrenceId;
  }
  f.link.estimate.estimatedMicros = 20;
  const timer = schedule(second);
  await drivePeerRound(f.deps, second, undefined, { id: timer, nowMs: at, commandVersions: {} });
  expect(f.frames[1]?.inputs[0]).toMatchObject({ kind: 'occurrence', occurrenceId: timer });
  expect(f.row('budget.ledger', ledgerId(scope))).toMatchObject({ reserved: 100, notified: 100 });
  expect(f.row('budget.ledger', ledgerId({ kind: 'business', scopeId: 'a' }))).toMatchObject({ reserved: 100 });
  const blocked = schedule(third);
  await drivePeerRound(f.deps, third, undefined, { id: blocked, nowMs: at, commandVersions: {} });
  expect(f.row('wakeups.occurrence', blocked)).toMatchObject({ status: 'pending' });
  expect(f.post(third, 'after-brake').status).toBe('received');
  await f.wake(third);
  expect(f.row('conversations.message', 'after-brake').body).toBe('after-brake');
  expect(f.frames).toHaveLength(2);
  const alerts = f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='budget.alert'").get();
  expect(alerts?.n).toBe(2);
  const { permit, header } = f.frames[0]!.launch;
  f.commit('settleOriginal', tx => tx.apply(budgetFor(undefined, f.db).settle(tx, permit.consumptionId, {
    kind: 'driver.terminal', header: { ...header, receiver: header.sender, sender: header.receiver },
    target: { round: permit.binding.round, vendorSessionId: 'session', vendorConnectionGeneration: 1 },
    state: 'completed', sourceRef: 'terminal-1',
  })));
  expect(f.row('budget.ledger', ledgerId({ kind: 'business', scopeId: 'a' }))).toMatchObject({ used: 80, reserved: 20 });
  expect(f.row('budget.ledger', ledgerId({ kind: 'business', scopeId: 'b' }))).toBeUndefined();
});

it('keeps the same seat when capability is missing and releases its hold only on a verified rejection of that launch', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  expect(f.post(editor, 'rejected-letter').status).toBe('received');
  expect(f.commit('accountStatus', tx => readAccountStatus(tx, f.selection.accountRef))).toEqual({
    accountRef: f.selection.accountRef, state: 'unknown' });
  f.link.commandVersions = { 'driver.openRoundV2': 1 };
  await f.wake(editor);
  expect(f.frames).toHaveLength(0);
  f.link.commandVersions = { 'execution.openRound': 1 };
  f.behavior.drop = true;
  await f.wake(editor);
  const { permit } = f.frames[0]!.launch;
  f.behavior.reject = true;
  await f.wake(editor);
  expect(f.frames).toHaveLength(1);
  expect(f.row('budget.reservation', permit.intentId).state).toBe('released');
  expect(f.row('execution.mailInput', JSON.stringify(['rejected-letter', editor.roleId])).attemptId).toBeNull();
  expect(f.row('occupancy.attempt', permit.binding.round.attemptId).state).toBe('released');
});

it('retains the original hold and claimed mail while a remote handoff awaits the outgoing tree', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  expect(f.post(editor, 'in-flight').status).toBe('received');
  f.behavior.drop = true;
  await f.wake(editor);
  f.behavior.online = false;
  const replacement = { ...f.params, occupancyGeneration: 1, mode: 'clear' };
  const id = randomUUID();
  const result = await f.run('occupancy.replace', editor, replacement, id);
  expect(result).toMatchObject({ status: 'received', result: { state: 'pendingHandoff' } });
  const { permit } = f.frames[0]!.launch;
  expect(f.row('occupancy.current', editor.roleId).occupancyGeneration).toBe(1);
  expect(f.row('budget.reservation', permit.intentId).state).toBe('reserved');
  expect(f.row('execution.mailInput', JSON.stringify(['in-flight', editor.roleId])).attemptId).toBe(permit.binding.round.attemptId);
  f.behavior.online = true;
  applied(await f.run('occupancy.replace', editor, replacement, id));
  expect(f.row('occupancy.current', editor.roleId).occupancyGeneration).toBe(2);
  await reconcileRetiredLaunch(f.deps, f.frames[0]!.launch);
  expect(f.lookups).toEqual([f.frames[0]!.launch]);
  expect(f.row('budget.permitUse', permit.permitId)).toBeDefined();
});

it('routes each legacy and qualified placement through the public session tool exactly once', async () => {
  const base = { accountRef: 'account' };
  const methods = [
    ['organization.spawnWorker', { displayName: 'Worker', presetRoleKey: 'editor' }],
    ['occupancy.start', { occupancyGeneration: 0 }],
    ['occupancy.replace', { occupancyGeneration: 1, mode: 'clear', selection: base }],
  ] as const;
  const seen: string[] = [];
  const tools = createSessionTools(publicGroups, new Map(methods.map(([method]) => [method, async command => {
    seen.push(command.commandId); return {};
  }])));
  const session = { role: editor, execution: host, businessId: 'a', occupancyGeneration: 1, sessionId: 'session',
    tokenDigest: 'a'.repeat(64), tree: { launchId: 'l', treeId: 't', treeGeneration: 1 }, revoked: false };
  const sent = [];
  for (const [method, legacy] of methods) {
    for (const params of [legacy, { ...legacy, ...execution, workspace, selection: base }]) {
      const commandId = randomUUID();
      await tools.call({ protocolMajor: 1, commandId, target: editor, method, params }, session);
      sent.push(commandId);
    }
  }
  expect(seen).toEqual(sent);
});

it('uses observed target model capacity for a qualified carry replacement', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  const replacement = { ...f.params, occupancyGeneration: 1, mode: 'carry' };
  expect(await f.run('occupancy.replace', editor, replacement)).toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
  f.link.contextCapacity = { model: 'remote-model', contextTokens: 20000, outputReserveTokens: 1000, estimateMarginTokens: 1000 };
  const successor = applied(await f.run('occupancy.replace', editor, replacement));
  expect(successor).toMatchObject({ state: 'active', occupancyGeneration: 2 });
  expect(f.row('occupancy.current', editor.roleId)).toMatchObject({ model: 'remote-model', driverVersion: 'observed-1' });
});
