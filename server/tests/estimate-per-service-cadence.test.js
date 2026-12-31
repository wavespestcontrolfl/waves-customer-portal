const {
  nonPestTierBaseMap,
  comboPricingEntry,
  serviceCadenceComboKey,
  buildServiceCadenceCombos,
  bundleSectionLadderForService,
  applySelectedMosquitoTierToEstimateData,
  buildPricingBundle,
  renderPage,
} = require('../routes/estimate-public');
const { LAWN_PRICING_V2 } = require('../services/pricing-engine/constants');
const { setEstimatePricingCache } = require('../services/estimate-pricing-cache');

// A pest + lawn + mosquito bundle (Gold tier = 3 qualifying services → 15% off).
function pestLawnMosquitoV1() {
  return {
    pestTiers: [
      { label: 'Quarterly', mo: 60, ann: 720, pa: 180, apps: 4 },
      { label: 'Bi-Monthly', mo: 80, ann: 960, pa: 160, apps: 6 },
      { label: 'Monthly', mo: 120, ann: 1440, pa: 120, apps: 12 },
    ],
    services: [
      { name: 'Pest Control', service: 'pest_control', mo: 60, ann: 720, perTreatment: 180, visitsPerYear: 4 },
      { name: 'Lawn Care', service: 'lawn_care', mo: 66.75, ann: 801, perTreatment: 89, visitsPerYear: 9 },
      { name: 'Mosquito Control', service: 'mosquito', mo: 79, ann: 948, perTreatment: 79, visitsPerYear: 12 },
    ],
    discount: 0.15,
    manualDiscount: null,
  };
}

const LAWN_MQ_RESULT_STATS = {
  lawn: [
    { name: 'Basic', v: 4, mo: 35, ann: 420, pa: 105 },
    { name: 'Standard', v: 6, mo: 45.5, ann: 546, pa: 91 },
    { name: 'Enhanced', v: 9, mo: 66.75, ann: 801, pa: 89, recommended: true },
    { name: 'Premium', v: 12, mo: 89, ann: 1068, pa: 89 },
  ],
  mq: [
    { n: 'Seasonal', v: 9, mo: 65, ann: 780, pv: 86.67 },
    { n: 'Monthly', v: 12, mo: 79, ann: 948, pv: 79, recommended: true },
  ],
};

// A pest + lawn bundle in the v1 (admin) shape. Silver tier (2 qualifying
// recurring services) → 10% WaveGuard discount. Lawn defaults to Enhanced (9x).
function pestLawnV1() {
  return {
    pestTiers: [
      { label: 'Quarterly', mo: 60, ann: 720, pa: 180, apps: 4 },
      { label: 'Bi-Monthly', mo: 80, ann: 960, pa: 160, apps: 6 },
      { label: 'Monthly', mo: 120, ann: 1440, pa: 120, apps: 12 },
    ],
    services: [
      { name: 'Pest Control', service: 'pest_control', mo: 60, ann: 720, perTreatment: 180, visitsPerYear: 4 },
      { name: 'Lawn Care', service: 'lawn_care', mo: 66.75, ann: 801, perTreatment: 89, visitsPerYear: 9 },
    ],
    discount: 0.10,
    manualDiscount: null,
  };
}

const LAWN_RESULT_STATS = {
  lawn: [
    { name: 'Basic', v: 4, mo: 35, ann: 420, pa: 105 },
    { name: 'Standard', v: 6, mo: 45.5, ann: 546, pa: 91 },
    { name: 'Enhanced', v: 9, mo: 66.75, ann: 801, pa: 89, recommended: true },
    { name: 'Premium', v: 12, mo: 89, ann: 1068, pa: 89 },
  ],
};

const QUARTERLY = { key: 'quarterly', label: 'Quarterly' };
const MONTHLY = { key: 'monthly', label: 'Monthly' };

describe('nonPestTierBaseMap — per-service tier price lookup from result rows', () => {
  test('maps lawn tier keys to their pre-discount base prices/visits, dropping the retired Basic and Standard', () => {
    // basic/Quarterly retired for new sales (owner directive 2026-07-09) and
    // standard/Bi-monthly retired for new sales (owner directive 2026-09-24)
    // — stored rows still carry either, but neither is a selectable combo
    // axis any more.
    const map = nonPestTierBaseMap(LAWN_RESULT_STATS);
    expect(Object.keys(map)).toEqual(['lawn_care']);
    expect(map.lawn_care.basic).toBeUndefined();
    expect(map.lawn_care.standard).toBeUndefined();
    expect(Object.keys(map.lawn_care).sort()).toEqual(['enhanced', 'premium']);
    expect(map.lawn_care.enhanced).toMatchObject({ mo: 66.75, v: 9, recommended: true });
    expect(map.lawn_care.premium).toMatchObject({ mo: 89, v: 12 });
  });

  test('below-$50 stored lawn rows enter the combo math UNCLAMPED (floors disarmed, owner ruling 2026-07-17)', () => {
    // programMinimumMonthly is 0 (disarm value) — a $38/mo Enhanced row is a
    // valid sold price and flows into the combo math as stored. (Standard/6x
    // is retired 2026-09-24 and dropped from the combo axis regardless of
    // price — moved the low-price example to Enhanced.)
    const map = nonPestTierBaseMap({
      lawn: [
        { name: 'Enhanced', v: 9, mo: 38, ann: 456, pa: 50.67 },
        { name: 'Premium', v: 12, mo: 52, ann: 624, pa: 52, recommended: true },
      ],
    });
    expect(map.lawn_care.enhanced).toMatchObject({ mo: 38, ann: 456, pa: 50.67, v: 9 });
    expect(map.lawn_care.premium).toMatchObject({ mo: 52, ann: 624, v: 12 });
  });

  describe('re-armed at $50 (clamp machinery kept for potential re-arm)', () => {
    // Snapshot/restore pattern per tests/lawn-pricing-ladder-invariants.test.js.
    let priorProgramMinimum;
    beforeEach(() => {
      priorProgramMinimum = LAWN_PRICING_V2.programMinimumMonthly;
      LAWN_PRICING_V2.programMinimumMonthly = 50;
    });
    afterEach(() => {
      LAWN_PRICING_V2.programMinimumMonthly = priorProgramMinimum;
    });

    test('clamps below-floor stored lawn rows to the $50/mo program minimum', () => {
      // Standard/6x moved to Enhanced/9x (retired 2026-09-24) — see note above.
      const map = nonPestTierBaseMap({
        lawn: [
          { name: 'Enhanced', v: 9, mo: 38, ann: 456, pa: 50.67 },
          { name: 'Premium', v: 12, mo: 52, ann: 624, pa: 52, recommended: true },
        ],
      });
      expect(map.lawn_care.enhanced).toMatchObject({ mo: 50, ann: 600, pa: 66.67, v: 9 });
      expect(map.lawn_care.premium).toMatchObject({ mo: 52, ann: 624, v: 12 });
    });
  });

  test('returns {} when there are no non-pest tier rows', () => {
    expect(nonPestTierBaseMap({})).toEqual({});
    expect(nonPestTierBaseMap({ lawn: [] })).toEqual({});
  });
});

describe('comboPricingEntry — authoritative total via shapeFromV1', () => {
  const v1 = pestLawnV1();
  const tierBaseMap = nonPestTierBaseMap(LAWN_RESULT_STATS);

  test('the DEFAULT combo equals the existing bundle total (regression pin)', () => {
    // Default = pest Quarterly + lawn Enhanced (the recommended/stored tier).
    // Selecting Enhanced must reproduce today's number: pest 60*0.9 + lawn 66.75*0.9.
    const entry = comboPricingEntry(v1, QUARTERLY, v1.pestTiers[0], {}, tierBaseMap, {
      pest_control: 'quarterly',
      lawn_care: 'enhanced',
    });
    const expected = Math.round((60 * 0.9 + 66.75 * 0.9) * 100) / 100; // 114.08
    expect(entry.monthly).toBe(expected);
  });

  test('pest Monthly + lawn Enhanced recomputes both contributions at 10% off — no lawn floor (owner ruling 2026-07-17)', () => {
    // (Was pest Monthly + lawn Standard; standard/6x retired for new sales
    // 2026-09-24 and no longer a combo axis.)
    const entry = comboPricingEntry(v1, MONTHLY, v1.pestTiers[2], {}, tierBaseMap, {
      pest_control: 'monthly',
      lawn_care: 'enhanced',
    });
    // pest 120*0.9 = 108 ; lawn 66.75*0.9 = 60.075 (unclamped — floors
    // disarmed) → 168.075 → 168.08
    expect(entry.monthly).toBe(168.08);
    expect(entry.annual).toBe(Math.round(168.08 * 12 * 100) / 100);
  });

  test('pest Quarterly + lawn Premium', () => {
    const entry = comboPricingEntry(v1, QUARTERLY, v1.pestTiers[0], {}, tierBaseMap, {
      pest_control: 'quarterly',
      lawn_care: 'premium',
    });
    // pest 60*0.9 = 54 ; lawn 89*0.9 = 80.1 → 134.1
    expect(entry.monthly).toBe(134.1);
  });

  test('a re-armed cost floor rides the combo selection — WaveGuard cannot cut the lawn slice below it (pre-push codex P0 round 9 #2827)', () => {
    // Stored rows carry costFloorAnnual for margin REPORTING on every
    // quote; with the estimate's arm resolution ARMED the selected tier's
    // own floor joins the post-discount clamp (never above the authored
    // base — same rule as generateEstimate's guards).
    // (Sold tiers only — standard/6x retired for new sales 2026-09-24: the
    // below-base floor example rides Enhanced, the above-base one Premium.)
    const stats = {
      lawn: [
        { name: 'Enhanced', v: 9, mo: 60, ann: 720, pa: 80, recommended: true, costFloorAnnual: 700 },
        { name: 'Premium', v: 12, mo: 89, ann: 1068, pa: 89, costFloorAnnual: 1080 },
      ],
    };
    const map = nonPestTierBaseMap(stats);
    const armed = comboPricingEntry(v1, QUARTERLY, v1.pestTiers[0], {}, map, {
      pest_control: 'quarterly',
      lawn_care: 'enhanced',
    }, { lawnCostFloorArmed: true });
    // pest 60*0.9 = 54 ; lawn 60*0.9 = 54 → clamped at ceil(700/12) = 58.34
    // (cent-ceiled so 12× never lands under the floor) → 112.34
    expect(armed.monthly).toBe(112.34);

    // A floor ABOVE the authored base never raises the price — the line is
    // merely undiscountable (Premium: base 89, floor 1080/12 = 90).
    const aboveBase = comboPricingEntry(v1, QUARTERLY, v1.pestTiers[0], {}, map, {
      pest_control: 'quarterly',
      lawn_care: 'premium',
    }, { lawnCostFloorArmed: true });
    // pest 54 ; lawn held at its base 89 → 143
    expect(aboveBase.monthly).toBe(143);
    // …and the per-treatment DISPLAY (drives the first-application invoice)
    // is capped the same way — never lifted to a floor above the authored
    // line (codex P2 round 10 on #2827).
    const lawnTreatment = (aboveBase.perServiceTreatments || [])
      .find((row) => (row.service || '').includes('lawn'));
    if (lawnTreatment && lawnTreatment.displayPrice != null) {
      expect(lawnTreatment.displayPrice).toBeLessThanOrEqual(89);
    }

    // Disarmed (default): the same reporting field moves nothing.
    const disarmed = comboPricingEntry(v1, QUARTERLY, v1.pestTiers[0], {}, map, {
      pest_control: 'quarterly',
      lawn_care: 'enhanced',
    });
    expect(disarmed.monthly).toBe(108);
  });

  test('a bundle manual discount applies IN FULL — no lawn floor caps the headroom (owner ruling 2026-07-17)', () => {
    // No WaveGuard %; floors disarmed so the lawn Enhanced base stays $66.75.
    // The $65/mo ($780/yr) manual discount spends against the whole bundle:
    // pest 60 + lawn 66.75 = 126.75 gross − 65 = 61.75, uncapped.
    const manualV1 = { ...pestLawnV1(), discount: 0, manualDiscount: { type: 'FIXED', value: 780 } };
    const entry = comboPricingEntry(manualV1, QUARTERLY, manualV1.pestTiers[0], {}, tierBaseMap, {
      pest_control: 'quarterly',
      lawn_care: 'enhanced',
    });
    expect(entry.monthly).toBe(61.75);
    expect(entry.manualDiscount).toMatchObject({ capped: false, capReason: null });
    expect(entry.manualDiscount.monthlyAmount).toBe(65);
  });
});

