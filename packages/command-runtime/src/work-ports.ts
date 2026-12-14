import type { InstanceAddress, Message, MessageAuthor, RecipientReceipt, RequestEnvelope, RoleAddress, WorkspaceRef, WorldAddress } from '@rawdesk/contracts/base';
import type { FailedReceipt } from '@rawdesk/contracts/base';
import { sameWorld, type OperationTypes as Devices } from '@rawdesk/contracts/devices';
import type * as Work from '@rawdesk/contracts/work';
import type * as Intervention from '@rawdesk/contracts/intervention';
import type * as Original from '@rawdesk/contracts/original';
import type * as Approval from '@rawdesk/contracts/approval';
import type { InboxItem, OwnerDecision } from '@rawdesk/contracts/owner';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { ResolvedWorkspace } from '@rawdesk/contracts/driver';
import type { MCPReply, MCPRequest } from '@rawdesk/contracts/tree';
import type { OperationTypes as WorkOperations } from '@rawdesk/contracts/work/operations';
import type { OperationTypes as InterventionOperations } from '@rawdesk/contracts/intervention/operations';
import type { OperationTypes as OriginalOperations } from '@rawdesk/contracts/original/operations';
import type { OperationTypes as ApprovalOperations } from '@rawdesk/contracts/approval/operations';
import type { CommandDecision } from './execute.js';
import { originalId, type SourceKey } from '@rawdesk/memory/originals';
import { explicitRelation } from '@rawdesk/memory/relations';
import type { AuthenticatedCaller, DomainChanges, RowRef, TransactionReader, WriteTransaction } from './ports.js';
import type { AuthenticatedOwnerControl } from './round-ports.js';

export type WorkOperationTypes =
  Omit<WorkOperations, 'organization.spawnWorker'> & {
    'organization.spawnWorker': Omit<WorkOperations['organization.spawnWorker'], 'params'> & Pick<Devices['organization.spawnWorker'], 'params'>;
  } & InterventionOperations & OriginalOperations & ApprovalOperations;
export type WorkMethod = keyof WorkOperationTypes;
type ConditionalMethod = 'occupancy.pause' | 'occupancy.resume'
  | 'assignments.claim' | 'workspaces.releaseWorktree'
  | 'approvals.approve' | 'approvals.reject' | 'approvals.setRules';
export type WorkRequest<M extends WorkMethod> = {
  [K in M]: RequestEnvelope<K, WorkOperationTypes[K]['target'], WorkOperationTypes[K]['params']>
    & (K extends ConditionalMethod ? { expectedVersion: number } : unknown);
}[M];

// CLI and MCP use the same generated descriptors. The engine supplies its actual handler
// registry at listing time. Schema registration alone does not advertise a callable tool.
export function sessionOperations<M extends string, E extends {
  readonly callers: readonly string[];
  readonly cli: readonly string[] | null;
  readonly mcp: string | null;
}>(catalog: Record<M, E>, hasHandler: (method: M) => boolean) {
  return (Object.keys(catalog) as M[]).flatMap(method => {
    const entry: E = catalog[method];
    return entry.callers.includes('role') && entry.cli && entry.mcp && hasHandler(method)
      ? [{ method, cli: entry.cli, mcp: entry.mcp, operation: entry }] : [];
  });
}

// Discriminated branches of the wire schema for the writer and the external executor.
export type ActionBinding = Omit<Approval.ActionBinding, 'target' | 'request'> & {
  target: Approval.MergeTarget | Approval.ObjectTarget;
  request: Approval.VendorInvocation | Approval.SessionInvocation;
};
export type ManagedAction = Omit<Approval.ManagedAction, 'binding'> & { binding: ActionBinding };
// The shared owner-inbox item uses the actionId as sourceId and the original role chat.
export type ApprovalInboxItem = InboxItem & { kind: 'approval' };

// Domain and value names for the existing world writer's current_rows. Migration 003
// fixes their keys. Row versions used in commands are the writer's version column.
export { appendOriginal, originalId, originalRecord, type SourceKey } from '@rawdesk/memory/originals';
export { explicitRelation, relationId } from '@rawdesk/memory/relations';

type RowReader = (ref: RowRef) => { value: Record<string, unknown> } | undefined;

// Row lookups for a letter's original. The world writer reads its staged rows first;
// pending replay reads committed rows. Both resolve through letterOriginal below.
export interface LetterRows {
  readRow: RowReader;
  mapped(messageId: string): SourceKey | undefined;
  pending(messageId: string): SourceKey | undefined;
  delivery(messageId: string): Work.Delivery | undefined;
}

