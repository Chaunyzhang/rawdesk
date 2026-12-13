import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ApprovalCard } from '@rawdesk/contracts/approval';
import type { CreatedOrganization, RoleAddress } from '@rawdesk/contracts/base';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { levelOf, rolePanelView } from '../../src/ui/features/desk/view.js';
import { worlds } from '../../src/ui/features/desk/fixtures.js';

const world = { deviceId: 'device', instanceId: 'test', worldId: 'world' };
const target = { ...world, roleId: 'worker' };
const scope = { scope: 'world' as const, worldId: world.worldId };
const row = { values: { executionScope: scope, displayName: '成员' }, version: 1, archived: false };
const company = {
  world, roles: [{ address: target, displayName: '成员' }],
  structure: {
    orgs: [{ id: 'org', displayName: '甲' }],
    objects: [{ ...row, subject: { kind: 'role', id: 'worker' }, nodeId: 'node', orgId: 'org' },
      { ...row, subject: { kind: 'node', id: 'node' }, orgId: 'org', values: { displayName: '项目' } }],
  },
} as unknown as CreatedOrganization;

type Hooks = {
  start(): Promise<void>;
  company: CreatedOrganization;
  refresh(): Promise<void>;
  readAgents(): Promise<void>;
  readStatus(roles: RoleAddress[]): Promise<void>;
  decide(id: string, reason?: string): Promise<void>;
};
const pick = { kind: 'role.agent', roleId: 'worker', driverId: 'codex', handoff: 'summary' } as const;
const status = (summaryHandoff?: object, occupancyGeneration = 1) => ({
  ok: true, value: { role: target, paused: false, commitSequence: 4, occupancyGeneration, summaryHandoff },
});
const received = (id: string) => ({ status: 'received', actionId: id, result: { handoffId: id } });

function open() {
  const desk = new RealDesk();
  const hooks = desk as unknown as Hooks;
  hooks.refresh = vi.fn(async () => {});
  hooks.readAgents = vi.fn(async () => {});
  hooks.company = company;
  desk.world.organization.worlds = [company];
  desk.world.seats = new Map([['worker', { occupancyGeneration: 1, bindingVersion: 2, scope, driverId: 'claude' }]]);
  desk.route.roleId = 'worker';
  return { desk, hooks };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(RealDesk.prototype as unknown as Hooks, 'start').mockResolvedValue(undefined);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, value: string) => storage.set(k, value), removeItem: (k: string) => storage.delete(k) });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('starts without reading a demonstration world and distinguishes placement from execution', () => {
  const get = vi.spyOn(worlds, 'typical', 'get');
  const empty = new RealDesk();
  expect(get).not.toHaveBeenCalled();
  expect(empty.world.seats).toBeUndefined();
  expect(empty.world.permissionModes).toBeUndefined();
  expect(empty.world.org).toEqual({ groups: [], workers: 0 });
  const { desk } = open();
  expect(levelOf(desk.world, 'worker')).toBe('org');
  const view = rolePanelView(desk.world, 'worker');
  expect(view.placement).toBe('甲 · 项目');
  expect(view.places.find(x => x.id === view.businessId)?.name).toBe('世界范围');
});

it('restores the summary receipt after restart and stops querying once it fails', async () => {
  const query = vi.fn().mockResolvedValueOnce(status({ handoffId: 'h', phase: 'writing' }))
    .mockResolvedValueOnce(status({ handoffId: 'h', phase: 'failed', reason: 'writingTimeout' }))
    .mockResolvedValueOnce(status());
  vi.stubGlobal('window', { rawdeskHarness: { command: async () => received('h') }, rawdeskWork: { query } });
  const first = open();
  await first.desk.engine(pick);
  await first.hooks.readStatus([target]);
  expect(rolePanelView(first.desk.world, 'worker').handoff?.text).toContain('撰写');
  const next = open();
  await next.hooks.readStatus([target]);
  expect(next.desk.notice).toMatchObject({ tone: 'error', text: expect.stringContaining('超时') });
  expect(rolePanelView(next.desk.world, 'worker').handoff?.pending).toBe(false);
  await next.hooks.readStatus([target]);
  expect(query.mock.calls.map(([q]) => q.params)).toEqual([{ handoffId: 'h' }, { handoffId: 'h' }, {}]);
});

