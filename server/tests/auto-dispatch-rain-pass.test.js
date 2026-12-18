/**
 * Auto-dispatch rain pass (owner 2026-10-08, GATE_AUTO_DISPATCH_RAIN_PASS,
 * dark). A booked outdoor visit whose hourly chance of rain reaches the seasonal
 * move threshold (70% wet season Jun–Oct, 60% dry season Nov–May, owner 2026-12-02)
 * gets one admin notice naming a dry, open hour on the same date. Nothing for
 * rain-OK work, a chance under threshold, a visit about to start, a date past the
 * 3 days, or the gate off. The pass never moves a visit.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

// The default forecast read is NWS only: the paid Open-Meteo backup must never be reached.
jest.mock('../services/weather-forecast', () => {
  const actual = jest.requireActual('../services/weather-forecast');
  return {
    getNwsHourlyRain: jest.fn(),
    getHourlyRainOutlook: jest.fn(),
    getOpenMeteoHourlyBackup: jest.fn(async () => null),
    getNwsActiveAlerts: jest.fn(async () => []),
    getNwsHourlyRainPatient: (...args) => actual.getNwsHourlyRainPatient(...args),
    parseHasThunder: (...args) => actual.parseHasThunder(...args),
    alertOverlapsWindow: (...args) => actual.alertOverlapsWindow(...args),
    classifyNwsAlertEvent: (...args) => actual.classifyNwsAlertEvent(...args),
  };
});
const weather = require('../services/weather-forecast');

const { runRainPass, planRainPass, MOVE_PCT, DRY_SEASON_MOVE_PCT, movePctForDate, _test } = require('../services/auto-dispatch/rain-pass');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const TODAY = etDateString();
const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${TODAY}T12:00`), n));
const D1 = dayOffset(1);
const NOW = parseETDateTime(`${TODAY}T04:30`);
// Every date: 13:00-17:00 read 80%; every other hour 10%.
const hourlyFor = (wetHours = [13, 14, 15, 16, 17]) => [0, 1, 2, 3].flatMap((d) => Array.from({ length: 24 }, (_, h) => ({
  startTime: `${dayOffset(d)}T${String(h).padStart(2, '0')}:00:00-04:00`, rainChance: wetHours.includes(h) ? 80 : 10,
})));
const stop = (extra = {}) => ({
  id: 'visit-1', customer_id: 'cust-1', service_type: 'Quarterly Pest Control Service', service_key_snapshot: 'pest_general_quarterly',
  technician_id: 'tech-1', status: 'confirmed', scheduled_date: D1, window_start: '14:00:00', window_end: '15:00:00',
  point: { lat: 27.4, lng: -82.4 },
  ...extra,
});

function deps(rows, extra = {}) {
  return {
    loadStops: jest.fn(async () => _test.groupStops(rows, extra.addOns || [])),
    withCatalogKeys: jest.fn(async (items) => items.map((item) => ({ name: item.name, serviceKey: item.serviceKey, findingsType: null }))),
    ...(extra.nwsOnly ? {} : { hourlyRain: jest.fn(async () => hourlyFor()) }),
    rainOut: { loadOccupancy: jest.fn(async () => ({ rows: [] })), conflictsForTarget: jest.fn(() => []) },
    dayHours: { DAY_START_HOUR: 8, DAY_END_HOUR: 17 },
    customerName: jest.fn(async () => 'Test Person'),
    raiseAdminAlert: jest.fn(async () => ({ notification: { id: 'n1' } })),
    episodes: { openAdminAlertKeys: jest.fn(async () => []), closeAdminAlertKeys: jest.fn(async () => 1) },
    keysRungToday: jest.fn(async () => []),
    observedRain: null,
    ...extra,
  };
}

describe('auto-dispatch rain pass', () => {
  afterEach(() => { delete process.env.GATE_AUTO_DISPATCH_RAIN_PASS; });

  test('gate off: nothing is read and nothing is sent', async () => {
    const d = deps([stop()]);
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toEqual({ ran: false, reason: 'gate_off' });
    expect(d.loadStops).not.toHaveBeenCalled();
    expect(d.raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('an outdoor visit in rain gets one notice that names the nearest dry open hour and passes the admin-alert rule', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([stop()]);
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toEqual({ ran: true, checked: 1, wet: 1, noticed: 1, deferred: 0, closed: 0 });
    expect(d.raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = d.raiseAdminAlert.mock.calls[0];
    expect(category).toBe('schedule');
    const composed = require('../services/admin-alert-compose').composeAdminAlert(spec);
    expect(composed.headline).toMatch(/^Schedule — move .*wet visit/);
    // 10:00 is the last start whose work hour and two drying hours end before the 13:00 rain.
    expect(composed.why).toMatch(/2:00 PM has 80% rain; 10:00 AM is dry and open\.$/);
    expect(spec.link).toBe(`/admin/dispatch?tab=schedule&date=${D1}&appointment=visit-1`);
    expect(opts.dedupeKey).toBe(`rain-pass:tech:tech-1:${D1}`);
    // A later run rewrites the standing notice (a new chance, a new dry hour) and never rings it again.
    expect(opts.refreshOnDedupe).toBe(true);
    expect(opts.ringOnRefresh({}, { autoCleared: false })).toBe(false);
    // The one refresh that rings: the pass closed the notice as dry and the rain is back.
    expect(opts.ringOnRefresh({}, { autoCleared: true })).toBe(true);
    // Rings under the admin bell policy unless the owner turned the category off; a test customer is suppressed centrally.
    expect(opts.bellDefault).toBe(true);
    expect(opts.metadata.customerId).toBe('cust-1');
    expect(opts.metadata).not.toHaveProperty('retired');
    expect(opts.dedupeVersion).toBe(`run:${NOW.toISOString()}`);
    // The relevance sweep reads these to close the notice when the visit moves.
    expect(opts.metadata).toMatchObject({ scheduledServiceId: 'visit-1', scheduled_date: D1, window_start: '14:00', proposed_start: '10:00' });
  });

  test('the proposed hour skips one another stop of the technician holds', async () => {
    const d = deps([stop()]);
    d.rainOut.conflictsForTarget = jest.fn((_snapshot, _id, _date, window) => (window.start === '10:00' ? [{ id: 'other' }] : []));
    const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
    expect(row).toMatchObject({ wet: true, peak: 80, proposal: '09:00' });
    expect(d.rainOut.conflictsForTarget.mock.calls[0][4]).toEqual({ excludeServiceIds: ['visit-1'], technicianId: 'tech-1' });
  });

  test('rain all day: the notice says there is no dry open hour', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([stop()], { hourlyRain: jest.fn(async () => hourlyFor(Array.from({ length: 24 }, (_, h) => h))) });
    await runRainPass({ now: NOW, db: {}, deps: d });
    const [, spec, opts] = d.raiseAdminAlert.mock.calls[0];
    expect(require('../services/admin-alert-compose').composeAdminAlert(spec).why).toMatch(/has 80% rain; no dry open hour that day\.$/);
    expect(opts.metadata.proposed_start).toBeNull();
  });

  test.each([
    ['rain-OK work', stop({ service_type: 'WDO Inspection', service_key_snapshot: 'wdo_inspection' }), {}, 'not_outdoor'],
    ['a chance under the move threshold', stop(), { hourlyRain: jest.fn(async () => hourlyFor().map((h) => ({ ...h, rainChance: Math.min(h.rainChance, 55) }))) }, 'not_wet'],
    ['a dry morning visit', stop({ window_start: '09:00:00', window_end: '10:00:00' }), {}, 'not_wet'],
    ['a date past the 3 days', stop({ scheduled_date: dayOffset(3) }), {}, 'past_horizon'],
    ['no forecast', stop(), { hourlyRain: jest.fn(async () => null) }, 'no_forecast'],
    ['no point for the visit', stop({ point: null }), {}, 'no_point'],
    ['a point outside the service area', stop({ point: { lat: 40.7, lng: -74 } }), {}, 'no_point'],
  ])('no notice for %s', async (_label, visit, extra, reason) => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([visit], extra);
    const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
    expect(row).toMatchObject({ wet: false, reason });
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 0, noticed: 0 });
    expect(d.raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('a visit that starts within two hours today is left to storm watch', async () => {
    const d = deps([stop({ scheduled_date: TODAY })]);
    const [row] = await planRainPass({ now: parseETDateTime(`${TODAY}T12:30`), db: {}, deps: d });
    expect(row).toMatchObject({ wet: false, reason: 'too_soon' });
  });

  test('a shared stop is judged across every service on it, each at its real length', async () => {
    // Pest 11:00-12:00, then lawn stored 12:00-13:00 but two hours long (4 h lawn drying).
    const d = deps([
      stop({ window_start: '11:00:00', window_end: '12:00:00', visit_id: 'stop-1' }),
      stop({ id: 'visit-2', service_type: 'Lawn Care', service_key_snapshot: 'lawn_care_monthly', window_start: '12:00:00', window_end: '13:00:00', estimated_duration_minutes: 120, visit_id: 'stop-1' }),
    ], { hourlyRain: jest.fn(async () => hourlyFor([15, 16, 17])) });
    const rows = await planRainPass({ now: NOW, db: {}, deps: d });
    expect(rows).toHaveLength(1);
    // 11:00-14:00 of work + 4 h lawn drying hits the 15:00 rain. Three hours of work and four
    // of drying fit before 15:00 only from 08:00.
    expect(rows[0]).toMatchObject({ wet: true, peak: 80, proposal: '08:00', afterHours: 4 });
    expect(d.rainOut.conflictsForTarget.mock.calls[0][4]).toEqual({ excludeServiceIds: ['visit-1', 'visit-2'], technicianId: 'tech-1' });
  });

  test('two services stored in the same hour on one stop are done one after the other', async () => {
    // Both stored 10:00-11:00 with a 30-minute estimate: the stored hour is the
    // work (the route's own duration rule), so two hours, drying through
    // 14:00, in the 13:00 rain.
    const d = deps([
      stop({ window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30, visit_id: 'stop-1' }),
      stop({ id: 'visit-2', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 30, visit_id: 'stop-1' }),
    ]);
    const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
    expect(row).toMatchObject({ wet: true, peak: 80, proposal: '09:00' });
  });

  test('the budget is for the whole day: a run after six notices today rings four more tech-day alerts', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps(
      Array.from({ length: 7 }, (_, i) => stop({ id: `visit-${i}`, technician_id: `tech-${i}` })),
      { keysRungToday: jest.fn(async () => Array.from({ length: 6 }, (_, i) => `rain-pass:tech:earlier-${i}:${D1}`)) },
    );
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 7, noticed: 4, deferred: 3 });
  });

  test('a notice rings once a day: closed and wet again the same day, it waits for a later day', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([stop()], { keysRungToday: jest.fn(async () => [`rain-pass:tech:tech-1:${D1}`]) });
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 1, noticed: 0, deferred: 1 });
    expect(d.raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('a reorder of the day does not change which row stands for a stop', () => {
    const pair = (order1, order2) => _test.groupStops([
      stop({ id: 'visit-b', visit_id: 'stop-1', route_order: order1 }), stop({ id: 'visit-a', visit_id: 'stop-1', route_order: order2 }),
    ])[0];
    expect(pair(1, 2).id).toBe('visit-a');
    expect(pair(2, 1).id).toBe('visit-a');
  });

  test('a storm rings at most ten new tech-day notices a day; a standing notice is rewritten outside the budget', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const rows = Array.from({ length: 13 }, (_, i) => stop({ id: `visit-${i}`, technician_id: `tech-${i}` }));
    const d = deps(rows);
    d.episodes.openAdminAlertKeys = jest.fn(async () => [`rain-pass:tech:tech-12:${D1}`]);
    d.raiseAdminAlert = jest.fn(async (_category, _spec, opts) => (opts.dedupeKey.includes('tech-12:')
      ? { notification: { id: 'old' }, deduped: true, refreshed: true, rung: false } : { notification: { id: 'new' } }));
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toEqual({ ran: true, checked: 13, wet: 13, noticed: 10, deferred: 2, closed: 0 });
    // The standing notice is rewritten with no version: only its content can change it.
    const standingOpts = d.raiseAdminAlert.mock.calls.find(([, , opts]) => opts.dedupeKey.includes('tech-12:'))[2];
    expect(standingOpts.dedupeVersion).toBeUndefined();
    // A quiet rewrite does not use the budget: it stamps no ring day.
    expect(standingOpts.metadata).not.toHaveProperty('rang_on');
    expect(d.raiseAdminAlert).toHaveBeenCalledTimes(11);
  });

  test('a standing notice is closed when its visit reads dry, and kept when its forecast cannot be read', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const key = (tech) => `rain-pass:tech:${tech}:${D1}`;
    const allDry = hourlyFor([]);
    const d = deps([stop({ technician_id: 'tech-1' }), stop({ id: 'visit-2', technician_id: 'tech-2', point: { lat: 27.5, lng: -82.4 } })], {
      // visit-2's point has no reading for 15:00.
      hourlyRain: jest.fn(async (lat) => (lat === 27.5 ? allDry.filter((h) => !h.startTime.startsWith(`${D1}T15`)) : allDry)),
    });
    d.episodes.openAdminAlertKeys = jest.fn(async () => [key('tech-1'), key('tech-2')]);
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 0, noticed: 0, closed: 1 });
    expect(d.episodes.closeAdminAlertKeys.mock.calls[0].slice(1, 3)).toEqual([[key('tech-1')], 'no_longer_in_rain']);
  });

  test('an add-on that is outdoor work makes a rain-OK visit outdoor', async () => {
    const wdo = stop({ service_type: 'WDO Inspection', service_key_snapshot: 'wdo_inspection' });
    const addOns = [{ scheduled_service_id: 'visit-1', service_name: 'Mosquito Treatment', service_key_snapshot: 'mosquito_one_time' }];
    expect((await planRainPass({ now: NOW, db: {}, deps: deps([wdo]) }))[0]).toMatchObject({ wet: false, reason: 'not_outdoor' });
    expect((await planRainPass({ now: NOW, db: {}, deps: deps([wdo], { addOns }) }))[0]).toMatchObject({ wet: true, work: 'Mosquito Treatment' });
  });

  test('the notice names the service that needs dry weather, not the rain-OK visit it rides on', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const wdo = stop({ service_type: 'WDO Inspection', service_key_snapshot: 'wdo_inspection' });
    const d = deps([wdo], { addOns: [{ scheduled_service_id: 'visit-1', service_name: 'Mosquito Treatment', service_key_snapshot: 'mosquito_one_time' }] });
    await runRainPass({ now: NOW, db: {}, deps: d });
    const [, spec, opts] = d.raiseAdminAlert.mock.calls[0];
    expect(spec.why).toMatch(/^Mosquito Treatment /);
    expect(opts.detail).toMatch(/Mosquito Treatment/);
  });

  test('a standing notice is closed when its visit becomes rain-OK work', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([stop({ service_type: 'WDO Inspection', service_key_snapshot: 'wdo_inspection' })]);
    d.episodes.openAdminAlertKeys = jest.fn(async () => [`rain-pass:tech:tech-1:${D1}`]);
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 0, closed: 1 });
  });

  test('a standing notice whose visit is no longer on that slot (moved, parked, under way, cancelled) is closed', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    // The pass reads only live visits: tech-1's old visit is gone, while tech-9 still has a wet stop.
    const d = deps([stop({ id: 'visit-9', technician_id: 'tech-9' })]);
    const gone = `rain-pass:tech:tech-1:${D1}`;
    d.episodes.openAdminAlertKeys = jest.fn(async () => [gone, `rain-pass:tech:tech-9:${D1}`]);
    d.raiseAdminAlert = jest.fn(async () => ({ notification: { id: 'old' }, deduped: true }));
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 1, noticed: 0, closed: 1 });
    expect(d.episodes.closeAdminAlertKeys.mock.calls[0][1]).toEqual([gone]);
  });

  test('a notice the pass closed rings again when its visit is wet on that slot again', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([stop()]);
    d.raiseAdminAlert = jest.fn(async () => ({ notification: { id: 'old' }, deduped: true, refreshed: true, rung: true }));
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 1, noticed: 1 });
    const [, , opts] = d.raiseAdminAlert.mock.calls[0];
    expect(opts.dedupeVersion).toBe(`run:${NOW.toISOString()}`);
    // A comeback keeps the row's created_at, so the ring's day is stamped for the day's budget.
    expect(opts.metadata.rang_on).toBe(TODAY);
  });

  test('a grouped stop consolidates into one tech-day key regardless of member order', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([stop({ visit_id: 'stop-1' }), stop({ id: 'visit-0', visit_id: 'stop-1' })]);
    await runRainPass({ now: NOW, db: {}, deps: d });
    expect(d.raiseAdminAlert.mock.calls[0][2].dedupeKey).toBe(`rain-pass:tech:tech-1:${D1}`);
  });

  test('two rows of one customer at the same premise, point and window with no visit id are one stop, with no phantom hour', async () => {
    const premise = { visit_id: null, lat: '27.4', lng: '-82.4', service_address_line1: '1 Test St', service_address_zip: '34201', service_address_city: 'Bradenton', window_start: '09:00:00', window_end: '10:00:00' };
    const d = deps(
      [stop(premise), stop({ ...premise, id: 'visit-2', service_type: 'Lawn Care', service_key_snapshot: 'lawn_care_monthly' })],
      { hourlyRain: jest.fn(async () => hourlyFor([14, 15, 16])) },
    );
    const rows = await planRainPass({ now: NOW, db: {}, deps: d });
    expect(rows).toHaveLength(1);
    // One hour of work from 09:00, drying 4 h to 14:00: dry. Two separate hours would have reached the 14:00 rain.
    expect(rows[0]).toMatchObject({ wet: false, reason: 'not_wet', afterHours: 4 });
    expect(rows[0].visit.memberIds).toEqual(['visit-1', 'visit-2']);
  });

  test('lawn sprays check 4 hours after visit end while pest keeps 2 hours', async () => {
    // Rain at 13:00 (3 hours after a 09:00-10:00 visit ends): wet for lawn (4 h tail), dry for pest (2 h tail).
    const lawn = stop({ id: 'v-lawn', service_type: 'Every 6 Weeks Lawn Care Service', service_key_snapshot: 'lawn_care_6wk', window_start: '09:00:00', window_end: '10:00:00' });
    const pest = stop({ id: 'v-pest', service_type: 'Quarterly Pest Control', service_key_snapshot: 'pest_general_quarterly', window_start: '09:00:00', window_end: '10:00:00', technician_id: 'tech-2' });
    const d = deps([lawn, pest], { hourlyRain: jest.fn(async () => hourlyFor([13, 14, 15])) });
    const rows = await planRainPass({ now: NOW, db: {}, deps: d });
    const lawnRow = rows.find((r) => r.visit.id === 'v-lawn');
    const pestRow = rows.find((r) => r.visit.id === 'v-pest');
    expect(lawnRow).toMatchObject({ wet: true, reason: 'wet', peak: 80, afterHours: 4, proposal: '08:00' });
    expect(pestRow).toMatchObject({ wet: false, reason: 'not_wet', afterHours: 2 });
  });

  test('two co-visits of one customer at two properties in the same hour stay two stops with their own rows', () => {
    const at = (line1, lat) => ({ visit_id: null, lat, lng: '-82.4', service_address_line1: line1, service_address_zip: '34201', service_address_city: 'Bradenton', window_start: '09:00:00', window_end: '10:00:00' });
    const stops = _test.groupStops([
      stop({ ...at('1 Test St', '27.4'), id: 'a1' }), stop({ ...at('1 Test St', '27.4'), id: 'a2' }),
      stop({ ...at('9 Other Ave', '27.5'), id: 'b1' }), stop({ ...at('9 Other Ave', '27.5'), id: 'b2' }),
    ]);
    expect(stops.map((s) => s.memberIds)).toEqual([['a1', 'a2'], ['b1', 'b2']]);
  });

  test('a failed run resolves as an error, which the scheduler turns into a failed job', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const d = deps([stop()], { loadStops: jest.fn(async () => { throw new Error('db down'); }) });
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toEqual({ ran: false, reason: 'error', error: 'db down' });
  });

  test('the visit read selects what the route model needs for a stop and its minutes', () => {
    expect(_test.VISIT_COLUMNS).toEqual(expect.arrayContaining(['visit_id', 'route_order', 'created_at', 'is_recurring', 'is_callback', 'service_address_line1', 'lat', 'lng']));
  });

  test('the forecast point: the visit stamp, then a matching property, and the primary home only with no property link', () => {
    // The query hands over the property and customer columns only while their address matches the visit stamp.
    const home = { customer_lat: '27.40', customer_lng: '-82.40', customer_zip: '34201' };
    const property = { property_id: 'p1', property_lat: '27.60', property_lng: '-82.60', property_zip: '34221' };
    // Each point keeps its own ZIP: a stamped point with no stamped ZIP borrows none.
    expect(_test.pickPoint({ ...home, ...property, stamped_lat: '27.50', stamped_lng: '-82.50' })).toEqual({ lat: 27.5, lng: -82.5, zip: null });
    expect(_test.pickPoint({ ...home, ...property })).toEqual({ lat: 27.6, lng: -82.6, zip: '34221' });
    // Linked to a property with no usable point: never the customer's primary home.
    expect(_test.pickPoint({ ...home, property_id: 'p1', property_lat: null, property_lng: null })).toBeNull();
    expect(_test.pickPoint({ ...home, property_id: null })).toEqual({ lat: 27.4, lng: -82.4, zip: '34201' });
    // A half or zero stamp is no point: the next source gives a whole pair, never one axis.
    expect(_test.pickPoint({ ...home, property_id: null, stamped_lat: '27.50', stamped_lng: null })).toEqual({ lat: 27.4, lng: -82.4, zip: '34201' });
    expect(_test.pickPoint({ ...home, ...property, stamped_lat: 0, stamped_lng: 0 })).toEqual({ lat: 27.6, lng: -82.6, zip: '34221' });
  });

  test('a point in the excluded inland part of the area box needs a ZIP the area serves', async () => {
    const { DESOTO_EXCLUSION: box } = require('../services/service-area');
    const inland = { lat: (box.latMin + box.latMax) / 2, lng: (box.lngMin + box.lngMax) / 2 };
    const verdict = async (zip) => (await planRainPass({ now: NOW, db: {}, deps: deps([stop({ point: { ...inland, zip } })]) }))[0];
    expect(await verdict('34266')).toMatchObject({ wet: false, reason: 'no_point' });
    expect(await verdict(null)).toMatchObject({ wet: false, reason: 'no_point' });
  });

  test('a date column value (a Date at UTC midnight) keeps its calendar date', async () => {
    const d = deps([stop({ scheduled_date: new Date(`${D1}T00:00:00Z`) })]);
    const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
    expect(row).toMatchObject({ wet: true, date: D1 });
  });

  test('an hour with no reading is never taken for a dry hour', () => {
    const hourly = hourlyFor().filter((h) => !h.startTime.startsWith(`${D1}T11`));
    expect(_test.spanRain(hourly, D1, 9 * 60, 10 * 60)).toEqual({ peak: 10, complete: false });
    expect(_test.spanRain(hourly, D1, 8 * 60, 9 * 60)).toEqual({ peak: 10, complete: true });
  });

  test('a failed notice does not stop the next one, and a repeat of a standing notice is not counted', async () => {
    process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
    const raiseAdminAlert = jest.fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({ notification: { id: 'n1' }, deduped: true });
    const d = deps([stop({ technician_id: 'tech-1' }), stop({ id: 'visit-2', technician_id: 'tech-2' })], { raiseAdminAlert });
    expect(await runRainPass({ now: NOW, db: {}, deps: d })).toEqual({ ran: true, checked: 2, wet: 2, noticed: 0, deferred: 0, closed: 0 });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(2);
  });

  describe('2026-12-01 rain dispatch fixes: too_soon retention, live ASOS observed rain, and 1 bell per tech', () => {
    test('too_soon never auto-closes a standing bell right before rain hits', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      const d = deps([stop({ scheduled_date: TODAY, window_start: '09:00:00', window_end: '10:00:00' })], {
        leadMinutes: 120,
      });
      d.episodes.openAdminAlertKeys = jest.fn(async () => [`rain-pass:tech:tech-1:${TODAY}`, `rain-pass:visit-1:${TODAY}:09:00`]);
      const res = await runRainPass({ now: parseETDateTime(`${TODAY}T07:30`), db: {}, deps: d });
      expect(res.closed).toBe(0);
      expect(d.episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    });

    test('live airport ASOS observed rain/thunder keeps today wet even when NWS reads 55% with no thunder tag', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      const subThreshold = hourlyFor([]).map((h) => ({ ...h, rainChance: 55 }));
      const d = deps([stop({ scheduled_date: TODAY, window_start: '10:00:00', window_end: '11:00:00' })], {
        hourlyRain: jest.fn(async () => subThreshold),
        observedRain: jest.fn(async () => ({ SRQ: { 8: 0.15, 9: 0.50 }, _thunder: { SRQ: { 9: true } } })),
      });
      const res = await runRainPass({ now: parseETDateTime(`${TODAY}T09:00`), db: {}, deps: d });
      expect(res).toMatchObject({ ran: true, wet: 1, noticed: 1 });
      const [, spec] = d.raiseAdminAlert.mock.calls[0];
      expect(spec.why).toMatch(/observed thunderstorm/i);
    });

    test('consolidates multiple wet stops into 1 bell per tech and holds today until 1h before first wet stop', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      const wetAllDay = hourlyFor([8, 9, 10, 11, 12, 13, 14]);
      const todayStops = [
        stop({ id: 'a1', technician_id: 'adam', scheduled_date: TODAY, window_start: '08:00:00', window_end: '09:00:00' }),
        stop({ id: 'a2', technician_id: 'adam', scheduled_date: TODAY, window_start: '09:00:00', window_end: '10:00:00' }),
        stop({ id: 'a3', technician_id: 'adam', scheduled_date: TODAY, window_start: '10:00:00', window_end: '11:00:00' }),
        stop({ id: 'b1', technician_id: 'tech2', scheduled_date: TODAY, window_start: '09:00:00', window_end: '10:00:00' }),
      ];
      // At 5:30 AM, both techs are > 60 min before first stop -> held (0 rung, 2 deferred)
      const early = deps(todayStops, { hourlyRain: jest.fn(async () => wetAllDay), observedRain: jest.fn(async () => null) });
      expect(await runRainPass({ now: parseETDateTime(`${TODAY}T05:30`), db: {}, deps: early })).toMatchObject({ wet: 4, noticed: 0, deferred: 2 });
      // At 7:00 AM, Adam (8 AM first stop) rings 1 consolidated bell for all 3 stops; Tech 2 (9 AM) still holds until 8 AM
      const seven = deps(todayStops, { hourlyRain: jest.fn(async () => wetAllDay), observedRain: jest.fn(async () => null) });
      expect(await runRainPass({ now: parseETDateTime(`${TODAY}T07:00`), db: {}, deps: seven })).toMatchObject({ wet: 4, noticed: 1, deferred: 1 });
      expect(seven.raiseAdminAlert).toHaveBeenCalledTimes(1);
      expect(seven.raiseAdminAlert.mock.calls[0][2].dedupeKey).toBe(`rain-pass:tech:adam:${TODAY}`);
      expect(seven.raiseAdminAlert.mock.calls[0][2].metadata.wet_count).toBe(3);
    });
  });

  describe('the default forecast read (no hourlyRain dep): free NWS only', () => {
    const wetStop = (extra) => stop({ point: { lat: 27.4, lng: -82.4 }, ...extra });
    beforeEach(() => { weather.getNwsHourlyRain.mockReset(); weather.getHourlyRainOutlook.mockReset(); });

    test('reads NWS with the long wait, never the paid backup', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      weather.getNwsHourlyRain.mockResolvedValue(hourlyFor());
      const [row] = await planRainPass({ now: NOW, db: {}, deps: deps([wetStop()], { nwsOnly: true }) });
      expect(row).toMatchObject({ wet: true, peak: 80 });
      expect(weather.getNwsHourlyRain).toHaveBeenCalledTimes(1);
      expect(weather.getNwsHourlyRain).toHaveBeenCalledWith(27.4, -82.4, { fetchTimeoutMs: 10000 });
      expect(weather.getHourlyRainOutlook).not.toHaveBeenCalled();
    });

    test('an unanswered area is asked once more, then the stop reads no_forecast (never dry)', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      weather.getNwsHourlyRain.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(hourlyFor());
      const [retried] = await planRainPass({ now: NOW, db: {}, deps: deps([wetStop()], { nwsOnly: true }) });
      expect(retried).toMatchObject({ wet: true });
      expect(weather.getNwsHourlyRain).toHaveBeenCalledTimes(2);

      weather.getNwsHourlyRain.mockReset();
      weather.getNwsHourlyRain.mockResolvedValue(null);
      const d = deps([wetStop()], { nwsOnly: true });
      const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
      expect(row).toMatchObject({ wet: false, reason: 'no_forecast' });
      expect(weather.getNwsHourlyRain).toHaveBeenCalledTimes(2);
      expect(weather.getHourlyRainOutlook).not.toHaveBeenCalled();
      expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 0, noticed: 0 });
      expect(d.raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('each forecast area is read once per run, a failed one included', async () => {
      weather.getNwsHourlyRain.mockImplementation(async (lat) => (lat > 27.45 ? null : hourlyFor()));
      const rows = await planRainPass({
        now: NOW, db: {},
        deps: deps([wetStop(), wetStop({ id: 'v2', point: { lat: 27.401, lng: -82.401 } }), wetStop({ id: 'v3', point: { lat: 27.5, lng: -82.4 } }), wetStop({ id: 'v4', point: { lat: 27.5, lng: -82.4 } })], { nwsOnly: true }),
      });
      expect(rows.filter((r) => r.wet)).toHaveLength(2);
      expect(rows.filter((r) => r.reason === 'no_forecast')).toHaveLength(2);
      // area A once; area B twice (its one retry) and no more.
      expect(weather.getNwsHourlyRain).toHaveBeenCalledTimes(3);
    });

    test('NWS down: after two unread areas the run asks no more and the rest read no_forecast', async () => {
      weather.getNwsHourlyRain.mockResolvedValue(null);
      const rows = await planRainPass({
        now: NOW, db: {},
        deps: deps([
          wetStop(), wetStop({ id: 'v2', point: { lat: 27.5, lng: -82.4 } }),
          wetStop({ id: 'v3', point: { lat: 27.6, lng: -82.4 } }), wetStop({ id: 'v4', point: { lat: 27.3, lng: -82.4 } }),
        ], { nwsOnly: true }),
      });
      expect(rows.every((r) => r.reason === 'no_forecast')).toBe(true);
      // two areas, two tries each; the third and fourth areas are asked the cache only.
      expect(weather.getNwsHourlyRain).toHaveBeenCalledTimes(6);
      expect(weather.getNwsHourlyRain.mock.calls.slice(4).map((c) => c[2])).toEqual([{ cacheOnly: true }, { cacheOnly: true }]);
      expect(weather.getHourlyRainOutlook).not.toHaveBeenCalled();
    });

    test('after the cutoff a fresh cached NWS answer still counts', async () => {
      weather.getNwsHourlyRain.mockImplementation(async (lat, lng, opts) => (opts && opts.cacheOnly && lat < 27.45 ? hourlyFor() : null));
      const rows = await planRainPass({
        now: NOW, db: {},
        deps: deps([
          wetStop(), wetStop({ id: 'v2', point: { lat: 27.5, lng: -82.4 } }),
          wetStop({ id: 'v4', point: { lat: 27.6, lng: -82.4 } }),
        ], { nwsOnly: true }),
      });
      // Stops are judged v2, v4, then visit-1: two areas fail, then visit-1's area is read from the cache only.
      expect(weather.getNwsHourlyRain.mock.calls.at(-1)).toEqual([27.4, -82.4, { cacheOnly: true }]);
      expect(rows.find((r) => r.visit.id === 'visit-1')).toMatchObject({ wet: true });
      expect(rows.filter((r) => r.reason === 'no_forecast')).toHaveLength(2);
    });
  });

  describe('thunder, tropical storms, and alert-only heat/wind advisories (owner 2026-11-26)', () => {
    test('thunderstorms at 50% PoP trigger a storm move and dryStart skips thunder hours at >= 40%', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      const hourly = hourlyFor([]).map((h) => {
        if (h.startTime.startsWith(`${D1}T14`)) return { ...h, rainChance: 55, hasThunder: true, shortForecast: 'Chance Showers And Thunderstorms' };
        if (h.startTime.startsWith(`${D1}T10`)) return { ...h, rainChance: 40, hasThunder: true, shortForecast: 'Chance Thunderstorms' };
        return h;
      });
      const d = deps([stop()], { hourlyRain: jest.fn(async () => hourly), activeAlerts: jest.fn(async () => []) });
      const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
      expect(row).toMatchObject({ wet: true, reason: 'storm', hasThunder: true, stormLabel: 'thunderstorms' });
      // 10:00 has thunder at 40% (and 08:00/09:00 drying window touches 10:00), so candidate start must avoid 10:00.
      expect(row.proposal).not.toBe('10:00');
      await runRainPass({ now: NOW, db: {}, deps: d });
      expect(d.raiseAdminAlert).toHaveBeenCalledTimes(1);
      const [, spec] = d.raiseAdminAlert.mock.calls[0];
      expect(spec.why).toMatch(/thunderstorms/i);
    });

    test('active Tropical Storm Warning marks a dry-looking visit wet for storm movement', async () => {
      const hourly = hourlyFor([]); // 10% rain all day
      const tsAlert = {
        event: 'Tropical Storm Warning',
        category: 'tropical_storm',
        moveTrigger: true,
        onset: `${D1}T06:00:00-04:00`,
        expires: `${D1}T22:00:00-04:00`,
      };
      const d = deps([stop()], { hourlyRain: jest.fn(async () => hourly), activeAlerts: jest.fn(async () => [tsAlert]) });
      const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
      expect(row).toMatchObject({
        wet: true,
        reason: 'storm',
        stormLabel: 'Tropical Storm Warning',
        severeAlerts: ['Tropical Storm Warning'],
        proposal: null,
      });
    });

    test('Heat Advisory and Wind Advisory stay informational only and never mark a dry visit wet', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      const hourly = hourlyFor([]); // 10% rain all day
      const advisories = [
        { event: 'Heat Advisory', category: 'heat_advisory', moveTrigger: false, onset: `${D1}T11:00:00-04:00`, expires: `${D1}T19:00:00-04:00` },
        { event: 'Wind Advisory', category: 'wind_advisory', moveTrigger: false, onset: `${D1}T11:00:00-04:00`, expires: `${D1}T19:00:00-04:00` },
      ];
      const d = deps([stop()], { hourlyRain: jest.fn(async () => hourly), activeAlerts: jest.fn(async () => advisories) });
      const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
      expect(row).toMatchObject({ wet: false, reason: 'not_wet' });
      expect(row.advisories).toHaveLength(2);
      expect(await runRainPass({ now: NOW, db: {}, deps: d })).toMatchObject({ wet: 0, noticed: 0 });
      expect(d.raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('NWS outage falls back to Open-Meteo backup (including after the 2-area NWS cutoff) and detects WMO thunder', async () => {
      weather.getNwsHourlyRain.mockResolvedValue(null);
      const omThunder = hourlyFor([]).map((h) => (
        h.startTime.startsWith(`${D1}T14`) ? { ...h, rainChance: 55, hasThunder: true, source: 'open-meteo' } : { ...h, source: 'open-meteo' }
      ));
      const hourlyBackup = jest.fn(async () => omThunder);
      const rows = await planRainPass({
        now: NOW, db: {},
        deps: deps([
          stop(),
          stop({ id: 'v2', point: { lat: 27.5, lng: -82.4 } }),
          stop({ id: 'v3', point: { lat: 27.6, lng: -82.4 } }),
        ], { nwsOnly: true, hourlyBackup, activeAlerts: jest.fn(async () => []) }),
      });
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.wet === true && r.reason === 'storm' && r.hasThunder === true)).toBe(true);
      expect(hourlyBackup).toHaveBeenCalledTimes(3);
    });

    test('P1-8: thunder with null rainChance does not satisfy the >= 50% thunder move threshold', async () => {
      const hourly = hourlyFor([]).map((h) => (
        h.startTime.startsWith(`${D1}T14`) ? { ...h, rainChance: null, hasThunder: true } : h
      ));
      const d = deps([stop()], { hourlyRain: jest.fn(async () => hourly), activeAlerts: jest.fn(async () => []) });
      const [row] = await planRainPass({ now: NOW, db: {}, deps: d });
      expect(row.wet).toBe(false);
    });

    test('observed ASOS rain overrides only imminent visits (<=3h away), never dry afternoon stops', async () => {
      const now0900 = parseETDateTime(`${TODAY}T09:00`);
      const imminent = stop({ id: 'v-imm', scheduled_date: TODAY, window_start: '11:00:00', window_end: '12:00:00' });
      const afternoon = stop({ id: 'v-pm', scheduled_date: TODAY, window_start: '16:00:00', window_end: '17:00:00' });
      const obs = { SRQ: { 8: 0.25, 9: 0.15 } };
      const d = deps([imminent, afternoon], {
        hourlyRain: jest.fn(async () => hourlyFor([])), // dry forecast all day
        activeAlerts: jest.fn(async () => []),
        useObservedRain: true,
        observedRain: jest.fn(async () => obs),
      });
      const rows = await planRainPass({ now: now0900, db: {}, deps: d });
      expect(d.observedRain).toHaveBeenCalledTimes(1);
      expect(rows.find((r) => r.visit.id === 'v-imm')).toMatchObject({ wet: true, reason: 'observed_rain', proposal: '13:00' });
      expect(rows.find((r) => r.visit.id === 'v-pm')).toMatchObject({ wet: false, reason: 'not_wet' });
    });

    test('consolidated tech alert excludes internal demo customer visits so real customers are not suppressed', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      const demoVisit = stop({ id: 'v-demo', customer_id: '3274944a-f509-413c-9dee-a8b0cdb16493', scheduled_date: D1, window_start: '08:00:00', window_end: '09:00:00' });
      const realVisit = stop({ id: 'v-real', customer_id: 'cust-real-1', scheduled_date: D1, window_start: '10:00:00', window_end: '11:00:00' });
      const d = deps([demoVisit, realVisit], {
        hourlyRain: jest.fn(async () => hourlyFor([8, 10])),
        activeAlerts: jest.fn(async () => []),
      });
      await runRainPass({ now: NOW, db: {}, deps: d });
      expect(d.raiseAdminAlert).toHaveBeenCalledTimes(1);
      const [, spec, opts] = d.raiseAdminAlert.mock.calls[0];
      expect(spec.subject.id).toBe('v-real');
      expect(opts.metadata.customerId).toBe('cust-real-1');
      expect(opts.metadata.visit_ids).toEqual(['v-real']);
    });

    test('closeSettled preserves legacy per-stop rain alert keys when forecast is unreadable', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      const v1 = stop({ id: 'v-unread', scheduled_date: D1, window_start: '10:00:00', window_end: '11:00:00' });
      const legacyKey = `rain-pass:${v1.id}:${D1}:10:00`;
      const episodes = {
        openAdminAlertKeys: jest.fn(async () => new Set([legacyKey])),
        closeAdminAlertKeys: jest.fn(async () => {}),
      };
      const d = deps([v1], {
        hourlyRain: jest.fn(async () => null), // unreadable forecast -> no_forecast
        activeAlerts: jest.fn(async () => []),
        episodes,
      });
      await runRainPass({ now: NOW, db: {}, deps: d });
      expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    });

    test('closeSettled retains wet legacy per-stop alert when consolidated replacement is deferred by morning lead hold', async () => {
      process.env.GATE_AUTO_DISPATCH_RAIN_PASS = 'true';
      // 06:00 ET run on TODAY; wet stop at 08:00 ET -> consolidated bell defers until 07:00 ET
      const now0600 = parseETDateTime(`${TODAY}T06:00`);
      const v1 = stop({ id: 'v-legacy-wet', scheduled_date: TODAY, window_start: '08:00:00', window_end: '09:00:00' });
      const legacyKey = `rain-pass:${v1.id}:${TODAY}:08:00`;
      const episodes = {
        openAdminAlertKeys: jest.fn(async () => new Set([legacyKey])),
        closeAdminAlertKeys: jest.fn(async () => {}),
      };
      const d = deps([v1], {
        hourlyRain: jest.fn(async () => hourlyFor([8])),
        activeAlerts: jest.fn(async () => []),
        episodes,
      });
      const res = await runRainPass({ now: now0600, db: {}, deps: d });
      expect(res.deferred).toBe(1);
      expect(d.raiseAdminAlert).not.toHaveBeenCalled();
      expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
    });
  });

  describe('seasonal non-thunder move threshold (60% Nov-May dry season, 70% Jun-Oct wet season, owner 2026-12-02)', () => {
    const fixedHourly = (date, rainAt14, extraAt14 = {}) => Array.from({ length: 24 }, (_, h) => ({
      startTime: `${date}T${String(h).padStart(2, '0')}:00:00-05:00`,
      rainChance: h >= 13 && h <= 17 ? rainAt14 : 10,
      ...(h === 14 ? extraAt14 : {}),
    }));

    test('movePctForDate returns 60% for Nov-May, 70% for Jun-Oct, handles Dates and invalid inputs', () => {
      expect(DRY_SEASON_MOVE_PCT).toBe(60);
      expect(MOVE_PCT).toBe(70);
      for (const date of ['2026-11-01', '2026-12-01', '2027-01-15', '2027-02-15', '2027-03-15', '2027-04-15', '2027-05-31']) {
        expect(movePctForDate(date)).toBe(60);
      }
      for (const date of ['2026-06-01', '2026-07-15', '2026-08-15', '2026-09-15', '2026-10-31']) {
        expect(movePctForDate(date)).toBe(70);
      }
      expect(movePctForDate(new Date('2026-12-01T00:00:00Z'))).toBe(60);
      expect(movePctForDate(new Date('2026-08-15T00:00:00Z'))).toBe(70);
      // 9 PM ET on May 31 is June 1 UTC, but its ET calendar day is still May 31 (dry season).
      expect(movePctForDate(parseETDateTime('2026-05-31T21:00'))).toBe(60);
      expect(movePctForDate(null)).toBe(70);
      expect(movePctForDate(undefined)).toBe(70);
      expect(movePctForDate('not-a-date')).toBe(70);
      expect(movePctForDate('2026-13-01')).toBe(70);
      expect(movePctForDate(new Date('invalid'))).toBe(70);
    });

    test('dry season (Dec): triggers wet alert at 60% non-thunder, stays dry at 59%, keeps 50% thunder', async () => {
      const dryNow = parseETDateTime('2026-12-01T04:30');
      const dryDate = '2026-12-02';
      const judge = async (pct, extraAt14 = {}) => (await planRainPass({
        now: dryNow,
        db: {},
        deps: deps([stop({ scheduled_date: dryDate })], {
          hourlyRain: jest.fn(async () => fixedHourly(dryDate, pct, extraAt14)),
          activeAlerts: jest.fn(async () => []),
        }),
      }))[0];

      expect(await judge(60)).toMatchObject({ wet: true, reason: 'wet', peak: 60, proposal: '10:00' });
      expect(await judge(59)).toMatchObject({ wet: false, reason: 'not_wet', peak: 59 });
      expect(await judge(55, { hasThunder: true, shortForecast: 'Chance Thunderstorms' }))
        .toMatchObject({ wet: true, reason: 'storm', peak: 55, hasThunder: true });
      expect(await judge(65, { hasThunder: true, shortForecast: 'Chance Thunderstorms' }))
        .toMatchObject({ wet: true, reason: 'wet', peak: 65, hasThunder: true });
    });

    test('wet season (Aug): stays dry at 65% and 69% non-thunder, triggers at 70%, keeps 50% thunder', async () => {
      const wetNow = parseETDateTime('2026-08-14T04:30');
      const wetDate = '2026-08-15';
      const judge = async (pct, extraAt14 = {}) => (await planRainPass({
        now: wetNow,
        db: {},
        deps: deps([stop({ scheduled_date: wetDate })], {
          hourlyRain: jest.fn(async () => fixedHourly(wetDate, pct, extraAt14)),
          activeAlerts: jest.fn(async () => []),
        }),
      }))[0];

      expect(await judge(65)).toMatchObject({ wet: false, reason: 'not_wet', peak: 65 });
      expect(await judge(69)).toMatchObject({ wet: false, reason: 'not_wet', peak: 69 });
      expect(await judge(70)).toMatchObject({ wet: true, reason: 'wet', peak: 70, proposal: '10:00' });
      expect(await judge(65, { hasThunder: true, shortForecast: 'Chance Thunderstorms' }))
        .toMatchObject({ wet: true, reason: 'storm', peak: 65, hasThunder: true });
    });

    test('overnight drying spans use elapsed UTC hours across ET spring-forward and fall-back DST', () => {
      // Spring forward 2026-03-08: 02:00 EST does not exist (01:00-05:00 -> 03:00-04:00).
      const springHourly = [
        { startTime: '2026-03-07T23:00:00-05:00', rainChance: 10 },
        { startTime: '2026-03-08T00:00:00-05:00', rainChance: 10 },
        { startTime: '2026-03-08T01:00:00-05:00', rainChance: 15 },
        { startTime: '2026-03-08T03:00:00-04:00', rainChance: 80 },
      ];
      expect(_test.spanRain(springHourly, '2026-03-07', 23 * 60, 24 * 60, { afterHours: 3 })).toEqual({ peak: 80, complete: true });

      // Fall back 2026-11-01: two 01:00 hours (-04:00 EDT then -05:00 EST). Must check the second 01:00 hour!
      const fallHourly = [
        { startTime: '2026-10-31T23:00:00-04:00', rainChance: 10 },
        { startTime: '2026-11-01T00:00:00-04:00', rainChance: 10 },
        { startTime: '2026-11-01T01:00:00-04:00', rainChance: 15 },
        { startTime: '2026-11-01T01:00:00-05:00', rainChance: 85 },
      ];
      expect(_test.spanRain(fallHourly, '2026-10-31', 23 * 60, 24 * 60, { afterHours: 3 })).toEqual({ peak: 85, complete: true });

      // Bounded alert overlap even when hourly feed is null (today's expired warning never wets tomorrow).
      const expiredWarning = [{
        event: 'Severe Thunderstorm Warning', category: 'severe_thunderstorm', moveTrigger: true,
        onset: '2026-12-01T10:00:00-05:00', expires: '2026-12-01T12:00:00-05:00',
      }];
      const tomorrowWithNullHourly = _test.spanStorm(null, '2026-12-02', 8 * 60, 9 * 60, expiredWarning);
      expect(tomorrowWithNullHourly.wetByStorm).toBe(false);
    });

    test('rain-pass keeps explicit 4h day-of spray window for lawn stops (never triggers 24h booking window alert spam)', async () => {
      const lawnStop = stop({
        id: 'lawn-day-of',
        service_type: 'Every 6 Weeks Lawn Care Service',
        service_key_snapshot: 'lawn_care_6week',
        window_start: '09:00:00',
        window_end: '10:00:00',
      });
      // Storm at 20:00 (10h after 09:00-10:00 ends): outside 4h day-of spray window, inside 24h booking window.
      const eveningStorm = Array.from({ length: 24 }, (_, h) => ({
        startTime: `${D1}T${String(h).padStart(2, '0')}:00:00-04:00`,
        rainChance: h === 20 ? 85 : 10,
      }));
      const [row] = await planRainPass({
        now: NOW,
        db: {},
        deps: deps([lawnStop], {
          withCatalogKeys: jest.fn(async () => [{ name: 'Every 6 Weeks Lawn Care Service', serviceKey: 'lawn_care_6week', findingsType: null }]),
          hourlyRain: jest.fn(async () => eveningStorm),
          activeAlerts: jest.fn(async () => []),
        }),
      });
      expect(row).toMatchObject({ wet: false, reason: 'not_wet', afterHours: 4 });
    });
  });
});
