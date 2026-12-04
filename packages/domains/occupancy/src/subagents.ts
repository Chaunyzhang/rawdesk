import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { ExecutionScope } from '@rawdesk/contracts/base';
import type { HostSession, SubagentRef, SubagentReport, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { start } from './attempt.js';
import { sameResourceRound } from './live-resources.js';

type Reader = Pick<Parameters<typeof start>[0], 'readRow'>;
type NativeParent = Pick<SubagentRef, 'taskId' | 'taskGeneration'>;
type Parent = { kind: 'round' } | { kind: 'child'; native: NativeParent } | { kind: 'unknown' };
type Observation = Pick<SubagentReport, 'session' | 'target' | 'child' | 'sourceRef' | 'event'>;
export type Subagent = {
  subagentId: string;
  session: HostSession;
  target: VendorRoundRef;
  scope: ExecutionScope;
  child: SubagentRef;
  parent: Parent;
  startSourceRef?: string;
};

const subagentRef = (id: string) => ({ domain: 'occupancy.subagent', id });
const nativeRef = (session: HostSession, target: VendorRoundRef, native: NativeParent) => ({
  domain: 'occupancy.nativeSubagent', id: JSON.stringify([session.tree.treeId, session.tree.treeGeneration,
    session.tree.launchId, session.vendorInstanceId,
    target.vendorSessionId, target.vendorConnectionGeneration, native.taskId, native.taskGeneration]),
});

export function readSubagent(tx: Reader, id: string) {
  return tx.readRow(subagentRef(id))?.value as Subagent | undefined;
}

export function findSubagent(tx: Reader, session: HostSession, target: VendorRoundRef, native: NativeParent) {
  const id = tx.readRow(nativeRef(session, target, native))?.value.subagentId;
  return typeof id === 'string' ? readSubagent(tx, id) : undefined;
}

export function parentSubagent(tx: Reader, child: Subagent) {
  if (child.parent.kind !== 'child') return;
  const parent = findSubagent(tx, child.session, child.target, child.parent.native);
  if (parent && sameResourceRound(parent.target, child.target)) return parent;
}

// Missing ancestry on the v1 wire is unknown. The trusted translator may
// establish a direct child using separate evidence of the spawn on the round.
export function mapSubagent(tx: Reader, report: Observation, scope: ExecutionScope, directChild = false) {
  const { child, session, target, event, sourceRef } = report;
  const index = nativeRef(session, target, child);
  const prior = findSubagent(tx, session, target, child);
  const nested = child.parentTaskId !== undefined && child.parentTaskGeneration !== undefined
    ? { taskId: child.parentTaskId, taskGeneration: child.parentTaskGeneration } : undefined;
  const parent: Parent = nested ? { kind: 'child', native: nested } : directChild ? { kind: 'round' } : { kind: 'unknown' };
  const origin = prior && (prior.target.vendorRoundId || !target.vendorRoundId || !sameResourceRound(prior.target, target))
    ? prior.target : target;
  const startSourceRef = prior?.startSourceRef ?? (event === 'start' ? sourceRef : undefined);
  if ((event === 'stopReply' && !prior) || (directChild && nested) ||
      (prior && (!equal(prior.target.round.role, target.round.role) ||
        prior.target.round.sessionId !== target.round.sessionId ||
        prior.target.round.occupancyGeneration !== target.round.occupancyGeneration ||
        (prior.target.round.attemptId === target.round.attemptId && !sameResourceRound(prior.target, target)) ||
        (!sameResourceRound(prior.target, target) && (event === 'approvalPending' ||
          (event === 'start' && prior.startSourceRef !== sourceRef))) ||
        (prior.startSourceRef && event === 'start' && prior.startSourceRef !== sourceRef) ||
        (prior.parent.kind !== 'unknown' && parent.kind !== 'unknown' && !equal(prior.parent, parent))))) return;
  const ancestry = parent.kind === 'unknown' && prior ? prior.parent : parent;
  if (ancestry.kind === 'child') {
    const seen = new Set([index.id]);
    let ancestor: NativeParent | undefined = ancestry.native;
    while (ancestor) {
      const key = nativeRef(session, target, ancestor).id;
      if (seen.has(key)) return;
      seen.add(key);
      const record = findSubagent(tx, session, target, ancestor);
      if (record && !sameResourceRound(record.target, origin)) return;
      ancestor = record?.parent.kind === 'child' ? record.parent.native : undefined;
    }
  }
  const subagent: Subagent = { target: origin, session: prior?.session ?? session, scope: prior?.scope ?? scope,
    subagentId: prior?.subagentId ?? randomUUID(), child: nested || !prior ? child : prior.child, parent: ancestry,
    ...(startSourceRef && { startSourceRef }) };
  const ref = subagentRef(subagent.subagentId);
  const version = tx.readRow(ref)?.version ?? 0;
  const rows = equal(prior, subagent) ? [] : [{ ref, expectedVersion: version, next: { version: version + 1, value: subagent } }];
  return { subagent, rows: prior ? rows : [...rows, { ref: index, expectedVersion: 0,
    next: { version: 1, value: { subagentId: subagent.subagentId } } }] };
}
