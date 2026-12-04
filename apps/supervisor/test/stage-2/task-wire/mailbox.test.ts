import { execFileSync, fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import type { FrameHeader } from '@rawdesk/contracts/driver';
import { pathToFileURL } from 'node:url';
import { proveWakeups, proveWaitRecovery } from './wakeups.js';
import { macOSLayout } from '@rawdesk/contracts/base';
import { engineAt, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { expect, it, vi } from 'vitest';
import { canonicalOwnerJSON, challengeRequest } from '../../../../../packages/command-runtime/src/owner-authorize.js';
import { deviceInventoryRoot, inventoryKey } from '../../../src/inventory.js';
import { hostTrees } from '../../../src/host-trees.js';
import { proveAccountAdmission, provePlacement, proveVendorRecovery } from './placement.js';
import { dispatchControls, hostDispatch } from '../../../src/host-dispatch.js';
import { launchMessages, reportMessages } from '../../../src/host-messages.js';
import { hostSessions, type Host } from '../../../src/host-session.js';

// The sandbox denies the system boot UUID and global kernel limits. Substitute
// these kernel responses only. The process count and both whole-tree samples use libproc.
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    if (args[0] === '--usage' && existsSync(join(dirname(file), 'partial-sample'))) {
      return run(file, args).then(({ stdout }) => ({ stdout: JSON.stringify(JSON.parse(stdout).map((row: object) => ({ ...row, fileDescriptors: null }))) }));
    }
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped };
});

