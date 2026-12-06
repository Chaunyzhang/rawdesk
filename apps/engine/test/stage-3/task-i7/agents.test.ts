import { once } from 'node:events';
import { unwatchFile, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { HarnessOperations } from '@rawdesk/command-runtime/harness-ports';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { explicitProfile, readLegacyExecutionConfig, refreshExecutionConfig } from '../../../src/execution/account-config.js';
import { agentReaders, rescanAgents } from '../../../src/execution/agent-commands.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { prepareMailWake, put } from '../../../src/execution/wake.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';
import { ceo, company, fixture, global, host, owner } from '../../stage-2/task-4/fixture.js';

const scan = vi.hoisted(() => vi.fn());
vi.mock('../../../src/execution/broker.js', async importOriginal => ({ ...await importOriginal<object>(), broker: scan }));

it('reads a discovered Agent, registers and binds it, and prepares a real round from the cached profile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i7-engine-'));
  const f = fixture();
  try {
    const defaultSeat = JSON.parse(readFileSync(new URL('../../../../../presets/default/roles/ceo.json', import.meta.url), 'utf8'));
    f.write(tx => put(tx, { domain: 'organization.role', id: ceo.roleId }, { ...defaultSeat, address: ceo }));
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId },
      launch: 'e', buildId: 'b', presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    const registration = { execution: host, driverId: 'codex', authMode: 'subscription' as const, configRef: 'found-codex' };
    const entry = { executable: join(root, 'codex'), configDir: join(root, '.codex'), driverId: 'codex',
      driverVersion: '0.1.0', model: 'official-default', windows: [], estimatedMicros: 10000, currency: 'USD', estimateSource: 'preset' };
    const inventory = { scannedAtMs: 1234, agents: [{ name: 'Codex', state: 'available', registration,
      version: '0.171.0', executable: entry.executable, configDir: entry.configDir }] };
    const file = join(root, 'execution.json');
    const commit = companyCommit(f.writer, company, owner);
    const query = agentReaders(options);
    const reader = snapshotReader(f.db);
    const signal = new AbortController().signal;
    const ctx = { signal, caller: owner, company: () => ({ changed: signal, read: async (q = {}) => reader(q) }) };
    function request(method: string, params = {}) {
      const wire = { method, target: company, params, commandId: method, protocolMajor: 1 };
      expect(publicGroups.find(group => method in group.operations)?.getValidator()(wire)).toBe(true);
      return wire;
    }
    async function view<M extends 'agents.list' | 'agents.bindings'>(method: M) {
      const values = [];
      for await (const value of query[method]!(request(method), ctx)) values.push(value);
      expect(values).toHaveLength(1);
      return values[0] as HarnessOperations[M]['result'];
    }
    const validate = (name: string, result: unknown) => expect(getValidator('#/definitions/' + name)(result)).toBe(true);
    expect(readLegacyExecutionConfig(root)).toBeUndefined();
    scan.mockImplementation(async (_options, payload) => {
      if (payload.localAgents === 'list') return inventory;
      expect(payload.localAgents).toBe('rescan');
      writeFileSync(file, JSON.stringify({ accounts: { [registration.configRef]: entry } }));
      return { scannedAtMs: 1234 };
    });
    const rescan = rescanAgents(options, f.writer, commit);
    const rescanRequest = request('agents.rescan');
    const receipt = await rescan(rescanRequest, owner);
    expect(receipt).toMatchObject({ status: 'applied', result: { scannedAtMs: 1234 } });
    expect(await rescan(rescanRequest, owner)).toEqual(receipt);
    expect(scan).toHaveBeenCalledTimes(1);
    const list = await view('agents.list');
    validate('LocalAgentList', list);
    expect(list).toEqual({ ...inventory, registered: [] });
    const roles = await view('agents.bindings');
    validate('AgentBindings', roles);
    const first = roles.roles.find(r => r.role.roleId === ceo.roleId)!;
    expect(first).toMatchObject({ role: ceo, scope: global, source: 'missing', bindingVersion: 0, occupancyGeneration: 0 });
    const commands = accountHandlers({});
    const reg = execute(f.writer, request('occupancy.registerAccount', list.agents[0]!.registration), owner, commands['occupancy.registerAccount']);
    if ('error' in reg) throw reg.error;
    expect((await view('agents.list')).registered).toEqual([reg.result]);
    const selection = { accountRef: reg.result.accountRef };
    const bind = { protocolMajor: 1, commandId: 'bind', method: 'occupancy.bindAccount', target: first.role,
      expectedVersion: first.bindingVersion, params: { selection, scope: first.scope, occupancyGeneration: first.occupancyGeneration } };
    expect(execute(f.writer, bind, owner, commands['occupancy.bindAccount'])).toMatchObject({ status: 'applied' });
    const bound = await view('agents.bindings');
    expect(bound.roles).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: ceo, source: 'explicit', bindingVersion: 1, selection: { ...selection, driverId: 'codex' } }),
      expect.objectContaining({ source: 'missing', bindingVersion: 0 }),
    ]));
    // Remove the disk source before preparing a round. Both profile readers must use the loaded document.
    renameSync(file, file + '.saved');
    expect(f.post(global, 'first-message').status).toBe('received');
    const wake = prepareRound({ options, company, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo);
    expect(wake?.config).toMatchObject({ executable: entry.executable, configDir: entry.configDir, model: entry.model,
      accountRef: selection.accountRef, accountConfigVersion: '1', officialDefaultModel: true, account: reg.result });
    refreshExecutionConfig(root);
    expect(explicitProfile(root, reg.result, selection)).toBeUndefined();
    const changed = JSON.parse(readFileSync(file + '.saved', 'utf8'));
    changed.accounts[registration.configRef].model = 'test-model';
    writeFileSync(file, JSON.stringify(changed));
    refreshExecutionConfig(root);
    expect(explicitProfile(root, reg.result, selection)).toMatchObject({ model: 'test-model' });
  } finally {
    scan.mockReset();
    f.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('refreshes after atomic replacement of a hand-written profile in a running engine', async () => {
  const { watchExecutionConfig } = await import('../../../src/execution/account-config.js');
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i7-watch-'));
  const watcher = watchExecutionConfig(root);
  try {
    expect(readLegacyExecutionConfig(root)).toBeUndefined();
    // Wait for the watcher's initial ENOENT observation before creating the file.
    await once(watcher, 'change');
    const changed = once(watcher, 'change');
    const original = { executable: 'manual', configDir: 'manual-dir', model: 'manual-model', accountRef: 'legacy',
      accountConfigVersion: '1', driverVersion: 'sdk', currency: 'USD', estimatedMicros: 5, estimateSource: 'holder', windows: [] };
    writeFileSync(join(root, 'next'), JSON.stringify(original));
    renameSync(join(root, 'next'), join(root, 'execution.json'));
    await changed;
    expect(readLegacyExecutionConfig(root)).toEqual(original);
  } finally { unwatchFile(join(root, 'execution.json')); rmSync(root, { recursive: true, force: true }); }
});
