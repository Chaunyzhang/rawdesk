import { isDeepStrictEqual as equal } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { HostSession, LiveResource, RoundRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { MessageDelivery } from '@rawdesk/contracts/intervention';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import { interrupt } from '@rawdesk/occupancy/interrupt';
import type { Commit } from '../runtime/writer-commands.js';
import { abandonedRequest } from './provider-requests.js';
import { releaseExitedResources, sessionResources } from './subagent-reports.js';
import { attemptRef, currentWaitRelease, deliveryRef, inputRef, intentRef, pendingWaitRelease, put, type MailIntent } from './wake.js';

export function liveBoundaryBlockers(db: DatabaseSync, tx: TransactionReader, target: VendorRoundRef): LiveResource[] {
  const { sessionId } = target.round;
  const resources = sessionResources(db, sessionId);
  function vendor(round: RoundRef): VendorRoundRef {
    const observed = tx.readRow({ domain: 'execution.vendorRound', id: round.attemptId })?.value as VendorRoundRef | undefined;
    return observed ?? { round, vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: target.vendorConnectionGeneration };
  }
  function abandonedRound(round: RoundRef) {
    const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
    return intent && abandonedRequest(tx, round, intent.intentId);
  }
  const inputs = db.prepare(`SELECT value_json FROM current_rows WHERE domain='conversations.roundDelivery'
    AND value_json ->> '$.round.sessionId'=? AND value_json ->> '$.state' IN ('dispatching','vendorAccepted','needsReconciliation')`);
  for (const row of inputs.iterate(sessionId)) {
    const m = JSON.parse(String(row.value_json)) as MessageDelivery;
    const round = m.round!;
    const binding = tx.readRow(inputRef(deliveryRef(m.message.messageId, round.role.roleId)))?.value;
    const intent = tx.readRow(intentRef(round.attemptId))?.value as MailIntent | undefined;
    const prompt = binding?.attemptId === round.attemptId ? binding.promptId : undefined;
    const initial = !prompt && intent?.messageIds.includes(m.message.messageId);
    const request = initial ? tx.readRow({ domain: 'execution.openInput', id: round.attemptId })?.value.vendorRequestId : prompt;
    if (abandonedRound(round) || (typeof request === 'string' && abandonedRequest(tx, round, request))) continue;
    resources.push({ target: vendor(round), kind: 'queuedInput', state: 'unconfirmed',
      requestId: m.message.messageId, sourceRef: m.evidenceRef ?? m.commandId });
  }
  const approvals = db.prepare(`SELECT a.id, a.value_json -> '$.binding.originalAction.round' AS round,
    COALESCE(a.value_json ->> '$.binding.request.vendorRequestId', a.value_json ->> '$.binding.request.requestId') AS request,
    a.value_json ->> '$.binding.originalAction.originalRef' AS source, p.value_json ->> '$.consumptionId' AS used
    FROM current_rows a JOIN current_rows p ON p.domain='approvals.approval' AND p.value_json ->> '$.actionId'=a.id
    LEFT JOIN current_rows r ON r.domain='approvals.result' AND r.id=a.id
    WHERE a.domain='approvals.action' AND a.value_json ->> '$.binding.originalAction.round.sessionId'=?
    AND (p.value_json ->> '$.state' IN ('pending','approved') OR p.value_json ->> '$.consumptionId' IS NOT NULL)
    AND COALESCE(r.value_json ->> '$.state','unknown')='unknown'`);
  for (const action of approvals.iterate(sessionId)) {
    const round = JSON.parse(String(action.round)) as RoundRef;
    if (abandonedRound(round) || abandonedRequest(tx, round, String(action.request), String(action.id))) continue;
    resources.push({ target: vendor(round), kind: action.used ? 'unknownWrite' : 'approval',
      state: action.used ? 'unconfirmed' : 'live', requestId: String(action.id), sourceRef: String(action.source) });
  }
  return resources;
}

export function safeWakeBoundary(db: DatabaseSync, tx: TransactionReader, round: RoundRef) {
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value;
  const vendor = tx.readRow({ domain: 'execution.vendorRound', id: round.attemptId })?.value as VendorRoundRef | undefined;
  return !!attempt?.terminalSourceId && !!vendor && equal(vendor.round, round) && !liveBoundaryBlockers(db, tx, vendor).length;
}

// Registration returns immediately. The ordinary cancel path waits for the original
// vendor's cancelReady, and only a terminal report settles the running attempt.
export function finishWaitRounds(db: DatabaseSync, tx: WriteTransaction) {
  const waiting = db.prepare(`SELECT f.value_json, o.command_id FROM current_rows f
    JOIN current_rows a ON a.domain='occupancy.attempt' AND a.id=f.id
    JOIN current_rows seat ON seat.domain='occupancy.current' AND seat.value_json->>'$.attemptId'=a.id
    JOIN outbox o ON o.kind=f.domain AND o.payload_json->>'$.round.attemptId'=f.id
    WHERE f.domain='wakeups.finishRound' AND a.value_json->>'$.terminalSourceId' IS NULL
      AND a.value_json->>'$.state' IN ('starting','inRound','waitingOwner')
      AND NOT EXISTS (SELECT 1 FROM current_rows i WHERE i.domain='occupancy.interrupt' AND i.id=f.id)`);
  for (const row of waiting.all()) {
    const { round } = JSON.parse(String(row.value_json)) as { round: RoundRef };
    tx.apply(interrupt(tx, { protocolMajor: 1, method: 'occupancy.interrupt', commandId: String(row.command_id),
      target: round.role, params: { round } }).changes);
  }
}

export async function releaseWaitRounds(db: DatabaseSync, commit: Commit, ports: {
  active(): boolean;
  release(target: VendorRoundRef, session: HostSession): Promise<{ disposition: 'retained' | 'blocked'; forgetTree?: boolean } |
    { disposition: 'released'; sourceRef: string; resume: { vendorSessionId: string; generation: number; sourceTree?: HostSession['tree'] } }>;
  forget(roleId: string, launchId: string): void;
}) {
  const waiting = db.prepare(`SELECT f.id FROM current_rows f JOIN current_rows a ON a.domain='occupancy.attempt' AND a.id=f.id
    JOIN current_rows seat ON seat.domain='occupancy.current' AND seat.value_json->>'$.attemptId'=a.id
    WHERE f.domain='wakeups.finishRound' AND f.value_json->>'$.disposition' IS NULL
    AND a.value_json->>'$.terminalSourceId' IS NOT NULL`).all();
  let draining = false;
  for (const row of waiting) {
    if (!ports.active()) break;
    const id = String(row.id), ref = { domain: 'wakeups.finishRound', id };
    const original = commit('wakeups.waitBoundary', tx => {
      const target = tx.readRow({ domain: 'execution.vendorRound', id })?.value as VendorRoundRef | undefined;
      const session = tx.readRow({ domain: 'execution.hostSession', id })?.value as HostSession | undefined;
      if (target && safeWakeBoundary(db, tx, target.round)) {
        // An old driver can finish a wait but supplies no recoverable native handle.
        if (session) return pendingWaitRelease(tx, target, session);
        if (pendingWaitRelease(tx, target, session)) put(tx, ref, { ...tx.readRow(ref)!.value, disposition: 'retained' });
      }
    });
    if (!original) continue;
    const { target, session } = original.identity;
    const evidence = await ports.release(target, session);
    if (!ports.active()) break;
    if (evidence.disposition === 'blocked') { draining = true; continue; }
    const applied = commit('wakeups.waitBoundaryReceipt', tx => {
      if (!currentWaitRelease(tx, original)) return false;
      const wait = tx.readRow(ref)!.value;
      if (!equal(target.round, wait.round)) throw Error('Wait boundary changed');
      if (evidence.disposition === 'released') {
        releaseExitedResources(db, tx, target.round.sessionId, session.tree, evidence.sourceRef);
        const tokens = db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.tree.launchId'=?
          AND value_json->>'$.sessionId'=? AND value_json->>'$.revoked'=0`).all(session.tree.launchId, target.round.sessionId);
        tx.apply(revokeSessionTokens(tx, tokens.map(token => String(token.id)), target.round.sessionId));
      }
      put(tx, ref, evidence.disposition === 'released' ? { ...wait, ...evidence } : { ...wait, disposition: 'retained' });
      return true;
    });
    if (applied && (evidence.disposition === 'released' || evidence.forgetTree)) ports.forget(target.round.role.roleId, session.tree.launchId);
  }
  return draining;
}
