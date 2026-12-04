import type { ReceiptRef } from '@rawdesk/contracts/base';
import type { ScheduleRegistration, ScheduleRule } from '@rawdesk/contracts/collaboration';
import { createTriggerOccurrence } from './sources.js';

export const scheduleRef = (ruleId: string) => ({ domain: 'wakeups.schedule', id: ruleId });

const hour = 3_600_000;
const day = 24 * hour;
type ScheduledTime = { dueAtMs: number; scheduledAt: string };

// An override expands in local calendar order, with the lower bound inclusive.
export type ExpandRecurrence = (rrule: string, firstWallMs: number, fromWallMs: number) => Iterable<number>;

// Recurrence arithmetic uses UTC fields as local calendar coordinates. Zone
// conversion is applied after expanding a frequency period.
const second = 1000;
const minute = 60 * second;
const week = 7 * day;
const frequencies = ['SECONDLY', 'MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'] as const;
type Frequency = typeof frequencies[number];
const weekdays = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
const ranges = {
  BYMONTH: [1, 12], BYWEEKNO: [-53, 53], BYYEARDAY: [-366, 366], BYMONTHDAY: [-31, 31],
  BYHOUR: [0, 23], BYMINUTE: [0, 59], BYSECOND: [0, 60], BYSETPOS: [-366, 366],
} as const;
type NumberPart = keyof typeof ranges;

function civil(year: number, month = 0, date = 1) {
  const value = new Date(0);
  value.setUTCFullYear(year, month, date);
  return value.getTime();
}

function boundedInteger(text: string, min: number, max: number, signed = false) {
  const number = Number(text);
  if (!(signed ? /^[+-]?\d+$/ : /^\d+$/).test(text) || !Number.isInteger(number) || number < min || number > max)
    throw new RangeError('Invalid RRULE integer');
  return number;
}

function parseUntil(text: string) {
  // ScheduleRule gives DTSTART a named time zone, so UNTIL is UTC.
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(text);
  if (!match) throw new RangeError('Invalid RRULE UNTIL');
  const year = Number(match[1]), month = Number(match[2]), date = Number(match[3]);
  const hours = boundedInteger(match[4]!, 0, 23), minutes = boundedInteger(match[5]!, 0, 59);
  const seconds = boundedInteger(match[6]!, 0, 60);
  const start = civil(year, month - 1, date);
  if (month < 1 || month > 12 || date < 1 || new Date(start).getUTCDate() !== date)
    throw new RangeError('Invalid RRULE UNTIL date');
  return start + hours * hour + minutes * minute + Math.min(seconds, 59) * second;
}

