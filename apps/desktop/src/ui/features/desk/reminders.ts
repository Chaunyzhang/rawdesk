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

export function closeReminder(stamp: string): void {
  if (closed.includes(stamp)) return;
  closed = [...closed, stamp].slice(-200);
  try {
    localStorage.setItem(key, JSON.stringify(closed));
  } catch {
    // 存不了（隐私模式等）就只在这次窗口里藏着
  }
  for (const l of listeners) l();
}

/** 还没在这台电脑上关上的那些 */
export function useOpenReminders(list: readonly ReminderView[]): ReminderView[] {
  const now = useSyncExternalStore(subscribe, () => closed, () => closed);
  return list.filter((r) => !now.includes(r.stamp));
}
