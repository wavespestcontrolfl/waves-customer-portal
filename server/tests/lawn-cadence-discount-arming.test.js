const { priceLawnCare, priceOneTimeLawn } = require('../services/pricing-engine');
const { LAWN_PRICING_V2 } = require('../services/pricing-engine/constants');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

// The cadence frequency discount's two runtime guards (codex #3274 r3):
//
// P1 — the -4%/-8% lookup caps ride lawn_pricing_v2.cadenceFreqDiscountArmed
// (in-code default true; migrate:down of 20260807120000 writes false, synced
// by db-bridge). Without the gate, the DOCUMENTED rollback restored the
// pre-discount bracket cells and the engine cap immediately re-clamped every
// lookup back to the discount — migrate:down was a silent no-op at runtime.
// The 2026-07-29 12x-never-above-9x bound is deliberately NOT gated: it
// pre-dates the discount and must survive its rollback.
//
// P2 — with the live useLawnCostFloor re-arm, each cadence floors
// independently, which could inverted the promised per-application ladder
// (floored 9x above 6x). The engine now resolves the three cadences together
// by LIFTING the lower-frequency legs (never dropping a leg below its own
// floor), gated on BOTH arms so disarmed floors and a rolled-back discount
// each keep their prior behavior bit-for-bit.

afterEach(() => {
  LAWN_PRICING_V2.cadenceFreqDiscountArmed = true;
  LAWN_PRICING_V2.edgeParityFloorArmed = true;
});

// Every priceLawnCare call below passes includeHiddenTiers: true — these
// suites pin the cadence MATH, whose -4%/-8% caps and ladder lift are
// defined against the 6x/standard anchor. Standard is hidden for new sales
// (owner directive 2026-09-24) but still priced internally; the default
// (customer-facing) tiers array omits it.
function tiersByVisits(result) {
  const by = {};
  for (const t of result.tiers) by[t.visits] = t;
  return by;
}

