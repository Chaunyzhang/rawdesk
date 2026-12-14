import type { SpeechAppend, SpeechDraft } from '@rawdesk/contracts/base';

export type SeenDraft = SpeechDraft & { attemptId?: string; closed?: true };

/** 一条订阅的首帧是完整草稿。快照与其他订阅都不能给这条流充当拼接基准。 */
export function appendDraft(base: SpeechDraft | undefined, next: SpeechAppend): SpeechDraft | undefined {
  if (!base?.attemptId || !base.segmentId || base.attemptId !== next.attemptId || base.segmentId !== next.segmentId ||
      base.roundId !== next.roundId || base.sequence !== next.baseSequence || base.text.length !== next.offsetUtf16 ||
      !Number.isSafeInteger(next.sequence) || next.sequence <= base.sequence || !next.text) return;
  return { ...base, sequence: next.sequence, text: base.text + next.text };
}

/** 同轮重试可从头计数。正文即便相同也可能是下一段。 */
export function staleDraft(d: SeenDraft, seen: SeenDraft | undefined): boolean {
  if (!seen || seen.roundId !== d.roundId) return false;
  if (d.attemptId !== undefined && seen.attemptId !== undefined && seen.attemptId !== d.attemptId) return false;
  return d.sequence < seen.sequence || (d.sequence === seen.sequence && !!seen.closed);
}
