import { expect, it, vi } from 'vitest';
import { impactUnavailable, workerClosePreview } from '../../src/ui/features/desk/worker-impact.js';

const world = { deviceId: 'd', instanceId: 'i', worldId: 'w' };
const worker = { ...world, roleId: 'worker' };
const manager = { ...world, roleId: 'manager' };
const other = { ...world, roleId: 'other' };

function job(assignmentId: string, review?: string) {
  return {
    assignment: { assignmentId, origin: { role: manager }, offeredTo: worker },
    deliveries: review ? [{ delivery: { deliveryId: 'd', sender: { role: worker } } }] : [],
    ...(review && { lastDelivery: { deliveryId: 'd', review } }),
  };
}

function preview(rows: ReturnType<typeof job>[], signal = new AbortController().signal) {
  const query = vi.fn(async ({ method, target, params }) => {
    if (method === 'assignments.list') {
      expect(target).toEqual(worker);
      return { ok: true, value: { assignments: rows.map(r => r.assignment), position: { complete: true } } };
    }
    expect(method).toBe('assignments.read');
    expect(target).toEqual(world);
    if (params.assignmentId === 'hidden') return { ok: false };
    return { ok: true, value: rows.find(row => row.assignment.assignmentId === params.assignmentId) };
  });
  const result = workerClosePreview({ query } as unknown as Pick<Window['rawdeskWork'], 'query'>, worker, r => r.roleId, signal);
  return { query, result };
}

it('previews all current counterparties and preserves independent review, rework and transfer status', async () => {
  const jobs = [
    job('unclaimed'), job('pending', 'pending'), job('returned', 'returned'), job('accepted', 'accepted'),
    { ...job('withdrawn'), state: { status: 'withdrawn' } },
    { ...job('transferred', 'superseded'), state: { assignee: other } },
    { ...job('remote'), assignment: { ...job('remote').assignment, offeredTo: { ...worker, worldId: 'elsewhere' } } },
    { ...job('child'), assignment: { assignmentId: 'child', origin: { role: worker }, offeredTo: other } },
  ];
  const { query, result } = preview(jobs);
  expect(await result).toBe('未交付 2 单，待验 1 单，该岗派出未结 1 单，涉及manager、other。');
  expect(query).toHaveBeenCalledTimes(1 + jobs.length);
});

it('shows missing and legacy review status explicitly and never assumes acceptance', async () => {
  const legacy = job('legacy', 'pending');
  delete legacy.lastDelivery;
  expect(await preview([legacy, job('hidden')]).result).toContain('还有 2 单未核实');
});

it('limits detail reads, warns about unverified history and cancels on dismiss', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => job(String(i)));
  const { query, result } = preview(rows);
  expect(await result).toContain('还有 16 单未核实');
  expect(query).toHaveBeenCalledTimes(25);
  const cancelled = preview(rows, AbortSignal.abort());
  expect(await cancelled.result).toBe(impactUnavailable);
  expect(cancelled.query).not.toHaveBeenCalled();
});
