import { describe, expect, test } from "vitest";
import { calculateEstimate } from "./estimateEngine";

function bundleInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    stories: "1",
    lotSqFt: 8000,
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
    svcPest: true,
    pestFreq: "4",
    svcTermiteBait: true,
    termiteSystem: "trelona",
    ...overrides,
  };
}

describe("client estimateEngine termite_bait % discount exclusion (owner 2026-11-28)", () => {
  test("Pest + Termite Bait unlocks Silver 10% on Pest while charging 0% discount on Termite Bait", () => {
    const res = calculateEstimate(bundleInput());
    expect(res.pricingMetadata.legacyTermiteBaitPercentDiscount).toBe(false);
    expect(res.recurring.waveGuardTier).toBe("Silver");
    expect(res.recurring.discount).toBe(0.10);

    const pestAnn = res.results.pest.ann;
    const tbRow = res.recurring.services.find((s) => s.service === "termite_bait");
    expect(tbRow).toMatchObject({
      service: "termite_bait",
      countsTowardWaveGuardTier: true,
      waveGuardTierEligible: true,
      discountable: false,
      waveGuardDiscountEligible: false,
      excludeFromPctDiscount: true,
      legacyTermiteBaitPercentDiscount: false,
    });

    // WaveGuard dollar savings equals 10% of Pest ONLY — Termite Bait takes 0%.
    const expectedSavings = Math.round(pestAnn * 0.10 * 100) / 100;
    expect(res.recurring.savings).toBeCloseTo(expectedSavings, 2);
  });
});
