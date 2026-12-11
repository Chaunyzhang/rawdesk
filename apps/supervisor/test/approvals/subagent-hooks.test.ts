import { EventEmitter, once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { hostSessions } from '../../src/host-session.js';
import { toolSessions } from '../../src/host-tools.js';

const world = { deviceId: 'd', instanceId: 'prod', worldId: 'w' };
const role = { ...world, roleId: 'editor' };
const seat = { role, sessionId: 'session-1', occupancyGeneration: 1 };
const roundA = { ...seat, attemptId: 'A' };
const roundB = { ...seat, attemptId: 'B' };

// One host on one seat, already serving round B. Each hook belongs to round A.
function setup(gate: (method: string) => unknown = () => ({ kind: 'unlisted' }), serving: object = roundB) {
  const replies = new Map<string, { id?: string; method?: string; result?: unknown; error?: string }>();
  const expiresAtMs = Date.now() + 60_000;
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
      binding: { actionId, parameterDigest: 'digest', expiresAtMs,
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

it('admits a hook from the ended round on the same seat, and refuses another session or generation', async () => {
  const f = setup();
  expect(await f.hook('same-seat')).toEqual({ id: 'p-same-seat', result: { kind: 'unlisted' } });
  expect(await f.hook('other-session', {}, { ...roundA, sessionId: 'session-2' })).toEqual({ id: 'p-other-session', error: 'ACCESS_DENIED' });
  expect(await f.hook('other-generation', {}, { ...roundA, occupancyGeneration: 2 })).toEqual({ id: 'p-other-generation', error: 'ACCESS_DENIED' });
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

it('keeps an allowed direct git call when the hook reply is acknowledged before the wrapper starts', async () => {
  const dispatch = { binding: { actionId: 'direct', expiresAtMs: Date.now() + 60_000 }, consumption: { consumptionId: 'c' } };
  const f = setup(method => method === 'admit' ? { kind: 'dispatch', dispatch } : {});
  expect(await f.hook('direct', { tool: 'Bash', input: { command: 'git push origin main' }, child: true }))
    .toMatchObject({ result: { kind: 'dispatch' } });
  await f.report('driver.vendorReply', { vendorRequestId: 'r-direct', outcome: 'acknowledged' });
  await f.report('driver.terminal');
  expect(f.ledger.mock.calls.map(call => call[1])).not.toContain('record');
  // A rejected reply still withdraws the unused permission.
  await f.report('driver.vendorReply', { vendorRequestId: 'r-direct', outcome: 'rejected' });
  expect(f.ledger.mock.calls.find(call => call[1] === 'record')?.[3])
    .toMatchObject({ result: { state: 'notApplied', consumptionId: 'c' } });
});

// The direct git call is allowed; by the time its wrapper connects, the engine refuses it (the subagent stopped).
async function refusedAtWrapper(record: () => unknown = () => ({})) {
  const dir = await mkdtemp(join(tmpdir(), 'i27-tool-'));
  const cwd = await realpath(dir);
  const dispatch = { binding: { actionId: 'direct', expiresAtMs: Date.now() + 60_000 }, consumption: { consumptionId: 'c' } };
  let admits = 0;
  const f = setup(method => method === 'record' ? record() : method !== 'admit' ? {} :
    ++admits === 1 ? { kind: 'dispatch', dispatch } : { kind: 'denied', reason: 'childStopped' });
  expect(await f.hook('direct', { tool: 'Bash', input: { command: 'git push origin main' }, cwd, child: true }))
    .toMatchObject({ result: { kind: 'dispatch' } });
  const { result: bindingToken } = await f.bind('direct', 'c');
  expect(typeof bindingToken).toBe('string');
  // serveTool takes any socket; loopback TCP behaves the same on macOS, Linux and Windows.
  const server = createServer(socket => { void f.tools.serveTool(socket, f.host as never).catch(() => socket.destroy()); });
  let wrapper: Socket | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    wrapper = createConnection((server.address() as AddressInfo).port, '127.0.0.1');
    const chunks: Buffer[] = [];
    wrapper.on('data', chunk => chunks.push(chunk));
    // The real wrapper keeps its side open while it waits for the reply.
    wrapper.write(JSON.stringify({ token: 'session-token', tool: 'git', args: ['push', 'origin', 'main'], cwd, bindingToken, environment: {} }) + '\n');
    await once(wrapper, 'close');
    return { f, reply: Buffer.concat(chunks).toString() };
  } finally {
    wrapper?.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const records = (f: ReturnType<typeof setup>) => f.ledger.mock.calls.filter(call => call[1] === 'record').map(call => call[3]);

it('closes an allowed direct git call as not applied when the engine refuses it at the wrapper', async () => {
  const { f, reply } = await refusedAtWrapper();
  expect(JSON.parse(reply)).toMatchObject({ exitCode: 1, reason: '原工具请求已关闭。' });
  expect(records(f)).toEqual([{ result: { actionId: 'direct', consumptionId: 'c', state: 'notApplied', reason: '原工具请求已关闭。' } }]);
  expect(await f.tracked('direct')).toBe(false);
  // Its later tool result has nothing left to close.
  f.report('driver.toolResult', { toolCallId: 't-direct' });
  expect(records(f)).toHaveLength(1);
});

it('keeps the unused permission open to close later when writing not-applied fails', async () => {
  let fail = true;
  const { f, reply } = await refusedAtWrapper(() => {
    if (fail) { fail = false; throw new Error('writer unreachable'); }
    return {};
  });
  expect(reply).toBe('');
  // The callback's own reply then closes the call, and the consumed approval is closed as unused.
  await f.report('driver.vendorReply', { vendorRequestId: 'r-direct', outcome: 'rejected' });
  expect(records(f)).toHaveLength(2);
  expect(records(f)[1]).toMatchObject({ result: { consumptionId: 'c', state: 'notApplied' } });
  expect(await f.tracked('direct')).toBe(false);
});

it('moves round A\'s calls to the host of the next round only on the same seat', async () => {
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

it('keeps a call its round registered as its own once the host moves it to a backgrounded subagent before the round ends', async () => {
  const f = setup(undefined, roundA);
  // Registered while the subagent still ran in the foreground: no child mark.
  await f.hook('moved');
  await f.hook('own');
  f.report('driver.subagent', { event: 'approvalPending', requestId: 'r-moved', child: { taskId: 'task-1', taskGeneration: 1 } });
  f.report('driver.terminal');
  expect(await f.tracked('moved')).toBe(true);
  // The round's own call still ends with the round.
  expect(await f.tracked('own')).toBe(false);
  // The host asking again for the same call as the subagent's marks it too.
  const g = setup(undefined, roundA);
  expect(await g.hook('asked')).toEqual({ id: 'p-asked', result: { kind: 'unlisted' } });
  expect(await g.hook('asked', { child: true })).toEqual({ id: 'p-asked', result: { kind: 'unlisted' } });
  g.report('driver.terminal');
  expect(await g.tracked('asked')).toBe(true);
});

it('waits in serveTool without timer overflow or status polling when expiresAtMs is unlimited, then wakes on approvalChange', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'i27-wait-unbounded-'));
  const cwd = await realpath(dir);
  let statusCalls = 0;
  let pendingOutcome: 'pending' | 'rejected' = 'pending';
  let pendingActionId = '';
  const pendingShown = Promise.withResolvers<string>();
  const f = setup(method => {
    if (method === 'status') {
      statusCalls++;
      return { approval: { state: pendingOutcome === 'pending' ? 'pending' : 'rejected' },
        ...(pendingOutcome === 'rejected' && { decision: { outcome: 'rejected', reason: '老板拒绝无期限调用' } }) };
    }
    return {};
  }, roundB);
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on('warning', onWarning);
  const server = createServer(socket => { void f.tools.serveTool(socket, f.host as never).catch(() => socket.destroy()); });
  let wrapper: Socket | undefined;
  try {
    f.ledger.mockImplementation(async (_host: unknown, method: string, source: any) => {
      if (method === 'prior') {
        if (pendingOutcome === 'rejected') {
          return { card: { version: 1, action: { binding: source.binding, coverage: [], bindingDigest: 'd' },
            approval: { approvalId: 'approval/' + source.binding.actionId, actionId: source.binding.actionId, itemId: 'c1', state: 'rejected' },
            decision: { decisionId: 'dec-1', approvalId: 'approval/' + source.binding.actionId, actionId: source.binding.actionId,
              outcome: 'rejected', reason: '老板拒绝无期限调用' } } };
        }
        return {};
      }
      if (method === 'admit') {
        expect(source.binding.expiresAtMs).toBe(Number.MAX_SAFE_INTEGER);
        pendingActionId = source.binding.actionId;
        pendingShown.resolve(pendingActionId);
        return { kind: 'card', card: { version: 1, action: { binding: source.binding, coverage: [], bindingDigest: 'd' },
          approval: { approvalId: 'approval/' + pendingActionId, actionId: pendingActionId, itemId: 'c1', state: 'pending' } } };
      }
      if (method === 'status') {
        statusCalls++;
        return { approval: { state: pendingOutcome === 'pending' ? 'pending' : 'rejected' } };
      }
      return {};
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    wrapper = createConnection((server.address() as AddressInfo).port, '127.0.0.1');
    const chunks: Buffer[] = [];
    wrapper.on('data', chunk => chunks.push(chunk));
    wrapper.write(JSON.stringify({ token: 'session-token', tool: 'git', args: ['push', 'origin', 'main'], cwd, environment: {} }) + '\n');
    const actionId = await pendingShown.promise;
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    expect(warnings.filter(w => w.name === 'TimeoutOverflowWarning')).toEqual([]);
    expect(statusCalls).toBe(0);

    pendingOutcome = 'rejected';
    await f.tools.observe(world, { changed: true, actionId });
    await once(wrapper, 'close');
    expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({ exitCode: 1, reason: '老板拒绝无期限调用' });
    expect(warnings.filter(w => w.name === 'TimeoutOverflowWarning')).toEqual([]);
  } finally {
    process.off('warning', onWarning);
    wrapper?.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
