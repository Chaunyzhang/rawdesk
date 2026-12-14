import { EventEmitter, once } from 'node:events';
import { BroadcastChannel } from 'node:worker_threads';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { BrokerNotConnected } from '../../src/execution/broker.js';
import { worldPlacement } from '../../src/execution/placement.js';
import type { HarnessOperations } from '@rawdesk/command-runtime/harness-ports';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { explicitProfile, refreshExecutionConfig, watchExecutionConfig, watchRoundProfiles } from '../../src/execution/account-config.js';
import { agentReaders, rescanAgents, roleAgentBindings } from '../../src/execution/agent-commands.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';
import { BUILTIN_RAW_DEFAULT_RESPONSIBILITY, BUILTIN_RAW_DISPLAY_NAME, BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world';
import { business, ceo, world, fixture, global, host, owner } from '../support/world.js';

const scan = vi.fn();

it('reads a discovered Agent, registers and binds it, and prepares a real round from the cached profile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i7-engine-'));
  const f = fixture();
  const scheduler = new EventEmitter();
  const profiles = watchRoundProfiles(root, new BroadcastChannel(root), () => scheduler.emit('wake'));
  const listener = new BroadcastChannel(root);
  const nextChange = () => once(listener, 'message');
  try {
    const defaultSeat = {
      key: BUILTIN_RAW_ROLE_ID,
      displayName: BUILTIN_RAW_DISPLAY_NAME,
      scope: 'world',
      responsibility: BUILTIN_RAW_DEFAULT_RESPONSIBILITY,
    };
    f.write(tx => put(tx, { domain: 'organization.role', id: ceo.roleId }, {
      ...defaultSeat,
      address: ceo,
      organization: {
        archived: false,
        values: {
          displayName: defaultSeat.displayName,
          executionScope: { scope: 'world', worldId: world.worldId },
          responsibility: defaultSeat.responsibility,
        },
      },
    }));
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId },
      launch: 'e', buildId: 'b', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [], testBroker: scan };
    const registration = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef: 'found-codex' };
    const entry = { executable: join(root, 'codex'), configDir: join(root, '.codex'), driverId: 'codex',
      driverVersion: '0.1.0', model: 'official-default', windows: [], estimatedMicros: 10000, currency: 'USD', estimateSource: 'preset' };
    const inventory = { scannedAtMs: 1234, agents: [{ name: 'Codex', state: 'available', registration,
      version: '0.171.0', executable: entry.executable, configDir: entry.configDir }] };
    const file = join(root, 'execution.json');
    const commit = worldCommit(f.writer, world, owner);
    const prepare = () => prepareRound({ options, world, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo);
    const reminderId = JSON.stringify(['execution.accountMissing', null, ceo.roleId]);
    const reminder = () => f.db.prepare("SELECT value_json ->> '$.status' AS status, commit_sequence AS seq FROM current_rows WHERE domain='owner-inbox.item' AND id=?").get(reminderId);
    const query = agentReaders(options);
    const reader = snapshotReader(f.db);
    const signal = new AbortController().signal;
    const ctx = { signal, caller: owner, world: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
    function request(method: string, params = {}) {
      const wire = { method, target: world, params, commandId: method, protocolMajor: 1 };
      expect(publicGroups.find(group => method in group.operations)?.getValidator()(wire)).toBe(true);
      return wire;
    }
    async function view<M extends 'agents.list' | 'agents.bindings'>(method: M, params = {}) {
      const values = [];
      for await (const value of query[method]!(request(method, params), ctx)) values.push(value);
      expect(values).toHaveLength(1);
      return values[0] as HarnessOperations[M]['result'];
    }
    const validate = (name: string, result: unknown) => expect(getValidator('#/definitions/' + name)(result)).toBe(true);
    expect(f.post(global, 'first-message').status).toBe('received');
    expect(prepare()).toBeUndefined();
    const unbound = reminder();
    expect(unbound?.status).toBe('open');
    scan.mockImplementation(async (_options, payload) => {
      if (payload.localAgents === 'list') return inventory;
      expect(payload.localAgents).toBe('rescan');
      writeFileSync(file, JSON.stringify({ accounts: { [registration.configRef]: entry }, localAgents: inventory.agents }));
      return { scannedAtMs: 1234 };
    });
    const rescan = rescanAgents(options, f.writer, commit, profiles.rescanned);
    const rescanRequest = request('agents.rescan');
    const scanned = Promise.all([nextChange(), once(scheduler, 'wake')]);
    const receipt = await rescan(rescanRequest, owner);
    await scanned;
    expect(receipt).toMatchObject({ status: 'applied', result: { scannedAtMs: 1234 } });
    expect(await rescan(rescanRequest, owner)).toEqual(receipt);
    expect(scan).toHaveBeenCalledTimes(1);
    scan.mockRejectedValueOnce(new BrokerNotConnected());
    await expect(rescan({ ...rescanRequest, commandId: 'offline' }, owner)).rejects.toMatchObject({
      error: { code: 'HOST_OFFLINE', correlationId: 'offline' } });
    const list = await view('agents.list');
    expect(scan).toHaveBeenLastCalledWith(options, { localAgents: 'list' }, signal);
    validate('LocalAgentList', list);
    expect(list).toEqual({ ...inventory, registered: [] });
    const roles = await view('agents.bindings');
    validate('AgentBindings', roles);
    const first = roles.roles.find(r => r.role.roleId === ceo.roleId)!;
    expect(first).toMatchObject({ role: ceo, scope: global, source: 'missing', bindingVersion: 0, occupancyGeneration: 0 });
    await expect(view('agents.bindings', { scope: { ...global, worldId: 'another' } })).rejects.toMatchObject({
      error: { code: 'INVALID_ARGUMENT' } });
    const placement = worldPlacement({ options, db: f.db, writer: f.writer, commit,
      closeWorker: f.assignments['occupancy.close'], liveControls: new Map(), idle: new Map(),
      profilesChanged: profiles.publish, committed: { postMessage() {} }, schedule() {}, toolDescriptions: () => '' });
    const registered = nextChange();
    const reg = await placement.handlers.get('occupancy.registerAccount')!(
      request('occupancy.registerAccount', list.agents[0]!.registration), owner);
    if ('error' in reg) throw reg.error;
    await registered;
    const accounts = (await view('agents.list')).registered;
    expect(accounts).toEqual([reg.result]);
    expect(reminder()).toEqual(unbound);
    const account = accounts[0]!;
    const selection = { accountRef: account.accountRef };
    const bind = { protocolMajor: 1, commandId: 'bind', method: 'occupancy.selectAgent', target: first.role,
      expectedVersion: first.bindingVersion, params: { agent: { driverId: 'codex', execution: host }, loginRef: account.accountRef, scope: first.scope, occupancyGeneration: first.occupancyGeneration } };
    const boundChange = nextChange();
    const boundReceipt = await placement.handlers.get('occupancy.selectAgent')!(bind, owner);
    if ('error' in boundReceipt) throw boundReceipt.error;
    expect(boundReceipt.status).toBe('applied');
    expect(reminder()).toEqual({ status: 'resolved', seq: boundReceipt.commitSequence });
    await boundChange;
    const scoped = (await view('agents.bindings', { scope: business('a') })).roles.find(r => r.role.roleId === ceo.roleId);
    expect(scoped).toMatchObject({ scope: business('a'), source: 'missing' });
    const bound = await view('agents.bindings');
    expect(bound.roles).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: ceo, source: 'explicit', bindingVersion: 1, selection: { ...selection, driverId: 'codex' } }),
      expect.objectContaining({ source: 'missing', bindingVersion: 0 }),
    ]));
    const desktop = await view('agents.bindings', { view: 'desktop' });
    validate('AgentBindings', desktop);
    const selected = desktop.roles.find(r => r.role.roleId === ceo.roleId);
    expect(selected).toMatchObject({ role: ceo, scope: global, bindingVersion: 1, source: 'explicit',
      loginRef: account.accountRef, agent: { driverId: 'codex', execution: host } });
    expect(selected).not.toHaveProperty('selection');
    expect((await view('agents.bindings', { view: 'agents' })).roles.every(r => !('loginRef' in r))).toBe(true);
    const role = { ...ctx, caller: { ...owner, principal: 'role' as const, subjectId: ceo.roleId,
      session: { role: ceo, occupancyGeneration: owner.sourceGeneration, execution: host } } };
    const unauthorized = query['agents.bindings']!(request('agents.bindings', { view: 'desktop' }), role);
    await expect(unauthorized[Symbol.asyncIterator]().next()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    // The binding survives a missing local profile. Rescan repairs it for the pending mail.
    writeFileSync(file, JSON.stringify({ accounts: {} }));
    const lostProfile = once(scheduler, 'wake').then(prepare);
    listener.postMessage('changed');
    expect(await lostProfile).toBeUndefined();
    expect(reminder()?.status).toBe('open');
    const reopened = once(scheduler, 'wake').then(() => {
      // Only the rescanned cache can supply the launch profile at this point.
      renameSync(file, file + '.saved');
      return prepare();
    });
    expect(await rescan({ ...rescanRequest, commandId: 'restore-profile' }, owner)).toMatchObject({ status: 'applied' });
    const wake = await reopened;
    expect(wake?.config).toMatchObject({ executable: entry.executable, configDir: entry.configDir, model: entry.model,
      accountRef: selection.accountRef, accountConfigVersion: '1', officialDefaultModel: true, account: reg.result });
    const intent = f.db.prepare("SELECT commit_sequence AS seq FROM current_rows WHERE domain='execution.mailIntent' AND id=?").get(wake!.intent.round.attemptId);
    expect(intent).toBeDefined();
    expect(reminder()).toEqual({ status: 'resolved', seq: intent!.seq });
    refreshExecutionConfig(root);
    expect(explicitProfile(root, account, selection)).toBeUndefined();
    const changed = JSON.parse(readFileSync(file + '.saved', 'utf8'));
    changed.accounts[registration.configRef].model = 'test-model';
    writeFileSync(file, JSON.stringify(changed));
    refreshExecutionConfig(root);
    expect(explicitProfile(root, account, selection)).toMatchObject({ model: 'test-model' });
    const snapshot = reader({ domains: ['organization.world', 'organization.role', 'occupancy.accountBinding',
      'occupancy.account', 'occupancy.accountConfig', 'occupancy.current'] });
    const seat = { commitSequence: snapshot.watermark, ref: { domain: 'occupancy.current', id: ceo.roleId }, row: { version: 1,
      value: { ...global, sessionId: 'occupied', occupancyGeneration: 7, accountRef: account.accountRef } } };
    const occupied = [...snapshot.rows.filter(r => r.ref.domain !== 'occupancy.current'), seat];
    function ceoBinding(rows: typeof snapshot.rows) {
      return roleAgentBindings(root, world, { ...snapshot, rows }).roles.find(r => r.role.roleId === ceo.roleId);
    }
    expect(ceoBinding(occupied.filter(r => r.ref.domain !== 'occupancy.account'))).toMatchObject({
      source: 'unavailable', scope: global, occupancyGeneration: 7 });
    expect(ceoBinding(occupied.map(r => r.ref.domain === 'occupancy.accountConfig' ?
      { ...r, row: { ...r.row, value: { ...r.row.value, suspected: { key: 'changed', sourceRef: 'official-observation' } } } } : r)))
      .toMatchObject({ source: 'suspectedIdentityChange', occupancyGeneration: 7 });
  } finally {
    profiles.close();
    listener.close();
    scan.mockReset();
    f.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('refreshes after atomic replacement of a hand-written profile in a running engine', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i7-watch-'));
  const listener = new BroadcastChannel(root);
  const initial = once(listener, 'message');
  const watcher = watchExecutionConfig(root, new BroadcastChannel(root), 10);
  const account = { accountRef: 'manual', version: 1, registration: { driverId: 'codex', configRef: 'manual',
    authMode: 'subscription' as const, execution: host } };
  try {
    expect(explicitProfile(root, account, { accountRef: account.accountRef })).toBeUndefined();
    // Wait for the watcher's initial ENOENT observation before creating the file.
    await initial;
    const changed = once(listener, 'message');
    const original = { driverId: 'codex', executable: 'manual', configDir: 'manual-dir', model: 'manual-model',
      driverVersion: 'sdk', currency: 'USD', estimatedMicros: 5, estimateSource: 'holder', windows: [] };
    writeFileSync(join(root, 'next'), JSON.stringify({ accounts: { manual: original } }));
    renameSync(join(root, 'next'), join(root, 'execution.json'));
    await changed;
    const { driverId: _driverId, ...expected } = original;
    expect(explicitProfile(root, account, { accountRef: account.accountRef })).toMatchObject({
      ...expected, accountRef: 'manual', accountConfigVersion: '1' });
  } finally { watcher.close(); listener.close(); rmSync(root, { recursive: true, force: true }); }
});
