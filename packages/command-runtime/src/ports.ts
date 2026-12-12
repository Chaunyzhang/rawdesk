import type {
  ActivityEvent, BlindReplyView, CommandEnvelope, ExecutionScope, FactPosition, InstanceAddress, MessageAuthor,
  MessageCauseKind, MethodOfKind, OperationTypes, Receipt, RecordSourceRef, RoleAddress,
  WireCommandEnvelope, WorkspaceRef, WorldAddress,
} from '@rawdesk/contracts/base';
import type { Delivery } from '@rawdesk/contracts/work';

// Supplied by the receiver after authenticating the connection, outside the public request.
export interface AuthenticatedCaller {
  source: InstanceAddress;
  principal: 'owner' | 'role';
  subjectId: string;
  sourceGeneration: number;
}

export interface CommandKey extends Pick<AuthenticatedCaller, 'principal' | 'subjectId' | 'sourceGeneration'> {
  worldId: string;
  sourceDeviceId: string;
  commandId: string;
}

export interface StoredReceipt {
  // Digest of the normalized method, target, parameters and expected version.
  requestDigest: string;
  receipt: Receipt;
}

export interface RowRef {
  domain: string;
  id: string;
}

export interface VersionedRow {
  version: number;
  value: Record<string, unknown>;
}

// Mailbox deliveries and wakeups are current rows owned by their respective domains.
export interface DomainChanges {
  rows?: readonly {
    ref: RowRef;
    expectedVersion?: number;
    next: VersionedRow;
  }[];
  // Rows removed by key at their expected version, with the fact positions only they had.
  deletes?: readonly { ref: RowRef; expectedVersion: number }[];
  events?: readonly Omit<ActivityEvent, 'commitSequence'>[];
  outbox?: readonly {
    actionId: string;
    commandId: string;
    kind: string;
    payload: Record<string, unknown>;
  }[];
  // Outbox actions whose payload the receiving side has taken over.
  outboxDeletes?: readonly string[];
  // Letters whose completion review this transaction has done.
  reviewedMail?: readonly string[];
}

export interface MemorySourceContext {
  occurredAtMs?: number;
  round?: Record<string, unknown>;
  settingsVersion?: string;
  replyTo?: { holder: InstanceAddress; sourceId: string; recordId?: string };
}

export interface MessageOriginFact {
  messageId: string;
  conversationId: string;
  sender: MessageAuthor;
  recipients: readonly RoleAddress[];
  commandId: string;
  memberVersion: number;
  scope: ExecutionScope['scope'];
  worldId: string;
  scopeId?: string;
  holder: InstanceAddress;
  sourceId: string;
  recordId?: string;
  causeKind?: MessageCauseKind;
  causeId?: string;
  workspace?: WorkspaceRef;
  occurredAtMs?: number;
  commitSequence: number;
  pending?: boolean;
}

export interface WaitMailFact {
  messageId: string;
  conversationId: string;
  sender: MessageAuthor;
  recipients: readonly RoleAddress[];
  causeKind?: MessageCauseKind;
  causeId?: string;
  commitSequence: number;
}

export interface WaitRoleMailFacts {
  messages: readonly WaitMailFact[];
  blindReplies: readonly BlindReplyView[];
}

export type WaitSourceRef =
  | { kind: 'delivery'; delivery: Delivery }
  | { kind: 'message'; messageId: string };

export interface TransactionReader {
  organizationMembers?(): Array<{
    kind: 'org' | 'node' | 'role'; id: string; orgId: string | null; parentNode: string | null; archived: boolean;
  }>;
  pendingRoleWork?(roleIds: string[]): { assignments: string[]; questions: string[] };
  roleRelationNodes?(roleId: string): string[];
  relationRoles?(relationId: string): string[];
  pendingBlindReply?(conversationId: string, replyId: string): boolean;
  findMessageIdentity?(messageId: string): { worldId: string; commandId: string } | undefined;
  readMessageOrigin?(messageId: string): MessageOriginFact | undefined;
  readOriginalSource?(recordId: string): (RecordSourceRef & { worldId: string; role?: RoleAddress }) | undefined;
  checkMessageAudience?(messageId: string, recipient: RoleAddress, memberVersion: number): boolean;
  readRoleMailFacts?(role: RoleAddress, conversationId?: string): WaitRoleMailFacts;
  canReadWaitSource?(role: RoleAddress, source: WaitSourceRef): boolean;
  noteMemoryContext?(sourceId: string, context: MemorySourceContext): void;
  readonly world: WorldAddress;
  readonly commitSequence: number;
  readRow(ref: RowRef): VersionedRow | undefined;
  findReceipt(key: CommandKey): StoredReceipt | undefined;
}

export interface WriteTransaction extends TransactionReader {
  roleGroups(roleId: string): string[];
  apply(changes: DomainChanges): void;
  saveReceipt(key: CommandKey, record: StoredReceipt): void;
  // Replaces the saved receipt of this exact command and request digest, e.g. when a handoff it accepted closes.
  replaceReceipt(key: CommandKey, record: StoredReceipt): void;
  // Records that a deleted letter is processed, at a position the world writer assigns in this commit.
  completeMail(messageId: string, conversationId: string): FactPosition;
}

// The writer invokes this on the active transaction before applying any domain change.
export type CheckWriteAuthority = (
  transaction: TransactionReader,
  command: WireCommandEnvelope,
  caller: AuthenticatedCaller,
) => void;

// Runs synchronously in the world's writer thread. The caller receives the reply after COMMIT.
export interface TransactionPort {
  commit<Result extends Record<string, unknown>>(
    command: WireCommandEnvelope,
    caller: AuthenticatedCaller,
    run: (transaction: WriteTransaction) => Receipt<Result>,
  ): Receipt<Result>;
}

export interface ReadonlyPort {
  query<M extends MethodOfKind<'query'>>(
    request: CommandEnvelope<M>, caller: AuthenticatedCaller,
  ): Promise<OperationTypes[M]['result']>;

  subscribe<M extends MethodOfKind<'subscription'>>(
    request: CommandEnvelope<M>, caller: AuthenticatedCaller,
  ): AsyncIterable<OperationTypes[M]['result']>;
}
