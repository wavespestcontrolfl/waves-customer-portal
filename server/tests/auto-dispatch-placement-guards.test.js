'use strict';

/**
 * Shared placement guards (placement-guards.js) unit + cross-proposer contract tests:
 * - Hard date bounds (recurring_dispatch_due_date ±3d and lawn_rounds_9 round bounds)
 * - Moved-row same-house integrity rule (no freeze on unrelated moves, no split/escape,
 *   multi-property customers not false-blocked, missing location fails closed, 3+ stops handled)
 * - Contract: every proposer (`candidate-slots`, `two-way-swap`, `full-day-repack`) agrees with
 *   `apply.js` (`buildSingleMoveSpec`) on hard date bounds.
 * - `day-replan` (`planEntries` + `packProposal`) rejects any plan that splits a same-house pair.
 */
jest.mock('../services/auto-dispatch/preferences', () => ({
  getCustomerSchedulingPreferences: jest.fn(async () => ({ preferred_time_window: null, dry_time: null })),
}));

const guards = require('../services/auto-dispatch/placement-guards');
const applyMod = require('../services/auto-dispatch/apply');
const candidateSlots = require('../services/auto-dispatch/candidate-slots');
const dayReplan = require('../services/day-replan/index');

const {
  checkHardDateBounds,
  clampHardDateBounds,
  isSameHousePair,
  hasSameHousePartner,
  movedRowsSplitSameHouse,
} = guards;

