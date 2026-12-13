import { afterEach, expect, it, vi } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { AssignmentView } from '@rawdesk/contracts/work';
import type { ChatWorld } from '../../src/ui/features/desk/fixtures.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { dispatchStatus } from '../../src/ui/features/desk/view.js';
import { acceptedDeliveryId, dispatchDelivery } from '../../src/ui/features/desk/dispatch.js';

const world = { deviceId: 'D', instanceId: 'I', worldId: 'W' };
const role = (roleId: string): RoleAddress => ({ ...world, roleId });
const assignmentId = 'job';
const issue = { assignmentId, offeredTo: role('writer'), origin: { role: role('editor') } };
const delivery = (id: string, stateVersion = 2, sender = 'writer') => ({
  delivery: { assignmentId, deliveryId: id, stateVersion, sender: { role: role(sender) } },
  artifacts: [{ ref: { artifactId: id, version: 1 }, title: '报告' }],
});
const v1 = {
  assignment: issue, version: 3, state: { assignmentId, assignee: role('writer'), version: 2, status: 'claimed' },
  deliveries: [delivery('v1')], lastDelivery: { deliveryId: 'v1', assignmentVersion: 3, stateVersion: 2 },
} as unknown as AssignmentView;
const accepted = (id: string) => ({ todoId: 'accept:' + id, assignmentId, title: '报告', acceptance: '通过', status: 'accepted' });
const returned = {
  ...v1, version: 4, lastRework: { deliveryId: 'v1', assignmentVersion: 4, messageId: 'return' }, todos: [accepted('v1')],
};
const v2 = {
  ...returned, version: 5, deliveries: [...v1.deliveries, delivery('v2')],
  lastDelivery: { deliveryId: 'v2', assignmentVersion: 5, stateVersion: 2 },
} as unknown as AssignmentView;

it('separates current review from the old acceptance retained after rework', () => {
  const read = { ...returned, lastDelivery: { ...returned.lastDelivery!, review: 'returned' as const } };
  expect(acceptedDeliveryId(read)).toBeUndefined();
  expect(dispatchDelivery(read)).toBe('returned');
  const newer = { ...v2, lastDelivery: { ...v2.lastDelivery!, review: 'pending' as const } };
  expect(dispatchDelivery(newer)).toBe('delivered');
  expect(acceptedDeliveryId(newer)).toBeUndefined();
  expect(dispatchDelivery({ ...newer, todos: [accepted('v2')], lastDelivery: { ...newer.lastDelivery, review: 'accepted' } })).toBe('accepted');
});

