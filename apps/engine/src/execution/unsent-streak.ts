import type { RoleAddress } from '@rawdesk/contracts/base';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { clearReminder } from '@rawdesk/owner-inbox/system-messages';
import { put } from './wake.js';

// A role whose rounds keep failing before anything reaches the Agent (the session will not open, the host will
// not start) keeps one per-role reminder that counts consecutive failures and backs off retries instead of
// stopping forever. The first round that opens with queued mail clears it; retiring a temporary Worker clears it too.
export const unsentKind = 'execution.unsent' as const;
export const unsentHold = 3;
export const unsentBackoffMs = [60_000, 5 * 60_000, 30 * 60_000, 60 * 60_000] as const;

export const unsentStreakRef = (roleId: string) => ({ domain: 'execution.unsentStreak', id: roleId });
export const unsentReminderId = (roleId: string) => JSON.stringify([unsentKind, roleId]);

export type UnsentStreak = { count: number; nextRetryAtMs?: number };

export function unsentDelayMs(count: number) {
  return count < unsentHold ? 0 : unsentBackoffMs[Math.min(count - unsentHold, unsentBackoffMs.length - 1)]!;
}

/** Count one more unsent round for the role and schedule backoff once consecutive failures reach unsentHold. */
export function countUnsent(tx: WriteTransaction, role: RoleAddress, nowMs = Date.now()) {
  const ref = unsentStreakRef(role.roleId);
  const prior = tx.readRow(ref)?.value as UnsentStreak | undefined;
  const open = !!prior && prior.count > 0 && tx.readRow({ domain: 'owner-inbox.item', id: unsentReminderId(role.roleId) })?.value.status === 'open';
  const count = open ? prior.count + 1 : 1;
  const delay = unsentDelayMs(count);
  const nextRetryAtMs = delay > 0 ? nowMs + delay : undefined;
  const streak: UnsentStreak = { count, ...(nextRetryAtMs !== undefined && { nextRetryAtMs }) };
  put(tx, ref, streak);
  return streak;
}

function formatRetryTime(atMs: number) {
  return new Date(atMs).toISOString().slice(11, 19) + ' UTC';
}

/** Placeholder factual text for the per-role unsent reminder (final copy owned by Product). */
export function unsentBody(roleName: string, count: number, nextRetryAtMs?: number) {
  if (nextRetryAtMs !== undefined) {
    return roleName + ' 连续 ' + count + ' 次没能把消息发给 Agent，将于 ' + formatRetryTime(nextRetryAtMs) + ' 再试。';
  }
  return roleName + ' 连续 ' + count + ' 次没能把消息发给 Agent，即将重试。';
}

/** A round with mail opened or a temporary Worker retired: clear the reminder and reset the streak. */
export function clearUnsent(tx: WriteTransaction, role: RoleAddress) {
  const ref = unsentStreakRef(role.roleId);
  const streak = tx.readRow(ref)?.value as UnsentStreak | undefined;
  if (streak && (streak.count !== 0 || streak.nextRetryAtMs !== undefined)) put(tx, ref, { count: 0 });
  const rows = clearReminder(tx, unsentReminderId(role.roleId), unsentKind);
  if (rows.length) tx.apply({ rows });
}