describe('placement-guards: hard date bounds', () => {
  test('enforces recurring_dispatch_due_date ±3 days strictly with date-only math', () => {
    const svc = { id: 'v1', scheduled_date: '2027-01-04', recurring_dispatch_due_date: '2027-01-04' };
    expect(checkHardDateBounds(svc, '2027-01-01').ok).toBe(true);
    expect(checkHardDateBounds(svc, '2027-01-07').ok).toBe(true);
    expect(checkHardDateBounds(svc, '2026-12-31')).toMatchObject({ ok: false, code: 'RECURRING_DUE_DATE_LIMIT' });
    expect(checkHardDateBounds(svc, '2027-01-08')).toMatchObject({ ok: false, code: 'RECURRING_DUE_DATE_LIMIT' });
  });

  test('enforces lawn_rounds_9 boundaries across year boundary (Dec 24 vs Dec 25..Feb 2)', () => {
    // Round 1 of programYear 2027 spans 2026-12-25..2027-02-02: Dec 31 -> Jan 4 stays inside Round 1
    const r1Visit = { id: 'v-r1', scheduled_date: '2026-12-31', recurring_pattern: 'lawn_rounds_9' };
    expect(checkHardDateBounds(r1Visit, '2027-01-04').ok).toBe(true);
    expect(checkHardDateBounds(r1Visit, '2026-12-24')).toMatchObject({ ok: false, code: 'LAWN_ROUND_BOUND_LIMIT' });

    // Round 9 of programYear 2026 ends 2026-12-24: Dec 24 -> Dec 26 crosses into Round 1 of 2027
    const r9Visit = { id: 'v-r9', scheduled_date: '2026-12-24', recurring_pattern: 'lawn_rounds_9' };
    expect(checkHardDateBounds(r9Visit, '2026-12-20').ok).toBe(true);
    expect(checkHardDateBounds(r9Visit, '2026-12-26')).toMatchObject({ ok: false, code: 'LAWN_ROUND_BOUND_LIMIT' });

    // Anchors on due || scheduled_date so an already-shifted row keeps its original round anchor
    const shiftedWithDue = {
      id: 'v-due',
      scheduled_date: '2026-12-26',
      recurring_dispatch_due_date: '2026-12-24',
      recurring_pattern: 'lawn_rounds_9',
    };
    expect(checkHardDateBounds(shiftedWithDue, '2026-12-25')).toMatchObject({ ok: false, code: 'LAWN_ROUND_BOUND_LIMIT' });
    expect(checkHardDateBounds(shiftedWithDue, '2026-12-22').ok).toBe(true);
  });

  test('contract: candidate-slots clampHardDateBounds and apply.js buildSingleMoveSpec agree on hard bounds', () => {
    const cases = [
      {
        svc: { id: 'c1', scheduled_date: '2027-01-04', recurring_dispatch_due_date: '2027-01-04', status: 'pending', technician_id: 't1', window_start: '10:00:00', window_end: '11:00:00' },
        target: '2026-12-31',
        expectedCode: 'RECURRING_DUE_DATE_LIMIT',
      },
      {
        svc: { id: 'c2', scheduled_date: '2026-12-24', recurring_pattern: 'lawn_rounds_9', status: 'pending', technician_id: 't1', window_start: '10:00:00', window_end: '11:00:00' },
        target: '2026-12-26',
        expectedCode: 'LAWN_ROUND_BOUND_LIMIT',
      },
    ];

    for (const tc of cases) {
      const clamped = clampHardDateBounds(tc.svc, '2026-12-15', '2027-01-15');
      const targetInsideClamp = tc.target >= clamped.dateFrom && tc.target <= clamped.dateTo;
      expect(targetInsideClamp).toBe(false);

      const candWindow = candidateSlots._internals.searchWindow(
        tc.svc,
        { nowDate: new Date('2026-12-06T09:10:00Z'), lockWindowDays: 5, lookaheadDays: 60, dateToleranceDays: 10 },
      );
      expect(tc.target >= candWindow.dateFrom && tc.target <= candWindow.dateTo).toBe(false);

      expect(() => applyMod.buildSingleMoveSpec(
        tc.svc,
        { date: tc.target, start_time: '10:00', end_time: '11:00', technician_id: 't1' },
        tc.svc,
        {},
      )).toThrow();
      try {
        applyMod.buildSingleMoveSpec(
          tc.svc,
          { date: tc.target, start_time: '10:00', end_time: '11:00', technician_id: 't1' },
          tc.svc,
          {},
        );
      } catch (err) {
        expect(err.code).toBe(tc.expectedCode);
      }
      expect(applyMod.buildSingleMoveSpec(
        { ...tc.svc, recurring_dispatch_due_date: null, recurring_pattern: 'lawn_rounds_9', scheduled_date: '2026-12-24' },
        { date: '2026-12-20', start_time: '10:00', end_time: '11:00', technician_id: 't1' },
        { ...tc.svc, recurring_dispatch_due_date: null, recurring_pattern: 'lawn_rounds_9', scheduled_date: '2026-12-24' },
        {},
      ).options.expect.recurring_pattern).toBe('lawn_rounds_9');
    }
  });

  test('makeMoveGuard rechecks lawn_rounds_9 under the write lock when movingRow changed concurrently', async () => {
    const scored = {
      id: 'v-r9-race',
      scheduled_date: '2026-12-24',
      recurring_pattern: 'quarterly',
      status: 'pending',
      technician_id: 't1',
      window_start: '10:00:00',
      window_end: '11:00:00',
    };
    const guard = applyMod.makeMoveGuard({
      service: scored,
      best: { date: '2026-12-26', start_time: '10:00', end_time: '11:00', technician_id: 't1' },
      config: {},
    });
    const lockedRow = { ...scored, recurring_pattern: 'lawn_rounds_9' };
    await expect(guard({
      trx: {},
      technicianId: 't1',
      service: lockedRow,
      destination: { date: '2026-12-26', start: '10:00', end: '11:00' },
    })).rejects.toMatchObject({ code: 'LAWN_ROUND_BOUND_LIMIT' });
  });
});

