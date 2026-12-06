import { fork, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import { expect, it } from 'vitest';
import { device, header, setup } from '../task-7/fixtures.js';

// Stage-2 shipped on macOS. The SDK fixture binds filesystem socket paths for input and output.
it.runIf(process.platform === 'darwin').each([true, false])('runs a mail round through the host entry and SDK with capability negotiation %s', async modern => {
  const dir = await mkdtemp(join(tmpdir(), 'wire-sdk-'));
  const sockets = new Set<Socket>();
  const servers: Server[] = [];
  const { tree, open, workspace } = setup('review', claudeDriverVersion);
  const { binding } = open.permit;
  const { dev, ino } = await stat(dir, { bigint: true });
  const source = new URL('../../../../supervisor/test/s1fix/fixture-cli.cjs', import.meta.url);
  const executable = join(dir, 'fixture.cjs');
  await writeFile(executable, '#!' + process.execPath + '\n' + await readFile(source, 'utf8'), { mode: 0o700 });
  let vendor: ChildProcessWithoutNullStreams | undefined;
  let vendorExit: Promise<unknown> | undefined;
  let output: Socket | undefined;
  const frames: string[] = [];
  const reports: string[] = [];
  const consumed: string[] = [];
  const done = Promise.withResolvers<void>();
  const host = fork(new URL('../../../target/src/main.js', import.meta.url), [], { cwd: dir, execArgv: [],
    env: { PATH: process.env.PATH, HOME: dir, RAWDESK_INSTANCE_ID: device.instanceId }, stdio: ['ignore','ignore','inherit','ipc'] });
  const exited = once(host, 'exit');
  async function listen(name: string, serve: (socket: Socket) => void) {
    const server = createServer(s => {
      sockets.add(s);
      s.once('close', () => sockets.delete(s));
      s.on('error', () => s.destroy());
      serve(s);
    });
    servers.push(server);
    server.listen(join(dir, name));
    await once(server, 'listening');
  }
  try {
    await listen('input-ack.sock', s => createInterface({ input: s }).on('line', line => {
      const frame = JSON.parse(line);
      if (frame.kind === 'tree.stdin') vendor!.stdin.write(Buffer.from(frame.bytesBase64, 'base64'));
    }));
    await listen('output.sock', s => createInterface({ input: s }).once('line', () => {
      output = s;
      for (const frame of frames) output.write(frame);
    }));
    host.on('message', async raw => {
      const msg = raw as { method: string; id: string; params: any };
      try {
        let result: unknown;
        if (msg.method === 'report') {
          const report = msg.params;
          reports.push(report.kind);
          if (report.kind === 'driver.checkpoint') result = { handshake: { kind: 'driver.handshakeAck',
            reportVersions: { 'driver.roundOpened': 1, 'driver.accepted': 1, 'driver.consumed': 1, 'driver.terminal': 1,
              ...(modern && { 'driver.commandCapabilities': 1, 'driver.roundOpenedV2': 1 }) } } };
          if (report.kind === 'driver.commandCapabilities') {
            expect(modern).toBe(true);
            expect(report.commandVersions).toMatchObject({ 'harness.execute': 1 });
            expect(report.tree).toEqual(tree);
            result = { open, issued: { ...open, kind: 'driver.openRoundV2',
              originalRequestId: open.header.requestId, parameterDigest: openRoundDigest(open) } };
          }
          if (report.kind === 'driver.roundOpenedV2') {
            expect(report.settings).toMatchObject({ state: 'submitted', settingsVersion: binding.settingsVersion });
            expect(report.settings).not.toHaveProperty('firstEffectiveRound');
            expect(report.runtime).toMatchObject({ execution: device, driverId: 'claude', authMode: 'subscription',
              actualDriverVersion: expect.any(String), configurationDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
          }
          if (report.kind === 'driver.accepted') await writeFile(join(dir, 'finish-' + report.vendorRequestId), '');
          if (report.kind === 'driver.terminal') {
            expect(report.target.round).toEqual(binding.round);
            expect(report.finalText).toContain('review completed');
            done.resolve();
          }
        } else if (msg.method === 'consume') {
          expect(msg.params).toEqual(open.permit);
          consumed.push(msg.params.consumptionId);
          result = 'consumed';
        } else if (msg.method === 'credentials') result = { RAWDESK_ROLE: JSON.stringify(binding.round.role), HOME: dir };
        else if (msg.method === 'launch') {
          expect(msg.params.cwd).toBe(dir);
          const child = vendor = spawn(msg.params.command, msg.params.args, { cwd: dir, stdio: 'pipe', env: msg.params.env });
          vendorExit = once(child, 'close');
          child.on('error', done.reject);
          for (const stream of ['stdout','stderr'] as const) child[stream].on('data', (bytes: Buffer) => {
            const frame = JSON.stringify({ kind: 'tree.output', tree, header: header('output'), sequence: frames.length + 1,
              stream, bytesBase64: bytes.toString('base64'), continued: false }) + '\n';
            frames.push(frame);
            output?.write(frame);
          });
          result = 'http://127.0.0.1:34123/test';
        } else if (msg.method === 'unconfirmed' || msg.method === 'invalidDriverReport') throw Error(msg.params.reason);
        if (msg.id && host.connected) host.send({ id: msg.id, result });
      } catch (error) { done.reject(error); }
    });
    host.send({ method: 'open', open, challenge: { kind: 'tree.challenge', tree, challenge: 'challenge', header: header('challenge') },
      registration: { ...device, engineLaunchId: 'engine' }, sockets: dir, checkpoint: join(dir, 'driver.json'), cwd: dir, wrapperPath: process.env.PATH,
      config: { executable, configDir: dir, model: binding.model, accountRef: binding.accountRef, authMode: 'subscription',
        accountConfigVersion: binding.accountConfigVersion, systemPrompt: 'Review', settingsVersion: binding.settingsVersion },
      workspaceIdentity: { workspace, fileId: String(ino), volumeId: String(dev) } });
    await Promise.race([done.promise, exited.then(() => { throw Error('Host exited before terminal'); })]);
    expect(consumed).toEqual([open.permit.consumptionId]);
    expect(reports.includes('driver.commandCapabilities')).toBe(modern);
    expect(reports).toContain(modern ? 'driver.roundOpenedV2' : 'driver.roundOpened');
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill();
    if (vendor && vendor.exitCode === null && vendor.signalCode === null) vendor.kill();
    for (const socket of sockets) socket.destroy();
    await Promise.all([exited, vendorExit, ...servers.map(server => new Promise<void>(ok => server.close(() => ok())))]);
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
