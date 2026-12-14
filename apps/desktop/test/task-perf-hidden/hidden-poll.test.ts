import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization } from '@rawdesk/contracts/base';
import type { MailApi } from '../../src/preload/mail.js';

// 窗口藏起来时每 1.5 秒还整遍读（十几到二十几个请求，每个岗位还单读一次状态），引擎、主进程、守护空闲时一直转（2026-12-09 实测引擎约 2.5% CPU）。
// 藏着只读弹系统通知要用的几样；露出来马上整遍读。

const world = { deviceId: 'mac-1', instanceId: 'dev', worldId: 'world-1' };
const company: CreatedOrganization = {
  world, version: 1, workspace: { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: '.' },
  roles: [
    { address: { ...world, roleId: 'ceo' }, displayName: 'CEO' },
    { address: { ...world, roleId: 'leader' }, displayName: 'Leader' },
  ],
};

// 读过什么：desk.<接口>().<方法>，查询再带上引擎方法名
const calls: string[] = [];
let watermark: number | undefined;
const follow = vi.fn<MailApi['follow']>(() => () => undefined);
const offline = { ok: false, error: { code: 'HOST_OFFLINE', location: 'test', retry: 'sameCommand', correlationId: 'x' } };
// 旧 preload 不提供 runtime.watermark，仍须兼容没有 Worker 快照水位的情况。
const api = (name: string) => name === 'runtime' ? {} : new Proxy({}, {
  get: (_, method: string) => name === 'mail' && method === 'follow' ? follow : (request?: { method?: string }) => {
    calls.push(`${name}.${method}${request?.method ? ':' + request.method : ''}`);
    if (watermark !== undefined && request?.method === 'organization.listWorkers')
      return Promise.resolve({ ok: true, value: { workers: [], position: { watermark } } });
    if (watermark !== undefined && request?.method === 'occupancy.statuses')
      return Promise.resolve({ ok: true, value: { statuses: company.roles.map(({ address }) => ({ role: address, commitSequence: watermark, paused: false })) } });
    if (watermark !== undefined && request?.method === 'occupancy.status')
      return Promise.resolve({ ok: true, value: { role: (request as { target?: unknown }).target, commitSequence: watermark, paused: false } });
    if (name === 'mail' && method === 'current') return Promise.resolve({ ok: true, value: { company } });
    if (name === 'organization' && method === 'folders') return Promise.resolve([]);
    return Promise.resolve(offline);
  },
});
vi.mock('../../src/ui/shared/api/index.js', () => ({
  desk: new Proxy({}, { get: (_, name: string) => () => api(name) }),
  adoptPreviews: vi.fn(), agentLogin: vi.fn(), pickDirectory: vi.fn(), uploadPending: vi.fn(),
}));

const page = { visibilityState: 'visible' as DocumentVisibilityState, listeners: [] as (() => void)[] };
function show(state: DocumentVisibilityState) {
  page.visibilityState = state;
  for (const listener of page.listeners) listener();
}

beforeEach(() => {
  calls.length = 0;
  page.listeners.length = 0;
  page.visibilityState = 'visible';
  watermark = undefined;
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal('document', {
    get visibilityState() { return page.visibilityState; },
    addEventListener: (type: string, listener: () => void) => { if (type === 'visibilitychange') page.listeners.push(listener); },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hiddenReads = ['organization.query:organization.read', 'work.query:organization.listWorkers',
  'owner.inboxList', 'owner.systemMessages', 'collaboration.query:notifications.status'];

const visibleReads = [...hiddenReads, 'originals.timeline', 'work.query:occupancy.statuses', 'harness.query:agents.list'];

it('reads only what system notifications need while the window is hidden, and everything again once it shows', async () => {
  const { RealDesk } = await import('../../src/ui/features/desk/real.js');
  new RealDesk();
  await vi.advanceTimersByTimeAsync(0);
  // 露着：整遍读，包括看得见才用的对话、状态、Agent
  expect(calls).toEqual(expect.arrayContaining(visibleReads));

  show('hidden');
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1500);
  expect([...new Set(calls)].sort()).toEqual([...hiddenReads].sort());
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(1500);
  expect([...new Set(calls)].sort()).toEqual([...hiddenReads].sort());

  // 订阅仍会送来轮变化，不能绕过隐藏窗口的读取限制。
  calls.length = 0;
  const onUpdate = follow.mock.calls[0]![3];
  onUpdate({ commitSequence: 1, messages: [], deliveries: [], roundsChanged: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual([]);
  onUpdate({ commitSequence: 2, messages: [], deliveries: [], itemIds: ['pending'] });
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.sort()).toEqual(['owner.inboxList', 'owner.systemMessages', 'collaboration.query:notifications.status'].sort());

  // 刷新还没结束就再次隐藏，也不能继续查岗位状态或预读其他岗位。
  show('visible');
  expect(calls).toContain('originals.timeline');
  show('hidden');
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).not.toContain('work.query:occupancy.status');
  expect(calls).not.toContain('work.query:occupancy.statuses');
  expect(calls).not.toContain('originals.timeline');

  // 一露出来就整遍读，不等下一个 1.5 秒
  calls.length = 0;
  show('visible');
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toEqual(expect.arrayContaining(visibleReads));
});

it('skips idle status reads and retries one batch on a changed or missing snapshot', async () => {
  const { RealDesk } = await import('../../src/ui/features/desk/real.js');
  watermark = 40;
  new RealDesk();
  const count = () => calls.filter(call => call.startsWith('work.query:occupancy.status')).length;
  await vi.advanceTimersByTimeAsync(0);
  expect(count()).toBeGreaterThanOrEqual(1);
  calls.length = 0;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(count()).toBe(0);
  watermark++;
  await vi.advanceTimersByTimeAsync(1500);
  expect(count()).toBe(1);
  watermark = undefined;
  await vi.advanceTimersByTimeAsync(1500);
  expect(count()).toBe(2);
});
