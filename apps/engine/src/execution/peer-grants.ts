import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { readExecutionScope, type ExecutionScope, type WorldAddress, type InstanceAddress, type ScopeKind } from '@rawdesk/contracts/base';
import type { TrustSubject } from '@rawdesk/contracts/devices';
import type { RoundAttempt, RoundRef, TreeRef } from '@rawdesk/contracts/round';
import { scopeCarriesCredentials } from '@rawdesk/organization/world';
import { requestGrantItem } from '@rawdesk/owner-inbox/item';
import { requireWorldPeer } from '@rawdesk/privacy/device-trust';
import { browserRuntimeReason, grantRef, isCredentialKind, type CredentialScope } from '@rawdesk/privacy/grant';
import { credentialKey } from '@rawdesk/contracts/owner';
import { readCredential } from '@rawdesk/privacy/credential';
import { injectNamedCredential } from '@rawdesk/privacy/injection';
import { noVault, type CredentialVault } from '@rawdesk/system-integrations/credentials/keychain';
import { attemptRef, intentRef, put, type MailIntent } from './wake.js';

const testCredentialStore = new AsyncLocalStorage<Record<string, string | undefined>>();

/** Test-only scoped `RAWDESK_CREDENTIAL_*` overrides so tests avoid mutating process-wide `process.env`. */
export function runWithTestCredentials<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  return testCredentialStore.run(vars, fn);
}

// Engine keychain calls run on the world writer, inside a write transaction for reads, so each waits at most one write
// transaction's budget (ENGINEERING_STANDARDS: a single transaction ≤ 25 ms). A locked keychain or a pending system
// dialog then reads as no value, reported as credentialUnavailable.
export const keychainTimeoutMs = 25;
let keychain: CredentialVault = noVault;

// The world writer sets the keychain of its instance once at start.
export function useCredentialVault(vault: CredentialVault) {
  keychain = vault;
}

// Which value of the credential a process gets now: the registry row version of a registered credential (the keychain
// stamp), 0 for the engine environment value. A process holding another stamp holds an older value.
export function credentialStamp(tx: Pick<TransactionReader, 'world' | 'readRow'>, credentialRef: string) {
  return readCredential(tx, credentialRef)?.version ?? 0;
}

// Callers first validate the frozen grant on the authenticated execution. A credential the owner registered in this
// world reads its value from the keychain; otherwise the value set for this exact grant in the engine environment is used.
export function scopedCredentialValue(tx: Pick<TransactionReader, 'world' | 'readRow'>, scope: CredentialScope, vault = keychain) {
  if (!isCredentialKind(scope.resourceKind)) return;
  const worldId = tx.world.worldId;
  const { execution, credentialRef } = scope;
  const registered = readCredential(tx, credentialRef);
  if (registered) {
    try { return vault.read(credentialKey(tx.world, credentialRef), registered.version); } catch { return; }
  }
  const scopeId = scope.scope === 'node' ? scope.scopeId ?? null : null;
  const key = createHash('sha256').update(JSON.stringify([
    scope.scope, worldId, scopeId, execution.deviceId, execution.instanceId, credentialRef,
  ])).digest('hex');
  const envKey = 'RAWDESK_CREDENTIAL_' + key;
  const scoped = testCredentialStore.getStore();
  if (scoped && Object.hasOwn(scoped, envKey)) return scoped[envKey];
  return process.env[envKey];
}

// The owner's client removes a value from the keychain after the save that removed its credential. A removal that failed
// there is done again here, at the writer's start and after each credential save, so no value outlives its credential.
export function removeLeftoverCredentialValues(db: DatabaseSync, world: WorldAddress, vault = keychain) {
  const removed = db.prepare(`SELECT version, value_json->>'$.credentialRef' AS ref FROM current_rows
    WHERE domain='privacy.credential' AND value_json->>'$.valueVersion'=0`).all() as { version: number; ref: string }[];
  for (const { version, ref } of removed) {
    try { vault.remove(credentialKey(world, ref), version); } catch { /* Tried again at the next start or credential save. */ }
  }
}

export function canCarryScopeCredentials(tx: TransactionReader, scope: ExecutionScope) {
  return scopeCarriesCredentials(tx, scope);
}