describe('serviceCadenceComboKey — stable composite key', () => {
  test('sorts keys so the composite is order-independent', () => {
    expect(serviceCadenceComboKey({ pest_control: 'monthly', lawn_care: 'basic' }))
      .toBe('lawn_care:basic|pest_control:monthly');
    expect(serviceCadenceComboKey({ lawn_care: 'basic', pest_control: 'monthly' }))
      .toBe('lawn_care:basic|pest_control:monthly');
  });
});

describe('buildServiceCadenceCombos — full combination ladder', () => {
  test('pest(3) × lawn(2, Basic + Standard retired) = 6 priced combinations, all keyed + summed', () => {
    const combos = buildServiceCadenceCombos(pestLawnV1(), {}, LAWN_RESULT_STATS);
    expect(combos).toHaveLength(6);
    expect(combos.some((c) => c.selection.lawn_care === 'basic')).toBe(false);
    // standard/6x retired for new sales (owner directive 2026-09-24).
    expect(combos.some((c) => c.selection.lawn_care === 'standard')).toBe(false);
    // Spot-check combos against the hand math (no floor — owner ruling 2026-07-17).
    const monthlyEnhanced = combos.find((c) => c.key === 'lawn_care:enhanced|pest_control:monthly');
    expect(monthlyEnhanced.monthly).toBe(168.08); // pest 108 + lawn 66.75*0.9 = 168.075
    const quarterlyEnhanced = combos.find((c) => c.key === 'lawn_care:enhanced|pest_control:quarterly');
    expect(quarterlyEnhanced.monthly).toBe(Math.round((60 * 0.9 + 66.75 * 0.9) * 100) / 100);
    // Every combo carries a selection for both axes.
    for (const c of combos) {
      expect(c.selection.pest_control).toBeTruthy();
      expect(c.selection.lawn_care).toBeTruthy();
    }
  });

  test('combo perServiceTreatments reflect the SELECTED tier (drives first-visit invoice)', () => {
    // The accept handler re-bases the first-application invoice on the selected
    // combo's perServiceTreatments — so they must carry the chosen tier's
    // per-visit price, not the default tier's. (Regression for the P0 where the
    // first invoice billed the default non-pest rows.)
    // Premium per-app (85) differs from the default Enhanced per-app (89) so
    // a combo that billed the DEFAULT tier's rows would be caught (the old
    // Standard example retired with the 6x tier 2026-09-24).
    const stats = {
      lawn: [
        { name: 'Enhanced', v: 9, mo: 66.75, ann: 801, pa: 89, recommended: true },
        { name: 'Premium', v: 12, mo: 85, ann: 1020, pa: 85 },
      ],
    };
    const combos = buildServiceCadenceCombos(pestLawnV1(), {}, stats);
    const monthlyPremium = combos.find((c) => c.key === 'lawn_care:premium|pest_control:monthly');
    const lawnRow = monthlyPremium.perServiceTreatments.find((r) => /lawn/i.test(r.service || ''));
    // premium per-app 85 * 0.9 = 76.5 — floors disarmed (owner ruling
    // 2026-07-17), so the discounted market price bills as-is.
    expect(lawnRow.displayPrice).toBe(76.5);
    expect(lawnRow.visitsPerYear).toBe(12);
    const quarterlyEnhanced = combos.find((c) => c.key === 'lawn_care:enhanced|pest_control:quarterly');
    const lawnRow2 = quarterlyEnhanced.perServiceTreatments.find((r) => /lawn/i.test(r.service || ''));
    expect(lawnRow2.displayPrice).toBe(80.1); // enhanced per-app 89 * 0.9
  });

  test('returns null when no non-pest service has more than one tier', () => {
    // Pest-only bundle: nothing extra to vary.
    const pestOnly = { pestTiers: pestLawnV1().pestTiers, services: [pestLawnV1().services[0]], discount: 0 };
    expect(buildServiceCadenceCombos(pestOnly, {}, {})).toBeNull();
  });

  // Owner 2026-12-30: "All the 9 and 12 should show". No combination names a pest cadence, so billing
  // never inherits a placeholder one.
  test('without pest, every service with more than one visit count varies', () => {
    const lawnMosquito = {
      pestTiers: [],
      services: [
        { name: 'Lawn Care', service: 'lawn_care', mo: 66.75, visitsPerYear: 9 },
        { name: 'Mosquito', service: 'mosquito', mo: 60, visitsPerYear: 12 },
      ],
      discount: 0.10,
    };
    const mq = [{ tier: 'seasonal9', v: 9, mo: 50, ann: 600, pa: 66.67 }, { tier: 'monthly12', v: 12, mo: 60, ann: 720, pa: 60 }];
    const selections = buildServiceCadenceCombos(lawnMosquito, {}, { ...LAWN_RESULT_STATS, mq }).map((combo) => combo.selection);
    expect(selections).toEqual([
      { lawn_care: 'enhanced', mosquito: 'seasonal9' }, { lawn_care: 'enhanced', mosquito: 'monthly12' },
      { lawn_care: 'premium', mosquito: 'seasonal9' }, { lawn_care: 'premium', mosquito: 'monthly12' },
    ]);
    // One service, or nothing to choose: no combinations.
    expect(buildServiceCadenceCombos({ ...lawnMosquito, services: [lawnMosquito.services[0]] }, {}, LAWN_RESULT_STATS)).toBeNull();
    expect(buildServiceCadenceCombos(lawnMosquito, {}, { mq: [mq[1]] })).toBeNull();
  });
});

describe('bundleSectionLadderForService — non-pest section own-cadence slider', () => {
  const lawnSvc = { name: 'Lawn Care', service: 'lawn_care' };

  test('reprices each lawn tier post-WaveGuard discount, PRE manual (manual null) — no $50 floor (owner ruling 2026-07-17)', () => {
    const ladder = bundleSectionLadderForService('lawn_care', { results: LAWN_RESULT_STATS }, lawnSvc, 0.10);
    // Stored Basic (4x) and Standard (6x) rows are retired for new sales
    // (2026-07-09 / 2026-09-24) — only the sold 9x/12x tiers are offered.
    expect(ladder.map((e) => e.key)).toEqual(['enhanced', 'premium']);
    const byKey = Object.fromEntries(ladder.map((e) => [e.key, e]));
    expect(byKey.enhanced.monthly).toBe(60.08); // 66.75 * 0.9, unclamped
    expect(byKey.premium.monthly).toBe(80.1); // 89 * 0.9
    // monthlyBase stays the PRE-discount monthly — the client derives the
    // struck-through anchor and the "You save … with WaveGuard" line from
    // the monthlyBase-vs-monthly gap on non-pest rows (no perVisit anchor).
    expect(byKey.enhanced.monthlyBase).toBe(66.75);
    expect(byKey.premium.monthlyBase).toBe(89);
    // Manual discount is applied once at the bundle total, never per-section.
    for (const e of ladder) expect(e.manualDiscount).toBeNull();
  });

  test('a re-armed margin floor clamps the section card like the combo path (codex P2 round 11 #2827)', () => {
    // Rows carry costFloorAnnual for reporting on every quote; with the
    // estimate ARMED (pricingMetadata stamp) the entry's own floor rides
    // the ladder (marginFloorMonthly) and the section reprice clamps at it
    // — capped at the authored base (undiscounts, never re-prices).
    // Sold tiers only (standard/6x retired 2026-09-24), so the three floor
    // behaviors split across two ladders.
    const estData = {
      pricingMetadata: { lawnCostFloorArmed: true },
      results: {
        lawn: [
          { name: 'Enhanced', v: 9, mo: 45.5, ann: 546, pa: 60.67, recommended: true, costFloorAnnual: 516 },
          { name: 'Premium', v: 12, mo: 89, ann: 1068, pa: 89, costFloorAnnual: 516 },
        ],
      },
    };
    const ladder = bundleSectionLadderForService('lawn_care', estData, lawnSvc, 0.10);
    const byKey = Object.fromEntries(ladder.map((e) => [e.key, e]));
    // Enhanced: 45.5 × 0.9 = 40.95 → clamped at 516/12 = 43.
    expect(byKey.enhanced.monthly).toBe(43);
    expect(byKey.enhanced.flooredAtMinimum).toBe(true);
    // Premium: 89 × 0.9 = 80.1 sits above its 43 floor — untouched.
    expect(byKey.premium.monthly).toBe(80.1);

    // Enhanced: floor ceil(850/12) = 70.84 ABOVE the 66.75 stored monthly —
    // the upstream ladder's armed re-clamp (clampLawnLadderEntry, #2795
    // save==accept semantics) already lifted the ENTRY to its floor, and
    // the section inherits that base: the card shows exactly what accept
    // collects.
    const liftedData = {
      pricingMetadata: { lawnCostFloorArmed: true },
      results: {
        lawn: [
          { name: 'Enhanced', v: 9, mo: 66.75, ann: 801, pa: 89, recommended: true, costFloorAnnual: 850 },
          { name: 'Premium', v: 12, mo: 89, ann: 1068, pa: 89, costFloorAnnual: 516 },
        ],
      },
    };
    const lifted = Object.fromEntries(
      bundleSectionLadderForService('lawn_care', liftedData, lawnSvc, 0.10).map((e) => [e.key, e]),
    );
    expect(lifted.enhanced.monthly).toBe(70.84);
    expect(lifted.premium.monthly).toBe(80.1);

    // Disarmed (no stamp): same rows reprice with the full discount.
    const disarmed = bundleSectionLadderForService('lawn_care', { results: estData.results }, lawnSvc, 0.10);
    expect(Object.fromEntries(disarmed.map((e) => [e.key, e])).enhanced.monthly).toBe(40.95);
  });

  test('margin-floor monthly CEILS to the cent — 12× the clamp never lands under the annual floor (codex P2 round 12 #2827)', () => {
    // $630.85/yr floor: nearest-cent monthly (52.57) × 12 = 630.84 would
    // accept a cent under the floor; the ceil rule gives 52.58.
    const estData = {
      pricingMetadata: { lawnCostFloorArmed: true },
      results: {
        lawn: [
          { name: 'Enhanced', v: 9, mo: 60, ann: 720, pa: 80, recommended: true, costFloorAnnual: 630.85 },
          { name: 'Premium', v: 12, mo: 66.75, ann: 801, pa: 66.75, costFloorAnnual: 630.85 },
        ],
      },
    };
    const ladder = bundleSectionLadderForService('lawn_care', estData, lawnSvc, 0.20);
    const byKey = Object.fromEntries(ladder.map((e) => [e.key, e]));
    // Enhanced: 60 × 0.8 = 48 → clamped at ceil(630.85/12) = 52.58.
    expect(byKey.enhanced.monthly).toBe(52.58);
    expect(byKey.enhanced.monthly * 12).toBeGreaterThanOrEqual(630.85);
  });

  test('the combo base map lifts a below-floor lawn base while armed — card == accepted combo (codex P2 round 12 #2827)', () => {
    const stats = {
      lawn: [
        { name: 'Enhanced', v: 9, mo: 45.5, ann: 546, pa: 60.67, recommended: true, costFloorAnnual: 570 },
        { name: 'Premium', v: 12, mo: 66.75, ann: 801, pa: 66.75, costFloorAnnual: 570 },
      ],
    };
    // Armed: the 45.5 base lifts to the row's 570/12 = 47.5 floor — the
    // same armed selection lift the section ladder shows, so the backing
    // combo resolves the price the customer actually saw.
    const armed = nonPestTierBaseMap(stats, undefined, { lawnCostFloorArmed: true });
    expect(armed.lawn_care.enhanced).toMatchObject({ mo: 47.5, ann: 570 });
    // Premium sits above its floor — untouched.
    expect(armed.lawn_care.premium).toMatchObject({ mo: 66.75, ann: 801 });
    // Disarmed default: reporting fields move nothing.
    const disarmed = nonPestTierBaseMap(stats);
    expect(disarmed.lawn_care.enhanced).toMatchObject({ mo: 45.5, ann: 546 });
  });

  test('no discount applied when the rate is 0 (Bronze / single-service)', () => {
    const ladder = bundleSectionLadderForService('lawn_care', { results: LAWN_RESULT_STATS }, lawnSvc, 0);
    const byKey = Object.fromEntries(ladder.map((e) => [e.key, e]));
    expect(byKey.enhanced.monthly).toBe(66.75); // stored base, unclamped (floors disarmed 2026-07-17)
    expect(byKey.premium.monthly).toBe(89);
  });

  test('returns null for a service with no tier rows / no extractor', () => {
    expect(bundleSectionLadderForService('lawn_care', { results: {} }, lawnSvc, 0.1)).toBeNull();
    expect(bundleSectionLadderForService('pest_control', { results: LAWN_RESULT_STATS }, {}, 0.1)).toBeNull();
  });
});

