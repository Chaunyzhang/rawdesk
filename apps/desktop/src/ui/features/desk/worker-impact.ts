import type { RoleAddress } from '@rawdesk/contracts/base';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { dispatchDelivery } from './dispatch.js';

export const impactUnavailable = '暂时无法核对关联单据，仍可收回。';
export const closeEffect = '收回后该岗结束会话、退出群聊并停止接单。其他岗位继续工作，对话和回执保留，待验单仍需验收。';

const same = (a: RoleAddress, b?: RoleAddress) => b !== undefined && a.roleId === b.roleId && a.worldId === b.worldId &&
  a.deviceId === b.deviceId && a.instanceId === b.instanceId;

function impact(role: RoleAddress, view: AssignmentView) {
  if (view.state?.status === 'withdrawn') return;
  const origin = view.assignment.origin.role;
  const recipient = view.state?.assignee ?? view.claim?.claimant.role ?? view.assignment.offeredTo;
  const sent = same(role, origin);
  const last = view.lastDelivery;
  const delivery = last ? view.deliveries.find(d => d.delivery.deliveryId === last.deliveryId) : view.deliveries.at(-1);
  if (!sent && !same(role, recipient ?? delivery?.delivery.sender.role)) return;
  const review = last?.review;
  if (review === 'accepted') return;
  if (delivery && !review && dispatchDelivery(view) !== 'returned') return { kind: 'unknown' } as const;
  if (sent) return { kind: 'outgoing', other: recipient } as const;
  return { kind: review === 'pending' ? 'pending' : 'undelivered', other: origin } as const;
}

// Only on opening the confirmation. Bound both the number and concurrency of
// full reads. Missing or older data must never turn into an all-clear.
export async function workerClosePreview(api: Pick<Window['rawdeskWork'], 'query'>, role: RoleAddress,
  name: (role: RoleAddress) => string, signal: AbortSignal) {
  if (signal.aborted) return impactUnavailable;
  const list = await api.query({ method: 'assignments.list', target: role, params: {} });
  if (!list.ok || !Array.isArray(list.value.assignments)) return impactUnavailable;
  const ids = [...new Set(list.value.assignments.map(a => a.assignmentId))];
  const target = { deviceId: role.deviceId, instanceId: role.instanceId, worldId: role.worldId };
  const totals = { pending: 0, undelivered: 0, outgoing: 0, unknown: 0 };
  const others = new Map<string, string>();
  const latest = ids.slice(-24);
  totals.unknown = ids.length - latest.length;
  for (let i = 0; i < latest.length; i += 4) {
    if (signal.aborted) return impactUnavailable;
    await Promise.all(latest.slice(i, i + 4).map(async assignmentId => {
      const read = await api.query({ method: 'assignments.read', target, params: { assignmentId } }).catch(() => undefined);
      if (!read?.ok || read.value?.assignment?.assignmentId !== assignmentId || !Array.isArray(read.value.deliveries)) {
        totals.unknown++;
        return;
      }
      const entry = impact(role, read.value);
      if (!entry) return;
      totals[entry.kind]++;
      if (entry.kind !== 'unknown' && entry.other) others.set(JSON.stringify([entry.other.deviceId, entry.other.instanceId, entry.other.worldId, entry.other.roleId]), name(entry.other));
    }));
  }
  const names = [...others.values()].slice(0, 3).join('、');
  const affected = names ? `，涉及${names}${others.size > 3 ? '等 ' + others.size + ' 个岗位' : ''}` : '';
  const incomplete = totals.unknown || !list.value.position?.complete;
  const count = `未交付 ${totals.undelivered} 单，待验 ${totals.pending} 单，该岗派出未结 ${totals.outgoing} 单`;
  return (incomplete ? '已核对的单据中，' : '') + count + affected + '。' +
    (incomplete ? `还有${totals.unknown ? ' ' + totals.unknown + ' 单' : '单据'}未核实。` : '');
}
