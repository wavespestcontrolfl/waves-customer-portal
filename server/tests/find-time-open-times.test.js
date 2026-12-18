/**
 * POST /admin/schedule/find-time — the open-times box's list
 * (owner 2026-10-25 layout A).
 *
 * What this locks down:
 *  1. A summary request that asks for openTimes gets the open-times list
 *     (no gate: the Dispatch grid's lit hours use it too).
 *  2. The summary covers up to 28 days (not the legacy 14), lists
 *     every technician's hours (a shared hour once per technician), scores no
 *     picked hour and builds no best-times rows.
 *  3. An outdoor booking's hours carry the rain tier the box sorts Best by;
 *     with no forecast they carry none.
 *  4. Across every route, a technician who cannot perform one of the
 *     booking's services is never listed (a row books its technician).
 *  5. The Dispatch grid's lit hours get the same search.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => jest.fn());
// Pin ET "now" (12:00 ET, Aug 31 2026).
jest.mock('../utils/datetime-et', () => {
  const actual = jest.requireActual('../utils/datetime-et');
  const PINNED_NOW = new Date('2026-08-31T16:00:00Z');
  return {
    ...actual,
    etParts: (date) => actual.etParts(date || PINNED_NOW),
    etDateString: (date) => actual.etDateString(date || PINNED_NOW),
  };
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/geocoder', () => ({
  geocodeAddress: jest.fn(),
  ensureCustomerGeocoded: jest.fn(),
  buildAddress: jest.requireActual('../services/geocoder').buildAddress,
}));
jest.mock('../services/scheduling/blackout-dates', () => ({ getBlackoutDates: jest.fn(async () => new Set()) }));
jest.mock('../services/weather-forecast', () => ({ getHourlyRainOutlook: jest.fn(async () => null) }));
jest.mock('../services/technician-eligibility', () => ({ absentTechDays: jest.fn(async () => new Set()) }));
jest.mock('../services/scheduling/find-time', () => ({
  ...jest.requireActual('../services/scheduling/find-time'),
  findAvailableSlots: jest.fn(),
}));
jest.mock('../services/scheduling/arrival-route', () => ({
  ...jest.requireActual('../services/scheduling/arrival-route'),
  checkArrivalPlacement: jest.fn(),
}));
jest.mock('../services/rain-out', () => ({
  ...jest.requireActual('../services/rain-out'),
  loadOccupancy: jest.fn(),
}));
jest.mock('../services/scheduling/hint-road-times', () => ({
  priceChipsOnRoads: jest.fn(async (chips) => chips),
  createPickerBudget: jest.fn(() => ({ traffic: 0, plain: 0, signal: null, refused: null })),
}));
jest.mock('../services/technician-capabilities', () => ({ inactiveCapabilitiesForServices: jest.fn(async () => []) }));

const express = require('express');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const { loadOccupancy } = require('../services/rain-out');
const { checkArrivalPlacement } = require('../services/scheduling/arrival-route');
const { getHourlyRainOutlook } = require('../services/weather-forecast');
const { priceChipsOnRoads } = require('../services/scheduling/hint-road-times');
const { inactiveCapabilitiesForServices } = require('../services/technician-capabilities');
const { buildOpenTimes, OPEN_TIMES_MAX_DAYS } = require('../services/scheduling/find-time-hints');
const findTimeRouter = require('../routes/admin-schedule-find-time');

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/admin/schedule/find-time', findTimeRouter);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

const GATES = ['GATE_BEST_TIME_HINTS', 'GATE_ADMIN_ARRIVAL_WINDOWS', 'GATE_SCHEDULING_CAPACITY'];
const ORIGINAL = Object.fromEntries(GATES.map((name) => [name, process.env[name]]));
afterAll(() => {
  for (const name of GATES) {
    if (ORIGINAL[name] === undefined) delete process.env[name];
    else process.env[name] = ORIGINAL[name];
  }
});

const emptyOccupancy = () => ({ rows: [], canName: () => false, nameById: new Map() });
const ADAM = { id: 't1', name: 'Fixture Tech' };
const NEW_TECH = { id: 't2', name: 'Second Fixture' };
const slot = (date, start, detour, over = {}) => ({
  date, start_time: start, end_time: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`,
  detour_minutes: detour, drive_in_minutes: 5, drive_out_minutes: 5, stops_that_day: 3, technician: ADAM, ...over,
});
// Rank-sorted, as the engine returns it: the second technician's 09:00 on
// Sep 1 ranks below the first's, so the strip's dedupe keeps only the first.
const ENGINE = () => ({
  slots: [
    slot('2026-09-03', '11:00', 2),
    slot('2026-09-01', '09:00', 4),
    slot('2026-09-01', '09:00', 40, { technician: NEW_TECH }),
    slot('2026-09-20', '14:00', 6),
  ],
  evaluated: 40,
});

beforeEach(() => {
  jest.clearAllMocks();
  for (const name of GATES) delete process.env[name];
  process.env.GATE_BEST_TIME_HINTS = 'true';
  findAvailableSlots.mockResolvedValue(ENGINE());
  loadOccupancy.mockResolvedValue(emptyOccupancy());
  // clearAllMocks keeps implementations: every test starts with every technician qualified.
  inactiveCapabilitiesForServices.mockResolvedValue([]);
});

function post(body) {
  return fetch(`${baseUrl}/admin/schedule/find-time`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Direct coords skip the customer lookup and geocoding.
const LIST = {
  lat: 27.4, lng: -82.5, durationMinutes: 60, hint: true, slotStepMinutes: 60, summary: true,
  dateFrom: '2026-08-31', dateTo: '2026-09-27', openTimes: true,
};

test('four weeks, every technician, no picked verdict, no best-times rows', async () => {
  const res = await post({ ...LIST, dateTo: '2026-10-30', pickedDate: '2026-09-01', pickedStart: '09:00', bestRows: true });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(OPEN_TIMES_MAX_DAYS).toBe(28);
  expect(findAvailableSlots.mock.calls[0][0]).toEqual(expect.objectContaining({ dateFrom: '2026-08-31', dateTo: '2026-09-27' }));
  expect(body.summary.open_times).toEqual({ from: '2026-08-31', to: '2026-09-27' });
  expect(body.summary.days).toHaveLength(28);
  const sep1 = body.summary.days.find((day) => day.date === '2026-09-01');
  expect(sep1.hours.map((hour) => [hour.start_time, hour.technician.id, hour.detour_minutes])).toEqual([
    ['09:00', 't1', 4], ['09:00', 't2', 40],
  ]);
  expect(body.summary.days.find((day) => day.date === '2026-09-20').hours.map((hour) => hour.start_time)).toEqual(['14:00']);
  expect(body.summary.best).toBeUndefined();
  expect(body.picked).toBeUndefined();
  expect(checkArrivalPlacement).not.toHaveBeenCalled();
  expect(priceChipsOnRoads).not.toHaveBeenCalled();
  // A neutral booking needs no forecast.
  expect(getHourlyRainOutlook).not.toHaveBeenCalled();
  expect(sep1.hours[0].rain_tier).toBeNull();
});

test('openTimes without summary mode is an ordinary hint', async () => {
  const { summary: _summary, ...hintOnly } = LIST;
  const body = await (await post({ ...hintOnly, topN: 2 })).json();
  expect(body.summary).toBeUndefined();
  expect(body.slots).toHaveLength(2);
});

test('an outdoor booking carries the rain tier for hours the forecast reads', async () => {
  const hourly = [
    ...Array.from({ length: 24 }, (_, h) => ({ startTime: `2026-09-01T${String(h).padStart(2, '0')}:00:00-04:00`, rainChance: h < 12 ? 80 : 10 })),
    ...Array.from({ length: 24 }, (_, h) => ({ startTime: `2026-09-02T${String(h).padStart(2, '0')}:00:00-04:00`, rainChance: 10 })),
  ];
  const days = [
    { date: '2026-09-01', status: 'open', hours: [
      { start_time: '09:00', end_time: '10:00', detour_minutes: 4, technician: ADAM },
      { start_time: '14:00', end_time: '15:00', detour_minutes: 9, technician: ADAM },
    ] },
    { date: '2026-09-20', status: 'open', hours: [{ start_time: '14:00', end_time: '15:00', detour_minutes: 6, technician: ADAM }] },
  ];
  const pest = [{ name: 'Pest Control' }];
  const pestListed = await buildOpenTimes(days, {
    today: '2026-08-31', lat: 27.4, lng: -82.5, serviceTypes: pest, deps: { hourlyRain: jest.fn(async () => hourly) },
  });
  // Pest (2h tail): Sep 1 9 AM reads wet (tier 2), 2 PM dry (tier 0); Sep 20 is past the 3-day horizon (tier 0).
  expect(pestListed.map((day) => day.hours.map((hour) => hour.rain_tier))).toEqual([[2, 0], [0]]);
  // Lawn (24h AFTER only, owner 2026-12-15): morning rain stopping before Sep 1 2 PM does NOT mark 2 PM wet (tier 0).
  const lawn = [{ name: 'Lawn Fertilization' }];
  const lawnListed = await buildOpenTimes(days, {
    today: '2026-08-31', lat: 27.4, lng: -82.5, serviceTypes: lawn,
    deps: { hourlyRain: jest.fn(async () => hourly) },
  });
  expect(lawnListed.map((day) => day.hours.map((hour) => hour.rain_tier))).toEqual([[2, 0], [0]]);
  // Rain 18h AFTER Sep 1 2 PM (Sep 2 09:00) DOES mark Sep 1 2 PM wet (tier 2) for lawn.
  const wetNextMorning = hourly.map((row) => (row.startTime.startsWith('2026-09-02T09') ? { ...row, rainChance: 85 } : row));
  const lawnWetAfter = await buildOpenTimes(days, {
    today: '2026-08-31', lat: 27.4, lng: -82.5, serviceTypes: lawn,
    deps: { hourlyRain: jest.fn(async () => wetNextMorning) },
  });
  expect(lawnWetAfter.map((day) => day.hours.map((hour) => hour.rain_tier))).toEqual([[2, 2], [0]]);
  // No forecast: no tiers.
  const blind = await buildOpenTimes(days, {
    today: '2026-08-31', lat: 27.4, lng: -82.5, serviceTypes: lawn,
    deps: { hourlyRain: jest.fn(async () => null) },
  });
  expect(blind.flatMap((day) => day.hours.map((hour) => hour.rain_tier))).toEqual([null, null, null]);
});

test('across every route, a technician who cannot do one of the services is left out', async () => {
  inactiveCapabilitiesForServices.mockResolvedValue([{ technician_id: 't2', service_type: 'Lawn Fertilization' }]);
  const body = await (await post({ ...LIST, serviceType: 'Pest Control', serviceTypes: ['Pest Control', 'Lawn Fertilization'] })).json();
  const sep1 = body.summary.days.find((day) => day.date === '2026-09-01');
  expect(sep1.hours.map((hour) => hour.technician.id)).toEqual(['t1']);
  expect(inactiveCapabilitiesForServices).toHaveBeenCalledWith(
    expect.anything(), ['t1', 't2'], [{ service_type: 'Pest Control' }, { service_type: 'Lawn Fertilization' }],
  );
  // One technician's own route: nothing to check.
  inactiveCapabilitiesForServices.mockClear();
  await post({ ...LIST, technicianId: 't1', serviceTypes: ['Lawn Fertilization'] });
  expect(inactiveCapabilitiesForServices).not.toHaveBeenCalled();
});

test('the Dispatch grid\'s lit hours: the open-times search answers the board\'s days', async () => {
  const body = await (await post({ ...LIST, dateFrom: '2026-09-01', dateTo: '2026-09-01', serviceType: 'Pest Control' })).json();
  expect(body.summary.open_times).toEqual({ from: '2026-09-01', to: '2026-09-01' });
  expect(body.summary.days.map((day) => day.date)).toEqual(['2026-09-01']);
  expect(body.summary.days[0].hours.map((hour) => hour.technician.id)).toEqual(['t1', 't2']);
});

test('New Appointment (no visit yet): the box\'s search runs as the route check on a new stop and forwards serviceTypes + service_family_score', async () => {
  process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
  const asked = () => findAvailableSlots.mock.calls.at(-1)[0];
  findAvailableSlots.mockResolvedValueOnce({
    slots: [
      { date: '2026-09-01', start_time: '09:00', end_time: '10:00', detour_minutes: 12, service_family_score: 1.5, stops_that_day: 2, technician: ADAM },
      { date: '2026-09-02', start_time: '09:00', end_time: '10:00', detour_minutes: 10, service_family_score: -1.5, stops_that_day: 2, technician: ADAM },
    ],
    evaluated: 2,
  });
  const res = await post({ ...LIST, arrivalWindows: true, serviceTypes: ['Pest Control', 'Top Dress'], serviceKeys: ['', 'top_dress'] });
  const body = await res.json();
  expect(asked().arrivalWindow).toEqual({ prospective: { lat: 27.4, lng: -82.5, estimated_duration_minutes: 60 } });
  expect(asked().serviceTypes).toEqual(['Pest Control', 'Top Dress']);
  expect(asked().serviceKeys).toEqual(['', 'top_dress']);
  const sep1 = body.summary.days.find((day) => day.date === '2026-09-01');
  const sep2 = body.summary.days.find((day) => day.date === '2026-09-02');
  expect(sep1.hours[0]).toMatchObject({ detour_minutes: 12, service_family_score: 1.5 });
  expect(sep2.hours[0]).toMatchObject({ detour_minutes: 10, service_family_score: -1.5 });
  // Only the open-times box asks it: the strip's summary keeps the gap check.
  const { openTimes: _asked, ...strip } = LIST;
  await post({ ...strip, arrivalWindows: true });
  expect(asked()).not.toHaveProperty('arrivalWindow');
});
