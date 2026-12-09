import type { RoleAddress } from '@rawdesk/contracts/base';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { organizationName } from '@rawdesk/owner-inbox/system-messages';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { put } from './wake.js';

// A role whose rounds keep failing before anything reaches the Agent (the session will not open, the host will
// not start) keeps one owner notice that counts the failures in place, instead of one notice per attempt.
// After unsentHold failures in a row the engine stops re-sending on its own: the returned mail stays queued and the
// role's mail wake goes idle, so the next incoming message tries once more. The first round that opens clears it.
// Before this, a temporary Worker on Antigravity 1.5.27 (which refuses an absolute --app-data-dir) was re-sent
// back to back eleven times and left eleven identical notices.
export const unsentHold = 3;

export const unsentStreakRef = (roleId: string) => ({ domain: 'execution.unsentStreak', id: roleId });

type UnsentStreak = { itemId: string; count: number; attemptId: string };

/** Count one more unsent round for the role. Returns the notice to write and how many in a row this is. */
export function countUnsent(tx: WriteTransaction, role: RoleAddress, attemptId: string, itemId: string) {
  const ref = unsentStreakRef(role.roleId);
  const prior = tx.readRow(ref)?.value as UnsentStreak | undefined;
  const open = !!prior && prior.count > 0 && tx.readRow({ domain: 'owner-inbox.item', id: prior.itemId })?.value.status === 'open';
  const streak: UnsentStreak = open ? { itemId: prior.itemId, count: prior.count + 1, attemptId } : { itemId, count: 1, attemptId };
  put(tx, ref, streak);
  if (streak.count >= unsentHold) {
    const wake = mailWakeupRef(role);
    const marker = tx.readRow(wake)?.value;
    if (marker?.status === 'pending') put(tx, wake, { ...marker, status: 'idle' });
  }
  return streak;
}

/** What the notice says after this many unsent rounds in a row. */
export function unsentBody(roleName: string, count: number) {
  if (count >= unsentHold) return roleName + ' 连续 ' + count + ' 次没能发出去，已停止重试；给它发条消息会再试一次。';
  return roleName + ' 这一轮没能发出去，已放回队列' + (count > 1 ? '（连续第 ' + count + ' 次）' : '') + '。';
}

/** A round for the role opened: resolve the counted notice and start over. */
export function clearUnsent(tx: WriteTransaction, role: RoleAddress) {
  const ref = unsentStreakRef(role.roleId);
  const streak = tx.readRow(ref)?.value as UnsentStreak | undefined;
  if (!streak || streak.count === 0) return;
  put(tx, ref, { ...streak, count: 0 });
  const notice = { domain: 'owner-inbox.item', id: streak.itemId };
  const item = tx.readRow(notice)?.value;
  if (item?.status !== 'open') return;
  const roleName = organizationName(tx, 'role', role.roleId) ?? '这个岗位';
  put(tx, notice, { ...item, status: 'resolved', body: roleName + ' 已恢复，来信已发出。' });
}