describe('mosquito as a per-service combo axis (pest + lawn + mosquito)', () => {
  test('nonPestTierBaseMap includes mosquito seasonal/monthly tiers', () => {
    const map = nonPestTierBaseMap(LAWN_MQ_RESULT_STATS);
    expect(Object.keys(map).sort()).toEqual(['lawn_care', 'mosquito']);
    expect(map.mosquito.seasonal9).toMatchObject({ mo: 65, v: 9 });
    expect(map.mosquito.monthly12).toMatchObject({ mo: 79, v: 12, recommended: true });
  });

  test('combos fan out pest(3) × lawn(2, Basic + Standard retired) × mosquito(2) = 12, summed at 15% off', () => {
    const combos = buildServiceCadenceCombos(pestLawnMosquitoV1(), {}, LAWN_MQ_RESULT_STATS);
    expect(combos).toHaveLength(12);
    expect(combos.some((x) => x.selection.lawn_care === 'standard')).toBe(false);
    // pest Monthly 120*0.85 = 102 + lawn Enhanced 66.75*0.85 = 56.7375
    // (unclamped — floors disarmed 2026-07-17) + mosquito Seasonal
    // 65*0.85 = 55.25 → 213.9875 → 213.99
    const c = combos.find((x) => x.key === 'lawn_care:enhanced|mosquito:seasonal9|pest_control:monthly');
    expect(c.monthly).toBe(213.99);
    for (const combo of combos) {
      expect(combo.selection.pest_control).toBeTruthy();
      expect(combo.selection.lawn_care).toBeTruthy();
      expect(combo.selection.mosquito).toBeTruthy();
    }
  });
  // EST-2026-1185: the engine names the mosquito row after its DEFAULT tier,
  // so every Seasonal combo row read "Monthly Mosquito Program (12 visits)"
  // beside 9-visit prices.
  test('a combo row takes the SELECTED mosquito tier name when the row carries a tier name', () => {
    const v1 = {
      pestTiers: pestLawnMosquitoV1().pestTiers,
      services: [
        { name: 'Pest Control', service: 'pest_control', mo: 60, ann: 720, perTreatment: 180, visitsPerYear: 4 },
        { name: 'Monthly Mosquito Program (12 visits)', displayName: 'Monthly Mosquito Program (12 visits)', service: 'mosquito', mo: 83, ann: 996, perTreatment: 83, visitsPerYear: 12 },
      ],
      discount: 0.10,
      manualDiscount: null,
    };
    const stats = {
      mq: [
        { n: 'Seasonal Mosquito Program (9 visits)', v: 9, mo: 69, ann: 828, pv: 92, recommended: true },
        { n: 'Monthly Mosquito Program (12 visits)', v: 12, mo: 83, ann: 996, pv: 83, selected: true },
      ],
    };
    const combos = buildServiceCadenceCombos(v1, {}, stats);
    const row = (key) => combos.find((c) => c.key === key).perServiceTreatments.find((r) => r.service === 'mosquito');
    expect(row('mosquito:seasonal9|pest_control:quarterly')).toMatchObject({
      label: 'Seasonal Mosquito Program (9 visits)', visitsPerYear: 9, perTreatment: 92,
    });
    expect(row('mosquito:monthly12|pest_control:quarterly')).toMatchObject({
      label: 'Monthly Mosquito Program (12 visits)', visitsPerYear: 12,
    });
  });

  test('a custom row name that is no tier name is left as written', () => {
    const v1 = pestLawnMosquitoV1();
    v1.services = v1.services.map((svc) => (svc.service === 'mosquito' ? { ...svc, displayName: 'Mosquito Control' } : svc));
    const combos = buildServiceCadenceCombos(v1, {}, LAWN_MQ_RESULT_STATS);
    const c = combos.find((x) => x.key === 'lawn_care:enhanced|mosquito:seasonal9|pest_control:monthly');
    expect(c.perServiceTreatments.find((r) => r.service === 'mosquito').label).toBe('Mosquito Control');
  });
});

describe('applySelectedMosquitoTierToEstimateData — accept re-stamps the picked mosquito cadence', () => {
  function estDataWithRecurringMosquito() {
    return {
      result: {
        recurring: {
          monthlyTotal: 79,
          services: [{ name: 'Mosquito Control', service: 'mosquito', mo: 79, ann: 948, v: 12, visitsPerYear: 12 }],
        },
        results: {
          mq: [
            { n: 'Seasonal', v: 9, mo: 65, ann: 780, pv: 86.67 },
            { n: 'Monthly', v: 12, mo: 79, ann: 948, pv: 79, recommended: true },
          ],
        },
      },
    };
  }
  const seasonalFreq = {
    key: 'seasonal9', serviceCategory: 'mosquito', monthly: 65, annual: 780,
    perTreatment: 86.67, visitsPerYear: 9, billingFrequencyKey: 'monthly', label: 'Seasonal',
  };

  test('selecting Seasonal rewrites the recurring mosquito line to 9 visits + marks results.mq', () => {
    const out = applySelectedMosquitoTierToEstimateData(estDataWithRecurringMosquito(), seasonalFreq);
    const svc = out.result.recurring.services[0];
    expect(svc.visitsPerYear).toBe(9);
    expect(svc.monthly).toBe(65);
    expect(svc.tierKey).toBe('seasonal9');
    expect(svc.billingFrequencyKey).toBe('monthly'); // mosquito always bills monthly
    expect(out.result.results.mq.filter((r) => r.selected).map((r) => r.n)).toEqual(['Seasonal']);
  });

  test('is a no-op for a non-mosquito (e.g. lawn) selection', () => {
    const lawnFreq = { key: 'basic', serviceCategory: 'lawn_care', monthly: 35 };
    const input = estDataWithRecurringMosquito();
    expect(applySelectedMosquitoTierToEstimateData(input, lawnFreq)).toBe(input);
  });
});

