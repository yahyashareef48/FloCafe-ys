import assert from 'node:assert/strict';

import { businessDateForInstant } from '../shared/business-date';
import {
  OfferValidationError,
  isScheduleActiveAt,
  localInstantInTimezone,
  normalizeOfferSchedule,
  shiftLocalDate,
  weekdayOfLocalDate,
} from '../shared/offer-schedule';
import type { OfferSchedule } from '../shared/offer-schedule';

/** Offer windows run on the store-local calendar: a window belongs to the day it starts on,
 *  whatever `business_day_start_time` is. Expected values below are derived by hand from the
 *  calendar (2026-12-18 is a Friday) and from the IANA offsets of each zone on that date.
 *  `tests/helpers/test-setup.ts` opens the SQLite database on import, so this pure suite
 *  uses `node:assert/strict` directly. */

const tests: [string, () => void][] = [];
function test(name: string, fn: () => void) {
  tests.push([name, fn]);
}

const at = (localDate: string, time: string) => {
  const [h, m] = time.split(':').map(Number);
  return { localDate, minuteOfDay: h * 60 + m };
};

const FRIDAY = '2026-12-18';
const SATURDAY = '2026-12-19';

test('calendar helpers', () => {
  assert.equal(weekdayOfLocalDate(FRIDAY), 5);
  assert.equal(weekdayOfLocalDate(SATURDAY), 6);
  assert.equal(weekdayOfLocalDate('2026-03-08'), 0);
  assert.equal(shiftLocalDate('2027-01-01', -1), '2026-12-31');
  assert.equal(shiftLocalDate('2028-02-28', 1), '2028-02-29');
});

test('same-day window is [start, end) on the ticked weekdays', () => {
  const daily = normalizeOfferSchedule({
    windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '16:00', end: '18:00' }],
  });
  assert.equal(isScheduleActiveAt(daily, at(FRIDAY, '15:59')), false);
  assert.equal(isScheduleActiveAt(daily, at(FRIDAY, '16:00')), true);
  assert.equal(isScheduleActiveAt(daily, at(FRIDAY, '17:59')), true);
  assert.equal(isScheduleActiveAt(daily, at(FRIDAY, '18:00')), false);

  const weekdaysOnly = normalizeOfferSchedule({
    windows: [{ days: [1, 2, 3, 4, 5], start: '12:00', end: '15:00' }],
  });
  assert.equal(isScheduleActiveAt(weekdaysOnly, at(FRIDAY, '13:00')), true);
  assert.equal(isScheduleActiveAt(weekdaysOnly, at(SATURDAY, '13:00')), false);
});

test('overnight Fri 22:00-02:00 belongs to Friday', () => {
  const fridayNight = normalizeOfferSchedule({
    windows: [{ days: [5], start: '22:00', end: '02:00' }],
  });
  assert.equal(isScheduleActiveAt(fridayNight, at(FRIDAY, '22:00')), true, 'start is inclusive');
  assert.equal(isScheduleActiveAt(fridayNight, at(FRIDAY, '23:59')), true);
  assert.equal(isScheduleActiveAt(fridayNight, at(SATURDAY, '01:00')), true, 'Sat 01:00 covered');
  assert.equal(isScheduleActiveAt(fridayNight, at(SATURDAY, '02:00')), false, 'end is exclusive');
  assert.equal(isScheduleActiveAt(fridayNight, at(SATURDAY, '22:30')), false, 'Sat 22:30 not');
  assert.equal(isScheduleActiveAt(fridayNight, at(FRIDAY, '01:00')), false, 'Fri 01:00 not');
  assert.equal(isScheduleActiveAt(fridayNight, at('2026-12-17', '23:00')), false, 'Thursday');
});

