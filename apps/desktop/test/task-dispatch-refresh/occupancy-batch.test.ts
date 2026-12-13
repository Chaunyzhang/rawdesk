import { afterEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { PendingHandoffs } from '../../src/ui/features/desk/summary-handoff.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';

const world = { deviceId: 'D', instanceId: 'I', worldId: 'W' };
const role = (roleId: string): RoleAddress => ({ ...world, roleId });
const status = (roleId: string, commitSequence: number, paused = false) => ({ role: role(roleId), commitSequence, paused });
type Query = { method: string; target: WorldAddress & { roleId?: string }; params: { roleIds?: string[]; handoffId?: string } };
type Hooks = {
  start(): Promise<void>;
  company: CreatedOrganization;
  handoffs: PendingHandoffs;
  readOccupancy(company: CreatedOrganization, watermark?: number): Promise<void>;
  readStatus(roles: RoleAddress[]): Promise<void>;
};
function setup(count = 2) {
  vi.spyOn(RealDesk.prototype as unknown as Hooks, 'start').mockResolvedValue(undefined);
  const company = {
    world, version: 1, workspace: { ownerDeviceId: 'D', rootId: 'root', relativePath: '.' },
    roles: Array.from({ length: count }, (_, i) => ({ address: role(String(i)), displayName: String(i) })),
  };
  let current = 1;
  const query = vi.fn(async (request: Query): Promise<unknown> => {
    if (request.method === 'occupancy.status') return { ok: true, value: status(request.target.roleId!, current) };
    const statuses = request.params.roleIds!.map(id => status(id, current, id === '42' && current === 2)).reverse();
    return { ok: true, value: { statuses } };
  });
  vi.stubGlobal('window', { rawdeskWork: { query } });
  const desk = new RealDesk();
  const hooks = desk as unknown as Hooks;
  hooks.company = company;
  return {
    hooks, desk, query, statuses: desk.world.occupancy,
    read: (watermark?: number) => { if (watermark !== undefined) current = watermark; return hooks.readOccupancy(company, watermark); },
  };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('refreshes a hundred roles and workers with one query per changed watermark and joins by full address', async () => {
  const f = setup(100);
  f.desk.world.workers.workers = [role('worker'), role('1'), { ...role('42'), instanceId: 'remote' },
    { ...role('foreign'), deviceId: 'remote' }].map(address => ({ worker: { role: address } })) as typeof f.desk.world.workers.workers;
  await f.read(1);
  await f.read(1);
  expect(f.query).toHaveBeenCalledTimes(1);
  const [first] = f.query.mock.calls[0]!;
  expect(first).toMatchObject({ method: 'occupancy.statuses', target: world });
  expect(first.params.roleIds).toHaveLength(101);
  expect(f.statuses.get('worker')).toEqual(status('worker', 1));
  expect(f.statuses.has('foreign')).toBe(false);
  await f.read(2);
  expect(f.query).toHaveBeenCalledTimes(2);
  expect(f.statuses.get('42')).toEqual(status('42', 2, true));
  await f.read();
  expect(f.query).toHaveBeenCalledTimes(3);
});

it('keeps handoff ids on the single-role path and only retries missing or wrong-world statuses', async () => {
  const f = setup(3);
  f.hooks.handoffs.set(role('2'), { id: 'mine', generation: 1 });
  f.query.mockResolvedValueOnce({ ok: true, value: status('2', 1) })
    .mockResolvedValueOnce({ ok: true, value: { statuses: [null, status('0', 1),
      { ...status('1', 10, true), role: { ...role('1'), worldId: 'other' } }] } });
  await f.read(1);
  expect(f.query.mock.calls.map(([q]) => q)).toEqual([
    { method: 'occupancy.status', target: role('2'), params: { handoffId: 'mine' } },
    { method: 'occupancy.statuses', target: world, params: { roleIds: ['0', '1'] } },
    { method: 'occupancy.status', target: role('1'), params: {} },
  ]);
  expect(f.statuses.get('1')).toEqual(status('1', 1));
});

it('degrades missing batch support to single reads but does not multiply outage errors', async () => {
  const f = setup();
  for (const response of [{ ok: true, value: status('0', 1) }, { ok: false, error: { code: 'PROTOCOL_UNSUPPORTED' } }]) {
    f.query.mockClear().mockResolvedValueOnce(response);
    await f.read();
    expect(f.query).toHaveBeenCalledTimes(3);
    expect(f.statuses.size).toBe(2);
  }
  f.query.mockClear().mockResolvedValueOnce({ ok: false, error: { code: 'HOST_OFFLINE' } });
  await f.read(2);
  expect(f.query).toHaveBeenCalledTimes(1);
  expect(f.statuses.get('1')).toEqual(status('1', 1));
  await f.read(2);
  expect(f.statuses.get('1')).toEqual(status('1', 2));
});

it('does not let a late batch overwrite a newer pushed role read', async () => {
  const f = setup();
  const old = Promise.withResolvers<unknown>();
  f.query.mockImplementationOnce(() => old.promise);
  const reading = f.read(1);
  f.query.mockResolvedValueOnce({ ok: true, value: status('1', 2, true) });
  await f.hooks.readStatus([role('1')]);
  old.resolve({ ok: true, value: { statuses: [status('0', 1), status('1', 1)] } });
  await reading;
  expect(f.statuses.get('0')).toEqual(status('0', 1));
  expect(f.statuses.get('1')).toEqual(status('1', 2, true));
});
