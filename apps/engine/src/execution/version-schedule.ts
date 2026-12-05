import { prepareBoundaryCredentials, confirmBoundaryCredentials } from './boundary-credentials.js';
import type { DatabaseSync } from 'node:sqlite';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { BoundaryIntent } from '@rawdesk/occupancy/session-handoff';
import { sessionTransfer } from '@rawdesk/occupancy/session-handoff';
import { roundBoundaries, type BoundaryPorts } from './round-boundary.js';
import type { Commit } from '../runtime/writer-commands.js';
import { intentRef, put, type MailIntent } from './wake.js';
import { safeWakeBoundary } from './wait-boundary.js';
import { handoffInputRef } from '@rawdesk/occupancy/attempt';
import type { FirstInput } from '@rawdesk/occupancy/handoff';
import { handoffPrompt } from './handoff-material.js';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';

// Run external probe, detach and native resume outside the company transaction.
// The persisted reservation, including its original candidate, survives a lost RPC.
export function versionSchedule(db: DatabaseSync, commit: Commit, read: <T>(fields: object) => Promise<T>,
  forget: (role: string, launchId: string) => void, toolDescriptions: () => string, kick: () => void) {
  const pendingWait = db.prepare("SELECT 1 FROM current_rows WHERE domain='wakeups.finishRound' AND id=? AND value_json->>'$.disposition' IS NULL");
  const loop = db.prepare("SELECT 1 FROM current_rows WHERE domain='wakeups.loop' AND value_json->>'$.loop.active'=1 AND value_json->>'$.role.roleId'=?");
  const hasWake = db.prepare("SELECT 1 FROM current_rows WHERE domain='wakeups.occurrence' AND value_json->>'$.role.roleId'=? AND value_json->>'$.status'='pending' AND value_json->>'$.dueAtMs'<=?");
  function run<T>(boundary: object) { return read<T>({ boundary, enginePid: process.pid }); }
  const coordinator = roundBoundaries(db, commit, {
    probe(version, original) {
      const target = targetFor(original);
      return run({ method: 'probe', version, original, target });
    },
    observe: (original, target) => run({ method: 'observe', target, original }),
    release: request => run({ method: 'release', target: request.target, original: request.original, release: request }),
    released(tx, record, sourceRef) {
      const round = record.target.round, old = record.original.session.tree;
      const tokens = db.prepare("SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.tree.launchId'=? AND value_json->>'$.revoked'=0").all(old.launchId);
      if (tokens.length) tx.apply(revokeSessionTokens(tx, tokens.map(row => String(row.id)), round.sessionId));
      if (pendingWait.get(round.attemptId)) {
        const ref = { domain: 'wakeups.finishRound', id: round.attemptId };
        put(tx, ref, { ...tx.readRow(ref)!.value, disposition: 'released', sourceRef,
          resume: { vendorSessionId: record.original.vendorSessionId, generation: record.original.generation + 1 } });
      }
    },
    async restore(request) {
      forget(request.target.round.role.roleId, request.original.session.tree.launchId);
      const launch = commit('execution.resumeEnvironment', tx => {
        const environment = prepareBoundaryCredentials(tx, request);
        const first = request.claim.destination === 'carry' && tx.readRow(handoffInputRef(request.handoffId))?.value.input as FirstInput | undefined;
        if (request.claim.destination === 'carry' && !first) throw Error('Missing frozen carry input');
        return { environment, ...(first && { systemPrompt: handoffPrompt(first) }) };
      });
      const result = await run<Awaited<ReturnType<BoundaryPorts['restore']>> & { injectedNames?: string[] }>({
        method: 'restore', target: request.target, original: request.original, restore: request, ...launch });
      if (result.state === 'restored' && result.injectedNames) {
        const names = result.injectedNames;
        commit('execution.confirmResumeCredentials', tx => confirmBoundaryCredentials(tx, request.claim.tree.launchId, names));
      }
      return result;
    },
    carry(record, tx) {
      const intent = tx.readRow(intentRef(record.target.round.attemptId))?.value as MailIntent | undefined;
      const capacity = intent?.launchProfile?.contextCapacity;
      if (!capacity || intent.launchProfile?.officialDefaultModel || capacity.model !== intent.launchProfile?.model) return;
      return { target: { ...capacity, configurationDigest: record.original.runtime.configurationDigest, toolDescriptions: toolDescriptions() },
        canReadArtifact: item => item.businessId === intent.scope?.businessId };
    },
  });
  function targetFor(original: Parameters<BoundaryPorts['probe']>[1]) {
    const row = db.prepare("SELECT value_json->'$.target' AS target FROM current_rows WHERE domain='occupancy.sessionHandoff' AND value_json->>'$.original.session.tree.launchId'=? ORDER BY commit_sequence DESC LIMIT 1")
      .get(original.session.tree.launchId);
    if (!row) throw Error('Missing original version boundary');
    return JSON.parse(String(row.target)) as BoundaryIntent['target'];
  }
  const advancing = new Set<string>();
  async function advance(id: string, wake: boolean, active: () => boolean) {
    const record = await coordinator.advance(id, { wake });
    const round = record.target.round;
    if (active() && record.releaseRef) forget(round.role.roleId, record.original.session.tree.launchId);
    if (active() && (record.phase === 'committed' || record.phase === 'continued')) setImmediate(kick);
  }
  function scan(offers: BoundaryIntent[], active: () => boolean, time: number) {
    for (const intent of offers) {
      if (!active()) return false;
      const round = intent.target.round;
      if (intent.mode === 'idle' ? !(pendingWait.get(round.attemptId) && commit('execution.checkIdleBoundary', tx => safeWakeBoundary(db, tx, round))) : !loop.get(round.role.roleId)) continue;
      const current = db.prepare("SELECT value_json->>'$.attemptId' AS id FROM current_rows WHERE domain='occupancy.current' AND id=?").get(round.role.roleId);
      if (current?.id !== round.attemptId) continue;
      coordinator.register(intent);
    }
    let draining = false;
    for (const id of coordinator.pending()) {
      if (!active()) break;
      const before = commit('execution.inspectBoundary', tx => sessionTransfer(tx, id)!);
      const wake = !!hasWake.get(before.target.round.role.roleId, time);
      if (before.phase === 'oldHeld' || before.phase === 'releasing' || before.phase === 'restoring' ||
          before.phase === 'released' && (before.mode === 'upgrade' || wake)) draining = true;
      if (advancing.has(id)) continue;
      advancing.add(id);
      // A candidate may be waiting on native initialization. Other roles and
      // sources continue to run while this one retains its durable reservation.
      void advance(id, wake, active).catch(error => {
        if (active()) console.error('Session handoff', id, error);
      }).finally(() => advancing.delete(id));
    }
    return draining;
  }
  return { scan };
}

export function restoredRound(tx: Pick<TransactionReader,'readRow'>, roleId: string, sessionId: string) {
  const id = tx.readRow({ domain: 'occupancy.sessionBoundary', id: roleId })?.value.handoffId;
  if (typeof id !== 'string') return;
  const record = sessionTransfer(tx, id);
  if (record?.phase === 'committed' && record.claim?.sessionId === sessionId) return record.restored && { ...record.restored, handoffId: record.handoffId, originalAttempt: record.target.round.attemptId, carry: record.claim.destination === 'carry' };
}
