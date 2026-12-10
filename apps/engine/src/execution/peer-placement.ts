import type { DatabaseSync } from 'node:sqlite';
import type { WorldAddress, InstanceAddress, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { checkPeerIdentity, sameWorld, sameInstance, type TrustSubject } from '@rawdesk/contracts/devices';
import { checkExecutionPlacement, type AuthenticatedExecutionLink, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import type { HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import type { OpenRoundRejected } from '@rawdesk/contracts/driver';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import type { TreeRef } from '@rawdesk/contracts/round';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { placementFailure } from '@rawdesk/command-runtime/occupancy-commands';
import { readWorldTrust, requireWorldPeer } from '@rawdesk/privacy/device-trust';
import type { ReservationInput } from '@rawdesk/budget/reserve';
import type { ExecutionConfig } from './account-config.js';
import type { Start } from '../runtime/writer-config.js';
import { broker } from './broker.js';

const seatRef = (role: RoleAddress, generation: number) =>
  ({ domain: 'execution.seatPlacement', id: JSON.stringify([role.roleId, generation]) });
export const launchRef = (attemptId: string) => ({ domain: 'execution.remoteLaunch', id: attemptId });

export function currentPlacement(tx: TransactionReader, role: RoleAddress) {
  const current = tx.readRow({ domain: 'occupancy.current', id: role.roleId })?.value;
  if (!current?.sessionId) return;
  const placed = tx.readRow(seatRef(role, Number(current.occupancyGeneration)))?.value as
    { execution: InstanceAddress; workspace: WorkspaceRef } | undefined;
  if (placed && sameInstance(placed.execution, current.execution as InstanceAddress)) return placed;
}

export function seatChange(tx: TransactionReader, role: RoleAddress, generation: number, execution: InstanceAddress, workspace: WorkspaceRef) {
  const ref = seatRef(role, generation);
  const version = tx.readRow(ref)?.version ?? 0;
  return { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: { execution, workspace } } }] };
}

export function placementTrustError(tx: TransactionReader, execution: InstanceAddress) {
  const trust = readWorldTrust(tx, execution);
  if (!trust?.paired || trust.peer.mode !== 'executor') return 'ACCESS_DENIED' as const;
  return checkPeerIdentity(trust.peer, trust.peer, tx.world);
}

export function remoteProfile(db: DatabaseSync | undefined, tx: TransactionReader, role: RoleAddress, commandId: string,
  execution: InstanceAddress, selection: HarnessSelection, account?: RegisteredAccount, requested?: WorkspaceRef) {
  const fail = (code: Parameters<typeof placementFailure>[1], location: string) => placementFailure(commandId, code, location);
  if (!account) return fail('NOT_FOUND', 'params.selection.accountRef');
  const previous = currentPlacement(tx, role);
  const workspace = requested ?? (previous && sameInstance(previous.execution, execution) ? previous.workspace : undefined);
  const mismatch = checkExecutionPlacement(execution, account, { ...execution, occupancyGeneration: 0, selection, ...(workspace && { workspace }) });
  if (mismatch) return fail(mismatch, 'params.selection');
  if (!workspace) return fail('INVALID_ARGUMENT', 'params.workspace');
  const denied = placementTrustError(tx, execution);
  if (denied) return fail(denied, 'devices.trust');
  const accountWindowIds = db?.prepare(`SELECT value_json->>'$.scope.windowId' AS windowId FROM current_rows
    WHERE domain='budget.limit' AND value_json->>'$.scope.kind'='accountWindow'
    AND value_json->>'$.scope.scopeId'=? ORDER BY windowId`).all(account.accountRef).map(r => String(r.windowId)) ?? [];
  return { execution, workspace, driverId: account.registration.driverId, accountRef: account.accountRef,
    model: selection.model ?? 'official-default', driverVersion: 'pending-observation',
    ...(typeof selection.reasoningEffort === 'string' && { reasoningEffort: selection.reasoningEffort }),
    ...(typeof selection.permissionMode === 'string' && { permissionMode: selection.permissionMode }),
    accountConfigVersion: String(account.version), accountWindowIds };
}

// Supplied by the paired channel. Every operation is addressed to this exact authenticated link.
export type PeerRoute = AuthenticatedExecutionLink & { accountRef: string; subject: TrustSubject; trustVersion: number };
export type PeerLink = PeerRoute & {
  estimate: Pick<ReservationInput, 'estimatedMicros' | 'windows' | 'tokens' | 'estimatedCredits'>;
  driverVersion?: string; contextCapacity?: NonNullable<ExecutionConfig['contextCapacity']>; credentialRefs?: Record<string, (string | { credentialRef: string; resourceKind?: 'credential' | 'browserIdentity' })[]>;
  credentialNames?: Record<string, Record<string, string>> };
// resume names the vendor session this round continues and the tree that last held it.
export type PeerOpenContext = { account: RegisteredAccount; systemPrompt: string; settingsVersion: string;
  challenge: TreeChallenge; credentialNames: Record<string, string>;
  resume?: { vendorSessionId: string; generation: number; sourceTree: TreeRef } };
export type Launch = RemoteOpenRound['launch'];
// sourceRetired: a launch refused for missing source-tree evidence was looked up again, and that tree is now retired.
type Outcome = { launch: Launch; state: 'accepted' | 'unknown' } |
  { launch: Launch; state: 'rejected'; rejection: OpenRoundRejected; sourceRetired?: true };
export type ReleaseSeat = { role: RoleAddress; execution: InstanceAddress; occupancyGeneration: number; trees: TreeRef[] };
export interface PeerExecutionPort {
  connect(world: WorldAddress, execution: InstanceAddress, accountRef: string, model?: string, account?: RegisteredAccount): Promise<PeerLink | undefined>;
  open(link: PeerLink, frame: RemoteOpenRound, context?: PeerOpenContext): Promise<Outcome>;
  lookup(link: PeerRoute, original: Launch): Promise<Outcome>;
  release(link: PeerLink, seat: ReleaseSeat): Promise<{ released: ReleaseSeat }>;
}
export function supervisorPeerExecution(options: Start): PeerExecutionPort {
  const call = <T>(method: string, params: object) => broker<T>(options, { peerExecution: { method, ...params } });
  return { async connect(world, execution, accountRef, model, account) {
    const link = await call<PeerLink | undefined>('connect', { world, execution, accountRef, model, account });
    return link?.engineLaunchId === options.launch ? link : undefined;
  },
    open: (link, frame, context) => call('open', { link, frame, context }), lookup: (link, original) => call('lookup', { link, original }),
    release: (link, seat) => call('release', { link, seat }) };
}
export function authenticated(tx: TransactionReader, execution: InstanceAddress, link: PeerRoute) {
  if (!link.world || !link.execution || !link.subject?.peer?.address || !sameWorld(link.world, tx.world) || !sameInstance(link.execution, execution) ||
      !sameInstance(link.subject.peer.address, execution) || link.subject.peer.mode !== 'executor') return false;
  try { requireWorldPeer(tx, link.subject, tx.world, link); return true; }
  catch { return false; }
}
