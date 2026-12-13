import type { RoleAddress } from '@rawdesk/contracts/base';
import type { SummaryHandoffStatus, SummaryHandoffFailure } from '@rawdesk/contracts/round';

export interface WatchedHandoff { id: string; generation: number }
export interface HandoffNotice { pending: boolean; text: string }

const failures: Record<SummaryHandoffFailure, string> = {
  sessionNotEstablished: '原会话尚未建立',
  sessionUnavailable: '原会话无法继续',
  accountOffline: '原账号已离线，请重新登录',
  waitTimeout: '等待原回合结束超时',
  writingTimeout: '撰写摘要超时',
  interrupted: '摘要生成已中断',
  emptyReply: '原 Agent 没有返回摘要',
  capacityUnknown: '无法确认目标模型的容量',
  inputTooLarge: '摘要超出目标模型的容量',
  roundFailed: '摘要回合执行失败',
};

export function handoffNotice(status: SummaryHandoffStatus): HandoffNotice {
  switch (status.phase) {
    case 'failed': return { pending: false, text: `交接失败，${(status.reason && failures[status.reason]) || '请核对原会话'}` };
    case 'applied': return { pending: false, text: '摘要交接完成，已切换 Agent' };
    case 'waiting': return { pending: true, text: '等待原回合结束后交接' };
    case 'writing': return { pending: true, text: '原 Agent 正在撰写交接摘要' };
    case 'ready': return { pending: true, text: '摘要已就绪，正在切换 Agent' };
    case 'opening': return { pending: true, text: '正在准备摘要交接' };
  }
}

const keyOf = (r: RoleAddress) => 'rawdesk.handoff.' + JSON.stringify([r.deviceId, r.instanceId, r.worldId, r.roleId]);

/** Only an opaque receipt reference survives a renderer restart. No prompts, accounts or tool results. */
export class PendingHandoffs {
  private readonly pending = new Map<string, WatchedHandoff | undefined>();

  get(role: RoleAddress): WatchedHandoff | undefined {
    const key = keyOf(role);
    if (!this.pending.has(key)) {
      let saved: WatchedHandoff | undefined;
      try {
        const value = JSON.parse(globalThis.localStorage?.getItem(key) ?? 'null') as WatchedHandoff | null;
        if (value && typeof value.id === 'string' && value.id && Number.isSafeInteger(value.generation) && value.generation >= 0)
          saved = { id: value.id, generation: value.generation };
      } catch { /* Session-only tracking when persistent storage is unavailable. */ }
      this.pending.set(key, saved);
    }
    return this.pending.get(key);
  }

  set(role: RoleAddress, value?: WatchedHandoff) {
    const key = keyOf(role);
    const before = this.get(role);
    if (before?.id === value?.id && before?.generation === value?.generation) return;
    this.pending.set(key, value);
    try {
      if (value) globalThis.localStorage?.setItem(key, JSON.stringify(value));
      else if (JSON.parse(globalThis.localStorage?.getItem(key) ?? 'null')?.id === before?.id)
        globalThis.localStorage?.removeItem(key);
    } catch { /* In-memory state remains authoritative for this window. */ }
  }
}
