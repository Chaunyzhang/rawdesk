import type { WaitCondition, WaitRegistration } from '@rawdesk/contracts/collaboration';

export interface WaitFact {
  sequence: number;
  sources: readonly string[];
  keys: Readonly<Record<string, string>>;
}

type Match = { kind: 'condition' } | { kind: 'deadline'; atMs: number };

interface Progress {
  match?: Match;
  nextDueAtMs?: number;
  unavailable?: boolean;
}

type AssignmentSequence = (kind: 'delivery' | 'acceptance', assignmentId: string, deliveryId?: string) =>
  number | 'unavailable' | undefined;

export function evaluateWait(condition: WaitCondition, readFacts: () => readonly WaitFact[], nowMs: number, seenThrough: number,
  assignmentSequence?: AssignmentSequence) {
  const seen = new Set<string>();
  const requested = new Set<string>();
  let facts: readonly WaitFact[] | undefined;

  function evaluate(node: WaitCondition): Progress {
    if (node.kind === 'deadline') {
      const atMs = node.atMs!;
      return nowMs >= atMs ? { match: { kind: 'deadline', atMs } } : { nextDueAtMs: atMs };
    }
    if (node.kind === 'delivery' || node.kind === 'acceptance') {
      const assignmentId = node.assignmentId!;
      requested.add(assignmentId);
      const sequence = assignmentSequence?.(node.kind, assignmentId, node.deliveryId);
      if (sequence === 'unavailable') return { unavailable: true };
      if (sequence === undefined || sequence <= (node.afterCommitSequence ?? 0)) return {};
      seenThrough = Math.max(seenThrough, sequence);
      seen.add(assignmentId);
      return { match: { kind: 'condition' } };
    }
    if (node.kind === 'quorum') {
      const sources = node.sources!;
      const dedupeKey = node.dedupeKey!;
      const distinct = new Set<string>();
      for (const source of sources) requested.add(source);
      for (const fact of facts ??= readFacts()) {
        const matching = sources.filter(source => fact.sources.includes(source));
        if (!matching.length) continue;
        const key = dedupeKey === 'sourceId' ? matching[0] :
          Object.hasOwn(fact.keys, dedupeKey) ? fact.keys[dedupeKey] : undefined;
        if (key === undefined) continue;
        distinct.add(key);
        for (const source of matching) seen.add(source);
        seenThrough = Math.max(seenThrough, fact.sequence);
      }
      return distinct.size >= node.count! ? { match: { kind: 'condition' } } : {};
    }

    const children = node.conditions!.map(evaluate);
    if (node.kind === 'allOf' ? children.some(child => child.unavailable) : children.every(child => child.unavailable))
      return { unavailable: true };
    const matches = children.flatMap(child => child.match ? [child.match] : []);
    const deadlines = matches.flatMap(match => match.kind === 'deadline' ? [match.atMs] : []);
    if (node.kind === 'allOf' && matches.length === children.length) {
      return { match: deadlines.length ? { kind: 'deadline', atMs: Math.max(...deadlines) } : { kind: 'condition' } };
    }
    if (node.kind === 'anyOf' && matches.length) {
      // In a single snapshot, a complete reply branch takes precedence over an elapsed fallback.
      return { match: matches.some(match => match.kind === 'condition') ? { kind: 'condition' } :
        { kind: 'deadline', atMs: Math.min(...deadlines) } };
    }
    const upcoming = children.flatMap(child => child.nextDueAtMs === undefined ? [] : [child.nextDueAtMs]);
    return upcoming.length ? { nextDueAtMs: Math.min(...upcoming) } : {};
  }

  const { match, nextDueAtMs, unavailable } = evaluate(condition);
  const status: WaitRegistration['status'] = unavailable || match?.kind === 'deadline' ? 'expired' : match ? 'satisfied' : 'pending';
  return { match, progress: { status, seenThrough, seenSources: [...requested].filter(source => seen.has(source)),
    missingSources: [...requested].filter(source => !seen.has(source)), ...(nextDueAtMs !== undefined && { nextDueAtMs }) } };
}
