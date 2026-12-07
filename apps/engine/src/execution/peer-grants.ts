import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { readExecutionScope, type WorldAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import type { TrustSubject } from '@rawdesk/contracts/devices';
import type { RoundAttempt, RoundRef, TreeRef } from '@rawdesk/contracts/round';
import { requestGrantItem } from '@rawdesk/owner-inbox/item';
import { requireWorldPeer } from '@rawdesk/privacy/device-trust';
import { browserRuntimeReason, grantRef, isCredentialKind, type CredentialScope } from '@rawdesk/privacy/grant';
import { injectNamedCredential } from '@rawdesk/privacy/injection';
import { attemptRef, intentRef, put, type MailIntent } from './wake.js';

// Callers first validate the frozen grant on the authenticated execution.
export function scopedCredentialValue(worldId: string, scope: CredentialScope) {
  if (!isCredentialKind(scope.resourceKind)) return;
  const { businessId, execution, credentialRef } = scope;
  const key = createHash('sha256').update(JSON.stringify([
    worldId, businessId, execution.deviceId, execution.instanceId, credentialRef,
  ])).digest('hex');
  return process.env['RAWDESK_CREDENTIAL_' + key];
}

type NamedResource = Pick<CredentialScope, 'credentialRef' | 'resourceKind'>;
type FrozenResource = Required<NamedResource> & { version: number };
type Placement = { world: WorldAddress; businessId?: string; execution: InstanceAddress; round: RoundRef; tree: TreeRef };
type Selection = Omit<Placement, 'tree'> & { resources: FrozenResource[] };
const selectionRef = (id: string) => ({ domain: 'execution.peerGrantSelection', id });

function mismatch(): never {
  throw Object.assign(new Error('execution.peerGrants.target'), { code: 'PEER_IDENTITY_MISMATCH' });
}

function roundPlacement(tx: WriteTransaction, round: RoundRef) {
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value as RoundAttempt<'wire'> | undefined;
  const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
  const { roleId: _roleId, ...world } = round.role;
  if (!attempt || !intent || !equal(tx.world, world) || !equal(round, attempt.binding.round) ||
      !equal(round, intent.round) || !equal(attempt.binding.execution, intent.execution) ||
      (attempt.tree && !equal(attempt.tree, intent.tree))) mismatch();
  const scope = readExecutionScope(world.worldId, attempt.binding);
  if (!equal(scope, intent.scope)) mismatch();
  return { attempt, intent, world, businessId: attempt.binding.businessId, execution: attempt.binding.execution };
}

// Called in the transaction that creates the attempt and its mail intent. Reuse
// the original selection on retry, even if settings or owner grants have changed.
export function freezePeerGrants(tx: WriteTransaction, round: RoundRef, requested: readonly NamedResource[]) {
  const ref = selectionRef(round.attemptId);
  const previous = tx.readRow(ref)?.value as Selection | undefined;
  if (previous && !equal(previous.round, round)) mismatch();
  const { world, businessId, execution } = previous ?? roundPlacement(tx, round);
  if (businessId === undefined && requested.length) {
    throw Object.assign(new Error('execution.peerGrants.worldResources'), { code: 'INVALID_ARGUMENT' });
  }
  if (previous) return previous;
  const resources = new Map<string, FrozenResource>();
  for (const { credentialRef, resourceKind = 'credential' } of requested) {
    const row = grantRef({ businessId: businessId!, execution, credentialRef, resourceKind });
    resources.set(row.domain + row.id, { credentialRef, resourceKind, version: tx.readRow(row)?.version ?? 0 });
  }
  const selection = { world, round, execution, ...(businessId !== undefined && { businessId }), resources: [...resources.values()] };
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
  resident: { placement: Placement; credentials: readonly { credentialRef: string; version: number }[] } | 'unknown';
  // Synchronous acceptance only on this live channel. It must discard a failed
  // handoff; do not queue for reconnection or pass secrets to child sessions.
  pendingAudit?(credentialRef: string, auditId: string): void;
  inject(credentialRef: string, value: string, version: number): void;
}

type Missing = NamedResource & { reason: 'notGranted' | 'credentialUnavailable' | 'grantChanged' | typeof browserRuntimeReason; itemId?: string };
type Delivery = { status: 'ready' | 'replaceProcess'; missing: Missing[] };

export function injectPeerGrants(tx: WriteTransaction, port: PeerGrantPort,
  resolve: (scope: CredentialScope) => string | undefined = scope => scopedCredentialValue(tx.world.worldId, scope)): Delivery {
  const { world, round, tree, businessId, execution } = port;
  const selection = tx.readRow(selectionRef(round.attemptId))?.value as Selection | undefined;
  const bound = roundPlacement(tx, round);
  const { attempt, intent } = bound;
  if (!selection || !equal(selection.round, round) || !equal(world, selection.world) || !equal(world, bound.world) ||
      !equal(execution, selection.execution) || !equal(execution, bound.execution) || !equal(execution, port.subject.peer.address) ||
      businessId !== selection.businessId || businessId !== bound.businessId || !equal(tree, intent.tree) ||
      !['starting', 'inRound', 'waitingOwner'].includes(attempt.state) || port.processKind !== 'root' ||
      port.subject.peer.mode !== 'executor' || !port.encrypted || port.signal.aborted) mismatch();
  requireWorldPeer(tx, port.subject, world, port);

  const missing: Missing[] = [];
  const resident = port.resident;
  if (resident === 'unknown') return { status: 'replaceProcess', missing };
  if (businessId === undefined) return { status: resident.credentials.length ? 'replaceProcess' : 'ready', missing };
  const held = new Set<string>();
  if (resident.credentials.length) {
    const origin = resident.placement;
    if (!equal(origin.world, world) || !equal(origin.execution, execution) || !equal(origin.tree, tree) ||
        origin.businessId !== businessId || !equal(origin.round.role, round.role) || origin.round.sessionId !== round.sessionId ||
        origin.round.occupancyGeneration !== round.occupancyGeneration) return { status: 'replaceProcess', missing };
    for (const { credentialRef, version } of resident.credentials) {
      const grant = tx.readRow(grantRef({ businessId, execution, credentialRef }));
      if (grant?.value.granted !== true || !isCredentialKind(grant.value.resourceKind) || grant.version !== version ||
          !selection.resources.some(r => r.resourceKind === 'credential' && r.credentialRef === credentialRef && r.version === version))
        return { status: 'replaceProcess', missing };
      held.add(credentialRef);
    }
  }
  for (const { resourceKind, credentialRef, version } of selection.resources) {
    const scope = { businessId, execution, resourceKind, credentialRef };
    const grant = tx.readRow(grantRef(scope));
    let reason: Missing['reason'];
    const changed = (grant?.version ?? 0) !== version;
    if (resourceKind === 'browserIdentity') {
      reason = changed ? 'grantChanged' : grant?.value.granted === true ? browserRuntimeReason : 'notGranted';
    } else {
      if (port.signal.aborted) return { status: 'replaceProcess', missing };
      if (held.has(credentialRef)) continue;
      const delivery = injectNamedCredential(tx, attempt, { peer: execution, businessId, round,
        inject(name, value) {
          if (port.signal.aborted) throw Error('closed');
          port.inject(name, value, version);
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
