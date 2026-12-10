import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { expect, it } from 'vitest';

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
  const checkpoint = join(dir, 'driver.json');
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

  const child = fork(hostEntry, ['--shared-host', 'g13-test-shared'], {
    execArgv: [],
    env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, TMPDIR: dir, SystemRoot: process.env.SystemRoot, RAWDESK_INSTANCE_ID: local.instanceId },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });

  const seenReportKinds: string[] = [];
  const allPackets: any[] = [];
  const rejectedReports: Array<{ kind: string; permitId: string; attemptId: string; dispatch: string; header: { connectionGeneration: number } }> = [];
  const packets: Array<{ method?: string; id?: string; params?: any; error?: string }> = [];
  let seq = 0;
  let resolveNextPacket: ((m: any) => void) | undefined;
  const round1Terminal = Promise.withResolvers<void>();
  const nextPacket = () => new Promise<any>((resolve, reject) => {
    if (packets.length) return resolve(packets.shift());
    if (child.exitCode !== null || child.signalCode !== null) {
      return reject(Error(`driver-host exited: ${child.signalCode ?? child.exitCode}; reports=${JSON.stringify(seenReportKinds)} all=${JSON.stringify(allPackets)}`));
    }
    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      resolveNextPacket = undefined;
      reject(Error(`driver-host exited: ${sig ?? code}; reports=${JSON.stringify(seenReportKinds)} all=${JSON.stringify(allPackets)}`));
    };
    resolveNextPacket = m => { child.off('exit', onExit); resolve(m); };
    child.once('exit', onExit);
  });

  child.on('message', (envelope: { treeId: string; message: any }) => {
    const m = envelope.message;
    if (!m) return;
    if (m.method === 'resource' || m.method === 'consume' || m.method === 'credentials' || m.method === 'launch') {
      const result = m.method === 'consume' ? 'consumed'
        : m.method === 'credentials' ? {}
        : m.method === 'launch' ? 'http://127.0.0.1:0/mcp'
        : undefined;
      child.send({ treeId, message: { id: m.id, result } });
      return;
    }
    if (m.method === 'issuedOpen') {
      child.send({ treeId, message: { id: m.id, result: expectedByRequestId.get(m.params) } });
      return;
    }
    if (m.method === 'resume') {
      child.send({ treeId, message: { id: m.id, result: undefined } });
      return;
    }
    if (m.method === 'report' || m.method === 'handoffReport') {
      const frame = m.params;
      seenReportKinds.push(m.method + ':' + frame.kind);
      if (frame.kind === 'driver.openRejected') rejectedReports.push(frame);
      const negotiated = frame.header.connectionGeneration === 1 ? open1 : open2;
      child.send({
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

  try {
    child.send({
      treeId,
      message: {
        method: 'open',
        open: open1,
        checkpoint,
        config,
        registration,
        sockets,
        wrapperPath: dir,
        credentialNames: {},
        workspaceIdentity,
        cwd: workspaceDir,
        challenge: { kind: 'tree.challenge', header: header('ch-1', 1), tree, challenge: 'challenge-1' },
      },
    });
    expect(await nextPacket()).toEqual({ method: 'opened' });
    const waitTerminal = new AbortController();
    try {
      await Promise.race([
        round1Terminal.promise,
        once(child, 'exit', { signal: waitTerminal.signal }).then(([code, sig]) => {
          throw Error(`No terminal (driver-host exited ${sig ?? code}): reports=${JSON.stringify(seenReportKinds)} packets=${JSON.stringify(packets)} prompts=${prompts.length}`);
        }),
      ]);
    } finally { waitTerminal.abort(); }
    expect(prompts).toHaveLength(1);

    // Second open arrives while AcpConnection sits with ambiguousTail = true.
    child.send({
      treeId,
      message: {
        method: 'open',
        open: open2,
        checkpoint,
        config,
        registration,
        sockets,
        wrapperPath: dir,
        credentialNames: {},
        workspaceIdentity,
        cwd: workspaceDir,
        challenge: { kind: 'tree.challenge', header: header('ch-2', 2), tree, challenge: 'challenge-2' },
      },
    });
    expect(await nextPacket()).toEqual({ method: 'openRejected' });
    expect(prompts).toHaveLength(1);
    const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
    expect(saved.admission).toMatchObject({
      requestId: 'open-req-2',
      receipt: { state: 'notSent', sourceRef: 'open-req-2' },
    });

    child.send({
      treeId,
      message: {
        method: 'reattach',
        registration,
        challenge: { kind: 'driver.handshake', header: header('ch-3', 3), tree, challenge: 'challenge-3' },
      },
    });
    expect(await nextPacket()).toEqual({ method: 'attached', id: 'challenge-3' });
    expect(rejectedReports.map(r => r.header.connectionGeneration)).toEqual([2, 3]);
    expect(rejectedReports).toMatchObject([2, 3].map(connectionGeneration => ({
      kind: 'driver.openRejected',
      dispatch: 'notSent',
      attemptId: 'att-2',
      permitId: 'permit-att-2',
      header: { connectionGeneration, requestId: 'open-req-2' },
    })));
  } finally {
    child.kill('SIGKILL');
    await once(child, 'exit').catch(() => {});
    outSocket?.destroy();
    outServer.close();
    inServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
