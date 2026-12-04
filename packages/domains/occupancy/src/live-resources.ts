import { isDeepStrictEqual as equal } from 'node:util';
import type { LiveResource, SubagentReport, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { start } from './attempt.js';

type Reader = Pick<Parameters<typeof start>[0], 'readRow'>;
type ResourceIdentity = Omit<LiveResource, 'sourceRef' | 'state'>;
export type ResourceEnd = { kind: 'terminal'; sourceRef: string; outcome?: SubagentReport['terminal'] }
  | { kind: 'verifiedExit'; sourceRef: string };
export type ResourceRecord = { resource: LiveResource; end?: ResourceEnd };

export const liveResourceDomain = 'occupancy.liveResource';
export function liveResourceRef({ target, kind, requestId, subagentId }: ResourceIdentity) {
  if (kind === 'subagent' && !subagentId) throw new Error('Missing internal subagent ID');
  return { domain: liveResourceDomain,
    id: JSON.stringify([target.round.sessionId, target.round.attemptId, kind, kind === 'subagent' ? subagentId : requestId]) };
}

export function readResource(tx: Reader, identity: ResourceIdentity) {
  return tx.readRow(liveResourceRef(identity))?.value as ResourceRecord | undefined;
}

export function sameResourceRound(a: VendorRoundRef, b: VendorRoundRef) {
  return equal(a.round, b.round) && a.vendorSessionId === b.vendorSessionId &&
    a.vendorConnectionGeneration === b.vendorConnectionGeneration &&
    (!a.vendorRoundId || !b.vendorRoundId || a.vendorRoundId === b.vendorRoundId);
}

// Only observations about this resource can end its occupancy. The parent's
// terminal and the acceptance of a stop request are neither of these proofs.
export function recordResource(tx: Reader, resource: LiveResource, end?: ResourceEnd) {
  const ref = liveResourceRef(resource);
  const row = tx.readRow(ref);
  const prior = row?.value as ResourceRecord | undefined;
  if (prior && (!sameResourceRound(prior.resource.target, resource.target) ||
      prior.resource.subagentId !== resource.subagentId)) throw new Error('Resource identity changed');
  const target = prior?.resource.target.vendorRoundId ? prior.resource.target : resource.target;
  const oldEnd = prior?.end;
  if (oldEnd?.kind === 'terminal' && end?.kind === 'terminal' && oldEnd.outcome !== end.outcome)
    throw new Error('Conflicting resource terminal evidence');
  // Late output may add evidence to the original round but cannot reopen its resource.
  const ending = oldEnd?.kind === 'terminal' ? oldEnd : end ?? oldEnd;
  const sourceRef = prior?.resource.state === resource.state ? prior.resource.sourceRef : resource.sourceRef;
  const value: ResourceRecord = { resource: { ...resource, target, sourceRef }, ...(ending && { end: ending }) };
  if ((oldEnd && !end) || equal(prior, value)) return { rows: [] };
  const version = row?.version ?? 0;
  return { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value } }] };
}