describe('cadence discount arm switch (rollback semantics)', () => {
  it('disarming lifts the -4%/-8% caps off enhanced/premium lookups', () => {
    // 8,125 sqft st_augustine: each column rounds its interpolation
    // independently, so the runtime caps BIND here even on the discounted
    // in-code grid (armed 9x $89.33 / 12x $86 vs uncapped $90.67 / $87) —
    // the same class of lookup the caps would wrongly re-clamp after a
    // migrate:down restored the pre-discount cells. Disarming must release
    // both legs and never move the 6x anchor.
    const armed = tiersByVisits(priceLawnCare({ lawnSqFt: 8125 }, { tier: 'standard', includeHiddenTiers: true }));
    LAWN_PRICING_V2.cadenceFreqDiscountArmed = false;
    const disarmed = tiersByVisits(priceLawnCare({ lawnSqFt: 8125 }, { tier: 'standard', includeHiddenTiers: true }));

    expect(disarmed[6].perApp).toBe(armed[6].perApp);
    expect(disarmed[9].perApp).toBeGreaterThan(armed[9].perApp);
    expect(disarmed[12].perApp).toBeGreaterThan(armed[12].perApp);
  });

  it('disarmed keeps the pre-discount 12x-never-above-9x bound', () => {
    LAWN_PRICING_V2.cadenceFreqDiscountArmed = false;
    for (const sqft of [800, 3000, 5500, 8000, 12500, 20000]) {
      const by = tiersByVisits(priceLawnCare({ lawnSqFt: sqft }, { tier: 'standard', includeHiddenTiers: true }));
      expect(by[12].perApp).toBeLessThanOrEqual(by[9].perApp + 0.01);
    }
  });

  it('the discount ends at the table edge — >20k gets a per-app parity floor, no discount (owner ruling 2026-08-07)', () => {
    // >LAWN_TABLE_MAX_SQFT is custom-quote territory. Skipping the caps
    // alone is not enough (the extrapolation slope derives from the
    // discounted 15k/20k anchor cells), so above the table 9x/12x per-app
    // is FLOORED at the extrapolated 6x anchor per-app — literally "no
    // frequency discount" — while the 2026-07-29 12x≤9x bound still holds.
    for (const sqft of [20001, 25000, 30000]) {
      const by = tiersByVisits(priceLawnCare({ lawnSqFt: sqft }, { tier: 'standard', includeHiddenTiers: true }));
      expect(by[9].perApp).toBeGreaterThanOrEqual(by[6].perApp - 0.01);
      expect(by[12].perApp).toBeGreaterThanOrEqual(by[6].perApp - 0.01);
      expect(by[12].perApp).toBeLessThanOrEqual(by[9].perApp + 0.01);
    }
    // The cap still binds AT the table edge itself.
    const atEdge = tiersByVisits(priceLawnCare({ lawnSqFt: 20000 }, { tier: 'standard', includeHiddenTiers: true }));
    expect(atEdge[9].perApp).toBeLessThanOrEqual(atEdge[6].perApp * 0.96 + 0.01);
    // A rolled-back discount removes the parity floor too: disarmed >20k
    // keeps the raw extrapolation of whatever grid is live (in a real
    // rollback that grid is the RESTORED pre-discount one — see the
    // db-bridge e2e verification on #3274), with only the 12x≤9x bound.
    // Grid-independent invariants: the 6x anchor never moves, and the
    // premium bound survives.
    const armed25k = tiersByVisits(priceLawnCare({ lawnSqFt: 25000 }, { tier: 'standard', includeHiddenTiers: true }));
    LAWN_PRICING_V2.cadenceFreqDiscountArmed = false;
    const disarmed25k = tiersByVisits(priceLawnCare({ lawnSqFt: 25000 }, { tier: 'standard', includeHiddenTiers: true }));
    expect(disarmed25k[6].perApp).toBe(armed25k[6].perApp);
    expect(disarmed25k[12].perApp).toBeLessThanOrEqual(disarmed25k[9].perApp + 0.01);
  });

  it('rolled-back edge parity (edgeParityFloorArmed=false) restores FREQ_DISCOUNT semantics: caps at every size (audit P1)', () => {
    // migrate:down of 20260808000000 restores the _FREQ_DISCOUNT version
    // label AND writes this flag false in the same transaction — >20k must
    // then price exactly as the _FREQ_DISCOUNT schedule did (caps applied
    // above the table, no parity floor), so label and behavior revert
    // together.
    const parity = tiersByVisits(priceLawnCare({ lawnSqFt: 25000 }, { tier: 'standard', includeHiddenTiers: true }));
    LAWN_PRICING_V2.edgeParityFloorArmed = false;
    const rolledBack = tiersByVisits(priceLawnCare({ lawnSqFt: 25000 }, { tier: 'standard', includeHiddenTiers: true }));

    // Caps clamp again: 9x/12x fall back BELOW the parity-floored values...
    expect(rolledBack[9].perApp).toBeLessThan(parity[9].perApp);
    expect(rolledBack[12].perApp).toBeLessThan(parity[12].perApp);
    // ...to the discounted relation the FREQ_DISCOUNT schedule enforced.
    expect(rolledBack[9].perApp).toBeLessThanOrEqual(rolledBack[6].perApp * 0.96 + 0.01);
    expect(rolledBack[12].perApp).toBeLessThanOrEqual(rolledBack[6].perApp * 0.92 + 0.01);
    // The 6x anchor never moves either way.
    expect(rolledBack[6].perApp).toBe(parity[6].perApp);
  });

  it('an explicit true (or absent key) keeps the caps armed', () => {
    const armed = tiersByVisits(priceLawnCare({ lawnSqFt: 12500 }, { tier: 'standard', includeHiddenTiers: true }));
    // matches the migration-applied grid: -4%/-8% off the 6x anchor
    expect(armed[9].perApp).toBeLessThanOrEqual(armed[6].perApp * 0.96 + 0.01);
    expect(armed[12].perApp).toBeLessThanOrEqual(armed[6].perApp * 0.92 + 0.01);
  });
});