type NamedResource = Pick<CredentialScope, 'credentialRef' | 'resourceKind'>;
type FrozenResource = Required<NamedResource> & { version: number };
type Placement = { world: WorldAddress; scope: ScopeKind; worldId: string; scopeId?: string; execution: InstanceAddress; round: RoundRef; tree: TreeRef };
type Selection = Omit<Placement, 'tree'> & { resources: FrozenResource[] };
const selectionRef = (id: string) => ({ domain: 'execution.peerGrantSelection', id });

function mismatch(): never {
  throw Object.assign(new Error('execution.peerGrants.target'), { code: 'PEER_IDENTITY_MISMATCH' });
}

function roundPlacement(tx: WriteTransaction, round: RoundRef) {
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt | undefined;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const { roleId: _roleId, ...world } = round.role;
  if (!attempt || !intent || !equal(tx.world, world) || !equal(round, attempt.binding.round) ||
      !equal(round, intent.round) || !equal(attempt.binding.execution, intent.execution) ||
      (attempt.tree && !equal(attempt.tree, intent.tree))) mismatch();
  const scope = readExecutionScope(world.worldId, attempt.binding);
  if (!equal(scope, intent.scope)) mismatch();
  return { attempt, intent, world, scope, execution: attempt.binding.execution };
}

// Called in the transaction that creates the attempt and its mail intent. Reuse
// the original selection on retry, even if settings or owner grants have changed.
export function freezePeerGrants(tx: WriteTransaction, round: RoundRef, requested: readonly NamedResource[]) {
  const ref = selectionRef(round.attemptId);
  const previous = tx.readRow(ref)?.value as Selection | undefined;
  if (previous && !equal(previous.round, round)) mismatch();
  const bound = previous ? { world: previous.world, scope: readExecutionScope(previous.world.worldId, previous), execution: previous.execution }
    : roundPlacement(tx, round);
  const { world, scope, execution } = bound;
  if (requested.length && !canCarryScopeCredentials(tx, scope)) {
    throw Object.assign(new Error('execution.peerGrants.worldResources'), { code: 'INVALID_ARGUMENT' });
  }
  if (previous) return previous;
  const resources = new Map<string, FrozenResource>();
  for (const { credentialRef, resourceKind = 'credential' } of requested) {
    const row = grantRef({ ...scope, execution, credentialRef, resourceKind });
    resources.set(row.domain + row.id, { credentialRef, resourceKind, version: tx.readRow(row)?.version ?? 0 });
  }
  const selection: Selection = { world, round, execution, ...scope, resources: [...resources.values()] };
  put(tx, ref, selection);
  return selection;
}

// Task-17 supplies the authenticated, encrypted root-process channel, never a
// wire request or a spool writer. The process handshake reports all inherited
// grants with their original placement/versions; unknown inventory requires replacement.
export interface PeerGrantPort extends Placement {
  subject: TrustSubject;
  trustVersion: number;
  connectionGeneration: number;
  encrypted: boolean;
  signal: AbortSignal;
  processKind: 'root' | 'subsession';
  // valueStamp is the credentialStamp the value was injected at; a process holding another one holds an older value.
  resident: { placement: Placement; credentials: readonly HeldCredential[] } | 'unknown';
  // Synchronous acceptance only on this live channel. It must discard a failed
  // handoff; do not queue for reconnection or pass secrets to child sessions.
  pendingAudit?(credentialRef: string, auditId: string): void;
  inject(credentialRef: string, value: string, version: number, valueStamp: number): void;
}

// A credential reported without valueStamp counts as holding the engine environment value (stamp 0).
export type HeldCredential = { credentialRef: string; version: number; valueStamp?: number };
type Missing = NamedResource & { reason: 'notGranted' | 'credentialUnavailable' | 'grantChanged' | typeof browserRuntimeReason; itemId?: string };
type Delivery = { status: 'ready' | 'replaceProcess'; missing: Missing[] };

