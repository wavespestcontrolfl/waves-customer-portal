'use strict';

const { solveMultiDaySchedule } = require('../services/auto-dispatch/multiday-group-solver');

// Synthetic SWFL coordinates along real corridors (Parrish North vs Sarasota South vs Venice Far South)
const HQ = { lat: 27.4331, lng: -82.4057 };
const PARRISH_1 = { lat: 27.588, lng: -82.426 };
const PARRISH_2 = { lat: 27.595, lng: -82.418 };
const PARRISH_3 = { lat: 27.582, lng: -82.431 };
const SARASOTA_1 = { lat: 27.272, lng: -82.496 };
const SARASOTA_2 = { lat: 27.265, lng: -82.502 };
const SARASOTA_3 = { lat: 27.281, lng: -82.488 };
const VENICE_1 = { lat: 27.099, lng: -82.454 };
const VENICE_2 = { lat: 27.105, lng: -82.448 };

function makeDays(dates, techIds = ['tech-1'], overrides = {}) {
  const days = [];
  for (const date of dates) {
    for (const technicianId of techIds) {
      days.push({
        date,
        technicianId,
        startPoint: HQ,
        maxWorkMin: 540,
        maxStops: 10,
        isBlackout: false,
        ...(overrides[`${date}|${technicianId}`] || overrides[date] || {}),
      });
    }
  }
  return days;
}