describe('cadence ladder under ARMED cost floors (lift resolution)', () => {
  // codex #3274 r3 P2: 12,000 sqft zoysia with the live useLawnCostFloor
  // re-arm floors 9x above 6x's market cell, so the engine lifts 6x to keep
  // the promised per-application ladder.
  it('floored cadences keep the promised per-application ladder', () => {
    const by = tiersByVisits(priceLawnCare({ lawnSqFt: 12000 }, { track: 'zoysia', tier: 'standard', useLawnCostFloor: true, includeHiddenTiers: true }));
    expect(by[9].costFloorApplied).toBe(true);
    expect(by[9].perApp).toBeLessThanOrEqual(by[6].perApp * 0.96 + 0.02);
    expect(by[12].perApp).toBeLessThanOrEqual(by[6].perApp * 0.92 + 0.02);
    expect(by[12].perApp).toBeLessThanOrEqual(by[9].perApp + 0.01);
  });

  it('the lift only ever RAISES legs — no cadence lands below its own floor', () => {
    for (const sqft of [8000, 12000, 15000, 20000]) {
      const by = tiersByVisits(priceLawnCare({ lawnSqFt: sqft }, { track: 'zoysia', tier: 'standard', useLawnCostFloor: true, includeHiddenTiers: true }));
      for (const v of [6, 9, 12]) {
        expect(by[v].annual).toBeGreaterThanOrEqual(Math.floor(by[v].costFloorAnnual));
        expect(by[v].annual).toBeGreaterThanOrEqual(by[v].marketAnnual);
      }
    }
  });

  it('lifted legs are flagged and carry lift provenance, not a market label (codex r4 P2)', () => {
    const by = tiersByVisits(priceLawnCare({ lawnSqFt: 12000 }, { track: 'zoysia', tier: 'standard', useLawnCostFloor: true, includeHiddenTiers: true }));
    expect(by[6].cadenceLadderLiftApplied).toBe(true);
    // The lifted 6x annual exceeds its market annual, so labeling it
    // MARKET_TABLE would store a non-market price as market-derived.
    expect(by[6].annual).toBeGreaterThan(by[6].marketAnnual);
    expect(by[6].pricingSource).toBe('CADENCE_LADDER_LIFT');
    expect(by[6].pricingBasis).toBe(LAWN_PRICING_V2.pricingMode);
  });

  it('the legacy mapper carries the lift marker through to R.lawn (codex r4 P2)', () => {
    const result = priceLawnCare({ lawnSqFt: 12000 }, { track: 'zoysia', tier: 'standard', useLawnCostFloor: true, includeHiddenTiers: true });
    const legacy = mapV1ToLegacyShape({
      lineItems: [result],
      totals: {},
      pricingVersion: 'test',
    });
    const lifted = (legacy.results?.lawn || legacy.lawn || []).find((t) => t.v === 6);
    expect(lifted).toBeTruthy();
    expect(lifted.cadenceLadderLiftApplied).toBe(true);
    expect(lifted.pricingSource).toBe('CADENCE_LADDER_LIFT');
  });

  it('disarmed floors change nothing (prod default path stays bit-identical)', () => {
    const by = tiersByVisits(priceLawnCare({ lawnSqFt: 12000 }, { tier: 'standard', includeHiddenTiers: true }));
    for (const v of [6, 9, 12]) {
      expect(by[v].cadenceLadderLiftApplied).toBeUndefined();
      expect(by[v].annual).toBe(by[v].marketAnnual);
    }
  });

  it('a rolled-back discount skips the lift (pre-discount floor behavior)', () => {
    LAWN_PRICING_V2.cadenceFreqDiscountArmed = false;
    const by = tiersByVisits(priceLawnCare({ lawnSqFt: 12000 }, { tier: 'standard', useLawnCostFloor: true, includeHiddenTiers: true }));
    for (const v of [6, 9, 12]) {
      expect(by[v].cadenceLadderLiftApplied).toBeUndefined();
    }
  });
});

