import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { expect, it, onTestFinished } from 'vitest';
import { hostReconnect } from '../../src/host-reconnect.js';

const hostEntry = fileURLToPath(new URL('../../../../apps/driver-host/target/src/main.js', import.meta.url));

it('records notSent on ambiguousTail and replays driver.openRejected across reattach without sending the retry prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g13-receipt-'));
  const sockets = join(dir, 'sockets');
  const workspaceDir = join(dir, 'workspace');
  const configDir = join(dir, 'cfg');
  mkdirSync(sockets, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const local = { deviceId: 'dev', instanceId: 'inst' };
  const worldId = 'world-g13';
  const engineLaunchId = 'engine-g13';
  const treeId = randomUUID();
  const tree = { launchId: treeId, treeId, treeGeneration: 1 };
  const role = { ...local, worldId, roleId: 'pm' };
  const seat = { role, occupancyGeneration: 1 };
  const workspace = { ownerDeviceId: local.deviceId, rootId: 'repo', relativePath: '.' };
  const stat = statSync(workspaceDir);
  const workspaceIdentity = { workspace, volumeId: String(stat.dev), fileId: String(stat.ino) };
  const account = {
    accountRef: 'acc-agy',
    version: 1,
    registration: { driverId: 'agy', authMode: 'subscription' as const, execution: local, configRef: 'official' },
  };
  const header = (requestId: string, connectionGeneration: number) => ({
    protocolMajor: 1, sender: local, receiver: local, engineLaunchId, requestId, connectionGeneration,
  });
  const makeOpen = (attemptId: string, requestId: string, connectionGeneration: number, body: string) => {
    const permit = {
      permitId: 'permit-' + attemptId,
      reservationId: 'res-' + attemptId,
      consumptionId: 'round/' + attemptId,
      intentId: requestId,
      binding: {
        execution: local,
        accountRef: account.accountRef,
        accountConfigVersion: '1',
        accountWindowIds: [],
        driverVersion: '1',
        relationVersion: 0,
        ruleVersion: 0,
        grantVersion: 0,
        model: 'fixture-model',
        worldId,
        scope: 'world' as const,
        round: { ...seat, sessionId: tree.launchId, attemptId, roundId: attemptId },
        settingsVersion: '1',
      },
    };
    const inputs = [{
      messageId: 'msg-' + attemptId,
      conversationId: 'conv',
      sender: { ...local, worldId, kind: 'owner' as const, subjectId: 'owner' },
      recipients: [role],
      workspace,
      body,
    }] as Parameters<typeof openRoundDigest>[0]['inputs'];
    return {
      kind: 'driver.openRoundV2' as const,
      permit,
      tree,
      workspace,
      inputs,
      header: header(requestId, connectionGeneration),
      parameterDigest: openRoundDigest({ permit, tree, workspace, inputs }),
    };
  };

  const open1 = makeOpen('att-1', 'open-req-1', 1, 'first turn cancelled before update');
  const open2 = makeOpen('att-2', 'open-req-2', 2, 'retry must be suppressed as notSent');
  const expectedByRequestId = new Map([
    ['open-req-1', open1],
    ['open-req-2', open2],
  ]);
  const checkpoint = join(dir, 'trees', tree.launchId, 'driver.json');
  mkdirSync(dirname(checkpoint), { recursive: true });
  const registration = { ...local, engineLaunchId };
  const config = {
    driverId: 'agy',
    driverVersion: '1',
    executable: '/usr/bin/agy',
    configDir,
    sharedRoot: configDir,
    model: 'fixture-model',
    settingsVersion: '1',
    systemPrompt: 'test',
    currency: 'USD',
    estimatedMicros: 0,
    estimateSource: 'test',
    windows: [],
    account,
  };

  let outSocket: Socket | undefined;
  let replyHeader = { ...header('out', 1), sender: local, receiver: local };
  let outSeq = 0;
  const prompts: Array<{ id: unknown; prompt: unknown }> = [];
  const emitStdout = (payload: object) => {
    outSocket!.write(JSON.stringify({
      kind: 'tree.output',
      tree,
      header: { ...replyHeader, requestId: randomUUID() },
      stream: 'stdout',
      sequence: ++outSeq,
      continued: false,
      bytesBase64: Buffer.from(JSON.stringify(payload) + '\n').toString('base64'),
    }) + '\n');
  };

  const outServer = createServer(socket => {
    outSocket = socket;
    socket.on('error', () => {});
    createInterface({ input: socket }).once('line', line => {
      const ch = JSON.parse(line);
      replyHeader = { ...ch.header, sender: ch.header.receiver, receiver: ch.header.sender };
    });
  });
  let stdinBuf = '';
  const inServer = createServer(socket => {
    socket.on('error', () => {});
    createInterface({ input: socket }).on('line', line => {
      const frame = JSON.parse(line);
      if (frame.kind !== 'tree.stdin') return;
      stdinBuf += Buffer.from(frame.bytesBase64, 'base64').toString('utf8');
      for (;;) {
        const idx = stdinBuf.indexOf('\n');
        if (idx < 0) break;
        const raw = stdinBuf.slice(0, idx).trim();
        stdinBuf = stdinBuf.slice(idx + 1);
        if (!raw) continue;
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') {
          emitStdout({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { version: 'fake-agy' },
              agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } },
            },
          });
        } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
          emitStdout({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'sess-1', models: { currentModelId: 'fixture-model', availableModels: [{ modelId: 'fixture-model' }] } },
          });
        } else if (msg.method === 'session/set_model') {
          emitStdout({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          prompts.push({ id: msg.id, prompt: msg.params });
          if (prompts.length === 1) {
            // Cancelled result with no session/update leaves AcpConnection.ambiguousTail = true.
            emitStdout({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
          }
        }
      }
    });
  });

  await Promise.all([
    once(outServer.listen(localIpcPath(sockets, 'output.sock')), 'listening'),
    once(inServer.listen(localIpcPath(sockets, 'input-ack.sock')), 'listening'),
  ]);

  const seenReportKinds: string[] = [];
  const allPackets: any[] = [];
  const rejectedReports: Array<{ kind: string; permitId: string; attemptId: string; dispatch: string; header: { connectionGeneration: number; requestId: string } }> = [];
  let seq = 0;
  let round1Terminal = Promise.withResolvers<void>();
  let child: ChildProcess | undefined;

  const spawnHost = (hostId: string) => {
    const proc = fork(hostEntry, ['--shared-host', hostId], {
      execArgv: [],
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, TMPDIR: dir, SystemRoot: process.env.SystemRoot, RAWDESK_INSTANCE_ID: local.instanceId },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child = proc;
    const packets: Array<{ method?: string; id?: string; params?: any; error?: string }> = [];
    let resolveNextPacket: ((m: any) => void) | undefined;
    const nextPacket = () => new Promise<any>((resolve, reject) => {
      if (packets.length) return resolve(packets.shift());
      if (proc.exitCode !== null || proc.signalCode !== null) {
        return reject(Error(`driver-host exited: ${proc.signalCode ?? proc.exitCode}; reports=${JSON.stringify(seenReportKinds)} all=${JSON.stringify(allPackets)}`));
      }
      const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
        resolveNextPacket = undefined;
        reject(Error(`driver-host exited: ${sig ?? code}; reports=${JSON.stringify(seenReportKinds)} all=${JSON.stringify(allPackets)}`));
      };
      resolveNextPacket = m => { proc.off('exit', onExit); resolve(m); };
      proc.once('exit', onExit);
    });
    proc.on('message', (envelope: { treeId: string; message: any }) => {
      const m = envelope.message;
      if (!m) return;
      if (m.method === 'resource' || m.method === 'consume' || m.method === 'credentials' || m.method === 'launch') {
        const result = m.method === 'consume' ? 'consumed'
          : m.method === 'credentials' ? {}
          : m.method === 'launch' ? 'http://127.0.0.1:0/mcp'
          : undefined;
        proc.send({ treeId, message: { id: m.id, result } });
        return;
      }
      if (m.method === 'issuedOpen') {
        proc.send({ treeId, message: { id: m.id, result: expectedByRequestId.get(m.params) } });
        return;
      }
      if (m.method === 'resume') {
        proc.send({ treeId, message: { id: m.id, result: undefined } });
        return;
      }
      if (m.method === 'report' || m.method === 'handoffReport') {
        const frame = m.params;
        seenReportKinds.push(m.method + ':' + frame.kind);
        if (frame.kind === 'driver.openRejected') rejectedReports.push(frame);
        const baseOpen = frame.header.connectionGeneration === 1 ? open1 : open2;
        const negotiated = { ...baseOpen, header: header(baseOpen.header.requestId, frame.header.connectionGeneration) };
        proc.send({
          treeId,
          message: {
            id: m.id,
            result: {
              kind: 'driver.reportAck',
              commitSequence: ++seq,
              header: { ...header(frame.header.requestId, frame.header.connectionGeneration), sender: local, receiver: local },
              ...(frame.kind === 'driver.checkpoint' && {
                issued: { ...negotiated, originalRequestId: negotiated.header.requestId },
                open: negotiated,
              }),
            },
          },
        });
        if (frame.kind === 'driver.terminal') round1Terminal.resolve();
        return;
      }
      allPackets.push(m);
      if (resolveNextPacket) {
        const done = resolveNextPacket;
        resolveNextPacket = undefined;
        done(m);
      } else {
        packets.push(m);
      }
    });
    return { proc, packets, nextPacket };
  };

  let host = spawnHost('g13-test-shared');
  const openMessage = (open: typeof open1, chId: string, gen: number) => ({
    method: 'open',
    open,
    checkpoint,
    config,
    registration,
    sockets,
    wrapperPath: dir,
    credentialNames: {},
    workspaceIdentity,
    cwd: workspaceDir,
    challenge: { kind: 'tree.challenge', header: header(chId, gen), tree, challenge: `challenge-${gen}` },
  });

  let disposing: Promise<void> | undefined;
  async function dispose() {
    if (disposing) return disposing;
    disposing = (async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const dead = once(child, 'exit').catch(() => {});
        child.kill('SIGKILL');
        await dead;
      }
      outSocket?.destroy();
      outServer.close();
      inServer.close();
      rmSync(dir, { recursive: true, force: true });
    })();
    return disposing;
  }
  onTestFinished(dispose);

  try {
    host.proc.send({ treeId, message: openMessage(open1, 'ch-1', 1) });
    expect(await host.nextPacket()).toEqual({ method: 'opened' });
    const waitTerminal = new AbortController();
    try {
      await Promise.race([
        round1Terminal.promise,
        once(host.proc, 'exit', { signal: waitTerminal.signal }).then(([code, sig]) => {
          throw Error(`No terminal (driver-host exited ${sig ?? code}): reports=${JSON.stringify(seenReportKinds)} packets=${JSON.stringify(host.packets)} prompts=${prompts.length}`);
        }),
      ]);
    } finally { waitTerminal.abort(); }
    expect(prompts).toHaveLength(1);

    // Second open arrives while AcpConnection sits with ambiguousTail = true.
    host.proc.send({ treeId, message: openMessage(open2, 'ch-2', 2) });
    expect(await host.nextPacket()).toEqual({ method: 'openRejected' });
    expect(prompts).toHaveLength(1);

    // Verify engine reattach replays driver.openRejected without resending the prompt.
    host.proc.send({
      treeId,
      message: {
        method: 'reattach',
        registration,
        challenge: { kind: 'driver.handshake', header: header('ch-3', 3), tree, challenge: 'challenge-3' },
      },
    });
    expect(await host.nextPacket()).toEqual({ method: 'attached', id: 'challenge-3' });
    expect(prompts).toHaveLength(1);

    // Hard-kill the shared host and recover the original admission via supervisor hostReconnect.
    const killed = once(host.proc, 'exit');
    host.proc.kill('SIGKILL');
    await killed;

    const restartedWriter = {
      world: { ...local, worldId },
      engineLaunchId: 'engine-g13-restarted',
      writerEpoch: 2,
      build: { buildId: 'test', artifactDigest: '0'.repeat(64) },
    };
    const { reconnectHosts } = hostReconnect({
      instanceRoot: dir,
      versionRoot: dir,
      local,
      sockets,
      writers: new Map([[worldId, restartedWriter]]),
      hosts: new Map(),
      writerCall: async (_writer, action, value: any) => {
        if (action === 'reconnectRounds') {
          return {
            rounds: [{
              id: 'att-2',
              tree,
              observation: {
                generation: 4,
                identity: {
                  engineLaunchId: restartedWriter.engineLaunchId,
                  open: {
                    tree,
                    permit: open2.permit,
                    requestId: open2.header.requestId,
                    digest: open2.parameterDigest,
                    driverLaunchId: 'g13-test-shared',
                  },
                },
              },
            }],
          };
        }
        if (action === 'report') {
          rejectedReports.push(value.report);
          return {
            kind: 'driver.reportAck',
            commitSequence: ++seq,
            header: { ...value.report.header, sender: local, receiver: local },
          };
        }
        throw new Error(`Unexpected writerCall action: ${action}`);
      },
      treePositions: async () => [],
      stopping: () => false,
      serveHost: undefined as never,
    });
    await reconnectHosts();
    expect(prompts).toHaveLength(1);
    const generations = [...new Set(rejectedReports.map(r => r.header.connectionGeneration))];
    expect(generations).toEqual([2, 3, 4]);
    expect(rejectedReports).toMatchObject(rejectedReports.map(r => ({
      kind: 'driver.openRejected',
      dispatch: 'notSent',
      attemptId: 'att-2',
      permitId: 'permit-att-2',
      header: { connectionGeneration: r.header.connectionGeneration, requestId: 'open-req-2' },
    })));
  } finally {
    await dispose();
  }
});
