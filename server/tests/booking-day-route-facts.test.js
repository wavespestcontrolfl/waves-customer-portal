/**
 * The real day-list builder stamps each time with the facts the reschedule
 * page's drive limit reads (customer-drive-limit.js): are the added minutes
 * measured against committed visits, and is the hour forecast wet. The added minutes ride
 * beside them, and nothing new is sent to a browser.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/find-time', () => ({ findAvailableSlots: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({ getDailyRainOutlookBounded: jest.fn(async () => null) }));
jest.mock('../services/scheduling/occupancy', () => ({ listOccupiedWindows: jest.fn() }));

const db = require('../models/db');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const { listOccupiedWindows } = require('../services/scheduling/occupancy');
const { buildBookingAvailability } = require('../routes/booking')._internals;
const { ROUTE_FACTS } = require('../services/scheduling/customer-drive-limit');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const BUSY = dayOffset(10);
const EMPTY = dayOffset(11);
const HOLD_ONLY = dayOffset(12);
const NO_PIN = dayOffset(9);
const CONFIG = { advance_days_min: 1, advance_days_max: 14, slot_duration_minutes: 60, day_start: '08:00', day_end: '17:00', max_self_books_per_day: 3 };
const slot = (date, stops, detour) => ({
  date, start_time: '14:00', end_time: null, technician: { id: 'tech-1' }, detour_minutes: detour, stops_that_day: stops,
  rank: 1, score: detour, insertion: stops ? { after_stop_id: 'stop-1' } : {}, latest_start_min: 14 * 60,
});

beforeEach(() => {
  const query = { then: (resolve, reject) => Promise.resolve([]).then(resolve, reject) };
  for (const k of ['whereNot', 'where', 'whereNotIn', 'whereNotExists', 'whereBetween', 'whereRaw', 'select', 'count', 'groupBy', 'groupByRaw']) query[k] = jest.fn(() => query);
  db.mockReturnValue(query);
  db.raw = jest.fn((sql) => sql);
  findAvailableSlots.mockResolvedValue({ slots: [slot(BUSY, 2, 61), slot(EMPTY, 0, 70), slot(HOLD_ONLY, 1, 65), { ...slot(NO_PIN, 1, 0), drive_in_minutes: null }], total_feasible: 4 });
  listOccupiedWindows.mockResolvedValue([
    { id: 'visit', technician_id: 'tech-1', customer_id: 'c-2', date: BUSY, startMin: 540, endMin: 600 },
    { id: 'visit-no-pin', technician_id: 'tech-1', customer_id: 'c-3', date: NO_PIN, startMin: 540, endMin: 600 },
    { id: 'hold', technician_id: 'tech-1', customer_id: null, date: HOLD_ONLY, startMin: 540, endMin: 600, hold: true },
  ]);
});

test('a day with committed visits, an empty day, a held quote time and a neighbour with no map pin are told apart', async () => {
  const { days } = await buildBookingAvailability({ lat: 27.5, lng: -82.5, duration: 60, rangeFrom: NO_PIN, rangeTo: HOLD_ONLY, config: CONFIG, today: new Date() });
  const facts = Object.fromEntries(days.map((d) => [d.date, [d.slots[0].detour_minutes, d.slots[0][ROUTE_FACTS]]]));
  expect(facts).toEqual({
    [NO_PIN]: [0, { measured: false, wet: false }],
    [BUSY]: [61, { measured: true, wet: false }],
    [EMPTY]: [70, { measured: false, wet: false }],
    [HOLD_ONLY]: [65, { measured: false, wet: false }],
  });
  // The key names, not the bare words: a slot's signature is random text and can hold "wet".
  expect(JSON.stringify(days)).not.toMatch(/"(measured|wet)":/);
});

test('when the day\'s visits cannot be read, no time is judged', async () => {
  listOccupiedWindows.mockRejectedValue(new Error('read failed'));
  const { days } = await buildBookingAvailability({ lat: 27.5, lng: -82.5, duration: 60, rangeFrom: NO_PIN, rangeTo: HOLD_ONLY, config: CONFIG, today: new Date() });
  expect(days).toHaveLength(4);
  expect(days.some((d) => d.slots.some((s) => s[ROUTE_FACTS].measured))).toBe(false);
});
