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

      // Gate on: post-insert horizon query excludes parent series & excludeIds and scopes to technician
      process.env.GATE_RECURRING_BIRTH_CORRIDOR = 'shadow';
      const seenWhereNot = [];
      const seenWhereNotIn = [];
      const seenWhere = [];
      const mockConn = (table) => {
        const subBuilder = {
          where(...x) { seenWhere.push(x); return subBuilder; },
          whereNull() { return subBuilder; },
          orWhereNull() { return subBuilder; },
          orWhereNot(...x) { seenWhereNot.push(x); return subBuilder; },
        };
        const chain = {
          leftJoin() { return chain; },
          where(...a) { if (typeof a[0] === 'function') a[0].call(subBuilder, subBuilder); else seenWhere.push(a); return chain; },
          whereNull() { return chain; },
          whereNotNull() { return chain; },
          whereRaw() { return chain; },
          whereIn() { return chain; },
          whereBetween() { return chain; },
          whereNot(...a) { seenWhereNot.push(a); return chain; },
          whereNotIn(...a) { seenWhereNotIn.push(a); return chain; },
          select() { return chain; },
          limit() {
            return Promise.resolve(table.startsWith('scheduled_services') ? [
              { id: 'other-1', scheduled_date: '2027-02-12', window_start: '09:00', visit_id: 'v-1', lat: 27.101, lng: -82.452, service_address_zip: '34285' },
              { id: 'other-1b', scheduled_date: '2027-02-12', window_start: '09:00', visit_id: 'v-1', lat: 27.101, lng: -82.452, service_address_zip: '34285' },
            ] : []);
          },
          first() { return Promise.resolve(null); },
        };
        return chain;
      };
      const shadowRes = await evaluateBirthCorridorShadow(
        mockConn,
        { id: 'parent-99', technician_id: 'tech-1', scheduled_date: '2027-01-05', lat: VENICE_PT.lat, lng: VENICE_PT.lng, service_address_zip: '34285' },
        { pattern: 'monthly', excludeIds: ['child-1', 'child-2'] },
      );
      expect(shadowRes.status).toBe('shadow');
      expect(seenWhere).toContainEqual(['ss.technician_id', 'tech-1']);
      expect(seenWhereNot).toContainEqual(['ss.id', 'parent-99']);
      expect(seenWhereNot).toContainEqual(['ss.recurring_parent_id', 'parent-99']);
      expect(seenWhereNotIn).toContainEqual(['ss.id', ['child-1', 'child-2']]);
    } finally {
      if (prev === undefined) delete process.env.GATE_RECURRING_BIRTH_CORRIDOR;
      else process.env.GATE_RECURRING_BIRTH_CORRIDOR = prev;
    }
  });
});
