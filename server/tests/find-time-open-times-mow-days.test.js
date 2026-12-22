'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/rain-fit', () => ({
  ...jest.requireActual('../services/scheduling/rain-fit'),
  boundedHourlyRain: jest.fn(async () => null),
}));

const {
  buildOpenTimes,
  loadOpenTimesMowRule,
  mowKindForDate,
  buildHintSummary,
} = require('../services/scheduling/find-time-hints');

// 2026-10-05 Mon, 2026-10-06 Tue, 2026-10-07 Wed, 2026-10-08 Thu, 2026-10-09 Fri
const MON = '2026-10-05';
const TUE = '2026-10-06';
const WED = '2026-10-07';
const THU = '2026-10-08';
const FRI = '2026-10-09';

function prefsDb(rowOrError) {
  const first = jest.fn(async () => {
    if (rowOrError instanceof Error) throw rowOrError;
    return rowOrError;
  });
  const where = jest.fn(() => ({ first }));
  const conn = jest.fn(() => ({ where }));
  return Object.assign(conn, { where, first });
}

function openDay(date) {
  return {
    date,
    status: 'open',
    hours: [{ start_time: '09:00', end_time: '10:00', detour_minutes: 5, technician: { id: 't1', name: 'Sam' } }],
  };
}

describe('open-times mowing-day tagging (find-time-hints.js)', () => {
  test('marks mow day and day before mowing for a Lawn Care Service customer', async () => {
    const conn = prefsDb({ preferred_day: null, mowing_days: ['Thu'] });
    const rule = await loadOpenTimesMowRule(conn, {
      customerId: 'cust-1',
      serviceTypes: [{ name: 'Every 6 Weeks Lawn Care Service', serviceKey: 'lawn_care_recurring' }],
    });
    expect(rule).toBeTruthy();
    const listed = await buildOpenTimes(
      [openDay(MON), openDay(TUE), openDay(WED), openDay(THU), openDay(FRI)],
      { today: MON, lat: 27.4, lng: -82.5, serviceTypes: [{ name: 'Every 6 Weeks Lawn Care Service' }], mowRule: rule },
    );
    expect(listed.map((d) => [d.date, d.mow || null])).toEqual([
      [MON, null],
      [TUE, null],
      [WED, 'before'],
      [THU, 'day'],
      [FRI, null],
    ]);
  });

  test('never marks the customer preferred day (even when it is a mow day or day before)', async () => {
    const conn = prefsDb({ preferred_day: 'wednesday', mowing_days: ['Thu'] });
    const rule = await loadOpenTimesMowRule(conn, {
      customerId: 'cust-1',
      serviceTypes: [{ name: 'Monthly Lawn Care Service' }],
    });
    expect(mowKindForDate(WED, rule)).toBeNull();
    expect(mowKindForDate(THU, rule)).toBe('day');
  });

  test('consecutive mow days label the mow day itself as "day" rather than "before"', async () => {
    const conn = prefsDb({ preferred_day: null, mowing_days: ['Wed', 'Thu'] });
    const rule = await loadOpenTimesMowRule(conn, {
      customerId: 'cust-1',
      serviceTypes: [{ name: 'Monthly Lawn Care Service' }],
    });
    expect(mowKindForDate(TUE, rule)).toBe('before');
    expect(mowKindForDate(WED, rule)).toBe('day');
    expect(mowKindForDate(THU, rule)).toBe('day');
    expect(mowKindForDate(FRI, rule)).toBeNull();
  });

  test('skips preferences read for non-lawn services or missing customer', async () => {
    const conn = prefsDb({ preferred_day: null, mowing_days: ['Thu'] });
    expect(await loadOpenTimesMowRule(conn, { customerId: 'cust-1', serviceTypes: [{ name: 'Quarterly Pest Control' }] })).toBeNull();
    expect(await loadOpenTimesMowRule(conn, { customerId: 'cust-1', serviceTypes: [{ name: 'Lawn Aeration' }] })).toBeNull();
    expect(await loadOpenTimesMowRule(conn, { customerId: null, serviceTypes: [{ name: 'Monthly Lawn Care Service' }] })).toBeNull();
    expect(conn).not.toHaveBeenCalled();
  });

  test('resolves secondary-property mowing overrides via readEffectivePreferences when propertyId is set', async () => {
    const store = require('../services/property-preferences-store');
    const spy = jest.spyOn(store, 'readEffectivePreferences').mockResolvedValueOnce({
      prefs: { preferred_day: null, mowing_days: ['Tue'] },
      inherited: false,
      propertyId: 'prop-2',
      isSecondary: true,
    });
    const conn = prefsDb({ preferred_day: null, mowing_days: ['Fri'] });
    try {
      const rule = await loadOpenTimesMowRule(conn, {
        target: { customerId: 'cust-1', propertyId: 'prop-2' },
        serviceTypes: [{ name: 'Monthly Lawn Care Service' }],
      });
      expect(spy).toHaveBeenCalledWith(conn, 'cust-1', 'prop-2');
      expect(mowKindForDate(MON, rule)).toBe('before');
      expect(mowKindForDate(TUE, rule)).toBe('day');
      expect(mowKindForDate(FRI, rule)).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test('failed preferences read marks nothing and keeps the open-times list', async () => {
    const conn = prefsDb(new Error('db unavailable'));
    const built = await buildHintSummary(
      { summary: true, openTimes: true, from: WED, to: THU },
      [
        { date: WED, start_time: '09:00', end_time: '10:00', detour_minutes: 5, technician: { id: 't1', name: 'Sam' } },
        { date: THU, start_time: '09:00', end_time: '10:00', detour_minutes: 3, technician: { id: 't1', name: 'Sam' } },
      ],
      {
        startedAt: Date.now(),
        today: MON,
        target: { lat: 27.4, lng: -82.5, customerId: 'cust-1' },
        serviceTypes: [{ name: 'Monthly Lawn Care Service' }],
        conn,
      },
    );
    expect(built.summary.days).toHaveLength(2);
    expect(built.summary.days.every((d) => !d.mow)).toBe(true);
    expect(built.summary.days[0].hours).toHaveLength(1);
  });
});
