import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { endianness, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { macOSLayout, type ActivityEvent, type ConversationSnapshot, type WorldAddress, type RoleAddress, type TargetAddress } from '@rawdesk/contracts/base';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import type { ScheduleRule, SourceDefinition, WaitParams, WakeOccurrence, WakeStatus, WakeStatusParams } from '@rawdesk/contracts/collaboration';
import type { OccupancyStatus } from '@rawdesk/contracts/round';
import { engineAt, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { expect, it, onTestFinished, vi } from 'vitest';

// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

const { companyLikeApplySteps, companyLikeIds } = await import(new URL('../../../../packages/domains/organization/test/fixtures/company-like.ts', import.meta.url).href);

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const run = promisify(execFile);

// The sandbox blocks these two kernel queries. Tree identity and the vendor
// process still come from the same libproc-backed fixture used by Slice-5.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const exec = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, {
    value(file: string, args: string[], ...options: unknown[]) {
      if (file === '/usr/sbin/sysctl' && args[1] === 'kern.bootsessionuuid') return Promise.resolve({ stdout: 'fixture-boot' });
      if (file === '/usr/sbin/sysctl' && args[1] === 'kern.maxproc') return Promise.resolve({ stdout: '20000\n200000\n2000' });
      return Reflect.apply(exec, undefined, [file, args, ...options]);
    },
  });
  return { ...actual, execFile: wrapped };
});

