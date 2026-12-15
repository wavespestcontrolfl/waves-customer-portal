/**
 * Rain flag for phone bookings (owner 2026-10-08). One admin notice when a fresh phone-booked visit is outdoor work in
 * a rain window; nothing for rain-OK work, a dry window, a date past the 3
 * days, a point outside the service area, or any failure.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/service-completion-profiles', () => ({
  resolveCompletionProfileForScheduledService: jest.fn(async ({ service_key_snapshot: key }) => ({ serviceKey: key || null, findingsType: null })),
}));

const { flagCallBookingRain, _test } = require('../services/call-booking-rain-flag');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const D1 = dayOffset(1);
// D1: 14:00-16:00 read 85%, 88%, 70%; every other hour 10%.
const HOURLY = Array.from({ length: 14 }, (_, i) => {
  const h = 7 + i;
  const wet = { 14: 85, 15: 88, 16: 70 }[h];
  return { startTime: `${D1}T${String(h).padStart(2, '0')}:00:00-04:00`, rainChance: wet ?? 10 };
});
const visit = (extra = {}) => ({ id: 'visit-1', customer_id: 'cust-1', service_type: 'Quarterly Pest Control Service', ...extra });
const pest = { service_key: 'pest_general_quarterly' };

function run(extra = {}, depExtra = {}) {
  // Stands in for raiseAdminAlert: (category, spec, opts).
  const notifyAdmin = jest.fn(async () => ({ id: 'n1' }));
  const customerName = jest.fn(async () => 'Test Person');
  const hourlyRain = jest.fn(async () => HOURLY);
  const customerPoint = jest.fn(async () => ({ lat: 27.4, lng: -82.4 }));
  const result = flagCallBookingRain({
    visit: visit(), scheduledDate: D1, windowStart: '14:00', windowEnd: '15:00', catalogRow: pest, callSid: 'CA-test', db: {},
    deps: { raiseAdminAlert: notifyAdmin, customerName, hourlyRain, customerPoint, ...depExtra }, ...extra,
  });
  return { result, notifyAdmin, hourlyRain, customerPoint };
}

describe('flagCallBookingRain', () => {
  test('outdoor work in a rain window: one notice on the schedule channel, by the admin-alert rule', async () => {
    const { result, notifyAdmin } = run();
    expect(await result).toEqual({ flagged: true, reason: 'wet', peak: 88 });
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = notifyAdmin.mock.calls[0];
    expect(category).toBe('schedule');
    // The spec passes the real composer: 60-char headline, one-sentence why
    // under 110 chars, no ISO date, a link that opens the visit.
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    const composed = composeAdminAlert(spec);
    expect(composed.headline).toBe("Schedule — check Test Person's visit for rain");
    expect(composed.why).toMatch(/^Phone-booked Quarterly Pest Control Service on \w{3} \w{3} \d{1,2} at 2:00 PM has a rain chance of 88%\.$/);
    expect(composed.link).toBe(`/admin/dispatch?tab=schedule&date=${D1}&appointment=visit-1`);
    expect(composed.metadata).toMatchObject({ area: 'Schedule', severity: 'needs-you', subject: { type: 'visit', id: 'visit-1' }, doneWhen: 'visit_moved_or_done', who: 'person' });
    expect(opts).toMatchObject({ dedupeKey: 'call-booking-rain:visit-1', metadata: { scheduledServiceId: 'visit-1', callSid: 'CA-test', rain_chance_pct: 88 } });
    expect(opts.detail).toContain(`${D1} 14:00-15:00`);
    expect(opts.detail).toContain('Nothing was moved');
  });

  test('copy stays inside the rule with no customer name and a very long service name', async () => {
    const long = 'Quarterly Pest Control Service With Exterior Barrier Treatment And Granular Fire Ant Broadcast Application For The Whole Property';
    const { result, notifyAdmin } = run({ visit: visit({ service_type: long }) }, { customerName: async () => '' });
    expect((await result).flagged).toBe(true);
    const { composeAdminAlert } = require('../services/admin-alert-compose');
    const composed = composeAdminAlert(notifyAdmin.mock.calls[0][1]);
    expect(composed.headline).toBe('Schedule — check a phone-booked visit for rain');
    expect(composed.why.length).toBeLessThanOrEqual(110);
    expect(composed.why).toMatch(/has a rain chance of 88%\.$/);
  });

  test('rain within 2 h after the visit counts (drying time)', async () => {
    const { result } = run({ windowStart: '12:00', windowEnd: '13:00' });
    expect((await result).flagged).toBe(true);
  });

  test.each([
    ['a dry window', { windowStart: '08:00', windowEnd: '09:00' }, {}, 'not_wet'],
    ['rain-OK work (WDO inspection)', { visit: visit({ service_type: 'WDO Inspection Service' }), catalogRow: { service_key: 'wdo_inspection' } }, {}, 'not_outdoor'],
    ['a date past the 3 days', { scheduledDate: dayOffset(6) }, {}, 'past_horizon'],
    ['no stored point / outside the service area', {}, { customerPoint: async () => null }, 'no_point'],
    ['no forecast', {}, { hourlyRain: async () => null }, 'not_wet'],
    ['no visit id', { visit: visit({ id: null }) }, {}, 'no_window'],
  ])('no notice for %s', async (_label, extra, depExtra, reason) => {
    const { result, notifyAdmin } = run(extra, depExtra);
    expect(await result).toEqual({ flagged: false, reason });
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  test('the catalog key decides outdoor vs rain-OK, not the label', async () => {
    // Labeled like an inspection, but the catalog row is a spray service.
    const spray = run({ visit: visit({ service_type: 'Home Inspection Visit' }) });
    expect((await spray.result).flagged).toBe(true);
    // Labeled like a treatment, but the catalog row is bed bug (interior).
    const indoor = run({ visit: visit({ service_type: 'Treatment' }), catalogRow: { service_key: 'bed_bug_treatment' } });
    expect((await indoor.result).reason).toBe('not_outdoor');
  });

  test('the pipeline\'s defaults: no window uses 09:00, and the row\'s own fields are a fallback', async () => {
    const { result } = run({ visit: visit({ scheduled_date: D1, window_start: '15:00:00', window_end: '16:00:00' }), scheduledDate: undefined, windowStart: undefined, windowEnd: undefined });
    expect(await result).toMatchObject({ flagged: true, peak: 88 });
    const none = run({ windowStart: null, windowEnd: null });
    expect((await none.result).reason).toBe('not_wet'); // 09:00-10:00 (+2 h) is dry
  });

  test('the forecast is read at the booked property, not the customer\'s primary home', async () => {
    // The visit carries the property's stamped point: used, the customer row is not read.
    const stamped = run({ visit: visit({ property_id: 'prop-2', lat: 27.05, lng: -82.25 }) });
    await stamped.result;
    expect(stamped.hourlyRain).toHaveBeenCalledWith(27.05, -82.25, true);
    expect(stamped.customerPoint).not.toHaveBeenCalled();
    // A specific property with no stamped point: no trustworthy point, no notice.
    const unknown = run({ visit: visit({ property_id: 'prop-2' }) });
    expect(await unknown.result).toEqual({ flagged: false, reason: 'no_point' });
    expect(unknown.customerPoint).not.toHaveBeenCalled();
    // No property at all (legacy row): the customer's point.
    const legacy = run();
    await legacy.result;
    expect(legacy.customerPoint).toHaveBeenCalled();
    // A stamped point outside the service area reads nothing.
    const far = run({ visit: visit({ property_id: 'prop-3', lat: 47.6, lng: -122.3 }) });
    expect((await far.result).reason).toBe('no_point');
  });

  test('a long visit is checked through its real length, not the one-hour window', async () => {
    // 10:00-11:00 window + 2 h tail ends at 13:00: dry. Rain starts at 14:00.
    const oneHour = run({ windowStart: '10:00', windowEnd: '11:00' });
    expect((await oneHour.result).reason).toBe('not_wet');
    // The same window on a 3-hour treatment: work to 13:00, tail to 15:00: wet.
    const long = run({ visit: visit({ estimated_duration_minutes: 180 }), windowStart: '10:00', windowEnd: '11:00' });
    expect(await long.result).toMatchObject({ flagged: true, peak: 85 });
  });

  test('never throws: a failing notify or lookup is "no flag"', async () => {
    const failed = run({}, { raiseAdminAlert: async () => { throw new Error('bell down'); } });
    expect(await failed.result).toEqual({ flagged: false, reason: 'error' });
    const lookup = run({}, { customerPoint: async () => { throw new Error('db down'); } });
    expect(await lookup.result).toEqual({ flagged: false, reason: 'error' });
  });

  test('peakChance reads the visit hours plus the drying tail', () => {
    expect(_test.peakChance(HOURLY, { date: D1, start: '12:00', end: '13:00' })).toBe(85);
    expect(_test.peakChance(HOURLY, { date: D1, start: '10:00', end: '11:00' }, 4)).toBe(85);
    expect(_test.peakChance(HOURLY, { date: D1, start: '08:00', end: '09:00' })).toBe(10);
    expect(_test.peakChance([], { date: D1, start: '08:00', end: '09:00' })).toBeNull();
  });

  test('lawn phone booking flags rain 3-4 hours after visit end while pest keeps 2 hours', async () => {
    // Rain starts at 14:00 (3 hours after a 10:00-11:00 visit ends).
    const pestRun = run({ windowStart: '10:00', windowEnd: '11:00' });
    expect(await pestRun.result).toEqual({ flagged: false, reason: 'not_wet' });

    const lawnRun = run({
      visit: visit({ service_type: 'Every 6 Weeks Lawn Care Service' }),
      catalogRow: { service_key: 'lawn_care_6wk' },
      windowStart: '10:00',
      windowEnd: '11:00',
    });
    expect(await lawnRun.result).toEqual({ flagged: true, reason: 'wet', peak: 85 });
    expect(lawnRun.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(lawnRun.notifyAdmin.mock.calls[0][2].detail).toContain('through 4 hours after it ends.');
  });

  test('lawn phone booking flags observed >= 0.10" rain within prior 24h while keeping 4h forecast window (no 24h forecast spam)', async () => {
    const today = new Date('2026-12-14T22:00:00Z'); // 17:00 EST Dec 14
    const dryHourly = [];
    for (const d of ['2026-12-14', '2026-12-15', '2026-12-16']) {
      for (let h = 0; h < 24; h += 1) {
        // Storm at 20:00 on Dec 15 (9h after 10:00-11:00 visit: outside 4h forecast tail, inside 24h).
        const rainChance = d === '2026-12-15' && h === 20 ? 85 : 5;
        dryHourly.push({ startTime: `${d}T${String(h).padStart(2, '0')}:00:00-05:00`, rainChance });
      }
    }
    // No observed rain + storm 9h later -> NOT flagged (keeps 4h forecast rule, zero card spam).
    const noSpam = run({
      today,
      scheduledDate: '2026-12-15',
      windowStart: '10:00',
      windowEnd: '11:00',
      visit: visit({ service_type: 'One-Time Lawn Care Service', lat: 27.3364, lng: -82.5307 }),
      catalogRow: { service_key: 'lawn_care_one_time' },
    }, { hourlyRain: async () => dryHourly, recentObservedRain: async () => null });
    expect(await noSpam.result).toEqual({ flagged: false, reason: 'not_wet' });

    // Observed 0.30" rain 19h before the visit -> FLAGGED with observed_rain details.
    const obsSnap = { updatedAt: today.toISOString(), days: { '2026-12-14': { SRQ: { 15: 0.30 } } } };
    const obsRun = run({
      today,
      scheduledDate: '2026-12-15',
      windowStart: '10:00',
      windowEnd: '11:00',
      visit: visit({ service_type: 'One-Time Lawn Care Service', lat: 27.3364, lng: -82.5307 }),
      catalogRow: { service_key: 'lawn_care_one_time' },
    }, { hourlyRain: async () => dryHourly, recentObservedRain: async () => obsSnap });
    expect(await obsRun.result).toEqual({ flagged: true, reason: 'observed_rain', observedInches: 0.3 });
    expect(obsRun.notifyAdmin).toHaveBeenCalledTimes(1);
    expect(obsRun.notifyAdmin.mock.calls[0][2].detail).toContain('0.30" of rain inside the prior 24 hours');
  });
});
