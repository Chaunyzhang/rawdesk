import { afterEach, expect, it, vi } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { RuntimeApi } from '../../src/preload/desk.js';
import { mergeWorldChanges } from '../../src/ui/features/desk/world-feed.js';
import type { MailApi } from '../../src/preload/mail.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { agentModels } from '../../src/ui/shared/api/agents.js';

const world = { instanceId: 'dev', deviceId: 'mac', worldId: 'desk' };
const company = { world, roles: ['ceo', 'pm'].map(roleId => ({ displayName: roleId, address: { ...world, roleId } })) };
const ok = (value: unknown) => ({ ok: true, value });
const offline = { ok: false, error: { code: 'HOST_OFFLINE', location: 'test', retry: 'sameCommand', correlationId: 'x' } };

const catalog = (id: string, stale = false) => ok({ catalog: [{ agent: { driverId: 'claude' }, models: {
  state: 'listed', stale, models: [{ model: id, efforts: [] }], permissionModes: [{ mode: id, displayName: id, asks: true }],
} }] });

async function mount(list: () => Promise<unknown> = async () => catalog('default'), followWorld?: RuntimeApi['followWorld']) {
  vi.useFakeTimers();
  let visibilityState = 'visible';
  const listeners: (() => void)[] = [];
  vi.stubGlobal('document', {
    get visibilityState() { return visibilityState; },
    addEventListener(event: string, listener: () => void) { if (event === 'visibilitychange') listeners.push(listener); },
  });
  const state = { engineLaunchId: 'a', commitSequence: 10 };
  const position = () => ({ target: world, watermark: state.commitSequence, connectionGeneration: 1, complete: true });
  const status = (role: RoleAddress) => ({ role, paused: false, commitSequence: state.commitSequence });
  const calls: string[] = [];
  const account = { loginRef: 'user-a', agy: 'a' };
  const query = vi.fn(async ({ method, target, params }: {
    method: string; target: RoleAddress; params: { roleIds: string[]; view?: string };
  }): Promise<unknown> => {
    calls.push(method);
    switch (method) {
      case 'organization.read': return ok({ worlds: [company] });
      case 'organization.listWorkers': return ok({ workers: [], position: position() });
      case 'occupancy.status': return ok(status(target));
      case 'occupancy.statuses': return ok({ statuses: params.roleIds.map(roleId => status({ ...world, roleId })) });
      case 'agents.bindings': return ok({ roles: [{
        role: company.roles[0]!.address, bindingVersion: 1, occupancyGeneration: 1,
        ...(params.view === 'desktop' ? { loginRef: account.loginRef } : {}),
        ...(params.view ? { agent: { driverId: 'claude' } } : { selection: { accountRef: account.loginRef } }),
      }] });
      case 'agents.accountSettings': return ok({ accounts: [{ driverId: 'agy', id: account.agy, current: true }], automaticAccountSwitching: false });
      case 'agents.list': return list();
      case 'notifications.status': return ok({ settings: { enabled: true, sound: false }, version: 1 });
      case 'plugins.list': return ok({ plugins: [] });
      case 'tools.list': return ok({ tools: [] });
      default: throw Error(method);
    }
  });
  const watermark = vi.fn(async (worldId: string): Promise<unknown> => {
    expect(worldId).toBe(world.worldId);
    return ok({ ...state });
  });
  const follow = vi.fn<MailApi['follow']>(() => vi.fn());
  const inbox = vi.fn(async (): Promise<unknown> => {
    calls.push('inbox');
    return ok({ items: [], position: position() });
  });
  vi.stubGlobal('window', {
    rawdeskRuntime: { watermark, followWorld },
    rawdeskMail: { current: async () => ok({ company }), follow },
    rawdeskOwner: {
      inboxList: inbox,
      systemMessages: async () => { calls.push('system'); return ok({ messages: [], position: position() }); },
    },
    rawdeskOriginals: { timeline: async (role: RoleAddress) => {
      calls.push('timeline.' + role.roleId);
      return ok({ entries: [], position: position(), historyTag: String(state.commitSequence) });
    } },
    rawdeskOrganization: { query },
    rawdeskHarness: { query, command: async () => ({ status: 'applied', result: { accounts: [] } }) },
    rawdeskWork: { query },
    rawdeskCollaboration: { query },
  });
  const desk = new RealDesk();
  await vi.advanceTimersByTimeAsync(0);
  const show = (visible: boolean) => {
    visibilityState = visible ? 'visible' : 'hidden';
    for (const change of listeners) change();
  };
  const push = (items?: string[]) => follow.mock.calls.at(-1)![3]({
    commitSequence: state.commitSequence, roundsChanged: true, messages: [], deliveries: [],
    ...(items ? { itemIds: items } : {}),
  });
  return { calls, state, desk, watermark, show, push, follow, inbox, account, query };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('uses only the selected world watermark while idle, including when hidden, without publishing unchanged snapshots', async () => {
  const { calls, desk, watermark, show, state } = await mount();
  expect(calls).toEqual(expect.arrayContaining(['timeline.ceo', 'timeline.pm', 'inbox', 'system', 'organization.read',
    'organization.listWorkers', 'agents.bindings', 'occupancy.statuses', 'plugins.list']));
  calls.length = 0;
  watermark.mockClear();
  const changed = vi.fn();
  desk.subscribe(changed);
  await vi.advanceTimersByTimeAsync(15_000);
  show(false);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(watermark).toHaveBeenCalledTimes(20);
  expect(calls).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
  state.commitSequence++;
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls.sort()).toEqual(['organization.listWorkers', 'organization.read', 'inbox', 'system', 'notifications.status'].sort());
  calls.length = 0;
  show(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual(expect.arrayContaining(['timeline.ceo', 'occupancy.statuses', 'agents.bindings']));
});

it('coalesces bursts for the watched role without delaying other roles or refreshing static catalogs', async () => {
  const { calls, state, desk, push } = await mount();
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1450);
  state.commitSequence++;
  for (let i = 0; i < 50; i++) push();
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.filter(name => name === 'timeline.ceo')).toHaveLength(2);
  expect(calls.every(name => name === 'timeline.ceo' || name === 'occupancy.status')).toBe(true);
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(50);
  expect(desk.world.occupancy.get('pm')?.commitSequence).toBe(state.commitSequence);
  expect(calls).toContain('inbox');
  expect(calls).not.toContain('timeline.ceo');
  expect(calls).not.toContain('plugins.list');
  expect(calls).not.toContain('tools.list');
  calls.length = 0;
  push(['item']);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.sort()).toEqual(['timeline.ceo', 'occupancy.status', 'inbox', 'system', 'notifications.status'].sort());
});

