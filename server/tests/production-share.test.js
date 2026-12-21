// Production share, the pure calculation (production-share.js): rate x the amount above the bar, never below $0, with the
// bar per shift or once a week, in whole cents. The reads (weekCredits, the routes) are in production-share-postgres.test.js.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { shareForWeek, jobPartCents, shiftDays, allocateCents, stopKeyOf, MAX_PER_SHIFT_BAR_SHIFTS, WATERFALL_DEFAULTS, WATERFALL_LEVELS } = require('../services/production-share');

const perShift = { rateBps: 1500, barType: 'per_shift', barCents: 90000 };
const weekly = { rateBps: 1500, barType: 'weekly', barCents: 270000 };

describe('shareForWeek', () => {
  it('pays nothing at or below the bar, whatever the week was', () => {
    expect(shareForWeek({ credits: [100000, 70000], shifts: 2, settings: perShift }))
      .toMatchObject({ creditedCents: 170000, barCents: 180000, aboveBarCents: 0, shareCents: 0, configured: true });
    expect(shareForWeek({ credits: [180000], shifts: 2, settings: perShift }).shareCents).toBe(0);
    expect(shareForWeek({ credits: [], shifts: 0, settings: perShift }).shareCents).toBe(0);
  });

  it('takes the rate of the amount above a per-shift bar, the bar growing with each shift', () => {
    const credits = [120000, 90000, 80000]; // $2,900
    expect(shareForWeek({ credits, shifts: 3, settings: perShift }))
      .toMatchObject({ barCents: 270000, aboveBarCents: 20000, shareCents: 3000 });
    expect(shareForWeek({ credits, shifts: 2, settings: perShift }))
      .toMatchObject({ barCents: 180000, aboveBarCents: 110000, shareCents: 16500 });
  });

  it('uses one weekly bar whatever the shifts', () => {
    const credits = [150000, 150000];
    expect(shareForWeek({ credits, shifts: 1, settings: weekly })).toMatchObject({ barCents: 270000, shareCents: 4500 });
    expect(shareForWeek({ credits, shifts: 5, settings: weekly })).toMatchObject({ barCents: 270000, shareCents: 4500 });
  });

  it('rounds half a cent up and works in whole cents', () => {
    const at = (above) => shareForWeek({ credits: [90000 + above], shifts: 1, settings: perShift }).shareCents;
    expect(at(10)).toBe(2); // 1.5 cents
    expect(at(9)).toBe(1); // 1.35
    expect(at(1003)).toBe(150); // 150.45
    expect(at(1004)).toBe(151); // 150.6
    expect(at(0)).toBe(0);
  });

  it('reads credit rows as well as plain numbers', () => {
    const rows = [{ creditCents: 100000, visitId: 'a' }, { creditCents: 50000, visitId: 'b' }];
    expect(shareForWeek({ credits: rows, shifts: 1, settings: perShift })).toMatchObject({ creditedCents: 150000, shareCents: 9000 });
  });

  it('is $0 and says it is not configured when no setting is on file', () => {
    expect(shareForWeek({ credits: [500000], shifts: 2, settings: null }))
      .toMatchObject({ creditedCents: 500000, barCents: null, shareCents: 0, configured: false });
  });

  it('refuses amounts that are not whole cents', () => {
    expect(() => shareForWeek({ credits: [10.5], shifts: 1, settings: perShift })).toThrow(/whole number of cents/);
    expect(() => shareForWeek({ credits: [-1], shifts: 1, settings: perShift })).toThrow();
    expect(() => shareForWeek({ credits: [1], shifts: 1.5, settings: perShift })).toThrow(/Shifts/);
    expect(() => shareForWeek({ credits: [1], shifts: 1, settings: { ...perShift, barType: 'daily' } })).toThrow(/bar type/);
    expect(() => shareForWeek({ credits: [1], shifts: 1, settings: { ...perShift, rateBps: 10001 } })).toThrow(/100%/);
  });

  it('keeps flat-mode output identical when waterfall fields are null or unset', () => {
    const flatWithNulls = {
      ...perShift,
      tier1CapCents: null,
      tier2RateBps: null,
      tier2CapCents: null,
      tier3RateBps: null,
      singleStopCapCents: null,
      singleStopExcessRateBps: null,
    };
    const plain = shareForWeek({ credits: [120000, 90000, 80000], shifts: 3, settings: perShift });
    const withNulls = shareForWeek({ credits: [120000, 90000, 80000], shifts: 3, settings: flatWithNulls });
    expect(withNulls).toEqual(plain);
    expect(withNulls).not.toHaveProperty('tier1CapCents');
    expect(withNulls).not.toHaveProperty('singleStopExcessCents');
  });
});

