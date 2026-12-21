/**
 * The lawn watering-time line (owner 2026-12-20, superseding 2026-11-14 rule-gated
 * 12:01-4 AM / 6-8 AM copy): always recommends starting between 4 and 6 AM rather
 * than evening watering whenever the active policy permits watering.
 */
const {
  wateringTimeLine,
  MORNING_LINE,
  MORNING_LINE_ONE_DAY,
  MORNING_LINE_UNRESTRICTED,
} = require('../services/lawn-watering-time-line');

const ORDER_HOURS = [{ start: '00:01', end: '04:00' }, { start: '20:00', end: '23:59' }];
const policy = (over = {}) => ({ maxDaysPerWeek: 1, allowedHours: ORDER_HOURS, noHourRestriction: false, ...over });

describe('wateringTimeLine: owner-approved 4-6 AM wording (2026-12-20)', () => {
  test('the sentences are exactly the owner-approved 4-6 AM text', () => {
    expect(MORNING_LINE).toBe('On your watering days, start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.');
    expect(MORNING_LINE_ONE_DAY).toBe('On your watering day, start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.');
  });

  test('always recommends 4-6 AM regardless of drought order hours (singular for 1 day, plural for 2+ days)', () => {
    expect(wateringTimeLine(policy())).toBe(MORNING_LINE_ONE_DAY);
    expect(wateringTimeLine(policy({ allowedHours: [{ start: '05:00', end: '09:00' }] }))).toBe(MORNING_LINE_ONE_DAY);
    expect(wateringTimeLine({ maxDaysPerWeek: 1, allowedHours: null, noHourRestriction: true })).toBe(MORNING_LINE_ONE_DAY);
    expect(wateringTimeLine(policy({ maxDaysPerWeek: 2 }))).toBe(MORNING_LINE);
    expect(wateringTimeLine(policy({ maxDaysPerWeek: 2, allowedHours: [{ start: '05:00', end: '10:00' }] }))).toBe(MORNING_LINE);
    expect(wateringTimeLine({ maxDaysPerWeek: 2, allowedHours: null, noHourRestriction: true })).toBe(MORNING_LINE);
  });

  test('stays quiet when no policy, zero-day ban, malformed allowedHours, or hours config is missing', () => {
    for (const none of [null, undefined, {}, 'x']) expect(wateringTimeLine(none)).toBe('');
    expect(wateringTimeLine(policy({ maxDaysPerWeek: 0 }))).toBe('');
    expect(wateringTimeLine({ maxDaysPerWeek: 0, allowedHours: null, noHourRestriction: true })).toBe('');
    expect(wateringTimeLine(policy({ maxDaysPerWeek: -1 }))).toBe('');
    expect(wateringTimeLine(policy({ maxDaysPerWeek: 'x' }))).toBe('');
    expect(wateringTimeLine({ maxDaysPerWeek: 1, allowedHours: null, noHourRestriction: false })).toBe('');
    expect(wateringTimeLine({ maxDaysPerWeek: 1, allowedHours: [], noHourRestriction: false })).toBe('');
    expect(wateringTimeLine({ maxDaysPerWeek: 2, allowedHours: null, allowedHoursMalformed: true, noHourRestriction: true })).toBe('');
  });

  test('unrestricted mode emits the clean 4-6 AM line without watering-day restriction framing (owner 2026-12-21)', () => {
    expect(MORNING_LINE_UNRESTRICTED).toBe('Start watering between 4 and 6 AM, not in the evening. A lawn that stays wet all night gets more fungus.');
    expect(wateringTimeLine({ unrestricted: true, maxDaysPerWeek: 7, allowedHours: null, noHourRestriction: true }))
      .toBe(MORNING_LINE_UNRESTRICTED);
  });
});