it('catches up after a failed probe, a broken stream and a restarted or restored engine', async () => {
  const { calls, state, desk, watermark, follow, query, push } = await mount();
  calls.length = 0;
  watermark.mockResolvedValueOnce(offline);
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls).toEqual([]);
  expect(desk.worldFor('ceo').chat.error).toBeTruthy();
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls).toContain('timeline.ceo');
  expect(desk.worldFor('ceo').chat.error).toBeUndefined();
  calls.length = 0;
  follow.mock.calls.at(-1)![4]();
  await vi.advanceTimersByTimeAsync(1500);
  expect(follow).toHaveBeenCalledTimes(2);
  expect(calls).toContain('timeline.ceo');
  calls.length = 0;
  state.engineLaunchId = 'b';
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls).toContain('occupancy.statuses');
  expect(follow).toHaveBeenCalledTimes(3);
  const old = Promise.withResolvers<unknown>();
  query.mockReturnValueOnce(old.promise);
  push();
  await vi.advanceTimersByTimeAsync(0);
  state.commitSequence = 4;
  await vi.advanceTimersByTimeAsync(1500);
  expect(desk.world.occupancy.get('pm')?.commitSequence).toBe(4);
  expect(follow.mock.calls.at(-1)![2]).toBe(4);
  old.resolve(ok({ role: company.roles[0]!.address, paused: true, commitSequence: 10 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(desk.world.occupancy.get('ceo')).toMatchObject({ commitSequence: 4, paused: false });
});

it('retries failed inbox pages at the same watermark without rereading successful views', async () => {
  const { calls, state, inbox } = await mount();
  state.commitSequence++;
  inbox.mockResolvedValueOnce(offline);
  await vi.advanceTimersByTimeAsync(1500);
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls.sort()).toEqual(['inbox', 'system', 'notifications.status'].sort());
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls).toEqual([]);
});

