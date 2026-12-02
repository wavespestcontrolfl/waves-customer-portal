import { describe, expect, it } from "vitest";
import { calculateEstimate } from "./estimateEngine";

function preSlabInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    lotSqFt: 10000,
    propertyType: "Single Family",
    urgency: "NONE",
    isAfterHours: false,
    isRecurringCustomer: false,
    svcLawn: false,
    svcPest: false,
    svcPreslab: true,
    preslabSqft: 13500,
    preslabProductKey: "taurus_sc",
    preslabWarranty: "EXTENDED",
    preslabVolume: "NONE",
    preslabJobContext: "standalone",
    preslabLabelConfirmed: true,
    ...overrides,
  };
}

describe("client estimate engine pre-slab commercial preview & large-slab parity", () => {
  it("falls back to commercial_pest manual quote on commercial properties when commercialOneTimeScoped is off", () => {
    const est = calculateEstimate(preSlabInput({
      propertyType: "Commercial",
      preslabProductKey: "termidor_sc",
      preslabWarranty: "BASIC",
      preSlabLargeRules: false,
      commercialOneTimeScoped: false,
    }));

    expect(est.error).toBeUndefined();
    expect(est.oneTime.items).toEqual([]);
    expect(est.oneTime.total).toBe(0);
    expect(est.specItems).toContainEqual(expect.objectContaining({
      service: "commercial_pest",
      quoteRequired: true,
      requiresManualReview: true,
      taxCategory: "nonresidential_pest_control",
    }));
  });

  it("prices commercial pre-slab directly when commercialOneTimeScoped is true", () => {
    const est = calculateEstimate(preSlabInput({
      propertyType: "Commercial",
      preslabProductKey: "termidor_sc",
      preslabWarranty: "BASIC",
      preSlabLargeRules: false,
      commercialOneTimeScoped: true,
    }));

    expect(est.error).toBeUndefined();
    const preSlab = est.oneTime.items.find((item) => item.service === "pre_slab_termiticide");
    expect(preSlab).toBeTruthy();
    expect(preSlab.price).toBe(4998);
    expect(preSlab.isCommercial).toBe(true);
    expect(preSlab.taxable).toBe(true);
    expect(preSlab.taxCategory).toBe("nonresidential_pest_control");
    expect(preSlab.commercialPricingMode).toBe("auto_estimate");
    expect(preSlab.excludeFromPctDiscount).toBe(true);

    // Selecting ONLY Pre-Slab on Commercial with gate on must not inject commercial_pest placeholder.
    expect(est.specItems.some((item) => item.service === "commercial_pest")).toBe(false);
    expect(est.oneTime.total).toBe(4998);
  });

  it("uses $86.63 / 78 oz Taurus SC inventory price (not stale $95.00)", () => {
    const est = calculateEstimate(preSlabInput({
      preslabProductKey: "taurus_sc",
      preslabWarranty: "BASIC",
      preSlabLargeRules: false,
    }));
    const preSlab = est.oneTime.items.find((item) => item.service === "pre_slab_termiticide");
    expect(preSlab.containerCost).toBe(86.63);
    expect(preSlab.price).toBeLessThan(2913);
  });

  it("applies preSlabLargeRules when true while keeping gate-off preview exact when false", () => {
    const offCrosscheck = calculateEstimate(preSlabInput({
      propertyType: "Commercial",
      commercialOneTimeScoped: true,
      preslabProductKey: "talstar_p",
      preSlabLargeRules: false,
    })).oneTime.items.find((i) => i.service === "pre_slab_termiticide");
    expect(offCrosscheck.basePrice).toBe(1044);
    expect(offCrosscheck.warrAdd).toBe(170);
    expect(offCrosscheck.price).toBe(1214);

    const onCrosscheck = calculateEstimate(preSlabInput({
      propertyType: "Commercial",
      commercialOneTimeScoped: true,
      preslabProductKey: "talstar_p",
      preSlabLargeRules: true,
    })).oneTime.items.find((i) => i.service === "pre_slab_termiticide");
    expect(onCrosscheck.basePrice).toBe(1620);
    expect(onCrosscheck.warrAdd).toBe(720);
    expect(onCrosscheck.price).toBe(2340);
    expect(onCrosscheck.largeSlabFloorApplied).toBe(true);

    const onVolume5 = calculateEstimate(preSlabInput({
      propertyType: "Commercial",
      commercialOneTimeScoped: true,
      preslabProductKey: "talstar_p",
      preslabVolume: "5",
      preslabJobContext: "builderBatch",
      preSlabLargeRules: true,
    })).oneTime.items.find((i) => i.service === "pre_slab_termiticide");
    expect(onVolume5.basePrice).toBe(1458);
    expect(onVolume5.warrAdd).toBe(720);
    expect(onVolume5.price).toBe(2178);
  });
});