test('window weekday ignores the business day start', () => {
  // With a 04:00 day start, Sat 01:00 is still Friday's business date...
  const instant = new Date('2026-12-19T01:00:00Z');
  assert.equal(businessDateForInstant({ instant, timezone: 'UTC', startTime: '04:00' }), FRIDAY);
  assert.equal(businessDateForInstant({ instant, timezone: 'UTC', startTime: '00:00' }), SATURDAY);
  // ...but offer windows use the calendar date, so a Saturday-only early window covers it
  // and Friday's overnight window covers it as the tail that started on Friday.
  const local = localInstantInTimezone(instant, 'UTC');
  assert.deepEqual(local, at(SATURDAY, '01:00'));
  const saturdayEarly = normalizeOfferSchedule({
    windows: [{ days: [6], start: '00:00', end: '03:00' }],
  });
  const fridayEarly = normalizeOfferSchedule({
    windows: [{ days: [5], start: '00:00', end: '03:00' }],
  });
  assert.equal(isScheduleActiveAt(saturdayEarly, local), true);
  assert.equal(isScheduleActiveAt(fridayEarly, local), false);
});

test('start equal to end never matches; ending at 00:00 runs to midnight', () => {
  const never = normalizeOfferSchedule({
    windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '09:00' }],
  });
  for (const time of ['00:00', '08:59', '09:00', '12:00', '23:59']) {
    assert.equal(isScheduleActiveAt(never, at(FRIDAY, time)), false, time);
  }
  const untilMidnight = normalizeOfferSchedule({
    windows: [{ days: [5], start: '16:00', end: '00:00' }],
  });
  assert.equal(isScheduleActiveAt(untilMidnight, at(FRIDAY, '23:59')), true);
  assert.equal(isScheduleActiveAt(untilMidnight, at(SATURDAY, '00:00')), false);
});

test('empty windows mean all day, bounded by the date range', () => {
  const always = normalizeOfferSchedule(undefined);
  assert.deepEqual(always, { windows: [] });
  assert.equal(isScheduleActiveAt(always, at(FRIDAY, '03:00')), true);

  const december = normalizeOfferSchedule({ dateFrom: '2026-12-01', dateTo: '2026-12-31' });
  assert.equal(isScheduleActiveAt(december, at('2026-12-01', '00:00')), true);
  assert.equal(isScheduleActiveAt(december, at('2026-12-31', '23:59')), true);
  assert.equal(isScheduleActiveAt(december, at('2026-11-30', '23:59')), false);
  assert.equal(isScheduleActiveAt(december, at('2027-01-01', '00:00')), false);
});

test('date ranges apply to the date the window started on', () => {
  const lateNights: OfferSchedule = normalizeOfferSchedule({
    dateFrom: '2026-12-01',
    dateTo: '2026-12-31',
    windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '02:00' }],
  });
  assert.equal(isScheduleActiveAt(lateNights, at('2027-01-01', '01:00')), true, 'Dec 31 tail');
  assert.equal(isScheduleActiveAt(lateNights, at('2027-01-01', '22:30')), false, 'after range');
  assert.equal(isScheduleActiveAt(lateNights, at('2026-12-01', '01:00')), false, 'Nov 30 tail');
  assert.equal(isScheduleActiveAt(lateNights, at('2026-12-01', '22:00')), true);
});

test('store timezone comes from Intl, never the process clock', () => {
  const instant = new Date('2026-12-18T21:30:00Z');
  assert.deepEqual(localInstantInTimezone(instant, 'UTC'), at(FRIDAY, '21:30'));
  assert.deepEqual(localInstantInTimezone(instant, 'Asia/Kolkata'), at(SATURDAY, '03:00'));
  assert.deepEqual(localInstantInTimezone(instant, 'Asia/Kathmandu'), at(SATURDAY, '03:15'));
  assert.deepEqual(localInstantInTimezone(instant, 'America/New_York'), at(FRIDAY, '16:30'));
  assert.deepEqual(
    localInstantInTimezone(new Date('2026-12-18T18:30:00Z'), 'Asia/Kolkata'),
    at(SATURDAY, '00:00'),
    'midnight is minute 0 (h23), not 24:00',
  );
  assert.deepEqual(
    localInstantInTimezone(instant, 'Not/AZone'),
    at(FRIDAY, '21:30'),
    'an unknown zone falls back to UTC',
  );
  assert.throws(() => localInstantInTimezone(new Date('nope'), 'UTC'), OfferValidationError);
});

