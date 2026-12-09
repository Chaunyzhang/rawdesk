import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { macOSLayout, platformLayout, type ConversationSnapshot, type RoleAddress, type TargetAddress, type WorldAddress } from '@rawdesk/contracts/base';
import { peerCommandKey, peerOutboxKey, type PeerIdentity } from '@rawdesk/contracts/devices';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { engineAt, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { expect, it, vi } from 'vitest';
import { peerMailRoutes } from '../../src/peer-mail.js';
import { readInventory } from '../../src/inventory.js';
import { cachedProgram, proxyName } from '../stage-3/slice-7/approval-programs.js';
import { identity } from '../stage-3/task-17/lan-fixture.js';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const run = promisify(execFile);
const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);

const [
  { sessionCaller },
  { readWorldView },
  { letterCompletion },
  { worldPeerMail },
  { createSessionTools, sessionHttpReply },
  { groups },
  { A, B, pairPorts, proofWorld, editor },
  { letters },
  { put },
  { trustRef },
] = await Promise.all([
  'packages/command-runtime/src/session-caller.ts',
  'apps/engine/src/runtime/world-views.ts',
  'apps/engine/src/runtime/final-collection.ts',
  'apps/engine/src/execution/peer-receive.ts',
  'apps/engine/src/mcp/server.ts',
  'apps/engine/src/runtime/readers.ts',
  'apps/engine/test/stage-3/task-18/fixture.ts',
  'apps/engine/test/stage-3/task-18/letters.ts',
  'apps/engine/src/execution/wake.ts',
  'packages/domains/privacy/src/device-trust.ts',
].map(load));

function peer(world: WorldAddress, fingerprint: string): PeerIdentity {
  const { worldId, ...address } = world;
  return { mode: 'world', worldId, address, fingerprint };
}