describe('cadence discount × bermuda suppression adder (codex r4 — deliberate interaction)', () => {
  // The suppression adder is owner-ruled FLAT per application ("a number
  // baked into the per application", 2026-08-07): +adder × visits/yr IS the
  // program's annual price. Re-enforcing the -4%/-8% ratios on the COMBINED
  // price would silently discount the suppression program's revenue on
  // higher cadences, contradicting that ruling — so the ladder resolves on
  // the base lawn price and the adder rides on top, compressing the visible
  // percentage (~3.3%/6.1% at 12,000 sqft) while the strict per-app
  // ordering survives by construction (equal adders preserve ordering).
  // This test PINS that choice; changing it is an owner ruling, tracked on
  // PR #3274.
  const prevGate = process.env.GATE_BERMUDA_SUPPRESSION;
  beforeAll(() => { process.env.GATE_BERMUDA_SUPPRESSION = 'true'; });
  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_BERMUDA_SUPPRESSION;
    else process.env.GATE_BERMUDA_SUPPRESSION = prevGate;
  });

  it('adder is identical per application on every cadence and the ladder stays strictly ordered', () => {
    const plain = tiersByVisits(priceLawnCare({ lawnSqFt: 12000 }, { tier: 'standard', includeHiddenTiers: true }));
    const withAdder = tiersByVisits(priceLawnCare({ lawnSqFt: 12000 }, { tier: 'standard', bermudaSuppression: true, includeHiddenTiers: true }));
    const adders = [6, 9, 12].map((v) => Math.round((withAdder[v].perApp - plain[v].perApp) * 100) / 100);
    // Flat: same per-app adder on every cadence (owner ruling), never scaled
    // by the cadence discount.
    expect(adders[1]).toBe(adders[0]);
    expect(adders[2]).toBe(adders[0]);
    expect(adders[0]).toBeGreaterThan(0);
    // The customer-facing ordering can never invert under the flat adder.
    expect(withAdder[9].perApp).toBeLessThan(withAdder[6].perApp);
    expect(withAdder[12].perApp).toBeLessThan(withAdder[9].perApp);
    // The BASE lawn price still satisfies the exact -4%/-8% relations.
    expect(plain[9].perApp).toBeLessThanOrEqual(plain[6].perApp * 0.96 + 0.01);
    expect(plain[12].perApp).toBeLessThanOrEqual(plain[6].perApp * 0.92 + 0.01);
  });
});

describe('one-time lawn anchors on the undiscounted 6x column (codex r4 P1)', () => {
  it('derives its base from the standard per-app, not the discounted selected cadence', () => {
    // 20,000 sqft st_augustine: 9x per-app fell 186.67 -> 174.67 under the
    // discount; the 6x anchor per-app (182) never moved. A standalone
    // treatment makes no frequency commitment and must not inherit the
    // recurring discount.
    const standardPerApp = tiersByVisits(priceLawnCare({ lawnSqFt: 20000 }, { tier: 'standard', includeHiddenTiers: true }))[6].perApp;
    const ot = priceOneTimeLawn({ lawnSqFt: 20000 }, { treatmentType: 'weed' });
    expect(ot.baselinePerApp).toBe(standardPerApp);
  });

  it('the requested plan cadence no longer changes the one-time base', () => {
    const otDefault = priceOneTimeLawn({ lawnSqFt: 20000 }, { treatmentType: 'weed' });
    const otPremium = priceOneTimeLawn({ lawnSqFt: 20000 }, { treatmentType: 'weed', tier: 'premium', lawnFreq: 12 });
    expect(otPremium.price).toBe(otDefault.price);
    expect(otPremium.baselinePerApp).toBe(otDefault.baselinePerApp);
  });
});
