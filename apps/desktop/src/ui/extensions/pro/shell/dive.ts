/**
 * 从一点“潜进”下一页（老板 2026-12-07：“从这个球里头跳转太生硬了，我想有那种就是放大接近，然后慢慢变成选中界面的那个过程”）。
 * 发起的那页（星球点内核、架构图双击卡片 / 详情里的“打开对话”）自己先往那一点推镜头，同时登记那一点在视口里的位置，再换页；
 * ProApp 换页时问一句：新的一页从那一点长出来，旧的一页留着把镜头推完再淡掉。
 */

/** 视口坐标（CSS px） */
export interface DivePoint {
  x: number;
  y: number;
}

/** 镜头推进去用多久（秒）；新的一页在推到一小半时开始长出来 */
export const DIVE = 0.85;

/**
 * 推进到 x（0 到 1）时那一点放大了几倍，推到底是 far 倍。按倍数匀着放大（每一段时间放大的倍数一样，看上去是匀速往前飞），
 * 起步和收尾缓一点；一半的时候已经放大到 √far 倍，新的一页长出来时那一点已经迎面扑过来了。
 */
export function approach(x: number, far: number): number {
  const k = Math.max(0, Math.min(1, x));
  return Math.pow(far, k * k * (3 - 2 * k));
}

let pending: { role: string; at: DivePoint; time: number } | null = null;

export const dive = {
  /** 发起的那页：要潜进哪个岗位的对话、从视口里哪一点进去 */
  into(role: string, at: DivePoint): void {
    pending = { role, at, time: performance.now() };
  },
  /** ProApp 换到这个岗位的对话时问：是不是刚从某一点潜进来的（只认刚登记的，免得过一会儿别处换过来也算） */
  peek(role: string): DivePoint | null {
    return pending && pending.role === role && performance.now() - pending.time < 400 ? pending.at : null;
  },
};
