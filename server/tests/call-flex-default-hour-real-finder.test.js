'use strict';

// The 9 AM / noon default (owner 2026-12-29) through the REAL slot finder. Handing
// the picker made-up slots hid that a search opened at noon starts the drive from
// HQ at noon, so noon itself was never offered.
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = (sql) => ({ toString: () => sql });
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/scheduling/blackout-dates', () => ({
  getBlackoutDates: jest.fn(async () => new Set()),
  getBlackoutLayers: jest.fn(async () => ({ dates: new Set() })),
}));
jest.mock('../services/technician-capabilities', () => ({ inactiveCapabilitiesForServices: jest.fn(async () => []) }));
jest.mock('../services/route-optimizer', () => ({
  ...jest.requireActual('../services/route-optimizer'),
  haversine: () => 10, // every leg is a real drive, well over a minute and under an hour
}));

const db = require('../models/db');
const { selectAutoDispatchSlotForFlexCall } = require('../services/call-flex-time-booking');

const DAY = '2031-03-05'; // a Wednesday
let stops;
function chain(rows) {
  const builder = new Proxy({}, {
    get: (_t, prop) => (prop === 'then'
      ? (resolve, reject) => Promise.resolve(rows).then(resolve, reject)
      : () => builder),
  });
  return builder;
}
const stop = (start, end) => ({
  id: `s-${start}`, technician_id: 't1', scheduled_date: DAY, window_start: start, window_end: end,
  service_type: 'Pest Control', estimated_duration_minutes: 60, svc_lat: 27.41, svc_lng: -82.41, first_name: 'Fixture', last_name: 'Stop',
});

const savedCapacity = process.env.GATE_SCHEDULING_CAPACITY;
beforeEach(() => {
  delete process.env.GATE_SCHEDULING_CAPACITY; // off, as production runs
  stops = [];
  db.mockImplementation((table) => {
    if (table === 'technicians') return chain([{ id: 't1', name: 'Fixture Tech' }]);
    return chain(String(table).startsWith('scheduled_services') ? stops : []);
  });
});
afterAll(() => { if (savedCapacity !== undefined) process.env.GATE_SCHEDULING_CAPACITY = savedCapacity; });

async function pick(preferredTimeOfDay) {
  const { slot, reason } = await selectAutoDispatchSlotForFlexCall({
    lat: 27.5, lng: -82.5, dateFrom: DAY, dateTo: DAY, preferredTimeOfDay, serviceType: 'Lawn Care',
    now: new Date('2031-03-03T15:00:00Z'),
    loadCapabilityMapFn: async () => ({}), makeCapabilityFnImpl: () => () => 'active',
    capabilityCategoryFn: async () => 'lawn', lineTechnicianFn: async () => ({ mapped: false }),
  });
  return slot ? slot.windowStart : reason;
}

test('a blank day books 9 AM for morning and noon for afternoon', async () => {
  expect(await pick('morning')).toBe('09:00');
  expect(await pick('afternoon')).toBe('12:00');
});

test('a day with stops never books before the window or on top of a stop', async () => {
  stops = [stop('12:00:00', '13:00:00')];
  const picked = await pick('afternoon');
  expect(Number(picked.slice(0, 2))).toBeGreaterThanOrEqual(13);
});
