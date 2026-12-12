import type { SpeechDraft } from '@rawdesk/contracts/original';

export type SeenDraft = SpeechDraft & { attemptId?: string; closed?: true };

/** 同轮重试可从头计数。正文即便相同也可能是下一段。 */
export function staleDraft(d: SeenDraft, seen: SeenDraft | undefined): boolean {
  if (!seen || seen.roundId !== d.roundId) return false;
  if (d.attemptId !== undefined && seen.attemptId !== undefined && seen.attemptId !== d.attemptId) return false;
  return d.sequence < seen.sequence || (d.sequence === seen.sequence && !!seen.closed);
}
