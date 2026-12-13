import { switchAfterQuota } from './automatic-account-switch.js';
import { controlRoute, declineOnHost, executeOnHost } from './host-control.js';
import { adoptionOpening, confirmDecline, settleVendorTurn, takeDecline, type VendorTurnDecision } from './vendor-turn.js';
import { settleUnconfirmedAction, verifyApprovalLink } from './peer-approval.js';
import { launchRef } from './peer-placement.js';
import type { RoundRef } from '@rawdesk/contracts/driver';
import type { Launch } from './peer-placement.js';
import type { AuthenticatedRoundLink, SendEvidence } from '@rawdesk/contracts/harness';
import { takeNativePermissions, recordProviderReply } from './provider-requests.js';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import type { WorldAddress, RoleAddress } from '@rawdesk/contracts/base';
import { readExecutionScope } from '@rawdesk/contracts/base';
import { scopeCarriesCredentials } from '@rawdesk/organization/world';
import { scopedCredentialValue } from './peer-grants.js';
import type { SourceRegistration } from '@rawdesk/contracts/collaboration';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { recheckWaits } from '@rawdesk/command-runtime/wait-commands';
import type { Commit, WriterState } from '../runtime/writer-commands.js';
import type { Start } from '../runtime/writer-config.js';
import { explicitProfile } from './account-config.js';
import { consumeAwaitingPeerReceipt, consumeAwaitingRoleReceipt, reconcileInterruptedOpens } from './round-admission.js';
import { handOverOrphanedRounds, type ReleaseTreePort } from './hand-over.js';
import { roleAgent } from './role-agent.js';
import { broker, BrokerNotConnected } from './broker.js';
import { waitServices } from './world-commands.js';
import { pendingWaitScan } from './wait-scan.js';
import type { LiveControl } from './round-control.js';
import { pollSource, recoverWakeWork, registeredSources, scanSchedules, scheduledWakeWork, startTriggerPolling } from './triggers.js';
import { finishWaitRounds, releaseWaitRounds } from './wait-boundary.js';
import type { MailIntent, WakeRequest } from './wake.js';
import { fault } from '@rawdesk/diagnostics/log';
import { UnconfirmedOpenError } from './dispatch.js';
import { InvalidDriverReport } from './ingest.js';

type Occurrence = Omit<NonNullable<WakeRequest['occurrence']>, 'boundary'>;
type Observation = { ready: boolean; generation: string };