it.skipIf(process.platform !== 'darwin')('configures and reads wakeups through the real CLI and counts the rounds received by the vendor', async () => {
  // Load built holder modules at runtime so the CLI package needs no supervisor reference.
  const holderModule = (name: string) => import(join(repo, 'apps/supervisor/target/src', name + '.js'));
  const [{ hostDispatch, dispatchControls }, { hostTrees }, { hostSessions }, { launchMessages, reportMessages }, { readInventory }] =
    await Promise.all(['host-dispatch', 'host-trees', 'host-session', 'host-messages', 'inventory'].map(holderModule));
  const home = mkdtempSync(join(tmpdir(), 'rd-cli-wake-'));
  const hostIdentities = new Map<number, ProcessIdentity>();
  const recordHost = async (pid: number) => {
    const canSnapshot = existsSync(join(root, 'bin', process.platform === 'darwin' ? 'process-identity' : 'rawdesk-tree-proxy'));
    const snapshot = canSnapshot ? await readProcessSnapshot(root).catch(() => undefined) : undefined;
    const identity = snapshot?.get(pid);
    if (identity) hostIdentities.set(pid, identity);
    return async () => { hostIdentities.delete(pid); };
  };
  const killVerified = (snapshot: ReadonlyMap<number, ProcessIdentity> | undefined, proc: ProcessIdentity | undefined) => {
    if (!snapshot || !proc) return;
    const live = snapshot.get(proc.pid);
    if (!live || !sameProcess(live, proc)) return;
    try { process.kill(proc.pid, 'SIGKILL'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  let finishCleanup: ((recordErrors: boolean) => Promise<void>) | undefined = async () => {
    const canSnapshot = existsSync(join(root, 'bin', process.platform === 'darwin' ? 'process-identity' : 'rawdesk-tree-proxy'));
    const snapshot = canSnapshot ? await readProcessSnapshot(root).catch(() => undefined) : undefined;
    for (const identity of hostIdentities.values()) {
      try { killVerified(snapshot, identity); } catch {}
    }
    hostIdentities.clear();
    rmSync(home, { recursive: true, force: true });
  };
  onTestFinished(async () => { await finishCleanup?.(false); });
  const instance = { deviceId: 'local', instanceId: 'task20-' + randomUUID().slice(0, 8) };
  const root = macOSLayout.instanceRoot(home, instance.instanceId);
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const launch = 'engine';
  const registration = { ...instance, engineLaunchId: launch };
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), RAWDESK_INSTANCE_ROOT: root };
  const key = randomUUID();
  const bin = join(root, 'bin');
  const configDir = join(root, 'account');
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const hosts = new Map<string, {
    tree: { launchId: string }; seat: { role: RoleAddress }; child: { kill?(signal: NodeJS.Signals): unknown }; environment: NodeJS.ProcessEnv;
  }>();
  const sockets = new Set<Socket>();
  const holderErrors: string[] = [];
  const failures: unknown[] = [];
  let engine: ReturnType<typeof fork> | undefined;
  let engineExited: Promise<unknown> | undefined;
  let discovery: Awaited<ReturnType<typeof listenLocal>> | undefined;
  let dispatch: ReturnType<typeof createServer> | undefined;
  let socketRoot: string | undefined;
  let dbWatcher: FSWatcher | undefined;
  let walWatcher: FSWatcher | undefined;
  let walNotifier: { stale: () => boolean; schedule: () => void; dispose: () => void } | undefined;
  let stopActivityStream: (() => Promise<void>) | undefined;
  try {
    mkdirSync(bin, { recursive: true });
    mkdirSync(configDir);
    const socketPath = socketRoot = socketDirectory(endpoint);
    const fixture = join(repo, 'apps/supervisor/test/support');
    copyFileSync(join(repo, 'apps/tree-proxy/target/release/rawdesk-tree-proxy'), join(bin, 'native-tree-proxy'));
    for (const [name, file] of [['vendor', 'wire-vendor.cjs'], ['rawdesk-tree-proxy', 'wire-proxy.cjs']] as const) {
      writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + readFileSync(join(fixture, file), 'utf8'), { mode: 0o700 });
    }
    const driverHost = pathToFileURL(join(repo, 'apps/driver-host/target/src/main.js')).href;
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(driverHost) + ');');
    copyFileSync(testFixture('process-identity'), join(bin, 'process-identity'));
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key }));
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: root }]));
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { fixture: {
      driverId: 'codex', executable: join(bin, 'vendor'), configDir, driverVersion: 'fixture',
      model: 'fixture-model', currency: 'USD', estimatedMicros: 0, estimateSource: 'test', windows: [],
    } } }));

    const clockFile = join(root, 'clock-ms');
    const clockModule = join(root, 'clock.cjs');
    // The engine uses one simulated instant throughout a sweep, including wait evaluation.
    writeFileSync(clockModule, `Date.now = () => Number(require('node:fs').readFileSync(${JSON.stringify(clockFile)}, 'utf8'));`);
    const clock = (date: string) => {
      const next = clockFile + '.next';
      writeFileSync(next, String(Date.parse(date)));
      renameSync(next, clockFile);
    };
    clock('2026-11-01T08:20:00Z');

    const supervisor = { endpointFor: () => registration, children: new Map() };
    const onError = (error: unknown) => holderErrors.push(String(error));
    let disposing: Promise<void> | undefined;
    const services = { instanceRoot: root, versionRoot: root, local: instance, sockets: socketPath, hosts,
      writers: new Map(), transfers: new Map(), stopping: () => !!disposing, supervisor, resolvingSeats: new Set(),
      development: undefined, onError, retire() {}, writerCall: async () => { throw Error('Unexpected writer handoff'); },
      tools: { forgetHost() {}, adopt() {}, closeToolReports() {} } };
    const { releaseSeatTree, treeControl, holder } = hostTrees(services);
    const messages = new Map(Object.entries({ ...launchMessages(services),
      ...reportMessages({ ...services, closeToolReports: services.tools.closeToolReports }) }));
    const serveHost = hostSessions({ ...services, releaseSeatTree, messages });
    const serve = hostDispatch({ ...services, key, releaseSeatTree, recordHost, serveHost, handlers: new Map(Object.entries({
      ...dispatchControls(services), holder, treeControl,
    })) });
    const dispose = (recordErrors: boolean) => {
      if (disposing) return disposing;
      disposing = (async () => {
        async function cleanup(action: () => unknown) {
          try { await action(); } catch (error) { if (recordErrors) failures.push(error); }
        }
        await cleanup(async () => { dbWatcher?.close(); walWatcher?.close(); walNotifier?.dispose(); });
        await cleanup(async () => { await stopActivityStream?.(); });
        await cleanup(async () => {
          if (engine?.exitCode === null && engine.signalCode === null) {
            engine.kill('SIGTERM');
            const force = setTimeout(() => { try { engine?.kill('SIGKILL'); } catch {} }, 1500); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
            force.unref();
            try { await engineExited; } finally { clearTimeout(force); }
          } else {
            await engineExited;
          }
        });
        for (const socket of sockets) await cleanup(() => socket.destroy());
        const dispatchServer = dispatch;
        await cleanup(() => dispatchServer?.listening && new Promise<void>((resolve, reject) => {
          dispatchServer.close(error => error ? reject(error) : resolve());
        }));
        await cleanup(() => discovery?.close());
        const snapshotRoot = services.instanceRoot;
        const canSnapshot = existsSync(join(snapshotRoot, 'bin', process.platform === 'darwin' ? 'process-identity' : 'rawdesk-tree-proxy'));
        let snapshot: ReadonlyMap<number, ProcessIdentity> | undefined;
        await cleanup(async () => {
          snapshot = canSnapshot ? await readProcessSnapshot(snapshotRoot).catch(() => undefined) : undefined;
          for (const entry of await readInventory(services.instanceRoot).catch(() => [])) {
            killVerified(snapshot, entry.proxy);
            killVerified(snapshot, entry.agent);
          }
        });
        for (const host of hosts.values()) {
          await cleanup(() => {
            const readyPath = socketRoot && join(socketRoot, host.tree.launchId, 'ready');
            if (readyPath && existsSync(readyPath)) {
              const { proxy, agent } = JSON.parse(readFileSync(readyPath, 'utf8')) as { proxy?: ProcessIdentity; agent?: ProcessIdentity };
              killVerified(snapshot, proxy);
              killVerified(snapshot, agent);
            }
          });
          await cleanup(() => host.child.kill?.('SIGKILL'));
        }
        for (const identity of hostIdentities.values()) {
          await cleanup(() => killVerified(snapshot, identity));
        }
        hostIdentities.clear();
        await cleanup(() => { if (socketRoot) rmSync(socketRoot, { recursive: true, force: true }); });
        await cleanup(() => rmSync(home, { recursive: true, force: true }));
      })();
      return disposing;
    };
    finishCleanup = dispose;
    dispatch = createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      void serve(socket, root, launch).catch((error: unknown) => { onError(error); socket.destroy(); });
    });
    dispatch.listen(join(socketPath, 'dispatch-' + launch + '.sock'));
    await once(dispatch, 'listening');
    discovery = await listenLocal(endpoint, 'supervisor', async function* (frame) {
      if (frame.kind === 'discover') yield registration;
    });

    engine = fork(join(repo, 'apps/engine/target/src/main.js'), ['--instance=' + instance.instanceId], {
      cwd: root, env: { ...env, RAWDESK_EXECUTION_LINK: key }, execArgv: ['--require', clockModule],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    engineExited = once(engine, 'exit');
    const ready = Promise.race([once(engine, 'message'), engineExited.then(() => { throw Error('Engine exited before registration'); })]);
    engine.send({ instance, endpoint, launch, previous: [], buildId: instance.instanceId,
      build: { buildId: 'test', artifactDigest: '1'.repeat(64) } });
    await ready;

    const client = engineAt(endpoint, launch);
    async function setup<T = unknown>(method: string, target: TargetAddress, params: Record<string, unknown>,
      expectedVersion?: number): Promise<{ result: T; commitSequence: number }> {
      const receipt = await client.command({ protocolMajor: 1, commandId: randomUUID(), method, target, params,
        ...(expectedVersion !== undefined && { expectedVersion }) });
      expect(receipt).toMatchObject({ status: expect.stringMatching(/^(applied|received)$/) });
      return { result: receipt.result as T, commitSequence: receipt.commitSequence };
    }
    const { result: { world } } = await setup<{ world: WorldAddress; roles: { address: RoleAddress; displayName: string }[] }>(
      'organization.create', instance, { workspace });
    const applyRequestId = 'wakeups-org';
    await setup('organization.apply', world, { requestId: applyRequestId, steps: companyLikeApplySteps() });
    const ids = companyLikeIds(world.worldId, applyRequestId);
    const pm = { ...world, roleId: ids.coordinatorId };
    const leader = { ...world, roleId: ids.leadId };
    const bindings = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'agents.bindings', target: world, params: {} }) as {
      roles: { role: RoleAddress; scope: { scope: 'world'; worldId: string } | { scope: 'node'; worldId: string; scopeId: string } }[];
    };
    const scope = bindings.roles.find(entry => entry.role.roleId === pm.roleId)!.scope;
    const { result: { accountRef } } = await setup<{ accountRef: string }>('occupancy.registerAccount', world,
      { execution: instance, driverId: 'codex', configRef: 'fixture', authMode: 'subscription' });
    for (const role of [pm, leader]) await setup('occupancy.selectAgent', role,
      { scope, occupancyGeneration: 0, agent: { execution: instance, driverId: 'codex' }, loginRef: accountRef, model: 'fixture-model' }, 0);

    async function cli<T>(args: string[], target: RoleAddress, params: object,
      { id, version, token }: { id?: string; version?: number; token?: string } = {}): Promise<T> {
      const { stdout } = await run(process.execPath, [join(repo, 'apps/cli/target/src/main.js'), ...args,
        '--instance', target.instanceId, '--target', JSON.stringify(target), '--params', JSON.stringify(params),
        ...(id ? ['--command-id', id] : []), ...(version === undefined ? [] : ['--expected-version', String(version)])],
      { env: { ...env, ...(token && { RAWDESK_SESSION_TOKEN: token }) }, timeout: 10_000 });
      return JSON.parse(stdout);
    }
    const status = (target: RoleAddress, params: WakeStatusParams, token?: string) =>
      cli<WakeStatus>(['wakeups', 'status'], target, params, token ? { token } : {});
    const occupancy = (role: RoleAddress) => cli<OccupancyStatus>(['occupancy', 'status'], role, {});
    const directStatus = (target: RoleAddress, params: WakeStatusParams) =>
      client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'wakeups.status', target, params }) as Promise<WakeStatus>;
    const directOccupancy = (role: RoleAddress) =>
      client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.status', target: role, params: {} }) as Promise<OccupancyStatus>;
    let eventSeq = 0;
    const waiters = new Set<() => void>();
    const bump = () => {
      eventSeq++;
      for (const wake of [...waiters]) wake();
    };
    engine.once('exit', bump);
    const worldDb = macOSLayout.worldDatabase(root, world.worldId);
    const wal = worldDb + '-wal';
    const shm = worldDb + '-shm';
    let walTimer: ReturnType<typeof setTimeout> | undefined;
    let notifiedBytes = -1;
    const isWalPending = (): boolean => {
      let walFd: number | undefined;
      let shmFd: number | undefined;
      try {
        const walSize = statSync(wal).size;
        if (walSize < 32) return false;
        walFd = openSync(wal, 'r');
        const hdr = Buffer.allocUnsafe(24);
        if (readSync(walFd, hdr, 0, 24, 0) < 24) return false;
        const pageSize = hdr.readUInt32BE(8);
        if (!pageSize) return false;
        const stride = pageSize + 24;
        if ((walSize - 32) % stride !== 0) return true;
        const frames = (walSize - 32) / stride;
        if (frames <= 0) return false;
        const salt1 = hdr.readUInt32BE(16), salt2 = hdr.readUInt32BE(20);
        const fhdr = Buffer.allocUnsafe(16);
        if (readSync(walFd, fhdr, 0, 16, 32 + (frames - 1) * stride) < 16) return false;
        if (fhdr.readUInt32BE(8) !== salt1 || fhdr.readUInt32BE(12) !== salt2) return false;
        if (fhdr.readUInt32BE(4) === 0) return false;
        shmFd = openSync(shm, 'r');
        const shdr = Buffer.allocUnsafe(20);
        if (readSync(shmFd, shdr, 0, 20, 0) < 20) return false;
        const mxFrame = endianness() === 'BE' ? shdr.readUInt32BE(16) : shdr.readUInt32LE(16);
        return mxFrame < frames;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      } finally {
        if (walFd !== undefined) closeSync(walFd);
        if (shmFd !== undefined) closeSync(shmFd);
      }
    };
    const publishWal = () => {
      notifiedBytes = existsSync(wal) ? statSync(wal).size : -1;
      bump();
    };
    walNotifier = {
      schedule: () => {
        if (disposing) return;
        if (!isWalPending()) {
          if (walTimer) { clearTimeout(walTimer); walTimer = undefined; }
          publishWal();
          return;
        }
        if (walTimer) return;
        const poll = () => {
          walTimer = undefined;
          if (disposing) return;
          if (!isWalPending()) {
            publishWal();
            return;
          }
          walTimer = setTimeout(poll, 4).unref(); // test-rules: allow 外部状态轮询：等待跨进程 SQLite F_FULLFSYNC 写入 wal-index
        };
        poll();
      },
      stale: () => (existsSync(wal) ? statSync(wal).size : -1) !== notifiedBytes || isWalPending(),
      dispose: () => { if (walTimer) { clearTimeout(walTimer); walTimer = undefined; } },
    };
    const attachWalWatch = () => {
      if (disposing || walWatcher || !existsSync(wal)) return;
      walWatcher = watch(wal, { persistent: false }, eventType => {
        walNotifier?.schedule();
        if (eventType === 'rename') {
          walWatcher?.close();
          walWatcher = undefined;
          setImmediate(attachWalWatch);
        }
      });
      walWatcher.on('error', () => { walWatcher?.close(); walWatcher = undefined; });
    };
    dbWatcher = watch(dirname(worldDb), () => { attachWalWatch(); walNotifier?.schedule(); });
    attachWalWatch();
    const sub = client.subscribe({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.subscribe',
      target: world, params: { after: { commitSequence: 0, atCommitEnd: true } } })[Symbol.asyncIterator]();
    let streamClosed = false;
    const subTask = (async () => {
      try {
        while (!streamClosed) {
          const { done } = await sub.next();
          if (done) break;
          bump();
        }
      } catch (error) {
        if (!streamClosed) holderErrors.push('activity.subscribe: ' + String(error));
      }
    })();
    stopActivityStream = async () => {
      streamClosed = true;
      bump();
      await sub.return?.();
      await subTask;
    };
    const until = async <T>(assert: () => T | Promise<T>): Promise<T> => {
      for (;;) {
        const seen = eventSeq;
        try { return await assert(); }
        catch (error) {
          if (engine?.exitCode !== null || engine.signalCode !== null) throw error;
          if (walNotifier?.stale()) walNotifier.schedule();
          if (eventSeq === seen) {
            await new Promise<void>(resolve => {
              const wake = () => { waiters.delete(wake); resolve(); };
              waiters.add(wake);
            });
          }
        }
      }
    };
    type VendorInput = { occurrenceId?: string; messageId?: string; prompt?: string; reason?: string };
    function vendorRounds(): { body: { inputs: VendorInput[] } }[] {
      const file = join(root, 'vendor-inputs');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    }
    const vendorInputs = () => vendorRounds().flatMap(round => round.body.inputs);
    async function dispatched(role: RoleAddress, filters: WakeStatusParams, evidence: Partial<WakeOccurrence>) {
      const checkOccurrence = (view: WakeStatus, occState: OccupancyStatus) => {
        expect(view.occurrences).toHaveLength(1);
        const occurrence = view.occurrences[0]!;
        expect(occurrence).toMatchObject({ ...evidence, status: 'dispatched', round: { role }, inputPosition: 0 });
        expect(view.watermark).toBeGreaterThanOrEqual(occurrence.receipt.commitSequence);
        const reason = occurrence.kind === 'source'
          ? occurrence.reason + '\n' + JSON.stringify(occurrence.payload) : occurrence.reason;
        expect(vendorInputs().filter(input => input.occurrenceId === occurrence.occurrenceId)).toEqual([
          expect.objectContaining({ occurrenceId: occurrence.occurrenceId,
            ...(occurrence.prompt !== undefined && { prompt: occurrence.prompt }),
            ...(reason !== undefined && { reason }) }),
        ]);
        expect(occState.attempt).toMatchObject({
          binding: { round: occurrence.round }, terminalSourceId: expect.any(String),
        });
        return occurrence;
      };
      const polled = await until(async () => checkOccurrence(await directStatus(role, filters), await directOccupancy(role)));
      const occurrence = checkOccurrence(await status(role, filters), await occupancy(role));
      expect(occurrence).toEqual(polled);
      expect((await status(role, { occurrenceId: occurrence.occurrenceId })).occurrences).toEqual([occurrence]);
      // #18: scheduled and wait-triggered turns both report into the role's owner chat.
      const reports = await cli<ConversationSnapshot>(['conversation', 'read'], role, { conversationId: 'owner/' + role.roleId });
      expect(reports.entries.filter(e => e.kind === 'roundReply').map(e => e.value)).toContainEqual(
        expect.objectContaining({ round: occurrence.round, body: 'reviewed' }),
      );
      expect(reports.entries.some(e => e.kind === 'message' && e.value.body === 'reviewed')).toBe(false);
      return occurrence;
    }

    const openConversation = (conversationId: string) => setup('conversation.open', world, { conversationId, members: [
      { ...world, kind: 'owner', subjectId: 'owner' }, { ...world, kind: 'role', subjectId: leader.roleId },
    ] });
    const post = (conversationId: string, messageId: string, causeId: string, mention: boolean) =>
      setup('conversation.send', world, { kind: 'post', conversationId, messageId, body: messageId,
        causeKind: 'message', causeId, ...(mention && { mentions: [leader] }) });
    async function begin(conversationId: string, causeId: string) {
      await openConversation(conversationId);
      await post(conversationId, conversationId + '-first', causeId, true);
      await until(async () => {
        expect(vendorInputs().some(input => input.messageId === conversationId + '-first')).toBe(true);
        expect((await directOccupancy(leader)).attempt).toMatchObject({ state: 'inRound' });
      });
      const active = (await occupancy(leader)).attempt;
      expect(active).toMatchObject({ state: 'inRound' });
      const token = [...hosts.values()].find(host => host.seat.role.roleId === leader.roleId &&
        host.tree.launchId === active?.tree?.launchId)?.environment.RAWDESK_SESSION_TOKEN;
      expect(token).toBeTruthy();
      return { round: active!.binding.round, token: token! };
    }

    const expiredRound = await begin('deadline', 'trigger');

    const initialRule: ScheduleRule = { ruleId: 'brief', scope, localTime: '2026-11-01T01:30:00',
      timeZone: 'America/Los_Angeles', overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Initial prompt' };
    const scheduleToken = expiredRound.token;
    const createRule = () => cli(['wakeups', 'schedule'], pm, initialRule, { id: 'create-brief', token: scheduleToken });
    const creation = await createRule();
    expect(creation).toMatchObject({ status: 'applied', result: { active: true, version: 1, rule: initialRule } });
    const rule = { ...initialRule, localTime: '2026-11-01T01:35:00', prompt: 'Review the revised brief' };
    const update = (version: number, active: boolean) =>
      cli(['wakeups', 'update'], pm, { kind: 'schedule', active, rule }, { version, token: scheduleToken });
    expect(await update(1, true)).toMatchObject({ status: 'applied', result: { active: true, version: 2, rule } });
    expect(await update(2, false)).toMatchObject({ status: 'applied', result: { active: false, version: 3 } });
    expect((await status(pm, { ruleId: rule.ruleId })).schedules).toMatchObject([{ active: false, version: 3 }]);
    expect(await update(3, true)).toMatchObject({ status: 'applied', result: { active: true, version: 4 } });
    expect(await cli(['occupancy', 'pause'], pm, {}, { version: 0 })).toMatchObject({ status: 'applied' });
    clock('2026-11-01T08:36:00Z');
    // Replaying the receipt also kicks the scan after the clock moves past the due time.
    expect(await createRule()).toEqual(creation);
    const checkDue = (view: WakeStatus) => {
      expect(view.pauseReason).toBe('Role dispatch paused');
      expect(view.occurrences).toMatchObject([{ status: 'pending', scheduledAt: '2026-11-01T01:35:00-07:00', prompt: rule.prompt }]);
      expect(view.occurrences[0]?.round).toBeUndefined();
      expect(vendorInputs()).toMatchObject([{ messageId: 'deadline-first' }]);
      return view.occurrences[0]!;
    };
    await until(async () => checkDue(await directStatus(pm, { ruleId: rule.ruleId })));
    const due = checkDue(await status(pm, { ruleId: rule.ruleId }));
    expect(await cli(['occupancy', 'resume'], pm, {}, { version: 1 })).toMatchObject({ status: 'applied' });
    const scheduled = await dispatched(pm, { ruleId: rule.ruleId }, { kind: 'schedule', ruleVersion: 4, receipt: due.receipt });
    expect(await cli(['wakeups', 'remove'], pm, { ruleId: rule.ruleId }, { version: 4, token: scheduleToken }))
      .toMatchObject({ status: 'applied', result: { active: false, version: 5 } });
    expect(await status(pm, { occurrenceId: scheduled.occurrenceId })).toMatchObject({
      schedules: [{ active: false, version: 5 }], occurrences: [scheduled],
    });

    const atMs = Date.parse('2026-11-01T08:35:00Z');
    const expiredParams: WaitParams = { scope, waitId: 'deadline', conversationId: 'deadline', condition: { kind: 'deadline', atMs } };
    const expire = () => cli(['wakeups', 'wait'], leader, expiredParams, { id: 'register-deadline' });
    const registrationReceipt = await expire();
    expect(registrationReceipt).toMatchObject({ status: 'applied', result: { status: 'expired', round: expiredRound.round } });
    const expired = await dispatched(leader, { waitId: 'deadline' }, { kind: 'wait', dueAtMs: atMs,
      reason: `Waiting deadline reached (${atMs} ms UTC)` });
    expect(expired.round?.attemptId).not.toBe(expiredRound.round.attemptId);
    expect(await expire()).toEqual(registrationReceipt);
    expect((await status(leader, { waitId: 'deadline' })).waits)
      .toMatchObject([{ status: 'expired', occurrenceId: expired.occurrenceId }]);

    const pendingRound = await begin('answers', 'first');
    const pendingParams: WaitParams = { scope, waitId: 'answers', conversationId: 'answers',
      condition: { kind: 'quorum', count: 2, sources: ['first', 'second'], dedupeKey: 'sourceId' } };
    expect(await status(leader, { waitId: 'answers' }, pendingRound.token)).toMatchObject({ waits: [], occurrences: [] });
    const waitReceipt = await cli(['wakeups', 'wait'], leader, pendingParams, { token: pendingRound.token });
    expect(waitReceipt).toMatchObject({ status: 'applied', result: { status: 'pending', round: pendingRound.round } });
    const pending = await status(leader, { waitId: 'answers' });
    expect(pending).toMatchObject({ waits: [{ status: 'pending', seenSources: ['first'], missingSources: ['second'] }], occurrences: [] });
    expect(pending.waits[0]!.seenThrough).toBeGreaterThan(0);
    expect(pending.watermark).toBeGreaterThanOrEqual(pending.waits[0]!.seenThrough);
    // Exercise a reply arriving after the original round and its host release have settled.
    await until(async () => {
      const activity = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query',
        target: world, params: { roleId: leader.roleId } }) as { events: ActivityEvent[] };
      const roleSnapshot = activity.events.find(e => e.kind === 'activity.roleSnapshot')?.data as
        { round?: { attemptId: string }; attemptState?: string; verifiedExit?: { sourceRef: string } } | undefined;
      expect(roleSnapshot).toMatchObject({
        round: { attemptId: pendingRound.round.attemptId },
        attemptState: 'idle',
        verifiedExit: { sourceRef: expect.any(String) },
      });
    });
    const duplicate = await post('answers', 'answers-duplicate', 'first', false);
    await until(async () => {
      const view = await directStatus(leader, { waitId: 'answers' });
      expect(view).toMatchObject({ waits: [{ status: 'pending', seenSources: ['first'], missingSources: ['second'] }], occurrences: [] });
      expect(view.waits[0]!.seenThrough).toBeGreaterThanOrEqual(duplicate.commitSequence);
    });
    const afterDup = await status(leader, { waitId: 'answers' });
    expect(afterDup).toMatchObject({ waits: [{ status: 'pending', seenSources: ['first'], missingSources: ['second'] }], occurrences: [] });
    expect(afterDup.waits[0]!.seenThrough).toBeGreaterThanOrEqual(duplicate.commitSequence);
    await post('answers', 'answers-second', 'second', false);
    const satisfied = await dispatched(leader, { waitId: 'answers' }, { kind: 'wait', reason: 'Waiting condition satisfied' });
    const completed = await status(leader, { waitId: 'answers' });
    expect(completed.waits).toMatchObject([{ status: 'satisfied', seenSources: ['first', 'second'], missingSources: [],
      occurrenceId: satisfied.occurrenceId }]);
    expect(completed.waits[0]!.seenThrough).toBeGreaterThan(pending.waits[0]!.seenThrough);
    expect(completed.watermark).toBeGreaterThan(pending.watermark);

    const source: SourceDefinition = { sourceId: 'brief-files', scope, workspace, executable: process.execPath, credentialRefs: [],
      argv: ['-e', `
        const cursor = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
        console.log(JSON.stringify({ nextCursor: (cursor ?? 0) + 1,
          events: [{ eventId: 'same-file', occurredAt: 1, payload: { file: 'brief.md' } }] }));
      `] };
    const subscribe = () => cli(['wakeups', 'subscribe-source'], pm, source, { id: 'register-source' });
    const subscription = await subscribe();
    expect(subscription).toMatchObject({ status: 'applied', result: { active: true, cursor: null } });
    const fromSource = await dispatched(pm, { sourceId: source.sourceId },
      { kind: 'source', eventId: 'same-file', reason: 'External event same-file from brief-files', payload: { file: 'brief.md' } });
    const firstPage = await status(pm, { sourceId: source.sourceId });
    expect(firstPage.sources).toMatchObject([{ cursor: 1 }]);
    expect(await subscribe()).toEqual(subscription);
    expect(await cli(['wakeups', 'update'], pm, { kind: 'source', active: true, source }, { version: firstPage.sources[0]!.version }))
      .toMatchObject({ status: 'applied' });
    await until(async () => {
      const view = await directStatus(pm, { sourceId: source.sourceId });
      expect(view.sources).toMatchObject([{ cursor: 2 }]);
      expect(view.occurrences).toEqual([fromSource]);
    });
    const secondPage = await status(pm, { sourceId: source.sourceId });
    expect(secondPage.sources).toMatchObject([{ cursor: 2 }]);
    expect(secondPage.occurrences).toEqual([fromSource]);
    expect(await cli(['wakeups', 'remove'], pm, { sourceId: source.sourceId }, { version: secondPage.sources[0]!.version }))
      .toMatchObject({ status: 'applied' });
    expect(vendorInputs().flatMap(input => input.occurrenceId ? [input.occurrenceId] : []).sort())
      .toEqual([scheduled, expired, satisfied, fromSource].map(occurrence => occurrence.occurrenceId).sort());
    expect(vendorRounds()).toHaveLength(6);
    expect(holderErrors).toEqual([]);
  } catch (error) {
    failures.push(error);
  } finally {
    await finishCleanup?.(true);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Wakeups fixture failed');
}, 20_000);
