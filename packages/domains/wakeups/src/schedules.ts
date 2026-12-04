import type { ReceiptRef } from '@rawdesk/contracts/base';
import type { ScheduleRegistration, ScheduleRule } from '@rawdesk/contracts/collaboration';
import { createTriggerOccurrence } from './sources.js';

export const scheduleRef = (ruleId: string) => ({ domain: 'wakeups.schedule', id: ruleId });

const hour = 3_600_000;
const day = 24 * hour;
type ScheduledTime = { dueAtMs: number; scheduledAt: string };

// A recurrence provider expands RFC 5545 in local calendar order, with the
// lower bound inclusive. The schedule owns the conversion to actual instants.
export type ExpandRecurrence = (rrule: string, firstWallMs: number, fromWallMs: number) => Iterable<number>;

function wallTime(format: Intl.DateTimeFormat, at: number) {
  const fields = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
  return Date.parse(fields.year!.padStart(4, '0') + '-' + fields.month + '-' + fields.day + 'T' +
    fields.hour + ':' + fields.minute + ':' + fields.second + 'Z');
}

function inZone(format: Intl.DateTimeFormat, wall: number, rule: ScheduleRule): ScheduledTime[] {
  const offsetAt = (at: number) => wallTime(format, at) - at;
  const before = offsetAt(wall - day);
  const after = offsetAt(wall + day);
  const candidates = [...new Set([wall - before, wall - after])].sort((a, b) => a - b);
  let instants = candidates.filter(at => wallTime(format, at) === wall);
  if (!instants.length && rule.gap === 'nextValid') {
    // The requested wall time is inside the gap. Find the first real second
    // with the new offset, including non-hour and full-date transitions.
    let [low, high] = candidates as [number, number];
    while (high - low > 1000) {
      const middle = Math.floor((low + high) / 2000) * 1000;
      if (wallTime(format, middle) < wall) low = middle;
      else high = middle;
    }
    instants = [high];
  }
  if (instants.length === 2 && rule.overlap !== 'both')
    instants = instants.slice(rule.overlap === 'earlier' ? 0 : 1, rule.overlap === 'earlier' ? 1 : 2);
  return instants.map(dueAtMs => {
    const local = new Date(wallTime(format, dueAtMs)).toISOString().slice(0, 19);
    const minutes = offsetAt(dueAtMs) / 60000;
    const absolute = Math.abs(minutes);
    const offset = (minutes < 0 ? '-' : '+') + String(Math.floor(absolute / 60)).padStart(2, '0') +
      ':' + String(Math.floor(absolute % 60)).padStart(2, '0');
    return { dueAtMs, scheduledAt: local + offset };
  });
}

export function* scheduleTimes(rule: ScheduleRule, fromMs: number, expand?: ExpandRecurrence): Generator<ScheduledTime, void> {
  const format = new Intl.DateTimeFormat('en-GB', { timeZone: rule.timeZone, calendar: 'iso8601',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const first = Date.parse(rule.localTime + 'Z');
  const normalized = rule.localTime.length === 16 ? rule.localTime + ':00' : rule.localTime;
  if (!Number.isFinite(first) || new Date(first).toISOString().slice(0, 19) !== normalized)
    throw new RangeError('Invalid schedule local time');
  if (rule.recurrence && !expand) throw new RangeError('RFC 5545 recurrence provider unavailable');
  const before = wallTime(format, fromMs - day) + day;
  const after = wallTime(format, fromMs + day) - day;
  const lowerBound = Math.max(first, Math.min(before, after));
  const walls = rule.recurrence ? expand!(rule.recurrence, first, lowerBound) : [first];
  const ready: ScheduledTime[] = [];
  // A fallback can interleave times from adjacent local readings. A time is
  // definitive once we have passed the local clock reading after the overlap.
  for (const wall of walls) {
    const times = inZone(format, wall, rule);
    if (!times.length) continue;
    while (ready.length && ready[0]!.dueAtMs < times[0]!.dueAtMs) yield ready.shift()!;
    for (const time of times) {
      if (time.dueAtMs >= fromMs && !ready.some(other => other.dueAtMs === time.dueAtMs)) ready.push(time);
    }
    ready.sort((a, b) => a.dueAtMs - b.dueAtMs);
  }
  yield* ready;
}

export function advanceSchedule(registration: ScheduleRegistration, nowMs: number, onTimeSinceMs: number,
  receipt: ReceiptRef, expand?: ExpandRecurrence) {
  const { rule, version: ruleVersion, nextDueAtMs, role } = registration;
  if (!registration.active || nextDueAtMs === undefined || nextDueAtMs > nowMs) return;
  const { ruleId, scope, prompt, missed } = rule;
  const due: ScheduledTime[] = [];
  let latestMissed: ScheduledTime | undefined;
  let next: number | undefined;
  for (const time of scheduleTimes(rule, nextDueAtMs, expand)) {
    if (time.dueAtMs > nowMs) {
      next = time.dueAtMs;
      break;
    }
    if (time.dueAtMs >= onTimeSinceMs || missed === 'catchUp') due.push(time);
    else if (missed === 'coalesce') latestMissed = time;
  }
  if (latestMissed) due.unshift(latestMissed);
  const { nextDueAtMs: _previous, ...rest } = registration;
  return {
    registration: { ...rest, ...(next !== undefined && { nextDueAtMs: next }) },
    occurrences: due.map(({ dueAtMs, scheduledAt }) => createTriggerOccurrence({
      kind: 'schedule', occurrenceId: JSON.stringify(['schedule', ruleId, ruleVersion, scheduledAt]),
      ruleId, ruleVersion, scheduledAt, dueAtMs, occurredAt: nowMs, receipt, role, scope, prompt,
    })),
  };
}