describe('shareForWeek waterfall plan (offer-letter.v3.md locked Nov 27)', () => {
  const tech1 = {
    barType: 'per_shift',
    ...WATERFALL_LEVELS.tech_1,
    ...WATERFALL_DEFAULTS,
  };
  // Helper: build N equal stops under the $450 single-stop cap adding up to totalCents.
  const stopsTotaling = (totalCents, count = 20) => {
    const base = Math.floor(totalCents / count);
    const rem = totalCents - base * count;
    return Array.from({ length: count }, (_, i) => base + (i < rem ? 1 : 0));
  };

  it('Example 1 — Slow week: 4 stop-days, $3,000 credited, bar $4,181.80 -> $0.00 share', () => {
    const res = shareForWeek({ credits: stopsTotaling(300000, 20), shifts: 4, settings: tech1 });
    expect(res).toMatchObject({
      creditedCents: 300000,
      pooledCreditedCents: 300000,
      barCents: 418180,
      aboveBarCents: 0,
      tier1CapCents: 500000,
      tier1Cents: 0,
      tier1ShareCents: 0,
      tier2CapCents: 650000,
      tier2Cents: 0,
      tier2ShareCents: 0,
      tier3Cents: 0,
      tier3ShareCents: 0,
      singleStopExcessCents: 0,
      singleStopExcessShareCents: 0,
      shareCents: 0,
      shifts: 4,
      configured: true,
    });
  });

  it('Example 2 — Full route: 4 stop-days, $5,500 credited, bar $4,181.80 -> $180.00 + $75.00 = $255.00', () => {
    const res = shareForWeek({ credits: stopsTotaling(550000, 22), shifts: 4, settings: tech1 });
    expect(res).toMatchObject({
      creditedCents: 550000,
      barCents: 418180,
      aboveBarCents: 131820,
      tier1CapCents: 500000,
      tier1Cents: 81820,
      tier1ShareCents: 18000,
      tier2CapCents: 650000,
      tier2Cents: 50000,
      tier2ShareCents: 7500,
      tier3Cents: 0,
      tier3ShareCents: 0,
      shareCents: 25500,
    });
  });

  it('Example 3 — Peak overflow: 4 stop-days, $7,000 credited, bar $4,181.80 -> $180.00 + $225.00 + $50.00 = $455.00', () => {
    const res = shareForWeek({ credits: stopsTotaling(700000, 28), shifts: 4, settings: tech1 });
    expect(res).toMatchObject({
      creditedCents: 700000,
      barCents: 418180,
      aboveBarCents: 281820,
      tier1Cents: 81820,
      tier1ShareCents: 18000,
      tier2Cents: 150000,
      tier2ShareCents: 22500,
      tier3Cents: 50000,
      tier3ShareCents: 5000,
      shareCents: 45500,
    });
  });

  it('Example 4 — Holiday week: 3 stop-days (+1 paid holiday with 0 stops), $4,500 credited, bar $3,136.35 -> $135.00 + $112.50 = $247.50', () => {
    const res = shareForWeek({ credits: stopsTotaling(450000, 18), shifts: 3, settings: tech1 });
    expect(res).toMatchObject({
      creditedCents: 450000,
      barCents: 313635,
      aboveBarCents: 136365,
      tier1CapCents: 375000,
      tier1Cents: 61365,
      tier1ShareCents: 13500,
      tier2CapCents: 487500,
      tier2Cents: 75000,
      tier2ShareCents: 11250,
      tier3Cents: 0,
      tier3ShareCents: 0,
      shareCents: 24750,
    });
  });

  it('Single-stop ticket cap ($450): $850 stop puts $450 in tiered pool + $40.00 flat 10% excess on top', () => {
    // 20 stops totaling $4,550 (all <= $450) + one $850 stop = $5,400 total credited.
    // Pooled = $4,550 + $450 = $5,000 (hits Tier 1 cap -> $180.00).
    // Excess = $400 -> 10% = $40.00 on top -> $220.00 total share.
    const credits = [...stopsTotaling(455000, 20), 85000];
    const res = shareForWeek({ credits, shifts: 4, settings: tech1 });
    expect(res).toMatchObject({
      creditedCents: 540000,
      pooledCreditedCents: 500000,
      singleStopCapCents: 45000,
      singleStopExcessCents: 40000,
      singleStopExcessAboveBarCents: 40000,
      singleStopExcessShareCents: 4000,
      tier1ShareCents: 18000,
      tier2ShareCents: 0,
      tier3ShareCents: 0,
      shareCents: 22000,
    });

    // In a slow week below the bar, total credited ($850) <= bar ($1,045.45), so the share is $0.
    const slowBigStop = shareForWeek({ credits: [85000], shifts: 1, settings: tech1 });
    expect(slowBigStop).toMatchObject({
      creditedCents: 85000,
      pooledCreditedCents: 45000,
      barCents: 104545,
      aboveBarCents: 0,
      tier1ShareCents: 0,
      singleStopExcessCents: 40000,
      singleStopExcessAboveBarCents: 0,
      singleStopExcessShareCents: 0,
      shareCents: 0,
    });

    // When pooled ($900) is short of the bar ($1,045.45) by $145.45, excess ($400) bridges
    // the shortfall first and only the $254.55 above the bar earns 10% ($25.46).
    const bridgeBar = shareForWeek({ credits: [45000, 85000], shifts: 1, settings: tech1 });
    expect(bridgeBar).toMatchObject({
      creditedCents: 130000,
      pooledCreditedCents: 90000,
      barCents: 104545,
      aboveBarCents: 25455,
      tier1ShareCents: 0,
      singleStopExcessCents: 40000,
      singleStopExcessAboveBarCents: 25455,
      singleStopExcessShareCents: 2546,
      shareCents: 2546,
    });
  });

  it('Single-stop ticket cap applies once per physical stop across a multi-service completion packet and mixed closeout', () => {
    // Mixed closeout: service 1 already completed on visit v-1 (no packet), sibling service 2 closed in packet pkt-1
    // whose parent packet has visit_id = v-1 (even if s.visit_id is null). Both resolve to visit:v-1.
    const key1 = stopKeyOf({ visit_id: 'v-1', packet_id: null, packet_visit_id: null });
    const key2 = stopKeyOf({ visit_id: null, packet_id: 'pkt-1', packet_visit_id: 'v-1' });
    expect(key1).toBe('visit:v-1');
    expect(key2).toBe('visit:v-1');
    const mixedCloseoutStops = [
      { visitId: 'svc-1', stopKey: key1, creditCents: 42500 },
      { visitId: 'svc-2', stopKey: key2, creditCents: 42500 },
    ];
    // Alone on 1 shift ($850 < $1,045.45 bar), cap groups both rows as one $850 stop and pays $0 below bar.
    const resBelow = shareForWeek({ credits: mixedCloseoutStops, shifts: 1, settings: tech1 });
    expect(resBelow).toMatchObject({
      creditedCents: 85000,
      pooledCreditedCents: 45000,
      barCents: 104545,
      aboveBarCents: 0,
      singleStopExcessCents: 40000,
      singleStopExcessShareCents: 0,
      shareCents: 0,
    });

    // With another $700 of stops on the same shift ($1,150 pooled > $1,045.45 bar), the grouped $400 excess pays $40.
    const resAbove = shareForWeek({
      credits: [
        ...mixedCloseoutStops,
        { visitId: 'svc-3', stopKey: 'visit:v-2', creditCents: 35000 },
        { visitId: 'svc-4', stopKey: 'visit:v-3', creditCents: 35000 },
      ],
      shifts: 1,
      settings: tech1,
    });
    expect(resAbove).toMatchObject({
      creditedCents: 155000,
      pooledCreditedCents: 115000,
      barCents: 104545,
      aboveBarCents: 50455,
      singleStopExcessCents: 40000,
      singleStopExcessShareCents: 4000,
      tier1ShareCents: 2300,
      shareCents: 6300,
    });

    // When visit_id is absent, packet_id still groups the completion packet.
    expect(stopKeyOf({ visit_id: null, packet_id: 'pkt-2' })).toBe('packet:pkt-2');
  });

  it('caps per-shift bar scaling at 4 stop-days so a Friday callback or makeup stop never penalizes a Mon-Thu week', () => {
    expect(MAX_PER_SHIFT_BAR_SHIFTS).toBe(4);
    const monThu = stopsTotaling(600000, 24);
    const fourDay = shareForWeek({ credits: monThu, shifts: 4, settings: tech1 });
    // Adding a $0 Friday own-callback makes shifts=5; bar and tier caps MUST stay at 4 days ($4,181.80, $5,000, $6,500).
    const fiveDayZeroCallback = shareForWeek({ credits: [...monThu, 0], shifts: 5, settings: tech1 });
    expect(fiveDayZeroCallback).toMatchObject({
      shifts: 5,
      barCents: fourDay.barCents,
      tier1CapCents: fourDay.tier1CapCents,
      tier2CapCents: fourDay.tier2CapCents,
      shareCents: fourDay.shareCents,
    });
    // Adding a $100 paid Friday stop raises share by $15 (15% Tier 2) instead of slashing share by -$138.
    const fiveDayPaidStop = shareForWeek({ credits: [...monThu, 10000], shifts: 5, settings: tech1 });
    expect(fiveDayPaidStop.shareCents).toBe(fourDay.shareCents + 1500);
  });

  it('Level caps (Offer Letter v7): Tech I 22%, Tech II 23%, Lead 23.5% cap (no retired 24% level)', () => {
    expect(WATERFALL_LEVELS.tech_1).toMatchObject({ rateBps: 2200, barCents: 104545 });
    expect(WATERFALL_LEVELS.tech_2).toMatchObject({ rateBps: 2300, barCents: 100000 });
    expect(WATERFALL_LEVELS.lead).toMatchObject({ rateBps: 2350, barCents: 97872 });
    expect(WATERFALL_LEVELS).not.toHaveProperty('senior');

    // On a 4-day week at $5,500 credited ($5,000 fills Tier 1, $500 in Tier 2 at 15% = $75.00):
    const credits = stopsTotaling(550000, 22);
    const runLevel = (level) => shareForWeek({ credits, shifts: 4, settings: { barType: 'per_shift', ...level, ...WATERFALL_DEFAULTS } });
    expect(runLevel(WATERFALL_LEVELS.tech_1)).toMatchObject({ barCents: 418180, tier1ShareCents: 18000, tier2ShareCents: 7500, shareCents: 25500 });
    expect(runLevel(WATERFALL_LEVELS.tech_2)).toMatchObject({ barCents: 400000, tier1ShareCents: 23000, tier2ShareCents: 7500, shareCents: 30500 });
    expect(runLevel(WATERFALL_LEVELS.lead)).toMatchObject({ barCents: 391488, tier1ShareCents: 25500, tier2ShareCents: 7500, shareCents: 33000 });
  });

  it('applies refund take-backs against pooled production first, then excess', () => {
    const resBelow = shareForWeek({ credits: [85000], shifts: 1, settings: tech1, takeBackCents: 50000 });
    // Pooled was $450, excess was $400; $500 take-back wipes $450 pooled and takes $50 from excess -> $350 left (below $1,045.45 bar -> $0 share).
    expect(resBelow).toMatchObject({
      creditedCents: 35000,
      pooledCreditedCents: 0,
      aboveBarCents: 0,
      singleStopExcessCents: 35000,
      singleStopExcessShareCents: 0,
      shareCents: 0,
    });

    // Above-bar week: 20 stops totaling $4,550 + one $850 stop ($5,000 pooled + $400 excess), $500 take-back reduces pooled to $4,500.
    // Tier 1 ($4,500 - $4,181.80 = $318.20 * 22% = $70.00) + $400 excess * 10% ($40.00) = $110.00.
    const resAbove = shareForWeek({ credits: [...stopsTotaling(455000, 20), 85000], shifts: 4, settings: tech1, takeBackCents: 50000 });
    expect(resAbove).toMatchObject({
      creditedCents: 490000,
      pooledCreditedCents: 450000,
      aboveBarCents: 71820,
      tier1ShareCents: 7000,
      singleStopExcessCents: 40000,
      singleStopExcessShareCents: 4000,
      shareCents: 11000,
    });
  });

  it('validates waterfall and single-stop settings consistency', () => {
    expect(() => shareForWeek({ credits: [100000], shifts: 1, settings: { ...perShift, tier1CapCents: 125000 } })).toThrow(/Tier 1 cap and Tier 2 rate/);
    expect(() => shareForWeek({ credits: [100000], shifts: 1, settings: { ...perShift, tier2RateBps: 1500 } })).toThrow(/Tier 1 cap and Tier 2 rate/);
    expect(() => shareForWeek({ credits: [100000], shifts: 1, settings: { ...perShift, tier2CapCents: 162500, tier3RateBps: 1000 } })).toThrow(/Tier 2 cap requires Tier 1 cap/);
    expect(() => shareForWeek({ credits: [100000], shifts: 1, settings: { ...perShift, tier1CapCents: 80000, tier2RateBps: 1500 } })).toThrow(/less than the bar/);
    expect(() => shareForWeek({ credits: [100000], shifts: 1, settings: { ...perShift, tier1CapCents: 125000, tier2RateBps: 1500, tier2CapCents: 120000, tier3RateBps: 1000 } })).toThrow(/less than the Tier 1 cap/);
    expect(() => shareForWeek({ credits: [100000], shifts: 1, settings: { ...perShift, singleStopCapCents: 45000 } })).toThrow(/Single-stop cap and excess rate/);
  });
});

