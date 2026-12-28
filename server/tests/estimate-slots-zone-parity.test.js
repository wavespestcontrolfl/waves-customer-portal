/**
 * Generator ↔ reserve zone-capacity parity (live dead-end found 2026-07-13):
 * reserveSlot rejects any window overlapping an UNASSIGNED scheduled service
 * in the estimate's zone, but filterCollidingSlots only compared same-tech
 * rows — so the generator kept offering the window, every tap 409'd with
 * "slot no longer available", and the refreshed list still contained the
 * same slot. These tests pin the generator to the reserve gate's semantics:
 *   - unassigned same-zone bookings block the window (zone slug OR customer
 *     city match),
 *   - a techless candidate collides against ALL live rows that day (reserve
 *     drops its technician filter for techless slots),
 *   - no zone resolved → zone gate off, same as reserveSlot.
 */
jest.mock('../models/db', () => jest.fn());
// No real weather.gov call: under fake timers its time limit never fires, so a slow answer hangs the test.
jest.mock('../services/weather-forecast', () => ({ getDailyRainOutlookBounded: jest.fn(async () => null), getHourlyRainOutlook: jest.fn(async () => null) }));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/scheduling/find-time', () => ({
  findAvailableSlots: jest.fn(async () => ({
    slots: [{
      date: '2027-05-20',
      start_time: '09:00',
      technician: { id: 'tech-1', name: 'Adam Benetti' },
      detour_minutes: 4,
      stops_that_day: 3,
    }],
    evaluated: 1,
    total_feasible: 1,
  })),
}));

const db = require('../models/db');
const estimateSlotAvailability = require('../services/estimate-slot-availability');
const { getAvailableSlots } = estimateSlotAvailability;
const { filterCollidingSlots } = estimateSlotAvailability._internals;

const ESTIMATE_ROW = {
  id: 'est-zone-1',
  status: 'sent',
  expires_at: null,
  customer_id: 'cust-1',
  address: '123 Test St, Sarasota, FL 34231',
  estimate_data: null,
  service_interest: 'Pest Control',
};

const SARASOTA_ZONE = { id: 'z-sar', zone_name: 'Sarasota', cities: ['Sarasota', 'Osprey'] };
const PARRISH_ZONE = { id: 'z-par', zone_name: 'Parrish', cities: ['Parrish', 'Ellenton'] };

function scheduledServicesChain(rows) {
  return {
    leftJoin: jest.fn().mockReturnThis(),
    whereBetween: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockResolvedValue(rows),
  };
}

function mockDb({ scheduledRows = [] } = {}) {
  db.mockImplementation((table) => {
    if (table === 'estimates') {
      return {
        where: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue(ESTIMATE_ROW),
      };
    }
    if (table === 'customers') {
      return {
        where: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({
          latitude: 27.3364,
          longitude: -82.5307,
          address_line1: '123 Test St',
          city: 'Sarasota',
          state: 'FL',
          zip: '34231',
        }),
      };
    }
    if (table === 'technicians') {
      return {
        where: jest.fn().mockReturnThis(),
        select: jest.fn().mockResolvedValue([{ id: 'tech-1', name: 'Adam Benetti' }]),
      };
    }
    if (table === 'service_zones') {
      return {
        select: jest.fn().mockResolvedValue([SARASOTA_ZONE, PARRISH_ZONE]),
      };
    }
    if (table === 'scheduled_services') {
      return scheduledServicesChain(scheduledRows);
    }
    if (table === 'technician_absences') {
      // buildAsapCapacitySlots' absentTechDays read (technician-eligibility.js)
      // — no tech is marked out in this suite.
      return {
        whereBetween: jest.fn().mockReturnThis(),
        whereNull: jest.fn().mockReturnThis(),
        whereIn: jest.fn().mockReturnThis(),
        select: jest.fn().mockResolvedValue([]),
      };
    }
    throw new Error(`unexpected table ${table}`);
  });
}

// An unassigned committed booking occupying 9:00–11:00 — the live shape that
// produced the dead-end loop (confirmed self-booking, technician_id NULL).
function unassignedRow(overrides = {}) {
  return {
    technician_id: null,
    scheduled_date: '2027-05-20',
    window_start: '09:00:00',
    window_end: '11:00:00',
    estimated_duration_minutes: null,
    zone: 'sarasota',
    customer_city: null,
    ...overrides,
  };
}

function slot(overrides = {}) {
  return {
    slotId: '2027-05-20_10-00_tech-1',
    date: '2027-05-20',
    windowStart: '10:00',
    windowEnd: '11:00',
    durationMinutes: 60,
    techId: 'tech-1',
    ...overrides,
  };
}

