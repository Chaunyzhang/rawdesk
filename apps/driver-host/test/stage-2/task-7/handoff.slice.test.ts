import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { DriverCheckpoint, HostSession } from '@rawdesk/contracts/driver';
import { executionDigest, type ExecutionFrame, type InterveneIntent } from '@rawdesk/contracts/harness';
import type { StreamACK, TreeChallenge, TreeIdentityReport, TreeInput, TreeOutput } from '@rawdesk/contracts/tree';
import { readProcessSnapshot, verifyTreeIdentity } from '@rawdesk/process-platform/darwin/process-identity';
import { claudeDriverVersion } from '@rawdesk/driver-claude/sdk';
import type { SessionCheckpoint } from '../../../src/checkpoint.js';
import { header, setup } from './fixtures.js';
import type { Reply, Request } from './sdk-peer.js';

const peer = fileURLToPath(new URL('../../../target/test/stage-2/task-7/sdk-peer.js', import.meta.url));
async function installSampler(root: string) {
  const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
  const { cachedProgram } = await import(new URL('../../../../supervisor/test/stage-3/slice-7/approval-programs.ts', import.meta.url).href);
  await copyFile(cachedProgram(checkout, 'process-identity'), join(root, 'bin/process-identity'));
}

const cli = `
const { randomUUID } = require('node:crypto');
const { appendFileSync, fstatSync } = require('node:fs');
const { createInterface } = require('node:readline');
const [name, log] = process.argv.slice(1);
const nonce = randomUUID();
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
const observe = facts => appendFileSync(log, JSON.stringify({ ...facts, nonce, pid: process.pid,
  pipes: [0, 1].map(fd => { const s = fstatSync(fd); return [s.dev, s.ino]; }) }) + '\\n');
let callback, pending, inputs = 0;
const ask = id => {
  pending = { type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_use_id: id + '/tool',
    tool_name: 'Read', input: { file_path: 'notes' } } };
  send(pending);
};
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    let response = {};
    if (msg.request.subtype === 'initialize') {
      callback = msg.request.hooks.PreToolUse[0].hookCallbackIds[0];
      response = { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [] };
      observe({ initialize: true });
    } else if (msg.request.subtype === 'mcp_set_servers') {
      observe({ url: msg.request.servers.rawdesk.url });
      response = { added: ['rawdesk'], removed: [], errors: {} };
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response,
      ...(pending && msg.request.subtype === 'initialize' && { pending_permission_requests: [pending] }) } });
  } else if (msg.type === 'user') {
    observe({ body: msg.message.content, session: msg.session_id, prompt: msg.uuid });
    if (inputs++ === 0) {
      process.stderr.write('diagnostic, not JSON\\n');
      send({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: msg.session_id, model: 'model', tools: [], mcp_servers: [] });
      send({ ...msg, isReplay: true });
      if (name === 'C') ask('handoff-C');
      if (name === 'A') send({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: callback,
        tool_use_id: 'tool-1', input: { session_id: msg.session_id, tool_use_id: 'tool-1', hook_event_name: 'PreToolUse',
          cwd: process.cwd(), transcript_path: '', permission_mode: 'default', tool_name: 'Read', tool_input: { file_path: 'notes' } } } });
    } else {
      send({ ...msg, isReplay: true });
      send({ type: 'assistant', uuid: randomUUID(), session_id: msg.session_id, parent_tool_use_id: null,
        user_message_uuid: msg.uuid, message: { id: randomUUID(), role: 'assistant', model: 'model', content: [{ type: 'text', text: nonce }] } });
    }
  } else if (msg.type === 'control_response') {
    observe({ answered: msg.response.request_id, reply: msg.response.response });
    if (pending?.request_id === msg.response.request_id) {
      pending = undefined;
      if (msg.response.request_id === 'handoff-C') ask('eof-C');
    }
  }
});`;

type Cleanups = (() => Promise<void>)[];
type Status = { state: SessionCheckpoint; pending: HostSession[]; logs: string[] };

function host(root: string, launch: string, cleanups: Cleanups) {
  const child = fork(peer, [root, launch], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const closed = once(child, 'close');
  const pending = new Map<string, PromiseWithResolvers<unknown>>();
  child.on('message', ({ id, result, error }: Reply) => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    if (error) call.reject(new Error(error)); else call.resolve(result);
  });
  child.once('exit', () => { for (const call of pending.values()) call.reject(new Error('Host exited')); });
  const exit = async () => { child.kill(); await closed; };
  cleanups.push(exit);
  function call<T>(name: string, method: string, generation = 1, command?: ExecutionFrame) {
    const id = randomUUID(), result = Promise.withResolvers<unknown>();
    pending.set(id, result);
    child.send({ id, name, generation, method, command });
    return result.promise as Promise<T>;
  }
  return { call, exit, pid: child.pid! };
}

