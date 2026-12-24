import { describe, expect, it } from "vitest";
import { calculateEstimate } from "./estimateEngine";

/**
 * T&S audit 2026-07-18 P2: the admin estimate builder prices from this v1
 * engine, and its lot-derived bed area had drifted from the server pricing
 * engine — a stale local cap and a complexity bump on COMPLEX only
 * (server: complex OR moderate). These pin the server-parity semantics.
 * Owner ruling 2026-08-10: bed areas are NEVER clamped on either side.
 */

function tsInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    stories: "1",
    lotSqFt: 20000,
    propertyType: "Single Family",
    hasPool: false,
    hasPoolCage: false,
    hasLargeDriveway: false,
    shrubDensity: "MODERATE",
    treeDensity: "MODERATE",
    landscapeComplexity: "SIMPLE",
    nearWater: false,
    isAfterHours: false,
    isRecurringCustomer: false,
    svcTs: true,
    grassType: "st_augustine",
    roachModifier: "NONE",
    ...overrides,
  };
}

const tsAnnual = (input) => {
  const rows = calculateEstimate(input)?.results?.ts;
  expect(Array.isArray(rows) && rows.length).toBeTruthy();
  // Standard (6x) row — Light (4x/quarterly) is retired for new sales
  // (owner directive 2026-09-24) and no longer on this ladder, so Standard
  // is index 0, found by its `recommended` flag rather than a fixed index.
  return rows.find((t) => t.recommended).ann;
};

describe("tree & shrub lot-derived bed area — server parity", () => {
  it("derives the FULL open-parcel bed area — no cap (owner rulings 2026-08-10, 2026-10-21)", () => {
    // 80,000 sf lot, HEAVY shrubs. Server parity (owner audit 2026-10-21,
    // property-calculator.js treeShrubBedBasisSqFt): the 25% runs on the OPEN
    // parcel — lot − 2,000 footprint − 4,275 estimated hardscape (800 base +
    // 225 tier-1 + 3,250 tier-2, no pool) = 73,725 → 18,431 sf — priced in
    // full (the old 8,000 clamp priced this ~57% low; the gross-lot basis
    // billed 20,000).
    const derived = tsAnnual(tsInput({ lotSqFt: 80000, shrubDensity: "HEAVY" }));
    const explicitOpen = tsAnnual(tsInput({ lotSqFt: 80000, shrubDensity: "HEAVY", bedArea: 18431 }));
    const explicitGross = tsAnnual(tsInput({ lotSqFt: 80000, shrubDensity: "HEAVY", bedArea: 20000 }));
    const explicit8k = tsAnnual(tsInput({ lotSqFt: 80000, shrubDensity: "HEAVY", bedArea: 8000 }));
    expect(derived).toBe(explicitOpen);
    expect(derived).not.toBe(explicitGross);
    expect(derived).not.toBe(explicit8k);
  });

  it("MODERATE landscape complexity adds bed density like the server (complex OR moderate)", () => {
    // 20,000 sf lot, MODERATE shrubs: 0.18 vs 0.23 → 3,600 vs 4,600 sf —
    // both under the cap, so the bump must show up in the price.
    const simple = tsAnnual(tsInput({ landscapeComplexity: "SIMPLE" }));
    const moderate = tsAnnual(tsInput({ landscapeComplexity: "MODERATE" }));
    const complex = tsAnnual(tsInput({ landscapeComplexity: "COMPLEX" }));
    expect(moderate).toBeGreaterThan(simple);
    expect(moderate).toBe(complex); // same +0.05 bump on both, matching BED_DENSITY.complexAdd
  });

  it("explicit bed area is authoritative — no cap, no complexity bump", () => {
    const a = tsAnnual(tsInput({ bedArea: 5000, landscapeComplexity: "SIMPLE" }));
    const b = tsAnnual(tsInput({ bedArea: 5000, landscapeComplexity: "MODERATE" }));
    expect(a).toBe(b);
  });
});

describe("the office 4x program", () => {
  it("shows an error here instead of a 6x price: only the server prices it", () => {
    expect(() => calculateEstimate(tsInput({ tsTier: "four_x" }))).toThrow(/4x tree & shrub program is priced by the server/);
    expect(() => calculateEstimate(tsInput({ tsTier: "standard" }))).not.toThrow();
    expect(() => calculateEstimate(tsInput({ svcTs: false, svcPest: true, tsTier: "four_x" }))).not.toThrow();
  });
});