describe('bundle split survives 1-cent per-service rounding drift (buildPricingBundle e2e)', () => {
  // Real prod Silver pest+lawn draft (numbers verbatim, identity swapped):
  // combined monthly rounds from the discounted sum (0.9 × 93.42 = 84.078 →
  // 84.08) while the per-service treatment rows round individually
  // (32.10 + 51.975→51.98 sums to 84.07) — a legitimate 1-cent drift.
  // The old gate compared raw floats: |84.08 − 84.07| = 0.010000000000005116
  // > 0.01, so frequencyServiceRowsMatchMonthly rejected the quarterly entry
  // and the whole estimate collapsed into the single combined-price bundle
  // section — no per-service sections, no lawn cadence slider, even though
  // buildServiceCadenceCombos had priced all 9 combinations.
  function driftEstimate() {
    return {
      id: `estimate-${Math.random().toString(36).slice(2)}`,
      status: 'draft',
      monthly_total: 84.08,
      annual_total: 1008.90,
      onetime_total: 99,
      waveguard_tier: 'Silver',
      estimate_data: {
        inputs: {
          svcPest: true, svcLawn: true, pestFreq: '4', lawnFreq: '9',
          grassType: 'st_augustine', homeSqFt: '2309', lotSqFt: '9423',
          stories: '1', isCommercial: 'NO', customerName: 'Split Drift',
          address: '123 Rounding Way, Parrish, FL 34219',
        },
        result: {
          hasRecurring: true,
          hasOneTime: true,
          manualDiscount: null,
          totals: { year1: 1107.9, year2: 1008.9, year2mo: 84.08, manualDiscount: null },
          oneTime: { items: [], total: 99, membershipFee: 99 },
          recurring: {
            tier: 'Silver',
            waveGuardTier: 'Silver',
            discount: 0.1,
            serviceCount: 2,
            monthlyTotal: 84.08,
            grandTotal: 84.08,
            annualBeforeDiscount: 1121,
            annualAfterDiscount: 1008.9,
            services: [
              {
                name: 'Lawn Care', service: 'lawn_care', mo: 57.75, monthly: 57.75,
                perTreatment: 77, visitsPerYear: 9, grassType: 'St. Augustine',
                discountable: true, discountEligible: true,
                waveGuardDiscountEligible: true, countsTowardWaveGuardTier: true,
              },
              {
                name: 'Pest Control', service: 'pest_control', mo: 35.67, monthly: 35.67,
                basePrice: 107, perTreatment: 107, visitsPerYear: 4,
              },
            ],
          },
          results: {
            pestTiers: [
              { label: 'Quarterly', mo: 35.67, pa: 107, ann: 428, apps: 4, init: 99, recommended: true },
              { label: 'Bi-Monthly', mo: 45.48, pa: 90.95, ann: 545.7, apps: 6, init: 99 },
              { label: 'Monthly', mo: 74.9, pa: 74.9, ann: 898.8, apps: 12, init: 99 },
            ],
            lawn: [
              { name: '6x applications/yr', v: 6, mo: 50, pa: 100, ann: 600, dimmed: true },
              { name: '9x applications/yr', v: 9, mo: 57.75, pa: 77, ann: 693, recommended: true },
              { name: '12x applications/yr', v: 12, mo: 79, pa: 79, ann: 948, dimmed: true },
            ],
          },
        },
      },
    };
  }

  test('splits into pest + lawn sections, lawn with its own application ladder', async () => {
    const bundle = await buildPricingBundle(driftEstimate());
    expect(bundle.services.map((s) => s.key)).toEqual(['pest_control', 'lawn_care']);
    // Both services carry the plan terms on their own rows (termsScope).
    expect(bundle.services.map((s) => s.termsScope)).toEqual(['all', 'all']);

    const pest = bundle.services[0];
    expect(pest.frequencies.map((f) => f.key)).toEqual(['quarterly', 'bi_monthly', 'monthly']);
    // Per-application pest pricing at 10% WaveGuard off: 107→96.30, 90.95→81.86(±1¢), 74.90→67.41
    expect(pest.frequencies[0].perTreatment).toBeCloseTo(96.30, 2);

    const lawn = bundle.services[1];
    // The stored 6x row is retired for new sales (owner directive
    // 2026-09-24) and dropped; the two sold tiers are offered at the Silver
    // 10% off their stored bases.
    expect(lawn.frequencies.map((f) => f.key)).toEqual(['enhanced', 'premium']);
    expect(lawn.frequencies.map((f) => f.visitsPerYear)).toEqual([9, 12]);
    expect(lawn.frequencies.map((f) => f.monthly)).toEqual([51.98, 71.1]); // 57.75/79 × 0.9

    // The combo ladder backs the selections (pest 3 × lawn 2); default combo
    // equals the stored total.
    expect(bundle.serviceCadenceCombos).toHaveLength(6);
    const defaultCombo = bundle.serviceCadenceCombos.find(
      (c) => c.key === 'lawn_care:enhanced|pest_control:quarterly',
    );
    expect(defaultCombo.monthly).toBe(84.08);
  });

  // EST-7df56f0f (2026-11-06): the page offered "pay the year" on a bundle, because
  // only mosquito-axis combos were stamped and the estimate-level flag read the
  // service mix alone; accept then refused it ("annual prepay is not available
  // for this estimate"). A plan with more than one recurring service cannot
  // prepay (the converter fails it closed too), so /data must not offer it.
  test('a multi-service plan never offers annual prepay: the flag and every combo say false', async () => {
    const bundle = await buildPricingBundle(driftEstimate());
    expect(bundle.annualPrepayEligible).toBe(false);
    expect(bundle.serviceCadenceCombos.length).toBeGreaterThan(0);
    for (const combo of bundle.serviceCadenceCombos) {
      expect(combo.annualPrepayEligible).toBe(false);
    }
  });
});

describe('palm-care bullet survives the fast-path split (Codex round 5 P0 on #4789)', () => {
  // attachPublicPricingContract (inside finalizePricingBundle) REBUILDS
  // services[] via buildPricingServices → frequencyFromTreatmentRow for a
  // split single-service T&S card — a stamp applied to the RAW snapshot/
  // cache bundle BEFORE finalize is thrown away the moment that rebuild
  // runs. The fix stamps the bundle finalizePricingBundle returns instead.
  // These fixtures were hand-verified against the real buildPricingBundle
  // (not mocked) before being written as permanent tests.
  function pestTreeShrubEstimate({ palmCount, evidence } = {}, { id } = {}) {
    const evidenceFields = evidence === 'service_line'
      ? { palmCountSource: 'service_line', pricingKnobs: { perPalmAnnual: 0, minutesPerPalmVisit: 0 } }
      : evidence === 'property_armed'
        ? { palmCountSource: 'property', palmReserveActive: true, pricingKnobs: { perPalmAnnual: 16, minutesPerPalmVisit: 1.5 } }
        : evidence === 'property_unarmed'
          ? { palmCountSource: 'property', palmReserveActive: false, pricingKnobs: { perPalmAnnual: 0, minutesPerPalmVisit: 0 } }
          : {};
    const tsRow = {
      name: 'Tree & Shrub', service: 'tree_shrub', mo: 66.75, monthly: 66.75, annual: 801,
      perTreatment: 133.5, visitsPerYear: 6,
      ...(palmCount !== undefined ? { palmCount, ...evidenceFields } : {}),
    };
    const pestRow = { name: 'Pest Control', service: 'pest_control', mo: 60, monthly: 60, perTreatment: 180, visitsPerYear: 4 };
    return {
      id: id || `estimate-${Math.random().toString(36).slice(2)}`,
      status: 'sent',
      monthly_total: 126.75,
      annual_total: 1521,
      onetime_total: 0,
      waveguard_tier: 'Bronze',
      estimate_data: {
        result: {
          hasRecurring: true,
          recurring: { discount: 0, monthlyTotal: 126.75, services: [pestRow, tsRow] },
          results: {
            pestTiers: [{ label: 'Quarterly', mo: 60, pa: 180, ann: 720, apps: 4, recommended: true }],
            ts: [{ name: 'Standard', v: 6, mo: 66.75, ann: 801, pa: 133.5 }],
          },
          oneTime: { items: [], total: 0 },
        },
      },
    };
  }
  const topLevelFrequency = () => ({
    key: 'quarterly',
    label: 'Quarterly',
    monthly: 126.75,
    annual: 1521,
    perServiceTreatments: [
      { service: 'pest_control', label: 'Pest Control', perTreatment: 180, displayPrice: 180, visitsPerYear: 4 },
      { service: 'tree_shrub', label: 'Tree & Shrub', perTreatment: 133.5, displayPrice: 133.5, visitsPerYear: 6 },
    ],
  });

  describe('sendSnapshot fast path', () => {
    function snapshotEstimate(palmArgs, idSuffix) {
      const estimate = pestTreeShrubEstimate(palmArgs, { id: `estimate-snap-${idSuffix}-${Math.random().toString(36).slice(2)}` });
      estimate.estimate_data.sendSnapshot = {
        pricingBundle: {
          frequencies: [topLevelFrequency()],
          source: 'send_snapshot',
          oneTimeBreakdown: { items: [], total: 0 },
        },
      };
      return estimate;
    }

    test('priced evidence: split T&S card is a rowless services[] frequency carrying palmCount', async () => {
      const bundle = await buildPricingBundle(snapshotEstimate({ palmCount: 4, evidence: 'service_line' }, 'priced'));
      expect(bundle.snapshotHit).toBe(true); // prove the fast path served this
      expect(bundle.services.map((s) => s.key)).toEqual(['pest_control', 'tree_shrub']);
      const ts = bundle.services.find((s) => s.key === 'tree_shrub');
      // Rowless by construction — the split card carries no perServiceTreatments.
      expect(ts.frequencies[0].perServiceTreatments).toBeUndefined();
      expect(ts.frequencies[0].palmCount).toBe(4);
    });

    test('unpriced evidence: palmCount is absent from the split T&S card', async () => {
      const bundle = await buildPricingBundle(snapshotEstimate({ palmCount: 4, evidence: 'property_unarmed' }, 'unpriced'));
      expect(bundle.snapshotHit).toBe(true);
      const ts = bundle.services.find((s) => s.key === 'tree_shrub');
      expect(ts.frequencies[0].palmCount).toBeUndefined();
    });

    test('armed property evidence also shows the count', async () => {
      const bundle = await buildPricingBundle(snapshotEstimate({ palmCount: 6, evidence: 'property_armed' }, 'armed'));
      const ts = bundle.services.find((s) => s.key === 'tree_shrub');
      expect(ts.frequencies[0].palmCount).toBe(6);
    });

    // Codex round 7 on #4789: an estimate whose stored data carries no
    // palm evidence (engine-inputs-only — its build stamped from the fresh
    // engine run) keeps the count already stamped into its frozen snapshot
    // instead of deleting it on every fast-path read.
    test('no stored evidence: the count already stamped in the snapshot survives', async () => {
      const estimate = snapshotEstimate({}, 'stamped-only');
      estimate.estimate_data.sendSnapshot.pricingBundle.frequencies[0].perServiceTreatments[1].palmCount = 4;
      const bundle = await buildPricingBundle(estimate);
      expect(bundle.snapshotHit).toBe(true);
      const ts = bundle.services.find((s) => s.key === 'tree_shrub');
      expect(ts.frequencies[0].palmCount).toBe(4);
    });

    test('no stored evidence and nothing stamped: no palmCount', async () => {
      const bundle = await buildPricingBundle(snapshotEstimate({}, 'none'));
      const ts = bundle.services.find((s) => s.key === 'tree_shrub');
      expect(ts.frequencies[0].palmCount).toBeUndefined();
    });
  });

  describe('pricing-cache fast path', () => {
    // Seeds the REAL module-level cache (services/estimate-pricing-cache.js)
    // directly — the same singleton buildPricingBundleInner reads/writes —
    // so this exercises the actual cache-hit branch, not a mock.
    test('a cache entry with a STALE palmCount from an older build is corrected on read', async () => {
      const estimate = pestTreeShrubEstimate({ palmCount: 4, evidence: 'service_line' }, { id: 'estimate-cache-stale' });
      setEstimatePricingCache(estimate, { frequencies: [{ ...topLevelFrequency(), perServiceTreatments: [
        topLevelFrequency().perServiceTreatments[0],
        { ...topLevelFrequency().perServiceTreatments[1], palmCount: 99 },
      ] }] });
      const bundle = await buildPricingBundle(estimate);
      expect(bundle.cacheHit).toBe(true);
      const ts = bundle.services.find((s) => s.key === 'tree_shrub');
      expect(ts.frequencies[0].palmCount).toBe(4);
    });

    test('a cache entry stamps NOTHING when the stored evidence is unpriced', async () => {
      const estimate = pestTreeShrubEstimate({ palmCount: 4, evidence: 'property_unarmed' }, { id: 'estimate-cache-unpriced' });
      setEstimatePricingCache(estimate, { frequencies: [topLevelFrequency()] });
      const bundle = await buildPricingBundle(estimate);
      expect(bundle.cacheHit).toBe(true);
      const ts = bundle.services.find((s) => s.key === 'tree_shrub');
      expect(ts.frequencies[0].palmCount).toBeUndefined();
    });
  });
});

