import { useEffect, useSyncExternalStore } from 'react';
import { desk } from './desk.js';

/** 系统通知的结果（类型来自 preload 挂在 window 上的声明） */
export type NotifyResult = Awaited<ReturnType<Window['rawdeskNotify']['show']>>;
type NotifyRequest = Parameters<Window['rawdeskNotify']['show']>[0];
type NotifyInfo = Awaited<ReturnType<Window['rawdeskNotify']['info']>>;

/** 这台电脑上系统通知的状况：支不支持、有没有设置页可开、最近一次弹没弹出来（这个窗口开着以后） */
export interface NotifyStatus {
  supported: boolean;
  settings: boolean;
  last?: NotifyResult;
}

// 整个窗口一份：通知卡和设置页看的是同一个“最近一次”
let status: NotifyStatus = { supported: false, settings: false };
let asked = false;
const listeners = new Set<() => void>();
const set = (next: Partial<NotifyStatus>) => {
  status = { ...status, ...next };
  for (const l of listeners) l();
};

const api = () => (desk.notify() as Window['rawdeskNotify'] | undefined) ?? undefined;

/** 弹一条系统通知；没有 preload（浏览器预览）算这台电脑不支持 */
export async function notify(request: NotifyRequest): Promise<NotifyResult> {
  const n = api();
  const result: NotifyResult = n ? await n.show(request).catch(() => 'failed' as const) : 'unsupported';
  set({ last: result });
  return result;
}

/** 点了系统通知：回传当时带的 tag；返回取消订阅 */
export function onNotifyClick(listener: (tag: string) => void): () => void {
  return api()?.onClick(listener) ?? (() => undefined);
}

/** 打开系统的通知设置；这台电脑没有就返回 false */
export const openNotifySettings = (): Promise<boolean> => api()?.openSettings().catch(() => false) ?? Promise.resolve(false);

/** 系统通知的状况，最近一次结果变了就重画 */
export function useNotifyStatus(): NotifyStatus {
  const now = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => status,
  );
  useEffect(() => {
    if (asked) return;
    asked = true;
    void (api()?.info() ?? Promise.resolve<NotifyInfo>({ supported: false, settings: false }))
      .catch(() => ({ supported: false, settings: false }))
      .then((info) => set(info));
  }, []);
  return now;
}
