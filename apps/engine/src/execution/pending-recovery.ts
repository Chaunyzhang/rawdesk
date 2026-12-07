import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { WorldAddress } from '@rawdesk/contracts/base';

// Snapshot of the domain's own pending row, including the version read before any external lookup.
export interface PendingOriginal<Domain extends string, Identity extends object> {
  readonly world: WorldAddress;
  readonly domain: Domain;
  readonly originalId: string;
  readonly identity: Identity;
  readonly generation: number;
  readonly version: number;
  readonly evidenceRefs: readonly string[];
}

export type RecoveryObservation<Evidence, Action> =
  | { readonly state: 'received'; readonly evidence: Evidence }
  | { readonly state: 'notSent'; readonly evidence: Evidence }
  | { readonly state: 'unknown'; readonly reason?: string; readonly evidence?: Evidence }
  | { readonly state: 'actionable'; readonly action: Action; readonly evidence: Evidence };

export interface RecoveryDecision<Original, Evidence, Action> {
  readonly original: Original;
  readonly observation: RecoveryObservation<Evidence, Action>;
}

export interface PendingRecovery<Original extends PendingOriginal<string, object>, Evidence, Action> {
  // Register an existing pending row only while its snapshot still matches in the world writer.
  register(tx: TransactionReader, original: Original): Original | undefined;
  // Read the original outcome outside the write transaction. An actionable result names an existing control.
  lookup(original: Original, signal?: AbortSignal): Promise<RecoveryDecision<Original, Evidence, Action>>;
  // Recheck world, original identity, generation and row version in this transaction. Unknown retains the original.
  settle(tx: WriteTransaction, decision: RecoveryDecision<Original, Evidence, Action>): 'applied' | 'unchanged' | 'stale';
}