describe('placement-guards: same-house moved-row integrity', () => {
  const row = (id, custId, propId, lat, lng, status = 'pending') => ({
    id, customer_id: custId, property_id: propId, lat, lng, status, held_at: null,
  });

  test('distinguishes multi-property landlords and fails closed when location is missing', () => {
    expect(isSameHousePair(row('a', 'c1', 'p1', 27.4, -82.5), row('b', 'c1', 'p1', 27.4, -82.5))).toBe(true);
    expect(isSameHousePair(row('a', 'c1', 'p1', 27.4, -82.5), row('b', 'c1', 'p2', 27.5, -82.4))).toBe(false);
    expect(isSameHousePair(row('a', 'c1', null, 27.4, -82.5), row('b', 'c1', null, 27.4, -82.5))).toBe(true);
    expect(isSameHousePair(row('a', 'c1', null, 27.4, -82.5), row('b', 'c1', null, 27.5, -82.4))).toBe(false);
    // Missing location on both rows -> fails closed as same house
    expect(isSameHousePair(row('a', 'c1', null, null, null), row('b', 'c1', null, null, null))).toBe(true);
    // Stamped service address diverges from customer address -> ignores customer_latitude fallback and fails closed
    const stampedNoCoords = {
      id: 'a', customer_id: 'c1', property_id: null, lat: null, lng: null,
      service_address_line1: '200 Second St', customer_address_line1: '100 First St',
      customer_latitude: 27.9, customer_longitude: -82.1, status: 'pending', held_at: null,
    };
    const partnerAtSecond = {
      id: 'b', customer_id: 'c1', property_id: null, lat: 27.4, lng: -82.5,
      service_address_line1: '200 Second St', status: 'pending', held_at: null,
    };
    expect(isSameHousePair(stampedNoCoords, partnerAtSecond)).toBe(true);
    expect(isSameHousePair(row('a', 'c1', 'p1', 27.4, -82.5), row('b', 'c2', 'p1', 27.4, -82.5))).toBe(false);
  });

  test('rejects splitting or shifting a split same-house member, does not freeze unrelated moves, and allows reuniting', () => {
    const a1 = row('a1', 'cA', 'pA', 27.42, -82.49);
    const a2 = row('a2', 'cA', 'pA', 27.42, -82.49);
    const b1 = row('b1', 'cB', 'pB', 27.48, -82.60);
    const c1 = row('c1', 'cC', 'pC', 27.49, -82.40);
    const beforeSplit = [a1, b1, a2, c1];

    // Moving unrelated c1 between already-split a1 and a2 does NOT freeze the day
    expect(movedRowsSplitSameHouse(beforeSplit, [a1, b1, c1, a2], ['c1'])).toBe(false);
    // Inserting an unrelated stop between a PREVIOUSLY CONTIGUOUS pair IS rejected
    expect(movedRowsSplitSameHouse([a1, a2, b1], [a1, b1, a2], ['b1'])).toBe(true);
    // Moving a1 while leaving b1 between a1 and a2 IS rejected
    expect(movedRowsSplitSameHouse(beforeSplit, [a1, b1, c1, a2], ['a1'])).toBe(true);
    // Moving a1 right next to a2 (reuniting with zero intervening stops) IS allowed
    expect(movedRowsSplitSameHouse(beforeSplit, [b1, c1, a1, a2], ['a1'])).toBe(false);
    // Moving a1 off the day (missing from plannedRows) IS rejected
    expect(movedRowsSplitSameHouse(beforeSplit, [b1, c1, a2], ['a1'])).toBe(true);
    // Multi-property landlord (distinct property_id) is NOT falsely blocked
    const multi1 = row('m1', 'cM', 'pM1', 27.42, -82.49);
    const multi2 = row('m2', 'cM', 'pM2', 27.55, -82.44);
    expect(movedRowsSplitSameHouse([multi1, multi2, b1], [multi1, b1, multi2], ['m1'])).toBe(false);
    // 3 stops at one house: contiguous OK, any non-member inside rejected
    const a3 = row('a3', 'cA', 'pA', 27.42, -82.49);
    expect(movedRowsSplitSameHouse([a1, a2, a3, b1], [b1, a1, a2, a3], ['a1'])).toBe(false);
    expect(movedRowsSplitSameHouse([a1, a2, a3, b1], [a1, a2, b1, a3], ['a3'])).toBe(true);
    // Cancelled/completed rows are excluded from active pairs
    const aDone = row('aDone', 'cA', 'pA', 27.42, -82.49, 'completed');
    expect(hasSameHousePartner(a1, [aDone, b1])).toBe(false);
    expect(movedRowsSplitSameHouse([a1, aDone, b1], [a1, b1, aDone], ['a1'])).toBe(false);

    // Ambiguous missing-location visit X never transitively merges two conflicting known properties (pA vs pB)
    const ambigX = row('x1', 'cA', null, null, null);
    const houseB = row('bSameCust', 'cA', 'pB', 27.55, -82.44);
    expect(guards.buildSameHouseSets([a1, ambigX, houseB]).every((g) => !(g.includes(a1) && g.includes(houseB)))).toBe(true);
    expect(movedRowsSplitSameHouse([a1, a2, houseB, ambigX], [a1, houseB, a2, ambigX], ['bSameCust'])).toBe(true);

    // Equal window_start on shared-window days uses stored route_order (effectiveDayOrder), not input order
    const swA1 = { ...a1, window_start: '09:00:00', window_end: '10:00:00', route_order: 1 };
    const swA2 = { ...a2, window_start: '09:00:00', window_end: '10:00:00', route_order: 2 };
    const swB1 = { ...b1, window_start: '09:00:00', window_end: '10:00:00', route_order: 3 };
    // Input array has [swA1, swB1, swA2], but stored route_order is [swA1(1), swA2(2), swB1(3)] (contiguous!)
    expect(movedRowsSplitSameHouse([swA1, swB1, swA2], [swA1, swB1, swA2], ['b1'])).toBe(true);
  });

  test('day-replan computeTechDay rejects a plan that widens or splits a same-house pair', async () => {
    const mkStop = (id, hour, lat, lng, custId, propId, locked = false) => ({
      id,
      customer_id: custId,
      property_id: propId,
      technician_id: 't1',
      visit_id: null,
      scheduled_date: '2026-12-17',
      window_start: `${String(hour).padStart(2, '0')}:00:00`,
      window_end: `${String(hour + 1).padStart(2, '0')}:00:00`,
      estimated_duration_minutes: 60,
      service_type: 'Quarterly Pest Control Service',
      status: 'pending',
      is_recurring: true,
      recurring_parent_id: `p-${id}`,
      auto_dispatch_locked: locked,
      auto_dispatch_excluded: false,
      lat,
      lng,
      service_address_line1: `${propId} Rd`,
      route_order: null,
    });

    // Same-house pair (s1 at 08:00 locked in south Sarasota, s2 at 11:00 movable at same house)
    // with north Palmetto stops locked at 09:00 & 10:00, west Bradenton stops locked at 12:00..14:00,
    // and south Sarasota stop locked at 16:00.
    // Moving s2 from 11:00 -> 15:00 eliminates the south->west->south zigzag (~20+ min drive saving),
    // but leaves 5 unrelated stops between s1 (08:00) and s2 (15:00) -> MUST reject as same_house_split.
    const s1 = mkStop('s1', 8, 27.36, -82.49, 'c_dup', 'p_dup', true);
    const n9 = mkStop('n9', 9, 27.60, -82.45, 'c_n9', 'p_n9', true);
    const n10 = mkStop('n10', 10, 27.58, -82.44, 'c_n10', 'p_n10', true);
    const s2 = mkStop('s2', 11, 27.36, -82.49, 'c_dup', 'p_dup', false);
    const w12 = mkStop('w12', 12, 27.54, -82.61, 'c_w12', 'p_w12', true);
    const w13 = mkStop('w13', 13, 27.52, -82.63, 'c_w13', 'p_w13', true);
    const w14 = mkStop('w14', 14, 27.50, -82.58, 'c_w14', 'p_w14', true);
    const s16 = mkStop('s16', 16, 27.35, -82.47, 'c_s16', 'p_s16', true);
    const rows = [s1, n9, n10, s2, w12, w13, w14, s16];

    const dayContext = {
      dateStr: '2026-12-17',
      now: new Date('2026-12-04T09:40:00Z'),
      allRows: rows,
      visitCounts: new Map(),
      customerCounts: new Map(rows.map((r) => [r.customer_id, rows.filter((x) => x.customer_id === r.customer_id).length])),
      sent24: new Set(),
      reminder24hOff: new Set(),
      told: new Set(),
      dayTold: new Set(),
      toldStart: new Map(),
      toldCap: new Map(),
      personPlaced: new Set(),
      toldLock: true,
      unifiedNightLocks: true,
    };
    const env = {
      departureMin: 7 * 60 + 30,
      openMin: 8 * 60,
      closeMin: 17 * 60,
      techBlind: false,
      maxPerHour: 1,
      techHomes: new Map([['t1', { lat: 27.49, lng: -82.57 }]]),
    };

    const fakeConn = (table) => {
      if (table !== 'tech_schedule_blocks') throw new Error(`unexpected db table ${table}`);
      const chain = {
        where: () => chain,
        whereNot: () => chain,
        select: async () => [],
      };
      return chain;
    };

    const plan = await dayReplan._internals.computeTechDay(fakeConn, env, {
      dateStr: '2026-12-17',
      techId: 't1',
      rows,
      dayContext,
    });
    expect(plan.sameHouseSplit).toBe(true);
    expect(plan.verdict.accepted).toBe(false);
    expect(plan.verdict.reason).toBe('same_house_split');
    expect(plan.p1?.wouldAccept).toBe(false);
  });
});
