import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { toolSessions } from '../../../src/host-tools.js';

const world = { deviceId: 'd', instanceId: 'prod', worldId: 'w' };
const role = { ...world, roleId: 'editor' };
const seat = { role, sessionId: 'session-1', occupancyGeneration: 1 };
const roundA = { ...seat, attemptId: 'A' };
const roundB = { ...seat, attemptId: 'B' };

// One host on one seat, already serving round B. Each hook belongs to round A.
function setup(gate: (method: string) => unknown = () => ({ kind: 'unlisted' })) {
  const replies = new Map<string, { id?: string; method?: string; result?: unknown; error?: string }>();
  const child = Object.assign(new EventEmitter(), { connected: true, send: vi.fn((packet: { id?: string; method?: string; result?: unknown; error?: string }) => {
    if (packet.method === 'probeTool') queueMicrotask(() => child.emit('message', { id: packet.id, method: 'toolProbed', result: true }));
    else if (packet.id) replies.set(packet.id, packet);
  }) });
  const tree = { launchId: 'launch' };
  const host = { tree, child, generation: 1, verified: true, open: { permit: { binding: { round: roundB } } },
    registration: { engineLaunchId: 'engine' }, header: {}, environment: {}, credentialNames: {} };
  const ledger = vi.fn(async (_host: unknown, method: string, _source?: unknown, _data?: object) => method === 'prior' ? {} : gate(method));
  const tools = toolSessions({ sockets: '/nonexistent', hosts: new Map([[tree.launchId, host as never]]), gitTools: () => resolveGitTools(), ledger });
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
  return { tools, host, ledger, hook, tracked, report };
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
