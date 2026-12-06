import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { limitTargetId, setLimit, ledgerId } from '@rawdesk/budget/limits';
import * as brokerPort from '../../../src/execution/broker.js';
import * as roleInput from '../../../src/execution/role-input.js';
import { wake } from '../../../src/execution/open-round.js';
import { mailSchedule } from '../../../src/execution/schedule.js';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { consumePermit } from '@rawdesk/budget/reserve';
import { dispatchStatus, setDispatch } from '@rawdesk/occupancy/close-worker';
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
import { occurrenceSelection, nextMailSelection, prepareMailWake, put } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import type { Start } from '../../../src/runtime/writer-config.js';
import { createSessionIdentity } from '../../../src/mcp/identity.js';
import { createSessionTools } from '../../../src/mcp/server.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';
import { business, ceo, company, editor, fixture, host, office, owner, studio } from '../../stage-2/task-4/fixture.js';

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
  const options = { instance: host, endpoint: { instanceRoot: hostRoot }, launch: 'host-process', buildId: 'engine-build' } as Start;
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
  const connects: (string | undefined)[] = [];
  const behavior = { online: true, drop: false, known: true, reject: false };
  const peer: PeerExecutionPort = {
    async connect(c, e, ref, model) {
      connects.push(model);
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
          header: { protocolMajor: 1, sender: channel.execution, receiver: { deviceId: channel.company.deviceId,
            instanceId: channel.company.instanceId }, requestId: header.requestId, engineLaunchId: channel.engineLaunchId,
            connectionGeneration: channel.connectionGeneration },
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
  const placed = companyPlacement({ profilesChanged() {}, peer, db, options, writer, commit, closeWorker: assignments['occupancy.close'],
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
  return { run, row, post, connects, link, frames, lookups, behavior, hostRoot, localConfig, db, writer, commit, deps, selection,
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
  const inputs = vi.spyOn(roleInput, 'settingsFor');
  try {
    applied(await f.run('occupancy.replace', editor, { occupancyGeneration: 1, mode: 'clear', selection: { accountRef: localAccount } }));
    expect(inputs.mock.results.map(call => call.value.workspace)).toEqual([studio, studio]);
  } finally { inputs.mockRestore(); }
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
  expect(f.row('execution.send', launch.permit.binding.round.attemptId).buildId).toBe('engine-build');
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
  expect(f.row('budget.reservation', launch.permit.intentId).state).toBe('reserved');
  expect(f.row('budget.permitUse', launch.permit.permitId)).toBeUndefined();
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

it.each(['company', 'business', 'accountMoney'] as const)('applies %s-only EUR 80/100 thresholds and keeps the original worker costs', async kind => {
  const f = setup();
  const scope = { kind, scopeId: kind === 'company' ? company.companyId : kind === 'business' ? 'a' : f.selection.accountRef, currency: 'EUR' };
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

it('attributes an initial zero limit to the first letter and skips later connections at that limit', async () => {
  const f = setup();
  const scope = { kind: 'business' as const, scopeId: 'a', currency: 'EUR' };
  f.commit('limit', tx => tx.apply(setLimit(tx, { scope, limit: 0 }, { operation: 'budget.setLimit', targetId: limitTargetId(scope),
    targetVersion: 0, controlId: 'owner', decidedAtMs: 1, commandId: 'limit', decisionId: 'limit', challengeId: 'c', operationDigest: 'a'.repeat(64) })));
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  expect(f.post(editor, 'first-at-zero').status).toBe('received');
  await f.wake(editor);
  expect(f.row('budget.ledger', ledgerId(scope))).toMatchObject({ notified: 100, used: 0, reserved: 0 });
  const before = f.connects.length;
  await f.wake(editor);
  expect(f.connects).toHaveLength(before);
  expect(f.frames).toHaveLength(0);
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
  f.link.connectionGeneration = f.link.subject.connectionGeneration = 2;
  f.link.engineLaunchId = 'restarted-host';
  f.commit('reconnect', tx => put(tx, { ...trustRef(execution), domain: 'devices.connection' }, { trustVersion: 1, connectionGeneration: 2 }));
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
  expect(f.row('budget.reservation', permit.intentId).state).toBe('reserved');
  expect(f.row('budget.permitUse', permit.permitId)).toBeUndefined();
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
  const successor = applied(await f.run('occupancy.replace', editor, {
    selection: { accountRef: f.selection.accountRef }, occupancyGeneration: 1, mode: 'carry' }));
  expect(f.connects.at(-1)).toBe('remote-model');
  expect(successor).toMatchObject({ state: 'active', occupancyGeneration: 2 });
  expect(f.row('occupancy.current', editor.roleId)).toMatchObject({ model: 'remote-model', driverVersion: 'observed-1' });
});

it('opens the next session with the verified H-39 registration version', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  const previous = f.row('occupancy.current', editor.roleId);
  f.commit('verifyAccount', tx => {
    const registration = { execution, driverId: 'codex', authMode: 'apiKey' as const, configRef: 'official' };
    const verified = registerAccount(tx, { ...registration, identityEvidenceRef: 'verified' },
      { registration, sourceRef: 'verified', subjectId: 'official-identity' });
    expect(verified.result.accountRef).toBe(f.selection.accountRef);
    tx.apply(verified.changes);
  });
  expect(f.post(editor, 'verified-mail').status).toBe('received');
  await f.wake(editor);
  expect(f.frames[0]?.launch.permit.binding.accountConfigVersion).toBe('2');
  expect(f.row('occupancy.current', editor.roleId).sessionId).not.toBe(previous.sessionId);
});

it('does not undo an already used permit or consume it twice on a late lookup', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  expect(f.post(editor, 'late-reply').status).toBe('received');
  f.behavior.drop = true;
  await f.wake(editor);
  const { permit } = f.frames[0]!.launch;
  f.commit('priorUse', tx => tx.apply(consumePermit(tx, permit)));
  f.behavior.reject = true;
  await f.wake(editor);
  expect(f.row('budget.reservation', permit.intentId).state).toBe('reserved');
  expect(f.row('occupancy.attempt', permit.binding.round.attemptId).state).toBe('needsReconciliation');
  const { header } = f.frames[0]!.launch;
  f.commit('priorSettlement', tx => tx.apply(budgetFor(undefined, f.db).settle(tx, permit.consumptionId, {
    kind: 'driver.terminal', header: { ...header, receiver: header.sender, sender: header.receiver },
    target: { round: permit.binding.round, vendorSessionId: 'session', vendorConnectionGeneration: 1 },
    state: 'completed', sourceRef: 'terminal-before-ack',
  })));
  const ledger = ledgerId({ kind: 'business', scopeId: 'a' });
  expect(f.row('budget.reservation', permit.intentId).state).toBe('settled');
  expect(f.row('budget.ledger', ledger)).toMatchObject({ used: 80, reserved: 0 });
  f.behavior.reject = false;
  await f.wake(editor);
  expect(f.row('budget.ledger', ledger)).toMatchObject({ used: 80, reserved: 0 });
  expect(f.row('execution.peerReceipt', permit.binding.round.attemptId).state).toBe('accepted');
});

function scheduler(f: ReturnType<typeof setup>) {
  const committed = new BroadcastChannel(randomUUID());
  const posted = vi.spyOn(committed, 'postMessage');
  const deps = { ...f.deps, committed, sockets: new Set<import('node:net').Socket>(), liveControls: new Map(),
    sessions: createSessionIdentity(unused, unused), tools: createSessionTools(publicGroups, new Map()),
    messages: new Map(), controlForRound: unused, probes: { observe: unused, pending: unused, recover: unused },
    schedule: () => scheduled.schedule() };
  const scheduled = mailSchedule({ ...deps, forget: unused, liveControls: new Map(),
    // Enter the same wake function as main.ts. Touching a local-only service fails this proof.
    wake: (role, intent, occurrence) => wake(deps, role, intent, occurrence),
    reconcileRetired: launch => reconcileRetiredLaunch(deps, launch) });
  return { ...scheduled, posted, close() { scheduled.close(); committed.close(); } };
}

it('recovers a due remote timer through wake while the local host is unavailable and backs off only unconfirmed work', async () => {
  const f = setup();
  const at = Date.UTC(2026, 11, 1, 8);
  vi.useFakeTimers({ now: at });
  const observe = vi.spyOn(brokerPort, 'broker').mockResolvedValue({ ready: false, generation: 'cold' });
  const s = scheduler(f);
  try {
    applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
    for (const role of [editor, ceo]) {
      applied(execute(f.writer, { method: 'wakeups.schedule', commandId: randomUUID(), protocolMajor: 1, target: role,
        params: { ruleId: role.roleId, scope: business('a'), localTime: '2026-12-01T08:00:00', timeZone: 'UTC',
          overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Scheduled review' } }, owner, triggerHandlers(() => at - 1)['wakeups.schedule']));
    }
    const waiting = applied(await f.run('organization.spawnWorker', editor, { ...f.spawn, ...f.params })).role as RoleAddress;
    f.commit('pause', tx => tx.apply(setDispatch(tx, waiting, true, dispatchStatus(tx, waiting).version).changes));
    expect(f.post(waiting, 'paused-work').status).toBe('received');
    f.behavior.drop = true;
    s.recover();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.frames).toHaveLength(1);
    const { launch, inputs } = f.frames[0]!;
    expect(inputs[0]).toMatchObject({ kind: 'occurrence' });
    expect(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='wakeups.occurrence'").get()?.n).toBe(1);
    expect.soft(f.row('execution.send', launch.permit.binding.round.attemptId).buildId).toBe('engine-build');
    expect.soft(f.connects).toHaveLength(1);
    const posted = s.posted.mock.calls.map(args => args[0]);
    const sequence = (domain: string) => f.db.prepare('SELECT commit_sequence FROM current_rows WHERE domain=? AND id=?')
      .get(domain, launch.permit.binding.round.attemptId)?.commit_sequence;
    expect.soft(posted).toContain(sequence('execution.remoteLaunch'));
    expect.soft(posted).toContain(sequence('occupancy.attempt'));
    await vi.advanceTimersByTimeAsync(4900);
    expect.soft(f.connects).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.lookups).toEqual([launch]);
    expect(f.post(editor, 'in-round').status).toBe('received');
    const scope = { kind: 'accountMoney' as const, scopeId: f.selection.accountRef, currency: 'USD' };
    f.commit('limit', tx => tx.apply(setLimit(tx, { scope, limit: 80 }, { operation: 'budget.setLimit', targetId: limitTargetId(scope),
      targetVersion: 0, controlId: 'owner', decidedAtMs: at, commandId: 'limit', decisionId: 'limit', challengeId: 'c', operationDigest: 'a'.repeat(64) })));
    f.commit('resume', tx => tx.apply(setDispatch(tx, waiting, false, dispatchStatus(tx, waiting).version).changes));
    await vi.advanceTimersByTimeAsync(10000);
    expect.soft(f.connects).toHaveLength(2);
    expect(f.frames).toHaveLength(1);
  } finally { s.close(); observe.mockRestore(); vi.useRealTimers(); }
});

it('recovers a retired rejection through the scheduler and returns the original delivery to nextRound', async () => {
  const f = setup();
  applied(await f.run('occupancy.start', editor, { ...f.params, occupancyGeneration: 0 }));
  expect(f.post(editor, 'returned').status).toBe('received');
  f.behavior.drop = true;
  await f.wake(editor);
  const { launch } = f.frames[0]!, { round } = launch.permit.binding;
  applied(await f.run('occupancy.replace', editor, { ...f.params, occupancyGeneration: 1, mode: 'clear' }));
  const ref = roundDeliveryRef('returned', editor);
  expect(f.row(ref.domain, ref.id).state).toBe('needsReconciliation');
  f.commit('pause-successor', tx => tx.apply(setDispatch(tx, editor, true, dispatchStatus(tx, editor).version).changes));
  f.link.connectionGeneration = f.link.subject.connectionGeneration = 2;
  f.commit('reconnect', tx => put(tx, { ...trustRef(execution), domain: 'devices.connection' }, { trustVersion: 1, connectionGeneration: 2 }));
  f.behavior.reject = true;
  vi.useFakeTimers();
  const s = scheduler(f);
  try {
    s.recover();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.lookups).toEqual([launch]);
    expect(f.row(ref.domain, ref.id).state).toBe('nextRound');
    expect(f.row('occupancy.attempt', round.attemptId).state).toBe('released');
    expect(s.posted).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { s.close(); vi.useRealTimers(); }
});

it('prefers explicit local mail and source directories on a locally placed seat', async () => {
  const f = setup();
  f.localConfig();
  const local = f.commit('registerLocal', tx => {
    const change = registerAccount(tx, { execution: host, driverId: 'claude', authMode: 'subscription', configRef: 'local' });
    tx.apply(change.changes);
    return change.result.accountRef;
  });
  applied(await f.run('occupancy.start', editor, { ...host, workspace: office, occupancyGeneration: 0, selection: { accountRef: local } }));
  expect(f.post(editor, 'same-machine').status).toBe('received');
  f.commit('inspectWorkspace', tx => {
    expect(nextMailSelection(f.db, tx, editor)?.workspace).toEqual(studio);
    const id = 'source-event';
    put(tx, { domain: 'wakeups.occurrence', id }, { role: editor, kind: 'source', status: 'pending', dueAtMs: 1,
      sourceId: 'office-source', eventId: 'change', occurredAt: 1, actionId: 'source-dispatch',
      receipt: { commandId: 'receive-source', commitSequence: tx.commitSequence }, occurrenceId: id, scope: business('a'), workspace: studio });
    expect(occurrenceSelection(f.db, tx, editor, { id, nowMs: 1, boundary: () => true,
      commandVersions: { 'driver.openRoundV2': 1 } })?.workspace).toEqual(studio);
  });
  for (const [accountRef, code] of [['missing', 'NOT_FOUND'], [f.selection.accountRef, 'PEER_IDENTITY_MISMATCH']]) {
    expect(await f.run('organization.spawnWorker', editor, { ...host, ...f.spawn, selection: { accountRef } })).toMatchObject({ error: { code } });
  }
});