describe('lawn floor display-hide machinery (buildPricingBundle e2e) — disarmed by default (owner ruling 2026-07-17)', () => {
  // storedVisits = the stored recurring lawn row's cadence (the quoted tier,
  // protected from the floored hide). Standard/6x retired for new sales
  // 2026-09-24, so the floored-but-hidden examples below use Enhanced as the
  // non-quoted floored tier and Premium as the quoted one.
  function lawnOnlyEstimate(lawnRows, { monthly = 51.98, storedVisits = 9 } = {}) {
    return {
      id: `estimate-${Math.random().toString(36).slice(2)}`,
      status: 'sent',
      monthly_total: monthly,
      annual_total: Math.round(monthly * 12 * 100) / 100,
      onetime_total: 0,
      waveguard_tier: 'Bronze',
      estimate_data: {
        result: {
          hasRecurring: true,
          recurring: {
            discount: 0,
            monthlyTotal: monthly,
            services: [{ name: 'Lawn Care', service: 'lawn_care', mo: monthly, visitsPerYear: storedVisits }],
          },
          results: { lawn: lawnRows },
          oneTime: { items: [], total: 0 },
        },
      },
    };
  }

  function snapshotEstimate({ withRetiredStandard = false } = {}) {
    // Frozen pre-deploy send-snapshot shape (no floored flags on entries).
    // The at-$50 tier is the non-quoted Enhanced; Premium is the quoted plan.
    const snapshotFrequencies = [
      ...(withRetiredStandard ? [{
        key: 'standard', label: 'Bi-monthly', serviceCategory: 'lawn_care', serviceTierKey: 'standard',
        monthly: 50, monthlyBase: 50, annual: 600, perTreatment: 100, visitsPerYear: 6,
        billingFrequencyKey: 'monthly', included: [], addOns: [],
      }] : []),
      {
        key: 'enhanced', label: '9 visits / yr', serviceCategory: 'lawn_care', serviceTierKey: 'enhanced',
        monthly: 50, monthlyBase: 50, annual: 600, perTreatment: 66.67, visitsPerYear: 9,
        billingFrequencyKey: 'monthly', included: [], addOns: [],
      },
      {
        key: 'premium', label: 'Monthly', serviceCategory: 'lawn_care', serviceTierKey: 'premium',
        monthly: 79, monthlyBase: 79, annual: 948, perTreatment: 79, visitsPerYear: 12,
        billingFrequencyKey: 'monthly', included: [], addOns: [], recommended: true,
      },
    ];
    const estimate = lawnOnlyEstimate([
      ...(withRetiredStandard ? [{ name: 'Standard', v: 6, mo: 50, ann: 600, pa: 100 }] : []),
      { name: 'Enhanced', v: 9, mo: 50, ann: 600, pa: 66.67 },
      { name: 'Premium', v: 12, mo: 79, ann: 948, pa: 79, recommended: true },
    ], { monthly: 79, storedVisits: 12 });
    estimate.estimate_data.sendSnapshot = {
      pricingBundle: {
        frequencies: snapshotFrequencies,
        source: 'send_snapshot',
        oneTimeBreakdown: { items: [], total: 0 },
      },
    };
    return estimate;
  }

  describe('disarmed default (programMinimumMonthly = 0): nothing clamps, nothing hides', () => {
    test('every sold stored tier renders at its stored price; no hiddenLawnFrequencies', async () => {
      const bundle = await buildPricingBundle(lawnOnlyEstimate([
        { name: 'Enhanced', v: 9, mo: 40, ann: 480, pa: 53.33 },
        { name: 'Premium', v: 12, mo: 60, ann: 720, pa: 60, recommended: true },
      ], { monthly: 60, storedVisits: 12 }));
      expect(bundle.frequencies.map((f) => [f.key, f.monthly])).toEqual([
        ['enhanced', 40],
        ['premium', 60],
      ]);
      expect(bundle.hiddenLawnFrequencies).toBeUndefined();
    });

    test('a stored retired Standard (6x) row is dropped outright — not offered and not parked in hiddenLawnFrequencies', async () => {
      // standard/6x retired for new sales (owner directive 2026-09-24): a
      // retired tier is not "hidden for accept" like a floored one — accept
      // refuses it (retired-cadence gate).
      const bundle = await buildPricingBundle(lawnOnlyEstimate([
        { name: 'Standard', v: 6, mo: 40, ann: 480, pa: 80 },
        { name: 'Enhanced', v: 9, mo: 45, ann: 540, pa: 60, recommended: true },
        { name: 'Premium', v: 12, mo: 60, ann: 720, pa: 60 },
      ], { monthly: 45 }));
      expect(bundle.frequencies.map((f) => [f.key, f.monthly])).toEqual([
        ['enhanced', 45],
        ['premium', 60],
      ]);
      expect(bundle.hiddenLawnFrequencies).toBeUndefined();
    });

    test('send-snapshot fast path serves all tiers unhidden, including the at-$50 one', async () => {
      const bundle = await buildPricingBundle(snapshotEstimate());
      expect(bundle.snapshotHit).toBe(true); // prove the fast path served this, not a rebuild
      expect(bundle.frequencies.map((f) => [f.key, f.monthly])).toEqual([
        ['enhanced', 50],
        ['premium', 79],
      ]);
      expect((bundle.hiddenLawnFrequencies || []).map((f) => f.key)).toEqual([]);
    });

    test('a send snapshot that still offers the retired Standard (6x) tier recomputes instead of fast-pathing', async () => {
      const bundle = await buildPricingBundle(snapshotEstimate({ withRetiredStandard: true }));
      expect(bundle.snapshotHit).not.toBe(true);
      expect(bundle.frequencies.map((f) => f.key)).toEqual(['enhanced', 'premium']);
    });
  });

  describe('re-armed at $50 (machinery kept for potential re-arm)', () => {
    // Snapshot/restore pattern per tests/lawn-pricing-ladder-invariants.test.js.
    let priorProgramMinimum;
    beforeEach(() => {
      priorProgramMinimum = LAWN_PRICING_V2.programMinimumMonthly;
      LAWN_PRICING_V2.programMinimumMonthly = 50;
    });
    afterEach(() => {
      LAWN_PRICING_V2.programMinimumMonthly = priorProgramMinimum;
    });

    test('floored non-recommended tier is hidden; recommended floored tier stays', async () => {
      const bundle = await buildPricingBundle(lawnOnlyEstimate([
        // enhanced prices below the $50 floor → clamped → hidden
        { name: 'Enhanced', v: 9, mo: 40, ann: 480, pa: 53.33 },
        // premium also floors, but it is the recommended (quoted) plan → stays
        { name: 'Premium', v: 12, mo: 45, ann: 540, pa: 45, recommended: true },
      ], { monthly: 50, storedVisits: 12 }));
      expect(bundle.frequencies.map((f) => f.key)).toEqual(['premium']);
      expect(bundle.frequencies[0].monthly).toBe(50); // recommended, floor-clamped
    });

    test('when every tier floors, the stored (quoted) tier survives', async () => {
      // The estimate's recurring lawn row is 9 visits (enhanced) — that quoted
      // tier is protected even when everything floors, so the customer keeps
      // seeing the plan they were sold.
      const bundle = await buildPricingBundle(lawnOnlyEstimate([
        { name: 'Standard', v: 6, mo: 40, ann: 480, pa: 80 },
        { name: 'Enhanced', v: 9, mo: 45, ann: 540, pa: 60 },
        { name: 'Premium', v: 12, mo: 48, ann: 576, pa: 48 },
      ], { monthly: 50 }));
      expect(bundle.frequencies.map((f) => f.key)).toEqual(['enhanced']);
      expect(bundle.frequencies[0].monthly).toBe(50);
      expect(bundle.frequencies[0].visitsPerYear).toBe(9);
    });

    test('flag-less frozen ladder: the stored at-floor tier is protected from the hide', async () => {
      // No recommended/selected flags anywhere (frozen pre-deploy shape) and the
      // stored recurring lawn row is the at-floor 9-visit enhanced tier — it must
      // stay visible (hiding it would silently re-price the quoted plan), while
      // nothing else is dropped because the other tier prices above the floor.
      const estimate = lawnOnlyEstimate([
        { name: 'Enhanced', v: 9, mo: 45, ann: 540, pa: 60 },
        { name: 'Premium', v: 12, mo: 79, ann: 948, pa: 79 },
      ], { monthly: 50, storedVisits: 9 });
      const bundle = await buildPricingBundle(estimate);
      expect(bundle.frequencies.map((f) => f.key)).toEqual(['enhanced', 'premium']);
      expect(bundle.frequencies[0].monthly).toBe(50); // clamped, quoted, visible
    });

    test('hidden tiers move to hiddenLawnFrequencies so accept can still resolve them', async () => {
      const bundle = await buildPricingBundle(lawnOnlyEstimate([
        { name: 'Enhanced', v: 9, mo: 40, ann: 480, pa: 53.33 },
        { name: 'Premium', v: 12, mo: 60, ann: 720, pa: 60, recommended: true },
      ], { monthly: 60, storedVisits: 12 }));
      expect(bundle.frequencies.map((f) => f.key)).toEqual(['premium']);
      // The floored enhanced tier is hidden, not deleted — accept resolves a
      // stale pre-deploy selection from hiddenLawnFrequencies at its clamped price.
      expect(bundle.hiddenLawnFrequencies.map((f) => f.key)).toEqual(['enhanced']);
      expect(bundle.hiddenLawnFrequencies[0].monthly).toBe(50);
    });

    test('send-snapshot fast path (frozen pre-deploy, no floored flags) still hides floored tiers', async () => {
      // Snapshot entries predate flooredAtMinimum — the chokepoint recomputes
      // flooredness from the at-floor price itself.
      const bundle = await buildPricingBundle(snapshotEstimate());
      expect(bundle.snapshotHit).toBe(true); // prove the fast path served this, not a rebuild
      expect(bundle.frequencies.map((f) => f.key)).toEqual(['premium']);
      expect((bundle.hiddenLawnFrequencies || []).map((f) => f.key)).toEqual(['enhanced']);
    });
  });
});

