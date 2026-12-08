import type {
  ActivityEvent, CommandEnvelope, WorldAddress, InstanceAddress, MethodOfKind,
  OperationTypes, Receipt, WireCommandEnvelope,
} from '@rawdesk/contracts/base';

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
  events?: readonly Omit<ActivityEvent, 'commitSequence'>[];
  outbox?: readonly {
    actionId: string;
    commandId: string;
    kind: string;
    payload: Record<string, unknown>;
  }[];
}

export interface MemorySourceContext {
  occurredAtMs?: number;
  round?: Record<string, unknown>;
  settingsVersion?: string;
  replyTo?: { holder: InstanceAddress; sourceId: string; recordId?: string };
}

export interface TransactionReader {
  roleRelationNodes?(roleId: string): string[];
  relationRoles?(relationId: string): string[];
  pendingBlindReply?(conversationId: string, replyId: string): boolean;
  findMessageIdentity?(messageId: string): { worldId: string; commandId: string } | undefined;
  noteMemoryContext?(sourceId: string, context: MemorySourceContext): void;
  readonly world: WorldAddress;
  readonly commitSequence: number;
  readRow(ref: RowRef): VersionedRow | undefined;
  findReceipt(key: CommandKey): StoredReceipt | undefined;
}

export interface WriteTransaction extends TransactionReader {
  apply(changes: DomainChanges): void;
  saveReceipt(key: CommandKey, record: StoredReceipt): void;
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