export function injectPeerGrants(tx: WriteTransaction, port: PeerGrantPort,
  resolve: (scope: CredentialScope) => string | undefined = scope => scopedCredentialValue(tx, scope)): Delivery {
  const { world, round, tree, execution } = port;
  const portScope = readExecutionScope(world.worldId, port);
  const selection = tx.readRow(selectionRef(round.attemptId))?.value as Selection | undefined;
  const bound = roundPlacement(tx, round);
  const { attempt, intent } = bound;
  if (!selection || !equal(selection.round, round) || !equal(world, selection.world) || !equal(world, bound.world) ||
      !equal(execution, selection.execution) || !equal(execution, bound.execution) || !equal(execution, port.subject.peer.address) ||
      !equal(portScope, readExecutionScope(world.worldId, selection)) || !equal(portScope, bound.scope) || !equal(tree, intent.tree) ||
      !['starting', 'inRound', 'waitingOwner'].includes(attempt.state) || port.processKind !== 'root' ||
      port.subject.peer.mode !== 'executor' || !port.encrypted || port.signal.aborted) mismatch();
  requireWorldPeer(tx, port.subject, world, port);

  const missing: Missing[] = [];
  const resident = port.resident;
  if (resident === 'unknown') return { status: 'replaceProcess', missing };
  if (!canCarryScopeCredentials(tx, portScope)) {
    return { status: resident.credentials.length ? 'replaceProcess' : 'ready', missing };
  }
  const held = new Set<string>();
  if (resident.credentials.length) {
    const origin = resident.placement;
    if (!equal(origin.world, world) || !equal(origin.execution, execution) || !equal(origin.tree, tree) ||
        !equal(readExecutionScope(world.worldId, origin), portScope) || !equal(origin.round.role, round.role) ||
        origin.round.sessionId !== round.sessionId || origin.round.occupancyGeneration !== round.occupancyGeneration) {
      return { status: 'replaceProcess', missing };
    }
    for (const { credentialRef, version, valueStamp } of resident.credentials) {
      const grant = tx.readRow(grantRef({ ...portScope, execution, credentialRef }));
      if (grant?.value.granted !== true || !isCredentialKind(grant.value.resourceKind) || grant.version !== version ||
          (valueStamp ?? 0) !== credentialStamp(tx, credentialRef) ||
          !selection.resources.some(r => r.resourceKind === 'credential' && r.credentialRef === credentialRef && r.version === version))
        return { status: 'replaceProcess', missing };
      held.add(credentialRef);
    }
  }
  for (const { resourceKind, credentialRef, version } of selection.resources) {
    const scope: CredentialScope = { ...portScope, execution, resourceKind, credentialRef };
    const grant = tx.readRow(grantRef(scope));
    let reason: Missing['reason'];
    const changed = (grant?.version ?? 0) !== version;
    if (resourceKind === 'browserIdentity') {
      reason = changed ? 'grantChanged' : grant?.value.granted === true ? browserRuntimeReason : 'notGranted';
    } else {
      if (port.signal.aborted) return { status: 'replaceProcess', missing };
      if (held.has(credentialRef)) continue;
      const delivery = injectNamedCredential(tx, attempt, { peer: execution, scope: portScope, round,
        inject(name, value) {
          if (port.signal.aborted) throw Error('closed');
          port.inject(name, value, version, credentialStamp(tx, name));
        } }, scope, version, resolve);
      if (port.pendingAudit) {
        for (const { next } of delivery.changes.rows) {
          if (next.value.result !== 'injected') continue;
          port.pendingAudit(credentialRef, next.value.auditId);
          next.value.result = 'effectUnknown';
        }
      }
      tx.apply(delivery.changes);
      const result = delivery.outcomes[0]!.result;
      if (result === 'injected') continue;
      if (result === 'executionMismatch') mismatch();
      if (result === 'effectUnknown') return { status: 'replaceProcess', missing };
      reason = changed ? 'grantChanged' : result;
    }
    const entry: Missing = { credentialRef, resourceKind, reason };
    if (reason === 'notGranted' || reason === 'credentialUnavailable') {
      const item = requestGrantItem(tx, scope, version, { conversationId: intent.conversationId, role: round.role,
        messageId: intent.causeId }, reason === 'credentialUnavailable');
      tx.apply({ rows: item.rows });
      entry.itemId = item.itemId;
    }
    missing.push(entry);
  }
  return { status: port.signal.aborted ? 'replaceProcess' : 'ready', missing };
}