const RANGE = { dateFrom: '2027-05-20', dateTo: '2027-05-20' };

describe('filterCollidingSlots — reserve-gate parity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    estimateSlotAvailability._internals.clearCaches();
  });

  test('drops a tech slot overlapping an unassigned booking in the estimate zone (slug match)', async () => {
    mockDb({ scheduledRows: [unassignedRow()] });
    const out = await filterCollidingSlots([slot()], { ...RANGE, estimateZone: SARASOTA_ZONE });
    expect(out).toHaveLength(0);
  });

  test('zone match via linked-customer city when the row has no zone slug', async () => {
    mockDb({ scheduledRows: [unassignedRow({ zone: null, customer_city: 'Sarasota' })] });
    const out = await filterCollidingSlots([slot()], { ...RANGE, estimateZone: SARASOTA_ZONE });
    expect(out).toHaveLength(0);
  });

  test('rejects a committed overlap in a different zone even with the travel gate off', async () => {
    mockDb({ scheduledRows: [unassignedRow({ zone: 'parrish' })] });
    const out = await filterCollidingSlots([slot()], { ...RANGE, estimateZone: SARASOTA_ZONE });
    expect(out).toHaveLength(0);
  });

  test('rejects a committed overlap even when no estimate zone resolves', async () => {
    mockDb({ scheduledRows: [unassignedRow()] });
    const out = await filterCollidingSlots([slot()], { ...RANGE, estimateZone: null });
    expect(out).toHaveLength(0);
  });

  test('keeps a same-zone slot that touches but does not overlap the booking', async () => {
    mockDb({ scheduledRows: [unassignedRow()] });
    const out = await filterCollidingSlots(
      [slot({ slotId: '2027-05-20_11-00_tech-1', windowStart: '11:00', windowEnd: '12:00' })],
      { ...RANGE, estimateZone: SARASOTA_ZONE },
    );
    expect(out).toHaveLength(1);
  });

  test('a techless slot collides against tech-assigned rows (reserve drops its tech filter)', async () => {
    mockDb({
      scheduledRows: [unassignedRow({ technician_id: 'tech-1', zone: null })],
    });
    const out = await filterCollidingSlots(
      [slot({ slotId: '2027-05-20_10-00_unassigned', techId: null })],
      { ...RANGE, estimateZone: null },
    );
    expect(out).toHaveLength(0);
  });

  test('same-tech collisions still drop the slot (pre-existing behavior)', async () => {
    mockDb({
      scheduledRows: [unassignedRow({ technician_id: 'tech-1', zone: null })],
    });
    const out = await filterCollidingSlots([slot()], { ...RANGE, estimateZone: null });
    expect(out).toHaveLength(0);
  });
});