test('DST: windows compare wall-clock minutes, so a gap skips and a repeat matches twice', () => {
  const tz = 'America/New_York';
  const nightOwl = normalizeOfferSchedule({
    windows: [{ days: [0], start: '02:00', end: '03:00' }],
  });
  // 2026-03-08: 01:59 EST is followed by 03:00 EDT; the 02:00-03:00 window never occurs.
  const beforeGap = localInstantInTimezone(new Date('2026-03-08T06:59:00Z'), tz);
  const afterGap = localInstantInTimezone(new Date('2026-03-08T07:00:00Z'), tz);
  assert.deepEqual(beforeGap, at('2026-03-08', '01:59'));
  assert.deepEqual(afterGap, at('2026-03-08', '03:00'));
  assert.equal(isScheduleActiveAt(nightOwl, beforeGap), false);
  assert.equal(isScheduleActiveAt(nightOwl, afterGap), false);

  // 2026-11-01: 01:30 happens in EDT and again in EST; a 01:00-02:00 window covers both.
  const repeat = normalizeOfferSchedule({ windows: [{ days: [0], start: '01:00', end: '02:00' }] });
  const firstPass = localInstantInTimezone(new Date('2026-11-01T05:30:00Z'), tz);
  const secondPass = localInstantInTimezone(new Date('2026-11-01T06:30:00Z'), tz);
  assert.deepEqual(firstPass, at('2026-11-01', '01:30'));
  assert.deepEqual(secondPass, at('2026-11-01', '01:30'));
  assert.equal(isScheduleActiveAt(repeat, firstPass), true);
  assert.equal(isScheduleActiveAt(repeat, secondPass), true);
});

test('validation names the offending field', () => {
  const fieldOf = (raw: unknown) => {
    try {
      normalizeOfferSchedule(raw);
    } catch (error) {
      assert.ok(error instanceof OfferValidationError);
      return error.field;
    }
    return null;
  };
  assert.equal(
    fieldOf({ windows: [{ days: [], start: '10:00', end: '11:00' }] }),
    'schedule.windows[0].days',
  );
  assert.equal(
    fieldOf({ windows: [{ days: [7], start: '10:00', end: '11:00' }] }),
    'schedule.windows[0].days[0]',
  );
  assert.equal(
    fieldOf({ windows: [{ days: [1], start: '24:00', end: '11:00' }] }),
    'schedule.windows[0].start',
  );
  assert.equal(
    fieldOf({ windows: [{ days: [1], start: '10:00', end: '9:00' }] }),
    'schedule.windows[0].end',
  );
  assert.equal(fieldOf({ dateFrom: '2026-02-30' }), 'schedule.dateFrom');
  assert.equal(fieldOf({ dateFrom: '2026-12-02', dateTo: '2026-12-01' }), 'schedule.dateTo');
  assert.equal(fieldOf({ windows: 'daily' }), 'schedule.windows');
  assert.equal(fieldOf('daily'), 'schedule');
  assert.deepEqual(
    normalizeOfferSchedule({ windows: [{ days: [6, 1, 1], start: '10:00', end: '11:00' }] }),
    { windows: [{ days: [1, 6], start: '10:00', end: '11:00' }] },
    'weekdays are de-duplicated and ordered',
  );
});

let failures = 0;
for (const [name, fn] of tests) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ✗ ${name}`);
    console.error(error);
  }
}
console.log(`offer-schedule: ${tests.length - failures}/${tests.length} passed`);
if (failures > 0) process.exit(1);