it('keeps tracking while offline and unlocks if an authoritative read has no such receipt', async () => {
  const query = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(status());
  vi.stubGlobal('window', { rawdeskHarness: { command: async () => received('missing') }, rawdeskWork: { query } });
  const { desk, hooks } = open();
  await desk.engine(pick);
  await hooks.readStatus([target]);
  expect(rolePanelView(desk.world, 'worker').handoff?.pending).toBe(true);
  await hooks.readStatus([target]);
  expect(rolePanelView(desk.world, 'worker').handoff).toEqual({ pending: false, text: expect.stringContaining('未查到') });
  await hooks.readStatus([target]);
  expect(query.mock.calls.map(([q]) => q.params)).toEqual([{ handoffId: 'missing' }, { handoffId: 'missing' }, {}]);
});

it('does not replace a terminal notification with a late pending message', async () => {
  const query = vi.fn().mockResolvedValue(status({ handoffId: 'h', phase: 'failed', reason: 'waitTimeout' }));
  vi.stubGlobal('window', { rawdeskHarness: { command: async () => received('h') }, rawdeskWork: { query } });
  const { desk, hooks } = open();
  hooks.readAgents = () => hooks.readStatus([target]);
  await desk.engine(pick);
  expect(desk.notice).toMatchObject({ tone: 'error', text: expect.stringContaining('超时') });
});

it('does not overwrite a newer binding with late status from a previous selection', async () => {
  const deferred = Promise.withResolvers<ReturnType<typeof status>>();
  const query = vi.fn().mockReturnValueOnce(deferred.promise)
    .mockResolvedValueOnce(status({ handoffId: 'next', phase: 'applied', occupancyGeneration: 2 }, 2));
  const command = vi.fn().mockResolvedValueOnce(received('old')).mockResolvedValueOnce(received('next'));
  vi.stubGlobal('window', { rawdeskHarness: { command }, rawdeskWork: { query } });
  const { desk, hooks } = open();
  await desk.engine(pick);
  const late = hooks.readStatus([target]);
  await desk.engine(pick);
  deferred.resolve(status({ handoffId: 'old', phase: 'failed', reason: 'interrupted' }));
  await late;
  expect(desk.notice?.text).not.toContain('失败');
  await hooks.readStatus([target]);
  expect(query.mock.calls[1]?.[0].params).toEqual({ handoffId: 'next' });
  expect(desk.notice?.text).toContain('交接完成');
});

it.each(['prepare', 'confirm', 'disconnect'] as const)('reports %s failure, refreshes and suppresses concurrent approval', async failure => {
  const conflict = { ok: false, status: 'failed', error: { code: 'WRITE_CONFLICT' } };
  const prepare = vi.fn(async () => failure === 'prepare' ? conflict : { ok: true, value: { digest: 'digest' } });
  const confirm = vi.fn(async () => {
    if (failure === 'disconnect') throw new Error('offline');
    return conflict;
  });
  vi.stubGlobal('window', { rawdeskOwner: { prepare, confirm } });
  const { desk, hooks } = open();
  desk.world.approvals.set('item', { version: 2, approval: { actionId: 'a', approvalId: 'id', state: 'pending' },
    action: { bindingDigest: 'd' } } as ApprovalCard);
  await Promise.all([hooks.decide('item'), hooks.decide('item', 'no')]);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledTimes(failure === 'prepare' ? 0 : 1);
  expect(desk.notice).toMatchObject({ tone: 'error', text: expect.stringContaining(failure === 'disconnect' ? '待核实' : '已变化') });
  expect(hooks.refresh).toHaveBeenCalledTimes(1);
  expect(desk.world.deciding?.size).toBe(0);
});
