/** 最后显示过的正在说的话：哪一轮（含 attemptId）的第几下（speechDraft.sequence）、什么字；收掉以后也留着，记成 closed */
export type SeenDraft = { roundId: string; attemptId?: string; sequence: number; text: string; closed?: true };

/**
 * 推送或读回来的正在说的话是不是旧的，旧的不要。同一轮同一次尝试（roundId + attemptId）里比，换了轮或同轮重试（新 attemptId，引擎 sequence 会归零）不比：
 * - 序号比已经显示的旧（推送乱序、读回来的比推送慢）；
 * - 收掉以后又来的同一段（2026-12-08 逐帧采样：第一句已经正式记下，它的草稿又挂出来当“正在说”，同一句话两遍、停 8 秒，
 *   下一段一来又缩成一个字重新长）：序号不比收掉那份新，或者字只是收掉那份 / 这一轮已经记下的某段话的开头。
 *   下一段刚开头的一两个字碰巧和上一段一样时先不显示，多来几个字分开了就显示。
 */
export function staleDraft(
  d: { roundId: string; attemptId?: string; sequence: number; text: string },
  seen: SeenDraft | undefined,
  said: (text: string) => boolean,
): boolean {
  if (!seen || seen.roundId !== d.roundId) return false;
  if (d.attemptId !== undefined && seen.attemptId !== undefined && seen.attemptId !== d.attemptId) return false;
  if (seen.sequence > d.sequence) return true;
  return !!seen.closed && (seen.sequence >= d.sequence || seen.text.startsWith(d.text) || said(d.text));
}
