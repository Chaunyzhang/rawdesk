import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { type WorldAddress, type InstanceAddress, type RoleAddress, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { LoopRegistration, ScheduleRegistration, SourceRegistration, WaitRegistration, WakeOccurrence, WakeStatus } from '@rawdesk/contracts/collaboration';
import type { RoundRef } from '@rawdesk/contracts/round';
import { assertSelectableExecutionScope, workDirectory, workScope } from '@rawdesk/command-runtime/assignment-commands';
import { commitSourcePage, type CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import { RowVersionConflict, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { readyWaitOccurrence } from '@rawdesk/command-runtime/wait-commands';
import { sameWorld } from '@rawdesk/conversations/members';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { dispatchStatus, occupancyOf } from '@rawdesk/occupancy/close-worker';
import { hasRole, isClosedWorker } from '@rawdesk/organization/workers';
import type { CredentialScope } from '@rawdesk/privacy/grant';
import { sourceCredentials } from '@rawdesk/privacy/source-credentials';
import type { WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import { readLocalSource } from '@rawdesk/system-integrations/sources/local-command';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import { advanceSchedule, scheduleRef, scheduleTimes, type ExpandRecurrence } from '@rawdesk/wakeups/schedules';
import { loopOccurrence, loopRef, observedSource, sourceRef } from '@rawdesk/wakeups/sources';
import type { Commit } from '../runtime/writer-commands.js';
import { vendorTurnWork } from './vendor-turn.js';

type Registration = ScheduleRegistration | SourceRegistration | LoopRegistration;
type TriggerCommand = CollaborationRequest<'wakeups.schedule' | 'wakeups.subscribeSource' | 'wakeups.setLoop' | 'wakeups.remove' | 'wakeups.update'>;

function configuration(request: TriggerCommand) {
  const { method, params } = request;
  switch (method) {
    case 'wakeups.schedule': return { ref: scheduleRef(params.ruleId), data: { rule: params, active: true } };
    case 'wakeups.subscribeSource': return { ref: sourceRef(params.sourceId), data: { source: params, active: true } };
    case 'wakeups.setLoop': return { ref: loopRef(params.loopId), data: { loop: params } };
    case 'wakeups.update':
      if (params.kind === 'schedule') return { ref: scheduleRef(params.rule.ruleId), data: { rule: params.rule, active: params.active } };
      if (params.kind === 'source') return { ref: sourceRef(params.source.sourceId), data: { source: params.source, active: params.active } };
      return { ref: loopRef(params.loop.loopId), data: { loop: params.loop } };
    case 'wakeups.remove':
      if (params.ruleId) return { ref: scheduleRef(params.ruleId) };
      if (params.sourceId) return { ref: sourceRef(params.sourceId) };
      return { ref: loopRef(params.loopId!) };
  }
}

export function triggerHandlers(now: () => number, expand?: ExpandRecurrence) {
  const handler: CommandHandler<Registration> = {
    versionedRow: command => configuration(command as TriggerCommand).ref,
    decide(tx, command, caller) {
      const request = command as TriggerCommand;
      const { target: role, commandId } = request;
      const fail = (code: 'ACCESS_DENIED' | 'INVALID_ARGUMENT' | 'WRITE_CONFLICT', location: string) => ({
        commandId, status: 'failed' as const, error: { code, location, correlationId: commandId,
          retry: code === 'ACCESS_DENIED' ? 'none' as const : code === 'INVALID_ARGUMENT' ? 'correctInput' as const : 'reconcileFirst' as const },
      });
      if (!sameWorld(tx.world, role) ||
          (caller.principal === 'role' && !hasRole(tx, { ...tx.world, roleId: caller.subjectId })))
        return fail('ACCESS_DENIED', 'target.roleId');
      if (!hasRole(tx, role)) return fail('INVALID_ARGUMENT', 'target.roleId');

      const { ref, data } = configuration(request);
      const row = tx.readRow(ref);
      const prior = row?.value as Registration | undefined;
      const version = row?.version ?? 0;
      if (prior && !isDeepStrictEqual(prior.role, role)) return fail('WRITE_CONFLICT', 'target.roleId');
      const editing = request.method === 'wakeups.update' || request.method === 'wakeups.remove';
      if (editing && !prior) return fail('WRITE_CONFLICT', 'expectedVersion');
      if (command.expectedVersion !== undefined) {
        if (command.expectedVersion !== version) return fail('WRITE_CONFLICT', 'expectedVersion');
      } else if (prior && request.method !== 'wakeups.setLoop') return fail('WRITE_CONFLICT', 'params');

      let result: Registration;
      const meta = { role, version: version + 1 };
      try {
        if (data && 'rule' in data && data.rule) {
          assertSelectableExecutionScope(tx, workScope(tx, data.rule.scope));
          const seatScope = seatExecutionScope(tx, role);
          workDirectory(tx, seatScope, role);
          const normalized = { ...data, rule: { ...data.rule, scope: seatScope } };
          const next = scheduleTimes(normalized.rule, prior ? now() : 0, expand).next().value;
          result = { ...meta, ...normalized, ...(normalized.active && next && { nextDueAtMs: next.dueAtMs }) };
        } else if (data && 'source' in data && data.source) {
          assertSelectableExecutionScope(tx, workScope(tx, data.source.scope));
          const seatScope = seatExecutionScope(tx, role);
          workDirectory(tx, seatScope, role, data.source.workspace);
          result = { ...meta, ...data, source: { ...data.source, scope: seatScope }, cursor: prior && 'cursor' in prior ? prior.cursor : null };
        } else if (data && 'loop' in data && data.loop) {
          assertSelectableExecutionScope(tx, workScope(tx, data.loop.scope));
          const seatScope = seatExecutionScope(tx, role);
          workDirectory(tx, seatScope, role);
          result = { ...meta, loop: { ...data.loop, scope: seatScope } };
        } else if (prior && 'loop' in prior) {
          result = { ...meta, loop: { ...prior.loop, active: false } };
        } else if (prior && 'source' in prior) {
          result = { ...prior, ...meta, active: false };
        } else if (prior && 'rule' in prior) {
          const { nextDueAtMs: _due, ...rest } = prior;
          result = { ...rest, ...meta, active: false };
        } else return fail('WRITE_CONFLICT', 'params');
      } catch (error) {
        if (error instanceof RangeError) return fail('INVALID_ARGUMENT', 'params.rule');
        if ((error as { code?: string }).code === 'INVALID_ARGUMENT')
          return fail('INVALID_ARGUMENT', (error as { location: string }).location);
        throw error;
      }
      return { status: 'applied', result, changes: { rows: [{ ref, expectedVersion: version, next: { version: meta.version, value: result } }] } };
    },
  };
  return {
    'wakeups.schedule': handler, 'wakeups.subscribeSource': handler, 'wakeups.setLoop': handler,
    'wakeups.remove': handler, 'wakeups.update': handler,
  };
}

export function scanSchedules(db: DatabaseSync, tx: WriteTransaction, nowMs: number, onTimeSinceMs: number,
  commandId: string, expand?: ExpandRecurrence, includeRole?: (role: RoleAddress) => boolean) {
  const due = db.prepare(`SELECT value_json FROM current_rows WHERE domain='wakeups.schedule'
    AND value_json ->> '$.active'=1 AND value_json ->> '$.nextDueAtMs' <= ?
    ORDER BY value_json ->> '$.nextDueAtMs', id`).all(nowMs);
  for (const row of due) {
    const registration = JSON.parse(String(row.value_json)) as ScheduleRegistration;
    if (includeRole && !includeRole(registration.role)) continue;
    const progress = advanceSchedule(registration, nowMs, onTimeSinceMs, { commandId, commitSequence: tx.commitSequence }, expand);
    if (!progress) continue;
    tx.apply({ rows: [{ ref: scheduleRef(registration.rule.ruleId), expectedVersion: registration.version,
      next: { version: registration.version, value: progress.registration } }] });
    for (const changes of progress.occurrences) {
      if (!tx.readRow(changes.rows[0]!.ref)) tx.apply(changes);
    }
  }
}

// This runs after terminal ingestion wrote the authenticated source, in the
// same transaction. A loop enabled after that terminal cannot use it.
export function recordTerminalLoops(db: DatabaseSync, tx: WriteTransaction, role: RoleAddress) {
  const { attempt } = occupancyOf(tx, role);
  if (!attempt?.terminalSourceId || !isDeepStrictEqual(attempt.binding.round.role, role)) return;
  const { attemptId } = attempt.binding.round;
  const sourceId = JSON.stringify([attemptId, 'result', attempt.terminalSourceId, null]);
  const terminal = tx.readRow({ domain: 'execution.finalEvidence', id: sourceId })?.value;
  const workspace = tx.readRow({ domain: 'execution.mailIntent', id: attemptId })?.value.workspace as WorkspaceRef | undefined;
  if (!workspace || typeof terminal?.occurredAtMs !== 'number' || typeof terminal.commandId !== 'string') return;
  const loops = db.prepare(`SELECT l.value_json FROM current_rows l JOIN current_rows e
    ON e.domain='execution.finalEvidence' AND e.id=? AND l.commit_sequence < e.commit_sequence
    WHERE l.domain='wakeups.loop' AND l.value_json ->> '$.loop.active'=1 AND l.value_json ->> '$.role.roleId'=?`).all(sourceId, role.roleId);
  for (const row of loops) {
    const registration = JSON.parse(String(row.value_json)) as LoopRegistration;
    if (!isDeepStrictEqual(registration.role, role)) continue;
    const changes = loopOccurrence(registration, { attemptId, terminalSourceId: attempt.terminalSourceId, role,
      occurredAt: terminal.occurredAtMs, workspace }, { commandId: terminal.commandId, commitSequence: tx.commitSequence });
    if (!tx.readRow(changes.rows[0]!.ref)) tx.apply(changes);
  }
}

function sourceConfiguration(reader: TransactionReader, registration: SourceRegistration) {
  if (!hasRole(reader, registration.role)) throw new RowVersionConflict('target.roleId');
  const { source } = registration;
  const scope = seatExecutionScope(reader, registration.role);
  workDirectory(reader, scope, registration.role, source.workspace);
  return scope;
}

export function registeredSources(db: DatabaseSync): SourceRegistration[] {
  return db.prepare(`SELECT value_json FROM current_rows WHERE domain='wakeups.source'
    AND value_json ->> '$.active'=1 ORDER BY id`).all().map(row => JSON.parse(String(row.value_json)));
}

// Call from the source executor, outside the world writer thread.
export async function pollSource(registration: SourceRegistration, commandId: string, ports: {
  readPage?: typeof readLocalSource;
  commit: Commit;
  execution: InstanceAddress;
  resolveWorkspace(ref: WorkspaceRef): Promise<{ cwd: string }>;
  resolveCredential(target: CredentialScope, reader: TransactionReader): { name: string; value: string } | undefined;
  environment: NodeJS.ProcessEnv;
} & ({ read(): Promise<TransactionReader> } | { inspect<T>(project: (tx: TransactionReader) => T): T })) {
  const { role, source } = registration;
  if (!registration.active || source.workspace.ownerDeviceId !== ports.execution.deviceId) return;
  const observed = observedSource(registration);
  const ref = sourceRef(source.sourceId);
  const currentScope = (reader: TransactionReader) => isDeepStrictEqual(reader.readRow(ref)?.value, registration)
    ? sourceConfiguration(reader, registration) : undefined;
  const inspect = async <T>(project: (tx: TransactionReader) => T) =>
    'inspect' in ports ? ports.inspect(project) : project(await ports.read());
  if (!await inspect(currentScope)) return;
  const { cwd } = await ports.resolveWorkspace(source.workspace);
  // Only executable lookup, the Windows system directory and explicitly granted
  // business credentials cross into this process.
  const { PATH, SystemRoot } = ports.environment;
  const env: NodeJS.ProcessEnv = { PATH, SystemRoot };
  const used = await inspect(reader => {
    const scope = currentScope(reader);
    if (!scope) return;
    return sourceCredentials(reader, role, scope, ports.execution, source.credentialRefs).filter(({ target }) => {
      const credential = ports.resolveCredential(target, reader);
      if (!credential) return false;
      Object.defineProperty(env, credential.name, { value: credential.value, enumerable: true, configurable: true, writable: true });
      return true;
    });
  });
  if (!used) return;
  const page = await (ports.readPage ?? readLocalSource)(source, observed.cursor, cwd, env);
  return ports.commit('wakeups.sourcePage', tx => {
    if (!isDeepStrictEqual(tx.readRow(ref)?.value, registration)) throw new RowVersionConflict('wakeups.source');
    const scope = sourceConfiguration(tx, registration);
    const stillGranted = sourceCredentials(tx, role, scope, ports.execution, source.credentialRefs);
    if (used.some(grant => !stillGranted.some(current => isDeepStrictEqual(current, grant)))) throw new RowVersionConflict('privacy.grant');
    return commitSourcePage(tx, observed, page, commandId);
  });
}

export type SafeBoundary = (round: RoundRef) => boolean;

// Use immutable occurrence receipts for ordering. Reserving or returning an
// occurrence updates its row's commit sequence without creating a new event.
const currentOccurrence = `CASE o.value_json ->> '$.kind'
  WHEN 'schedule' THEN EXISTS (
    SELECT 1 FROM current_rows s WHERE s.domain='wakeups.schedule' AND s.id=o.value_json ->> '$.ruleId'
      AND s.value_json ->> '$.active'=1 AND s.version=o.value_json ->> '$.ruleVersion')
  WHEN 'loop' THEN EXISTS (
    SELECT 1 FROM current_rows l WHERE l.domain='wakeups.loop' AND l.id=o.value_json ->> '$.loopId'
      AND l.value_json ->> '$.loop.active'=1
      AND l.value_json ->> '$.loop.scope.scope'=o.value_json ->> '$.scope.scope'
      AND l.value_json ->> '$.loop.scope.worldId'=o.value_json ->> '$.scope.worldId'
      AND l.value_json ->> '$.loop.scope.scopeId' IS o.value_json ->> '$.scope.scopeId'
      AND l.commit_sequence < o.value_json ->> '$.receipt.commitSequence')
    AND NOT EXISTS (
      SELECT 1 FROM current_rows newer WHERE newer.domain='wakeups.occurrence'
        AND newer.value_json ->> '$.kind'='loop' AND newer.value_json ->> '$.loopId'=o.value_json ->> '$.loopId'
        AND newer.value_json ->> '$.receipt.commitSequence' > o.value_json ->> '$.receipt.commitSequence')
  ELSE 1 END`;

export function occurrenceReady(db: DatabaseSync, tx: TransactionReader, occurrence: WakeOccurrence, boundary: SafeBoundary) {
  if (occurrence.status !== 'pending' || isClosedWorker(tx, occurrence.role)) return false;
  if (occurrence.kind === 'wait') return !!readyWaitOccurrence(tx, occurrence.occurrenceId, boundary);
  if (occurrence.kind === 'schedule' || occurrence.kind === 'loop') {
    if (!db.prepare(`SELECT 1 FROM current_rows o WHERE o.domain='wakeups.occurrence' AND o.id=?
      AND ${currentOccurrence}`).get(occurrence.occurrenceId)) return false;
  }
  if (occurrence.kind === 'loop') {
    const terminal = tx.readRow({ domain: 'occupancy.attempt', id: occurrence.terminalAttemptId! })?.value as
      ReturnType<typeof occupancyOf>['attempt'];
    return !!terminal?.terminalSourceId && boundary(terminal.binding.round);
  }
  return true;
}

const activeWorkerSql = (roleIdExpr: string) => `NOT EXISTS (
  SELECT 1 FROM current_rows w WHERE w.domain='organization.worker' AND w.id=${roleIdExpr}
    AND w.value_json ->> '$.archived'=1)`;

export function recoverWakeWork(db: DatabaseSync, nowMs: number) {
  const rawOccurrences: WakeOccurrence[] = db.prepare(`SELECT value_json FROM current_rows o WHERE domain='wakeups.occurrence'
    AND value_json ->> '$.status'='pending' AND value_json ->> '$.dueAtMs' <= ? AND value_json ->> '$.round' IS NULL
    AND ${currentOccurrence} AND ${activeWorkerSql("o.value_json ->> '$.role.roleId'")}
    ORDER BY value_json ->> '$.dueAtMs', id`).all(nowMs).map(row => JSON.parse(String(row.value_json)));
  const rawMail = db.prepare(`SELECT value_json -> '$.recipient' AS role, commit_sequence AS seq FROM current_rows
    WHERE domain='wakeups.mail' AND value_json ->> '$.status'='pending' ORDER BY id`).all()
    .map(row => ({ role: JSON.parse(String(row.role)) as RoleAddress, seq: Number(row.seq) }));
  const unsent = db.prepare(`SELECT a.id AS id FROM current_rows a CROSS JOIN outbox action
    ON CAST(action.payload_json ->> '$.attemptId' AS TEXT)=a.id
    WHERE a.domain='occupancy.attempt'
      AND a.value_json ->> '$.state'='starting' AND a.value_json ->> '$.inputState'='intentRecorded'
      AND action.kind IN ('execution.openRound', 'execution.openOccurrence')
      AND ${activeWorkerSql("a.value_json ->> '$.binding.round.role.roleId'")}
    ORDER BY action.commit_sequence, a.id`)
    .all().map(row => String(row.id));
  const nextSchedule = db.prepare(`SELECT value_json ->> '$.nextDueAtMs' AS due FROM current_rows
    WHERE domain='wakeups.schedule' AND value_json ->> '$.active'=1 AND value_json ->> '$.nextDueAtMs' IS NOT NULL
    ORDER BY value_json ->> '$.nextDueAtMs', id LIMIT 1`).get()?.due;
  const future = db.prepare(`SELECT min(value_json->>'$.dueAtMs') AS due FROM current_rows o
    WHERE domain='wakeups.occurrence' AND value_json->>'$.status'='pending' AND value_json->>'$.round' IS NULL
    AND value_json->>'$.dueAtMs'>? AND ${currentOccurrence} AND ${activeWorkerSql("o.value_json ->> '$.role.roleId'")}`).get(nowMs)?.due;
  const held = new Map<string, { nextRetryAtMs: number; seq: number; earlyByDispatch: boolean; paused: boolean }>();
  const dispatchQuery = db.prepare(`SELECT commit_sequence AS seq, value_json FROM current_rows
    WHERE domain='occupancy.dispatch' AND id=?`);
  for (const row of db.prepare(`SELECT id, commit_sequence AS seq, value_json FROM current_rows
    WHERE domain='execution.unsentStreak'`).all()) {
    const value = JSON.parse(String(row.value_json)) as { count?: number; nextRetryAtMs?: number };
    if (!value.count || typeof value.nextRetryAtMs !== 'number' || value.nextRetryAtMs <= nowMs) continue;
    const roleId = String(row.id);
    const streakSeq = Number(row.seq);
    const dispatchRow = dispatchQuery.get(roleId);
    const paused = !!(dispatchRow && (JSON.parse(String(dispatchRow.value_json)) as { paused?: boolean }).paused);
    const earlyByDispatch = !!dispatchRow && !paused && Number(dispatchRow.seq) > streakSeq;
    held.set(roleId, { nextRetryAtMs: value.nextRetryAtMs, seq: streakSeq, earlyByDispatch, paused });
  }
  const due: (number | unknown)[] = [nextSchedule, future];
  let occurrences = rawOccurrences;
  let mail = rawMail.map(entry => entry.role);
  if (held.size > 0) {
    occurrences = rawOccurrences.filter(occurrence => {
      const hold = held.get(occurrence.role.roleId);
      if (!hold || hold.earlyByDispatch) return true;
      if (!hold.paused) due.push(hold.nextRetryAtMs);
      return false;
    });
    mail = rawMail.filter(entry => {
      const hold = held.get(entry.role.roleId);
      if (!hold || hold.earlyByDispatch || entry.seq > hold.seq) return true;
      if (!hold.paused) due.push(hold.nextRetryAtMs);
      return false;
    }).map(entry => entry.role);
  }
  const nextDue = due.filter((value): value is number => typeof value === 'number');
  // Turns the CLI started on its own, still to adopt, retry or decline. They go before the roles' other work.
  const vendorTurns = vendorTurnWork(db);
  // The field appears only when the CLI holds a turn, so callers that never see one read the same shape as before.
  return { occurrences, mail, unsent, ...(vendorTurns.length && { vendorTurns }), nextSchedule: nextDue.length ? Math.min(...nextDue) : undefined };
}

/** Combine immediate wakeup work with pending wait deadlines and account cooldown resets for next-wake scheduling. */
export function scheduledWakeWork(db: DatabaseSync, nowMs: number) {
  const work = recoverWakeWork(db, nowMs);
  const due = db.prepare(`SELECT min(value_json->>'$.nextDueAtMs') AS due FROM current_rows
    WHERE domain='wakeups.wait' AND value_json->>'$.status'='pending'`).get()?.due;
  if (typeof due === 'number') work.nextSchedule = Math.min(work.nextSchedule ?? due, due);
  const reset = db.prepare(`SELECT min(value_json->>'$.retryAtMs') AS at FROM current_rows
    WHERE domain='occupancy.accountStatus' AND value_json->>'$.state'='cooldown' AND value_json->>'$.retryAtMs'>?`).get(nowMs)?.at;
  if (typeof reset === 'number') work.nextSchedule = Math.min(work.nextSchedule ?? reset, reset);
  return work;
}

// A scan that predates held vendor turns has none to report.
type WakeWork = Omit<ReturnType<typeof recoverWakeWork>, 'vendorTurns'> & { vendorTurns?: string[] };
type HostObservation = { generation: string; ready: boolean };

export function startTriggerPolling(ports: {
  now(): number;
  // The holder changes generation on wake or a clock discontinuity and
  // verifies old trees before marking the new observation ready.
  observeHost(): Promise<HostObservation>;
  driveMail?(): void;
  scan(nowMs: number, onTimeSinceMs: number): Promise<WakeWork & { sources: SourceRegistration[] }>;
  poll(source: SourceRegistration): Promise<unknown>;
  dispatch(work: WakeWork, host: HostObservation): Promise<void>;
  report(error: unknown, sourceId?: string): void;
}) {
  const interval = 60_000;
  const polling = new Set<string>();
  let previous: { generation: string; atMs: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let running = false;
  let requested = false;

  async function sweep() {
    if (stopped || running) return;
    running = true;
    requested = false;
    let delay = interval;
    try {
      const host = await ports.observeHost();
      if (stopped) return;
      if (!host.ready) {
        delay = 250;
        ports.driveMail?.();
        previous = undefined;
        return;
      }
      const nowMs = ports.now();
      const onTimeSinceMs = previous?.generation === host.generation && previous.atMs <= nowMs ? previous.atMs : nowMs;
      const work = await ports.scan(nowMs, onTimeSinceMs);
      const confirmed = await ports.observeHost();
      if (stopped) return;
      if (!confirmed.ready || host.generation !== confirmed.generation) {
        delay = 250;
        ports.driveMail?.();
        previous = undefined;
        return;
      }
      previous = { generation: host.generation, atMs: nowMs };
      for (const source of work.sources) {
        const { sourceId } = source.source;
        if (polling.has(sourceId)) continue;
        polling.add(sourceId);
        void ports.poll(source).catch(error => ports.report(error, sourceId)).finally(() => polling.delete(sourceId));
      }
      // Dispatch checks this same generation again at the actual send boundary.
      await ports.dispatch(work, confirmed);
      if (work.nextSchedule !== undefined) delay = Math.min(interval, Math.max(0, work.nextSchedule - ports.now()));
    } catch (error) {
      ports.report(error);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(() => void sweep(), requested ? 0 : delay).unref();
    }
  }
  void sweep();
  return Object.assign(() => {
    stopped = true;
    clearTimeout(timer);
  }, { kick() {
    if (stopped) return;
    requested = true;
    if (!running) { clearTimeout(timer); void sweep(); }
  } });
}

export const wakeReadDomains = ['wakeups.schedule', 'wakeups.source', 'wakeups.loop', 'wakeups.wait',
  'wakeups.occurrence', 'occupancy.dispatch'] as const;

export function wakeStatus(snapshot: WorldSnapshot, world: WorldAddress, role: RoleAddress,
  params: CollaborationRequest<'wakeups.status'>['params']): WakeStatus {
  const { watermark } = snapshot;
  if (!sameWorld(world, role)) return { watermark, schedules: [], sources: [], loops: [], waits: [], occurrences: [] };
  const rows = <T extends { role: RoleAddress }>(domain: string) => snapshot.rows
    .filter(({ ref, row }) => ref.domain === domain && isDeepStrictEqual(row.value.role, role))
    .map(({ row }) => row.value as T);
  const { ruleId, sourceId, loopId, waitId, occurrenceId } = params;
  const occurrences = rows<WakeOccurrence>('wakeups.occurrence').filter(o =>
    (occurrenceId === undefined || o.occurrenceId === occurrenceId) && (ruleId === undefined || o.ruleId === ruleId) &&
    (sourceId === undefined || o.sourceId === sourceId) && (loopId === undefined || o.loopId === loopId) &&
    (waitId === undefined || o.waitId === waitId));
  const all = [ruleId, sourceId, loopId, waitId, occurrenceId].every(id => id === undefined);
  const related = (field: 'ruleId' | 'sourceId' | 'loopId' | 'waitId', id: string) =>
    all || params[field] === id || (occurrenceId !== undefined && occurrences.some(item => item[field] === id));
  const { paused } = dispatchStatus({ readRow: ref => snapshot.rows.find(item =>
    item.ref.domain === ref.domain && item.ref.id === ref.id)?.row }, role);
  return { occurrences, watermark,
    schedules: rows<ScheduleRegistration>('wakeups.schedule').filter(s => related('ruleId', s.rule.ruleId)),
    sources: rows<SourceRegistration>('wakeups.source').filter(s => related('sourceId', s.source.sourceId)),
    loops: rows<LoopRegistration>('wakeups.loop').filter(l => related('loopId', l.loop.loopId)),
    waits: rows<WaitRegistration>('wakeups.wait').filter(w => related('waitId', w.waitId)),
    ...(paused && { pauseReason: 'Role dispatch paused' }),
  };
}
