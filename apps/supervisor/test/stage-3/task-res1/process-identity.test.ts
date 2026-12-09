import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import type { ProcessIdentity, TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import {
  bootId, liveProcessSamples, parseProcessSnapshotStates, readProcessSamples,
  readProcessSnapshot, readProcessStates, verifyTreeIdentity, verifyTreeProcessIdentity,
} from '@rawdesk/process-platform/process-identity';
import { saveEntry } from '../../../src/inventory.js';
import { startTree } from '../../../src/start-tree.js';
import { cachedProgram } from '../slice-7/approval-programs.js';

const exec = promisify(execFile);
const validateIdentityReport = treeValidator('#/definitions/TreeIdentityReport');

it('accepts only exited-unreaped direct child agents via verifyTreeProcessIdentity while rejecting foreign, dead-proxy, reaped or mismatched identities', () => {
  const controller = { deviceId: 'world', instanceId: 'prod' };
  const execution = { deviceId: 'runner', instanceId: 'exec' };
  const tree = { launchId: 'launch-1', treeId: 'tree-1', treeGeneration: 1 };
  const header = { protocolMajor: 1, sender: controller, receiver: execution, engineLaunchId: 'engine',
    connectionGeneration: 1, requestId: 'req-1' };
  const challenge: TreeChallenge = { kind: 'tree.challenge', tree, header, challenge: 'nonce-1' };

  const proxy: ProcessIdentity = { pid: 100, parentPid: 1, processGroupId: 100, startedAtUnixMicros: 1000 };
  const agent: ProcessIdentity = { pid: 101, parentPid: 100, processGroupId: 101, startedAtUnixMicros: 2000 };
  const reply: TreeIdentityReport = {
    kind: 'tree.identity',
    header: { ...header, sender: execution, receiver: controller },
    tree,
    challenge: 'nonce-1',
    bootId: 'boot-1',
    proxy,
    agent,
    executableDigest: 'd'.repeat(64),
    fileDescriptorLimit: 1024,
    unconfirmedBytes: 0,
    positions: [],
  };
  const inventory = { tree, bootId: 'boot-1', executableDigest: 'd'.repeat(64), proxy };

  const states = parseProcessSnapshotStates(JSON.stringify([
    { ...proxy, rssBytes: 4096 },
    { ...agent, rssBytes: null, exited: true },
  ]));
  expect(states.live.has(proxy.pid)).toBe(true);
  expect(states.live.has(agent.pid)).toBe(false);
  expect(states.exited.get(agent.pid)).toEqual(agent);
  expect(Object.keys(states.exited.get(agent.pid)!).sort()).toEqual(['parentPid', 'pid', 'processGroupId', 'startedAtUnixMicros']);

  const samples = liveProcessSamples(JSON.stringify([
    { ...proxy, rssBytes: 4096 },
    { ...agent, rssBytes: null, exited: true },
  ]));
  expect(samples.has(proxy.pid)).toBe(true);
  expect(samples.has(agent.pid)).toBe(false);

  // Strict live-only verifyTreeIdentity still refuses exited agents.
  expect(verifyTreeIdentity(states.live, inventory, challenge, reply)).toBeUndefined();

  // Startup verifyTreeProcessIdentity recognizes the exited-unreaped child and omits exited fields.
  const verified = verifyTreeProcessIdentity(states, inventory, challenge, reply);
  expect(verified).toMatchObject({ agentState: 'exited', report: { proxy, agent } });
  expect(validateIdentityReport(verified!.report)).toBe(true);

  // Foreign process (different parentPid) -> rejected.
  expect(verifyTreeProcessIdentity(
    { live: new Map([[proxy.pid, proxy]]), exited: new Map([[agent.pid, { ...agent, parentPid: 999 }]]) },
    inventory, challenge, reply,
  )).toBeUndefined();

  // Wrong PGID -> rejected.
  expect(verifyTreeProcessIdentity(
    { live: new Map([[proxy.pid, proxy]]), exited: new Map([[agent.pid, { ...agent, processGroupId: 999 }]]) },
    inventory, challenge, reply,
  )).toBeUndefined();

  // Wrong start time -> rejected.
  expect(verifyTreeProcessIdentity(
    { live: new Map([[proxy.pid, proxy]]), exited: new Map([[agent.pid, { ...agent, startedAtUnixMicros: agent.startedAtUnixMicros + 1 }]]) },
    inventory, challenge, reply,
  )).toBeUndefined();

  // Dead/exited proxy -> rejected even if agent is live or exited.
  expect(verifyTreeProcessIdentity(
    { live: new Map(), exited: new Map([[proxy.pid, proxy], [agent.pid, agent]]) },
    inventory, challenge, reply,
  )).toBeUndefined();

  // Already reaped agent (absent from both live and exited) -> rejected.
  expect(verifyTreeProcessIdentity(
    { live: new Map([[proxy.pid, proxy]]), exited: new Map() },
    inventory, challenge, reply,
  )).toBeUndefined();

  // Mismatched inventory.agent -> rejected.
  expect(verifyTreeProcessIdentity(
    states, { ...inventory, agent: { ...agent, pid: agent.pid + 5 } }, challenge, reply,
  )).toBeUndefined();
});

it.runIf(process.platform === 'darwin')('detects real macOS SZOMB exited child via sysctl while keeping live snapshot/usage clean and rejecting once reaped', async () => {
  const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
  const root = await mkdtemp(join(tmpdir(), 'rd-res1-id-'));
  const controlSocket = join(root, 'control.sock');
  const versionRoot = join(root, 'version');
  await mkdir(join(versionRoot, 'bin'), { recursive: true });
  const binary = join(versionRoot, 'bin', 'process-identity');
  await copyFile(cachedProgram(checkout, 'process-identity'), binary);

  // Spawn a parent Python process that forks a group-leader child, lets it exit immediately,
  // and holds it unreaped via waitid(WNOWAIT) until instructed to reap.
  const helper = spawn('python3', ['-c', `
import os, sys
pid = os.fork()
if pid == 0:
    os.setpgid(0, 0)
    os._exit(0)
os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
print(pid, flush=True)
for line in sys.stdin:
    if line.strip() == 'reap':
        os.waitpid(pid, 0)
        print('reaped', flush=True)
`], { stdio: ['pipe', 'pipe', 'inherit'] });

  const lines = createInterface({ input: helper.stdout });
  const reader = lines[Symbol.asyncIterator]();
  let cachedAgent: ProcessIdentity | undefined;
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const challenge: TreeChallenge = JSON.parse(line);
      void readProcessStates(versionRoot).then(states => {
        const proxy = states.live.get(helper.pid!)!;
        const agent = cachedAgent ?? states.exited.get(childPid)!;
        const reply: TreeIdentityReport = {
          kind: 'tree.identity',
          header: { ...challenge.header, sender: challenge.header.receiver, receiver: challenge.header.sender },
          tree: challenge.tree,
          challenge: challenge.challenge,
          bootId: currentBootId,
          proxy,
          agent,
          executableDigest: 'e'.repeat(64),
          fileDescriptorLimit: 1024,
          unconfirmedBytes: 0,
          positions: [],
        };
        socket.end(JSON.stringify(reply) + '\n');
      });
    });
  });

  const controller = { deviceId: 'world', instanceId: 'prod' };
  const execution = { deviceId: 'runner', instanceId: 'exec' };
  const header = { protocolMajor: 1, sender: controller, receiver: execution, engineLaunchId: 'engine',
    connectionGeneration: 1, requestId: 'req-start' };
  const tree = { launchId: 'launch-szomb', treeId: 'tree-szomb', treeGeneration: 1 };
  let currentBootId = '';
  let childPid = 0;

  try {
    currentBootId = await bootId(versionRoot);
    const first = await reader.next();
    childPid = Number(first.value);
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    const [states, liveSnapshot, liveSamples, usageRaw] = await Promise.all([
      readProcessStates(versionRoot),
      readProcessSnapshot(versionRoot),
      readProcessSamples(versionRoot),
      exec(binary, ['--usage'], { encoding: 'utf8', maxBuffer: Infinity }),
    ]);

    const usageRows = JSON.parse(usageRaw.stdout) as { pid: number; exited?: boolean }[];
    expect(liveSnapshot.has(helper.pid!)).toBe(true);
    expect(liveSnapshot.has(childPid)).toBe(false);
    expect(liveSamples.has(childPid)).toBe(false);
    expect(usageRows.some(row => row.pid === childPid)).toBe(false);

    const zombie = states.exited.get(childPid);
    cachedAgent = zombie;
    expect(zombie).toBeDefined();
    expect(zombie!.parentPid).toBe(helper.pid!);
    expect(zombie!.processGroupId).toBe(childPid);
    expect(zombie!.startedAtUnixMicros).toBeGreaterThan(0);
    expect(Object.keys(zombie!).sort()).toEqual(['parentPid', 'pid', 'processGroupId', 'startedAtUnixMicros']);

    const proxyIdentity = states.live.get(helper.pid!)!;
    await saveEntry(root, {
      controller, execution, tree, bootId: currentBootId, controlSocket,
      proxy: proxyIdentity, executableDigest: 'e'.repeat(64),
    }, true);
    await once(server.listen(controlSocket), 'listening');

    const report = await startTree({ kind: 'tree.challenge', tree, challenge: 'world-nonce', header }, header, {
      instanceRoot: root, versionRoot, controlSocket, environment: {}, executable: '', args: [],
      ready: async () => {}, proxyHeader: requestId => ({ ...header, requestId }),
    });
    expect(report.agent).toEqual(zombie);
    expect(validateIdentityReport(report)).toBe(true);

    // Reap the zombie and confirm startTree rejects now that the child is completely gone.
    helper.stdin.write('reap\n');
    await reader.next();
    const afterReap = await readProcessStates(versionRoot);
    expect(afterReap.live.has(childPid)).toBe(false);
    expect(afterReap.exited.has(childPid)).toBe(false);

    await expect(startTree({ kind: 'tree.challenge', tree, challenge: 'world-nonce-2', header }, header, {
      instanceRoot: root, versionRoot, controlSocket, environment: {}, executable: '', args: [],
      ready: async () => {}, proxyHeader: requestId => ({ ...header, requestId }),
    })).rejects.toThrow('Proxy challenge or kernel process identity mismatch');
  } finally {
    lines.close();
    if (helper.exitCode === null && helper.signalCode === null) {
      helper.kill('SIGKILL');
      await once(helper, 'exit');
    }
    if (server.listening) await new Promise<void>(ok => server.close(() => ok()));
    await rm(root, { recursive: true, force: true });
  }
});