// A letter's original: its published or pending original, else the same-world dispatch or
// delivery it carried, else the letter itself.
export function letterOriginal(world: WorldAddress, rows: LetterRows, messageId: string): SourceKey | undefined {
  const known = rows.mapped(messageId) ?? rows.pending(messageId);
  if (known) return known;
  const mail = rows.readRow({ domain: 'conversations.message', id: messageId })?.value as Message | undefined;
  if (!mail) return;
  const holder = ({ deviceId, instanceId }: InstanceAddress) => ({ deviceId, instanceId });
  if (mail.causeKind === 'assignment' && mail.causeId) {
    const assignment = rows.readRow({ domain: 'assignments.assignment', id: mail.causeId })?.value as Work.Assignment | undefined;
    if (assignment?.origin.messageId === messageId && sameWorld(assignment.origin.role, world))
      return { holder: holder(assignment.origin.role), sourceId: assignment.assignmentId };
    const delivery = rows.delivery(messageId);
    if (delivery && sameWorld(delivery.mail.role, world)) return { holder: holder(delivery.mail.role), sourceId: delivery.deliveryId };
  }
  return { holder: holder(world), sourceId: mail.messageId };
}

// An owner's correction or rejection supplements the matter that started the corrected
// work: the same-world original assignment, or else the letter that asked for it. An owner
// letter about an assignment names its matter directly and passes no letter lookup.
export function correctedMatter(world: WorldAddress, readRow: RowReader, causeId: string | undefined,
  letters?: LetterRows): SourceKey | undefined {
  if (causeId === undefined) return;
  const assignment = readRow({ domain: 'assignments.assignment', id: causeId })?.value as Work.Assignment | undefined;
  if (!assignment) return letters && letterOriginal(world, letters, causeId);
  if (sameWorld(assignment.origin.role, world))
    return { holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId: assignment.assignmentId };
}

// The owner's text gains one supplements edge to its matter, never to itself and never
// beside another edge to the same record. It is not a delivery and wakes nobody.
export function supplementing(recordId: string, relations: Original.OriginalRelation[], matter: SourceKey | undefined) {
  const target = matter && originalId(matter);
  return target && target !== recordId && !relations.some(edge => edge.toRecordId === target)
    ? [...relations, explicitRelation(recordId, 'supplements', target)] : relations;
}

export interface WorkRows {
  'organization.worker': Work.Worker;
  'occupancy.dispatch': Work.DispatchStatus;
  'session.token': Work.SessionToken;
  'assignments.assignment': Work.Assignment;
  'assignments.claim': Work.AssignmentClaim;
  'assignments.delivery': Work.Delivery;
  'workspaces.worktree': Work.Worktree;
  'artifacts.version': Work.ArtifactVersion;
  'conversations.roundDelivery': Intervention.MessageDelivery;
  'conversations.correction': Intervention.Correction;
  'occupancy.interrupt': Intervention.InterruptReceipt;
  'memory.original': Original.OriginalRecord;
  'memory.relation': Original.OriginalRelation;
  'approvals.rules': Approval.RuleSet;
  'approvals.action': ManagedAction;
  'approvals.approval': Approval.Approval;
  'approvals.decision': Approval.ApprovalDecision;
  'approvals.consumption': Approval.ApprovalConsumption;
  'approvals.result': Approval.ActionResult;
}

type Change<T extends Record<string, unknown>> = Pick<CommandDecision<T>, 'result' | 'changes'>;

type ViewMethod = 'organization.listWorkers' | 'occupancy.dispatchStatus' | 'assignments.list' | 'assignments.read'
  | 'conversation.deliveryStatus' | 'occupancy.interruptStatus' | 'approvals.read';

export interface WorkProjectionPort {
  query<M extends ViewMethod>(request: WorkRequest<M>, caller: AuthenticatedCaller): Promise<WorkOperationTypes[M]['result']>;
  readRules(request: WorkRequest<'approvals.readRules'>, control: AuthenticatedOwnerControl): Promise<Approval.RuleSet>;
}

export interface WorkerPort {
  spawn(tx: TransactionReader, request: WorkRequest<'organization.spawnWorker'>): Change<Work.Worker> | FailedReceipt;
  close(tx: TransactionReader & Pick<WriteTransaction, 'roleGroups'>, request: WorkRequest<'occupancy.close'>): Change<Work.Worker>;
  setDispatch(tx: TransactionReader, request: WorkRequest<'occupancy.pause' | 'occupancy.resume'>):
    Change<Work.DispatchStatus>;
}