it.each(['placement','accounts','claude-account','agy-account','codex','agy','claude','wakeups','waiting-tool','agy-resume','agy-load','wait-exited','wait-resident','concurrent','clock-race'])('drives %s through a public H-39 mailbox and the real engine report writer', async scenario => {
  const driver = scenario.endsWith('-account') ? scenario.split('-')[0]! : scenario === 'waiting-tool' ? 'claude' : ['placement','accounts','wakeups','concurrent','clock-race'].includes(scenario) ? 'codex'
    : ['agy-resume','agy-load','wait-exited','wait-resident'].includes(scenario) ? 'agy' : scenario;
  const { claudeDriverVersion } = createRequire(resolve('apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk');
  const home = mkdtempSync(join(tmpdir(), 'rd-'));
  const root = macOSLayout.instanceRoot(home, 'wire-' + randomUUID().slice(0, 8));
  mkdirSync(root, { recursive: true });
  const local = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: local.instanceId, instanceRoot: root };
  const sockets = socketDirectory(endpoint), launch = 'engine';
  const hosts = new Map<string, Host>(), connections = new Set<Socket>();
  const key = randomUUID(), cfg = join(root, 'account'), bin = join(root, 'bin');
  const installed = (name: string, source: string) => writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + readFileSync(source, 'utf8'), { mode: 0o700 });
  const registration = { ...local, engineLaunchId: launch };
  const stopping = () => false;
  const errors: unknown[] = [];
  const onError = (error: unknown) => errors.push(String(error));
  const resolvingSeats = new Set();
  const registrations: number[] = [], forgotten: number[] = [];
  let cancelAllocation = false;
  const recordHost = async (pid: number) => {
    registrations.push(pid);
    if (cancelAllocation) resolvingSeats.clear();
    return async () => { forgotten.push(pid); };
  };
  const services = { instanceRoot: root, local, sockets, hosts, stopping, onError, writers: new Map(), transfers: new Map(),
    development: undefined, retire() {}, writerCall: async () => { throw Error('Unexpected handoff'); },
    releaseSeatTree: async () => {}, tools: { forgetHost() {}, adopt() {}, closeToolReports() {} } };
  const messages = new Map(Object.entries({ ...launchMessages(services), ...reportMessages({ ...services, closeToolReports: services.tools.closeToolReports } as any) }));
  const originalV2 = Promise.withResolvers<Host>();
  const waitingLookup = Promise.withResolvers<string>();
  const terminal = Promise.withResolvers<void>();
  const controlled = Promise.withResolvers<any>();
  let lookup: (() => void) | undefined;
  let reconnect: { request: any; identity: any; link: any } | undefined;
  let privateCall: (action: string, value: object) => Promise<any>;
  const handoffFacts: string[] = [];
  if (scenario === 'claude') {
    const report = messages.get('report')!;
    messages.set('report', (s, m) => {
      if (m.params.kind !== 'driver.roundOpenedV2') return report(s, m);
      // The real writer receives the report. Drop its ACK on the old link.
      s.send({ ...m, id: 'lost-ack/' + m.id });
      originalV2.resolve(s.current);
    });
    messages.set('handoffReport', async ({ current }, m) => {
      try {
        const { request, identity, link } = reconnect!;
        const { attemptId } = current.open.permit.binding.round;
        const frame = m.params as { kind: string; header: FrameHeader };
        const result = frame.kind === 'driver.checkpoint'
          ? await privateCall('reconnectCheckpoint', { attemptId, link, identity, checkpoint: frame })
          : await privateCall('reconnectReport', { attemptId, link, tree: current.tree, report: frame });
        handoffFacts.push(frame.kind);
        if (frame.kind === 'driver.roundOpenedV2') {
          expect(frame.header.connectionGeneration).toBe(request.header.connectionGeneration);
          expect(readCheckpoint(current).extraReports.some((r: any) => r.report.kind === frame.kind)).toBe(true);
        }
        current.child.send({ id: m.id, result });
        if (frame.kind === 'driver.terminal') terminal.resolve();
      } catch (error) { onError(error); current.child.send({ id: m.id, error: String(error) }); }
    });
    messages.set('issuedIntervention', ({ current }, m) => {
      waitingLookup.resolve(String(m.params));
      lookup = () => { void privateCall('issuedIntervention', { id: m.params, round: current.open.permit.binding.round,
        link: reconnect!.link }).then(result => current.child.send({ id: m.id, result }),
        error => current.child.send({ id: m.id, error: String(error) })); };
    });
    messages.set('attached', (_s, m) => { if ('error' in m && m.error) onError(m.error); else handoffFacts.push('attached'); });
    messages.set('controlled', (_s, m) => controlled.resolve(m));
    messages.set('retire', ({ current }) => {
      const checkpoint = readCheckpoint(current);
      if (!handoffFacts.includes('attached') || checkpoint.reports.length || checkpoint.extraReports?.length)
        onError('Retired before attachment or durable report drain');
      handoffFacts.push('retire');
    });
  }
  function readCheckpoint(host: Host) {
    return JSON.parse(readFileSync(join(root, 'trees', host.tree.launchId, 'driver.json'), 'utf8'));
  }
  const supervisor = { endpointFor: () => registration, children: new Map() };
  const { releaseSeatTree: releaseTree, treeControl, holder } = hostTrees({ ...services, versionRoot: root, resolvingSeats, supervisor } as any);
  const launchGate = Promise.withResolvers<void>();
  if (scenario === 'concurrent') {
    const launchTree = messages.get('launch')!;
    messages.set('launch', async (session, msg) => {
      if (session.current.seat.role.roleId === 'leader') await launchGate.promise;
      return launchTree(session, msg);
    });
  }
  const serveHost = hostSessions({ ...services, messages } as any);
  const serve = hostDispatch({ ...services, releaseSeatTree: releaseTree, key, resolvingSeats, recordHost, serveHost, handlers: new Map(Object.entries({ ...dispatchControls(services as any), treeControl, holder,
      approval: (_notification: unknown, socket: Socket) => { socket.end(JSON.stringify({ value: null }) + '\n'); } })),
    supervisor } as any);
  let beforeClockJump: (round: Host['open']['permit']['binding']['round']) => Promise<void>;
  let clockShifted = false;
  const wallTime = Date.now;
  const server = createServer(socket => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    const dispatch = () => serve(socket, root, launch).catch(error => { onError(error); socket.destroy(); });
    if (!['wait-exited','clock-race'].includes(scenario)) { void dispatch(); return; }
    // Inject a tree exit between the engine's boundary check and the holder's inspection.
    const chunks: Buffer[] = [];
    const inspect = async () => {
      const chunk = socket.read() as Buffer | null;
      if (!chunk) return;
      chunks.push(chunk);
      const packet = Buffer.concat(chunks);
      const end = packet.indexOf(10);
      if (end < 0) return;
      socket.off('readable', readable);
      const frame = JSON.parse(packet.toString('utf8', 0, end));
      if (scenario === 'clock-race' && frame.wakeGeneration && !clockShifted) {
        clockShifted = true;
        await beforeClockJump(frame.open.permit.binding.round);
        vi.spyOn(Date, 'now').mockImplementation(() => wallTime() + 1500);
      }
      const wait = frame.wakeHost?.wait;
      if (scenario === 'wait-exited' && wait) {
        const host = hosts.get(wait.session.tree.launchId);
        if (host) await releaseTree({ ...host.seat, tree: host.tree });
      }
      socket.unshift(packet);
      await dispatch();
    };
    function readable() {
      void inspect().catch(error => { onError(error); socket.destroy(); });
    }
    socket.on('readable', readable);
  });
  let engine: ReturnType<typeof fork> | undefined, db: DatabaseSync | undefined;
  const workspace = { ownerDeviceId: local.deviceId, rootId: 'office', relativePath: '.' };
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  try {
    const { x, y } = keys.publicKey.export({ format: 'jwk' });
    writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId: 'fixture-owner',
      publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64') }));
    mkdirSync(cfg); mkdirSync(bin); mkdirSync(sockets, { recursive: true });
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(resolve('apps/driver-host/target/src/main.js')).href) + ');');
    installed('vendor', resolve(scenario === 'claude-account' ? 'apps/supervisor/test/stage-2/task-wire/claude-account.cjs' : scenario === 'waiting-tool' ? 'apps/supervisor/test/stage-2/task-wire/background.cjs' : driver === 'claude' ? 'apps/supervisor/test/s1fix/fixture-cli.cjs' : 'apps/supervisor/test/stage-2/task-wire/vendor.cjs'));
    installed('rawdesk-tree-proxy', resolve('apps/supervisor/test/stage-2/task-wire/proxy.cjs'));
    execFileSync('/usr/bin/xcrun', ['clang', '-std=c17','packages/process-platform/native/macos/process-identity.c','-lproc','-o',join(bin,'process-identity')]);
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance: local, key }));
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: root }]));
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { official: { driverId: driver, executable: join(bin, 'vendor'),
      configDir: cfg, ...(driver === 'agy' && { sharedRoot: cfg }), driverVersion: driver === 'claude' ? claudeDriverVersion : 'adapter-test', model: 'fixture-model', currency: 'USD', estimatedMicros: scenario === 'wakeups' ? 1 : 0, estimateSource: 'local-test', windows: [], ...(scenario === 'wakeups' && { credentials: { business: { allowed: 'SOURCE_ALLOWED', ungranted: 'SOURCE_DENIED' } } }) } } }));
    server.listen(join(sockets, 'dispatch-' + launch + '.sock')); await once(server, 'listening');
    const clockModule = join(root, 'test-clock.cjs');
    if (scenario === 'wakeups') {
      writeFileSync(join(root, 'clock-offset'), '0');
      writeFileSync(clockModule, `const now = Date.now;
        Date.now = () => now() + Number(require('node:fs').readFileSync(require('node:path').join(__dirname, 'clock-offset'), 'utf8'));`);
    }
    if (scenario === 'placement' || scenario === 'accounts') {
      const profile = JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8')).accounts.official;
      const accounts: Record<string, unknown> = { official: profile };
      for (const kind of ['codex','agy','claude']) {
        const dir = join(root, kind);
        mkdirSync(dir);
        installed(kind, resolve(kind === 'claude' ? 'apps/supervisor/test/s1fix/fixture-cli.cjs' : 'apps/supervisor/test/stage-2/task-wire/vendor.cjs'));
        accounts[kind] = { ...profile, driverId: kind, executable: join(bin, kind), configDir: dir,
          contextCapacity: { model: 'fixture-model', contextTokens: 1000000, outputReserveTokens: 100, estimateMarginTokens: 100 },
          ...(kind === 'agy' && { sharedRoot: dir }), ...(kind === 'claude' && { driverVersion: claudeDriverVersion }) };
      }
      if (scenario === 'accounts') {
        const configDir = join(root, 'codex-api');
        mkdirSync(configDir);
        accounts['codex-api'] = { ...profile, driverId: 'codex', authMode: 'apiKey', configDir, estimatedMicros: 17 };
      }
      writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts }));
    }
    const startEngine = async (initial: (typeof local & { companyId: string })[] = []) => {
      const sourceEnvironment: Record<string, string> = {};
      for (const company of initial) for (const ref of ['allowed','ungranted']) {
        const hash = createHash('sha256').update(JSON.stringify([company.companyId,'business',local.deviceId,local.instanceId,ref])).digest('hex');
        sourceEnvironment['RAWDESK_CREDENTIAL_' + hash] = 'fixture-' + ref;
      }
      engine = fork(resolve('apps/engine/target/src/main.js'), ['--instance=' + local.instanceId], { cwd: root, execArgv: scenario === 'wakeups' ? ['--require', clockModule] : [],
        env: { PATH: process.env.PATH, HOME: root, RAWDESK_EXECUTION_LINK: key, ...sourceEnvironment }, stdio: ['ignore','ignore','inherit','ipc'] });
      const ready = once(engine, 'message');
      engine.send({ instance: local, endpoint, launch, presets: resolve('presets'), previous: [], initial, buildId: basename(root),
        build: { buildId: 'test', artifactDigest: '1'.repeat(64) } });
      await ready;
    };
    await startEngine();
    const client = engineAt(endpoint, launch);
    const cmd = (method: string, target: any, params: object, version?: number) => client.command({ protocolMajor: 1,
      commandId: randomUUID(), method, target, params, ...(version !== undefined && { expectedVersion: version }) } as any).catch(failure => { throw Error(method + ' ' + JSON.stringify(failure)); }) as Promise<any>;
    const { result: { company } } = await cmd('organization.create', local, { presetId: 'default', workspace });
    db = new DatabaseSync(macOSLayout.companyDatabase(root, company.companyId), { readOnly: true });
    const { result: { accountRef } } = await cmd('occupancy.registerAccount', company, { execution: local, driverId: driver,
      configRef: 'official', authMode: 'subscription' });
    const scope = { scope: 'business', companyId: company.companyId, businessId: 'business' };
    privateCall = async (action, value) => {
      const writer = { company, engineLaunchId: launch, writerEpoch: 1, build: { buildId: 'test', artifactDigest: '1'.repeat(64) } };
      const receipt = await cmd('runtime.writerControl', company, { key, writer, action, value });
      if (receipt.error) throw Error(JSON.stringify(receipt.error));
      return receipt.result;
    };
    const authorise = async (method: string, targetId: string, params: Record<string, unknown>, expectedVersion: number) => {
      const command = { protocolMajor: 1, method, commandId: randomUUID(), target: company, params, expectedVersion };
      const { result: challenge } = await cmd('owner.challenge', company, challengeRequest(command, targetId));
      const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), keys.privateKey).toString('base64') };
      const receipt = await client.command({ ...command, params: { ...params, proof } } as any).catch(failure => { throw Error(method + ' ' + JSON.stringify(failure)); });
      expect(receipt).toMatchObject({ status: 'applied' });
    };
    if (scenario === 'placement' || scenario === 'accounts' || scenario.endsWith('-account')) {
      const roleCall = async (secret: string, method: string, target: typeof company, params: object, expectedVersion?: number) => {
        const commandId = randomUUID();
        return client.command({ protocolMajor: 1, commandId, method: 'session.command', target, params: { secret, command:
          { protocolMajor: 1, commandId, method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) } } } as any);
      };
      const query = (method: string, target: typeof company, params: object) => client.query({ protocolMajor: 1,
        commandId: randomUUID(), method, target, params } as any);
      const f = { company, scope, workspace, root, db, hosts, local, cmd, query, roleCall, authorise, accountRef };
      if (scenario === 'placement') await provePlacement(f);
      else if (scenario === 'accounts') await proveAccountAdmission(f, host => releaseTree({ ...host.seat, tree: host.tree }));
      else await proveVendorRecovery(f, driver, host => releaseTree({ ...host.seat, tree: host.tree }));
      expect(errors).toEqual([]);
      return;
    }
    if (scenario === 'waiting-tool') {
      const role = { ...company, roleId: 'pm' };
      const activity = async () => {
        const snapshot: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query',
          target: company, params: { roleId: role.roleId } } as any);
        return snapshot.events.find((e: any) => e.kind === 'activity.roleSnapshot').data;
      };
      await cmd('occupancy.bindAccount', role, { scope, occupancyGeneration: 0,
        selection: { accountRef, driverId: driver, model: 'fixture-model' } }, 0);
      await cmd('conversation.send', company, { ...scope, workspace, recipients: [role], mentions: [role],
        messageId: 'tool-mail', conversationId: 'shell', body: 'start a background shell' });
      const live = { kind: 'tool', requestId: 'shell-1', state: 'live' };
      await vi.waitFor(async () => expect((await activity()).blockingCalls).toContainEqual(expect.objectContaining(live)), { timeout: 8000 });
      const receipt = await cmd('wakeups.wait', role, { scope, waitId: 'shell', conversationId: 'shell',
        condition: { kind: 'deadline', atMs: Date.now() } });
      expect(receipt.result.round).toMatchObject({ role });
      await vi.waitFor(() => expect(existsSync(join(root, 'parent-interrupted'))).toBe(true));
      await vi.waitFor(async () => {
        const view = await activity();
        expect(view.attemptState).toBe('idle');
        expect(view.terminalSourceId).toBeTruthy();
        expect(view.blockingCalls).toContainEqual(expect.objectContaining(live));
      }, { timeout: 8000 });
      const wake = () => client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'wakeups.status', target: role,
        params: { waitId: 'shell' } } as any) as Promise<any>;
      expect((await wake()).occurrences).toMatchObject([{ status: 'pending' }]);
      const pid = Number(readFileSync(join(root, 'tool-pid'), 'utf8'));
      process.kill(pid, 0);
      await cmd('conversation.send', company, { ...scope, workspace, recipients: [role], mentions: [role],
        messageId: 'owner-followup', conversationId: 'shell', body: 'check the running shell' });
      await vi.waitFor(async () => {
        const next = await activity();
        expect(next.round.attemptId).not.toBe(receipt.result.round.attemptId);
        expect(next.terminalSourceId).toBeTruthy();
        expect(next.blockingCalls).toContainEqual(expect.objectContaining(live));
      }, { timeout: 8000 });
      expect((await wake()).occurrences).toMatchObject([{ status: 'pending' }]);
      process.kill(pid, 'SIGTERM');
      await vi.waitFor(async () => {
        const [occurrence] = (await wake()).occurrences;
        expect(occurrence.status).toBe('dispatched');
        const successor = await activity();
        expect(successor.round).toEqual(occurrence.round);
        expect(successor.terminalSourceId).toBeTruthy();
        expect(successor.blockingCalls).not.toContainEqual(expect.objectContaining(live));
      }, { timeout: 10000 });
      expect(errors).toEqual([]);
      return;
    }
    beforeClockJump = async round => {
      const registered = await cmd('wakeups.wait', round.role, { scope, waitId: 'during-start',
        condition: { kind: 'deadline', atMs: Date.now() + 120000 } });
      expect(registered.result.round).toEqual(round);
    };
    if (['agy-resume','agy-load','wait-exited','wait-resident','concurrent','clock-race'].includes(scenario)) {
      await proveWaitRecovery(scenario, { company, scope, workspace, root, hosts, db, cmd, accountRef, driver, unblock: launchGate.resolve });
      if (scenario === 'clock-race') expect(clockShifted).toBe(true);
      expect(errors).toEqual([]);
      return;
    }
    if (scenario === 'wakeups') {
      const discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
        if (frame.kind === 'discover') yield registration;
      });
      try {
        await proveWakeups({ company, scope, workspace, root, home, cmd, authorise, hosts, db, accountRef, async restart() {
          const exited = once(engine!, 'exit');
          engine!.kill('SIGKILL'); await exited;
          // The normal supervisor has completed discovery and now registers the original writer.
          rmSync(join(sockets, macOSLayout.engineSocket(launch)), { force: true });
          await startEngine([company]);
          await privateCall('run', {});
        } });
      } finally { await discovery.close(); }
      expect(errors).toEqual([]);
      return;
    }
    for (const id of driver === 'claude' ? ['pm'] : ['pm', 'leader']) {
      const role = { ...company, roleId: id };
      await cmd('occupancy.bindAccount', role, { scope, occupancyGeneration: 0, selection: { accountRef, driverId: driver, model: 'fixture-model' } }, 0);
      await cmd('conversation.send', company, { ...scope, workspace, recipients: [role], mentions: [role], messageId: id, conversationId: id, body: 'mail-' + id });
    }
    const state = () => db!.prepare("SELECT value_json FROM current_rows WHERE domain IN ('occupancy.attempt','execution.reconnect')").all().map(r => JSON.parse(String(r.value_json)));
    if (driver === 'claude') {
      const host = await originalV2.promise;
      const { round } = host.open.permit.binding;
      const row = (domain: string, id: string) => JSON.parse(String(db!.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id)?.value_json ?? 'null'));
      await vi.waitFor(() => expect(row('execution.vendorRound', round.attemptId)).toBeTruthy());
      const { request } = await privateCall('beginReconnect', { attemptId: round.attemptId });
      const { identity } = row('execution.send', round.attemptId);
      reconnect = { request, identity: { ...identity, header: request.header, challenge: request.challenge, activeRound: round },
        link: { local, peer: local, engineLaunchId: launch, connectionGeneration: request.header.connectionGeneration } };
      host.child.send({ method: 'reattach', registration, challenge: { ...request, kind: 'driver.handshake' } });
      await vi.waitFor(() => {
        expect(errors).toEqual([]);
        expect(handoffFacts).toContain('attached');
        expect(handoffFacts).toContain('driver.accepted');
        expect(readCheckpoint(host).extraReports ?? []).toHaveLength(0);
      }, { timeout: 5000 });
      const reply = await cmd('conversation.send', company, { ...scope, workspace, recipients: [round.role], mentions: [round.role],
        conversationId: 'pm', messageId: 'late', body: 'late intervention' });
      expect(reply.error).toBeUndefined();
      const requestId = await waitingLookup.promise;
      const prompt = readFileSync(join(cfg, 'pm.ndjson'), 'utf8').trim().split('\n').map(x => JSON.parse(x)).find(r => r.prompt);
      writeFileSync(join(cfg, 'finish-' + prompt.prompt), '');
      await terminal.promise;
      lookup!();
      expect(await controlled.promise).toMatchObject({ result: { state: 'notSent', sourceRef: requestId } });
      await vi.waitFor(() => {
        const intents = db!.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent'").all().map(r => JSON.parse(String(r.value_json)));
        expect(intents.some(i => i.round.attemptId !== round.attemptId && i.messageIds.includes('late'))).toBe(true);
      }, { timeout: 5000 });
      await vi.waitFor(() => expect(handoffFacts).toContain('retire'));
      expect(handoffFacts.filter(f => f === 'driver.roundOpenedV2')).toHaveLength(1);
      expect(errors).toEqual([]);
      return;
    }
    const sampleDir = join(root, 'host-measurements');
    const leader = { ...company, roleId: 'leader' };
    const cancelReady = () => db!.prepare("SELECT value_json FROM current_rows WHERE domain='execution.cancelReady' AND value_json ->> '$.target.round.role.roleId'='leader'").get();
    await vi.waitFor(() => expect(cancelReady()).toBeDefined(), { timeout: 10000 });
    const { target } = JSON.parse(String(cancelReady()!.value_json));
    const sendMail = async (roleId: string, id: string, body: string) => {
      const role = { ...company, roleId };
      expect(await cmd('conversation.send', company, { ...scope, workspace, recipients: [role], mentions: [role],
        messageId: id, conversationId: roleId, body })).toMatchObject({ status: 'received' });
    };
    const readLines = (name: string) => existsSync(join(root, name))
      ? readFileSync(join(root, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    if (driver === 'codex') {
      await sendMail('leader', 'steer', 'priority ' + 'x'.repeat(135000));
      await vi.waitFor(() => expect(readLines('steered')[0]?.text).toContain('x'.repeat(135000)), { timeout: 10000 });
    }
    const interrupt = await cmd('occupancy.interrupt', leader, { round: target.round });
    expect(interrupt.error).toBeUndefined();
    await vi.waitFor(() => {
      expect(errors).toEqual([]);
      expect(state().filter(r => r.terminalSourceId), JSON.stringify(state())).toHaveLength(2);
      expect(existsSync(sampleDir)).toBe(true);
      const deliveries = state().filter(r => r.binding?.round.role.roleId === 'pm');
      expect(deliveries[0].inputState).toBe('consumed');
      const reply = db!.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.interrupt'").get();
      expect(JSON.parse(String(reply?.value_json)).terminal).toBeTruthy();
    }, { timeout: 15000, interval: 100 });
    if (driver === 'codex') {
      // This turn saw only a user echo, a steer receipt and an interrupted terminal.
      expect(db.prepare(`SELECT 1 FROM current_rows WHERE domain='execution.report'
        AND value_json->>'$.fact.kind'='driver.consumed' AND value_json->>'$.fact.target.round.attemptId'=?`).get(target.round.attemptId)).toBeUndefined();
    }
    const shared = [...hosts.values()];
    expect(shared).toHaveLength(2);
    expect(shared[0]!.child.pid).toBe(shared[1]!.child.pid);
    expect(shared[0]!.vendor!.hostLaunchId).toBe(shared[1]!.vendor!.hostLaunchId);
    const rows = readFileSync(join(root, 'vendor-inputs'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(new Set(rows.map(r => r.thread)).size).toBe(2);
    expect(new Set(rows.map(r => r.pid)).size).toBe(2);
    for (const r of rows) {
      expect(r.body.inputs[0].body).toBe('mail-' + r.body.self.roleId);
      expect(r.config).toBe(cfg);
      expect(r.identity).toBe(true);
    }
    const sample = JSON.parse(readFileSync(join(sampleDir, readdirSync(sampleDir).find(n => n.endsWith('.json'))!), 'utf8'));
    expect(sample).toMatchObject({ driverId: driver, version: 'fake-' + driver, idleTree: { processes: expect.any(Number) } });
    expect(sample.idleTree.bytes).toBeGreaterThan(0);
    expect(sample.idleTree.processes).toBeGreaterThanOrEqual(2);
    const operation = driver === 'codex' ? 'item/commandExecution/requestApproval' : 'shell';
    await authorise('approvals.setRules', 'approvals.rules:' + company.companyId,
      { rules: [{ ruleId: 'publish', operation, parameters: { command: 'publish' } }] }, 0);
    const release = hostTrees({ ...services, versionRoot: root, resolvingSeats } as any).releaseSeatTree;
    const leadHost = shared.find(h => h.seat.role.roleId === 'leader')!;
    const pmHost = shared.find(h => h.seat.role.roleId === 'pm')!;
    await release({ ...leadHost.seat, tree: leadHost.tree });
    expect(pmHost.child.connected).toBe(true);
    expect(forgotten).toEqual([]);
    writeFileSync(join(bin, 'partial-sample'), '');
    await sendMail('pm', 'second', 'callbacks');
    const actions = () => db!.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.action'").all().map(r => JSON.parse(String(r.value_json)));
    await vi.waitFor(() => expect(actions()).toHaveLength(1), { timeout: 10000 });
    expect(readLines('permission-replies')).toMatchObject([{ id: 101, result: driver === 'codex' ? { decision: 'accept' } : { outcome: { optionId: 'yes' } } }]);
    const pmInputs = readLines('vendor-inputs').filter(r => r.body.self.roleId === 'pm');
    expect(pmInputs).toHaveLength(2);
    const inventory = join(deviceInventoryRoot(root, local.instanceId), 'host-pool', inventoryKey([local.deviceId]));
    const allocations = () => readdirSync(inventory).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(inventory, n), 'utf8')));
    await vi.waitFor(() => expect(allocations().find(r => r.tree.launchId === pmHost.tree.launchId)?.state).toBe('hot'));
    expect(pmInputs[1]).toMatchObject({ thread: pmInputs[0].thread, pid: pmInputs[0].pid });
    const action = actions()[0];
    const approvalId = 'approval/' + action.binding.actionId;
    const card: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read', target: company, params: { approvalId } } as any);
    expect(card.approval.state).toBe('pending');
    await authorise('approvals.approve', approvalId, { approvalId, actionId: action.binding.actionId, bindingDigest: action.bindingDigest }, card.version);
    await vi.waitFor(() => expect(state().filter(r => r.terminalSourceId)).toHaveLength(3), { timeout: 10000 });
    expect(readLines('permission-replies').map(r => r.id)).toEqual([101, 102]);
    expect(readLines('permission-replies')[1].result).toEqual(driver === 'codex' ? { decision: 'accept' } : { outcome: { outcome: 'selected', optionId: 'yes' } });
    if (driver === 'agy') {
      await sendMail('pm', 'failure', 'provider error');
      await vi.waitFor(() => expect(db!.prepare("SELECT value_json FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.error.code'='VENDOR_ERROR'").get()).toBeDefined(), { timeout: 10000 });
      expect(state().filter(r => r.terminalSourceId)).toHaveLength(4);
    }
    await release({ ...pmHost.seat, tree: pmHost.tree });
    await vi.waitFor(() => expect(forgotten).toEqual(registrations));
    expect(registrations).toHaveLength(1);
    // Cancel the newly reserved seat while development registration is in flight, before the tree opens.
    cancelAllocation = true;
    const newRole = { ...company, roleId: 'ceo' };
    await cmd('occupancy.bindAccount', newRole, { scope, occupancyGeneration: 0, selection: { accountRef, driverId: driver, model: 'fixture-model' } }, 0);
    await sendMail('ceo', 'cancelled-allocation', 'close before open');
    await vi.waitFor(() => {
      expect(registrations.length).toBeGreaterThan(1);
      expect(forgotten).toContain(registrations[1]);
      expect(allocations().every(r => r.state === 'released')).toBe(true);
      const cancelled = state().find(r => r.binding?.round.role.roleId === 'ceo');
      expect(cancelled?.state).toBe('released');
      expect(db!.prepare("SELECT 1 FROM current_rows WHERE domain='budget.permitUse' AND value_json->>'$.attemptId'=?").get(cancelled.binding.round.attemptId)).toBeUndefined();
    }, { timeout: 10000 });
  } finally {
    if (clockShifted) vi.mocked(Date.now).mockRestore();
    launchGate.resolve();
    for (const host of hosts.values()) {
      const ready = join(sockets, host.tree.launchId, 'ready');
      if (existsSync(ready)) {
        const { proxy } = JSON.parse(readFileSync(ready, 'utf8'));
        try { process.kill(proxy.pid); } catch {}
      }
      host.child.kill?.('SIGTERM');
    }
    for (const socket of connections) socket.destroy();
    if (engine && engine.exitCode === null && engine.signalCode === null) { const done = once(engine, 'exit'); engine.kill(); await done; }
    server.close(); db?.close(); rmSync(sockets, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
}, 60000);
