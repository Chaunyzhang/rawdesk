import { expect, it, vi } from 'vitest';
import type { ScheduleRegistration, ScheduleRule } from '@rawdesk/contracts/collaboration';
import { advanceSchedule, scheduleTimes } from '@rawdesk/wakeups/schedules';
import { editor } from '../stage-2/task-4/fixture.js';
import { scope } from '../stage-2/task-11/fixture.js';

const base: ScheduleRule = { ruleId: 'recurring', scope, localTime: '2026-01-01T09:00:00',
  timeZone: 'UTC', missed: 'catchUp', overlap: 'earlier', gap: 'skip', prompt: 'Review the work' };

function times(recurrence: string, localTime: string, from = 0, options?: Partial<ScheduleRule>) {
  return [...scheduleTimes({ ...base, ...options, localTime, recurrence }, from)].map(value => value.scheduledAt);
}

it.each([
  ['FREQ=SECONDLY;INTERVAL=2;BYSECOND=1,3,5;COUNT=3', '2026-01-01T09:00:01',
    ['2026-01-01T09:00:01', '2026-01-01T09:00:03', '2026-01-01T09:00:05']],
  ['FREQ=MINUTELY;INTERVAL=2;BYSECOND=10,20;COUNT=4', '2026-01-01T09:00:10',
    ['2026-01-01T09:00:10', '2026-01-01T09:00:20', '2026-01-01T09:02:10', '2026-01-01T09:02:20']],
  ['FREQ=HOURLY;BYHOUR=9,11;BYMINUTE=0,30;COUNT=4', '2026-01-01T09:30:00',
    ['2026-01-01T09:30:00', '2026-01-01T11:00:00', '2026-01-01T11:30:00', '2026-01-02T09:00:00']],
  ['FREQ=DAILY;INTERVAL=2;BYMONTH=1;UNTIL=20260105T090000Z', '2026-01-01T09:00:00',
    ['2026-01-01T09:00:00', '2026-01-03T09:00:00', '2026-01-05T09:00:00']],
  ['FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU', '1997-08-05T09:00:00',
    ['1997-08-05T09:00:00', '1997-08-17T09:00:00', '1997-08-19T09:00:00', '1997-08-31T09:00:00']],
  ['FREQ=MONTHLY;BYMONTHDAY=31;COUNT=3', '2026-01-31T09:00:00',
    ['2026-01-31T09:00:00', '2026-03-31T09:00:00', '2026-05-31T09:00:00']],
  ['FREQ=MONTHLY;BYDAY=-1FR;COUNT=3', '2026-01-30T09:00:00',
    ['2026-01-30T09:00:00', '2026-02-27T09:00:00', '2026-03-27T09:00:00']],
  ['FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3', '2026-01-30T09:00:00',
    ['2026-01-30T09:00:00', '2026-02-27T09:00:00', '2026-03-31T09:00:00']],
  ['FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1;COUNT=3', '2026-02-28T09:00:00',
    ['2026-02-28T09:00:00', '2027-02-28T09:00:00', '2028-02-29T09:00:00']],
  ['FREQ=YEARLY;BYMONTH=1,2;BYDAY=1MO;COUNT=4', '2026-01-05T09:00:00',
    ['2026-01-05T09:00:00', '2026-02-02T09:00:00', '2027-01-04T09:00:00', '2027-02-01T09:00:00']],
  ['FREQ=YEARLY;BYYEARDAY=-1;COUNT=3', '2026-12-31T09:00:00',
    ['2026-12-31T09:00:00', '2027-12-31T09:00:00', '2028-12-31T09:00:00']],
  ['FREQ=YEARLY;BYWEEKNO=1;BYDAY=MO;COUNT=3', '2018-01-01T09:00:00',
    ['2018-01-01T09:00:00', '2018-12-31T09:00:00', '2019-12-30T09:00:00']],
] as const)('expands %s in period order', (recurrence, start, expected) => {
  expect(times(recurrence, start)).toEqual(expected.map(time => time + '+00:00'));
});

