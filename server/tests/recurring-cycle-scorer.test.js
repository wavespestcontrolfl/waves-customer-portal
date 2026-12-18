'use strict';

const {
  corridorForLocation,
  scoreAnchorCandidates,
  evaluateBirthCorridorShadow,
} = require('../services/scheduling/recurring-cycle-scorer');
const featureGates = require('../config/feature-gates');

const VENICE_PT = { lat: 27.099, lng: -82.454 };
const PARRISH_PT = { lat: 27.588, lng: -82.426 };
const LWR_PT = { lat: 27.433, lng: -82.406 };

describe('Waves 12-Month Multi-Cycle Birth-Time Recurring Scorer (Phase 2b)', () => {
  test('classifies SWFL corridors accurately by ZIP and lat/lng fallback', () => {
    expect(corridorForLocation({ zip: '34219' })).toBe('north_manatee');
    expect(corridorForLocation({ zip: '34209' })).toBe('west_bradenton_ami');
    expect(corridorForLocation({ zip: '34211' })).toBe('lwr_core');
    expect(corridorForLocation({ zip: '34232' })).toBe('sarasota_osprey');
    expect(corridorForLocation({ zip: '34285' })).toBe('south_venice');
    expect(corridorForLocation({ lat: 27.59, lng: -82.42 })).toBe('north_manatee');
    expect(corridorForLocation({ lat: 27.10, lng: -82.45 })).toBe('south_venice');
    expect(corridorForLocation({})).toBe('unknown');
    expect(corridorForLocation({ lat: null, lng: null })).toBe('unknown');
  });

  test('aligns a new monthly Venice series onto Friday corridor dates across 12 months instead of empty Tuesdays', () => {
    // 2027-01-08 is the 2nd Friday of January -> addETMonthsByWeekday walks the 2nd Friday of every month
    const existingByDate = new Map();
    const secondFridays = [
      '2027-02-12', '2027-03-12', '2027-04-09', '2027-05-14', '2027-06-11',
      '2027-07-09', '2027-08-13', '2027-09-10', '2027-10-08', '2027-11-12', '2027-12-10',
    ];
    for (const d of secondFridays) {
      existingByDate.set(d, [{ lat: 27.101, lng: -82.452, corridor: 'south_venice' }]);
    }
    // Candidate 1 (baseline): Tue 2027-01-05 (lands on empty Tuesdays all year)
    // Candidate 2: Fri 2027-01-08 (lands on existing 2nd-Friday Venice corridor all year!)
    const ranked = scoreAnchorCandidates({
      point: VENICE_PT,
      zip: '34285',
      pattern: 'monthly',
      candidateAnchorDates: ['2027-01-05', '2027-01-08'],
      existingByDate,
    });
    expect(ranked[0].anchorDate).toBe('2027-01-08');
    expect(ranked[0].corridorMatches).toBeGreaterThanOrEqual(9);
    expect(ranked[0].savingVsBaselineMin).toBeGreaterThan(500);
  });

  test('penalizes 1-stop Saturday spawns and over-9-stop reserve cap breaches', () => {
    // Anchor A (2027-01-09, Sat): spawns empty Saturdays
    // Anchor B (2027-01-07, Thu): lands on already-9-stop Thursdays (over soft cap)
    // Anchor C (2027-01-06, Wed): lands on a 4-stop Parrish Wednesday (under reserve cap!)
    const existingByDate = new Map();
    const fullStops = Array.from({ length: 9 }, () => ({ lat: PARRISH_PT.lat, lng: PARRISH_PT.lng, corridor: 'north_manatee' }));
    const openStops = Array.from({ length: 4 }, () => ({ lat: PARRISH_PT.lat, lng: PARRISH_PT.lng, corridor: 'north_manatee' }));
    // Populate quarterly occurrences for Thu and Wed
    for (const d of ['2027-04-01', '2027-07-01', '2027-10-07']) existingByDate.set(d, fullStops);
    for (const d of ['2027-04-07', '2027-07-07', '2027-10-06']) existingByDate.set(d, openStops);

    const ranked = scoreAnchorCandidates({
      point: PARRISH_PT,
      zip: '34219',
      pattern: 'quarterly',
      candidateAnchorDates: ['2027-01-09', '2027-01-07', '2027-01-06'],
      existingByDate,
    });
    expect(ranked[0].anchorDate).toBe('2027-01-06');
    expect(ranked[0].overCapHits).toBe(0);
    expect(ranked[0].weekendSpawns).toBe(0);
    const sat = ranked.find((r) => r.anchorDate === '2027-01-09');
    expect(sat.weekendSpawns).toBeGreaterThan(0);
  });

  test('gate off performs zero DB reads and strict parser rejects arbitrary truthy values', async () => {
    const prev = process.env.GATE_RECURRING_BIRTH_CORRIDOR;
    try {
      delete process.env.GATE_RECURRING_BIRTH_CORRIDOR;
      expect(featureGates.recurringBirthCorridorMode()).toBe('off');
      process.env.GATE_RECURRING_BIRTH_CORRIDOR = 'true';
      expect(featureGates.recurringBirthCorridorMode()).toBe('off');
      process.env.GATE_RECURRING_BIRTH_CORRIDOR = 'shadow';
      expect(featureGates.recurringBirthCorridorMode()).toBe('shadow');

      delete process.env.GATE_RECURRING_BIRTH_CORRIDOR;
      const throwingConn = jest.fn(() => { throw new Error('must not query DB when gate is off'); });
      const res = await evaluateBirthCorridorShadow(throwingConn, { scheduled_date: '2027-01-05', lat: LWR_PT.lat, lng: LWR_PT.lng }, { pattern: 'monthly' });
      expect(res).toEqual({ status: 'off' });
      expect(throwingConn).not.toHaveBeenCalled();

      // Gate on: post-insert horizon query excludes parent series & excludeIds, applies bookedVisitOrLiveHold,
      // and scopes to technician when assigned (tech-blind when unassigned).
      process.env.GATE_RECURRING_BIRTH_CORRIDOR = 'shadow';
      const seenWhereNot = [];
      const seenWhereNotIn = [];
      const seenWhere = [];
      const seenWhereNull = [];
      const seenOrWhereRaw = [];
      const makeMockConn = (rows) => (table) => {
        const subBuilder = {
          where(...x) { seenWhere.push(x); return subBuilder; },
          whereNull(c) { seenWhereNull.push(c); return subBuilder; },
          orWhereNull(c) { seenWhereNull.push(c); return subBuilder; },
          orWhereRaw(s) { seenOrWhereRaw.push(s); return subBuilder; },
          orWhereNot(...x) { seenWhereNot.push(x); return subBuilder; },
        };
        const chain = {
          leftJoin() { return chain; },
          where(...a) { if (typeof a[0] === 'function') a[0].call(subBuilder, subBuilder); else seenWhere.push(a); return chain; },
          whereNull(c) { seenWhereNull.push(c); return chain; },
          whereNotNull() { return chain; },
          whereRaw() { return chain; },
          whereIn() { return chain; },
          whereBetween() { return chain; },
          whereNot(...a) { seenWhereNot.push(a); return chain; },
          whereNotIn(...a) { seenWhereNotIn.push(a); return chain; },
          select() { return table === 'schedule_blackout_dates' ? Promise.resolve([]) : chain; },
          limit() { return Promise.resolve(table.startsWith('scheduled_services') ? rows : []); },
          first() { return Promise.resolve(null); },
        };
        return chain;
      };
      const mockRows = [
        // Legacy null-visit_id co-visit pair at same customer/window/premise -> collapses to 1 physical stop via physicalStops
        {
          id: 'cov-1', scheduled_date: '2027-02-12', window_start: '09:00', window_end: '11:00', visit_id: null,
          customer_id: 'cust-7', lat: 27.101, lng: -82.452, service_address_line1: '100 Venice Ave', service_address_zip: '34285',
        },
        {
          id: 'cov-2', scheduled_date: '2027-02-12', window_start: '09:00', window_end: '11:00', visit_id: null,
          customer_id: 'cust-7', lat: 27.101, lng: -82.452, service_address_line1: '100 Venice Ave', service_address_zip: '34285',
        },
      ];
      const shadowRes = await evaluateBirthCorridorShadow(
        makeMockConn(mockRows),
        { id: 'parent-99', technician_id: 'tech-1', scheduled_date: '2027-01-05', lat: VENICE_PT.lat, lng: VENICE_PT.lng, service_address_zip: '34285' },
        { pattern: 'monthly', excludeIds: ['child-1', 'child-2'] },
      );
      expect(shadowRes.status).toBe('shadow');
      expect(seenWhere).toContainEqual(['scheduled_services.technician_id', 'tech-1']);
      expect(seenWhereNot).toContainEqual(['scheduled_services.id', 'parent-99']);
      expect(seenWhereNot).toContainEqual(['scheduled_services.recurring_parent_id', 'parent-99']);
      expect(seenWhereNotIn).toContainEqual(['scheduled_services.id', ['child-1', 'child-2']]);
      expect(seenWhereNull).toContain('scheduled_services.reservation_expires_at');
      expect(seenOrWhereRaw.some((s) => s.includes('scheduled_services.customer_id IS NOT NULL'))).toBe(true);

      // Unassigned parent stays tech-blind, and explicit technicianId: null overrides an assigned parent's technician_id
      seenWhere.length = 0;
      seenWhereNull.length = 0;
      const unassignedRes = await evaluateBirthCorridorShadow(
        makeMockConn(mockRows),
        { id: 'parent-100', technician_id: 'tech-assigned', scheduled_date: '2027-01-05', lat: VENICE_PT.lat, lng: VENICE_PT.lng, service_address_zip: '34285' },
        { pattern: 'monthly', technicianId: null },
      );
      expect(unassignedRes.status).toBe('shadow');
      expect(seenWhereNull).not.toContain('scheduled_services.technician_id');
      expect(seenWhere.some((w) => w[0] === 'scheduled_services.technician_id')).toBe(false);

      // Future-address override on parent (recurring_template_overrides.appointment_address) overrides parent geo/ZIP
      const overrideRes = await evaluateBirthCorridorShadow(
        makeMockConn([]),
        {
          id: 'parent-101', scheduled_date: '2027-01-05', lat: PARRISH_PT.lat, lng: PARRISH_PT.lng, service_address_zip: '34219',
          recurring_template_overrides: { appointment_address: { lat: VENICE_PT.lat, lng: VENICE_PT.lng, service_address_zip: '34285' } },
        },
        { pattern: 'quarterly' },
      );
      expect(overrideRes.status).toBe('shadow');
      expect(overrideRes.best.corridor).toBe('south_venice');
    } finally {
      if (prev === undefined) delete process.env.GATE_RECURRING_BIRTH_CORRIDOR;
      else process.env.GATE_RECURRING_BIRTH_CORRIDOR = prev;
    }
  });

  test('projects ongoing weekly and biweekly series across full 12-month horizon while honoring explicit fixed counts', () => {
    const weeklyOngoing = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'weekly',
      candidateAnchorDates: ['2027-01-05'], existingByDate: new Map(),
    });
    expect(weeklyOngoing[0].occurrenceCount).toBeGreaterThanOrEqual(50);

    const biweeklyOngoing = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'biweekly',
      candidateAnchorDates: ['2027-01-05'], existingByDate: new Map(),
    });
    expect(biweeklyOngoing[0].occurrenceCount).toBeGreaterThanOrEqual(25);

    const weeklyFixed = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'weekly', plannedCount: 6,
      candidateAnchorDates: ['2027-01-05'], existingByDate: new Map(),
    });
    expect(weeklyFixed[0].occurrenceCount).toBe(5);

    // Explicit visitsPerYear=52 is not capped at 24, and explicit multi-year plannedCount stays inside 365-day horizon
    const weeklyAnnual = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'weekly', visitsPerYear: 52,
      candidateAnchorDates: ['2027-01-05'], existingByDate: new Map(),
    });
    expect(weeklyAnnual[0].occurrenceCount).toBeGreaterThanOrEqual(50);
    const quarterlyLong = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'quarterly', plannedCount: 24,
      candidateAnchorDates: ['2027-01-05'], existingByDate: new Map(),
    });
    expect(quarterlyLong[0].occurrenceCount).toBeLessThanOrEqual(4);
  });

  test('scores multi-tech trucks separately (two 5-stop trucks are not over-cap) and filters seasonal/blackout offset anchors', async () => {
    // Two separate trucks on the same dates (5 Venice stops on tech-1 + 5 Parrish stops on tech-2)
    const existingByDate = new Map();
    for (const d of ['2027-04-06', '2027-07-06', '2027-10-05']) {
      existingByDate.set(d, [
        ...Array.from({ length: 5 }, () => ({ technicianId: 'tech-1', lat: VENICE_PT.lat, lng: VENICE_PT.lng, corridor: 'south_venice' })),
        ...Array.from({ length: 5 }, () => ({ technicianId: 'tech-2', lat: PARRISH_PT.lat, lng: PARRISH_PT.lng, corridor: 'north_manatee' })),
      ]);
    }
    const ranked = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'quarterly',
      candidateAnchorDates: ['2027-01-05'], existingByDate,
    });
    expect(ranked[0].overCapHits).toBe(0);
    expect(ranked[0].corridorMatches).toBe(3);

    // Folding an unassigned 10:00 stop into 09:00 + 11:00 assigned stops preserves canonical 09:00 -> 10:00 -> 11:00 order
    const orderedStops = [
      { technicianId: 'tech-1', window_start: '09:00', ...PARRISH_PT, corridor: 'north_manatee' },
      { technicianId: 'tech-1', window_start: '11:00', ...VENICE_PT, corridor: 'south_venice' },
      { technicianId: null, window_start: '10:00', ...LWR_PT, corridor: 'lwr_core' },
    ];
    const allAssigned = orderedStops.map((s) => ({ ...s, technicianId: 'tech-1' }));
    const rMixed = scoreAnchorCandidates({ point: LWR_PT, zip: '34211', pattern: 'quarterly', candidateAnchorDates: ['2027-01-05'], existingByDate: new Map([['2027-04-06', orderedStops]]) });
    const rSame = scoreAnchorCandidates({ point: LWR_PT, zip: '34211', pattern: 'quarterly', candidateAnchorDates: ['2027-01-05'], existingByDate: new Map([['2027-04-06', allAssigned]]) });
    expect(rMixed[0].totalDriveMin).toBe(rSame[0].totalDriveMin);

    // Adding 1 unassigned stop onto a tech's 9-stop day keeps the route over-cap (never treated as a fake second truck)
    const capByDate = new Map();
    for (const d of ['2027-04-06', '2027-07-06', '2027-10-05']) {
      capByDate.set(d, [
        ...Array.from({ length: 9 }, () => ({ technicianId: 'tech-1', lat: VENICE_PT.lat, lng: VENICE_PT.lng, corridor: 'south_venice' })),
        { technicianId: null, lat: VENICE_PT.lat, lng: VENICE_PT.lng, corridor: 'south_venice' },
      ]);
    }
    const capped = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'quarterly',
      candidateAnchorDates: ['2027-01-05'], existingByDate: capByDate,
    });
    expect(capped[0].overCapHits).toBe(3);

    // Annual ordinal-weekday shift never drops its required follow-up to 0 to fake savings
    const annualRanked = scoreAnchorCandidates({
      point: VENICE_PT, zip: '34285', pattern: 'annual',
      candidateAnchorDates: ['2027-01-12', '2027-01-08'], existingByDate: new Map(),
    });
    expect(annualRanked.every((r) => r.occurrenceCount === 1)).toBe(true);
    expect(annualRanked[0].savingVsBaselineMin).toBe(0);

    // Seasonal Feb-Oct anchor on 2027-02-01 must NOT pick off-season January anchors or DB blackout dates before baseDate
    const prev = process.env.GATE_RECURRING_BIRTH_CORRIDOR;
    try {
      process.env.GATE_RECURRING_BIRTH_CORRIDOR = 'shadow';
      const seenBlackoutBounds = [];
      const emptyConn = (table) => {
        const chain = {
          leftJoin: () => chain, where: () => chain, whereNull: () => chain, whereNotNull: () => chain,
          whereIn: () => chain,
          whereBetween: (col, bounds) => { if (table === 'schedule_blackout_dates') seenBlackoutBounds.push(bounds); return chain; },
          whereNot: () => chain, whereNotIn: () => chain,
          select: () => (table === 'schedule_blackout_dates' ? Promise.resolve([{ date: '2027-02-04' }]) : chain),
          limit: () => Promise.resolve([]), first: () => Promise.resolve(null),
        };
        return chain;
      };
      const res = await evaluateBirthCorridorShadow(
        emptyConn,
        { id: 's-1', scheduled_date: '2027-02-01', lat: VENICE_PT.lat, lng: VENICE_PT.lng, service_address_zip: '34285' },
        { pattern: 'seasonal_feb_oct', blackoutDates: new Set(['2027-02-02', '2027-02-03']) },
      );
      expect(res.status).toBe('shadow');
      expect(seenBlackoutBounds[0][0]).toBe('2027-01-27');
      expect(res.best.anchorDate >= '2027-02-01').toBe(true);
      expect(['2027-02-02', '2027-02-03', '2027-02-04']).not.toContain(res.best.anchorDate);
    } finally {
      if (prev === undefined) delete process.env.GATE_RECURRING_BIRTH_CORRIDOR;
      else process.env.GATE_RECURRING_BIRTH_CORRIDOR = prev;
    }
  });
});