describe('getAvailableSlots — zone capacity end to end', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    estimateSlotAvailability._internals.clearCaches();
  });

  function overlapsBlockedWindow(s) {
    const toMin = (hhmm) => {
      const [h, m] = hhmm.split(':').map(Number);
      return h * 60 + m;
    };
    return s.date === '2027-05-20' && toMin(s.windowStart) < 11 * 60 && toMin(s.windowEnd) > 9 * 60;
  }

  test('no offered slot overlaps an unassigned same-zone booking', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-14T15:00:00Z'));
    try {
      mockDb({ scheduledRows: [unassignedRow()] });
      const result = await getAvailableSlots('est-zone-1', { dateFrom: '2027-05-20', dateTo: '2027-05-20' });
      expect(require('../services/scheduling/find-time').findAvailableSlots).toHaveBeenCalledWith(
        expect.objectContaining({ serviceTypes: ['Pest Control'] }));
      const slots = [...(result.primary || []), ...(result.expander || [])];
      expect(slots.length).toBeGreaterThan(0);
      expect(slots.filter(overlapsBlockedWindow)).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a committed booking in another zone is also excluded end to end', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-14T15:00:00Z'));
    try {
      mockDb({ scheduledRows: [unassignedRow({ zone: 'parrish' })] });
      const result = await getAvailableSlots('est-zone-1', { dateFrom: '2027-05-20', dateTo: '2027-05-20' });
      const slots = [...(result.primary || []), ...(result.expander || [])];
      expect(slots.some(overlapsBlockedWindow)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

test('a hold on another tech outside the zone keeps the existing hold coexistence policy', async () => {
  mockDb({ scheduledRows: [unassignedRow({ technician_id: 'tech-2', customer_id: null, reservation_expires_at: '2099-01-01T00:00:00Z' })] });
  const out = await filterCollidingSlots([slot()], { ...RANGE, estimateZone: null });
  expect(out).toHaveLength(1);
});


test('capacity mode never manufactures ASAP offers outside the complete-route evaluator', async () => {
  const previous = process.env.GATE_SCHEDULING_CAPACITY;
  process.env.GATE_SCHEDULING_CAPACITY = 'true';
  try {
    await expect(estimateSlotAvailability._internals.buildAsapCapacitySlots({ dateFrom: '2027-05-20',
      dateTo: '2027-05-20', durationMinutes: 60 })).resolves.toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
    else process.env.GATE_SCHEDULING_CAPACITY = previous;
  }
});


test('capacity post-filter preserves route-certified offers and rejects synthetic candidates', async () => {
  const previous = process.env.GATE_SCHEDULING_CAPACITY;
  process.env.GATE_SCHEDULING_CAPACITY = 'true';
  const slot = { date: '2027-05-20', windowStart: '10:00', windowEnd: '11:00', techId: 'tech-1' };
  mockDb({ scheduledRows: [{ scheduled_date: slot.date, window_start: '10:00', window_end: '11:00', technician_id: 'tech-2' }] });
  try {
    const certified = { ...slot, routeMode: 'arrival_windows' };
    await expect(filterCollidingSlots([certified, slot], { dateFrom: slot.date, dateTo: slot.date }))
      .resolves.toEqual([certified]);
  } finally {
    if (previous === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
    else process.env.GATE_SCHEDULING_CAPACITY = previous;
  }
});


test('capacity estimates keep late work within the shared shift and its last arrival window', async () => {
  const previous = process.env.GATE_SCHEDULING_CAPACITY;
  process.env.GATE_SCHEDULING_CAPACITY = 'true';
  mockDb();
  const certified = { date: '2027-05-20', windowStart: '16:00', windowEnd: '17:30', techId: 'tech-1', routeMode: 'arrival_windows' };
  // A 17:00 start ending at 17:30 now fits placementFitsShift too (Codex r1
  // P1 on #4663 — capacity mode used to require 2 hours of headroom past
  // start regardless of the job's own end, rejecting 17:00 even though it
  // ends well before the 18:00 close); only a window actually running past
  // 18:00 is still rejected.
  const lateStart = { ...certified, windowStart: '17:00', windowEnd: '17:30' };
  try {
    await expect(filterCollidingSlots([
      certified,
      lateStart,
      { ...certified, windowEnd: '18:30' },
    ], { dateFrom: certified.date, dateTo: certified.date })).resolves.toEqual([certified, lateStart]);
    process.env.GATE_SCHEDULING_CAPACITY = 'false';
    // Non-capacity path caps at the customer-facing day end — 18:00 since PR 2
    // (2026-09-23, scheduling/customer-windows.js CUSTOMER_DAY_END_MINUTES): a
    // 17:00 offer + the 60-minute visit legitimately ends at 18:00, and a
    // 16:00-17:30 window (an odd-duration probe, not a real offer) now fits
    // too. Anything ending past 18:00 still does not.
    expect(estimateSlotAvailability._internals.slotWindowFitsDay('16:00', '17:30')).toBe(true);
    expect(estimateSlotAvailability._internals.slotWindowFitsDay('17:00', '18:00')).toBe(true);
    expect(estimateSlotAvailability._internals.slotWindowFitsDay('17:30', '18:30')).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
    else process.env.GATE_SCHEDULING_CAPACITY = previous;
  }
});


test('capacity offers stay empty when estimate coordinates cannot be resolved', async () => {
  const previous = process.env.GATE_SCHEDULING_CAPACITY;
  process.env.GATE_SCHEDULING_CAPACITY = 'true';
  estimateSlotAvailability._internals.clearCaches();
  const noCoords = { ...ESTIMATE_ROW, id: 'estimate-without-coordinates', customer_id: null, address: null };
  mockDb();
  const regular = db.getMockImplementation();
  db.mockImplementation(table => table === 'estimates'
    ? { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(noCoords) } : regular(table));
  const finder = require('../services/scheduling/find-time').findAvailableSlots;
  finder.mockClear();
  try {
    const result = await getAvailableSlots(noCoords.id, RANGE);
    expect(result.primary).toEqual([]);
    expect(result.expander).toEqual([]);
    expect(finder).not.toHaveBeenCalled();
  } finally {
    if (previous === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
    else process.env.GATE_SCHEDULING_CAPACITY = previous;
  }
});
