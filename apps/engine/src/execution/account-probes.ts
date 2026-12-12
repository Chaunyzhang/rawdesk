import type { BroadcastChannel } from 'node:worker_threads';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import type { DatabaseSync } from 'node:sqlite';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { broker } from './broker.js';
import { captureAccountSample, samplingAccount, recheckAccountWake, type PeerAccountCheck, type OfficialObservation } from './account-recovery.js';
import { budgetFor } from './round-config.js';
import { intentRef, type MailIntent, type WakeRequest } from './wake.js';
import { fault } from '@rawdesk/diagnostics/log';

export function worldAccountProbes(options: Start, world: WorldAddress, db: DatabaseSync, commit: Commit, state: WriterState, committed: Pick<BroadcastChannel, 'postMessage'>) {
  const pending = new Map<string, Promise<OfficialObservation | undefined>>();
  const roles = new Map<string, Promise<void>>();
  const active = () => state.active && !state.relinquished && !state.closing;
  const change: Commit = (method, run) => {
    const before = watermark(db);
    const result = commit(method, run);
    const after = watermark(db);
    if (after > before) committed.postMessage(after);
    return result;
  };
  function sample(session: VendorRoundRef, recovery = false) {
    const id = session.round.attemptId;
    const key = JSON.stringify([id, recovery]);
    const running = pending.get(key);
    if (running) return running;
    const probe = commit('execution.accountProbe', tx => {
      const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
      const account = intent && samplingAccount(tx, intent);
      if (!account || !intent) return;
      const { tree } = intent;
      const capabilities = tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value.capabilities as import('@rawdesk/contracts/driver').DriverCapabilities | undefined;
      const liveProbe = !!capabilities?.accountProbe;
      if (liveProbe || recovery) return { account, tree, session, liveProbe, recovery };
    });
    if (!probe) return Promise.resolve(undefined);
    const execution = probe.account.registration.execution;
    const remote = execution.deviceId !== world.deviceId || execution.instanceId !== world.instanceId;
    const result = broker<OfficialObservation | undefined>(options, remote ?
      { peerExecution: { world, execution, method: 'accountProbe', probe } } : { wakeHost: { world, accountProbe: probe } },
      AbortSignal.timeout(8000)).catch(() => undefined).finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  }

  const observations = new Map<string, { again: boolean }>();
  function observe(session: VendorRoundRef) {
    if (!active()) return;
    const { attemptId, role } = session.round;
    const current = observations.get(attemptId);
    if (current) { current.again = true; return; }
    const observation = { again: false };
    observations.set(attemptId, observation);
    async function drain() {
      do {
        observation.again = false;
        const reading = await sample(session);
        if (!active()) return;
        if (reading) change('execution.accountObservation', tx => {
          const intent = tx.readRow(intentRef(attemptId))?.value as MailIntent | undefined;
          if (intent) captureAccountSample(tx, intent, reading, budgetFor());
        });
      } while (observation.again);
    }
    const work = drain().catch(error => { if (active()) fault(error, { segment: 'account-observation', category: 'login' }); });
    roles.set(role.roleId, work);
    void work.finally(() => {
      observations.delete(attemptId);
      if (roles.get(role.roleId) === work) roles.delete(role.roleId);
    });
  }
  return { observe, pending: (roleId: string) => roles.get(roleId),
    async recover(request: WakeRequest | PeerAccountCheck, budget: ReturnType<typeof budgetFor>) {
      return recheckAccountWake(db, request, { budget, write: run => {
        if (!active()) throw Error('Account probe lost its writer');
        return change('execution.recheckAccount', run);
      }, async readOfficialStatus(target) {
        // A role's very first wake can be blocked by another role on this same account.
        if (target.session) return sample(target.session, true);
        const peers = db.prepare(`SELECT v.value_json FROM current_rows v JOIN current_rows i
          ON i.domain='occupancy.attempt' AND i.id=v.id WHERE v.domain='execution.vendorRound'
          AND i.value_json->>'$.binding.accountRef'=? AND i.value_json->>'$.binding.accountConfigVersion'=?
          ORDER BY v.commit_sequence DESC`).all(target.account.accountRef, String(target.account.version));
        for (const peer of peers) {
          if (!active()) return;
          const observed = await sample(JSON.parse(String(peer.value_json)) as VendorRoundRef, true);
          if (observed) return observed;
        }
      } });
    } };
}