export function mailSchedule(deps: {
  options: Start; world: WorldAddress; db: DatabaseSync; state: WriterState; commit: Commit;
  committed: Pick<BroadcastChannel, 'postMessage'>;
  reconcileRetired?(launch: Launch): Promise<void | 'retry'>; recoverPlacement?(nowMs: number): number | undefined;
  forget(roleId: string, launchId: string): void;
  liveControls: Map<string, LiveControl>; now?: () => number;
  releaseTree?: ReleaseTreePort;
  wake(role: RoleAddress, unsent?: MailIntent, occurrence?: Occurrence): Promise<void | 'retry'>;
}) {
  const { db, state, options, world, liveControls, wake, commit, now = Date.now } = deps;
  const active = () => state.active && !state.closing && !state.relinquished;
  const report = (error: unknown, source?: string) => {
    // A round the driver could not open is the Agent's side, already recorded on the attempt; it is not an engine fault.
    const vendor = error instanceof UnconfirmedOpenError || error instanceof InvalidDriverReport;
    if (active()) fault(error, { segment: 'wake-scheduler', ...(source && { callId: source }), ...(vendor && { category: 'vendor' as const }) });
  };
  const scanWaits = pendingWaitScan(db);
  const waits = waitServices(db, now);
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
  let observation: Observation | undefined;
  let polling: ReturnType<typeof startTriggerPolling> | undefined;
  const pendingPeers = new Set<string>();
  const reconciling = new Set<string>();
  const deferred = new Set<string>();
  const deferredReceipts = new Map<string, { roleId?: string; attemptId: string }>();
  let retryPeers: NodeJS.Timeout | undefined;
  const currentSeatAttempt = db.prepare("SELECT value_json->>'$.attemptId' AS attemptId, json_extract(value_json, '$.occupancyGeneration') AS generation FROM current_rows WHERE domain='occupancy.current' AND id=?");
  const unreceiptedSeatAttempt = db.prepare(`SELECT 1 FROM current_rows c
    JOIN current_rows l ON l.domain='execution.remoteLaunch' AND l.id=c.value_json->>'$.attemptId'
    JOIN current_rows a ON a.domain='occupancy.attempt' AND a.id=l.id
    WHERE c.domain='occupancy.current' AND c.id=? AND a.id=?
      AND a.value_json->>'$.state' IN ('starting','needsReconciliation')
      AND NOT EXISTS (SELECT 1 FROM current_rows r WHERE r.domain='execution.peerReceipt' AND r.id=a.id)`);
  const unreceiptedRetiredAttempt = db.prepare(`SELECT 1 FROM current_rows l
    JOIN current_rows a ON a.domain='occupancy.attempt' AND a.id=l.id
    WHERE l.domain='execution.remoteLaunch' AND l.id=?
      AND a.value_json->>'$.state' IN ('starting','needsReconciliation')
      AND NOT EXISTS (SELECT 1 FROM current_rows c WHERE c.domain='occupancy.current' AND c.value_json->>'$.attemptId'=l.id)
      AND NOT EXISTS (SELECT 1 FROM current_rows r WHERE r.domain='execution.peerReceipt' AND r.id=l.id)`);
  function clearIdleRetry() {
    if (deferred.size === 0 && retryPeers && !pendingRemoteHandoff.get(world.deviceId, world.instanceId)) {
      clearTimeout(retryPeers);
      retryPeers = undefined;
    }
  }
  function releaseSettledReceipts() {
    for (const [key, entry] of deferredReceipts) {
      const stillPending = entry.roleId
        ? unreceiptedSeatAttempt.get(entry.roleId, entry.attemptId)
        : unreceiptedRetiredAttempt.get(entry.attemptId);
      if (!stillPending) {
        deferredReceipts.delete(key);
        deferred.delete(key);
      }
    }
    clearIdleRetry();
  }
  function settlePeerAttempt(key: string, result: void | 'retry', attemptId: string | undefined,
    awaiting: boolean, stillPending: () => unknown, roleId?: string) {
    if (result === 'retry') {
      if (awaiting && attemptId && !stillPending()) {
        deferredReceipts.delete(key);
        deferred.delete(key);
        clearIdleRetry();
        return false;
      }
      retry(key, awaiting && attemptId ? { ...(roleId !== undefined && { roleId }), attemptId } : undefined);
      return true;
    }
    deferredReceipts.delete(key);
    clearIdleRetry();
    return false;
  }
  function onPeer(role: RoleAddress) {
    const row = db.prepare("SELECT value_json->>'$.execution.deviceId' AS device, value_json->>'$.execution.instanceId' AS instance FROM current_rows WHERE domain='occupancy.current' AND id=?").get(role.roleId);
    return !!row?.device && (row.device !== world.deviceId || row.instance !== world.instanceId);
  }
  const waitingSummaries = db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.summary' AND value_json->>'$.phase'='waiting'");
  const summaries = db.prepare("SELECT 1 FROM current_rows WHERE domain='occupancy.summary' LIMIT 1");
  const pendingRemoteHandoff = db.prepare(`SELECT 1 FROM current_rows WHERE domain='occupancy.handoff'
    AND value_json->>'$.state'='pendingHandoff' AND (value_json->>'$.outgoing.execution.deviceId'<>?
    OR value_json->>'$.outgoing.execution.instanceId'<>?) LIMIT 1`);
  function retry(key?: string, awaitingReceipt?: { roleId?: string; attemptId: string }) {
    if (key) {
      deferred.add(key);
      if (awaitingReceipt) deferredReceipts.set(key, awaitingReceipt);
      else deferredReceipts.delete(key);
    }
    if (active() && !lifetime.signal.aborted && !retryPeers) retryPeers = setTimeout(() => {
      retryPeers = undefined;
      deferred.clear();
      deferredReceipts.clear();
      if (pendingRemoteHandoff.get(world.deviceId, world.instanceId)) deps.recoverPlacement?.(now());
      schedule();
    }, 5000).unref();
  }
  // A summary wake that found no session to write in has failed its handoff on the spot; the next pass closes it at once.
  // A received reply waits for its target check instead, which resumes the handoff itself.
  const settledSummary = db.prepare("SELECT 1 FROM current_rows WHERE domain='occupancy.summary' AND id=? AND value_json->'$.outcome.reason' IS NOT NULL");
  const settled = (role: RoleAddress) => { if (settledSummary.get(role.roleId)) setImmediate(schedule); };
  const seatAttempt = (roleId: string) => {
    const row = currentSeatAttempt.get(roleId);
    return {
      attemptId: typeof row?.attemptId === 'string' ? row.attemptId : undefined,
      generation: typeof row?.generation === 'number' ? row.generation : undefined,
    };
  };
  const pendingSwitch = db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.pendingAccountSwitch' AND id=?");
  const switches = db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.pendingAccountSwitch' LIMIT 1");
  let switching = false;
  let retrySwitch: NodeJS.Timeout | undefined;
  function runSwitches() {
    if (switching || !switches.get()) return;
    switching = true;
    clearTimeout(retrySwitch);
    void switchAfterQuota(options, db, change, active, now()).then(waiting => {
      if (!active()) return;
      if (waiting) retrySwitch = setTimeout(schedule, 500).unref();
      else setImmediate(schedule);
    }, error => {
      report(error, 'account-switch');
      if (active()) retrySwitch = setTimeout(schedule, 1000).unref();
    }).finally(() => { switching = false; });
  }
  function launch(role: RoleAddress, unsent?: MailIntent, occurrence?: Occurrence) {
    if (pendingSwitch.get(role.roleId)) return;
    if (!onPeer(role)) {
      void wake(role, unsent, occurrence).then(() => settled(role)).catch(error => report(error, role.roleId));
      return;
    }
    const key = 'seat/' + role.roleId;
    if (pendingPeers.has(role.roleId) || deferred.has(key)) return;
    pendingPeers.add(role.roleId);
    const before = seatAttempt(role.roleId);
    consumeAwaitingPeerReceipt(db, before.attemptId);
    consumeAwaitingRoleReceipt(db, role.roleId, before.generation);
    void wake(role, unsent, occurrence).then(result => {
      const current = seatAttempt(role.roleId);
      const recordedId = consumeAwaitingRoleReceipt(db, role.roleId, before.generation);
      const attemptId = recordedId ?? current.attemptId;
      const awaiting = consumeAwaitingPeerReceipt(db, attemptId) || !!recordedId;
      const superseded = before.generation !== undefined && current.generation !== undefined && current.generation !== before.generation;
      if (result === 'retry' && superseded) {
        deferredReceipts.delete(key);
        deferred.delete(key);
        clearIdleRetry();
        setImmediate(schedule);
        settled(role);
        return;
      }
      if (!settlePeerAttempt(key, result, attemptId, awaiting, () => unreceiptedSeatAttempt.get(role.roleId, attemptId!), role.roleId)) {
        if (result === 'retry') setImmediate(schedule);
        settled(role);
      }
    }).catch(error => report(error, role.roleId)).finally(() => pendingPeers.delete(role.roleId));
  }
  // The turn each role is adopting while its round W has not opened yet, and turns whose decline is on its way to the host.
  const adopting = new Map<string, string>();
  const declining = new Set<string>();
  // A local wake on a hot tree settles only when the next round reuses the tree, so the database says when W left its open.
  function clearAdopted() {
    for (const [roleId, vendorTurnId] of adopting) if (!adoptionOpening(db, vendorTurnId)) adopting.delete(roleId);
  }
  function sendDecline(vendorTurnId: string) {
    if (declining.has(vendorTurnId)) return;
    declining.add(vendorTurnId);
    let frame;
    try { frame = change('execution.declineVendorTurn', tx => takeDecline(tx, vendorTurnId, options.launch)); }
    catch (error) { declining.delete(vendorTurnId); report(error, vendorTurnId); return; }
    if (!frame) { declining.delete(vendorTurnId); return; }
    // Only the host's answer marks the decline delivered. Unsent, it goes again when the host announces the turn anew.
    void broker<{ notSent?: true }>(options, declineOnHost(frame), lifetime.signal)
      .then(answer => { if (!answer?.notSent) change('execution.declineDelivered', tx => confirmDecline(tx, frame)); })
      .catch(error => { if (!(error instanceof BrokerNotConnected)) report(error, vendorTurnId); })
      .finally(() => declining.delete(vendorTurnId));
  }
  // A held turn goes before the role's mail, occurrences and summary in the same pass. Its role takes no other open
  // until the adoption commits; mail that arrives meanwhile goes into the adopted round once it opens.
  function driveVendorTurns(ids: readonly string[]) {
    const held = new Set<string>();
    for (const id of ids) {
      let decision: VendorTurnDecision;
      try { decision = change('execution.settleVendorTurn', tx => settleVendorTurn(tx, id)); }
      catch (error) { report(error, id); continue; }
      if (decision.kind === 'decline') sendDecline(id);
      if (decision.kind !== 'adopt') continue;
      const { role } = decision;
      held.add(role.roleId);
      if (liveControls.has(role.roleId) || adopting.has(role.roleId)) continue;
      adopting.set(role.roleId, id);
      // A wake that returns without opening W frees the role here. One that opened W was freed by clearAdopted already.
      // A failed one frees it for the next schedule, not at once.
      const release = (again: boolean) => {
        if (adopting.get(role.roleId) !== id) return;
        adopting.delete(role.roleId);
        if (again) setImmediate(schedule);
      };
      void wake(role).then(() => { settled(role); release(true); }, error => { report(error, role.roleId); release(false); });
    }
    return held;
  }
  function drive(work: Parameters<Parameters<typeof startTriggerPolling>[0]['dispatch']>[0], localOccurrences = false) {
    if (!active()) return;
    clearAdopted();
    const held = driveVendorTurns(work.vendorTurns ?? []);
    const free = (roleId: string) => !held.has(roleId) && !(adopting.has(roleId) && !liveControls.has(roleId));
    const trigger = (id: string) => ({ id, nowMs: now(), ...(observation && { generation: observation.generation }) });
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
        const launch = JSON.parse(String(row.value_json)) as Launch;
        const id = String(row.id);
        const key = 'retired/' + id;
        if (reconciling.has(id) || deferred.has(key)) continue;
        reconciling.add(id);
        consumeAwaitingPeerReceipt(db, id);
        void deps.reconcileRetired(launch).then(result => {
          const awaiting = consumeAwaitingPeerReceipt(db, id);
          const { role, occupancyGeneration } = launch.permit.binding.round;
          if (!pendingPeers.has(role.roleId)) consumeAwaitingRoleReceipt(db, role.roleId, occupancyGeneration);
          settlePeerAttempt(key, result, id, awaiting, () => unreceiptedRetiredAttempt.get(id));
        }).catch(report).finally(() => reconciling.delete(id));
      }
    }
    for (const id of work.unsent) {
      const saved = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND id=?").get(id);
      if (!saved) continue;
      const intent = JSON.parse(String(saved.value_json)) as MailIntent;
      // A recorded adoption that never left is sent as recorded: the intent carries its turn.
      if (intent.vendorTurn) held.add(intent.round.role.roleId);
      if (!intent.occurrence || onPeer(intent.round.role) || localOccurrences) launch(intent.round.role, intent, intent.occurrence && trigger(intent.occurrence.occurrenceId));
    }
    for (const occurrence of work.occurrences) {
      if (!liveControls.has(occurrence.role.roleId) && free(occurrence.role.roleId) && (onPeer(occurrence.role) || localOccurrences)) launch(occurrence.role, undefined, trigger(occurrence.occurrenceId));
    }
    for (const role of work.mail) {
      const control = liveControls.get(role.roleId);
      if (control) control.drive();
      else if (free(role.roleId)) launch(role);
    }
    // A summary handoff opens its round in the original session once that seat has no live round.
    for (const row of waitingSummaries.all()) if (!liveControls.has(String(row.id)) && free(String(row.id))) launch({ ...world, roleId: String(row.id) });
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
        observation = await read<Observation>({});
        return observation;
      },
      async scan(time, since) {
        lastPeerScan = time;
        if (active()) scanWaits(time, pending => change('wakeups.scan', tx => {
          const id = randomUUID();
          scanSchedules(db, tx, time, since, id);
          if (pending.size) recheckWaits(tx, { ...waits, now: () => time }, pending, id);
          finishWaitRounds(db, tx);
        }));
        const draining = await releaseWaitRounds(db, change, { active, forget: deps.forget,
          release: (target, session) => read({ wait: { target, session } }) });
        const work = scheduledWakeWork(db, time);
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
            const scope = readExecutionScope(world.worldId, target);
            if (!scopeCarriesCredentials(tx, scope)) return;
            const account = roleAgent(tx, registration.role, scope);
            if (account.source === 'explicit' && (account.account.registration.execution.deviceId !== target.execution.deviceId ||
                account.account.registration.execution.instanceId !== target.execution.instanceId)) return;
            const profile = account.source === 'explicit'
              ? explicitProfile(root, account.account, account.binding.selection) : undefined;
            const credentials = profile?.credentials;
            const scopeKey = scope.scope === 'world' ? 'world' : scope.scopeId;
            const scopedCreds = credentials && Object.hasOwn(credentials, scopeKey) && credentials[scopeKey];
            if (!scopedCreds || !Object.hasOwn(scopedCreds, target.credentialRef)) return;
            const name = scopedCreds[target.credentialRef];
            const value = scopedCredentialValue(tx, target);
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
          drive(work, observation.ready);
        }
      },
      report,
    });
  }
  let childExpiry: NodeJS.Timeout | undefined, summaryExpiry: NodeJS.Timeout | undefined;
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
      WHERE p.domain='execution.providerRequest' AND (? IS NULL OR a.id=?) AND (json_type(p.value_json,'$.child')='object' OR json_type(p.value_json,'$.selfWake')='true')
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
    if (earliest !== undefined && earliest < Number.MAX_SAFE_INTEGER && (childDeadline === undefined || earliest < childDeadline)) {
      clearTimeout(childExpiry);
      childDeadline = earliest;
      childExpiry = setTimeout(schedule, Math.min(2_147_483_647, Math.max(0, earliest - now()))).unref();
    }
  }
  const handOverDeps = { db, options, state, commit: change, schedule, releaseTree: deps.releaseTree };
  function schedule(attemptId?: string) {
    if (!active()) return;
    runSwitches();
    void handOverOrphanedRounds(handOverDeps).catch(error => report(error, 'handOverRetry'));
    releaseSettledReceipts();
    if (pendingRemoteHandoff.get(world.deviceId, world.instanceId)) retry();
    // Summary handoffs advance on each schedule and at their next deadline, including deadlines restored after a restart.
    if (summaries.get()) {
      const time = now(), next = deps.recoverPlacement?.(time);
      clearTimeout(summaryExpiry);
      if (next !== undefined) summaryExpiry = setTimeout(schedule, Math.max(0, next - time)).unref();
    }
    childPermissions(attemptId);
    const configured = db.prepare(`SELECT 1 FROM current_rows WHERE domain IN
      ('wakeups.schedule','wakeups.wait','wakeups.loop','wakeups.source','wakeups.occurrence','execution.dispatchRetry')
      OR domain='execution.unsentStreak' AND json_extract(value_json, '$.nextRetryAtMs') IS NOT NULL LIMIT 1`).get();
    if (configured) {
      if (!polling) polling = start();
      else polling.kick();
    } else drive(recoverWakeWork(db, now()));
  }
  function recover() {
    if (!active()) return;
    reconcileInterruptedOpens(db, change, options.launch);
    void handOverOrphanedRounds(handOverDeps).catch(error => report(error, 'handOverRecover'));
    deps.recoverPlacement?.(now());
    for (const controls of liveControls.values()) controls.drive();
    schedule();
  }
  return { schedule, recover, close() { clearTimeout(retrySwitch); clearTimeout(retryPeers); clearTimeout(childExpiry); clearTimeout(summaryExpiry); polling?.(); lifetime.abort(); } };
}
