import { EventEmitter, once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { hostSessions } from '../../../src/host-session.js';
import { toolSessions } from '../../../src/host-tools.js';

const world = { deviceId: 'd', instanceId: 'prod', worldId: 'w' };
const role = { ...world, roleId: 'editor' };
const seat = { role, sessionId: 'session-1', occupancyGeneration: 1 };
const roundA = { ...seat, attemptId: 'A' };
const roundB = { ...seat, attemptId: 'B' };

// One host on one seat, already serving round B. Each hook belongs to round A.
function setup(gate: (method: string) => unknown = () => ({ kind: 'unlisted' }), serving: object = roundB) {
  const replies = new Map<string, { id?: string; method?: string; result?: unknown; error?: string }>();
  // A host process: answers tool probes, hands other replies to the test.
  const peer = () => {
    const child = Object.assign(new EventEmitter(), { connected: true, disconnect() {},
      send: vi.fn((packet: { id?: string; method?: string; result?: unknown; error?: string }) => {
        if (packet.method === 'probeTool') queueMicrotask(() => child.emit('message', { id: packet.id, method: 'toolProbed', result: true }));
        else if (packet.id) replies.set(packet.id, packet);
      }) });
    return child;
  };
  const child = peer();
  const tree = { launchId: 'launch' };
  const host = { tree, child, generation: 1, verified: true, open: { permit: { binding: { round: serving } } }, seat: { role, occupancyGeneration: 1 },
    registration: { engineLaunchId: 'engine' }, header: {}, environment: { RAWDESK_SESSION_TOKEN: 'session-token' }, credentialNames: {} };
  const ledger = vi.fn(async (_host: unknown, method: string, _source?: unknown, _data?: object) => method === 'prior' ? {} : gate(method));
  const hosts = new Map([[tree.launchId, host as never]]);
  const tools = toolSessions({ sockets: '/nonexistent', hosts, gitTools: () => resolveGitTools(), ledger });
  async function hook(actionId: string, fields: Record<string, unknown> = {}, round: object = roundA) {
    await tools.permission(host as never, { method: 'permission', id: 'p-' + actionId, params: {
      tool: 'Read', input: { file_path: '/repo/a' }, cwd: tmpdir(), generation: 1, coverage: [],
      binding: { actionId, parameterDigest: 'digest', expiresAtMs: Date.now() + 60_000,
        request: { kind: 'vendor', target: { round, vendorSessionId: 'v', vendorConnectionGeneration: 1 }, vendorRequestId: 'r-' + actionId, toolCallId: 't-' + actionId } },
      ...fields } } as never);
    return replies.get('p-' + actionId)!;
  }
  const tracked = async (actionId: string) => await tools.observe(world, { actionId }) !== null;
  const report = (kind: string, fields: Record<string, unknown> = {}) => tools.closeToolReports(host as never,
    { kind, target: { round: roundA }, ...fields });
  const bind = async (actionId: string, consumptionId: string) => {
    await tools.permission(host as never, { method: 'bindDispatch', id: 'b-' + actionId, params: { actionId, consumptionId } } as never);
    return replies.get('b-' + actionId)!;
  };
  return { tools, host, hosts, peer, ledger, hook, tracked, report, bind };
}

it('admits a hook from the ended round on the same seat, and refuses another session (review #4.1)', async () => {
  const f = setup();
  expect(await f.hook('same-seat')).toEqual({ id: 'p-same-seat', result: { kind: 'unlisted' } });
  expect(await f.hook('other-session', {}, { ...roundA, sessionId: 'session-2' })).toHaveProperty('error');
  expect(await f.hook('other-generation', {}, { ...roundA, occupancyGeneration: 2 })).toHaveProperty('error');
});

it('forgets a call the engine refused, and keeps a background subagent call past its round terminal', async () => {
  const denied = setup(() => ({ kind: 'denied', reason: 'parentEnded' }));
  expect(await denied.hook('refused')).toMatchObject({ result: { kind: 'denied', reason: 'parentEnded' } });
  expect(await denied.tracked('refused')).toBe(false);

  const f = setup();
  await f.hook('parent-call');
  await f.hook('child-call', { child: true });
  f.report('driver.terminal');
  expect(await f.tracked('parent-call')).toBe(false);
  expect(await f.tracked('child-call')).toBe(true);
  // The child's own callback reply still closes it.
  f.report('driver.vendorReply', { vendorRequestId: 'r-child-call', outcome: 'rejected' });
  expect(await f.tracked('child-call')).toBe(false);
});

it('keeps an allowed direct git call when the hook reply is acknowledged before the wrapper starts (review #1.1)', async () => {
  const dispatch = { binding: { actionId: 'direct', expiresAtMs: Date.now() + 60_000 }, consumption: { consumptionId: 'c' } };
  const f = setup(method => method === 'admit' ? { kind: 'dispatch', dispatch } : {});
  expect(await f.hook('direct', { tool: 'Bash', input: { command: 'git push origin main' }, child: true }))
    .toMatchObject({ result: { kind: 'dispatch' } });
  f.report('driver.vendorReply', { vendorRequestId: 'r-direct', outcome: 'acknowledged' });
  f.report('driver.terminal');
  expect(f.ledger.mock.calls.map(call => call[1])).not.toContain('record');
  // A rejected reply still withdraws the unused permission.
  f.report('driver.vendorReply', { vendorRequestId: 'r-direct', outcome: 'rejected' });
  await vi.waitFor(() => expect(f.ledger.mock.calls.find(call => call[1] === 'record')?.[3])
    .toMatchObject({ result: { state: 'notApplied', consumptionId: 'c' } }));
});

it('closes an allowed direct git call as not applied when the engine refuses it at the wrapper (review 2a #4)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'i27-tool-'));
  const server = createServer();
  try {
    const cwd = await realpath(dir);
    const dispatch = { binding: { actionId: 'direct', expiresAtMs: Date.now() + 60_000 }, consumption: { consumptionId: 'c' } };
    let admits = 0;
    // The hook is allowed; by the time the wrapper connects, the subagent was stopped.
    const f = setup(method => method !== 'admit' ? {} : ++admits === 1 ? { kind: 'dispatch', dispatch } : { kind: 'denied', reason: 'childStopped' });
    expect(await f.hook('direct', { tool: 'Bash', input: { command: 'git push origin main' }, cwd, child: true }))
      .toMatchObject({ result: { kind: 'dispatch' } });
    const { result: bindingToken } = await f.bind('direct', 'c');
    expect(typeof bindingToken).toBe('string');
    server.on('connection', socket => { void f.tools.serveTool(socket, f.host as never).catch(() => socket.destroy()); });
    server.listen(join(dir, 'git.sock'));
    await once(server, 'listening');
    const wrapper = createConnection(join(dir, 'git.sock'));
    // The real wrapper keeps its side open while it waits for the reply.
    wrapper.write(JSON.stringify({ token: 'session-token', tool: 'git', args: ['push', 'origin', 'main'], cwd, bindingToken, environment: {} }) + '\n');
    const chunks: Buffer[] = [];
    wrapper.on('data', chunk => chunks.push(chunk));
    await once(wrapper, 'close');
    expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({ exitCode: 1, reason: '原工具请求已关闭。' });
    expect(f.ledger.mock.calls.filter(call => call[1] === 'record').map(call => call[3])).toEqual([
      { result: { actionId: 'direct', consumptionId: 'c', state: 'notApplied', reason: '原工具请求已关闭。' } }]);
    expect(await f.tracked('direct')).toBe(false);
    // Its later tool result has nothing left to close.
    f.report('driver.toolResult', { toolCallId: 't-direct' });
    expect(f.ledger.mock.calls.filter(call => call[1] === 'record')).toHaveLength(1);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('moves round A\'s calls to the host of the next round only on the same seat (review 2a #5, host-session.ts adopt)', async () => {
  for (const [next, moved] of [[{ ...roundB }, true], [{ ...roundB, sessionId: 'session-2' }, false]] as const) {
    const f = setup(undefined, roundA);
    await f.hook('child-call', { child: true });
    expect(await f.tracked('child-call')).toBe(true);
    const nextHost = { ...f.host, child: f.peer(), open: { permit: { binding: { round: next } } } };
    const serve = hostSessions({ instanceRoot: '/nonexistent', sockets: '/nonexistent', local: world, hosts: f.hosts as never,
      writers: new Map(), transfers: new Map(), development: undefined, stopping: () => false, writerCall: vi.fn(),
      tools: { ...f.tools, approval: vi.fn() } as never, releaseSeatTree: vi.fn(), retire: vi.fn(), messages: new Map(), onError: vi.fn() });
    // With no handoff to attach, serving stops right after the takeover; the move has happened by then.
    await serve(nextHost as never, f.host as never, '/nonexistent').catch(() => undefined);
    expect(f.hosts.get('launch')).toBe(nextHost);
    expect(await f.tracked('child-call')).toBe(moved);
  }
});
