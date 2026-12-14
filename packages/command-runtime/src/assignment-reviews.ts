import { isDeepStrictEqual } from 'node:util';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { Assignment, AssignmentState, DelegateParams, Delivery, DependencyReceipt, DependencyReview,
  LastDelivery, LastRework, Todo } from '@rawdesk/contracts/work';
import * as work from '@rawdesk/assignments/work';
import { todoRef } from '@rawdesk/assignments/todos';
import type { DomainChanges, TransactionReader } from './ports.js';

// Ownership and review are separate. A review is tied to one delivery and can only
// be recorded by the dispatching role, never by completing a worker turn.
export const lastDelivery = (id: string) => ({ domain: 'assignments.lastDelivery', id });
export const lastRework = (id: string) => ({ domain: 'assignments.lastRework', id });

export function currentDelivery(last: LastDelivery, version: number, state?: AssignmentState) {
  return state?.status !== 'withdrawn' && last.stateVersion === (state?.version ?? 0) && last.assignmentVersion === version;
}

export function reviewState(last: LastDelivery, version: number, state: AssignmentState | undefined, returned: LastRework | undefined,
  todos: Todo[]): NonNullable<LastDelivery['review']> {
  if (!currentDelivery(last, version, state)) {
    return state?.status !== 'withdrawn' && last.stateVersion === (state?.version ?? 0) &&
      returned?.deliveryId === last.deliveryId && returned.assignmentVersion > last.assignmentVersion ? 'returned' : 'superseded';
  }
  return todos.some(t => t.todoId === 'accept:' + last.deliveryId && t.status === 'accepted') ? 'accepted' : 'pending';
}

// Only the latest delivery can acquire a new acceptance. The assignment and
// ownership rows advance independently, including on rework and transfer.
export function assignmentRevision(tx: Pick<TransactionReader, 'readRow'>, assignmentId: string) {
  const assignment = tx.readRow(work.assignmentRef(assignmentId));
  if (!assignment) return;
  const state = work.readState(tx, assignmentId);
  const last = tx.readRow(lastDelivery(assignmentId))?.value as LastDelivery | undefined;
  return projectAssignmentRevision(assignmentId, assignment.version, state, last, deliveryId =>
    tx.readRow(todoRef({ assignmentId, todoId: 'accept:' + deliveryId }))?.value.status === 'accepted');
}

export function projectAssignmentRevision(assignmentId: string, version: number, state: AssignmentState | undefined,
  last: LastDelivery | undefined, acceptedDelivery: (deliveryId: string) => boolean) {
  const accepted = last && currentDelivery(last, version, state) && acceptedDelivery(last.deliveryId);
  return { assignmentId, version, stateVersion: state?.version ?? 0,
    ...(accepted && { acceptedDeliveryId: last.deliveryId }) };
}

type Reader = Pick<TransactionReader, 'readRow'>;
const requiredRef = (id: string) => ({ domain: 'assignments.requirements', id });
const proofRef = (id: string) => ({ domain: 'assignments.reviewEvidence', id });

function fail(location: string, code = 'WRITE_CONFLICT'): never {
  throw Object.assign(new Error(location), { code, location,
    retry: code === 'WRITE_CONFLICT' ? 'reconcileFirst' : 'correctInput' });
}

// Explicit local references only. A role can have many simultaneous assignments.
// Re-run this at commit even if the host already checked the folder.
export function delegationParent(tx: Reader, role: RoleAddress, params: DelegateParams) {
  const { parentAssignmentId: id, parentVersion, requireReview } = params;
  if (!id) {
    if (parentVersion !== undefined || requireReview) fail('params.parentAssignmentId', 'INVALID_ARGUMENT');
    return;
  }
  const parent = tx.readRow(work.assignmentRef(id));
  const value = parent?.value as Assignment | undefined;
  const state = work.readState(tx, id);
  if (!parent || !value || value.worldId !== role.worldId ||
      !isDeepStrictEqual(work.assignee(state, work.readClaim(tx, id)) ?? value.offeredTo, role) ||
      state?.status === 'withdrawn') fail('params.parentAssignmentId', 'INVALID_ARGUMENT');
  if (parentVersion !== undefined && parentVersion !== parent.version) fail('params.parentVersion');
  // Do not append new obligations to an existing hand-in. A return for
  // rework advances the assignment version and opens a fresh hand-in.
  const last = tx.readRow(lastDelivery(id))?.value as LastDelivery | undefined;
  if (requireReview && last && currentDelivery(last, parent.version, state)) fail('assignment.alreadyDelivered');
  return value;
}