it('reads account settings on entry, after changes and occasionally while visible, independently of commits and pushes', async () => {
  const { calls, state, desk, show, push } = await mount();
  const accounts = () => calls.filter(name => name === 'agents.accountSettings').length;
  expect(accounts()).toBe(0);
  desk.go({ settings: 'agents' });
  await vi.advanceTimersByTimeAsync(0);
  expect(accounts()).toBe(1);
  for (let i = 0; i < 10; i++) {
    state.commitSequence++;
    push();
    await vi.advanceTimersByTimeAsync(1500);
  }
  expect(accounts()).toBe(1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(accounts()).toBe(2);
  await desk.engine({ kind: 'accounts.configure', params: { action: 'automatic', enabled: true } });
  await vi.advanceTimersByTimeAsync(0);
  expect(accounts()).toBe(3);
  show(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(accounts()).toBe(3);
  show(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(accounts()).toBe(4);
  desk.go({ settings: undefined });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(accounts()).toBe(4);
});

it('retries the first catalog failure promptly and keeps a usable catalog while idle', async () => {
  const list = vi.fn(async (): Promise<unknown> => catalog('fresh')).mockResolvedValueOnce(offline);
  const { desk } = await mount(list);
  expect(agentModels('claude')).toEqual([]);
  await vi.advanceTimersByTimeAsync(1500);
  expect(agentModels('claude')).toMatchObject([{ id: 'fresh' }]);
  expect(desk.world.permissionModes?.get('claude')).toMatchObject([{ mode: 'fresh' }]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(list).toHaveBeenCalledTimes(2);
});

it('replaces models and modes after a login change, including stale tables and late results from a previous login', async () => {
  const old = Promise.withResolvers<unknown>();
  const list = vi.fn(async (): Promise<unknown> => catalog('new')).mockReturnValueOnce(old.promise);
  const { desk, state, account } = await mount(list);
  account.loginRef = 'user-b';
  state.commitSequence++;
  await vi.advanceTimersByTimeAsync(1500);
  expect(list).toHaveBeenCalledTimes(2);
  old.resolve(catalog('old'));
  await vi.advanceTimersByTimeAsync(0);
  expect(agentModels('claude')).toMatchObject([{ id: 'new' }]);
  expect(desk.world.permissionModes?.get('claude')).toMatchObject([{ mode: 'new' }]);
  desk.go({ settings: 'agents' });
  await vi.advanceTimersByTimeAsync(0);
  account.agy = 'b';
  list.mockResolvedValueOnce(catalog('obsolete', true));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(list).toHaveBeenCalledTimes(3);
  expect(agentModels('claude')).toEqual([]);
  expect(desk.world.permissionModes?.has('claude')).toBe(false);
  await desk.engine({ kind: 'agent.rescan', roleId: 'ceo' });
  await vi.advanceTimersByTimeAsync(0);
  expect(agentModels('claude')).toMatchObject([{ id: 'new' }]);
});

const frame = (after: number, ...areas: string[]) => ({
  engineLaunchId: 'a', worldId: world.worldId, afterSequence: after, commitSequence: after + 1, areas,
});
const snapshot = { ...frame(10, 'snapshot'), commitSequence: 10 };

it('uses one scoped subscription, handles gaps and resumes after losing a live stream', async () => {
  const listen = vi.fn<NonNullable<RuntimeApi['followWorld']>>(() => vi.fn());
  const { calls, state, watermark, query } = await mount(undefined, listen);
  const [id, push, close] = listen.mock.calls[0]!;
  expect(id).toBe(world.worldId);
  push(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  calls.length = 0;
  watermark.mockClear();
  await vi.advanceTimersByTimeAsync(65_000);
  expect(watermark).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
  push({ ...frame(10, 'all'), worldId: 'unrelated' });
  state.commitSequence = 11;
  push(frame(10, 'notifications'));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual(['notifications.status']);
  calls.length = 0;
  state.commitSequence++;
  push({ ...frame(11, 'status'), roleIds: ['pm'] });
  await vi.advanceTimersByTimeAsync(0);
  expect(query.mock.calls.filter(([r]) => r.method === 'occupancy.status').at(-1)?.[0].target.roleId).toBe('pm');
  expect(calls).not.toContain('occupancy.statuses');
  expect(calls).not.toContain('agents.bindings');
  state.commitSequence = 15;
  push(frame(14, 'notifications'));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toContain('organization.read');
  calls.length = 0;
  close();
  push(frame(15, 'notifications'));
  await vi.advanceTimersByTimeAsync(1500);
  expect(listen).toHaveBeenCalledTimes(2);
  expect(watermark).toHaveBeenCalledTimes(1);
  expect(calls).toContain('organization.read');
  calls.length = 0;
  listen.mock.calls[1]![1]({ ...snapshot, afterSequence: 15, commitSequence: 15 });
  await vi.advanceTimersByTimeAsync(6000);
  expect(calls).toEqual([]);
});

it('coalesces contiguous changes and expands incomplete hints instead of dropping unscoped changes', () => {
  const a = { ...frame(4, 'status'), roleIds: ['a'] };
  const b = { ...frame(5, 'status'), roleIds: ['b'] };
  expect(mergeWorldChanges(a, b)).toMatchObject({ roleIds: ['a', 'b'], afterSequence: 4, commitSequence: 6 });
  expect(mergeWorldChanges(a, frame(5, 'status')).roleIds).toBeUndefined();
  expect(mergeWorldChanges(a, frame(6, 'chat')).areas).toContain('all');
  expect(mergeWorldChanges(a, { ...b, engineLaunchId: 'restart' }).areas).toContain('all');
  expect(mergeWorldChanges(a, { ...b, roleIds: Array.from({ length: 256 }, (_, i) => String(i)) }).roleIds).toBeUndefined();
});

it('updates account observations without a world commit and without reopening the roster', async () => {
  const listen = vi.fn<NonNullable<RuntimeApi['followWorld']>>(() => vi.fn());
  const { desk, calls, watermark } = await mount(undefined, listen);
  const push = listen.mock.calls[0]![1];
  push(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  desk.go({ settings: 'agents' });
  await vi.advanceTimersByTimeAsync(0);
  calls.length = 0;
  watermark.mockClear();
  push({ ...snapshot, areas: ['accounts'] });
  await vi.advanceTimersByTimeAsync(65_000);
  expect(calls).toEqual(['agents.accountSettings']);
  expect(watermark).not.toHaveBeenCalled();
});
