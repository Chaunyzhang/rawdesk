import type { DatabaseSync } from 'node:sqlite';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { broker } from './broker.js';
import { captureAccountSample, recheckAccountWake, type OfficialObservation } from './account-recovery.js';
import { budgetFor } from './round-config.js';
import { intentRef, type MailIntent, type WakeRequest } from './wake.js';

export function companyAccountProbes(options: Start, company: CompanyAddress, db: DatabaseSync, commit: Commit, state: WriterState) {
  const pending = new Map<string, Promise<OfficialObservation | undefined>>();
  const roles = new Map<string, Promise<void>>();
  const active = () => state.active && !state.relinquished && !state.closing;
  function sample(session: VendorRoundRef) {
    const id = session.round.attemptId;
    const running = pending.get(id);
    if (running) return running;
    const probe = commit('execution.accountProbe', tx => {
      const intent = tx.readRow(intentRef(id))?.value as MailIntent | undefined;
      const account = intent?.launchProfile?.account;
      if (!account || !intent) return;
      const { tree } = intent;
      const versions = tx.readRow({ domain: 'execution.hostCommands', id: tree.launchId })?.value.commandVersions as Record<string, number> | undefined;
      if (versions?.['driver.accountProbe']) return { account, tree, session };
    });
    if (!probe) return Promise.resolve(undefined);
    const result = broker<OfficialObservation | undefined>(options, { wakeHost: { company, accountProbe: probe } },
      AbortSignal.timeout(8000)).catch(() => undefined).finally(() => pending.delete(id));
    pending.set(id, result);
    return result;
  }

  function observe(session: VendorRoundRef) {
    if (!active()) return;
    const key = session.round.role.roleId;
    const work = sample(session).then(observed => {
      if (!active() || !observed) return;
      commit('execution.accountObservation', tx => {
        const intent = tx.readRow(intentRef(session.round.attemptId))?.value as MailIntent | undefined;
        if (intent) captureAccountSample(tx, intent, observed, budgetFor(intent.launchProfile, db));
      });
    }).catch(error => { if (active()) console.error('Official account observation', error); });
    roles.set(key, work);
    void work.finally(() => { if (roles.get(key) === work) roles.delete(key); });
  }
  return { observe, pending: (roleId: string) => roles.get(roleId),
    async recover(request: WakeRequest, budget: ReturnType<typeof budgetFor>) {
      return recheckAccountWake(db, request, { budget, write: run => {
        if (!active()) throw Error('Account probe lost its writer');
        return commit('execution.recheckAccount', run);
      }, async readOfficialStatus(target) {
        // A role's very first wake can be blocked by another role on this same account.
        const peer = !target.session && db.prepare(`SELECT v.value_json FROM current_rows v JOIN current_rows i
          ON i.domain='execution.mailIntent' AND i.id=v.id WHERE v.domain='execution.vendorRound'
          AND i.value_json->>'$.launchProfile.account.accountRef'=? AND i.value_json->>'$.launchProfile.account.version'=?
          ORDER BY v.commit_sequence DESC LIMIT 1`).get(target.account.accountRef, target.account.version);
        const session = target.session ?? (peer && JSON.parse(String(peer.value_json)) as VendorRoundRef);
        if (!session) return;
        const observed = await sample(session);
        if (observed?.authenticated && observed.identity && observed.state.state === 'unknown' && active()) {
          const prior = commit('execution.readAccountStatus', tx => tx.readRow({ domain: 'occupancy.accountStatus', id: target.account.accountRef })?.value);
          if (prior?.state === 'loginRequired') return { ...observed, identity: observed.identity, state: { ...observed.state, state: 'available' } };
        }
        return observed;
      } });
    } };
}