export interface AssignmentPort {
  dispatch(tx: TransactionReader, request: WorkRequest<'assignments.dispatch'>): Change<Work.Assignment>;
  claim(tx: TransactionReader, request: WorkRequest<'assignments.claim'>, claimant: Work.AssignmentParticipant):
    Change<Work.AssignmentClaim>;
  deliver(tx: TransactionReader, request: WorkRequest<'assignments.deliver'>, assignment: Work.Assignment,
    claim: Work.AssignmentClaim | undefined, sender: Work.AssignmentParticipant, initiator: MessageAuthor,
    artifacts: readonly Work.ArtifactVersion[]): Change<Work.Delivery>;
  returnForRework(tx: TransactionReader, request: WorkRequest<'assignments.returnForRework'>,
    assignment: Work.Assignment): Change<Work.MailboxRef>;
}

// Git and filesystem operations run on the holder outside the world transaction.
// Its selected path and resolved path are local. The world receives the verified identities.
export interface WorktreeHolderPort {
  resolve(ref: WorkspaceRef): Promise<{ selectedPath: string; realPath: string; identity: ResolvedWorkspace }>;
  create(request: WorkRequest<'workspaces.createWorktree'>): Promise<Work.Worktree>;
  release(tree: Work.Worktree): Promise<Work.Worktree>;
}

export interface WorktreePort {
  record(tx: TransactionReader, verified: Work.Worktree, expectedVersion: number): DomainChanges;
}

export interface ArtifactPort {
  prepare(request: WorkRequest<'artifacts.register'>, tree: Work.Worktree): Promise<Work.ArtifactVersion>;
  register(tx: TransactionReader, verified: Work.ArtifactVersion): DomainChanges;
  registered(tx: TransactionReader, ref: Work.ArtifactVersionRef): Work.ArtifactVersion | undefined;
  read(request: WorkRequest<'artifacts.read'>, caller: AuthenticatedCaller): Promise<Work.ArtifactChunk>;
}

// The raw MCP request/reply, including proxy identity, sequence, bytes and original
// command ID, are the Task-6 frames. The engine resolves the token and scope.
export interface SessionCallPort {
  authenticate(tokenDigest: string, peer: InstanceAddress): Work.SessionToken | undefined;
  forward(request: MCPRequest, session: Work.SessionToken): Promise<MCPReply>;
  revoke(tx: TransactionReader, role: RoleAddress, occupancyGeneration: number): DomainChanges;
}

export interface InterventionPort {
  // The mailbox supplies the message and the receipt for the original action's
  // role. Owner-only mail has no role receipt to pass to this port.
  correct(tx: TransactionReader, message: Message, delivery: RecipientReceipt, originalAction: OriginalSource):
    Change<Intervention.Correction>;
  recordDelivery(tx: TransactionReader, evidence: Intervention.MessageDelivery): DomainChanges;
  interrupt(tx: TransactionReader, request: WorkRequest<'occupancy.interrupt'>): Change<Intervention.InterruptReceipt>;
  recordInterrupt(tx: TransactionReader, receipt: Intervention.InterruptReceipt): DomainChanges;
}

export interface OriginalPort {
  append(tx: TransactionReader, record: Original.OriginalRecord, relations: readonly Original.OriginalRelation[]): DomainChanges;
  graph(request: WorkRequest<'memory.graph'>, caller: AuthenticatedCaller): Promise<Original.GraphResult>;
}

export interface ApprovalPort {
  request(tx: TransactionReader, action: ManagedAction, item: ApprovalInboxItem): Change<Approval.Approval>;
  setRules(tx: TransactionReader, request: WorkRequest<'approvals.setRules'>, owner: OwnerDecision): Change<Approval.RuleSet>;
  decide(tx: TransactionReader, request: WorkRequest<'approvals.approve' | 'approvals.reject'>,
    owner: OwnerDecision): Change<Approval.ApprovalDecision>;
  // At consumption the receiver resolves the live request, grant, rule and target
  // again. The submitted public request cannot supply these authoritative facts.
  consume(tx: TransactionReader, approvalId: string, decisionId: string, current: ActionBinding,
    commandId: string, nowMs: number): Change<Approval.ApprovalConsumption>;
  recordResult(tx: TransactionReader, result: Approval.ActionResult): DomainChanges;
}
