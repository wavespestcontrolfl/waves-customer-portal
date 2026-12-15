/**
 * Booking-time S1 block-aware slot steering tests.
 *
 * Verifies that:
 *  1. On days that already have stops (e.g. 08:00 and 09:00), within the 5-min
 *     drive allowance (S1_DRIVE_ALLOWANCE_MIN), a gap-closing front-loaded slot
 *     (10:00) outranks later hole-making slots (15:00 / 16:00).
 *  2. A slot that saves > 5 min of real drive time still wins over a
 *     worse-drive front-loaded slot (drive allowance cap respected).
 *  3. Staff phone picker best-times rows (find-time-hints.js pickBestRows /
 *     guardHintStarts) and online booking's curated "Our best times for you"
 *     (booking.js curateSlots / compareRankedSlots) both inherit S1 ordering
 *     without breaking rain ranking, empty-day behavior, or JSON payloads.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/rain-out', () => ({
  loadOccupancy: jest.fn(async () => { throw new Error('test fail-open'); }),
  conflictsForTarget: jest.fn(() => []),
}));

const {
  SLOT_MIN,
  S1_DRIVE_ALLOWANCE_MIN,
  BLOCK_METRICS,
  DAY_STOP_CONTEXT,
  blockMetricsFromArrivals,
  blockMetricsFromStops,
  rankSlotsWithBlockSteering,
} = require('../services/scheduling/block-rank');
const {
  guardHintStarts,
  summarizeHintDays,
  pickBestRows,
  FAMILY_TIE_SCORE,
} = require('../services/scheduling/find-time-hints');
const { _internals: findTimeInternals, STAFF_FAMILY_TIE } = require('../services/scheduling/find-time');
const { _internals: bookingInternals } = require('../routes/booking');

const OPEN_MIN = 8 * 60;
const CLOSE_MIN = 17 * 60;

function makeArrivals(times) {
  return times.map(([id, arrival, departure, drive = 0]) => ({ id, arrival, departure, drive }));
}

describe('block-rank open-block math', () => {
  test('8 AM + 9 AM stops: 10 AM leaves 4 sellable 80-min slots and 0 wait, beating 15:00 and 16:00', () => {
    const m10 = blockMetricsFromArrivals(
      makeArrivals([['a', '08:00', '09:00'], ['b', '09:00', '10:00'], ['new', '10:00', '11:00']]),
      { openMin: OPEN_MIN, closeMin: CLOSE_MIN },
    );
    const m15 = blockMetricsFromArrivals(
      makeArrivals([['a', '08:00', '09:00'], ['b', '09:00', '10:00'], ['new', '15:00', '16:00']]),
      { openMin: OPEN_MIN, closeMin: CLOSE_MIN },
    );
    const m16 = blockMetricsFromArrivals(
      makeArrivals([['a', '08:00', '09:00'], ['b', '09:00', '10:00'], ['new', '16:00', '17:00']]),
      { openMin: OPEN_MIN, closeMin: CLOSE_MIN },
    );

    expect(SLOT_MIN).toBe(80);
    expect(S1_DRIVE_ALLOWANCE_MIN).toBe(5);
    expect(m10).toEqual({ slots: 4, waitMin: 0, biggestMin: 360 });
    expect(m15).toEqual({ slots: 3, waitMin: 300, biggestMin: 300 });
    expect(m16).toEqual({ slots: 4, waitMin: 360, biggestMin: 360 });
  });

  test('schedule blocks are cut out of open blocks', () => {
    const m = blockMetricsFromArrivals(
      makeArrivals([['a', '08:00', '09:00'], ['new', '09:00', '10:00']]),
      {
        openMin: OPEN_MIN,
        closeMin: CLOSE_MIN,
        unavailable: [{ start_time: '12:00', end_time: '14:00' }],
      },
    );
    // Open tail [10:00, 17:00] split by [12:00, 14:00] -> [10:00, 12:00] (120m = 1 slot) + [14:00, 17:00] (180m = 2 slots)
    expect(m).toEqual({ slots: 3, waitMin: 0, biggestMin: 180 });
  });

  test('legacy blockMetricsFromStops matches arrival math for 8 AM + 9 AM stops', () => {
    const stops = [
      { startMin: 8 * 60, endMin: 9 * 60 },
      { startMin: 9 * 60, endMin: 10 * 60 },
    ];
    expect(blockMetricsFromStops(stops, { startMin: 10 * 60, endMin: 11 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }))
      .toEqual({ slots: 4, waitMin: 0, biggestMin: 360 });
    expect(blockMetricsFromStops(stops, { startMin: 15 * 60, endMin: 16 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }))
      .toEqual({ slots: 3, waitMin: 300, biggestMin: 300 });
    expect(blockMetricsFromStops(stops, { startMin: 16 * 60, endMin: 17 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }))
      .toEqual({ slots: 4, waitMin: 360, biggestMin: 360 });
  });

  test('same-day departureMin clips elapsed morning hours out of sellable capacity', () => {
    const m = blockMetricsFromArrivals(
      makeArrivals([['a', '13:00', '14:00'], ['new', '14:00', '15:00']]),
      { openMin: OPEN_MIN, closeMin: CLOSE_MIN, departureMin: 12 * 60 },
    );
    // Morning [08:00, 12:00] is already elapsed: only [12:00, 13:00] (60m = 0 slots) + [15:00, 17:00] (120m = 1 slot) remain.
    expect(m).toEqual({ slots: 1, waitMin: 0, biggestMin: 120 });
  });

  test('legacy blockMetricsFromStops excludes required driving between stops with coordinates', () => {
    // Two stops ~15 miles apart (> 20 min drive) with an 85-min clock gap between them:
    // after subtracting required drive, remaining open block is < 80 min (0 sellable slots).
    const stops = [{ startMin: 8 * 60, endMin: 9 * 60, lat: 27.3364, lng: -82.5307 }];
    const withDrive = blockMetricsFromStops(stops, {
      startMin: 10 * 60 + 25,
      endMin: 11 * 60 + 25,
      openMin: OPEN_MIN,
      closeMin: 11 * 60 + 25,
      newStop: { lat: 27.4989, lng: -82.5748 },
    });
    expect(withDrive.slots).toBe(0);
    expect(withDrive.waitMin).toBeLessThan(80);
  });
});

describe('rankSlotsWithBlockSteering', () => {
  const existingStops = [
    { startMin: 8 * 60, endMin: 9 * 60 },
    { startMin: 9 * 60, endMin: 10 * 60 },
  ];

  function slot(start, detour, extra = {}) {
    const h = Number(start.slice(0, 2));
    const startMin = h * 60;
    const endMin = (h + 1) * 60;
    const stopsThatDay = extra.stops_that_day ?? 2;
    return {
      date: '2026-12-01',
      technician: { id: 't1', name: 'Tech One' },
      start_time: start,
      end_time: `${String(h + 1).padStart(2, '0')}:00`,
      detour_minutes: detour,
      score: detour,
      stops_that_day: stopsThatDay,
      ...(stopsThatDay > 0 ? {
        [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin, endMin, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
      } : {}),
      ...extra,
    };
  }

  test('10:00 outranks 15:00 and 16:00 when within 5 min of least added drive', () => {
    const input = [
      slot('16:00', 8),  // least drive, but 360 min wait
      slot('15:00', 9),  // 1 min more drive, only 3 sellable slots
      slot('10:00', 12), // 4 min more drive (within 5-min allowance), 4 slots + 0 wait
    ];
    const ranked = rankSlotsWithBlockSteering(input);
    expect(ranked.map((s) => s.start_time)).toEqual(['10:00', '16:00', '15:00']);
    // Public score and detour_minutes are never mutated; Symbol metadata never serializes.
    expect(ranked[0].detour_minutes).toBe(12);
    expect(ranked[0].score).toBe(12);
    expect(JSON.parse(JSON.stringify(ranked[0]))).not.toHaveProperty('blockMetrics');
  });

  test('a slot saving > 5 min of real drive time still wins over a front-loaded slot', () => {
    const input = [
      slot('10:00', 16), // front-loaded, but 6 min worse drive (> 5-min cap)
      slot('16:00', 10), // saves 6 min real drive
      slot('15:00', 14), // within 5 min of 10 (14 <= 15), 3 slots
    ];
    const ranked = rankSlotsWithBlockSteering(input);
    // 16:00 (4 slots, detour 10) beats 15:00 (3 slots, detour 14), and 10:00 is out of band (detour 16 > 15)
    expect(ranked.map((s) => s.start_time)).toEqual(['16:00', '15:00', '10:00']);
  });

  test('empty days (stops_that_day === 0) keep pure drive-score order', () => {
    const input = [
      slot('16:00', 8, { stops_that_day: 0 }),
      slot('10:00', 10, { stops_that_day: 0 }),
    ];
    const ranked = rankSlotsWithBlockSteering(input);
    expect(ranked.map((s) => s.start_time)).toEqual(['16:00', '10:00']);
  });
});

describe('staff phone picker (find-time-hints.js) integration', () => {
  test('guardHintStarts recomputes block metrics across walked trailing gap and pickBestRows puts 10:00 first', async () => {
    const existingStops = [
      { startMin: 8 * 60, endMin: 9 * 60 },
      { startMin: 9 * 60, endMin: 10 * 60 },
    ];
    const trailingGap = {
      date: '2026-12-01',
      technician: { id: 't1', name: 'Tech One' },
      start_time: '10:00',
      end_time: '11:00',
      latest_start_min: 16 * 60,
      day_close_min: 17 * 60,
      detour_minutes: 10,
      drive_in_minutes: 10,
      stops_that_day: 2,
      [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin: 10 * 60, endMin: 11 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
      [DAY_STOP_CONTEXT]: { stops: existingStops, openMin: OPEN_MIN, closeMin: CLOSE_MIN },
    };

    // Simulate fail-open (no DB needed) by passing a slot that walks all hours 10:00..16:00
    const { every } = await guardHintStarts([trailingGap], {
      today: '2026-11-30',
      step: 60,
      spanMin: 60,
      excluded: [],
      topN: 10,
      every: true,
    });
    expect(every.map((s) => s.start_time)).toEqual(['10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00']);
    // 10:00 has 4 slots / 0 wait; 15:00 has 3 slots / 300 wait; 16:00 has 4 slots / 360 wait
    expect(every[0][BLOCK_METRICS]).toEqual({ slots: 4, waitMin: 0, biggestMin: 360 });
    expect(every[5][BLOCK_METRICS]).toEqual({ slots: 3, waitMin: 300, biggestMin: 300 });
    expect(every[6][BLOCK_METRICS]).toEqual({ slots: 4, waitMin: 360, biggestMin: 360 });

    // Give 16:00 a 3-min better detour (7 vs 10 — still within 5-min allowance)
    every[6].detour_minutes = 7;
    every[5].detour_minutes = 8;

    const days = summarizeHintDays(every, { from: '2026-12-01', to: '2026-12-01' });
    const best = pickBestRows(days, { pickedDate: '2026-12-01', today: '2026-11-30' });
    expect(best.day[0].start_time).toBe('10:00');
  });

  test('rain tier still takes strict priority over S1 block steering in pickBestRows', () => {
    const existingStops = [
      { startMin: 8 * 60, endMin: 9 * 60 },
      { startMin: 9 * 60, endMin: 10 * 60 },
    ];
    const h10 = {
      start_time: '10:00', end_time: '11:00', detour_minutes: 10, drive_in_minutes: 10,
      stops_that_day: 2, technician: { id: 't1', name: 'Tech One' },
      [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin: 10 * 60, endMin: 11 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
    };
    const h16 = {
      start_time: '16:00', end_time: '17:00', detour_minutes: 10, drive_in_minutes: 10,
      stops_that_day: 2, technician: { id: 't1', name: 'Tech One' },
      [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin: 16 * 60, endMin: 17 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
    };
    const days = [{ date: '2026-12-01', status: 'open', hours: [h10, h16] }];
    // 10:00 is rainy (tier 1), 16:00 is dry (tier 0) -> dry 16:00 MUST win
    const tierOf = (h) => (h.start_time === '10:00' ? 1 : 0);
    const best = pickBestRows(days, { pickedDate: '2026-12-01', today: '2026-11-30', tierOf });
    expect(best.day.map((h) => h.start_time)).toEqual(['16:00', '10:00']);
  });
});

describe('online booking curation (booking.js curateSlots) integration', () => {
  const existingStops = [
    { startMin: 8 * 60, endMin: 9 * 60 },
    { startMin: 9 * 60, endMin: 10 * 60 },
  ];

  test('curateSlots picks front-loaded 10:00 over slightly lower-detour 16:00 within 5-min allowance', () => {
    const ranked = rankSlotsWithBlockSteering([
      {
        date: '2026-12-01', technician: { id: 't1', name: 'Tech One' },
        start_time: '16:00', end_time: '17:00', detour_minutes: 8, score: 8, stops_that_day: 2,
        [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin: 16 * 60, endMin: 17 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
      },
      {
        date: '2026-12-01', technician: { id: 't1', name: 'Tech One' },
        start_time: '10:00', end_time: '11:00', detour_minutes: 12, score: 12, stops_that_day: 2,
        [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin: 10 * 60, endMin: 11 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
      },
    ]);
    const picks = bookingInternals.curateSlots(ranked, new Date('2026-11-30T12:00:00Z'), 4);
    expect(picks).toHaveLength(1);
    expect(picks[0].start_time).toBe('10:00');
  });

  test('curateSlots picks 16:00 when it saves > 5 min of real drive time', () => {
    const ranked = rankSlotsWithBlockSteering([
      {
        date: '2026-12-01', technician: { id: 't1', name: 'Tech One' },
        start_time: '16:00', end_time: '17:00', detour_minutes: 6, score: 6, stops_that_day: 2,
        [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin: 16 * 60, endMin: 17 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
      },
      {
        date: '2026-12-01', technician: { id: 't1', name: 'Tech One' },
        start_time: '10:00', end_time: '11:00', detour_minutes: 12, score: 12, stops_that_day: 2,
        [BLOCK_METRICS]: blockMetricsFromStops(existingStops, { startMin: 10 * 60, endMin: 11 * 60, openMin: OPEN_MIN, closeMin: CLOSE_MIN }),
      },
    ]);
    const picks = bookingInternals.curateSlots(ranked, new Date('2026-11-30T12:00:00Z'), 4);
    expect(picks).toHaveLength(1);
    expect(picks[0].start_time).toBe('16:00');
  });
});

describe('staff bounded same-service-family tie-break (owner 2026-12-14)', () => {
  test('staffFamilyServiceTypeFor enables staff pickers and stays null for customer pickers', () => {
    const { staffFamilyServiceTypeFor } = findTimeInternals;
    expect(staffFamilyServiceTypeFor({ serviceType: 'Lawn Care' }, false)).toBe('Lawn Care');
    expect(staffFamilyServiceTypeFor({ serviceKey: 'lawn_care' }, false)).toBe('lawn_care');
    expect(staffFamilyServiceTypeFor({ serviceTypes: ['Lawn Care'] }, false)).toBe('Lawn Care');
    expect(staffFamilyServiceTypeFor({ serviceType: 'Lawn Care', customerFacing: true }, false)).toBeNull();
    expect(staffFamilyServiceTypeFor({ serviceType: 'Lawn Care' }, true)).toBeNull();
    expect(staffFamilyServiceTypeFor({ serviceType: 'Lawn Care', noCustomerReads: true }, false)).toBeNull();
  });

  test('arrivalSlotFamilyTie works for both existing and prospective staff visits, excludes self, and skips customer callers', () => {
    const { arrivalSlotFamilyTie } = findTimeInternals;
    const lawnRows = [
      { id: 'l1', technician_id: 't1', service_type: 'Lawn Care', estimated_duration_minutes: 60 },
      { id: 'l2', technician_id: 't1', service_type: 'Lawn Care', estimated_duration_minutes: 60 },
    ];
    const existingCtx = { target: { id: 'l1', service_type: 'Lawn Care' }, rows: lawnRows };
    expect(arrivalSlotFamilyTie(existingCtx, 't1', { routeOrder: ['l1', 'l2'] })).toBe(1.5);
    // Prospective new visit carries no context.target.service_type — falls back to opts.serviceType.
    const prospectiveCtx = { target: { id: '__prospective__' }, rows: lawnRows };
    expect(arrivalSlotFamilyTie(prospectiveCtx, 't1', { routeOrder: ['l1', 'l2', '__prospective__'] }, { serviceType: 'Lawn Care' })).toBe(1.5);
    expect(arrivalSlotFamilyTie(prospectiveCtx, 't1', { routeOrder: ['l1', 'l2', '__prospective__'] }, { serviceTypes: ['Lawn Care'] })).toBe(1.5);
    expect(arrivalSlotFamilyTie(prospectiveCtx, 't1', { routeOrder: ['l1', 'l2', '__prospective__'] }, { serviceTypes: ['Lawn Care', 'Pest Control'] })).toBe(0);
    expect(arrivalSlotFamilyTie(prospectiveCtx, 't1', { routeOrder: ['l1', 'l2', '__prospective__'] }, { serviceType: 'Pest Control' })).toBe(-1.5);
    // Combined lawn + pest moving unit stays neutral (0); same-family co-visit excludes all moving memberIds.
    const mixedUnitCtx = {
      target: {
        id: 'l1',
        service_type: 'Lawn Care',
        memberIds: ['l1', 'p1'],
        memberServices: [{ service_type: 'Lawn Care' }, { service_type: 'Pest Control' }],
      },
      rows: lawnRows,
    };
    expect(arrivalSlotFamilyTie(mixedUnitCtx, 't1', { routeOrder: ['l1', 'l2'] })).toBe(0);
    const sameFamUnitCtx = {
      target: {
        id: 'l1',
        service_type: 'Lawn Care',
        memberIds: ['l1', 'l2'],
        memberServices: [{ service_type: 'Lawn Care' }, { service_type: 'Tree & Shrub' }],
      },
      rows: lawnRows,
    };
    expect(arrivalSlotFamilyTie(sameFamUnitCtx, 't1', { routeOrder: ['l1'] })).toBe(0);
    // Existing visit edit sending pending mixed serviceTypes overrides stored single-service family -> neutral (0).
    expect(arrivalSlotFamilyTie(existingCtx, 't1', { routeOrder: ['l1', 'l2'] }, { serviceTypes: ['Lawn Care', 'Pest Control'] })).toBe(0);
    // Existing visit edit switching a single visit from Lawn Care to Pest Control classifies as Pest (-1.5 on all-lawn day).
    expect(arrivalSlotFamilyTie(existingCtx, 't1', { routeOrder: ['l1', 'l2'] }, { serviceTypes: ['Pest Control'] })).toBe(-1.5);
    // Shared stop edit keeps other moving siblings when pending serviceTypes only names the edited row.
    expect(arrivalSlotFamilyTie(mixedUnitCtx, 't1', { routeOrder: ['l1', 'l2'] }, { serviceTypes: ['Lawn Care'] })).toBe(0);
    // arrival-route.js builds memberServices without row IDs (parallel to memberIds);
    // switching lawn -> pest on a grouped/separated visit must replace the edited member instead of mixing old + new.
    const noIdGroupedCtx = {
      target: {
        id: 'l1',
        service_type: 'Lawn Care',
        memberIds: ['l1', 'p1'],
        memberServices: [{ service_type: 'Lawn Care' }, { service_type: 'Pest Control' }],
      },
      rows: lawnRows,
    };
    expect(arrivalSlotFamilyTie(noIdGroupedCtx, 't1', { routeOrder: ['l1', 'l2'] }, { serviceTypes: ['Pest Control'] })).toBe(-1.5);
    const separatedCtx = {
      target: { id: 'l1', service_type: 'Lawn Care', memberServices: [{ service_type: 'Lawn Care' }] },
      rows: lawnRows,
    };
    expect(arrivalSlotFamilyTie(separatedCtx, 't1', { routeOrder: ['l1', 'l2'] }, { serviceTypes: ['Pest Control'] })).toBe(-1.5);
    // Prospective booking with primary serviceType='Lawn Care' + Pest Control addon stays neutral (0).
    expect(arrivalSlotFamilyTie(
      prospectiveCtx,
      't1',
      { routeOrder: ['l1', 'l2', '__prospective__'] },
      { serviceType: 'Lawn Care', serviceAddons: [{ service_type: 'Pest Control' }] },
    )).toBe(0);
    // Customer-facing callers always stay neutral (0).
    expect(arrivalSlotFamilyTie(prospectiveCtx, 't1', { routeOrder: ['l1', 'l2', '__prospective__'] }, { serviceType: 'Lawn Care', customerFacing: true })).toBe(0);
  });

  test('catalog-keyed family resolution classifies Top Dress as lawn and honors pending edit removal of stored add-ons', async () => {
    const { optsWithStoredAddons, resolveStaffFamilyTarget } = require('../services/scheduling/family-tie-break');
    const { arrivalSlotFamilyTie } = findTimeInternals;
    const fakeDb = (table) => {
      let queryIds = [];
      let queryKeys = [];
      const chain = {
        where(fn) {
          fn({
            whereIn(_col, vals) { queryIds = vals; },
            orWhereIn(_col, vals) { queryKeys = vals; },
          });
          return chain;
        },
        whereIn(_col, vals) { queryIds = vals; return chain; },
        select: async () => {
          if (table === 'services') {
            return queryKeys.includes('top_dress')
              ? [{ id: 'cat-td', service_key: 'top_dress', category: 'lawn_care', name: 'Top Dress' }]
              : [];
          }
          if (table === 'scheduled_service_addons') {
            return queryIds.includes('edited-lawn')
              ? [{ service_type: 'Pest Control', service_id: null }]
              : [];
          }
          return [];
        },
      };
      return chain;
    };

    // Pest Control + Top Dress (key top_dress -> lawn_care catalog category) resolves to neutral (null).
    await expect(resolveStaffFamilyTarget(fakeDb, {
      serviceTypes: ['Pest Control', 'Top Dress'],
      serviceKeys: ['', 'top_dress'],
    }, false)).resolves.toBeNull();
    // Top Dress alone resolves to Lawn Care via catalog key.
    await expect(resolveStaffFamilyTarget(fakeDb, {
      serviceTypes: ['Top Dress'],
      serviceKeys: ['top_dress'],
    }, false)).resolves.toBe('Lawn Care');

    // Editing a Lawn Care visit that previously had a stored Pest Control add-on:
    // pending serviceTypes=['Lawn Care'] removes the add-on so the visit scores +1.5 on an all-lawn day.
    const lawnRows = [
      { id: 'l2', technician_id: 't1', service_type: 'Lawn Care', estimated_duration_minutes: 60 },
    ];
    const editCtx = { target: { id: 'edited-lawn', service_type: 'Lawn Care' }, rows: lawnRows };
    const preparedEdit = await optsWithStoredAddons(
      fakeDb,
      { arrivalWindow: { serviceId: 'edited-lawn' }, serviceTypes: ['Lawn Care'] },
      [{ context: editCtx }],
    );
    expect(arrivalSlotFamilyTie(editCtx, 't1', { routeOrder: ['edited-lawn', 'l2'] }, preparedEdit)).toBe(1.5);

    // Without pending serviceTypes (board drag / reschedule), stored Pest Control add-on keeps it neutral (0).
    const preparedMove = await optsWithStoredAddons(
      fakeDb,
      { arrivalWindow: { serviceId: 'edited-lawn' } },
      [{ context: editCtx }],
    );
    expect(arrivalSlotFamilyTie(editCtx, 't1', { routeOrder: ['edited-lawn', 'l2'] }, preparedMove)).toBe(0);

    // Standalone stored visit with catalog service_id (Top Dress -> lawn_care) preserves catalog identity.
    const { optsWithCapacityFamily, capacitySlotFamilyFields } = require('../services/scheduling/family-tie-break');
    const topDressId = '11111111-1111-4111-8111-111111111111';
    const topDressDb = (table) => {
      let qIds = [];
      let qKeys = [];
      const chain = {
        where(fn) {
          fn({ whereIn(_c, v) { qIds = v; }, orWhereIn(_c, v) { qKeys = v; } });
          return chain;
        },
        whereIn() { return chain; },
        select: async () => (table === 'services' && (qIds.includes(topDressId) || qKeys.includes('top_dressing'))
          ? [{ id: topDressId, service_key: 'top_dressing', category: 'lawn_care', name: 'Top Dress' }]
          : []),
      };
      return chain;
    };
    const standaloneTopDressCtx = {
      target: { id: 'td-row', service_type: 'Top Dress', service_id: topDressId },
      rows: lawnRows,
    };
    const preparedStandalone = await optsWithStoredAddons(
      topDressDb,
      { arrivalWindow: { serviceId: 'td-row' } },
      [{ context: standaloneTopDressCtx }],
    );
    expect(arrivalSlotFamilyTie(standaloneTopDressCtx, 't1', { routeOrder: ['td-row', 'l2'] }, preparedStandalone)).toBe(1.5);

    // Prospective capacity target with service_type='Top Dress' + serviceKey='top_dressing' uses requestedServices catalog key -> Lawn Care (+1.5) and bounded staff score.
    const prospCapCtx = {
      prospective: true,
      target: { id: 'prospective', service_type: 'Top Dress' },
      rows: lawnRows,
    };
    const prospCapOpts = await optsWithCapacityFamily(
      topDressDb,
      { serviceType: 'Top Dress', serviceKey: 'top_dressing' },
      [{ context: prospCapCtx }],
      [{ service_type: 'Top Dress', service_key: 'top_dressing' }],
    );
    const prospFields = capacitySlotFamilyFields({
      fit: { detourMinutes: 10, routeOrder: ['prospective', 'l2'] },
      daysOut: 0,
      context: prospCapCtx,
      techId: 't1',
      capacityFamilyOpts: prospCapOpts,
      familyScore: 8,
    });
    expect(prospFields[STAFF_FAMILY_TIE]).toBe(1.5);
    expect(prospFields.score).toBe(8.5);
    expect(prospFields.service_family_score).toBe(8);

    // Capacity mode resolves the full loaded moving unit (memberServices + siblings) even when excludeServiceIds only lists the selected row.
    const sharedCapacityCtx = {
      target: {
        id: 'l1',
        service_type: 'Lawn Care',
        memberIds: ['l1', 'p1'],
        memberServices: [{ service_type: 'Lawn Care' }, { service_type: 'Pest Control' }],
      },
      rows: lawnRows,
    };
    const capOpts = await optsWithCapacityFamily(
      fakeDb,
      { excludeServiceIds: ['l1'] },
      [{ context: sharedCapacityCtx }],
      [{ service_type: 'Lawn Care' }],
    );
    const sharedFields = capacitySlotFamilyFields({
      fit: { detourMinutes: 10, routeOrder: ['l1', 'p1', 'l2'] },
      daysOut: 0,
      context: sharedCapacityCtx,
      techId: 't1',
      capacityFamilyOpts: capOpts,
      familyScore: 8,
    });
    expect(sharedFields[STAFF_FAMILY_TIE]).toBe(0);
    expect(sharedFields.score).toBe(10);

    // Grouped visit skips moving memberIds in routeOrder to find the real external following neighbor.
    const groupedNeighborCtx = {
      target: {
        id: 'l1',
        service_type: 'Lawn Care',
        memberIds: ['l1', 'l2'],
        memberServices: [{ service_type: 'Lawn Care' }, { service_type: 'Tree & Shrub' }],
      },
      rows: [
        { id: 'ext-lawn', technician_id: 't1', service_type: 'Lawn Care', estimated_duration_minutes: 60 },
        { id: 'ext-pest', technician_id: 't1', service_type: 'Pest Control', estimated_duration_minutes: 60 },
      ],
    };
    // Balanced 50/50 day (dominance 0), external neighbor after moving pair [l1, l2] is ext-pest -> switch penalty -0.3 rounds to -0.5.
    expect(arrivalSlotFamilyTie(groupedNeighborCtx, 't1', { routeOrder: ['l1', 'l2', 'ext-pest', 'ext-lawn'] })).toBe(-0.5);

    // Combined mixed label + same-family add-on stays neutral (preserves mixed-family evidence).
    const { resolveCatalogFamilyLabel, requestedServiceEntries } = require('../services/scheduling/family-tie-break');
    await expect(resolveCatalogFamilyLabel(null, [
      { service_type: 'Lawn Care + Pest Control' },
      { service_type: 'Lawn Care' },
    ])).resolves.toBeNull();

    // Public reschedule passing empty serviceTypes + serviceIdentity + excludeServiceIds leaves requestedServiceEntries empty so stored-row lookup runs.
    expect(requestedServiceEntries({
      serviceTypes: [],
      serviceIdentity: { serviceType: 'Top Dress' },
      excludeServiceIds: ['td-row'],
    })).toEqual([]);

    // Gap mode resolves stored visit siblings and add-ons for existing-visit moves when arrival routing is off.
    const gapDb = (table) => {
      let inIds = [];
      let notInIds = [];
      const chain = {
        whereIn(_col, vals) { inIds = vals; return chain; },
        whereNotIn(_col, vals) { notInIds = vals; return chain; },
        where() { return chain; },
        select: async () => {
          if (table === 'scheduled_services') {
            if (notInIds.length) return [{ id: 'sib-pest', visit_id: 'v1', service_type: 'Pest Control' }];
            if (inIds.includes('own-lawn')) return [{ id: 'own-lawn', visit_id: 'v1', service_type: 'Lawn Care' }];
          }
          return [];
        },
      };
      return chain;
    };
    await expect(resolveStaffFamilyTarget(gapDb, {
      serviceType: 'Lawn Care',
      excludeServiceIds: ['own-lawn'],
    }, false)).resolves.toBeNull();
    await expect(resolveStaffFamilyTarget(gapDb, {
      serviceType: 'Lawn Care',
      excludeServiceIds: ['own-lawn'],
      moveAlone: true,
    }, false)).resolves.toBe('Lawn Care');

    // ADMIN-BUG-R07: technician-scoped request without authorized serviceId NEVER queries arbitrary excludeServiceIds.
    const { resolveStaffFamilyContext, attachStopCatalogFamilies } = require('../services/scheduling/family-tie-break');
    const spyDb = jest.fn(() => ({ whereIn: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), select: jest.fn(async () => []) }));
    const techCtx = await resolveStaffFamilyContext(spyDb, {
      serviceType: 'Lawn Care',
      excludeServiceIds: ['other-tech-secret-visit'],
      familyScopedToTech: 'tech-1',
      familyAuthorizedServiceId: null,
    }, false);
    expect(techCtx).toEqual({ target: 'Lawn Care', excludeIds: [] });
    expect(spyDb).not.toHaveBeenCalled();

    // Gap mode returns all moving sibling IDs in excludeIds so moving siblings never self-score as existing work.
    const sameFamGapDb = (table) => {
      let notIn = [];
      const chain = {
        whereIn() { return chain; },
        whereNotIn(_c, v) { notIn = v; return chain; },
        where() { return chain; },
        select: async () => (table === 'scheduled_services'
          ? (notIn.length
            ? [{ id: 'sib-lawn', visit_id: 'v2', service_type: 'Tree & Shrub' }]
            : [{ id: 'own-lawn', visit_id: 'v2', service_type: 'Lawn Care' }])
          : []),
      };
      return chain;
    };
    const gapCtx = await resolveStaffFamilyContext(sameFamGapDb, { excludeServiceIds: ['own-lawn'] }, false);
    expect(gapCtx.target).toBe('Lawn Care');
    expect(gapCtx.excludeIds).toEqual(['own-lawn', 'sib-lawn']);

    // Existing route stops resolve catalog families (Top Dress -> lawn) for dominance scoring.
    const existingStop = { id: 'td-stop', service_type: 'Top Dress', service_key_snapshot: 'top_dressing', estimated_duration_minutes: 60 };
    await attachStopCatalogFamilies(topDressDb, [existingStop]);
    expect(existingStop.service_family).toBe('lawn');
    const { serviceFamilyTieBreak } = require('../services/auto-dispatch/service-category');
    expect(serviceFamilyTieBreak([existingStop], 'Lawn Care')).toBe(1.5);
  });

  test('resolveCapacityRequestedServices preserves positional catalog keys when serviceTypes is forwarded', async () => {
    const { resolveCapacityRequestedServices } = findTimeInternals;
    await expect(resolveCapacityRequestedServices({
      serviceTypes: ['Pest Control', 'Top Dress'],
      serviceKeys: ['', 'top_dress'],
    })).resolves.toEqual([
      { service_type: 'Pest Control' },
      { service_type: 'Top Dress', service_key: 'top_dress' },
    ]);
    await expect(resolveCapacityRequestedServices({
      serviceTypes: ['Top Dress'],
      serviceKey: 'top_dress',
    })).resolves.toEqual([
      { service_type: 'Top Dress', service_key: 'top_dress' },
    ]);
  });

  test('summarizeHintDays honors explicit STAFF_FAMILY_TIE=0 over legacy capacity service_family_score on mixed visits', () => {
    const days = summarizeHintDays([{
      date: '2026-12-02',
      start_time: '09:00',
      end_time: '10:00',
      detour_minutes: 10,
      drive_in_minutes: 10,
      stops_that_day: 2,
      technician: { id: 't1', name: 'Tech One' },
      service_family_score: 8,
      [STAFF_FAMILY_TIE]: 0,
    }], { from: '2026-12-02', to: '2026-12-02' });
    expect(days[0].hours[0][FAMILY_TIE_SCORE]).toBeUndefined();
  });

  test('candidatesForDay applies <=3 min family tie-break to score for staff pickers without altering detour_minutes or customer pickers', () => {
    const { candidatesForDay } = findTimeInternals;
    const tech = { id: 't1', name: 'Tech One', home_lat: 27.433, home_lng: -82.405 };
    const mkSvc = (id, serviceType) => ({
      id,
      technician_id: 't1',
      scheduled_date: '2026-12-01',
      window_start: '08:00',
      window_end: '09:00',
      estimated_duration_minutes: 60,
      service_type: serviceType,
      lat: 27.433,
      lng: -82.405,
    });
    const run = (services, staffFamilyServiceType) => candidatesForDay('2026-12-01', tech, {
      services,
      scheduleBlocks: [],
      geo: {
        newStop: { lat: 27.433, lng: -82.405 },
        dateFrom: '2026-12-01',
        stopBuffer: 15,
        candidateExpectedMinutes: null,
        durationMinutes: 60,
        dayOpen: 8 * 60,
        earliestStartMin: null,
        startFloorByDate: null,
        todayEt: '2026-11-30',
        todayFloorMin: 0,
        arrivalGraceMinutes: 0,
        staffFamilyServiceType,
      },
      excludeSet: new Set(),
      wantsPackedEnds: false,
      wantsExpectedMinutesCredit: false,
      slotStepMinutes: 60,
      durationMinutes: 60,
      dayOpen: 8 * 60,
      dayClose: 17 * 60,
      everyStepStart: false,
      techStartPoints: false,
    }).candidates[0];

    const matching = run([mkSvc('l1', 'Lawn Care')], 'Lawn Care');
    const opposite = run([mkSvc('p1', 'Pest Control')], 'Lawn Care');
    const customer = run([mkSvc('p1', 'Pest Control')], null);

    expect(matching.service_family_score).toBe(1.5);
    expect(opposite.service_family_score).toBe(-1.5);
    expect(matching.detour_minutes).toBe(opposite.detour_minutes);
    expect(opposite.score - matching.score).toBe(3);
    expect(customer.service_family_score).toBeUndefined();
    expect(customer.score).toBe(customer.detour_minutes);
  });

  test('staff phone picker weekRow prefers a matching-family day within <= 3 min while preserving detour_minutes, rain priority, and > 3 min drive wins', () => {
    const mkSlot = (date, detour, familyScore) => ({
      date,
      start_time: '09:00',
      end_time: '10:00',
      detour_minutes: detour,
      drive_in_minutes: detour,
      stops_that_day: 2,
      technician: { id: 't1', name: 'Tech One' },
      service_family_score: familyScore,
    });
    const days = summarizeHintDays([
      mkSlot('2026-12-02', 12, 1.5),  // all-lawn day: eff 10.5
      mkSlot('2026-12-03', 10, -1.5), // all-pest day: eff 11.5 (2 min less raw detour, within <= 3 min swing)
    ], { from: '2026-12-01', to: '2026-12-05' });

    // Symbol metadata stays hidden from JSON payloads.
    expect(days[1].hours[0][FAMILY_TIE_SCORE]).toBe(1.5);
    expect(JSON.parse(JSON.stringify(days[1].hours[0]))).not.toHaveProperty('service_family_score');

    const close = pickBestRows(days, { pickedDate: '2026-12-01', today: '2026-12-01' });
    expect(close.week.map((c) => c.date)).toEqual(['2026-12-02', '2026-12-03']);
    expect(close.week[0].detour_minutes).toBe(12);

    // > 3 min real drive saving still wins (detour 8, family -1.5 => eff 9.5 < 10.5).
    const widerDays = summarizeHintDays([
      mkSlot('2026-12-02', 12, 1.5),
      mkSlot('2026-12-03', 8, -1.5),
    ], { from: '2026-12-01', to: '2026-12-05' });
    const wider = pickBestRows(widerDays, { pickedDate: '2026-12-01', today: '2026-12-01' });
    expect(wider.week.map((c) => c.date)).toEqual(['2026-12-03', '2026-12-02']);

    // Rain tier still overrides family tie-break.
    const rain = pickBestRows(days, {
      pickedDate: '2026-12-01',
      today: '2026-12-01',
      tierOf: (c) => (c.date === '2026-12-02' ? 1 : 0),
    });
    expect(rain.week.map((c) => c.date)).toEqual(['2026-12-03', '2026-12-02']);
  });

  test('tech-scoped prospective capacity lookups ignore requestedServices sourced from arbitrary excludeServiceIds', async () => {
    const { optsWithCapacityFamily, RESOLVED_FAMILY_TARGET } = require('../services/scheduling/family-tie-break');
    const resolved = await optsWithCapacityFamily(
      null,
      { familyScopedToTech: 'tech-1', familyAuthorizedServiceId: 'own-svc', excludeServiceIds: ['other-tech-svc'] },
      [],
      [{ service_type: 'Lawn Care' }],
    );
    expect(resolved[RESOLVED_FAMILY_TARGET]).toBeNull();
  });

  test('arrivalSlotFamilyTie treats a mixed-family grouped neighbor identically regardless of member order', () => {
    const { arrivalSlotFamilyTie, RESOLVED_FAMILY_TARGET } = require('../services/scheduling/family-tie-break');
    const mkRows = () => [
      { id: 'm-lawn', visit_id: 'v-mix', technician_id: 't1', service_type: 'Lawn Care', estimated_duration_minutes: 60 },
      { id: 'm-pest', visit_id: 'v-mix', technician_id: 't1', service_type: 'Pest Control', estimated_duration_minutes: 60 },
    ];
    const opts = { [RESOLVED_FAMILY_TARGET]: 'Lawn Care' };
    const ctx = { target: { id: 'target-1' }, rows: mkRows() };
    const lawnFirst = arrivalSlotFamilyTie(ctx, 't1', { routeOrder: ['m-lawn', 'm-pest', 'target-1'] }, opts);
    const pestFirst = arrivalSlotFamilyTie(ctx, 't1', { routeOrder: ['m-pest', 'm-lawn', 'target-1'] }, opts);
    expect(lawnFirst).toBe(0);
    expect(pestFirst).toBe(0);
  });

  test('snapshot-only catalog identity (service_key_snapshot without service_id) resolves on arrival routes', async () => {
    const { optsWithStoredAddons, RESOLVED_FAMILY_TARGET } = require('../services/scheduling/family-tie-break');
    const fakeDb = (table) => {
      const chain = {};
      ['where', 'whereIn', 'orWhereIn'].forEach((m) => { chain[m] = () => chain; });
      chain.select = async () => (table === 'services'
        ? [{ id: 'cat-1', service_key: 'top_dress', category: 'lawn_care', name: 'Top Dress' }]
        : []);
      return chain;
    };
    const dayRow = { id: 'r1', technician_id: 't1', service_type: 'Top Dress', service_key_snapshot: 'top_dress', estimated_duration_minutes: 60 };
    const target = { id: 't1', memberServices: [{ service_type: 'Top Dress', service_key_snapshot: 'top_dress' }] };
    const enriched = await optsWithStoredAddons(fakeDb, { arrivalWindow: { serviceId: 't1' } }, [{ context: { target, rows: [dayRow] } }]);
    expect(enriched[RESOLVED_FAMILY_TARGET]).toBe('Lawn Care');
    expect(dayRow.service_family).toBe('lawn');
  });
});