// The fixture owns a real CLI and both pipe descriptors throughout the test.
// Its three sockets implement the Stage-1 tree protocol consumed by openAttachedPipe.
async function treePeer(root: string, name: string, cleanups: Cleanups) {
  const dir = join(root, name);
  await mkdir(dir);
  const child = spawn(process.execPath, ['-e', cli, name, join(dir, 'cli.log')], { cwd: dir, stdio: 'pipe', detached: true });
  const closed = once(child, 'close');
  cleanups.push(async () => { child.kill(); await closed; });
  await once(child, 'spawn');
  const { tree, round } = setup(name, claudeDriverVersion);
  const processes = await readProcessSnapshot(root);
  const identity: TreeIdentityReport = { kind: 'tree.identity', header: header('identity'), challenge: 'initial', tree, activeRound: round,
    agent: processes.get(child.pid!)!, proxy: processes.get(process.pid)!, bootId: 'fixture-boot', executableDigest: 'fixture-owner',
    fileDescriptorLimit: 256, positions: [], unconfirmedBytes: 0 };
  await writeFile(join(dir, 'tree.json'), JSON.stringify(identity));
  const token = randomUUID();
  await writeFile(join(dir, 'token'), token);
  const frames: Pick<TreeOutput, 'sequence' | 'stream' | 'bytesBase64' | 'continued'>[] = [];
  let through = 0, generation = 1, data: Socket | undefined, chunks = 0;
  function emit(frame: typeof frames[number]) {
    data?.write(JSON.stringify({ kind: 'tree.output', header: header('output', generation), tree, ...frame }) + '\n');
  }
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (buf: Buffer) => {
      const frame = { sequence: frames.length + 1, stream, bytesBase64: buf.toString('base64'), continued: false };
      frames.push(frame);
      emit(frame);
    });
  }
  async function listen(path: string, serve: (s: Socket) => void) {
    const sockets = new Set<Socket>();
    const server = createServer(s => {
      sockets.add(s);
      s.on('error', () => s.destroy());
      s.on('close', () => sockets.delete(s));
      serve(s);
    });
    server.listen(join(dir, path));
    await once(server, 'listening');
    cleanups.push(async () => { for (const s of sockets) s.destroy(); await new Promise<void>(ok => server.close(() => ok())); });
  }
  await listen('output.sock', s => {
    createInterface({ input: s }).once('line', line => {
      const req: TreeChallenge = JSON.parse(line);
      generation = req.header.connectionGeneration;
      data = s;
      for (const frame of frames.slice(through)) emit(frame);
      s.once('close', () => { if (data === s) data = undefined; });
    });
  });
  await listen('input-ack.sock', s => createInterface({ input: s }).on('line', line => {
    const frame: StreamACK | TreeInput = JSON.parse(line);
    if (frame.kind === 'tree.stdin') {
      if (frame.continued) chunks++;
      child.stdin.write(Buffer.from(frame.bytesBase64, 'base64'));
    } else {
      expect(frame.position).toMatchObject({ consumer: 'driverHost', stream: 'rawOutput', gaps: [] });
      through = Math.max(through, frame.position.contiguousThrough);
    }
  }));
  await listen('control.sock', s => {
    let line = '';
    s.on('data', part => { line += part; });
    s.on('end', () => {
      const req: TreeChallenge = JSON.parse(line);
      s.end(JSON.stringify({ ...identity, header: { ...req.header, sender: req.header.receiver, receiver: req.header.sender }, challenge: req.challenge }));
    });
  });
  const records = async () => (await readFile(join(dir, 'cli.log'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
  return { identity, token, records, chunks: () => chunks, disconnect: () => data!.destroy() };
}

// Stage-2 shipped on macOS. The SDK peer uses the Darwin sampler and Unix-domain sockets.
const macTest = it.runIf(process.platform === 'darwin');

macTest('hands off each SDK session at its own safe point and resumes the same CLI pipes after the old host exits', async () => {
  const root = await mkdtemp(join(tmpdir(), 's7-'));
  const cleanups: Cleanups = [];
  try {
    await mkdir(join(root, 'bin'));
    await installSampler(root);
    const a = await treePeer(root, 'A', cleanups), b = await treePeer(root, 'B', cleanups);
    const old = host(root, 'old', cleanups), next = host(root, 'next', cleanups);
    await Promise.all(['A', 'B'].map(async name => {
      await old.call(name, 'bind');
      await old.call(name, 'handshake');
      await old.call(name, 'open');
    }));
    const wait = { timeout: 30_000, interval: 40 };
    await vi.waitFor(async () => {
      const status = await old.call<Status>('A', 'status');
      expect(status.pending.map(s => s.tree.treeId)).toEqual(['A']);
      expect(status.logs.filter(r => r === 'driver.roundOpened open-A')).toHaveLength(1);
      expect(status.state.reports.some(r => r.id === 'open-A')).toBe(false);
    }, wait);
    const resumed = await old.call<DriverCheckpoint>('A', 'handshake', 2);
    expect(resumed.liveRound?.consumptionId).toBe('usage-A');
    expect(resumed.liveRound?.pendingRequests).toMatchObject([{ vendorRequestId: 'hook-1', toolCallId: 'tool-1' }]);
    await old.call('A', 'open', 2);
    expect((await old.call<Status>('A', 'status')).logs.filter(r => r === 'driver.roundOpened open-A')).toHaveLength(2);
    const db = new DatabaseSync(join(root, 'A/engine.sqlite'), { readOnly: true });
    try {
      expect(db.prepare("SELECT count(*) AS n FROM receipts WHERE id='open-A'").get()?.n).toBe(1);
      await vi.waitFor(() => expect(db.prepare("SELECT json_extract(fact, '$.body') AS body FROM receipts WHERE json_extract(fact, '$.sourceRef') = ?")
        .get('usage-A/api-budget')?.body).toContain('仅限平台派送'), wait);
    }
    finally { db.close(); }
    const whilePending = old.call<SessionCheckpoint>('A', 'release');
    void whilePending.catch(() => {});
    const bState = await old.call<SessionCheckpoint>('B', 'release');
    // Import B in the exact single-session checkpoint shape used before Task-7.
    const { tree, vendorSessionId, vendorConnectionGeneration, contiguousThrough, partialLine, active, previousResultUsage, reports } = bState;
    await writeFile(join(root, 'B/state'), JSON.stringify({ tree, vendorSessionId, vendorConnectionGeneration,
      contiguousThrough, partialLine, active, previousResultUsage, reports: reports.map(({ id, report }) => ({ id, report })) }));
    const originalAgent = b.identity.agent!;
    await writeFile(join(root, 'B/tree.json'), JSON.stringify({ ...b.identity, agent: {
      ...originalAgent, startedAtUnixMicros: originalAgent.startedAtUnixMicros + 1,
    } }));
    await expect(next.call('B', 'bind', 2)).rejects.toThrow('Original CLI');
    await writeFile(join(root, 'B/tree.json'), JSON.stringify(b.identity));
    await next.call('B', 'bind', 2);
    const originalB = await next.call<DriverCheckpoint>('B', 'handshake', 2);
    expect(originalB.liveRound).toEqual(bState.active?.live);
    expect((await old.call<Status>('A', 'status')).pending).toHaveLength(1);
    await old.call('A', 'decision');
    const aState = await whilePending;
    expect(aState.active?.live.pendingRequests).toEqual([]);
    await next.call('A', 'bind', 2);
    await next.call('A', 'handshake', 3);
    await old.exit();
    const after = await readProcessSnapshot(root);
    expect(after.has(old.pid)).toBe(false);
    for (const [name, fixture, state, generation] of [['A', a, aState, 3], ['B', b, bState, 2]] as const) {
      expect(after.get(fixture.identity.agent!.pid)).toEqual(fixture.identity.agent);
      await next.call(name, 'open', generation);
      const { tree, permit, open } = setup(name, claudeDriverVersion);
      const target = state.active!.live.target;
      const session = { tree, driverLaunchId: 'next', vendorInstanceId: 'cli-' + name };
      const body = name === 'B' ? 'continued-' + 'x'.repeat(1024 * 1024) : 'continued-A';
      const intent: InterveneIntent = { kind: 'intervene', inputs: [{ ...open.inputs[0], messageId: 'next-' + name, body }] };
      const command = { originalRequestId: 'open-' + name, permit, session, target, intent };
      const frame: ExecutionFrame = { ...command, kind: 'harness.execute', header: header('intervene-' + name, generation),
        parameterDigest: executionDigest(command) };
      await next.call(name, 'send', generation, frame);
      await vi.waitFor(async () => {
        const status = await next.call<Status>(name, 'status');
        expect(status.logs.some(r => r.startsWith('driver.consumed '))).toBe(true);
      }, wait);
      const records = await fixture.records();
      const prompts = records.filter(r => r.prompt);
      expect(records.filter(r => r.initialize)).toHaveLength(2);
      expect(records.filter(r => r.url).map(r => r.url)).toEqual(['http://127.0.0.1/' + fixture.token]);
      expect(prompts).toHaveLength(2);
      expect(prompts[0].prompt).toBe(state.active!.promptId);
      expect(prompts[1]).toMatchObject({ pid: fixture.identity.agent!.pid, pipes: prompts[0].pipes,
        nonce: prompts[0].nonce, session: state.vendorSessionId });
      expect(prompts[1].body).toContain(body);
      if (name === 'B') expect(fixture.chunks()).toBeGreaterThan(1);
      else expect(records.filter(r => r.answered)).toMatchObject([{ answered: 'hook-1', reply: {
        hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'Leave these notes here.' },
      } }]);
      expect(await readFile(join(root, name, 'consumed'), 'utf8')).toBe(permit.permitId + '\n');
    }
  } finally {
    try { for (const close of cleanups.reverse()) await close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}, 120_000);

macTest('preserves a pending canUseTool across a planned handoff and withdraws a successor request exactly once on EOF', async () => {
  const root = await mkdtemp(join(tmpdir(), 's7-permission-'));
  const cleanups: Cleanups = [];
  try {
    await mkdir(join(root, 'bin'));
    await installSampler(root);
    const tree = await treePeer(root, 'C', cleanups);
    const probe = createConnection(join(root, 'C/control.sock'));
    const addresses = { sender: { deviceId: 'one', instanceId: 'supervisor' }, receiver: { deviceId: 'two', instanceId: 'proxy' } };
    const challenge: TreeChallenge = { kind: 'tree.challenge', tree: tree.identity.tree,
      header: { ...header('probe'), ...addresses }, challenge: 'distinct-addresses' };
    probe.end(JSON.stringify(challenge));
    let answer = '';
    for await (const bytes of probe) answer += bytes;
    expect(verifyTreeIdentity(await readProcessSnapshot(root), tree.identity, challenge, JSON.parse(answer))?.agent).toEqual(tree.identity.agent);
    const old = host(root, 'old', cleanups), next = host(root, 'next', cleanups);
    await old.call('C', 'bind');
    await old.call('C', 'handshake');
    await old.call('C', 'open');
    const wait = { timeout: 10_000, interval: 30 };
    const status = () => next.call<Status>('C', 'status');
    await vi.waitFor(async () => expect((await old.call<Status>('C', 'status')).logs).toContain('deciding handoff-C'), wait);
    const released = await old.call<SessionCheckpoint>('C', 'release');
    expect(released.active?.live.pendingRequests).toMatchObject([{ vendorRequestId: 'handoff-C' }]);
    expect(released.reports.some(({ report }) => report.kind === 'driver.vendorReply' && report.outcome === 'disconnected')).toBe(false);
    await old.exit();
    await next.call('C', 'bind', 2);
    await next.call('C', 'handshake', 2);
    await vi.waitFor(async () => expect((await status()).logs).toContain('deciding eof-C'), wait);
    expect((await tree.records()).filter(r => r.answered)).toMatchObject([{ answered: 'handoff-C', reply: { behavior: 'deny' } }]);
    const busy = next.call('C', 'hold');
    await vi.waitFor(async () => expect((await status()).logs).toContain('holding IO'), wait);
    const failedTransfer = expect(next.call('C', 'release')).rejects.toThrow();
    await vi.waitFor(async () => expect((await status()).logs).toContain('requested handoff'), wait);
    tree.disconnect();
    await failedTransfer;
    await next.call('C', 'resume');
    await busy;
    await vi.waitFor(async () => {
      const state = await status();
      expect(state.state.active?.live.pendingRequests).toEqual([]);
      expect(state.logs.filter(s => s.startsWith('driver.vendorReply '))).toHaveLength(1);
    }, wait);
    const db = new DatabaseSync(join(root, 'C/engine.sqlite'), { readOnly: true });
    try {
      expect(db.prepare("SELECT json_extract(fact, '$.vendorRequestId') AS id FROM receipts WHERE json_extract(fact, '$.outcome') = 'disconnected'").all())
        .toEqual([{ id: 'eof-C' }]);
    } finally { db.close(); }
  } finally {
    try { for (const close of cleanups.reverse()) await close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}, 60_000);
