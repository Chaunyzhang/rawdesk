import { randomUUID } from 'node:crypto';
import type { EngineEndpointRegistration, ErrorCode, InstanceAddress } from '@rawdesk/contracts/base';
import type * as Driver from '@rawdesk/contracts/driver';
import type * as Owner from '@rawdesk/contracts/owner';
import type * as Round from '@rawdesk/contracts/round';
import type * as Tree from '@rawdesk/contracts/tree';
import type { BudgetSource } from '@rawdesk/budget/limits';
import type { DomainChanges, TransactionReader } from './ports.js';

// The receiving process constructs this from the authenticated connection and the
// supervisor's current registration. A re-handshake replaces this link, not the vendor round.
export interface AuthenticatedRoundLink extends Pick<EngineEndpointRegistration, 'engineLaunchId'> {
  local: InstanceAddress;
  peer: InstanceAddress;
  connectionGeneration: number;
}

function matchesEndpoint(value: unknown, endpoint: InstanceAddress): boolean {
  return typeof value === 'object' && value !== null &&
    'deviceId' in value && value.deviceId === endpoint.deviceId &&
    'instanceId' in value && value.instanceId === endpoint.instanceId;
}

export function checkInboundHeader(link: AuthenticatedRoundLink, header: unknown): ErrorCode | undefined {
  if (typeof header !== 'object' || header === null ||
      !('requestId' in header) || typeof header.requestId !== 'string' || !header.requestId) {
    return 'INVALID_ARGUMENT';
  }
  if (!('protocolMajor' in header) || header.protocolMajor !== 1) return 'PROTOCOL_UNSUPPORTED';
  if (!('sender' in header) || !matchesEndpoint(header.sender, link.peer) ||
      !('receiver' in header) || !matchesEndpoint(header.receiver, link.local)) {
    return 'INSTANCE_MISMATCH';
  }
  if (!('engineLaunchId' in header) || header.engineLaunchId !== link.engineLaunchId ||
      !('connectionGeneration' in header) || header.connectionGeneration !== link.connectionGeneration) {
    return 'WRITE_CONFLICT';
  }
}

export type DriverCommand =
  | Driver.DriverHandshake | Driver.OpenRoundV2 | Driver.ApprovalAnswer | Driver.InterruptRound | Driver.ReportACK;
export type DriverReport =
  | Driver.DriverCheckpoint | Driver.RoundOpenedV2 | Driver.OpenRoundRejected | Driver.VendorAccepted | Driver.InputConsumed
  | Driver.ApprovalPending | Driver.CancelReady | Driver.VendorReply | Driver.ToolResult
  | Driver.DriverUsage | Driver.RoundActivity | Driver.ToolProgress | Driver.RoundTerminal;

export type TreeControlFrame =
  | Tree.TreeChallenge | Tree.TreeIdentityReport | Tree.TreeStop | Tree.TreeControlReceipt | Tree.StreamACK;
export type TreePipeFrame = Tree.TreeInput | Tree.TreeOutput;
export type TreeMcpFrame = Tree.MCPRequest | Tree.MCPReply;

// Domain row names and value types consumed by the world writer and migration 002.
export interface RoundRows {
  'occupancy.attempt': Round.RoundAttempt;
  'budget.reservation': Round.BudgetReservation;
  'budget.permitUse': Round.PermitUse;
  'budget.ledger': Round.LedgerBalance;
  // budget.setLimit uses this row for expectedVersion: id = JSON.stringify([kind, scopeId, windowId ?? null]).
  // Its row version is the limitVersion returned by budget.read.
  'budget.limit': Round.BudgetLimit;
  'budget.posting': Round.BudgetPosting;
  'memory.roundSource': Round.OriginalSource;
  'privacy.grant': Owner.ScopeGrant;
  'owner.challenge': Owner.OwnerChallenge;
  'owner.decision': Owner.OwnerDecision;
  'owner.audit': Owner.OwnerAudit;
  'owner-inbox.item': Owner.InboxItem;
}

export function orderedUuid(): string {
  const raw = randomUUID();
  const msHex = Math.trunc(Date.now()).toString(16).padStart(12, '0').slice(-12);
  return `${msHex.slice(0, 8)}-${msHex.slice(8, 12)}-7${raw.slice(15)}`;
}

export interface ReserveRoundInput {
  intentId: string;
  binding: Round.RoundBinding;
  currency: string;
  estimatedMicros: number;
  windows: Round.WindowReservation[];
  basis: Round.UsageBasis;
  pricingVersion?: string;
  nodeBudget?: boolean;
  permitId?: string;
  reservationId?: string;
}

export type ReservationDecision =
  | { admitted: true; permit: Round.RoundPermit; changes: DomainChanges }
  | { admitted: false; exhausted: Round.LedgerScope[]; changes: DomainChanges };

// Each domain computes its changes synchronously from the world's current transaction.
export interface BudgetPort {
  reserve(tx: TransactionReader, input: ReserveRoundInput): ReservationDecision;
  // A turn the vendor already started: recorded with no hold, whatever the limits or account state.
  recordRunning?(tx: TransactionReader, input: ReserveRoundInput): ReservationDecision;
  consumePermit(tx: TransactionReader, permit: Round.RoundPermit): DomainChanges;
  settle(tx: TransactionReader, consumptionId: string, terminal: Driver.RoundTerminal): DomainChanges;
  correct(tx: TransactionReader, reading: Round.UsageReading): DomainChanges;
  observeWindows?(tx: TransactionReader, accountRef: string, windows: readonly Round.WindowReading[], source?: BudgetSource): DomainChanges;
  setLimit(tx: TransactionReader, limit: Owner.BudgetLimitEdit, decision: Owner.SettingDecision): DomainChanges;
}

export interface RoundOccupancyPort {
  bind(tx: TransactionReader, target: Round.RoundRef): Round.RoundBinding;
  start(tx: TransactionReader, permit: Round.RoundPermit): DomainChanges;
}

// The trustedOwner catalog entry requires this authenticated control connection,
// in addition to the owner principal used by ordinary chat.
export interface AuthenticatedOwnerControl {
  controlId: string;
  address: InstanceAddress;
}

export interface OwnerAuthorizationPort {
  consume(tx: TransactionReader, control: AuthenticatedOwnerControl, expected: Owner.ChallengeRequest, proof: Owner.SignedProof):
    { decision: Owner.OwnerDecision; changes: DomainChanges };
}

export interface ScopeGrantPort {
  setGrant(tx: TransactionReader, grant: Owner.ScopeGrant, decision: Owner.OwnerDecision): DomainChanges;
}

export interface OwnerInboxPort {
  record(tx: TransactionReader, item: Owner.InboxItem): DomainChanges;
}