describe('section ladders stamp billedPerApplication (owner 2026-07-23: billing is always per application; estimator audit 2026-07-24)', () => {
  // Regression trap from PR #2965: the PriceCard "Billed $X/mo" note renders
  // for any per-app-headline frequency WITHOUT this flag, and the server only
  // stamped termite_bait — so every 4/6/9-visit lawn/T&S/mosquito tier
  // (monthly ≠ per-app) shipped a monthly-billing claim the converter
  // contradicts (billing_mode='per_application', plan annual ÷ visits).
  const TS_RESULT_STATS = {
    ts: [
      { name: 'Light', v: 4, mo: 30, ann: 360, pa: 90 },
      { name: 'Standard', v: 6, mo: 40, ann: 480, pa: 80 },
      { name: 'Enhanced', v: 9, mo: 68.6, ann: 823.2, pa: 91.47 },
    ],
  };

  test('tree & shrub ladder flags the sold 6x tier (light/4x retired 2026-09-24, 9x 2026-12-24)', () => {
    const ladder = bundleSectionLadderForService(
      'tree_shrub',
      { results: TS_RESULT_STATS },
      { name: 'Tree & Shrub', service: 'tree_shrub' },
      0,
    );
    expect(ladder.map((e) => e.key)).toEqual(['standard']);
    for (const entry of ladder) {
      expect(entry.billedPerApplication).toBe(true);
    }
  });

  test('lawn ladder flags every tier — the 9-visit tier is where a missing flag resurrects the note', () => {
    const ladder = bundleSectionLadderForService(
      'lawn_care',
      { results: LAWN_RESULT_STATS },
      { name: 'Lawn Care', service: 'lawn_care' },
      0,
    );
    expect(ladder.length).toBeGreaterThan(0);
    for (const entry of ladder) {
      expect(entry.billedPerApplication).toBe(true);
    }
  });

  test('mosquito ladder flags both tiers (seasonal9 is the monthly ≠ per-app case)', () => {
    const ladder = bundleSectionLadderForService(
      'mosquito',
      { results: { mq: LAWN_MQ_RESULT_STATS.mq } },
      { name: 'Mosquito Control', service: 'mosquito' },
      0,
    );
    expect(ladder.map((e) => e.key).sort()).toEqual(['monthly12', 'seasonal9']);
    for (const entry of ladder) {
      expect(entry.billedPerApplication).toBe(true);
    }
  });
});

describe('retired T&S Premium, Enhanced and Light are not combo axes (estimator audit 2026-07-24; light retired 2026-09-24, 9x 2026-12-24)', () => {
  // Pre-v4.5 estimates still store the 12x Premium row, and pre-2026-09-24
  // estimates still store the 4x Light row (9x Enhanced until 2026-12-24).
  // The section ladder whitelists only standard, so any other combo priced
  // totals the accept-time tier restamp could never apply — the accept
  // committed that combo's dollars while the recurring rows kept their
  // stored cadence (billed ≠ scheduled). All must vanish from the tier map
  // so no such combo exists.
  const TS_ROWS_WITH_PREMIUM = [
    { name: 'Light', v: 4, mo: 30, ann: 360, pa: 90 },
    { name: 'Standard', v: 6, mo: 40, ann: 480, pa: 80 },
    { name: 'Enhanced', v: 9, mo: 68.6, ann: 823.2, pa: 91.47 },
    { name: 'Premium', v: 12, mo: 80, ann: 960, pa: 80 },
  ];

  test('nonPestTierBaseMap drops premium, enhanced and light, keeps standard', () => {
    const map = nonPestTierBaseMap({ ts: TS_ROWS_WITH_PREMIUM });
    expect(Object.keys(map.tree_shrub)).toEqual(['standard']);
  });

  test('no combo carries a retired tree_shrub selection', () => {
    const v1 = {
      pestTiers: [
        { label: 'Quarterly', mo: 95, pa: 285, apps: 4 },
        { label: 'Monthly', mo: 120, pa: 120, apps: 12 },
      ],
      services: [
        { name: 'Pest Control', service: 'pest_control', mo: 95 },
        { name: 'Tree & Shrub', service: 'tree_shrub', mo: 40, visitsPerYear: 6 },
      ],
      discount: 0.10,
    };
    const combos = buildServiceCadenceCombos(v1, {}, { ts: TS_ROWS_WITH_PREMIUM });
    expect(Array.isArray(combos)).toBe(true);
    expect(combos.length).toBeGreaterThan(0);
    for (const combo of combos) {
      expect(combo.selection.tree_shrub).not.toBe('premium');
      expect(combo.selection.tree_shrub).not.toBe('light');
      expect(combo.key).not.toContain('tree_shrub:premium');
      expect(combo.key).not.toContain('tree_shrub:light');
    }
    // The one live tier stays on every combo, so accept stamps its 6 visits.
    const tsKeys = new Set(combos.map((c) => c.selection.tree_shrub));
    expect([...tsKeys]).toEqual(['standard']);
  });
});

describe('pre-ladder lawn send snapshots recompute instead of fast-pathing (prod 2026-08-27)', () => {
  const { pricingBundleHasLawnTierLadder, estimateDataIsLawnOnlyRecurring } = require('../routes/estimate-public');

  // Exact stored shape of a lawn-only estimate SENT 2026-05-21 (before the
  // lawn tier ladder existed) and accepted 2026-08-27: one generic pest-style
  // entry, no serviceCategory, no visit count; the lawn slice only lives in
  // recurring.services. The fast path served it, so the customer's only
  // choice was "Quarterly" and accept stamped accepted_frequency_key =
  // 'quarterly' + a 3-month billing interval onto a 9-visit plan.
  function preLadderLawnEstimate() {
    return {
      id: `estimate-${Math.random().toString(36).slice(2)}`,
      status: 'sent',
      monthly_total: 55,
      annual_total: 660,
      onetime_total: 0,
      waveguard_tier: 'Bronze',
      estimate_data: {
        result: {
          hasRecurring: true,
          recurring: {
            tier: 'Bronze', discount: 0, monthlyTotal: 55, annualAfterDiscount: 660,
            services: [{ name: 'Lawn Care', service: 'lawn_care', mo: 55, monthly: 55, perTreatment: 73.33, visitsPerYear: 9 }],
          },
          results: {
            lawn: [
              { v: 4, mo: 35, pa: 105, ann: 420, name: '4x', dimmed: true },
              { v: 6, mo: 45, pa: 90, ann: 540, name: '6x', dimmed: true },
              { v: 9, mo: 55, pa: 73.33, ann: 660, name: '9x', recommended: true },
              { v: 12, mo: 66, pa: 66, ann: 792, name: '12x', dimmed: true },
            ],
          },
          oneTime: { items: [], total: 0 },
        },
        sendSnapshot: {
          pricingBundle: {
            source: 'send_snapshot',
            frequencies: [{ key: 'quarterly', label: 'Quarterly', monthly: 55 }],
            services: [{ key: 'lawn_care', label: 'Lawn Care', frequencies: [{ key: 'quarterly', label: 'Quarterly', monthly: 55 }] }],
            oneTimeBreakdown: { items: [], total: 0 },
          },
        },
      },
    };
  }

  test('helper: generic entry + lawn treatment row is NOT a lawn tier ladder', () => {
    expect(pricingBundleHasLawnTierLadder({
      frequencies: [{ key: 'quarterly', label: 'Quarterly', monthly: 55, perServiceTreatments: [{ service: 'lawn_care', displayPrice: 73.33, visitsPerYear: 9 }] }],
    })).toBe(false);
    expect(pricingBundleHasLawnTierLadder({
      frequencies: [{ key: 'enhanced', serviceCategory: 'lawn_care', serviceTierKey: 'enhanced', monthly: 55 }],
    })).toBe(true);
    expect(pricingBundleHasLawnTierLadder({
      services: [{ key: 'lawn_care', frequencies: [{ key: 'enhanced', serviceCategory: 'lawn_care' }] }],
    })).toBe(true);
    expect(pricingBundleHasLawnTierLadder({
      serviceCadenceCombos: [{ selection: { pest_control: 'quarterly', lawn_care: 'enhanced' } }],
    })).toBe(true);
  });

  test('helper: lawn-only vs mixed recurring mixes', () => {
    expect(estimateDataIsLawnOnlyRecurring(preLadderLawnEstimate().estimate_data)).toBe(true);
    const mixed = preLadderLawnEstimate().estimate_data;
    mixed.result.recurring.services.push({ name: 'Pest Control', service: 'pest_control', mo: 45, visitsPerYear: 4 });
    expect(estimateDataIsLawnOnlyRecurring(mixed)).toBe(false);
  });

  test('a MIXED pest + lawn pre-ladder snapshot keeps the legacy fast path (sent price preserved)', async () => {
    const estimate = preLadderLawnEstimate();
    estimate.monthly_total = 100;
    estimate.annual_total = 1200;
    estimate.estimate_data.result.recurring.monthlyTotal = 100;
    estimate.estimate_data.result.recurring.annualAfterDiscount = 1200;
    estimate.estimate_data.result.recurring.services.push({ name: 'Pest Control', service: 'pest_control', mo: 45, monthly: 45, perTreatment: 135, visitsPerYear: 4 });
    estimate.estimate_data.sendSnapshot.pricingBundle.frequencies = [{
      key: 'quarterly', label: 'Quarterly', monthly: 100, annual: 1200,
      perServiceTreatments: [
        { service: 'pest_control', displayPrice: 135, visitsPerYear: 4 },
        { service: 'lawn_care', displayPrice: 73.33, visitsPerYear: 9 },
      ],
    }];
    delete estimate.estimate_data.sendSnapshot.pricingBundle.services;
    const bundle = await buildPricingBundle(estimate);
    expect(bundle.snapshotHit).toBe(true);
  });

  test('the May-21 snapshot recomputes: customer gets the real tier ladder, not one generic Quarterly entry', async () => {
    const bundle = await buildPricingBundle(preLadderLawnEstimate());
    expect(bundle.snapshotHit).not.toBe(true);
    const keys = bundle.frequencies.map((f) => f.key);
    expect(keys).not.toContain('quarterly');
    // 4x/6x stored rows are retired for new sales — only 9x/12x are offered.
    expect(keys).toEqual(['enhanced', 'premium']);
    const enhanced = bundle.frequencies.find((f) => f.key === 'enhanced');
    expect(enhanced.serviceCategory).toBe('lawn_care');
    expect(enhanced.visitsPerYear).toBe(9);
    expect(enhanced.monthly).toBeCloseTo(55, 2);
    expect(enhanced.recommended).toBe(true);
  });

  test('a snapshot that DOES offer the lawn ladder still fast-paths', async () => {
    const estimate = preLadderLawnEstimate();
    estimate.estimate_data.sendSnapshot.pricingBundle.frequencies = [
      { key: 'enhanced', label: 'Every 6 weeks', serviceCategory: 'lawn_care', serviceTierKey: 'enhanced', monthly: 55, monthlyBase: 55, annual: 660, perTreatment: 73.33, visitsPerYear: 9, billingFrequencyKey: 'monthly', included: [], addOns: [], recommended: true },
      { key: 'premium', label: 'Monthly', serviceCategory: 'lawn_care', serviceTierKey: 'premium', monthly: 66, monthlyBase: 66, annual: 792, perTreatment: 66, visitsPerYear: 12, billingFrequencyKey: 'monthly', included: [], addOns: [] },
    ];
    delete estimate.estimate_data.sendSnapshot.pricingBundle.services;
    const bundle = await buildPricingBundle(estimate);
    expect(bundle.snapshotHit).toBe(true);
    expect(bundle.frequencies.map((f) => f.key)).toEqual(['enhanced', 'premium']);
  });
});