describe('jobPartCents', () => {
  it('splits a job price across its planned visits and the parts add up to the price', () => {
    for (const [price, visits] of [[30000, 3], [10000, 3], [99999, 4], [1, 3], [45050, 2]]) {
      const parts = Array.from({ length: visits }, (_, i) => jobPartCents(price, visits, i + 1));
      expect(parts.reduce((a, b) => a + b, 0)).toBe(price);
      expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
    }
    expect(jobPartCents(30000, 3, 2)).toBe(10000);
  });
});

describe('shiftDays', () => {
  it('counts each work date with credited production > $0 once, and excludes $0-only days (Offer v11)', () => {
    expect(shiftDays([{ workDate: '2026-11-17' }, { workDate: '2026-11-16' }, { workDate: '2026-11-17' }])).toEqual(['2026-11-16', '2026-11-17']);
    const stops = [
      { workDate: '2027-01-18', creditCents: 0, kind: 'free_assessment', needsReview: false },
      { workDate: '2027-01-19', creditCents: 0, kind: 'callback_own', needsReview: false },
      { workDate: '2027-01-19', creditCents: 150000, kind: 'priced', needsReview: false },
      { workDate: '2027-01-20', creditCents: 150000, kind: 'priced', needsReview: false },
      { workDate: '2027-01-21', creditCents: 150000, kind: 'priced', needsReview: false },
    ];
    // Mon (confirmed $0 free assessment only) adds 0 shift days; Tue-Thu = 3 credited stop days -> bar & tier caps scale to 3 days.
    expect(shiftDays(stops)).toEqual(['2027-01-19', '2027-01-20', '2027-01-21']);
    // Unreviewed ($0 pending owner review) stops stay conservatively counted so drafts never under-count shifts before review.
    expect(shiftDays([...stops, { workDate: '2027-01-22', creditCents: 0, kind: 'unpriced', needsReview: true }]))
      .toEqual(['2027-01-19', '2027-01-20', '2027-01-21', '2027-01-22']);
    const result = shareForWeek({
      credits: stops,
      shifts: shiftDays(stops).length,
      settings: {
        rateBps: 2200, barType: 'per_shift', barCents: 104545,
        tier1CapCents: 125000, tier2RateBps: 1500, tier2CapCents: 162500, tier3RateBps: 1000,
      },
    });
    expect(result).toMatchObject({
      shifts: 3, barShifts: 3, barCents: 313635, tier1CapCents: 375000, tier2CapCents: 487500, shareCents: 24750,
    });
  });
});

