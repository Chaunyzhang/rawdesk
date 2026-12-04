import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { SourceRegistration } from '@rawdesk/contracts/collaboration';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { recheckWait } from '@rawdesk/command-runtime/wait-commands';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile, resolveAccountConfig } from './account-config.js';
import { broker } from './broker.js';
import { waitServices } from './company-commands.js';
import { executionConfig } from './round-config.js';
import type { LiveControl } from './round-control.js';
import { pollSource, recoverWakeWork, registeredSources, scanSchedules, startTriggerPolling } from './triggers.js';
import { finishWaitRounds, releaseWaitRounds } from './wait-boundary.js';
import type { MailIntent, WakeRequest } from './wake.js';

type Occurrence = Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>;
type Observation = { ready: boolean; generation: string; commandVersions?: Record<string, number> };

export function mailSchedule(deps: {
  options: Start; company: CompanyAddress; db: DatabaseSync; state: WriterState; commit: Commit;
  committed: Pick<BroadcastChannel, 'postMessage'>;
  recoverPlacement?(): void;
  forget(roleId: string, launchId: string): void;
  liveControls: Map<string, LiveControl>; now?: () => number;
  wake(role: RoleAddress, unsent?: MailIntent, occurrence?: Occurrence): Promise<void>;
}) {
  const { db, state, options, company, liveControls, wake, commit, now = Date.now } = deps;
  const active = () => state.active && !state.closing && !state.relinquished;
  const report = (error: unknown, source?: string) => {
    if (active()) console.error('Wake scheduler', source ?? company.companyId, error);
  };
  const pendingWaits = db.prepare("SELECT id FROM current_rows WHERE domain='wakeups.wait' AND value_json->>'$.status'='pending'");
  const change: Commit = (method, run, caller) => {
    const before = watermark(db);
    const result = commit(method, run, caller);
    const after = watermark(db);
    if (after > before) deps.committed.postMessage(after);
    return result;
  };
  const pendingSource = new Map<string, { version: number; at: number }>();
  const lifetime = new AbortController();
  const read = <T>(fields: object) => broker<T>(options, { wakeHost: { company, ...fields } }, lifetime.signal);
  let observation: Observation | undefined;
  let polling: ReturnType<typeof startTriggerPolling> | undefined;
  function launch(role: RoleAddress, unsent?: MailIntent, occurrence?: Occurrence) {
    void wake(role, unsent, occurrence).catch(error => report(error, role.roleId));
  }
  function drive(work: ReturnType<typeof recoverWakeWork>, commands: Record<string, number> = {}) {
    if (!active()) return;
    const trigger = (id: string) => ({ id, nowMs: now(), ...(observation && { generation: observation.generation }), commandVersions: commands });
    for (const id of work.unsent) {
      const saved = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND id=?").get(id);
      if (!saved) continue;
      const intent = JSON.parse(String(saved.value_json)) as MailIntent;
      if (!intent.occurrence || commands['driver.openRoundV2']) launch(intent.round.role, intent, intent.occurrence && trigger(intent.occurrence.occurrenceId));
    }
    for (const occurrence of work.occurrences) {
      if (!liveControls.has(occurrence.role.roleId) && commands['driver.openRoundV2']) launch(occurrence.role, undefined, trigger(occurrence.occurrenceId));
    }
    for (const role of work.mail) {
      const control = liveControls.get(role.roleId);
      if (control) control.drive();
      else launch(role);
    }
  }
  function start() {
    return startTriggerPolling({
      now,
      driveMail() {
        if (!active()) return;
        for (const controls of liveControls.values()) controls.drive();
        drive(recoverWakeWork(db, now()));
      },
      async observeHost() {
        if (!active()) return { ready: false, generation: options.launch };
        try {
          observation = await read<Observation>({});
        } catch (error) {
          // An older holder can still deliver ordinary mail through its original transport.
          if (active()) drive(recoverWakeWork(db, now()));
          throw error;
        }
        return observation;
      },
      async scan(time, since) {
        if (active()) change('wakeups.scan', tx => {
          const id = randomUUID();
          scanSchedules(db, tx, time, since, id);
          const waits = waitServices(db, () => time);
          for (const row of pendingWaits.all()) recheckWait(tx, waits, String(row.id), id);
          finishWaitRounds(db, tx);
        });
        const draining = await releaseWaitRounds(db, change, { active, forget: deps.forget,
          release: (target, session) => read({ wait: { target, session } }) });
        const work = recoverWakeWork(db, time);
        const due = db.prepare(`SELECT min(value_json->>'$.nextDueAtMs') AS due FROM current_rows
          WHERE domain='wakeups.wait' AND value_json->>'$.status'='pending'`).get()?.due;
        if (typeof due === 'number') work.nextSchedule = Math.min(work.nextSchedule ?? due, due);
        const reset = db.prepare(`SELECT min(value_json->>'$.retryAtMs') AS at FROM current_rows
          WHERE domain='occupancy.accountStatus' AND value_json->>'$.state'='cooldown' AND value_json->>'$.retryAtMs'>?`).get(time)?.at;
        if (typeof reset === 'number') work.nextSchedule = Math.min(work.nextSchedule ?? reset, reset);
        if (draining) work.nextSchedule = Math.min(work.nextSchedule ?? Infinity, now() + 250);
        const sources = registeredSources(db).filter(source => {
          const prior = pendingSource.get(source.source.sourceId);
          return !prior || prior.version !== source.version || time < prior.at || time - prior.at >= 60_000;
        });
        return { ...work, sources };
      },
      async poll(registration: SourceRegistration) {
        pendingSource.set(registration.source.sourceId, { version: registration.version, at: now() });
        await pollSource(registration, randomUUID(), {
          inspect: project => commit('wakeups.inspectSource', project), execution: options.instance, environment: process.env,
          resolveWorkspace: resolve => read({ resolve }),
          resolveCredential(target, tx) {
            const root = options.endpoint.instanceRoot;
            const local = executionConfig(root);
            const scope = { scope: 'business' as const, companyId: company.companyId, businessId: target.businessId };
            const account = resolveAccountConfig(tx, registration.role, scope, local);
            if (account.source === 'explicit' && (account.account.registration.execution.deviceId !== target.execution.deviceId ||
                account.account.registration.execution.instanceId !== target.execution.instanceId)) return;
            const profile = account.source === 'explicit'
              ? explicitProfile(root, account.account, account.binding.selection, local) : account.source === 'legacy' ? account.config : undefined;
            const credentials = profile?.credentials;
            const business = credentials && Object.hasOwn(credentials, target.businessId) && credentials[target.businessId];
            if (!business || !Object.hasOwn(business, target.credentialRef)) return;
            const name = business[target.credentialRef];
            const key = createHash('sha256').update(JSON.stringify([company.companyId, target.businessId,
              target.execution.deviceId, target.execution.instanceId, target.credentialRef])).digest('hex');
            const value = process.env['RAWDESK_CREDENTIAL_' + key];
            return name && value !== undefined ? { name, value } : undefined;
          },
          readPage: (_source, cursor, cwd, env) => read({ source: registration.source, cursor, cwd, env }),
          commit(method, run) {
            if (!active()) throw new Error('Company writer changed during source poll');
            const sourceId = registration.source.sourceId;
            const { result, version } = change(method, tx => ({ result: run(tx),
              version: tx.readRow({ domain: 'wakeups.source', id: sourceId })?.version }));
            if (version !== undefined) pendingSource.set(sourceId, { version, at: now() });
            return result;
          },
        }).finally(() => { if (active()) polling?.kick(); });
      },
      async dispatch(work, host) {
        if (active() && host.generation === observation?.generation) {
          for (const controls of liveControls.values()) controls.drive();
          drive(work, observation.commandVersions);
        }
      },
      report,
    });
  }
  function schedule() {
    if (!active()) return;
    const configured = db.prepare(`SELECT 1 FROM current_rows WHERE domain IN
      ('wakeups.schedule','wakeups.wait','wakeups.loop','wakeups.source','wakeups.occurrence')
      OR domain='occupancy.accountStatus' AND value_json->>'$.state' IN ('loginRequired','exhausted','cooldown') LIMIT 1`).get();
    if (configured) {
      if (!polling) polling = start();
      else polling.kick();
    } else drive(recoverWakeWork(db, now()));
  }
  function recover() {
    if (!active()) return;
    deps.recoverPlacement?.();
    for (const controls of liveControls.values()) controls.drive();
    schedule();
  }
  return { schedule, recover, close() { polling?.(); lifetime.abort(); } };
}