it.skipIf(process.platform !== 'darwin')('verifies contract 236 four surfaces and Section 5 CLI --node across in-flight, deleted, late replay and paired lookup', async () => {
  const holderModule = (name: string) => import(join(repo, 'apps/supervisor/target/src', name + '.js'));
  const [{ hostDispatch, dispatchControls }, { hostTrees }, { hostSessions }, { launchMessages, reportMessages }] =
    await Promise.all(['host-dispatch', 'host-trees', 'host-session', 'host-messages'].map(holderModule));

  const home = mkdtempSync(join(tmpdir(), 'rd-g16-c236-slice-'));
  const instance = { deviceId: 'local', instanceId: 'g16s-' + randomUUID().slice(0, 8) };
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
  let mcpServer: ReturnType<typeof createHttpServer> | undefined;
  let socketRoot: string | undefined;

  async function ownerCli<T>(args: string[], target?: TargetAddress, params?: object): Promise<T> {
    const cliArgs = [join(repo, 'apps/cli/target/src/main.js'), ...args, '--instance', instance.instanceId,
      ...(target ? ['--target', JSON.stringify(target), '--params', JSON.stringify(params ?? {})] : [])];
    const { stdout } = await run(process.execPath, cliArgs, { env, timeout: 10_000 });
    return JSON.parse(stdout);
  }

  async function roleCli<T>(args: string[], target: RoleAddress, params: object, token: string): Promise<T> {
    const cliArgs = [join(repo, 'apps/cli/target/src/main.js'), ...args, '--instance', instance.instanceId,
      '--target', JSON.stringify(target), '--params', JSON.stringify(params)];
    const { stdout } = await run(process.execPath, cliArgs, {
      env: { ...env, RAWDESK_SESSION_TOKEN: token, RAWDESK_ROLE: JSON.stringify(target) }, timeout: 10_000,
    });
    return JSON.parse(stdout);
  }

  const vendorRounds = () => {
    const file = join(root, 'vendor-inputs');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  };

  try {
    mkdirSync(bin, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const socketPath = socketRoot = socketDirectory(endpoint);
    const fixtureDir = join(repo, 'apps/supervisor/test/stage-2/task-wire');
    copyFileSync(join(repo, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
    writeFileSync(join(bin, 'vendor'), '#!' + process.execPath + '\n' + readFileSync(join(fixtureDir, 'vendor.cjs'), 'utf8'), { mode: 0o700 });
    writeFileSync(join(bin, 'driver-host.js'), 'import(' + JSON.stringify(pathToFileURL(join(repo, 'apps/driver-host/target/src/main.js')).href) + ');');
    copyFileSync(cachedProgram(repo, 'process-identity'), join(bin, 'process-identity'));
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key }));
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: root }]));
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
    const onError = (error: unknown) => holderErrors.push(String(error));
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

    engine = fork(join(repo, 'apps/engine/target/src/main.js'), ['--instance=' + instance.instanceId], {
      cwd: root, env: { ...env, RAWDESK_EXECUTION_LINK: key }, execArgv: [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    if (engine.pid) spawnedPids.add(engine.pid);
    engineExited = once(engine, 'exit');
    const ready = Promise.race([once(engine, 'message'), engineExited.then(() => { throw Error('Engine exited before ready'); })]);
    engine.send({
      instance, endpoint, launch, presets: join(repo, 'presets'), previous: [],
      buildId: instance.instanceId, build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
    });
    await ready;

    const client = engineAt(endpoint, launch);
    const until = <T>(assert: () => T | Promise<T>) => vi.waitFor(assert, { interval: 50, timeout: 10_000 });
    const cmd = async <T = unknown>(method: string, target: TargetAddress, params: Record<string, unknown>,
      expectedVersion?: number, commandId = randomUUID()) => {
      const receipt = await client.command({
        protocolMajor: 1, commandId, method, target, params,
        ...(expectedVersion !== undefined && { expectedVersion }),
      });
      expect(receipt).toMatchObject({ status: expect.stringMatching(/^(applied|received)$/) });
      return receipt as { status: 'applied' | 'received'; commandId: string; commitSequence: number; result: T };
    };

    // Create default world (includes built-in RAW + business node).
    const created = await cmd<{
      world: WorldAddress;
      roles: { address: RoleAddress; displayName: string }[];
      structure: { objects: { subject: { kind: string; id: string } }[] };
    }>('organization.create', instance, { presetId: 'default', workspace });
    const world = created.result.world;
    const raw = created.result.roles.find(r => r.displayName === 'RAW')!.address;
    const leader = created.result.roles.find(r => r.displayName === 'Leader')!.address;
    const nodeObj = created.result.structure.objects.find(o => o.subject.kind === 'node')!;
    const worldScope = { scope: 'world' as const, worldId: world.worldId };

    // Section 5 CLI sanity checks: Owner CLI `--node` shorthand, `organization list-workers`, `activity query`.
    const budgetNode = await ownerCli<{
      node: { scope: { kind: string; scopeId: string } };
      world: { scope: { kind: string; scopeId: string } };
    }>(['budget', 'read', '--node', nodeObj.subject.id]);
    expect(budgetNode.node.scope).toMatchObject({ kind: 'node', scopeId: nodeObj.subject.id });
    expect(budgetNode.world.scope).toMatchObject({ kind: 'world', scopeId: world.worldId });
    const inboxNode = await ownerCli<{ items: unknown[] }>(['inbox', 'list', '--node', nodeObj.subject.id]);
    expect(Array.isArray(inboxNode.items)).toBe(true);
    const workers = await ownerCli<{ workers: unknown[] }>(['organization', 'list-workers'], world, {});
    expect(Array.isArray(workers.workers)).toBe(true);

    // Register & pause Leader briefly so first message stays inFlight cleanly before Leader wakes.
    await cmd('occupancy.selectAgent', raw, {
      scope: worldScope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);
    await cmd('occupancy.selectAgent', leader, {
      scope: { scope: 'node', worldId: world.worldId, scopeId: nodeObj.subject.id },
      occupancyGeneration: 0, agent: { driverId: 'codex', execution: instance }, model: 'fixture-model',
    }, 0);
    await cmd('occupancy.pause', leader, {}, 0);

    // Send m-raw (wakes RAW to obtain live Role CLI session token) and m-flight (stays inFlight while Leader is paused).
    const cmdRaw = randomUUID();
    await cmd('conversation.send', world, {
      ...worldScope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'm-raw', body: '启动 RAW', workspace,
    }, undefined, cmdRaw);
    const cmdFlight = randomUUID();
    await cmd('conversation.send', world, {
      ...worldScope, conversationId: 'desk/leader', recipients: [leader], mentions: [leader], messageId: 'm-flight', body: '在途消息', workspace,
    }, undefined, cmdFlight);

    const rawHost = await until(() => {
      const h = [...hosts.values()].find(item => item.seat.role.roleId === raw.roleId);
      expect(h?.environment.RAWDESK_SESSION_TOKEN).toBeTruthy();
      return h!;
    });
    const rawToken = rawHost.environment.RAWDESK_SESSION_TOKEN!;
    const rawCaller = sessionCaller({
      role: raw, execution: instance, ...worldScope, sessionId: 'mcp-raw', occupancyGeneration: 1,
      tree: { treeId: 'mcp-t', launchId: 'mcp-l', treeGeneration: 1 }, tokenDigest: '1'.repeat(64), revoked: false,
    });

    // Spin up MCP HTTP endpoint backed directly by live engineAt client.
    const tools = createSessionTools(groups, new Map([
      ['conversation.deliveryStatus', async (command: Parameters<typeof client.query>[0]) => client.query(command)],
      ['conversation.read', async (command: Parameters<typeof client.query>[0]) => client.query(command)],
      ['activity.query', async (command: Parameters<typeof client.query>[0]) => client.query(command)],
    ]));
    mcpServer = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawHttp = Buffer.concat([
        Buffer.from(`${req.method} ${req.url} HTTP/1.1\r\nHost: localhost\r\n\r\n`, 'ascii'),
        Buffer.concat(chunks),
      ]);
      const replyB64 = await sessionHttpReply(tools, {
        bytesBase64: rawHttp.toString('base64'),
        commandId: randomUUID(),
      }, (path: string) => path === 'tok-raw' ? rawCaller.session : undefined);
      const replyText = Buffer.from(replyB64, 'base64').toString('utf8');
      const [head, body = ''] = replyText.split('\r\n\r\n');
      res.writeHead(Number(head!.split(' ')[1]), { 'Content-Type': 'application/json' });
      res.end(body);
    });
    mcpServer.listen(0, '127.0.0.1');
    await once(mcpServer, 'listening');
    const mcpPort = (mcpServer.address() as { port: number }).port;
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const resp = await fetch(`http://127.0.0.1:${mcpPort}/tok-raw`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const json = await resp.json() as { result: { content: [{ text: string }] } };
      return JSON.parse(json.result.content[0].text);
    };

    // Surface checks IN-FLIGHT across Owner CLI, Role CLI, and MCP HTTP!
    const cliInFlight = await ownerCli<DeliveryStatus>(['conversation', 'delivery-status'], leader, { commandId: cmdFlight });
    expect(cliInFlight.messages).toHaveLength(1);
    expect(cliInFlight.processed).toEqual([]);
    expect('processedThrough' in cliInFlight).toBe(false);

    const roleInFlight = await roleCli<DeliveryStatus>(['conversation', 'delivery-status'], leader, { commandId: cmdFlight }, rawToken);
    expect(roleInFlight.messages).toHaveLength(1);
    expect('processedThrough' in roleInFlight).toBe(false);

    const mcpInFlight = await callMcp('conversation_delivery_status', { target: leader, params: { commandId: cmdFlight } }) as DeliveryStatus;
    expect(mcpInFlight.messages).toHaveLength(1);

    // Resume Leader so real vendor consumes m-flight and real letterCompletion deletes transport rows in engine DB!
    await cmd('occupancy.resume', leader, {}, 1);
    const dbPath = platformLayout().worldDatabase(root, world.worldId);
    await until(() => {
      const readDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const count = (sql: string) => Number((readDb.prepare(sql).get() as { n: number }).n);
        expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id='m-flight'")).toBe(0);
        expect(count("SELECT count(*) n FROM memory_message_completions WHERE message_id='m-flight'")).toBe(1);
      } finally { readDb.close(); }
    });

    // Surface checks POST-DELETION across Owner CLI, Role CLI, MCP HTTP + Section 5 conversation.read / activity.query!
    const cliProcessed = await ownerCli<DeliveryStatus>(['conversation', 'delivery-status'], leader, { commandId: cmdFlight });
    expect(cliProcessed.messages).toEqual([]);
    expect(cliProcessed.processed).toMatchObject([{ messageId: 'm-flight', conversationId: 'desk/leader' }]);
    expect('roles' in cliProcessed.processed[0]!).toBe(false);

    const roleProcessed = await roleCli<DeliveryStatus>(['conversation', 'delivery-status'], leader, { commandId: cmdFlight }, rawToken);
    expect(roleProcessed.processed).toEqual(cliProcessed.processed);
    expect('roles' in roleProcessed.processed[0]!).toBe(false);

    const mcpProcessed = await callMcp('conversation_delivery_status', { target: leader, params: { commandId: cmdFlight } }) as DeliveryStatus;
    expect(mcpProcessed.processed).toEqual(cliProcessed.processed);
    expect('roles' in mcpProcessed.processed[0]!).toBe(false);

    const cliChat = await ownerCli<ConversationSnapshot>(['conversation', 'read'], leader, { conversationId: 'desk/leader' });
    expect(cliChat.entries.some(e => e.kind === 'message' && e.value.messageId === 'm-flight' && e.mailState === 'processed')).toBe(true);
    const cliAct = await ownerCli<{ events: unknown[] }>(['activity', 'query'], world, { roleId: leader.roleId });
    expect(cliAct.events.length).toBeGreaterThan(0);

    // Surface 4: Paired two-instance loopback (world A <-> world B) before & after real G15 deletion + late ACK + unpair.
    const pairDir = join(root, 'paired');
    mkdirSync(pairDir, { recursive: true });
    const a = proofWorld(pairDir, A), b = proofWorld(pairDir, B);
    const ak = identity(), bk = identity(), from = peer(A, ak.fingerprint), to = peer(B, bk.fingerprint);
    let left: ReturnType<typeof createLanNode> | undefined;
    let right: ReturnType<typeof createLanNode> | undefined;
    const am = letters(a, to, () => left);
    const bm = letters(b, from, () => right);
    const remote = peerMailRoutes().remote;
    left = createLanNode(from, ak, { ...pairPorts(a, [to]), operations: remote.operations, deliver: am.deliver });
    right = createLanNode(to, bk, { ...pairPorts(b, [from]), operations: remote.operations, deliver: bm.deliver }, () => {
      const [c, s] = duplexPair();
      c.once('close', () => s.destroy());
      s.once('close', () => c.destroy());
      left!.acceptStream(s);
      return c;
    });
    try {
      await right.connect('wss://pair-slice.invalid', from, 2);
      await am.assignTo(B);
      await am.settle();
      const row = (db: DatabaseSync, domain: string, id: string) => {
        const found = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { value_json: string } | undefined;
        return found && JSON.parse(String(found.value_json));
      };
      const received = row(b.db, 'devices.peerInbox', (b.db.prepare("SELECT id FROM current_rows WHERE domain='devices.peerInbox' LIMIT 1").get() as { id: string }).id);
      const letterKey = peerCommandKey(received);
      const outboxKey = peerOutboxKey(received);
      const lookup = { source: A, sourceGeneration: 1, commandId: received.commandId };
      const pairStatus = (store: typeof a, role: RoleAddress) => {
        const stmt = store.db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
        const tx = { world: store.world, readRow(ref: { domain: string; id: string }) {
          const found = stmt.get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
          return found && { version: Number(found.version), value: JSON.parse(String(found.value_json)) };
        } };
        return readWorldView(store.db, tx, {
          caller: store.owner, trustedOwner: true,
          request: { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.deliveryStatus', target: role, params: lookup },
        }) as DeliveryStatus;
      };

      const inFlightSendState = row(a.db, 'devices.peerSendState', outboxKey);
      expect(pairStatus(a, editor(A)).peerDeliveries![0]).toMatchObject({ state: 'inFlight' });

      const bMessageId = row(b.db, 'devices.peerLetter', letterKey).messageId as string;
      b.commit('test.consumePaired', (tx: { readRow: (r: { domain: string; id: string }) => { version: number; value: Record<string, unknown> } | undefined; apply: (c: unknown) => void }) => {
        const id = JSON.stringify([bMessageId, editor(B).roleId]);
        const d = tx.readRow({ domain: 'conversations.delivery', id })!;
        const rd = tx.readRow({ domain: 'conversations.roundDelivery', id })!;
        tx.apply({ rows: [
          { ref: { domain: 'conversations.delivery', id }, expectedVersion: d.version, next: { version: d.version + 1, value: { ...d.value, status: 'consumed' } } },
          { ref: { domain: 'conversations.roundDelivery', id }, expectedVersion: rd.version, next: { version: rd.version + 1, value: { ...rd.value, state: 'consumed' } } },
        ] });
      });
      const bDone = letterCompletion(b.db, B).complete(b.writer, b.owner).completed;
      expect(bDone).toHaveLength(1);
      await bm.settle();

      for (const view of [pairStatus(a, editor(A)), pairStatus(b, editor(B))]) {
        expect(view.peerDeliveries![0]).toMatchObject({ state: 'processed', completedPosition: bDone[0]!.position });
        expect(view.peerDeliveries![0]).not.toHaveProperty('roles');
      }
      // Replay late inFlight report -> zero regression / zero roles resurrection.
      const ack = worldPeerMail(b.db, b.world, b.writer, b.commit)
        .lookup({ source: A, target: B, sourceGeneration: 1, connectionGeneration: 2 }, received);
      const { completedPosition: _pos, ...common } = ack;
      await right.requestOnControl(from, 2, 'command', {
        protocolMajor: 1, commandId: received.commandId, method: 'devices.acknowledgeMail', target: A,
        params: { payload: { ...common, state: 'inFlight', roles: inFlightSendState.roles } },
      }, AbortSignal.timeout(5_000));
      expect(row(a.db, 'devices.peerSendState', outboxKey)).toMatchObject({ status: 'confirmed', completedPosition: bDone[0]!.position });

      // Unpair rejects cross-instance RPC while retaining local processed position.
      b.commit('test.unpair', (tx: { apply: (c: unknown) => void }) => put(tx, trustRef(from.address), { peer: from, paired: false, connectionGeneration: 2, decisionId: 'unpair' }));
      expect(pairStatus(b, editor(B)).peerDeliveries![0]).toMatchObject({ state: 'processed', completedPosition: bDone[0]!.position });
      await expect(left.requestOnControl(to, 2, 'query', {
        protocolMajor: 1, commandId: randomUUID(), method: 'devices.lookupMail', target: B, params: { lookup },
      }, AbortSignal.timeout(5_000))).rejects.toBeDefined();
    } finally {
      am.close();
      bm.close();
      await Promise.allSettled([left.close(), right.close(), a.close(), b.close()]);
    }

    expect(holderErrors).toEqual([]);
  } catch (error) {
    failures.push(error);
  } finally {
    const cleanup = async (action: () => unknown) => { try { await action(); } catch (e) { failures.push(e); } };
    await cleanup(() => mcpServer?.listening && new Promise<void>(res => mcpServer!.close(() => res())));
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
    if (failures.length > 1) throw new AggregateError(failures, 'Four-surfaces slice failed');
  }
}, 28_000);
