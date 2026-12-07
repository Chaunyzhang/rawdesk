import { controlRoute, executeOnHost } from './host-control.js';
import { settleUnconfirmedAction, verifyApprovalLink } from './peer-approval.js';
import { launchRef } from './peer-placement.js';
import type { RoundRef } from '@rawdesk/contracts/driver';
import type { Launch } from './peer-placement.js';
import type { AuthenticatedRoundLink, SendEvidence } from '@rawdesk/contracts/harness';
import { takeNativePermissions, recordProviderReply } from './provider-requests.js';
import { versionSchedule } from './version-schedule.js';
import type { BoundaryIntent } from '@rawdesk/occupancy/session-handoff';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import type { WorldAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { SourceRegistration } from '@rawdesk/contracts/collaboration';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { recheckWait } from '@rawdesk/command-runtime/wait-commands';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile } from './account-config.js';
import { reconcileInterruptedOpens } from './round-admission.js';
import { roleAgent } from './role-agent.js';
import { broker, BrokerNotConnected } from './broker.js';
import { waitServices } from './world-commands.js';
import { executionConfig } from './round-config.js';
import type { LiveControl } from './round-control.js';
import { pollSource, recoverWakeWork, registeredSources, scanSchedules, startTriggerPolling } from './triggers.js';
import { finishWaitRounds, releaseWaitRounds } from './wait-boundary.js';
import type { MailIntent, WakeRequest } from './wake.js';

type Occurrence = Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>;
type Observation = { boundaries?: BoundaryIntent[]; ready: boolean; generation: string; commandVersions?: Record<string, number> };

