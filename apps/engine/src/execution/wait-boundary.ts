import { isDeepStrictEqual as equal } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { HostSession, RoundRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import { interrupt } from '@rawdesk/occupancy/interrupt';
import { sessionBoundaryBlockers } from './round-boundary.js';
import type { Commit } from '../runtime/writer-commands.js';
import { releaseExitedResources } from './subagent-reports.js';
import { attemptRef, currentWaitRelease, pendingWaitRelease, put } from './wake.js';

export function safeWakeBoundary(db: DatabaseSync, tx: TransactionReader, round: RoundRef) {
  const attempt = tx.readRow(attemptRef(round.attemptId))?.value;
  const vendor = tx.readRow({ domain: 'execution.vendorRound', id: round.attemptId })?.value as VendorRoundRef | undefined;
  return !!attempt?.terminalSourceId && !!vendor && equal(vendor.round, round) && !sessionBoundaryBlockers(db, tx, vendor).length;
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
      if (target && tx.readRow({ domain: 'occupancy.placement', id: target.round.role.roleId })?.value.sessionBoundaryId) return;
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
