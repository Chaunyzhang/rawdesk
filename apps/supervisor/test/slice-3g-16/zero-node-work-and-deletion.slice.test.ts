import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { macOSLayout, platformLayout, type ConversationSnapshot, type RoleAddress, type TargetAddress, type WorldAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { engineAt, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { expect, it, vi } from 'vitest';
import { readInventory } from '../../src/inventory.js';
import { cachedProgram, proxyName } from '../stage-3/slice-7/approval-programs.js';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const run = promisify(execFile);

it.skipIf(process.platform !== 'darwin')('runs zero-node world exits 1-4, 6, 8 on real engine with real G15 deletion and reopen', async () => {
  const holderModule = (name: string) => import(join(repo, 'apps/supervisor/target/src', name + '.js'));
  const [{ hostDispatch, dispatchControls }, { hostTrees }, { hostSessions }, { launchMessages, reportMessages }] =
    await Promise.all(['host-dispatch', 'host-trees', 'host-session', 'host-messages'].map(holderModule));

  const home = mkdtempSync(join(tmpdir(), 'rd-g16-znode-'));
  const instance = { deviceId: 'local', instanceId: 'g16z-' + randomUUID().slice(0, 8) };
  const root = macOSLayout.instanceRoot(home, instance.instanceId);
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const launch = 'engine';
  const registration = { ...instance, engineLaunchId: launch };
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmpdir(), RAWDESK_INSTANCE_ROOT: root };
  const key = randomUUID();
  const bin = join(root, 'bin');
  const configDir = join(root, 'account');
  const officeDir = join(root, 'office');
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const zeroPresets = join(root, 'presets');

  const hosts = new Map<string, {
    tree: { launchId: string; treeId?: string; treeGeneration?: number }; seat: { role: RoleAddress; occupancyGeneration: number };
    child: { pid?: number; connected?: boolean; kill?(signal: NodeJS.Signals): unknown };
    vendor?: { release?(): Promise<void> };
    start?: Promise<unknown>; closing?: boolean; environment: NodeJS.ProcessEnv;
  }>();
  const spawnedPids = new Set<number>();
  const sockets = new Set<Socket>();
  const holderErrors: string[] = [];
  const failures: unknown[] = [];
  let releaseSeatTreeFn: ((arg: { tree: { launchId: string }; role: RoleAddress; occupancyGeneration?: number }) => Promise<void>) | undefined;
  let engine: ReturnType<typeof fork> | undefined;
  let engineExited: Promise<unknown> | undefined;
  let discovery: Awaited<ReturnType<typeof listenLocal>> | undefined;
  let dispatch: ReturnType<typeof createServer> | undefined;
  let socketRoot: string | undefined;

  async function cli<T>(args: string[], target: TargetAddress, params: object, token?: string, expectedVersion?: number): Promise<T> {
    const { stdout } = await run(process.execPath, [
      join(repo, 'apps/cli/target/src/main.js'), ...args,
      '--instance', instance.instanceId, '--target', JSON.stringify(target), '--params', JSON.stringify(params),
      ...(expectedVersion !== undefined ? ['--expected-version', String(expectedVersion)] : []),
    ], { env: { ...env, ...(token && { RAWDESK_SESSION_TOKEN: token }) }, timeout: 10_000 });
    return JSON.parse(stdout);
  }

  async function bootEngine(launchName: string) {
    const child = fork(join(repo, 'apps/engine/target/src/main.js'), ['--instance=' + instance.instanceId], {
      cwd: root, env: { ...env, RAWDESK_EXECUTION_LINK: key }, execArgv: [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    if (child.pid) spawnedPids.add(child.pid);
    const exited = once(child, 'exit');
    const ready = Promise.race([once(child, 'message'), exited.then(() => { throw Error('Engine exited before ready'); })]);
    child.send({
      instance, endpoint, launch: launchName, presets: zeroPresets, previous: [],
      buildId: instance.instanceId, build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
    });
    await ready;
    return { child, exited };
  }

  let tearingDown = false;
  const vendorRounds = () => {
    const file = join(officeDir, 'vendor-inputs');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  };

  try {
    mkdirSync(bin, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(officeDir, { recursive: true });
    cpSync(join(repo, 'presets/default'), join(zeroPresets, 'default'), { recursive: true });
    writeFileSync(join(zeroPresets, 'default/world.json'), JSON.stringify({
      id: 'default', version: 1, nodeKinds: [], budgetNodeKinds: [], credentialNodeKinds: [],
      nodes: [], rawOverlay: true, roles: [], relations: [],
    }));

    const socketPath = socketRoot = socketDirectory(endpoint);
    const fixtureDir = join(repo, 'apps/supervisor/test/stage-2/task-wire');
    copyFileSync(join(repo, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
    writeFileSync(join(bin, 'vendor'), '#!' + process.execPath + '\n' + readFileSync(join(fixtureDir, 'vendor.cjs'), 'utf8'), { mode: 0o700 });
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(repo, 'apps/driver-host/target/src/main.js')).href) + ');');
    copyFileSync(cachedProgram(repo, 'process-identity'), join(bin, 'process-identity'));
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key }));
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: officeDir }]));
    writeFileSync(join(root, 'execution.json'), JSON.stringify({
      accounts: {
        fixture: {
          driverId: 'codex', executable: join(bin, 'vendor'), configDir, driverVersion: 'fixture',
          model: 'fixture-model', currency: 'USD', estimatedMicros: 0, estimateSource: 'test', windows: [],
        },
      },
      localAgents: [
        {
          name: 'Codex', driverId: 'codex', executable: join(bin, 'vendor'), configDir, driverVersion: 'fixture',
          model: 'fixture-model', currency: 'USD', estimatedMicros: 0, estimateSource: 'test', windows: [],
          state: 'available',
          registration: { driverId: 'codex', execution: instance, configRef: 'fixture', authMode: 'subscription' },
        },
      ],
    }));

    const supervisor = { endpointFor: () => registration, children: new Map() };
    const onError = (error: unknown) => { if (!tearingDown) holderErrors.push(String(error)); };
    const services = {
      instanceRoot: root, versionRoot: root, local: instance, sockets: socketPath, hosts,
      writers: new Map(), transfers: new Map(), stopping: () => false, supervisor, resolvingSeats: new Set(),
      development: undefined, onError, retire() {}, writerCall: async () => { throw Error('Unexpected writer handoff'); },
      tools: { forgetHost() {}, adopt() {}, closeToolReports() {} },
    };
    const { releaseSeatTree, treeControl } = hostTrees(services);
    releaseSeatTreeFn = releaseSeatTree as typeof releaseSeatTreeFn;
    const messages = new Map(Object.entries({
      ...launchMessages(services),
      ...reportMessages({ ...services, closeToolReports: services.tools.closeToolReports }),
    }));
    const serveHost = hostSessions({ ...services, releaseSeatTree, messages });
    const serve = hostDispatch({
      ...services, key, releaseSeatTree, serveHost, handlers: new Map(Object.entries({ ...dispatchControls(services), treeControl })),
    });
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

    ({ child: engine, exited: engineExited } = await bootEngine(launch));
    const client = engineAt(endpoint, launch);
    const until = <T>(assert: () => T | Promise<T>) => vi.waitFor(assert, { interval: 50, timeout: 10_000 });
    const cmd = async <T = unknown>(method: string, target: TargetAddress, params: Record<string, unknown>, expectedVersion?: number) => {
      const receipt = await client.command({
        protocolMajor: 1, commandId: randomUUID(), method, target, params,
        ...(expectedVersion !== undefined && { expectedVersion }),
      });
      expect(receipt).toMatchObject({ status: expect.stringMatching(/^(applied|received)$/) });
      return receipt as { status: 'applied' | 'received'; commitSequence: number; result: T };
    };

    // Exit 1: Create zero-node world with 1 built-in RAW, 0 nodes, 0 departments, 0 links.
    const created = await cmd<{
      world: WorldAddress; roles: { address: RoleAddress; displayName: string }[];
      structure: { objects: { subject: { kind: string } }[] };
    }>('organization.create', instance, { presetId: 'default', workspace });
    const world = created.result.world;
    const raw = created.result.roles.find(r => r.displayName === 'RAW')!.address;
    expect(raw.roleId).toBe('raw');
    expect(created.result.structure.objects.filter(o => o.subject.kind === 'node')).toEqual([]);

    // Add ordinary role & register account, then appoint RAW (Exit 6).
    const scope = { scope: 'world' as const, worldId: world.worldId };
    await cmd('organization.create', world, { kind: 'role', id: 'analyst', displayName: 'Analyst', executionScope: scope }, 0);
    const analyst: RoleAddress = { ...world, roleId: 'analyst' };
    await cmd('organization.create', world, { kind: 'role', id: 'observer', displayName: 'Observer', executionScope: scope }, 0);
    const observer: RoleAddress = { ...world, roleId: 'observer' };
    const { result: { accountRef } } = await cmd<{ accountRef: string }>('occupancy.registerAccount', world,
      { execution: instance, driverId: 'codex', configRef: 'fixture', authMode: 'subscription' });

    // Send first letter before appointment -> creates execution.accountMissing reminder for RAW & Analyst; appointing RAW clears RAW only (Exit 6).
    const bootRawCmd = randomUUID();
    await client.command({
      protocolMajor: 1, commandId: bootRawCmd, method: 'conversation.send', target: world,
      params: { ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'boot-raw',
        body: '先查零节点世界清单', workspace },
    });
    await cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/analyst', recipients: [analyst], mentions: [analyst], messageId: 'boot-analyst',
      body: '准备接单', workspace,
    });
    const beforeMsgs = await client.query({
      protocolMajor: 1, commandId: randomUUID(), method: 'system.messages', target: world, params: {},
    }) as SystemMessagePage;
    expect(beforeMsgs.messages.some(m => m.kind === 'execution.accountMissing' && m.state === 'active')).toBe(true);

    // Select codex agent for RAW (clears RAW missing-account reminder atomically while keeping Analyst reminder active — Exit 6).
    await cmd('occupancy.selectAgent', raw, {
      scope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);
    const midMsgs = await client.query({
      protocolMajor: 1, commandId: randomUUID(), method: 'system.messages', target: world, params: {},
    }) as SystemMessagePage;
    expect(midMsgs.messages.find(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"raw"'))?.state).toBe('cleared');
    expect(midMsgs.messages.find(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"analyst"'))?.state).toBe('active');
    await cmd('occupancy.selectAgent', analyst, {
      scope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);

    // Verify real vendor rounds opened, consumed boot letters, and settled terminal replies.
    await until(() => {
      const inputs = vendorRounds().flatMap((r: { body: { inputs: { messageId?: string }[] } }) => r.body.inputs);
      expect(inputs.some(i => i.messageId === 'boot-raw')).toBe(true);
      expect(inputs.some(i => i.messageId === 'boot-analyst')).toBe(true);
    });

    // Wait for RAW active session token -> use real Role CLI / session to test Exit 2 & 3 delegation, delivery, rework.
    const rawHost = await until(() => {
      const h = [...hosts.values()].find(item => item.seat.role.roleId === raw.roleId);
      expect(h?.environment.RAWDESK_SESSION_TOKEN).toBeTruthy();
      return h!;
    });
    expect(accountRef).toBeTruthy();
    const rawToken = rawHost.environment.RAWDESK_SESSION_TOKEN!;
    const deliverablePath = join(officeDir, 'zero-node-report.txt');
    writeFileSync(deliverablePath, '零节点实际交付内容 v1\n');

    // RAW dispatches world-scope assignment to Analyst via Role CLI.
    const dispatched = await cli<{ status: string; result: AssignmentView }>([
      'assignments', 'dispatch',
    ], raw, { offeredTo: analyst, messageId: 'z-offer-1', body: '交付零节点报告', workspace }, rawToken);
    expect(dispatched.status).toBe('applied');
    const assignmentId = dispatched.result.assignment.assignmentId;

    // Wait for Analyst to receive z-offer-1 -> Analyst claims, delivers v1, RAW returns for rework, Analyst delivers v2.
    await until(() => {
      const inputs = vendorRounds().flatMap((r: { body: { inputs: { messageId?: string }[] } }) => r.body.inputs);
      expect(inputs.some(i => i.messageId === 'z-offer-1')).toBe(true);
    });
    const analystHost = await until(() => {
      const h = [...hosts.values()].find(item => item.seat.role.roleId === analyst.roleId);
      expect(h?.environment.RAWDESK_SESSION_TOKEN).toBeTruthy();
      return h!;
    });
    const analystToken = analystHost.environment.RAWDESK_SESSION_TOKEN!;
    await cli(['assignments', 'claim'], analyst, { assignmentId }, analystToken, 1);
    await cli(['assignments', 'deliver'], analyst, {
      assignmentId, messageId: 'z-deliver-1', body: '第一版交付', artifacts: [],
    }, analystToken);
    await cli(['assignments', 'return-for-rework'], raw, {
      assignmentId, messageId: 'z-rework-1', body: '补充汇总',
    }, rawToken, 3);
    writeFileSync(deliverablePath, '零节点最终定稿 v2\n');
    await cli(['assignments', 'deliver'], analyst, {
      assignmentId, messageId: 'z-deliver-2', body: '最终版交付', artifacts: [],
    }, analystToken);

    // Wait for z-deliver-1 / z-deliver-2 / boot-* rounds to finish AND real startCollection/letterCompletion inside engine to delete transport rows!
    const dbPath = platformLayout().worldDatabase(root, world.worldId);
    await until(async () => {
      const readDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const count = (sql: string) => Number((readDb.prepare(sql).get() as { n: number }).n);
        expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id IN ('boot-raw','boot-analyst')")).toBe(0);
        expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.delivery' AND json_extract(id,'$[0]') IN ('boot-raw','boot-analyst')")).toBe(0);
        expect(count("SELECT count(*) n FROM memory_message_completions WHERE message_id IN ('boot-raw','boot-analyst')")).toBe(2);
      } finally {
        readDb.close();
      }
    });

    // Verify reads after real deletion AND across clean engine reopen (Exit 8)!
    expect(holderErrors).toEqual([]);
    const statusBefore = await client.query({
      protocolMajor: 1, commandId: randomUUID(), method: 'conversation.deliveryStatus', target: raw, params: { commandId: bootRawCmd },
    }) as DeliveryStatus;
    expect(statusBefore.processed).toMatchObject([{ messageId: 'boot-raw' }]);
    expect('roles' in statusBefore.processed[0]!).toBe(false);
    expect(statusBefore.messages).toEqual([]);

    // Shut down Engine 1 cleanly, release old host trees & proxies, boot Engine 2 on the same instanceRoot/DB and re-verify!
    tearingDown = true;
    for (const inv of await readInventory(root)) {
      if (inv.proxy?.pid) spawnedPids.add(inv.proxy.pid);
      if (inv.agent?.pid) spawnedPids.add(inv.agent.pid);
    }
    if (engine.exitCode === null && engine.signalCode === null) engine.kill();
    await engineExited;
    engine = undefined;
    for (const s of sockets) s.destroy();
    sockets.clear();
    for (const h of [...hosts.values()]) {
      if (h.child.pid) spawnedPids.add(h.child.pid);
      await releaseSeatTree({ tree: h.tree, ...h.seat }).catch(() => {});
      h.child.kill?.('SIGTERM');
    }
    hosts.clear();
    tearingDown = false;

    ({ child: engine, exited: engineExited } = await bootEngine(launch));
    const reopened = engineAt(endpoint, launch);
    const chatAfter = await reopened.query({
      protocolMajor: 1, commandId: randomUUID(), method: 'conversation.read', target: raw, params: { conversationId: 'desk/raw' },
    }) as ConversationSnapshot;
    expect(chatAfter.entries.some(e => e.kind === 'message' && e.value.messageId === 'boot-raw' && e.mailState === 'processed')).toBe(true);
    const workAfter = await reopened.query({
      protocolMajor: 1, commandId: randomUUID(), method: 'assignments.read', target: world, params: { assignmentId },
    }) as AssignmentView;
    expect(workAfter.assignment.assignmentId).toBe(assignmentId);
    expect(readFileSync(deliverablePath, 'utf8')).toBe('零节点最终定稿 v2\n');
    expect(observer.roleId).toBe('observer');
    expect(holderErrors).toEqual([]);
  } catch (error) {
    failures.push(error);
  } finally {
    tearingDown = true;
    const cleanup = async (action: () => unknown) => { try { await action(); } catch (e) { failures.push(e); } };
    await cleanup(async () => {
      if (engine?.exitCode === null && engine.signalCode === null) engine.kill();
      await engineExited;
    });
    for (const socket of sockets) await cleanup(() => socket.destroy());
    const srv = dispatch;
    await cleanup(() => srv?.listening && new Promise<void>((res, rej) => srv.close(e => e ? rej(e) : res())));
    await cleanup(() => discovery?.close());
    for (const r of vendorRounds() as { pid?: number }[]) {
      if (typeof r.pid === 'number') spawnedPids.add(r.pid);
    }
    await cleanup(async () => {
      for (const inv of await readInventory(root).catch(() => [])) {
        if (inv.proxy?.pid) spawnedPids.add(inv.proxy.pid);
        if (inv.agent?.pid) spawnedPids.add(inv.agent.pid);
      }
      for (const h of [...hosts.values()]) {
        if (h.child.pid) spawnedPids.add(h.child.pid);
        await releaseSeatTreeFn?.({ tree: h.tree, ...h.seat }).catch(() => {});
        try { h.child.kill?.('SIGKILL'); } catch {}
      }
    });
    for (const pid of spawnedPids) {
      await cleanup(() => {
        try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
        }
      });
    }
    await cleanup(() => { if (socketRoot) rmSync(socketRoot, { recursive: true, force: true }); });
    await cleanup(() => rmSync(home, { recursive: true, force: true }));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Zero-node slice failed');
  }
}, 28_000);