it.each([
  'BYDAY=MO', 'FREQ=WEEKLY;BYMONTHDAY=2', 'FREQ=DAILY;COUNT=2;UNTIL=20261201T000000Z',
  'FREQ=MONTHLY;INTERVAL=0', 'FREQ=MONTHLY;BYDAY=0TU', 'FREQ=YEARLY;BYDAY=1MO;BYWEEKNO=12',
  'FREQ=DAILY;BYSETPOS=2', 'FREQ=DAILY;BYHOUR=24', 'FREQ=DAILY;UNTIL=20260230T090000Z',
  'FREQ=DAILY;FREQ=WEEKLY', 'FREQ=DAILY;UNTIL=20260201T090000',
])('rejects invalid recurrence %s', recurrence => {
  expect(() => scheduleTimes({ ...base, recurrence }, 0).next()).toThrow(RangeError);
});

it('skips a missing wall time without spending COUNT and applies UTC UNTIL after resolving offsets', () => {
  const zone = { timeZone: 'America/Los_Angeles', overlap: 'both' as const };
  expect(times('FREQ=DAILY;COUNT=3', '2026-03-07T02:30:00', Date.parse('2026-03-09T00:00:00Z'), zone))
    .toEqual(['2026-03-09T02:30:00-07:00', '2026-03-10T02:30:00-07:00']);
  expect(times('FREQ=DAILY;UNTIL=20261101T083000Z', '2026-10-31T01:30:00', 0, zone))
    .toEqual(['2026-10-31T01:30:00-07:00', '2026-11-01T01:30:00-07:00']);
});

it('seeks a numbered week that extends into the next calendar year', () => {
  expect(times('FREQ=YEARLY;BYWEEKNO=53;BYDAY=FR;UNTIL=20270102T000000Z', '2021-01-01T09:00:00',
    Date.parse('2027-01-01T00:00Z'))).toEqual(['2027-01-01T09:00:00+00:00']);
});

it.each([
  'FREQ=SECONDLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=2',
  'FREQ=MINUTELY;BYDAY=MO,TU,WE,TH,FR;BYSECOND=0,30;BYSETPOS=-3',
])('exhausts %s without looking for another eligible day', recurrence => {
  const first = Date.parse(base.localTime + 'Z');
  const registration: ScheduleRegistration = { role: editor, version: 1, active: true, nextDueAtMs: first,
    rule: { ...base, recurrence } };
  const weekday = vi.spyOn(Date.prototype, 'getUTCDay').mockImplementation(() => {
    throw new Error('The period has no selected positions on any weekday');
  });
  try {
    const result = advanceSchedule(registration, first, first, { commandId: 'scan', commitSequence: 2 });
    expect(result?.occurrences.map(value => value.rows[0]?.next.value.dueAtMs)).toEqual([first]);
    expect(result?.registration.nextDueAtMs).toBeUndefined();
  } finally {
    weekday.mockRestore();
  }
});

it('stops resolving wall times just after an inclusive UTC UNTIL on a secondly rule', () => {
  const formatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  let calls = 0;
  const formatter = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(
    function (this: Intl.DateTimeFormat, date) {
      if (++calls > 100) throw new Error('The generator continued scanning after UNTIL');
      return formatToParts.call(this, date);
    });
  try {
    const actual = times('FREQ=SECONDLY;UNTIL=20260101T170005Z', base.localTime, 0, { timeZone: 'America/Los_Angeles' });
    expect(actual).toEqual(Array.from({ length: 6 }, (_, n) => `2026-01-01T09:00:0${n}-08:00`));
  } finally {
    formatter.mockRestore();
  }
});

it('coalesces overdue ticks into the current on-time occurrence', () => {
  const now = Date.parse('2026-11-01T12:00:00Z');
  const registration: ScheduleRegistration = { role: editor, version: 1, active: true, nextDueAtMs: now - 7200_000,
    rule: { ...base, localTime: '2026-11-01T10:00:00', recurrence: 'FREQ=HOURLY', missed: 'coalesce' } };
  const result = advanceSchedule(registration, now, now, { commandId: 'scan', commitSequence: 2 });
  expect(result?.occurrences.map(value => value.rows[0]?.next.value.scheduledAt)).toEqual(['2026-11-01T12:00:00+00:00']);
  expect(result?.registration.nextDueAtMs).toBe(now + 3600_000);
});