function parseRecurrence(text: string) {
  const parts = new Map<string, string>();
  for (const part of text.toUpperCase().replace(/^RRULE:/, '').split(';')) {
    const [name, value, extra] = part.split('=');
    if (!name || !value || extra !== undefined || parts.has(name) ||
        !(Object.hasOwn(ranges, name) || ['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'WKST'].includes(name)))
      throw new RangeError('Invalid RRULE part');
    parts.set(name, value);
  }
  const freq = parts.get('FREQ') as Frequency;
  const frequency = frequencies.indexOf(freq);
  if (frequency < 0 || (parts.has('COUNT') && parts.has('UNTIL'))) throw new RangeError('Invalid RRULE frequency or end');
  const interval = boundedInteger(parts.get('INTERVAL') ?? '1', 1, 2147483647);
  const count = parts.has('COUNT') ? boundedInteger(parts.get('COUNT')!, 1, 2147483647) : undefined;
  const until = parts.has('UNTIL') ? parseUntil(parts.get('UNTIL')!) : undefined;
  const weekStart = weekdays.indexOf((parts.get('WKST') ?? 'MO') as typeof weekdays[number]);
  if (weekStart < 0) throw new RangeError('Invalid RRULE WKST');

  const by: Partial<Record<NumberPart, number[]>> = {};
  for (const key of Object.keys(ranges) as NumberPart[]) {
    const text = parts.get(key);
    if (!text) continue;
    const [min, max] = ranges[key];
    const values = text.split(',').map(value => boundedInteger(value, min, max, min < 0));
    if (min < 0 && values.includes(0)) throw new RangeError('Invalid RRULE ordinal');
    // Date has no leap seconds. RFC 5545 permits treating second 60 as 59.
    by[key] = [...new Set(values.map(value => key === 'BYSECOND' ? Math.min(value, 59) : value))].sort((a, b) => a - b);
  }
  const byDay = parts.get('BYDAY')?.split(',').map(value => {
    const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(value);
    if (!match) throw new RangeError('Invalid RRULE BYDAY');
    const weekday = weekdays.indexOf(match[2] as typeof weekdays[number]);
    const ordinal = match[1] ? boundedInteger(match[1], -53, 53, true) : undefined;
    if (ordinal === 0 || (ordinal !== undefined && (frequency < 5 || by.BYWEEKNO)))
      throw new RangeError('Invalid RRULE BYDAY ordinal');
    return { weekday, ordinal };
  });
  if ((by.BYWEEKNO && freq !== 'YEARLY') || (by.BYYEARDAY && frequency >= 3 && frequency <= 5) ||
      (by.BYMONTHDAY && freq === 'WEEKLY') || (by.BYSETPOS && !byDay && Object.keys(by).length === 1))
    throw new RangeError('Invalid RRULE BY combination');
  return { freq, frequency, interval, count, until, weekStart, by, byDay };
}

type Recurrence = ReturnType<typeof parseRecurrence>;
const modulo = (value: number, divisor: number) => ((value % divisor) + divisor) % divisor;
const startOfWeek = (at: number, weekStart: number) => at - modulo(new Date(at).getUTCDay() - weekStart, 7) * day;
const startOfWeekYear = (year: number, weekStart: number) => startOfWeek(civil(year, 0, 4), weekStart);
const containsOrdinal = (values: number[] | undefined, position: number, length: number) =>
  !values || values.includes(position) || values.includes(position - length - 1);

function dateMatches(at: number, rule: Recurrence, start: Date, weekYear?: number) {
  const date = new Date(at);
  const year = date.getUTCFullYear(), month = date.getUTCMonth(), monthDay = date.getUTCDate();
  const { by, byDay, freq, weekStart } = rule;
  if (by.BYMONTH && !by.BYMONTH.includes(month + 1)) return false;
  const monthBegin = civil(year, month), monthEnd = civil(year, month + 1);
  const yearBegin = civil(year), yearEnd = civil(year + 1);
  if (!containsOrdinal(by.BYMONTHDAY, monthDay, (monthEnd - monthBegin) / day) ||
      !containsOrdinal(by.BYYEARDAY, (at - yearBegin) / day + 1, (yearEnd - yearBegin) / day)) return false;
  if (weekYear !== undefined) {
    const begin = startOfWeekYear(weekYear, weekStart);
    if (!containsOrdinal(by.BYWEEKNO, Math.floor((at - begin) / week) + 1,
      (startOfWeekYear(weekYear + 1, weekStart) - begin) / week)) return false;
  }
  if (byDay) {
    const begin = freq === 'MONTHLY' || by.BYMONTH ? monthBegin : yearBegin;
    const end = freq === 'MONTHLY' || by.BYMONTH ? monthEnd : yearEnd;
    const positive = Math.floor((at - begin) / week) + 1;
    const negative = -Math.floor((end - day - at) / week) - 1;
    return byDay.some(({ weekday, ordinal }) => weekday === date.getUTCDay() &&
      (ordinal === undefined || ordinal === positive || ordinal === negative));
  }
  if (freq === 'WEEKLY') return date.getUTCDay() === start.getUTCDay();
  if ((freq === 'MONTHLY' || freq === 'YEARLY') && !by.BYMONTHDAY && !by.BYYEARDAY && !by.BYWEEKNO)
    return monthDay === start.getUTCDate() && (freq === 'MONTHLY' || !!by.BYMONTH || month === start.getUTCMonth());
  return true;
}

const clockUnits = [second, minute, hour] as const;
const clockSizes = [60, 60, 24] as const;
const calendarEnd = civil(10000);

// The three clock parts, from least to most significant. Parts at or above
// the frequency filter a period. Lower parts expand it.
function clockParts(rule: Recurrence, start: Date) {
  const defaults = [start.getUTCSeconds(), start.getUTCMinutes(), start.getUTCHours()];
  const values = [rule.by.BYSECOND, rule.by.BYMINUTE, rule.by.BYHOUR];
  return values.map((part, index) => part ?? (index < rule.frequency ? [defaults[index]!] :
    Array.from({ length: clockSizes[index]! }, (_, value) => value)));
}

function positions(size: number, selection?: number[]) {
  if (!selection) return;
  return [...new Set(selection.map(value => value < 0 ? size + value : value - 1))]
    .filter(index => index >= 0 && index < size).sort((a, b) => a - b);
}

function* expandPeriod(dates: number[], clock: number[][], setPos?: number[]) {
  const [seconds, minutes, hours] = clock as [number[], number[], number[]];
  const minuteSize = seconds.length;
  const hourSize = minutes.length * minuteSize;
  const daySize = hours.length * hourSize;
  const size = dates.length * daySize;
  const selected = positions(size, setPos);
  if (selected) {
    for (const i of selected) {
      yield dates[Math.floor(i / daySize)]! + hours[Math.floor(i / hourSize) % hours.length]! * hour +
        minutes[Math.floor(i / minuteSize) % minutes.length]! * minute + seconds[i % minuteSize]! * second;
    }
  } else {
    for (const date of dates) {
      for (const h of hours) for (const m of minutes) for (const s of seconds) yield date + h * hour + m * minute + s * second;
    }
  }
}

function* calendarPeriods(rule: Recurrence, start: Date, from: number, end: number) {
  const { freq, interval, weekStart, by } = rule;
  const year = start.getUTCFullYear(), month = start.getUTCMonth();
  if (freq === 'YEARLY' || freq === 'MONTHLY') {
    const fromDate = new Date(from);
    const fromYear = fromDate.getUTCFullYear();
    const inPreviousWeekYear = freq === 'YEARLY' && by.BYWEEKNO && from < startOfWeekYear(fromYear, weekStart);
    const years = fromYear - year - (inPreviousWeekYear ? 1 : 0);
    const months = years * 12 + fromDate.getUTCMonth() - month;
    let step = Math.max(0, Math.floor((freq === 'YEARLY' ? years : months) / interval)) * interval;
    const starts = freq === 'YEARLY'
      ? (offset: number) => by.BYWEEKNO ? startOfWeekYear(year + offset, weekStart) : civil(year + offset)
      : (offset: number) => civil(year, month + offset);
    for (let begin = starts(step); begin <= end; begin = starts(step += interval)) {
      const finish = starts(step + 1);
      if (finish <= from) continue;
      yield { begin, finish, weekYear: freq === 'YEARLY' && by.BYWEEKNO ? year + step : undefined };
    }
    return;
  }
  const duration = freq === 'WEEKLY' ? week : day;
  const startDay = Math.floor(start.getTime() / day) * day;
  const anchor = freq === 'WEEKLY' ? startOfWeek(startDay, weekStart) : startDay;
  const stride = interval * duration;
  for (let begin = anchor + Math.max(0, Math.floor((from - anchor) / stride)) * stride; begin <= end; begin += stride)
    yield { begin, finish: begin + duration, weekYear: undefined };
}

function* subdayWalls(rule: Recurrence, start: Date, clock: number[][], from: number, end: number) {
  const { frequency, interval } = rule;
  const setPos = rule.by.BYSETPOS;
  const parts = clock.map((part, index) => index < frequency ? part : [0]);
  // Every subday period expands the same number of clock values.
  const periodSize = parts.reduce((size, part) => size * part.length, 1);
  if (positions(periodSize, setPos)?.length === 0) return;

  const unit = clockUnits[frequency]!;
  const stride = interval * unit;
  const anchor = Math.floor(start.getTime() / unit) * unit;
  const aligned = (at: number) => anchor + Math.max(0, Math.ceil((at - anchor) / stride)) * stride;
  const filtersClock = clock.some((part, index) => index >= frequency && part.length < clockSizes[index]!);
  const pivots = filtersClock ? new Set(expandPeriod([0], clock.map((part, index) => index < frequency ? [0] : part))) : undefined;
  // Some interval phases can never hit any allowed clock time.
  let divisor = day, period = stride;
  while (period) [divisor, period] = [period, divisor % period];
  const phase = modulo(anchor, divisor);
  const possible = pivots && [...pivots].filter(pivot => modulo(pivot, divisor) === phase);
  if (possible?.length === 0) return;
  for (let begin = aligned(from - unit + second); begin <= end;) {
    const midnight = Math.floor(begin / day) * day;
    const finish = midnight + day;
    if (dateMatches(midnight, rule, start)) {
      if (possible && possible.length < (finish - begin) / stride) {
        for (const pivot of possible) {
          const time = midnight + pivot;
          if (time >= begin && time <= end && modulo(time - anchor, stride) === 0)
            yield* expandPeriod([time], parts, setPos);
        }
      } else {
        for (let time = begin; time < finish && time <= end; time += stride) {
          if (!pivots || pivots.has(time - midnight)) yield* expandPeriod([time], parts, setPos);
        }
      }
    }
    begin = aligned(finish);
  }
}

function* recurrenceWalls(rule: Recurrence, first: number, from: number) {
  const { until, count } = rule;
  const end = Math.min(calendarEnd - second, until === undefined ? Infinity : until + day);
  if (first > end) return;
  const lower = count === undefined ? from : first;
  // DTSTART is the first member of the recurrence set and counts toward COUNT.
  if (first >= lower) yield first;
  const start = new Date(first);
  const clock = clockParts(rule, start);
  const walls = rule.frequency < 3 ? subdayWalls(rule, start, clock, lower, end) : (function* () {
    for (const { begin, finish, weekYear } of calendarPeriods(rule, start, lower, end)) {
      const dates = [];
      for (let at = begin; at < finish; at += day) {
        if (dateMatches(at, rule, start, weekYear)) dates.push(at);
      }
      yield* expandPeriod(dates, clock, rule.by.BYSETPOS);
    }
  })();
  for (const wall of walls) {
    if (wall > end) break;
    if (wall > first && wall >= lower) yield wall;
  }
}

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
  const before = wallTime(format, fromMs - day) + day;
  const after = wallTime(format, fromMs + day) - day;
  const lowerBound = Math.max(first, Math.min(before, after));
  const recurrence = rule.recurrence && !expand ? parseRecurrence(rule.recurrence) : undefined;
  const walls = recurrence ? recurrenceWalls(recurrence, first, lowerBound)
    : rule.recurrence && expand ? expand(rule.recurrence, first, lowerBound) : [first];
  let remaining = recurrence?.count ?? Infinity;
  const untilUtc = recurrence?.until ?? Infinity;
  const ready: ScheduledTime[] = [];
  // A fallback can interleave times from adjacent local readings. A time is
  // definitive once we have passed the local clock reading after the overlap.
  for (const wall of walls) {
    const zoneTimes = inZone(format, wall, rule);
    // The earliest resolved instant is nondecreasing across wall times.
    if (!zoneTimes.length) continue;
    if (zoneTimes[0]!.dueAtMs > untilUtc) break;
    const times = zoneTimes.filter(time => time.dueAtMs <= untilUtc);
    while (ready.length && ready[0]!.dueAtMs < times[0]!.dueAtMs) yield ready.shift()!;
    for (const time of times) {
      if (time.dueAtMs >= fromMs && !ready.some(other => other.dueAtMs === time.dueAtMs)) ready.push(time);
    }
    ready.sort((a, b) => a.dueAtMs - b.dueAtMs);
    if (--remaining === 0) break;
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
  if (latestMissed && !due.length) due.push(latestMissed);
  const { nextDueAtMs: _previous, ...rest } = registration;
  return {
    registration: { ...rest, ...(next !== undefined && { nextDueAtMs: next }) },
    occurrences: due.map(({ dueAtMs, scheduledAt }) => createTriggerOccurrence({
      kind: 'schedule', occurrenceId: JSON.stringify(['schedule', ruleId, ruleVersion, scheduledAt]),
      ruleId, ruleVersion, scheduledAt, dueAtMs, occurredAt: nowMs, receipt, role, scope, prompt,
    })),
  };
}