// Only the newly minted child can be a dependency. Back edges cannot be
// introduced by a caller. Ordinary consultations never hold up the parent.
export function registerDependency(tx: Reader, parent: Assignment, child: string, required: boolean): DomainChanges {
  const rows = [{ ref: { domain: 'assignments.parent', id: child }, expectedVersion: 0,
    next: { version: 1, value: { parentAssignmentId: parent.assignmentId, required } } }];
  if (!required) return { rows };
  const ref = requiredRef(parent.assignmentId);
  const prior = tx.readRow(ref);
  const ids = (prior?.value.ids as string[] | undefined) ?? [];
  const version = prior?.version ?? 0;
  return { rows: [...rows, { ref, expectedVersion: version, next: { version: version + 1, value: { ids: [...ids, child] } } }] };
}

function acceptedReceipt(tx: Reader, id: string): DependencyReceipt | undefined {
  const revision = assignmentRevision(tx, id);
  if (!revision?.acceptedDeliveryId) return;
  const { version, stateVersion, acceptedDeliveryId: deliveryId } = revision;
  // Historical acceptances remain readable but cannot certify an unrelated role's hand-in.
  const delivery = tx.readRow({ domain: 'assignments.delivery', id: deliveryId })?.value as Delivery | undefined;
  if (!delivery || delivery.assignmentId !== id ||
      !work.mayDeliver(work.readAssignment(tx, id).assignment, work.readClaim(tx, id), work.readState(tx, id), delivery.sender.role)) return;
  return { assignmentId: id, deliveryId, acceptanceId: 'accept:' + deliveryId, version, stateVersion };
}

// Check only declared edges. Walk iteratively so a deep dependency chain never consumes
// the JS stack. Never fetch a transcript, prompt, attachment or result body.
function stillBacked(tx: Reader, root: DependencyReceipt): boolean {
  const todo = [root];
  const seen = new Set<string>();
  while (todo.length) {
    const node = todo.pop()!;
    if (seen.has(node.assignmentId)) return false;
    seen.add(node.assignmentId);
    const ids = tx.readRow(requiredRef(node.assignmentId))?.value.ids as string[] | undefined;
    if (!ids?.length) continue;
    const proof = tx.readRow(proofRef(node.deliveryId))?.value.receipts as DependencyReceipt[] | undefined;
    if (!proof || proof.length !== ids.length) return false;
    for (const [i, id] of ids.entries()) {
      const receipt = acceptedReceipt(tx, id);
      if (!receipt || !isDeepStrictEqual(receipt, proof[i])) return false;
      todo.push(receipt);
    }
  }
  return true;
}

export function dependencyReview(tx: Reader, id: string, deliveryId?: string): DependencyReview | undefined {
  const ids = tx.readRow(requiredRef(id))?.value.ids as string[] | undefined;
  if (!ids?.length) return;
  const current = ids.flatMap(child => {
    const receipt = acceptedReceipt(tx, child);
    return receipt && stillBacked(tx, receipt) ? [receipt] : [];
  });
  const frozen = deliveryId ? tx.readRow(proofRef(deliveryId))?.value.receipts as DependencyReceipt[] | undefined : undefined;
  return { required: ids.length, accepted: current.length, receipts: frozen ?? current,
    status: deliveryId ? (current.length === ids.length && isDeepStrictEqual(frozen, current) ? 'verified' : 'changed')
      : current.length === ids.length ? 'ready' : 'pending' };
}

export function pinDependencies(tx: Reader, id: string, deliveryId: string): DomainChanges {
  const proof = dependencyReview(tx, id);
  if (!proof) return {};
  if (proof.status !== 'ready') fail('assignment.requiredReviews');
  return { rows: [{ ref: proofRef(deliveryId), expectedVersion: 0, next: { version: 1, value: { receipts: proof.receipts } } }] };
}

export function checkAcceptance(tx: Reader, assignment: Assignment, state: AssignmentState | undefined, last: LastDelivery) {
  const handIn = tx.readRow({ domain: 'assignments.delivery', id: last.deliveryId })?.value as Delivery | undefined;
  if (!handIn || handIn.assignmentId !== assignment.assignmentId ||
      !work.mayDeliver(assignment, work.readClaim(tx, assignment.assignmentId), state, handIn.sender.role))
    fail('assignment.assignee');
  const proof = dependencyReview(tx, assignment.assignmentId, last.deliveryId);
  if (proof && proof.status !== 'verified') fail('assignment.requiredReviews');
}