describe('allocateCents', () => {
  it('splits a total by weight with the cents settled exactly and the same answer each time', () => {
    const members = [{ id: 'c', weight: 2000 }, { id: 'a', weight: 6000 }, { id: 'b', weight: 4000 }];
    const parts = allocateCents(12001, members);
    expect([...parts.values()].reduce((x, y) => x + y, 0)).toBe(12001);
    expect(parts.get('a')).toBe(6001); // the odd cent: the largest remainder, the lowest id on a tie
    expect([...allocateCents(12001, [...members].reverse())]).toEqual([...allocateCents(12001, members)].reverse());
  });

  it('gives a thirds split to the lowest ids and never loses a cent', () => {
    const parts = allocateCents(1000, [{ id: '1', weight: 3333 }, { id: '2', weight: 3333 }, { id: '3', weight: 3334 }]);
    expect([...parts.values()]).toEqual([333, 333, 334]);
    expect([...allocateCents(1, [{ id: 'x', weight: 1 }, { id: 'y', weight: 1 }]).values()]).toEqual([1, 0]);
  });

  it('is null when a weight is missing, so the split is never guessed', () => {
    expect(allocateCents(100, [{ id: 'a', weight: 5 }, { id: 'b', weight: null }])).toBeNull();
    expect(allocateCents(100, [{ id: 'a', weight: 0 }])).toBeNull();
    expect(allocateCents(100, [])).toBeNull();
  });
});
