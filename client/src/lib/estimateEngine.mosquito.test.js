import { describe, expect, it } from "vitest";
import { calculateEstimate, oneTimeMosquitoLadderPrice, ONE_TIME_MOSQUITO_FLOOR } from "./estimateEngine";

// Client mirror of the 2026-08-08 mosquito +5% reprice and the cadence
// bound (owner directives; server truth in MOSQUITO.basePrices /
// ONE_TIME.mosquito + mosquito-cadence-guard.test.js). The client anchor
// tables are hand-synced static copies — these pins fail loudly if a
// future server reprice forgets this mirror.

function mosquitoInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    stories: "1",
    lotSqFt: 10000,
    propertyType: "Single Family",
    hasPool: false,
    hasPoolCage: false,
    hasLargeDriveway: false,
    shrubDensity: "MODERATE",
    treeDensity: "MODERATE",
    landscapeComplexity: "MODERATE",
    nearWater: false,
    isAfterHours: false,
    isRecurringCustomer: false,
    svcMosquito: true,
    ...overrides,
  };
}

function mosquitoTiers(est) {
  // R.mq rows carry no tier key — key by visits (9 = seasonal, 12 = monthly).
  const by = {};
  (est.results.mq || est.mq || []).forEach((t) => { by[t.v] = t; });
  return by;
}

describe("mosquito +5% reprice — client mirror pins", () => {
  it("small-lot per-visit prices carry the raised anchors (77/69 at low pressure)", () => {
    // 6,000 sqft lot, all pressure factors off → multiplier 1.0, so the
    // per-visit IS the interpolated anchor (below the 8,000 first anchor).
    const est = calculateEstimate(mosquitoInput({ lotSqFt: 6000, treeDensity: "LIGHT", shrubDensity: "LIGHT", landscapeComplexity: "SIMPLE" }));
    const by = mosquitoTiers(est);
    expect(by[9].pv).toBe(77);
    expect(by[12].pv).toBe(69);
  });

  it("monthly12 per-visit never lands above seasonal9 at any lot size (cadence bound)", () => {
    for (const lotSqFt of [5000, 10000, 16000, 24000, 40000, 70000]) {
      const by = mosquitoTiers(calculateEstimate(mosquitoInput({ lotSqFt })));
      expect(by[12].pv).toBeLessThanOrEqual(by[9].pv);
    }
  });

  it("one-time ladder carries the 2026-10-25 buckets and over-acre increment", () => {
    expect(oneTimeMosquitoLadderPrice(7000)).toBe(199);
    expect(oneTimeMosquitoLadderPrice(11000)).toBe(212);
    expect(oneTimeMosquitoLadderPrice(43560)).toBe(309);
    // 43560 + 21,440 over → 3 increments of $26 on the $309 base.
    expect(oneTimeMosquitoLadderPrice(65000)).toBe(309 + 3 * 26);
  });

  it("a plan customer's one-time mosquito gets the full 15% off; anyone else pays $199 or more", () => {
    const line = (lotSqFt, isRecurringCustomer = true) => calculateEstimate(mosquitoInput({ lotSqFt, svcMosquito: false, svcOnetimeMosquito: true, isRecurringCustomer }))
      .oneTime.items.find((item) => item.name === "OT Mosquito");
    expect(ONE_TIME_MOSQUITO_FLOOR).toBe(199);
    expect(line(7000).price).toBe(169);
    expect(line(7000, false).price).toBe(199);
  });

  it("adds $85/added acre above 2 acres except at the 200,000 sq ft record cap (server parity)", () => {
    const review = (lotSqFt) => calculateEstimate(mosquitoInput({ lotSqFt })).pricingMetadata;
    const perVisit = (lotSqFt) => mosquitoTiers(calculateEstimate(mosquitoInput({ lotSqFt })))[9].pv;
    for (const lotSqFt of [43560, 87120, 108900, 217800]) {
      expect(review(lotSqFt).manualReviewReasons).not.toContain("mosquito_lot_above_2_acres");
    }
    const at2Acres = perVisit(87120);
    // 3 acres adds 1 full acre -> +$85 seasonal per-visit.
    expect(perVisit(130680)).toBe(at2Acres + 85);
    // 5 acres adds 3 full acres -> +$255 seasonal per-visit.
    expect(perVisit(217800)).toBe(at2Acres + 255);
    // Property record cap at 200,000 sq ft stays held for hand pricing.
    expect(perVisit(200000)).toBe(at2Acres);
    expect(review(200000).manualReviewReasons).toContain("mosquito_lot_above_2_acres");
    expect(review(200000).warnings).toContain("Lot is 4.59 acres or more (property records stop there): enter the real lot size to price mosquito, or set the price by hand");
  });

  it("ignores irrigation, adds +10% only for yard-touching water, and does not force monthly12 for water alone", () => {
    const clean = calculateEstimate(mosquitoInput({
      lotSqFt: 10000,
      treeDensity: "LIGHT",
      shrubDensity: "LIGHT",
      landscapeComplexity: "SIMPLE",
    }));
    const withIrr = calculateEstimate(mosquitoInput({
      lotSqFt: 10000,
      treeDensity: "LIGHT",
      shrubDensity: "LIGHT",
      landscapeComplexity: "SIMPLE",
      hasIrrigation: true,
    }));
    expect(mosquitoTiers(withIrr)[9].pv).toBe(mosquitoTiers(clean)[9].pv);

    const distantWater = calculateEstimate(mosquitoInput({
      lotSqFt: 10000,
      treeDensity: "LIGHT",
      shrubDensity: "LIGHT",
      landscapeComplexity: "SIMPLE",
      nearWater: true,
      waterDistance: "WITHIN_200FT",
    }));
    expect(mosquitoTiers(distantWater)[9].pv).toBe(mosquitoTiers(clean)[9].pv);
    expect(distantWater.results.mqMeta.ri).toBe(0);

    const touchingWater = calculateEstimate(mosquitoInput({
      lotSqFt: 10000,
      treeDensity: "LIGHT",
      shrubDensity: "LIGHT",
      landscapeComplexity: "SIMPLE",
      waterDistance: "ADJACENT",
      waterProximity: "POND_ON_PROPERTY",
    }));
    expect(touchingWater.results.mqMeta.pr).toBe(1.1);
    expect(touchingWater.results.mqMeta.ri).toBe(0);
    expect(mosquitoTiers(touchingWater)[9].pv).toBe(Math.round(mosquitoTiers(clean)[9].pv * 1.1));
  });
});