export function mailSchedule(deps: {
  options: Start; world: WorldAddress; db: DatabaseSync; state: WriterState; commit: Commit;
  committed: Pick<BroadcastChannel, 'postMessage'>;
  reconcileRetired?(launch: Launch): Promise<void | 'retry'>; recoverPlacement?(): void; toolDescriptions?(): string;
  forget(roleId: string, launchId: string): void;
  liveControls: Map<string, LiveControl>; now?: () => number;
  wake(role: RoleAddress, unsent?: MailIntent, occurrence?: Occurrence): Promise<void | 'retry'>;
}) {
  const { db, state, options, world, liveControls, wake, commit, now = Date.now } = deps;
  const active = () => state.active && !state.closing && !state.relinquished;
  const report = (error: unknown, source?: string) => {
    if (active()) console.error('Wake scheduler', source ?? world.worldId, error);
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
  const read = <T>(fields: object) => broker<T>(options, { wakeHost: { world, ...fields } }, lifetime.signal);
  const versions = versionSchedule(db, change, read, deps.forget, deps.toolDescriptions ?? (() => ''), schedule);
  let observation: Observation | undefined;
  let polling: ReturnType<typeof startTriggerPolling> | undefined;
  const pendingPeers = new Set<string>();
  const reconciling = new Set<string>();
  const deferred = new Set<string>();
  let retryPeers: NodeJS.Timeout | undefined;
  function onPeer(role: RoleAddress) {
    const row = db.prepare("SELECT value_json->>'$.execution.deviceId' AS device, value_json->>'$.execution.instanceId' AS instance FROM current_rows WHERE domain='occupancy.current' AND id=?").get(role.roleId);
    return !!row?.device && (row.device !== world.deviceId || row.instance !== world.instanceId);
  }
  const pendingRemoteHandoff = db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.handoff'
    AND value_json->>'$.state'='pendingHandoff' AND (value_json->>'$.outgoing.execution.deviceId'<>?
    OR value_json->>'$.outgoing.execution.instanceId'<>?) LIMIT 1`);
  function retry(key?: string) {
    if (key) deferred.add(key);
    if (active() && !lifetime.signal.aborted && !retryPeers) retryPeers = setTimeout(() => {
      retryPeers = undefined;
      deferred.clear();
      if (pendingRemoteHandoff.get(world.deviceId, world.instanceId)) deps.recoverPlacement?.();
      schedule();
    }, 5000).unref();
  }
  function launch(role: RoleAddress, unsent?: MailIntent, occurrence?: Occurrence) {
    if (!onPeer(role)) {
      void wake(role, unsent, occurrence).catch(error => report(error, role.roleId));
      return;
    }
    const key = 'seat/' + role.roleId;
    if (pendingPeers.has(role.roleId) || deferred.has(key)) return;
    pendingPeers.add(role.roleId);
    void wake(role, unsent, occurrence).then(result => {
      if (result === 'retry') retry(key);
    }).catch(error => report(error, role.roleId)).finally(() => pendingPeers.delete(role.roleId));
  }
  function drive(work: ReturnType<typeof recoverWakeWork>, commands: Record<string, number> = {}) {
    if (!active()) return;
    const trigger = (id: string) => ({ id, nowMs: now(), ...(observation && { generation: observation.generation }), commandVersions: commands });
    for (const row of db.prepare(`SELECT c.id FROM current_rows c JOIN current_rows l ON l.domain='execution.remoteLaunch'
      AND l.id=c.value_json->>'$.attemptId' JOIN current_rows a ON a.domain='occupancy.attempt' AND a.id=l.id
      WHERE c.domain='occupancy.current' AND a.value_json->>'$.state' IN ('starting','needsReconciliation')
      AND NOT EXISTS (SELECT 1 FROM current_rows r WHERE r.domain='execution.peerReceipt' AND r.id=l.id)`).all())
      launch({ ...world, roleId: String(row.id) });
    if (deps.reconcileRetired) {
      const retired = db.prepare(`SELECT l.id, l.value_json FROM current_rows l JOIN current_rows a
        ON a.domain='occupancy.attempt' AND a.id=l.id WHERE l.domain='execution.remoteLaunch'
        AND a.value_json->>'$.state' IN ('starting','needsReconciliation')
        AND NOT EXISTS (SELECT 1 FROM current_rows c WHERE c.domain='occupancy.current' AND c.value_json->>'$.attemptId'=l.id)
        AND NOT EXISTS (SELECT 1 FROM current_rows r WHERE r.domain='execution.peerReceipt' AND r.id=l.id)`).all();
      for (const row of retired) {
        const id = String(row.id);
        const key = 'retired/' + id;
        if (reconciling.has(id) || deferred.has(key)) continue;
        reconciling.add(id);
        void deps.reconcileRetired(JSON.parse(String(row.value_json))).then(result => {
          if (result === 'retry') retry(key);
        }).catch(report).finally(() => reconciling.delete(id));
      }
    }
    for (const id of work.unsent) {
      const saved = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND id=?").get(id);
      if (!saved) continue;
      const intent = JSON.parse(String(saved.value_json)) as MailIntent;
      if (!intent.occurrence || onPeer(intent.round.role) || commands['driver.openRoundV2']) launch(intent.round.role, intent, intent.occurrence && trigger(intent.occurrence.occurrenceId));
    }
    for (const occurrence of work.occurrences) {
      if (!liveControls.has(occurrence.role.roleId) && (onPeer(occurrence.role) || commands['driver.openRoundV2'])) launch(occurrence.role, undefined, trigger(occurrence.occurrenceId));
    }
    for (const role of work.mail) {
      const control = liveControls.get(role.roleId);
      if (control) control.drive();
      else launch(role);
    }
  }
  let lastPeerScan: number | undefined;
  function driveWithoutLocalHost() {
    if (!active()) return;
    const time = now();
    const since = Math.min(lastPeerScan ?? time, time);
    lastPeerScan = time;
    const due = db.prepare(`SELECT value_json->>'$.role.roleId' AS role FROM current_rows WHERE domain='wakeups.schedule'
      AND value_json->>'$.active'=1 AND value_json->>'$.nextDueAtMs' <= ?`).all(time);
    if (due.some(r => onPeer({ ...world, roleId: String(r.role) })))
      change('wakeups.scanPeerSchedules', tx => scanSchedules(db, tx, time, since, randomUUID(), undefined, onPeer));
    drive(recoverWakeWork(db, time));
  }
  function start() {
    return startTriggerPolling({
      now,
      driveMail() {
        if (!active()) return;
        for (const controls of liveControls.values()) controls.drive();
        driveWithoutLocalHost();
      },
      async observeHost() {
        if (!active()) return { ready: false, generation: options.launch };
        try {
          const roles = db.prepare(`SELECT DISTINCT value_json->>'$.role.roleId' AS role FROM current_rows
            WHERE (domain='wakeups.loop' AND value_json->>'$.loop.active'=1) OR (domain='wakeups.wait' AND value_json->>'$.status'='pending')
            UNION SELECT value_json->>'$.round.role.roleId' FROM current_rows WHERE domain='wakeups.finishRound'
            AND value_json->>'$.disposition' IS NULL`).all().map(row => row.role).filter(Boolean);
          observation = await read<Observation>({ boundaryRoles: roles });
        } catch (error) {
          // An older holder can still deliver ordinary mail through its original transport.
          driveWithoutLocalHost();
          throw error;
        }
        return observation;
      },
      async scan(time, since) {
        lastPeerScan = time;
        if (active()) change('wakeups.scan', tx => {
          const id = randomUUID();
          scanSchedules(db, tx, time, since, id);
          const waits = waitServices(db, () => time);
          for (const row of pendingWaits.all()) recheckWait(tx, waits, String(row.id), id);
          finishWaitRounds(db, tx);
        });
        const versionDraining = versions.scan(observation?.boundaries ?? [], active, time);
        const draining = await releaseWaitRounds(db, change, { active, forget: deps.forget,
          release: (target, session) => read({ wait: { target, session } }) });
        const work = recoverWakeWork(db, time);
        const due = db.prepare(`SELECT min(value_json->>'$.nextDueAtMs') AS due FROM current_rows
          WHERE domain='wakeups.wait' AND value_json->>'$.status'='pending'`).get()?.due;
        if (typeof due === 'number') work.nextSchedule = Math.min(work.nextSchedule ?? due, due);
        const reset = db.prepare(`SELECT min(value_json->>'$.retryAtMs') AS at FROM current_rows
          WHERE domain='occupancy.accountStatus' AND value_json->>'$.state'='cooldown' AND value_json->>'$.retryAtMs'>?`).get(time)?.at;
        if (typeof reset === 'number') work.nextSchedule = Math.min(work.nextSchedule ?? reset, reset);
        if (draining || versionDraining) work.nextSchedule = Math.min(work.nextSchedule ?? Infinity, now() + 250);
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
            const scope = { scope: 'business' as const, worldId: world.worldId, businessId: target.businessId };
            const account = roleAgent(tx, registration.role, scope, local);
            if (account.source === 'explicit' && (account.account.registration.execution.deviceId !== target.execution.deviceId ||
                account.account.registration.execution.instanceId !== target.execution.instanceId)) return;
            const profile = account.source === 'explicit'
              ? explicitProfile(root, account.account, account.binding.selection, local) : account.source === 'legacy' ? account.config : undefined;
            const credentials = profile?.credentials;
            const business = credentials && Object.hasOwn(credentials, target.businessId) && credentials[target.businessId];
            if (!business || !Object.hasOwn(business, target.credentialRef)) return;
            const name = business[target.credentialRef];
            const key = createHash('sha256').update(JSON.stringify([world.worldId, target.businessId,
              target.execution.deviceId, target.execution.instanceId, target.credentialRef])).digest('hex');
            const value = process.env['RAWDESK_CREDENTIAL_' + key];
            return name && value !== undefined ? { name, value } : undefined;
          },
          readPage: (_source, cursor, cwd, env) => read({ source: registration.source, cursor, cwd, env }),
          commit(method, run) {
            if (!active()) throw new Error('World writer changed during source poll');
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
  let childExpiry: NodeJS.Timeout | undefined;
  let childDeadline: number | undefined;
  function childPermissions(attemptId?: string) {
    if (!attemptId) {
      clearTimeout(childExpiry);
      childDeadline = undefined;
    }
    let earliest: number | undefined;
    const callbacks = db.prepare(`SELECT p.value_json->>'$.actionId' AS action, a.value_json->'$.binding.round' AS round, h.value_json->'$.tree' AS tree, h.value_json->'$.link' AS link
      FROM current_rows p JOIN current_rows a ON a.domain='occupancy.attempt' AND a.id=p.value_json->>'$.attemptId'
      JOIN current_rows i ON i.domain='execution.mailIntent' AND i.id=a.id
      JOIN current_rows h ON h.domain='execution.hostCommands' AND h.id=i.value_json->>'$.tree.launchId'
      WHERE p.domain='execution.providerRequest' AND (? IS NULL OR a.id=?) AND json_type(p.value_json,'$.child')='object'
      AND (a.value_json->>'$.terminalSourceId' IS NOT NULL OR EXISTS (SELECT 1 FROM current_rows stop WHERE stop.domain='occupancy.interrupt' AND stop.id=a.id))
      AND p.value_json->>'$.actionId' IS NOT NULL
      AND p.value_json->>'$.closed' IS NULL AND (p.value_json->>'$.answer' IS NULL OR p.value_json->>'$.answer.receipt.state'='notSent')`);
    for (const row of callbacks.all(attemptId ?? null, attemptId ?? null)) {
      if (!row.link) continue;
      try {
        const round = JSON.parse(String(row.round)) as RoundRef, link = JSON.parse(String(row.link)) as AuthenticatedRoundLink;
        const batch = change('execution.takeChildPermissions', tx => {
          const original = tx.readRow(launchRef(round.attemptId))?.value as Launch | undefined;
          let remote;
          if (original) {
            try {
              remote = controlRoute(tx, round, JSON.parse(String(row.tree)));
              if (!remote) return;
              verifyApprovalLink(tx, original, remote, true);
            } catch { return; }
          }
          return { ...takeNativePermissions(db, tx, round, link, true, String(row.action)), remote };
        });
        if (!batch) continue;
        const { frames, deadline, remote } = batch;
        if (deadline !== undefined) earliest = Math.min(earliest ?? deadline, deadline);
        for (const frame of frames) {
          const receipt = (sent: SendEvidence) => {
            if (!active()) return;
            change('execution.childPermissionReceipt', tx => {
              recordProviderReply(tx, frame, sent);
              if (remote && frame.intent.kind === 'permissionReply' && frame.intent.decision === 'allow' &&
                  (sent.state === 'notSent' || sent.state === 'possiblySent'))
                settleUnconfirmedAction(tx, frame.intent.actionId, '原子代理权限答复的送达状态待核对。', sent.state === 'notSent');
            });
          };
          void broker<SendEvidence>(options, executeOnHost(frame, remote), lifetime.signal).then(receipt, error => {
            receipt({ state: error instanceof BrokerNotConnected ? 'notSent' : 'possiblySent', sourceRef: frame.header.requestId });
          }).catch(report);
        }
      } catch (error) { report(error, String(row.action)); }
    }
    if (earliest !== undefined && (childDeadline === undefined || earliest < childDeadline)) {
      clearTimeout(childExpiry);
      childDeadline = earliest;
      childExpiry = setTimeout(schedule, Math.max(0, earliest - now())).unref();
    }
  }
  function schedule(attemptId?: string) {
    if (!active()) return;
    if (pendingRemoteHandoff.get(world.deviceId, world.instanceId)) retry();
    childPermissions(attemptId);
    const configured = db.prepare(`SELECT 1 FROM current_rows WHERE domain IN
      ('wakeups.schedule','wakeups.wait','wakeups.loop','wakeups.source','wakeups.occurrence','occupancy.sessionHandoff')
      OR domain='execution.pendingAccountRecheck' AND value_json->>'$.pending'=1
      OR domain='occupancy.accountStatus' AND value_json->>'$.state' IN ('loginRequired','exhausted','cooldown') LIMIT 1`).get();
    if (configured) {
      if (!polling) polling = start();
      else polling.kick();
    } else drive(recoverWakeWork(db, now()));
  }
  function recover() {
    if (!active()) return;
    reconcileInterruptedOpens(db, change, options.launch);
    deps.recoverPlacement?.();
    for (const controls of liveControls.values()) controls.drive();
    schedule();
  }
  return { schedule, recover, close() { clearTimeout(retryPeers); clearTimeout(childExpiry); polling?.(); lifetime.abort(); } };
}
