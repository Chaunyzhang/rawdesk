import { useSyncExternalStore } from 'react';
import type { ReminderView } from './view.js';

/**
 * 系统提醒的“关上”：引擎还没有让老板关提醒的指令（Chaunyzhang/rawdesk#10），先只在这台电脑上藏起来。
 * 存在 localStorage（键 rawdesk.reminders.closed，值是“条目 id@更新时间”的数组，最多记 200 条）；同一条更新了时间就变了，会再出来。
 */
const key = 'rawdesk.reminders.closed';

function read(): readonly string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

let closed = read();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** 关上一条；并成一条的提醒（OpenReminder.stamps）一起关 */
export function closeReminder(stamp: string | readonly string[]): void {
  const fresh = (typeof stamp === 'string' ? [stamp] : stamp).filter((s) => !closed.includes(s));
  if (!fresh.length) return;
  closed = [...closed, ...fresh].slice(-200);
  try {
    localStorage.setItem(key, JSON.stringify(closed));
  } catch {
    // 存不了（隐私模式等）就只在这次窗口里藏着
  }
  for (const l of listeners) l();
}

/** 并成一条的提醒：count 是一共几次（引擎在一条里记了次数的按它算，见 ReminderView.repeats），stamps 是它们各自的“关上”记号 */
export type OpenReminder = ReminderView & { count: number; stamps: readonly string[] };

/**
 * 还没关上的那些，同一个岗位、同一种、同一句话的并成一条，放在第一次出现的位置。
 * 引擎每一轮各发一条：一轮轮重试都失败时会连出一串一样的（老板 2026-12-09：Antigravity 开不了会话，一个 Worker 顶上叠了 11 条一样的横幅）
 */
export function openReminders(list: readonly ReminderView[], shut: readonly string[]): OpenReminder[] {
  const groups = new Map<string, OpenReminder>();
  for (const r of list) {
    if (shut.includes(r.stamp)) continue;
    const key = JSON.stringify([r.roleId, r.kind, r.body]);
    const g = groups.get(key);
    const n = r.repeats ?? 1;
    groups.set(key, g ? { ...g, count: g.count + n, stamps: [...g.stamps, r.stamp] } : { ...r, count: n, stamps: [r.stamp] });
  }
  return [...groups.values()];
}

/** 还没在这台电脑上关上的那些，一样的并成一条 */
export function useOpenReminders(list: readonly ReminderView[]): OpenReminder[] {
  const now = useSyncExternalStore(subscribe, () => closed, () => closed);
  return openReminders(list, now);
}
