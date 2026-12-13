import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ExecutionScope, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import type {
  ArtifactVersion, Assignment, AssignmentAction, AssignmentClaim, AssignmentParticipant, AssignmentState,
  Delivery, DispatchParams, DeliverParams, MailboxRef,
} from '@rawdesk/contracts/work';

type Reader = {
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
};

export const assignmentRef = (id: string) => ({ domain: 'assignments.assignment', id });
const claimRef = (id: string) => ({ domain: 'assignments.claim', id });
const stateRef = (id: string) => ({ domain: 'assignments.state', id });

function conflict(location: string) {
  return Object.assign(new Error(location), { code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst' });
}

function invalid(location: string) {
  return Object.assign(new Error(location), { code: 'INVALID_ARGUMENT', location, retry: 'correctInput' });
}

export function readAssignment(tx: Reader, id: string) {
  const row = tx.readRow(assignmentRef(id));
  if (!row) throw invalid('params.assignmentId');
  return { assignment: row.value as Assignment, version: row.version };
}

export function readClaim(tx: Reader, assignmentId: string) {
  return tx.readRow(claimRef(assignmentId))?.value as AssignmentClaim | undefined;
}

export function readState(tx: Reader, assignmentId: string) {
  return tx.readRow(stateRef(assignmentId))?.value as AssignmentState | undefined;
}

export function assignee(state: AssignmentState | undefined, firstClaim: AssignmentClaim | undefined) {
  return state ? state.assignee : firstClaim?.claimant.role;
}

function advance<T extends Assignment>(assignment: T, expectedVersion: number) {
  return { ref: assignmentRef(assignment.assignmentId), expectedVersion, next: { version: expectedVersion + 1, value: assignment } };
}

function stateChange(state: AssignmentState, expectedVersion: number) {
  return { ref: stateRef(state.assignmentId), expectedVersion, next: { version: state.version, value: state } };
}

export function dispatch(role: RoleAddress, scopeId: string, commandId: string, params: DispatchParams) {
  return dispatchOwned(role, { scope: 'node', worldId: role.worldId, scopeId }, commandId, params);
}

export function dispatchOwned<T extends ExecutionScope>(role: RoleAddress, owner: T,
  commandId: string, params: DispatchParams) {
  const { messageId, conversationId, offeredTo, workspace } = params;
  const assignmentId = randomUUID();
  const result = { ...owner, ...(params.groupId && { groupId: params.groupId }), ...(params.relationId && { relationId: params.relationId }), assignmentId, dispatchCommandId: commandId, workspace,
    origin: { role, conversationId, messageId }, ...(offeredTo && { offeredTo }) } satisfies Assignment;
  return { result, changes: { rows: [advance(result, 0)], events: [{
    kind: 'assignments.dispatched', eventId: assignmentId, target: role, commandId,
    ...(params.causeId && { causeId: params.causeId }), data: { assignmentId, messageId },
  }] } };
}

export function claim(tx: Reader, assignmentId: string, expectedVersion: number, commandId: string, claimant: AssignmentParticipant) {
  const { assignment, version } = readAssignment(tx, assignmentId);
  const winner = readClaim(tx, assignmentId);
  if (winner || readState(tx, assignmentId) || version !== expectedVersion)
    throw conflict('assignments.claim/' + assignmentId);
  if (assignment.offeredTo && !isDeepStrictEqual(assignment.offeredTo, claimant.role)) throw invalid('params.assignmentId');
  const result: AssignmentClaim = { assignmentId, claimant, commandId, claimVersion: version + 1 };
  const next: AssignmentState = { assignmentId, status: 'claimed', assignee: claimant.role, version: result.claimVersion };
  return { result, changes: { rows: [advance(assignment, version),
    { ref: claimRef(assignmentId), expectedVersion: 0, next: { version: 1, value: result } },
    stateChange(next, 0)] } };
}

export function recordAction(tx: Reader, action: Pick<AssignmentAction, 'actionId' | 'assignmentId' | 'actor' | 'reason' | 'receipt'>,
  toRole?: RoleAddress) {
  const { assignmentId, actionId } = action;
  const state = readState(tx, assignmentId);
  const version = state?.version ?? readAssignment(tx, assignmentId).version;
  const fromRole = assignee(state, readClaim(tx, assignmentId));
  const next: AssignmentState = {
    assignmentId, version: version + 1, status: toRole ? 'claimed' : 'withdrawn',
    ...(toRole && { assignee: toRole }),
  };
  const result: AssignmentAction = { ...action, kind: toRole ? 'transfer' : 'withdraw', stateVersion: next.version,
    ...(fromRole && { fromRole }), ...(toRole && { toRole }) };
  return { result, changes: { rows: [
    stateChange(next, state?.version ?? 0),
    { ref: { domain: 'assignments.action', id: actionId }, expectedVersion: 0, next: { version: 1, value: result } },
  ] } };
}

// Ownership survives a change of occupant. A transfer supersedes the original
// addressee, and a withdrawal must never fall back to that addressee.
export function mayDeliver(assignment: Assignment, claim: AssignmentClaim | undefined,
  state: AssignmentState | undefined, role: RoleAddress) {
  if (state) return state.status === 'claimed' && isDeepStrictEqual(state.assignee, role);
  const expected = claim?.claimant.role ?? assignment.offeredTo;
  return !expected || isDeepStrictEqual(expected, role);
}

export function deliver(assignment: Assignment, claim: AssignmentClaim | undefined, sender: AssignmentParticipant,
  initiator: MessageAuthor, commandId: string, expectedVersion: number, params: DeliverParams & { stateVersion?: number },
  artifacts: readonly ArtifactVersion[], state?: AssignmentState) {
  if (params.stateVersion !== undefined && params.stateVersion !== state?.version) throw conflict('params.stateVersion');
  const { claimVersion } = params;
  if (claimVersion !== undefined && claimVersion !== claim?.claimVersion) throw conflict('params.claimVersion');
  if (!mayDeliver(assignment, claim, state, sender.role)) {
    throw conflict('assignment.assignee');
  }
  if (artifacts.some(item => item.assignmentId !== assignment.assignmentId)) throw invalid('params.artifacts');
  const { assignmentId } = assignment;
  const mail: MailboxRef = { ...assignment.origin, messageId: params.messageId };
  const result: Delivery = { assignmentId, deliveryId: randomUUID(), commandId, sender, initiator, mail,
    ...(params.reported && { reported: params.reported }),
    ...(claimVersion !== undefined && { claimVersion }), ...(state && { stateVersion: state.version }),
    artifacts: artifacts.map(item => item.ref) };
  return { result, changes: { rows: [advance(assignment, expectedVersion),
    { ref: { domain: 'assignments.delivery', id: result.deliveryId }, expectedVersion: 0, next: { version: 1, value: result } }],
    events: [{ kind: 'assignments.delivered', eventId: result.deliveryId, target: mail.role, commandId,
      causeId: assignmentId, data: { deliveryId: result.deliveryId, assignmentId, messageId: mail.messageId } }] } };
}

export function returnForRework(assignment: Assignment, role: RoleAddress, origin: RoleAddress,
  expectedVersion: number, messageId: string) {
  if (!isDeepStrictEqual(origin, assignment.origin.role)) throw conflict('assignment.origin.role');
  const result: MailboxRef = { role, conversationId: assignment.origin.conversationId, messageId };
  return { result, changes: { rows: [advance(assignment, expectedVersion)] } };
}
