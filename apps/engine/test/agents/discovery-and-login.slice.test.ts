import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { HarnessOperations } from '@rawdesk/command-runtime/harness-ports';
import type { LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { agentReaders, worldAgentProfiles, rescanAgents } from '../../src/execution/agent-commands.js';
import { worldPlacement } from '../../src/execution/placement.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { prepareMailWake } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { business, ceo, editor, world, fixture, global, host, owner, repo } from '../support/world.js';

const scan = vi.hoisted(() => vi.fn());
vi.mock('../../src/execution/broker.js', async original => ({ ...await original<object>(), broker: scan }));
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const load = (file: string) => import(pathToFileURL(join(checkout, file)).href);
const run = promisify(execFile);

it('selects each discovered Agent, opens its official login, rescans and admits the waiting message', async () => {
  const { fakeAgent, reapProbes } = await load('apps/supervisor/test/support/fake-agent.ts');
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'rawdesk-i17-agents-')));
  const root = join(directory, 'instances', host.instanceId);
  mkdirSync(root, { recursive: true });
  const stop = new AbortController();
  try {
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    const { startAgentInventory } = await load('apps/supervisor/target/src/agent-inventory.js');
    const { discoverAgents } = await load('apps/supervisor/target/src/agent-discovery.js');
    const bin = join(root, 'fake programs');
    for (const driver of ['claude', 'codex', 'agy']) fakeAgent(join(bin, driver + (process.platform === 'win32' ? '.exe' : '')), root);
    mkdirSync(join(root, '.claude'));
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'apps', 'supervisor', 'config'), { recursive: true });
    copyFileSync(join(checkout, 'apps/supervisor/config/agent-profiles.json'), join(root, 'apps/supervisor/config/agent-profiles.json'));
    writeFileSync(join(root, 'bin/driver-host.js'), "import { appendFileSync } from 'node:fs';" +
      "if (process.argv[2] === '--account-status') appendFileSync('hosts.log', process.pid + '\\n');" +
      'await import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    writeFileSync(join(root, 'exercise-login'), '');
    const inventory = startAgentInventory(root, root, host, stop.signal, () => discoverAgents(root, root, host, stop.signal,
      { platform: process.platform, home: root, env: { PATH: [bin, join(root, 'other'), dirname(process.execPath)].join(delimiter) } }));
    scan.mockImplementation((_options, call) => new Promise((resolve, reject) =>
      inventory.dispatch(call.localAgents, { end(line: string) {
        const reply = JSON.parse(line);
        if (reply.error) reject(reply);
        else resolve(reply.value);
      } })));
    const installed = (await inventory.list()).agents as LocalAgent[];
    expect(installed.map(a => [a.registration.driverId, a.state])).toEqual([
      ['claude', 'loginRequired'], ['codex', 'loginRequired'], ['agy', 'loginRequired'],
    ]);
    for (const found of installed) {
      const f = fixture();
      const { driverId, execution } = found.registration;
      const agent = { driverId, execution };
      const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: driverId,
        buildId: 'fixture', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
      const commit = worldCommit(f.writer, world, owner);
      const profiles = worldAgentProfiles(options, f.db, commit, () => true, () => {});
      try {
        const handlers = worldPlacement({ db: f.db, writer: f.writer, options, commit, closeWorker: f.assignments['occupancy.close'],
          profilesChanged: profiles.publish, committed: { postMessage() {} }, schedule() {}, toolDescriptions: () => '', liveControls: new Map(), idle: new Map() }).handlers;
        const readers = agentReaders(options);
        const read = snapshotReader(f.db);
        const ctx = { caller: owner, signal: stop.signal, world: () => ({ changed: stop.signal, read: async (q = {}) => read(q) }) };
        async function view<M extends 'agents.login' | 'agents.list' | 'agents.bindings'>(method: M, params: Record<string, unknown>) {
          const wire = { protocolMajor: 1, commandId: method, target: world, method, params };
          expect(getValidator('#')(wire)).toBe(true);
          for await (const result of readers[method]!(wire, ctx)) return result as HarnessOperations[M]['result'];
          throw Error('Missing ' + method);
        }
        const cmd = { protocolMajor: 1, commandId: 'select', method: 'occupancy.selectAgent', expectedVersion: 0, target: ceo,
          params: { agent, scope: global, model: 'work-model', occupancyGeneration: 0 } };
        const select = handlers.get(cmd.method)!;
        expect((await view('agents.list', { view: 'agents' })).registered).toEqual([]);
        expect(f.post(global, 'waiting').status).toBe('received');
        const wake = () => prepareRound({ options, world, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, ceo);
        const notices = () => read({ domains: ['owner-inbox.item'] }).rows.map(r => r.row.value);
        expect(wake()).toBeUndefined();
        expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.accountMissing', status: 'open',
          body: expect.stringContaining('没选 Agent') }));
        const receipt = await select(cmd, owner);
        expect(receipt).toMatchObject({ status: 'applied', result: { role: ceo, state: 'selected' } });
        expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.accountMissing', status: 'resolved' }));
        expect(await select(cmd, owner)).toEqual(receipt);
        expect(await select({ ...cmd, commandId: 'stale' }, owner)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
        const role = (await view('agents.bindings', { view: 'agents' })).roles.find(b => b.role.roleId === ceo.roleId);
        expect(role).toMatchObject({ agent, model: 'work-model', bindingVersion: 1 });
        expect(role).not.toHaveProperty('selection');
        const binding = (await view('agents.bindings', {})).roles.find(b => b.role.roleId === ceo.roleId)!;
        expect(binding).toMatchObject({ scope: global, bindingVersion: 1 });
        expect((await view('agents.bindings', { scope: global })).roles).toContainEqual(binding);
        expect((await view('agents.bindings', { scope: business('b') })).roles.find(b => b.role.roleId === ceo.roleId))
          .toMatchObject({ scope: business('b'), source: 'missing' });
        expect(wake()).toBeUndefined();
        expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.ACCOUNT_LOGIN_REQUIRED', status: 'open', body: expect.stringContaining(found.name + ' 需要重新登录') }));
        expect(read({ domains: ['budget.reservation'] }).rows).toHaveLength(0);
        const priorList = await view('agents.list', {});
        expect(priorList).not.toHaveProperty('catalog');
        expect(priorList.agents[0]).not.toHaveProperty('observation');
        const denied = readers['agents.login']!({ protocolMajor: 1, commandId: 'role-login', target: world,
          method: 'agents.login', params: { agent } }, { ...ctx, caller: { ...owner, principal: 'role', subjectId: ceo.roleId } });
        await expect(denied[Symbol.asyncIterator]().next()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
        const launch = await view('agents.login', { agent });
        expect(getValidator('#/definitions/AgentLoginLaunch')(launch)).toBe(true);
        expect(launch.executable).toBe(found.executable);
        expect(launch.env.HOME).toBe(root);
        expect(launch.env).not.toHaveProperty('CODEX_HOME');
        expect(launch.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
        if (driverId === 'agy') expect(launch.args).toEqual(['acp', '--login']);
        await run(launch.executable, launch.args, { env: launch.env, cwd: launch.cwd, timeout: 3500 });
        const rescan = rescanAgents(options, f.writer, commit, profiles.publish);
        const refresh = (commandId: string) => rescan({ protocolMajor: 1, commandId, target: world, method: 'agents.rescan', params: {} }, owner);
        if (driverId === 'agy') {
          writeFileSync(join(root, 'fixture-exhausted'), '');
          expect((await refresh('signed-in-without-quota')).status).toBe('applied');
          expect((await view('agents.list', { view: 'agents' })).catalog!.find(s => s.agent.driverId === driverId))
            .toMatchObject({ authenticated: true, state: 'exhausted' });
          expect(notices().some(n => n.kind === 'execution.ACCOUNT_LOGIN_REQUIRED' && n.status === 'open')).toBe(false);
          expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.ACCOUNT_QUOTA_EXHAUSTED', status: 'open' }));
          expect(wake()).toBeUndefined();
          rmSync(join(root, 'fixture-exhausted'));
        }
        expect((await refresh('scan')).status).toBe('applied');
        const status = (await view('agents.list', { view: 'agents' })).catalog!.find(a => a.agent.driverId === driverId);
        expect(status).toMatchObject({ installed: true, authenticated: true, state: 'available', version: found.version });
        expect(getValidator('#/definitions/AgentStatus')(status)).toBe(true);
        const login = status!.logins[0]!;
        expect(status!.defaultLoginRef).toBe(login.loginRef);
        expect(login.placements).toEqual([{ role: ceo, scope: global }]);
        if (driverId === 'claude') expect(login.state.windows).toBeUndefined();
        else expect(login.state.windows?.[0]?.basis.kind).toBe('reported');
        expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.ACCOUNT_LOGIN_REQUIRED', status: 'resolved' }));
        if (driverId === 'agy')
          expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.ACCOUNT_QUOTA_EXHAUSTED', status: 'resolved' }));
        if (driverId === 'claude') {
          rmSync(join(found.configDir, 'fixture-signed-in'));
          expect((await refresh('lost-again')).status).toBe('applied');
          expect((await view('agents.list', { view: 'agents' })).catalog!.find(a => a.agent.driverId === driverId))
            .toMatchObject({ authenticated: false, state: 'loginRequired', defaultLoginRef: binding.selection!.accountRef });
          expect(wake()).toBeUndefined();
          expect(read({ domains: ['budget.reservation'] }).rows).toHaveLength(0);
          const relogin = await view('agents.login', { agent, loginRef: login.loginRef });
          await run(relogin.executable, relogin.args, { env: relogin.env, cwd: relogin.cwd, timeout: 3500 });
          expect((await refresh('relogin')).status).toBe('applied');
          expect(notices().filter(n => n.kind === 'execution.ACCOUNT_LOGIN_REQUIRED')).toMatchObject([{ status: 'resolved' }]);
        }
        const started = wake();
        expect(started?.config).toMatchObject({ executable: found.executable, configDir: found.configDir, model: 'work-model', accountRef: login.loginRef });
        expect(started?.intent.messageIds).toEqual(['waiting']);
        expect(notices().some(n => n.kind === 'execution.accountMissing' && n.status === 'open')).toBe(false);
        if (driverId === 'claude') {
          expect(f.post(business('a'), 'neighbor-waiting', repo, editor).status).toBe('received');
          expect(prepareRound({ options, world, db: f.db, commit, idle: new Map(), prepareWake: prepareMailWake }, editor)).toBeUndefined();
          expect((await refresh('neighbor')).status).toBe('applied');
          expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.accountMissing', sourceRole: editor, scope: 'node', scopeId: 'a', status: 'open' }));
          expect(notices()).toContainEqual(expect.objectContaining({ kind: 'execution.accountMissing', sourceRole: ceo, scope: 'world', status: 'resolved' }));
        }
      } finally { profiles.close(); f.db.close(); }
    }
  } finally {
    stop.abort();
    vi.unstubAllEnvs();
    try { expect(reapProbes(root)).toEqual([]); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  }
}, 30000);
