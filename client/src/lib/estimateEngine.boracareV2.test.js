import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "module";
import { applyServerBoraCarePricingConfig, calculateEstimate } from "./estimateEngine";

const require = createRequire(import.meta.url);
const { priceBoraCare } = require("../../../server/services/pricing-engine/service-pricing");

afterEach(() => {
  applyServerBoraCarePricingConfig(null);
});

function boraCareInput(overrides = {}) {
  return {
    homeSqFt: 2000,
    lotSqFt: 10000,
    propertyType: "Single Family",
    urgency: "NONE",
    isAfterHours: false,
    isRecurringCustomer: false,
    svcBoracare: true,
    boracareSqft: 1521,
    ...overrides,
  };
}

describe("client estimate engine Bora-Care Attic V2 parity", () => {
  it("preserves V1 flat 275 sq ft/gal pricing when boraCareAtticV2 is off", () => {
    const est = calculateEstimate(boraCareInput({
      boraCareAtticV2: false,
      boracareTreatmentType: "preventative",
      boracareAtticHeight: "tall",
      boracareAtticDifficulty: "difficult",
    }));
    const item = est.oneTime.items.find((i) => /Bora-Care/i.test(i.name));
    expect(item.gal).toBe(6);
    expect(item.price).toBe(1500);
    expect(item.woodSurfaceSqFt).toBeUndefined();
  });

  it.each([
    { boracareSqft: 1521, boracareTreatmentType: "curative", boracareAtticHeight: "standard", boracareAtticDifficulty: "standard" },
    { boracareSqft: 1521, boracareTreatmentType: "curative", boracareAtticHeight: "tall", boracareAtticDifficulty: "standard" },
    { boracareSqft: 1521, boracareTreatmentType: "curative", boracareAtticHeight: "tall", boracareAtticDifficulty: "difficult" },
    { boracareSqft: 1521, boracareTreatmentType: "preventative", boracareAtticHeight: "standard", boracareAtticDifficulty: "standard" },
    { boracareSqft: 1521, boracareTreatmentType: "preventative", boracareAtticHeight: "tall", boracareAtticDifficulty: "difficult" },
    { boracareSqft: 5200, boracareTreatmentType: "curative", boracareAtticHeight: "tall", boracareAtticDifficulty: "difficult" },
  ])("matches server priceBoraCare V2 for %o", (opts) => {
    const est = calculateEstimate(boraCareInput({ boraCareAtticV2: true, ...opts }));
    const clientItem = est.oneTime.items.find((i) => /Bora-Care/i.test(i.name));
    const serverItem = priceBoraCare(
      { atticSqFt: opts.boracareSqft },
      {
        atticV2: true,
        treatmentType: opts.boracareTreatmentType,
        atticHeight: opts.boracareAtticHeight,
        atticDifficulty: opts.boracareAtticDifficulty,
      },
    );
    expect(clientItem.gal).toBe(serverItem.gallons);
    expect(clientItem.woodSurfaceSqFt).toBe(serverItem.woodSurfaceSqFt);
    expect(clientItem.finishedGallons).toBe(serverItem.finishedGallons);
    expect(clientItem.price).toBe(serverItem.price);
    expect(clientItem.isMultiDay).toBe(serverItem.isMultiDay);
  });

  it("matches server V2 on direct rawWoodSqFt and surface-only linear ft jobs", () => {
    const rawEst = calculateEstimate(boraCareInput({
      boraCareAtticV2: true,
      boracareSqft: 0,
      boracareRawWoodSqFt: 2400,
      boracareTreatmentType: "curative",
      boracareAtticHeight: "tall",
    }));
    const rawItem = rawEst.oneTime.items.find((i) => /Bora-Care/i.test(i.name));
    const rawServer = priceBoraCare(
      { rawWoodSqFt: 2400 },
      { atticV2: true, treatmentType: "curative", atticHeight: "tall" },
    );
    expect(rawItem.woodSurfaceSqFt).toBe(2400);
    expect(rawItem.gal).toBe(rawServer.gallons);
    expect(rawItem.price).toBe(rawServer.price);

    const wallEst = calculateEstimate(boraCareInput({
      boraCareAtticV2: true,
      boracareSqft: 0,
      boracareSurfaceLinearFt: 100,
      boracareSurfaceHeightFt: 8,
      boracareTreatmentType: "curative",
    }));
    const wallItem = wallEst.oneTime.items.find((i) => /Bora-Care/i.test(i.name));
    const wallServer = priceBoraCare(
      {},
      { atticV2: true, surfaceLinearFt: 100, surfaceHeightFt: 8, treatmentType: "curative" },
    );
    expect(wallItem.gal).toBe(wallServer.gallons);
    expect(wallItem.price).toBe(wallServer.price);
  });

  it("matches server V2 with non-default pricing_config.onetime_boracare overrides", () => {
    applyServerBoraCarePricingConfig({
      bc_gal: 105,
      wood_multiplier_tall: 5.5,
      refill_hrs_per_tank: 0.5,
    });
    const est = calculateEstimate(boraCareInput({
      boraCareAtticV2: true,
      boracareSqft: 2200,
      boracareTreatmentType: "curative",
      boracareAtticHeight: "tall",
      boracareAtticDifficulty: "standard",
    }));
    const clientItem = est.oneTime.items.find((i) => /Bora-Care/i.test(i.name));
    const serverItem = priceBoraCare(
      { atticSqFt: 2200 },
      {
        atticV2: true,
        treatmentType: "curative",
        atticHeight: "tall",
        atticDifficulty: "standard",
        knobs: {
          atticV2: true,
          galCost: 105,
          woodMultiplierTall: 5.5,
          refillHrsPerTank: 0.5,
        },
      },
    );
    expect(clientItem.woodSurfaceSqFt).toBe(serverItem.woodSurfaceSqFt);
    expect(clientItem.gal).toBe(serverItem.gallons);
    expect(clientItem.price).toBe(serverItem.price);
  });

  it("prefers catalog-ratcheted effective gal_cost and labor_rate over defaults/raw row config", () => {
    // Raw pricing_config says $91.98, but catalog ratchet raised effective gal_cost to $118.50 and global labor_rate to $45.
    applyServerBoraCarePricingConfig(
      { bc_gal: 91.98, wood_multiplier_tall: 4.5 },
      { gal_cost: 118.5, labor_rate: 45 },
      true,
    );
    const est = calculateEstimate(boraCareInput({
      boracareSqft: 1521,
      boracareTreatmentType: "curative",
      boracareAtticHeight: "tall",
      boracareAtticDifficulty: "difficult",
    }));
    const clientItem = est.oneTime.items.find((i) => /Bora-Care/i.test(i.name));
    const serverItem = priceBoraCare(
      { atticSqFt: 1521 },
      {
        atticV2: true,
        treatmentType: "curative",
        atticHeight: "tall",
        atticDifficulty: "difficult",
        knobs: { atticV2: true, galCost: 118.5, laborRate: 45 },
      },
    );
    expect(clientItem.woodSurfaceSqFt).toBe(serverItem.woodSurfaceSqFt);
    expect(clientItem.gal).toBe(serverItem.gallons);
    expect(clientItem.price).toBe(serverItem.price);

    // Explicit form flag false overrides stale cached true (mid-session gate disable)
    const v1Est = calculateEstimate(boraCareInput({
      boraCareAtticV2: false,
      boracareSqft: 1521,
    }));
    const v1Item = v1Est.oneTime.items.find((i) => /Bora-Care/i.test(i.name));
    expect(v1Item.woodSurfaceSqFt).toBeUndefined();
    expect(v1Item.gal).toBe(6);

    // Load-failure reset clears cached V2 gate state cleanly
    applyServerBoraCarePricingConfig(null, null, false);
    const clearedEst = calculateEstimate(boraCareInput({ boracareSqft: 1521 }));
    expect(clearedEst.oneTime.items.find((i) => /Bora-Care/i.test(i.name)).woodSurfaceSqFt).toBeUndefined();
  });
});