function setup() {
  vi.spyOn(RealDesk.prototype as unknown as { start(): Promise<void> }, 'start').mockResolvedValue();
  let source = v1;
  const fullRead = vi.fn(async () => ({ ok: true, value: source }));
  const query = vi.fn(async (request: { method: string; params: { assignmentIds?: string[] } }) => {
    if (request.method === 'assignments.read') return fullRead();
    expect(request.method).toBe('assignments.revisions');
    expect(request.params.assignmentIds).toEqual([assignmentId]);
    const id = source.lastDelivery?.deliveryId;
    const acceptedDeliveryId = source.todos?.some(t => t.todoId === 'accept:' + id) ? id : undefined;
    return { ok: true, value: { revisions: [{ assignmentId, version: source.version, stateVersion: source.state?.version, acceptedDeliveryId }] } };
  });
  vi.stubGlobal('window', { rawdeskWork: { query } });
  const desk = new RealDesk();
  const internal = desk as unknown as {
    company: { world: typeof world };
    readDispatches(chat: ChatWorld): Promise<void>;
    invalidateDispatch(id: string): void;
  };
  internal.company = { world };
  const entry = { kind: 'action', action: 'dispatch', value: { causeId: assignmentId } };
  const chat = { roleId: 'editor', timeline: { entries: [entry, entry] } } as unknown as ChatWorld;
  const cached = () => desk.world.dispatches!.get(assignmentId);
  return {
    query, fullRead, cached, desk, invalidate: () => internal.invalidateDispatch(assignmentId),
    status: () => dispatchStatus(desk.world, cached()),
    read: (next: AssignmentView) => { source = next; return internal.readDispatches(chat); },
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([true, false])('refreshes V2 after an earlier rework read, local return = %s', async local => {
  const f = setup();
  await f.read(v1);
  expect(f.status()?.text).toBe('已交货');
  if (local) f.invalidate();
  await f.read(returned);
  expect(f.status()).toEqual({ state: 'waiting', text: '已退回，等待新交付' });
  await f.read(returned);
  expect(f.fullRead).toHaveBeenCalledTimes(2);
  await f.read(v2);
  expect(f.status()).toEqual({ state: 'delivered', text: '已交货 · V2' });
  expect(f.cached()?.deliveries).toEqual(v2.deliveries);
  expect(f.cached()?.todos).toEqual([accepted('v1')]);
  await f.read({ ...v2, todos: [accepted('v1'), accepted('v2')] });
  expect(f.status()?.text).toBe('已验收 · V2');
  expect(f.fullRead).toHaveBeenCalledTimes(4);
});

it('retains V2 when a read from before rework arrives last and retries failed detail reads', async () => {
  const f = setup();
  const old = Promise.withResolvers<{ ok: boolean; value: AssignmentView }>();
  f.fullRead.mockImplementationOnce(() => old.promise);
  const stale = f.read(v1);
  await f.read(returned);
  f.fullRead.mockResolvedValueOnce({ ok: false, value: v1 });
  await f.read(v2);
  expect(f.cached()).toEqual(returned);
  await f.read(v2);
  old.resolve({ ok: true, value: v1 });
  await stale;
  expect(f.cached()).toEqual(v2);
});

it('refreshes an independent transfer, resets the attempt baseline and keeps withdrawal final', async () => {
  const f = setup();
  await f.read(v1);
  f.desk.world.dispatchesWorked!.add(assignmentId);
  const transfer = { ...v1, state: { ...v1.state!, assignee: role('reviewer'), version: 3 } };
  await f.read(transfer);
  expect(f.status()?.state).toBe('claimed');
  expect(f.desk.world.dispatchesWorked!.has(assignmentId)).toBe(false);
  const revised = { ...transfer, version: 4, deliveries: [...v1.deliveries, delivery('v2', 3, 'reviewer')],
    lastDelivery: { deliveryId: 'v2', stateVersion: 3, assignmentVersion: 4 } } as unknown as AssignmentView;
  await f.read(revised);
  expect(f.status()?.text).toBe('已交货 · V2');
  await f.read({ ...revised, state: { assignmentId, status: 'withdrawn', version: 4 } });
  expect(f.status()?.state).toBe('withdrawn');
  f.query.mockClear();
  await f.read(revised);
  expect(f.query).not.toHaveBeenCalled();
});

it('keeps polling after an older host returns an assignment in place of a revision batch', async () => {
  const f = setup();
  await f.read(v1);
  f.query.mockResolvedValueOnce({ ok: true, value: v1 });
  await f.read(returned);
  expect(f.status()?.state).toBe('waiting');
  f.query.mockRejectedValueOnce(new Error('No such method'));
  await f.read(v2);
  expect(f.status()?.text).toBe('已交货 · V2');
});

it('keeps a return visible on a legacy host without last-delivery pointers', async () => {
  const f = setup();
  const { lastDelivery: _first, ...old } = v1;
  const { lastDelivery: _latest, lastRework: _return, ...revised } = v2;
  await f.read(old);
  f.invalidate();
  await f.read({ ...old, version: 4 });
  expect(f.status()?.text).toBe('已退回，等待新交付');
  f.query.mockResolvedValueOnce({ ok: true, value: v1 });
  await f.read({ ...old, version: 4 });
  expect(f.status()?.state).toBe('waiting');
  f.query.mockResolvedValueOnce({ ok: true, value: v1 });
  await f.read(revised);
  expect(f.status()?.text).toBe('已交货 · V2');
});