describe('annual prepay on a multi-service plan: every page path agrees with accept (EST-7df56f0f)', () => {
  // A synthetic new lead (no membership snapshot). The server-rendered page computes its own offer flag, so it needs
  // the same unit count as /data: one service offers "pay the year", two must not.
  const lead = () => ({
    id: 'estimate-prepay-ssr-test',
    status: 'sent',
    customerName: 'Test Lead',
    address: '100 Example St, Bradenton, FL 34201',
    monthlyTotal: 62.78,
    annualTotal: 753.36,
    onetimeTotal: 0,
    tier: 'Silver',
  });
  const data = (services) => ({
    result: {
      results: { lawn: [{ v: 9, recommended: true }] },
      recurring: { discount: 0.10, annualBeforeDiscount: 837, annualAfterDiscount: 753.30, services },
      oneTime: { items: [], membershipFee: 99 },
    },
  });
  const LAWN = { name: 'Lawn Care', mo: 69.75 };
  const PEST = { name: 'Pest Control', mo: 45 };

  // A legacy plan split across the two recurring blocks: accept counts two units and refuses prepay, so the page offers
  // none. The page's fee reader sees one block and still shows the $99 setup fee accept never bills; which reader is
  // right is a separate ruling for the owner (CLAUDE.md rule 22), so the fee line stays as built.
  // The unit count is the converter's; when it fails the answer is unknown, never "one unit": no prepay, no waiver.
  test('the server-rendered page: a unit count that fails closes prepay', () => {
    const control = renderPage('prepay-ssr-count', lead(), data([{ name: 'Pest Control', mo: 45 }]), null);
    expect(control).toContain('data-payment-setup="prepay_annual"');
    const spy = jest.spyOn(require('../services/estimate-converter'), 'annualPrepayRecurringUnitCount')
      .mockImplementation(() => { throw new TypeError('unreadable row'); });
    try {
      const failed = renderPage('prepay-ssr-count', lead(), data([{ name: 'Pest Control', mo: 45 }]), null);
      expect(failed).not.toContain('data-payment-setup="prepay_annual"');
      expect(failed).not.toContain('data-pay-pref="prepay_annual"');
    } finally {
      spy.mockRestore();
    }
  });

  test('the server-rendered page: a second service in the root block closes prepay; the fee line stays as built', () => {
    const control = renderPage('prepay-ssr-fee', lead(), data([{ name: 'Pest Control', mo: 45 }]), null);
    const split = renderPage('prepay-ssr-fee', lead(), {
      ...data([{ name: 'Pest Control', mo: 45 }]),
      recurring: { services: [{ service: 'lawn_care', name: 'Lawn Care', mo: 69.75 }] },
    }, null);
    expect(control).toContain('data-payment-setup="prepay_annual"');
    expect(split).not.toContain('data-payment-setup="prepay_annual"');
    expect(split).not.toContain('data-pay-pref="prepay_annual"');
    expect(split).toContain('<span>WaveGuard Membership Setup</span>');
  });

  test('the server-rendered page offers it for one service and not for two', () => {
    expect(renderPage('prepay-ssr-one', lead(), data([LAWN]), null)).toContain('data-payment-setup="prepay_annual"');
    const html = renderPage('prepay-ssr-two', lead(), data([LAWN, PEST]), null);
    expect(html).not.toContain('data-payment-setup="prepay_annual"');
    expect(html).not.toContain('data-pay-pref="prepay_annual"');
  });

  // A priced one-time pest choice makes a recurring choice keep only the pest rows (withPestOnlyRecurringChoice). With
  // lawn as the only recurring row, accept then persists no recurring unit: zero units is no plan to prepay.
  const PEST_ONE_TIME = { total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }], membershipFee: 99 };
  // The page's handler always passes the bundle's priced tiers; accept filters to the pest rows only when a tier resolves.
  const LAWN_TIER = { key: 'lawn_9', label: '9 visits', serviceCategory: 'lawn', monthly: 69.75, annual: 837, visitsPerYear: 9, billingFrequencyKey: 'monthly', annualPrepayEligible: true };
  test('the server-rendered page: a one-time pest choice beside lawn-only recurring rows offers no prepay', () => {
    const lawnOnly = { result: { ...data([LAWN]).result, oneTime: PEST_ONE_TIME } };
    const priced = { ...lead(), pricingFrequencies: [LAWN_TIER] };
    // Control: without the one-time choice, accept keeps the lawn row (one unit) and the page offers prepay.
    expect(renderPage('prepay-ssr-zero', priced, lawnOnly, null)).toContain('data-payment-setup="prepay_annual"');
    const html = renderPage('prepay-ssr-zero', { ...priced, showOneTimeOption: true }, lawnOnly, null);
    expect(html).not.toContain('data-payment-setup="prepay_annual"');
    expect(html).not.toContain('data-pay-pref="prepay_annual"');
  });

  // With no priced tier, accept persists the rows unfiltered (its pest-only step runs only for a selected tier), so the
  // lawn row stays: one unit, and the page keeps the offer.
  test('the server-rendered page with no priced tier counts the rows unfiltered, as accept persists them', () => {
    const lawnOnly = { result: { ...data([LAWN]).result, oneTime: PEST_ONE_TIME } };
    expect(renderPage('prepay-ssr-zero-tierless', { ...lead(), showOneTimeOption: true }, lawnOnly, null))
      .toContain('data-payment-setup="prepay_annual"');
  });

  // A legacy estimate keeps its mosquito ladder in result.recurring and a second service in the root recurring
  // block. The mosquito tier stamp runs after the estimate-level check, and the page prefers a frequency's flag, so
  // the multi-service veto must close the tier flags too.
  const mosquitoEstimate = (tag, extra = {}, row = {}) => ({
    id: `estimate-prepay-legacy-mosquito-${tag}`,
    estimate_data: {
      result: {
        results: {
          mq: [
            { n: 'Seasonal Mosquito Program (9 visits)', v: 9, pv: 110, recommended: true },
            { n: 'Monthly Mosquito Program (12 visits)', v: 12, pv: 95 },
          ],
          mqMeta: { pr: 1.2, ri: 0, treatableSqFt: 8250 },
        },
        recurring: {
          monthlyTotal: 82.5,
          annualAfterDiscount: 990,
          services: [
            { service: 'mosquito', name: 'Mosquito (Seasonal Mosquito Program)', mo: 82.5, perTreatment: 110, visitsPerYear: 9 },
          ],
        },
        oneTime: {
          total: 275,
          items: [{ service: 'one_time_mosquito', name: 'One-Time Mosquito Treatment', price: 275, detail: 'Rain re-spray guarantee' }],
          specItems: [],
        },
        specItems: [],
      },
      ...extra,
    },
    monthly_total: 82.5,
    annual_total: 990,
    onetime_total: 275,
    waveguard_tier: 'Bronze',
    show_one_time_option: true,
    ...row,
  });
  const offersPrepay = (bundle) => JSON.stringify(bundle).includes('"annualPrepayEligible":true');
  const ROOT_PEST = { recurring: { services: [{ service: 'pest_control', name: 'Pest Control', mo: 45, perTreatment: 135, visitsPerYear: 4 }] } };
  // With a one-time option and a priced pest row, accept keeps only pest (the pest-choice test below), so the
  // two-service cases here offer no one-time choice.
  const NO_ONE_TIME_CHOICE = { show_one_time_option: false };

  test('a mosquito ladder with a second service in the root recurring block offers no tier prepay', async () => {
    // Control: solo mosquito reaches the tier stamp, its monthly tier can prepay, and it carries the setup fee.
    const solo = await buildPricingBundle(mosquitoEstimate('solo'));
    expect(offersPrepay(solo)).toBe(true);
    expect(JSON.stringify(solo)).toContain('"waveguard_setup"');
    const legacy = await buildPricingBundle(mosquitoEstimate('with-root-pest', ROOT_PEST, NO_ONE_TIME_CHOICE));
    // Accept counts two units, so no frequency or tier lets the customer pick prepay, and nothing promises "waived
    // when you pay the year". The fee line itself stays as built (the separate rule-22 question).
    expect(offersPrepay(legacy)).toBe(false);
    expect(JSON.stringify(legacy)).not.toContain('"waivedWithPrepay":true');
    expect(JSON.stringify(legacy)).toContain('"waveguard_setup"');
  });

  test('a priced engine line beside the stored rows counts as a second service, as the converter reads it', async () => {
    const withEngineLawn = await buildPricingBundle(mosquitoEstimate('with-engine-lawn', {
      engineResult: { lineItems: [{ service: 'lawn_care', name: 'Lawn Care', annual: 900, monthly: 75 }] },
    }));
    expect(offersPrepay(withEngineLawn)).toBe(false);
    expect(JSON.stringify(withEngineLawn)).not.toContain('"waivedWithPrepay":true');
  });

  // An estimate that also offers a one-time pest visit: a recurring choice keeps only the pest rows (accept persists
  // withPestOnlyRecurringChoice), so the unit count reads one service and prepay stays as accept allows it. A second
  // service in the root recurring block changes neither the fee nor prepay on the page.
  const pestChoiceEstimate = (tag, root = {}) => ({
    id: `estimate-prepay-pest-choice-${tag}`,
    show_one_time_option: true,
    estimate_data: {
      result: {
        recurring: { services: [{ service: 'pest_control', name: 'Pest Control', mo: 45, perTreatment: 135, visitsPerYear: 4 }] },
        oneTime: { total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }], membershipFee: 99 },
      },
      ...root,
    },
    monthly_total: 45,
    annual_total: 540,
    onetime_total: 250,
    waveguard_tier: 'Bronze',
  });
  const ROOT_LAWN = { recurring: { services: [{ service: 'lawn_care', name: 'Lawn Care', mo: 69.75, visitsPerYear: 9 }] } };

  test('a one-time pest choice with lawn in the root block: the page keeps the fee and prepay accept keeps', async () => {
    const { shouldPersistPestOnlyRecurringChoice, withPestOnlyRecurringChoice } = require('../routes/estimate-public');
    const converter = require('../services/estimate-converter');
    const split = pestChoiceEstimate('split', ROOT_LAWN);
    expect(shouldPersistPestOnlyRecurringChoice(split, split.estimate_data)).toBe(true);
    // Accept persists pest alone, and conversion bills its setup fee.
    const accepted = withPestOnlyRecurringChoice(split.estimate_data);
    const acceptedRows = converter.recurringServicesFromEstimateData(accepted);
    expect(acceptedRows.map((row) => row.service)).toEqual(['pest_control']);
    expect(converter.shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices: acceptedRows, estimateData: accepted }))
      .toBe(true);
    // Both page paths agree with the same estimate without the root lawn row.
    const control = await buildPricingBundle(pestChoiceEstimate('control'));
    const bundle = await buildPricingBundle(split);
    expect(JSON.stringify(control)).toContain('"waveguard_setup"');
    expect(JSON.stringify(bundle)).toContain('"waveguard_setup"');
    expect(offersPrepay(bundle)).toBe(offersPrepay(control));
    const html = renderPage('prepay-pest-choice-ssr', { ...lead(), showOneTimeOption: true }, split.estimate_data, null);
    expect(html).toContain('<span>WaveGuard Membership Setup</span>');
  });

  describe('withMultiServicePrepayClosed', () => {
    const { withMultiServicePrepayClosed } = require('../routes/estimate-public');
    const NO_CHOICE = { show_one_time_option: false };
    const pestRow = { service: 'pest_control', name: 'Pest Control', mo: 45, perTreatment: 135, visitsPerYear: 4 };
    const lawnRow = { service: 'lawn_care', name: 'Lawn Care', mo: 69.75, visitsPerYear: 9 };
    const bundle = (extra = {}) => ({
      annualPrepayEligible: true,
      frequencies: [{ key: 'quarterly', annualPrepayEligible: true }],
      ...extra,
    });

    test('a frozen bundle\'s hidden lawn tiers close with the visible ones: accept resolves a submitted key from both', () => {
      const out = withMultiServicePrepayClosed(
        bundle({ hiddenLawnFrequencies: [{ key: 'lawn_6', annualPrepayEligible: true }] }),
        { result: { recurring: { services: [lawnRow, pestRow] } } },
        NO_CHOICE,
      );
      expect(out.annualPrepayEligible).toBe(false);
      expect(out.frequencies).toEqual([{ key: 'quarterly', annualPrepayEligible: false }]);
      expect(out.hiddenLawnFrequencies).toEqual([{ key: 'lawn_6', annualPrepayEligible: false }]);
    });

    test('a unit count that fails closes prepay and its waiver, as two units would', () => {
      const spy = jest.spyOn(require('../services/estimate-converter'), 'annualPrepayRecurringUnitCount')
        .mockImplementation(() => { throw new TypeError('unreadable row'); });
      try {
        const out = withMultiServicePrepayClosed(bundle({
          firstVisitFees: [{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: true }],
        }), { result: { recurring: { services: [pestRow] } } }, NO_CHOICE);
        expect(out.annualPrepayEligible).toBe(false);
        expect(out.frequencies).toEqual([{ key: 'quarterly', annualPrepayEligible: false }]);
        expect(out.firstVisitFees).toEqual([{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: false }]);
      } finally {
        spy.mockRestore();
      }
    });

    test('a one-time pest choice beside lawn-only rows leaves accept no recurring unit: prepay and its waiver close', () => {
      const lawnOnly = {
        result: {
          recurring: { services: [lawnRow] },
          oneTime: { total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }] },
        },
      };
      const shown = bundle({ firstVisitFees: [{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: true }] });
      // Control: with no one-time choice the lawn row is one unit, and the bundle is left as built.
      expect(withMultiServicePrepayClosed(shown, lawnOnly, NO_CHOICE)).toBe(shown);
      const out = withMultiServicePrepayClosed(shown, lawnOnly, { show_one_time_option: true });
      expect(out.annualPrepayEligible).toBe(false);
      expect(out.frequencies).toEqual([{ key: 'quarterly', annualPrepayEligible: false }]);
      expect(out.firstVisitFees).toEqual([{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: false }]);
    });

    // A termite annual plan parks for the annual agreement's signature, but activation runs the same conversion and
    // refuses a multi-service prepay. So a plan bundled with pest gets no prepay (it must never park for a signature it
    // cannot activate), and a solo plan, one unit, keeps its offer.
    test('a termite annual plan bundled with pest closes prepay; a solo termite annual plan keeps it', () => {
      const termiteRow = { service: 'termite_bait', name: 'Termite Bait Stations', annual: 250 };
      const plan = (services) => ({
        result: { lineItems: [{ service: 'termite_bait', plan: 'annual_protection', annual: 250 }], recurring: { services } },
      });
      const shown = bundle();
      expect(withMultiServicePrepayClosed(shown, plan([termiteRow]), NO_CHOICE)).toBe(shown);
      const out = withMultiServicePrepayClosed(shown, plan([termiteRow, pestRow]), NO_CHOICE);
      expect(out.annualPrepayEligible).toBe(false);
      expect(out.frequencies).toEqual([{ key: 'quarterly', annualPrepayEligible: false }]);
    });

    // The same rule on /data: a bundle with no priced tier gives accept no selected tier, so its rows count unfiltered.
    test('a one-time pest choice beside pest and lawn: kept with a priced tier, closed with none', () => {
      const both = {
        result: {
          recurring: { services: [pestRow, lawnRow] },
          oneTime: { total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }] },
        },
      };
      const choice = { show_one_time_option: true };
      const priced = bundle();
      expect(withMultiServicePrepayClosed(priced, both, choice)).toBe(priced);
      const out = withMultiServicePrepayClosed({ annualPrepayEligible: true, frequencies: [] }, both, choice);
      expect(out.annualPrepayEligible).toBe(false);
    });

    test('a split plan showing a setup fee: prepay closes everywhere, the fee row stays, its waiver line goes', () => {
      const shown = bundle({
        firstVisitFees: [{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: true }],
        hiddenLawnFrequencies: [{ key: 'lawn_6', annualPrepayEligible: true }],
      });
      const split = { result: { recurring: { services: [pestRow] } }, recurring: { services: [lawnRow] } };
      const out = withMultiServicePrepayClosed(shown, split, NO_CHOICE);
      expect(out.annualPrepayEligible).toBe(false);
      expect(out.frequencies).toEqual([{ key: 'quarterly', annualPrepayEligible: false }]);
      expect(out.hiddenLawnFrequencies).toEqual([{ key: 'lawn_6', annualPrepayEligible: false }]);
      expect(out.firstVisitFees).toEqual([{ service: 'waveguard_setup', amount: 99, waivedWithPrepay: false }]);
    });
  });

  // Accept's own check. With no priced frequency (an engine replay that failed) there is no tier flag to read, and the
  // service mix alone admits any recurring mix: the unit count must still refuse a plan the converter refuses.
  describe('acceptPrepayAvailable', () => {
    const { acceptPrepayAvailable } = require('../routes/estimate-public');
    const pestRow = { service: 'pest_control', name: 'Pest Control', mo: 45, perTreatment: 135, visitsPerYear: 4 };
    const lawnRow = { service: 'lawn_care', name: 'Lawn Care', mo: 69.75, visitsPerYear: 9 };
    const termiteRow = { service: 'termite_bait', name: 'Termite Bait Stations', annual: 250 };
    const NO_CHOICE = { show_one_time_option: false };
    const termitePlan = (services) => ({
      result: { lineItems: [{ service: 'termite_bait', plan: 'annual_protection', annual: 250 }], recurring: { services } },
    });
    const check = (services, estData, selectedFrequency = null) => acceptPrepayAvailable({
      selectedFrequency, recurringSvcList: services, oneTimeList: [], estData, estimate: NO_CHOICE,
    });

    test('no priced frequency: a termite annual plan bundled with pest is refused, a solo plan is not', () => {
      expect(check([termiteRow], termitePlan([termiteRow]))).toBe(true);
      expect(check([termiteRow, pestRow], termitePlan([termiteRow, pestRow]))).toBe(false);
    });

    test('no priced frequency: two ordinary services are refused, one is not', () => {
      expect(check([pestRow], { result: { recurring: { services: [pestRow] } } })).toBe(true);
      expect(check([lawnRow, pestRow], { result: { recurring: { services: [lawnRow, pestRow] } } })).toBe(false);
    });

    // Accept persists the pest-only rows only inside its selected-tier step: with no priced tier, conversion receives every
    // recurring row, so pest plus lawn is two units even beside a one-time pest choice.
    test('a one-time pest choice: with a tier, pest plus lawn counts the pest row; with none, both rows', () => {
      const pestOneTime = { total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }] };
      const both = { result: { recurring: { services: [pestRow, lawnRow] }, oneTime: pestOneTime } };
      const choice = { show_one_time_option: true };
      const run = (selectedFrequency) => acceptPrepayAvailable({
        selectedFrequency, recurringSvcList: [pestRow], oneTimeList: [], estData: both, estimate: choice,
      });
      expect(run({ key: 'quarterly', annualPrepayEligible: true })).toBe(true);
      expect(run(null)).toBe(false);
    });

    // The mapped result (result.results.tmBait) still names the annual plan after the pest-only filter drops the termite
    // row: termite plus pest must count as two units first, or one pest unit would park a termite agreement.
    test('a mapped termite annual plan with pest and a one-time pest choice is refused, with a tier or without', () => {
      const mapped = {
        result: {
          results: { tmBait: { plan: 'annual_protection', annual: 250 } },
          recurring: { services: [termiteRow, pestRow] },
          oneTime: { total: 250, items: [{ service: 'one_time_pest', name: 'One-Time Pest Control', price: 250 }] },
        },
      };
      const choice = { show_one_time_option: true };
      const run = (selectedFrequency) => acceptPrepayAvailable({
        selectedFrequency, recurringSvcList: [pestRow], oneTimeList: [], estData: mapped, estimate: choice,
      });
      expect(run({ key: 'quarterly', annualPrepayEligible: true })).toBe(false);
      expect(run(null)).toBe(false);
      // Control: the same rows on a quarterly termite program keep the pest-only count (one pest unit).
      const quarterly = { result: { ...mapped.result, results: { tmBait: { plan: 'quarterly_monitoring' } } } };
      expect(acceptPrepayAvailable({
        selectedFrequency: { key: 'quarterly', annualPrepayEligible: true }, recurringSvcList: [pestRow], oneTimeList: [], estData: quarterly, estimate: choice,
      })).toBe(true);
    });

    // The plan's one unit must be the termite row: a mapped plan whose only recurring row is pest would park a termite
    // agreement for pest coverage.
    test('a mapped termite annual plan whose only recurring row is pest is refused; its termite row alone keeps prepay', () => {
      const mappedWith = (services) => ({
        result: { results: { tmBait: { plan: 'annual_protection', annual: 250 } }, recurring: { services } },
      });
      const run = (estData, recurringSvcList, selectedFrequency) => acceptPrepayAvailable({
        selectedFrequency, recurringSvcList, oneTimeList: [], estData, estimate: {},
      });
      const tier = { key: 'quarterly', annualPrepayEligible: true };
      expect(run(mappedWith([pestRow]), [pestRow], tier)).toBe(false);
      expect(run(mappedWith([pestRow]), [pestRow], null)).toBe(false);
      expect(run(mappedWith([termiteRow]), [termiteRow], tier)).toBe(true);
    });

    test('a tier flag still decides for one unit, and never re-opens two', () => {
      const one = { result: { recurring: { services: [pestRow] } } };
      expect(check([pestRow], one, { key: 'quarterly', annualPrepayEligible: false })).toBe(false);
      expect(check([pestRow], one, { key: 'quarterly', annualPrepayEligible: true })).toBe(true);
      const two = { result: { recurring: { services: [lawnRow, pestRow] } } };
      expect(check([lawnRow, pestRow], two, { key: 'quarterly', annualPrepayEligible: true })).toBe(false);
    });
  });
});
