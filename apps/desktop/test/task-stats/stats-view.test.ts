import { expect, it, onTestFinished, vi } from 'vitest';
import type { UsageRound } from '@rawdesk/contracts/accounting';
import { layeredOrgPreviewWorld, type World } from '../../src/ui/features/desk/fixtures.js';
import { statsUsageParams, statsView, statsYearDays } from '../../src/ui/features/desk/view.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';

// 本机时区的某天某点
const at = (daysAgo: number, hour: number, now: number) => {
  const d = new Date(now);
  d.setHours(hour, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d.getTime();
};

// over 里写 undefined 表示去掉这一项（没有业务、还没结束）
type Over = { [K in keyof UsageRound]?: UsageRound[K] | undefined };
const round = (roleId: string, startedAtMs: number, over: Over = {}): UsageRound =>
  JSON.parse(JSON.stringify({ ...base(roleId, startedAtMs), ...over })) as UsageRound;
const base = (roleId: string, startedAtMs: number): UsageRound => ({
  consumptionId: `round/${roleId}-${startedAtMs}`,
  roleId,
  scope: 'node',
  scopeId: 'node-biz-na',
  accountRef: 'account-1',
  model: 'sonnet',
  vendor: 'claude',
  state: 'settled',
  currency: 'USD',
  amount: 250_000,
  estimated: false,
  startedAtMs,
  endedAtMs: startedAtMs + 60_000,
  models: [{ model: 'sonnet', independent: false, tokens: { input: 1_000, output: 500, cacheRead: 3_000, cacheCreation: 1_000 }, amount: 250_000, unpriced: false, cacheSaved: 8_100 }],
});

const withUsage = (rounds: UsageRound[] | undefined, error?: string): World => {
  const { world } = layeredOrgPreviewWorld();
  if (rounds) world.manage!.usage = { rounds };
  if (error) world.manage!.errors.usage = error;
  return world;
};

it('adds up the rounds of a range by local day, hour, business, model and role', () => {
  const now = at(0, 15, Date.now());
  const w = withUsage([
    round('ecom-leader', at(0, 9, now)),
    round('ecom-pm', at(2, 10, now), { scope: 'world', scopeId: undefined, models: [{ model: 'haiku', independent: false, tokens: { input: 2_000, output: 0 }, amount: 100_000, unpriced: false }], amount: 100_000 }),
    // 上一段（前 7 天）的一轮：不进本段，进 prev
    round('ecom-leader', at(9, 11, now)),
    // 不是美元的钱不加进花费，Token 照算
    round('gone-worker', at(1, 23, now), { currency: 'EUR', endedAtMs: undefined }),
  ]);
  const v = statsView(w, '7d', now);
  expect(v.missing).toBeUndefined();
  expect(v.daily).toHaveLength(7);
  expect(v.activity).toHaveLength(statsYearDays);
  expect(v.totals).toMatchObject({
    totalTokens: 5_500 + 2_000 + 5_500,
    cacheTokens: 8_000,
    inputTokens: 4_000,
    outputTokens: 1_000,
    turns: 3,
    sessions: 3,
    workMs: 120_000,
    cost: 0.35,
  });
  // 省下的钱也只算美元那一轮
  expect(v.totals.cacheSaved).toBeCloseTo(0.0081);
  // 读缓存 6 000 ÷ （输入 4 000 + 读写缓存 8 000）
  expect(v.totals.cacheShare).toBeCloseTo(0.5);
  expect(v.prev).toMatchObject({ totalTokens: 5_500, cost: 0.25, workMs: 60_000 });
  expect(v.daily.at(-1)).toMatchObject({ totalTokens: 5_500, cost: 0.25, workMs: 60_000 });

  const today = (new Date(now).getDay() + 6) % 7;
  expect(v.hourly[today]![9]).toBe(5_500);
  expect(v.flows).toEqual([
    { source: '跨境电商 · 北美业务', model: 'sonnet', tokens: 11_000 },
    { source: '世界级岗位', model: 'haiku', tokens: 2_000 },
  ]);
  expect(v.byProvider).toEqual([{ provider: 'Claude Code', cost: 0.35 }]);
  expect(v.ranking.map((r) => [r.name, r.tokens])).toEqual([
    ['Leader', 5_500],
    ['已收回的临时 Worker', 5_500],
    ['投放主管', 2_000],
  ]);
  expect(v.ranking[0]!.last14).toHaveLength(14);
  expect(v.ranking[0]!.last14.at(-1)).toBe(5_500);
  expect(v.ranking[0]!.last14[4]).toBe(5_500);

  const day = statsView(w, 'today', now);
  expect(day.totals.turns).toBe(1);
  const all = statsView(w, 'all', now);
  expect(all.totals.turns).toBe(4);
  expect(all.daily).toHaveLength(10);
  expect(all.prev).toBeNull();
});

it('says why there are no numbers instead of showing zero', () => {
  expect(statsView(withUsage(undefined), '7d').missing).toBe('正在读取用量…');
  expect(statsView(withUsage(undefined, '无法读取用量：引擎没有响应'), '7d').missing).toBe('无法读取用量：引擎没有响应');
  const none = statsView(withUsage([]), '30d');
  expect(none.missing).toBeUndefined();
  expect(none.totals.totalTokens).toBe(0);
  expect(none.totals.cacheShare).toBeNull();
  expect(none.prev).toEqual({ totalTokens: 0, cost: 0, workMs: 0, cacheShare: null });
});

it('merges per-currency day totals with recent detail without changing any stats or counting a day twice', () => {
  const now = new Date(2026, 11, 13, 18).getTime();
  const recent = [round('ecom-leader', at(0, 9, now)), round('ecom-leader', at(13, 0, now))];
  const early = at(100, 23, now);
  const full = withUsage([...recent, round('older', early), round('older', early + 1, { currency: 'EUR' })]);
  const compact = withUsage(recent);
  const params = statsUsageParams('7d', now);
  expect(params.fromMs).toBe(at(statsYearDays - 1, 0, now));
  expect(params.dayBoundariesMs?.at(-1)).toBe(at(13, 0, now));
  expect(statsUsageParams('30d', now).dayBoundariesMs?.at(-1)).toBe(at(59, 0, now));
  expect(statsUsageParams('all', now)).toEqual({});
  compact.manage!.usage = { rounds: recent, fromMs: params.fromMs!, detailFromMs: params.dayBoundariesMs!.at(-1)!,
    days: ['USD', 'EUR'].map(currency => ({ startedAtMs: at(100, 0, now), currency,
      inputTokens: 1_000, outputTokens: 500, cacheTokens: 4_000, workMs: 60_000, amount: 250_000 })) };
  for (const range of ['today', '7d'] as const) expect(statsView(compact, range, now)).toEqual(statsView(full, range, now));
  expect(statsView(compact, '30d', now).missing).toBeDefined();
  expect(statsView(compact, 'all', now).missing).toBeDefined();
});

it('uses the annual aggregate by default, retries only unsupported engines and leaves full history unbounded', async () => {
  type Hooks = { start(): Promise<void>; readUsage(company: object, range: string): Promise<void> };
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  vi.spyOn(RealDesk.prototype as unknown as Hooks, 'start').mockResolvedValue(undefined);
  const usageHistory = vi.fn().mockResolvedValue({ ok: true, value: { rounds: [], days: [] } });
  vi.stubGlobal('window', { rawdeskOwner: { usageHistory } });
  const desk = new RealDesk();
  const hooks = desk as unknown as Hooks;
  const company = { world: { deviceId: 'd', instanceId: 'i', worldId: 'w' } };
  await hooks.readUsage(company, '7d');
  expect(usageHistory.mock.calls[0]![1].dayBoundariesMs).toHaveLength(statsYearDays - 14 + 1);
  expect(desk.worldFor('').manage!.usage?.days).toEqual([]);
  usageHistory.mockClear().mockResolvedValueOnce({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
    .mockResolvedValueOnce({ ok: true, value: { rounds: [] } });
  await hooks.readUsage(company, '30d');
  expect(usageHistory.mock.calls[1]![1]).toEqual({ fromMs: usageHistory.mock.calls[0]![1].fromMs });
  expect(desk.worldFor('').manage!.usage?.days).toBeUndefined();
  usageHistory.mockClear().mockResolvedValueOnce({ ok: false, error: { code: 'HOST_OFFLINE' } });
  await hooks.readUsage(company, '7d');
  expect(usageHistory).toHaveBeenCalledTimes(1);
  await hooks.readUsage(company, 'all');
  expect(usageHistory).toHaveBeenLastCalledWith(company.world, {});
});