describe('Waves Pure-Node Multi-Day Group Route Solver (Phase 2a)', () => {
  const todayEt = '2026-12-17';

  test('executes 2-day cross-exchange (Parrish <-> Sarasota swap) that single-visit greedy misses', () => {
    // Day 1 (Wed Dec 23): 2 locked Parrish + 1 movable Sarasota outlier
    // Day 2 (Thu Dec 24): 2 locked Sarasota + 1 movable Parrish outlier
    // Both days capped at maxStops=3 so neither single relocate can move first!
    const days = makeDays(['2026-12-23', '2026-12-24'], ['tech-1'], {
      '2026-12-23': { maxStops: 3 },
      '2026-12-24': { maxStops: 3 },
    });
    const stops = [
      { id: 'p1', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_1, durationMin: 25, locked: true },
      { id: 'p2', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_2, durationMin: 25, locked: true },
      { id: 's-out', serviceDate: '2026-12-23', technicianId: 'tech-1', ...SARASOTA_3, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
      { id: 's1', serviceDate: '2026-12-24', technicianId: 'tech-1', ...SARASOTA_1, durationMin: 25, locked: true },
      { id: 's2', serviceDate: '2026-12-24', technicianId: 'tech-1', ...SARASOTA_2, durationMin: 25, locked: true },
      { id: 'p-out', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_3, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
    ];
    const res = solveMultiDaySchedule({ stops, days, todayEt });
    expect(res.savedDriveMin).toBeGreaterThan(40);
    expect(res.moves).toEqual(expect.arrayContaining([
      expect.objectContaining({ serviceId: 's-out', fromDate: '2026-12-23', toDate: '2026-12-24' }),
      expect.objectContaining({ serviceId: 'p-out', fromDate: '2026-12-24', toDate: '2026-12-23' }),
    ]));
  });

  test('collapses a 1-stop Saturday scatter day into a matching corridor weekday', () => {
    // Fri Dec 25 (off), Sat Dec 26 has 1 lone Venice stop; Thu Dec 24 has 2 locked Venice stops
    const days = makeDays(['2026-12-24', '2026-12-25', '2026-12-26'], ['tech-1'], {
      '2026-12-25': { isBlackout: true },
    });
    const stops = [
      { id: 'v1', serviceDate: '2026-12-24', technicianId: 'tech-1', ...VENICE_1, durationMin: 25, locked: true },
      { id: 'v2', serviceDate: '2026-12-24', technicianId: 'tech-1', ...VENICE_2, durationMin: 25, locked: true },
      { id: 'sat-lone', serviceDate: '2026-12-26', technicianId: 'tech-1', lat: 27.102, lng: -82.451, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-30' },
    ];
    const res = solveMultiDaySchedule({ stops, days, todayEt });
    expect(res.after.activeDays).toBe(1);
    expect(res.clearedLightDays).toBe(2);
    expect(res.savedDriveMin).toBeGreaterThan(60);
    expect(() => JSON.stringify(res)).not.toThrow();
    expect(res.moves).toEqual([
      expect.objectContaining({ serviceId: 'sat-lone', fromDate: '2026-12-26', toDate: '2026-12-24' }),
    ]);
  });

  test('moves a co-located 2-stop cluster together and keeps co-visit pairs atomic', () => {
    const days = makeDays(['2026-12-23', '2026-12-24']);
    const stops = [
      // Day 1: 2 locked Parrish + 2 movable Venice stops (one is a 2-service co-visit pair!)
      { id: 'p1', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_1, durationMin: 25, locked: true },
      { id: 'p2', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_2, durationMin: 25, locked: true },
      { id: 'v-pair-pest', serviceDate: '2026-12-23', technicianId: 'tech-1', ...VENICE_1, durationMin: 25, locked: false, coVisitKey: 'visit-99', minDate: '2026-12-22', maxDate: '2026-12-28' },
      { id: 'v-pair-lawn', serviceDate: '2026-12-23', technicianId: 'tech-1', ...VENICE_1, durationMin: 20, locked: false, coVisitKey: 'visit-99', minDate: '2026-12-22', maxDate: '2026-12-28' },
      { id: 'v-near', serviceDate: '2026-12-23', technicianId: 'tech-1', ...VENICE_2, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
      // Day 2: locked Venice anchor
      { id: 'v-anchor', serviceDate: '2026-12-24', technicianId: 'tech-1', lat: 27.101, lng: -82.450, durationMin: 25, locked: true },
    ];
    const res = solveMultiDaySchedule({ stops, days, todayEt });
    expect(res.savedDriveMin).toBeGreaterThan(50);
    const movedIds = res.moves.map((m) => m.serviceId).sort();
    expect(movedIds).toEqual(['v-near', 'v-pair-lawn', 'v-pair-pest']);
    expect(new Set(res.moves.map((m) => m.toDate))).toEqual(new Set(['2026-12-24']));
  });

  test('strictly respects hard locks, 5-day destination floor, mowing day, Sunday last-resort, and a full day', () => {
    // Target dates: Dec 21 (< 5-day floor from Dec 17), Dec 27 (Sunday), Dec 23 (Wed mowing blocked), Jan 05 (19d out, already holding its 9 stops)
    const days = makeDays(['2026-12-21', '2026-12-23', '2026-12-24', '2026-12-27', '2027-01-05', '2027-01-06']).map(({ maxStops, ...day }) => day);
    const stops = [
      // Locked Visit 1 outlier -> MUST NOT move
      { id: 'locked-v1', serviceDate: '2026-12-24', technicianId: 'tech-1', ...VENICE_1, durationMin: 25, locked: true, minDate: '2026-12-22', maxDate: '2026-12-30' },
      // Lawn visit whose only corridor day is Wed Dec 23 (mowing blocked) or Sun Dec 27 (Sunday) or Dec 21 (<5d floor) -> MUST NOT move
      { id: 'lawn-mow', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_1, durationMin: 20, locked: false, blockedWeekdays: [3], minDate: '2026-12-21', maxDate: '2026-12-27' },
      // Anchors on illegal days
      { id: 'p-floor', serviceDate: '2026-12-21', technicianId: 'tech-1', ...PARRISH_2, durationMin: 25, locked: true },
      { id: 'p-wed', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_2, durationMin: 25, locked: true },
      { id: 'p-sun', serviceDate: '2026-12-27', technicianId: 'tech-1', ...PARRISH_2, durationMin: 25, locked: true },
      // Jan 05 already has 9 locked Parrish stops -> a cap of 9 blocks a 10th stop!
      ...Array.from({ length: 9 }, (_, i) => ({
        id: `jan5-${i}`, serviceDate: '2027-01-05', technicianId: 'tech-1', lat: 27.588 + i * 0.001, lng: -82.426, durationMin: 25, locked: true,
      })),
      { id: 'jan6-lone', serviceDate: '2027-01-06', technicianId: 'tech-1', ...PARRISH_3, durationMin: 25, locked: false, minDate: '2027-01-04', maxDate: '2027-01-07' },
    ];
    const res = solveMultiDaySchedule({ stops, days, todayEt, options: { maxStopsSoftCap: 9 } });
    expect(res.moves).toEqual([]);
    // A cap of 10 lets jan6-lone join Jan 05, so the cap is what kept it out
    const relaxed = solveMultiDaySchedule({ stops, days, todayEt, options: { maxStopsSoftCap: 10 } });
    expect(relaxed.moves).toEqual([expect.objectContaining({ serviceId: 'jan6-lone', fromDate: '2027-01-06', toDate: '2027-01-05' })]);
    // Missing todayEt fails closed instead of disabling 5-day floor
    expect(() => solveMultiDaySchedule({ stops, days, todayEt: null })).toThrow(/todayEt/);
    // Missing-geo locked co-visit sibling locks its partner too
    const coRes = solveMultiDaySchedule({
      stops: [
        { id: 'c1', coVisitKey: 'v-lock', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_1, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
        { id: 'c2', coVisitKey: 'v-lock', serviceDate: '2026-12-24', technicianId: 'tech-1', lat: null, lng: null, locked: true },
        { id: 'anc', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_2, locked: true },
      ],
      days: makeDays(['2026-12-23', '2026-12-24']),
      todayEt,
    });
    expect(coRes.moves).toEqual([]);
    // A day containing a stop with missing coordinates is frozen (no moves in or out), and minDestDaysOut cannot bypass MIN_DESTINATION_DAYS_OUT
    const frozenRes = solveMultiDaySchedule({
      stops: [
        { id: 'bad-geo', serviceDate: '2026-12-24', technicianId: 'tech-1', lat: null, lng: null, locked: false },
        { id: 'good-on-frozen', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_1, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
        { id: 'anc-23', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_2, locked: true },
        { id: 'early-floor', serviceDate: '2026-12-23', technicianId: 'tech-1', ...VENICE_1, locked: false, minDate: '2026-12-19', maxDate: '2026-12-23' },
        { id: 'anc-19', serviceDate: '2026-12-19', technicianId: 'tech-1', ...VENICE_2, locked: true },
      ],
      days: makeDays(['2026-12-19', '2026-12-23', '2026-12-24']),
      todayEt,
      options: { minDestDaysOut: 1 },
    });
    expect(frozenRes.moves).toEqual([]);
    // Blank/zero coordinates and invalid startPoint also freeze the day via hasUsableCoords
    const blankCoordRes = solveMultiDaySchedule({
      stops: [
        { id: 'blank-geo', serviceDate: '2026-12-24', technicianId: 'tech-1', lat: '', lng: '', locked: false },
        { id: 'good-on-blank', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_1, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
        { id: 'good-on-bad-depot', serviceDate: '2026-12-26', technicianId: 'tech-1', ...PARRISH_1, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
        { id: 'anc-23', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_2, locked: true },
      ],
      days: makeDays(['2026-12-23', '2026-12-24', '2026-12-26'], ['tech-1'], {
        '2026-12-26': { startPoint: { lat: '', lng: '' } },
      }),
      todayEt,
    });
    expect(blankCoordRes.moves).toEqual([]);
    // Zero time budget exits immediately during preprocessing with timedOut=true and zero moves
    const timeoutRes = solveMultiDaySchedule({
      stops: [{ id: 't1', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_1, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' }],
      days: makeDays(['2026-12-23', '2026-12-24']),
      todayEt,
      options: { timeBudgetMs: 0 },
    });
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.before.totalDriveMin).toBeNull();
    expect(timeoutRes.savedDriveMin).toBeNull();
    expect(timeoutRes.moves).toEqual([]);
    // Unassigned stop freezes named-tech days even when an explicit null-tech day exists; allowCrossTech never unassigns an assigned visit
    const unassignedFreezeRes = solveMultiDaySchedule({
      stops: [
        { id: 'unassigned-1', serviceDate: '2026-12-23', technicianId: null, ...PARRISH_2, locked: true },
        { id: 'named-anchor', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_3, locked: true },
        { id: 'mover-1', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_1, durationMin: -10, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
      ],
      days: [...makeDays(['2026-12-23', '2026-12-24'], ['tech-1', null])],
      todayEt,
      options: { moveCostMin: 0, allowCrossTech: true },
    });
    expect(unassignedFreezeRes.moves).toEqual([]);
  });

  test('never collapses recurring siblings onto one date, never ping-pongs lone stops across empty days, and honors customer blackouts & preferred weekdays', () => {
    // 1. Recurring siblings on Dec 22 & Dec 29 with overlapping bounds around Dec 24 Parrish anchor
    const days = makeDays(['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-29', '2026-12-30']);
    const stops = [
      { id: 'anchor', serviceDate: '2026-12-24', technicianId: 'tech-1', ...PARRISH_1, durationMin: 25, locked: true },
      { id: 'sib-1', seriesKey: 'series-A', serviceDate: '2026-12-22', technicianId: 'tech-1', ...PARRISH_2, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' },
      { id: 'sib-2', seriesKey: 'series-A', serviceDate: '2026-12-29', technicianId: 'tech-1', ...PARRISH_3, durationMin: 25, locked: false, minDate: '2026-12-24', maxDate: '2026-12-30' },
      // Customer blackout covers Dec 24 -> cannot join Dec 24 anchor
      { id: 'blackout-stop', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_2, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-26', blackoutStart: '2026-12-24', blackoutEnd: '2026-12-24' },
      // Preferred weekday = Wed (3) only -> cannot move onto Thu Dec 24
      { id: 'pref-wed', serviceDate: '2026-12-23', technicianId: 'tech-1', ...PARRISH_3, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-26', allowedWeekdays: [3] },
    ];
    const res = solveMultiDaySchedule({ stops, days, todayEt });
    const finalDate = (id, orig) => res.moves.find((m) => m.serviceId === id)?.toDate || orig;
    expect(finalDate('sib-1', '2026-12-22')).not.toBe(finalDate('sib-2', '2026-12-29'));
    expect(finalDate('sib-1', '2026-12-22') < finalDate('sib-2', '2026-12-29')).toBe(true);
    expect(finalDate('blackout-stop', '2026-12-23')).toBe('2026-12-23');
    expect(finalDate('pref-wed', '2026-12-23')).toBe('2026-12-23');

    // 2. Lone movable stop with only empty neighbor days must stop immediately without ping-pong
    const pingDays = makeDays(['2026-12-23', '2026-12-24', '2026-12-26']);
    const pingRes = solveMultiDaySchedule({
      stops: [{ id: 'lone', serviceDate: '2026-12-23', technicianId: 'tech-1', ...VENICE_1, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-28' }],
      days: pingDays,
      todayEt,
    });
    expect(pingRes.moves).toEqual([]);
  });

  describe('owner rules for the month planner (2026-12-30)', () => {
    // One Sarasota stop alone on Tuesday; two more on Thursday. The planner wants it on Thursday.
    const lone = { id: 'lone', serviceDate: '2026-12-22', technicianId: 'tech-1', customerId: 'c-1', ...SARASOTA_1, durationMin: 25, locked: false, minDate: '2026-12-22', maxDate: '2026-12-25' };
    const near = (id, date, at, extra = {}) => ({ id, serviceDate: date, technicianId: 'tech-1', customerId: `c-${id}`, ...at, durationMin: 25, locked: true, ...extra });
    const solve = (stops, dates = ['2026-12-22', '2026-12-24'], overrides = {}) => solveMultiDaySchedule({ stops, days: makeDays(dates, ['tech-1'], overrides), todayEt: '2026-12-15' });

    test('two services at one home never land on the same day', () => {
      const moved = solve([lone, near('a', '2026-12-24', SARASOTA_2), near('b', '2026-12-24', SARASOTA_3)]);
      expect(moved.moves).toEqual([expect.objectContaining({ serviceId: 'lone', toDate: '2026-12-24' })]);
      const sameHome = solve([lone, near('a', '2026-12-24', SARASOTA_2), near('b', '2026-12-24', SARASOTA_1, { customerId: 'c-1' })]);
      expect(sameHome.moves).toEqual([]);
      const sameKey = solve([{ ...lone, homeKey: 'p:c-1:1' }, near('a', '2026-12-24', SARASOTA_2), near('b', '2026-12-24', SARASOTA_3, { customerId: 'c-1', homeKey: 'p:c-1:1' })]);
      expect(sameKey.moves).toEqual([]);
      const secondHome = solve([lone, near('a', '2026-12-24', SARASOTA_2), near('b', '2026-12-24', SARASOTA_3, { customerId: 'c-1' })]);
      expect(secondHome.moves).toHaveLength(1);
      const nextDoor = (propertyId) => solve([{ ...lone, propertyId: 1 }, near('a', '2026-12-24', SARASOTA_2), near('b', '2026-12-24', { ...SARASOTA_1, lat: SARASOTA_1.lat + 0.0005 }, { customerId: 'c-1', propertyId })]);
      expect(nextDoor(2).moves).toHaveLength(1);
      expect(nextDoor(1).moves).toEqual([]);
      expect(nextDoor(null).moves).toEqual([]);
    });

    test('any visit may join the far-south Friday (owner 2026-12-31), and a south visit stays on its Friday', () => {
      const FRI = '2026-12-25'; const south = { [FRI]: { routeZones: ['venice'] } };
      const friday = [near('a', FRI, SARASOTA_2), near('b', FRI, SARASOTA_3)];
      expect(solve([lone, ...friday], ['2026-12-22', FRI]).moves).toHaveLength(1);
      expect(solve([lone, ...friday], ['2026-12-22', FRI], south).moves).toHaveLength(1);

      const southStop = { ...lone, ...VENICE_1, routeZone: 'venice' };
      expect(solve([southStop, near('v', FRI, VENICE_2)], ['2026-12-22', FRI], south).moves).toEqual([expect.objectContaining({ serviceId: 'lone', toDate: FRI })]);

      const onFriday = { ...southStop, serviceDate: FRI };
      const tuesday = [near('v', '2026-12-22', VENICE_2)];
      expect(solve([onFriday, ...tuesday], ['2026-12-22', FRI]).moves).toHaveLength(1);
      expect(solve([onFriday, ...tuesday], ['2026-12-22', FRI], south).moves).toEqual([]);
    });
  });

  describe('the whole month at once (owner 2026-12-31)', () => {
    const DATES = ['2027-01-11', '2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15'];
    const TOWNS = [PARRISH_1, SARASOTA_1, VENICE_1, { lat: 27.498, lng: -82.575 }];
    // Twenty visits booked with no thought for the map: each day holds one of every town.
    const scattered = DATES.flatMap((date, d) => TOWNS.map((town, n) => ({
      id: `v${d}-${n}`, serviceDate: date, technicianId: 'tech-1', customerId: `c-${d}-${n}`, lat: town.lat + d * 0.004, lng: town.lng, durationMin: 25,
      minDate: DATES[0], maxDate: DATES[4],
    })));
    const month = (options, overrides = {}) => solveMultiDaySchedule({ stops: scattered, days: makeDays(DATES, ['tech-1'], overrides), todayEt: '2026-12-31', options });

    test('sorts a scattered week by town, and the same week always gives the same plan', () => {
      const plan = month();
      expect(plan.savedDriveMin).toBeGreaterThan(plan.before.totalDriveMin * 0.3);
      expect(month().moves).toEqual(plan.moves);
    });

    test('moves a visit only when the month is better for it', () => {
      const plan = month();
      expect(plan.savedDriveMin / plan.moves.length).toBeGreaterThan(5);
      expect(month({ moveCostMin: 500 }).moves).toEqual([]);
    });

    test('never fills a day past 12 stops, and keeps a visit off a day it was refused', () => {
      const full = (count) => solveMultiDaySchedule({
        stops: [
          ...Array.from({ length: count }, (_, i) => ({ id: `held-${i}`, serviceDate: DATES[0], technicianId: 'tech-1', customerId: `h-${i}`, lat: VENICE_1.lat + i * 0.001, lng: VENICE_1.lng, durationMin: 25, locked: true })),
          { id: 'joins', serviceDate: DATES[2], technicianId: 'tech-1', customerId: 'c-j', ...VENICE_2, durationMin: 25, minDate: DATES[0], maxDate: DATES[4] },
        ],
        days: makeDays(DATES).map(({ maxStops, ...day }) => day), todayEt: '2026-12-31',
      }).moves;
      expect(full(11)).toEqual([expect.objectContaining({ serviceId: 'joins', toDate: DATES[0] })]);
      expect(full(12)).toEqual([]);
      const first = month().moves[0];
      const refused = solveMultiDaySchedule({
        stops: scattered.map((s) => (s.id === first.serviceId ? { ...s, bannedDates: [first.toDate] } : s)), days: makeDays(DATES), todayEt: '2026-12-31',
      });
      expect(refused.moves.find((m) => m.serviceId === first.serviceId)?.toDate).not.toBe(first.toDate);
    });
  });
});
