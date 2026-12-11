import { spawn, type ChildProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { KeepAwakeSettings, KeepAwakeStatus } from '@rawdesk/contracts/collaboration';
import { hasRole } from '@rawdesk/organization/workers';

// A schedule due this soon keeps the computer awake, so the wake is not missed while the computer sleeps.
export const keepAwakeLeadMs = 5 * 60_000;
// How often the writer looks again. Idle sleep on macOS starts after minutes, so this is soon enough.
export const keepAwakeCheckMs = 30_000;

export const keepAwakeSettingsRef = (worldId: string) => ({ domain: 'power.settings', id: worldId });

type Rows = Pick<TransactionReader, 'world' | 'readRow'>;

export function keepAwakeSettings(tx: Rows): { settings: KeepAwakeSettings; version: number } {
  const row = tx.readRow(keepAwakeSettingsRef(tx.world.worldId));
  return row ? { settings: row.value as KeepAwakeSettings, version: row.version } : { settings: { keepAwake: true }, version: 0 };
}

const archived = (roleIdExpr: string) => `EXISTS (SELECT 1 FROM current_rows w WHERE w.domain='organization.worker'
  AND w.id=${roleIdExpr} AND w.value_json ->> '$.archived'=1)`;

// Roles of this world at work now: a round starting or open, or mail waiting to start one.
// The earliest schedule or occurrence due within the lead time also keeps the computer awake.
export function keepAwakeWork(db: DatabaseSync, world: WorldAddress, nowMs: number) {
  const inRound = db.prepare(`SELECT c.id AS roleId FROM current_rows c
    JOIN current_rows a ON a.domain='occupancy.attempt' AND a.id=c.value_json ->> '$.attemptId'
    WHERE c.domain='occupancy.current' AND a.value_json ->> '$.state' IN ('starting', 'inRound') AND NOT ${archived('c.id')}`)
    .all().map(row => String(row.roleId));
  const mail = db.prepare(`SELECT value_json ->> '$.recipient.roleId' AS roleId FROM current_rows
    WHERE domain='wakeups.mail' AND value_json ->> '$.status'='pending' AND NOT ${archived("value_json ->> '$.recipient.roleId'")}`)
    .all().map(row => String(row.roleId));
  const schedule = db.prepare(`SELECT min(value_json ->> '$.nextDueAtMs') AS due FROM current_rows
    WHERE domain='wakeups.schedule' AND value_json ->> '$.active'=1`).get()?.due;
  const occurrence = db.prepare(`SELECT min(value_json ->> '$.dueAtMs') AS due FROM current_rows
    WHERE domain='wakeups.occurrence' AND value_json ->> '$.status'='pending' AND value_json ->> '$.round' IS NULL
      AND NOT ${archived("value_json ->> '$.role.roleId'")}`).get()?.due;
  const due = [schedule, occurrence].filter((value): value is number => typeof value === 'number');
  const next = due.length ? Math.min(...due) : undefined;
  const roles: RoleAddress[] = [...new Set([...inRound, ...mail])].sort().map(roleId => ({ ...world, roleId }));
  return { roles, ...(next !== undefined && next <= nowMs + keepAwakeLeadMs && { nextWakeAtMs: next }) };
}

function status(db: DatabaseSync, world: WorldAddress, current: { settings: KeepAwakeSettings; version: number },
  nowMs: number, supported: boolean): KeepAwakeStatus {
  const work = keepAwakeWork(db, world, nowMs);
  const holding = current.settings.keepAwake && supported && (work.roles.length > 0 || work.nextWakeAtMs !== undefined);
  return { ...current, supported, holding, ...work };
}

export function keepAwakeStatus(db: DatabaseSync, tx: Rows, nowMs: number, supported: boolean): KeepAwakeStatus {
  return status(db, tx.world, keepAwakeSettings(tx), nowMs, supported);
}

export function keepAwakeHandlers(db: DatabaseSync, now: () => number, supported: boolean) {
  const configure: CommandHandler<KeepAwakeStatus> = {
    versionedRow: command => keepAwakeSettingsRef(command.target.worldId!),
    decide(tx, command, caller) {
      const { params, commandId } = command as CollaborationRequest<'power.configure'>;
      if (caller.principal === 'role' && !hasRole(tx, { ...tx.world, roleId: caller.subjectId }))
        return { commandId, status: 'failed', error: { code: 'ACCESS_DENIED', location: 'caller', retry: 'none', correlationId: commandId } };
      const previous = keepAwakeSettings(tx);
      if (params.keepAwake === previous.settings.keepAwake && previous.version > 0)
        return { status: 'applied', result: status(db, tx.world, previous, now(), supported), changes: { rows: [] } };
      const next = { settings: { keepAwake: params.keepAwake }, version: previous.version + 1 };
      return { status: 'applied', result: status(db, tx.world, next, now(), supported),
        changes: { rows: [{ ref: keepAwakeSettingsRef(tx.world.worldId), expectedVersion: previous.version,
          next: { version: next.version, value: next.settings } }] } };
    },
  };
  return { 'power.configure': configure };
}

// The writer checks outside a command, on the rows already committed.
export function committedRows(db: DatabaseSync, world: WorldAddress): Rows {
  const select = db.prepare('SELECT value_json, version FROM current_rows WHERE domain=? AND id=?');
  return { world, readRow(ref) {
    const row = select.get(ref.domain, ref.id);
    return row ? { version: Number(row.version), value: JSON.parse(String(row.value_json)) } : undefined;
  } };
}

// Holds the OS assertion while there is work. Only macOS is supported: caffeinate -i prevents idle sleep,
// and -w ties it to this process, so the assertion ends with the engine even if the release is never reached.
export interface SleepAssertion { hold(): void; release(): void }

export const keepAwakeSupported = process.platform === 'darwin';

export function caffeinate(pid = process.pid, run: typeof spawn = spawn): SleepAssertion {
  let child: ChildProcess | undefined;
  return {
    hold() {
      if (child) return;
      const started = run('/usr/bin/caffeinate', ['-i', '-w', String(pid)], { stdio: 'ignore' });
      started.once('error', error => console.error('Keep awake', error));
      started.once('exit', () => { if (child === started) child = undefined; });
      started.unref();
      child = started;
    },
    release() {
      const held = child;
      child = undefined;
      held?.kill();
    },
  };
}

export function startKeepAwake(ports: {
  check(): boolean; assertion: SleepAssertion; every?: number;
  setTimer?: (run: () => void, ms: number) => { unref?(): void }; clearTimer?: (timer: unknown) => void;
  report(error: unknown): void;
}) {
  const { assertion, every = keepAwakeCheckMs, setTimer = setTimeout, clearTimer = clearTimeout as (timer: unknown) => void } = ports;
  let timer: unknown;
  let stopped = false;
  function tick() {
    if (stopped) return;
    try { if (ports.check()) assertion.hold(); else assertion.release(); }
    catch (error) { assertion.release(); ports.report(error); }
    const next = setTimer(tick, every);
    next.unref?.();
    timer = next;
  }
  tick();
  return () => {
    stopped = true;
    clearTimer(timer);
    assertion.release();
  };
}
