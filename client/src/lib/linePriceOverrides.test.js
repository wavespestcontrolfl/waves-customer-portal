import { describe, expect, it } from "vitest";
import {
  buildLinePriceOverridesPayload,
  overridableLines,
  raisableLines,
  resolveDraftRaise,
  raisesForSelected,
} from "./linePriceOverrides";

describe("overridableLines", () => {
  it("lists only the rows the engine stamped priceOverridable, once each", () => {
    const estimate = {
      oneTime: {
        items: [
          { service: "one_time_pest", name: "One-Time Pest", price: 240, priceOverridable: true },
          { service: "pest_initial_roach", name: "Cockroach Treatment", price: 199 },
          {
            service: "wdo_inspection", name: "WDO", price: 300, priceOverridable: true,
            priceOverridden: true, enginePrice: 250, priceOverrideReason: "owner",
          },
          // Mapper-built from a nested engine field: priced, but no engine line carries the key.
          { service: "mosquito_misting_installation", name: "Smart system Installation", price: 4595 },
        ],
      },
      specItems: [
        { service: "stinging_insect", name: "Wasp", price: 250, priceOverridable: true },
        { service: "exclusion", name: "Exclusion", price: null, quoteRequired: true },
        { service: "rodent_inspection", name: "Inspection", price: 0, onProg: true },
        { service: "trap_only_retainer", name: "Trap-Only Retainer", price: 495, retainerBilling: "annual" },
        { service: "wdo_inspection", name: "WDO dup", price: 300, priceOverridable: true },
      ],
    };
    expect(overridableLines(estimate)).toEqual([
      { service: "one_time_pest", name: "One-Time Pest", price: 240, enginePrice: 240, priceOverridden: false, reason: "" },
      { service: "wdo_inspection", name: "WDO", price: 300, enginePrice: 250, priceOverridden: true, reason: "owner" },
      { service: "stinging_insect", name: "Wasp", price: 250, enginePrice: 250, priceOverridden: false, reason: "" },
    ]);
  });

  it("reads the engine number of a total-priced line from engineTotal", () => {
    const estimate = {
      specItems: [{
        service: "flea_package", name: "Flea", price: 600, priceOverridable: true, priceOverridden: true, engineTotal: 350,
      }],
    };
    expect(overridableLines(estimate)[0]).toMatchObject({ price: 600, enginePrice: 350, priceOverridden: true });
  });

  it("is empty without an estimate", () => {
    expect(overridableLines(null)).toEqual([]);
  });
});

describe("raisableLines", () => {
  it("lists recurring, palm injection, termite installation, one-time, and specialty raisable lines", () => {
    const estimate = {
      recurring: {
        services: [
          {
            service: "pest_control", name: "Pest Control", perTreatment: 145, enginePerApp: 125,
            priceRaisable: true, priceRaiseUnit: "per_application", priceRaised: true, priceOverridden: true,
            priceRaiseAmount: 20, priceOverrideReason: "Heavy foliage",
          },
          { service: "termite_bait", name: "Termite Bait", perTreatment: 100 },
        ],
      },
      results: {
        injection: {
          treatmentLabel: "Palm Nutrition", perVisit: 120, priceRaisable: true, priceRaiseUnit: "per_application",
        },
      },
      oneTime: {
        items: [
          { service: "termite_bait_installation", name: "Trelona Installation", price: 1200, priceRaisable: true, priceRaiseUnit: "installation" },
          { service: "one_time_pest", name: "One-Time Pest", price: 240, priceOverridable: true, priceRaisable: true, priceRaiseUnit: "one_time" },
        ],
      },
      specItems: [
        { service: "wdo_inspection", name: "WDO", price: 250, priceOverridable: true, priceRaisable: true, priceRaiseUnit: "one_time" },
      ],
    };
    expect(raisableLines(estimate).map((l) => [l.service, l.unit, l.enginePrice, l.price])).toEqual([
      ["pest_control", "per_application", 125, 145],
      ["palm_injection", "per_application", 120, 120],
      ["termite_bait_installation", "installation", 1200, 1200],
      ["one_time_pest", "one_time", 240, 240],
      ["wdo_inspection", "one_time", 250, 250],
    ]);
  });
});

describe("resolveDraftRaise", () => {
  const line = { service: "pest_control", name: "Pest Control", enginePrice: 125 };

  it("computes positive raiseAmount when typed price is higher than list", () => {
    expect(resolveDraftRaise({ price: "145" }, line)).toEqual({
      active: true, error: null, raiseAmount: 20, newPrice: 145,
    });
  });

  it("rejects equal or lower prices with the Discounts guidance", () => {
    expect(resolveDraftRaise({ price: "125" }, line).error).toMatch(/Use Discounts to lower a price/);
    expect(resolveDraftRaise({ price: "100" }, line).error).toMatch(/Use Discounts to lower a price/);
  });
});

describe("buildLinePriceOverridesPayload", () => {
  it("drops blank entries and keeps typed amounts with a trimmed reason in legacy mode", () => {
    expect(
      buildLinePriceOverridesPayload({
        one_time_pest: { price: "400", reason: " carpenter ant infestation ", name: "One-Time Pest" },
        wdo_inspection: { price: "", reason: "ignored" },
      }),
    ).toEqual({ payload: { one_time_pest: { price: 400, reason: "carpenter ant infestation" } }, error: null });
  });

  it("returns null when nothing is typed", () => {
    expect(buildLinePriceOverridesPayload({})).toEqual({ payload: null, error: null });
    expect(buildLinePriceOverridesPayload(undefined)).toEqual({ payload: null, error: null });
  });

  it("refuses a present-but-invalid amount so the operator is told instead of priced silently", () => {
    const { payload, error } = buildLinePriceOverridesPayload({
      one_time_pest: { price: "-5", name: "One-Time Pest" },
    });
    expect(payload).toBeNull();
    expect(error).toMatch(/One-Time Pest must be a positive dollar amount/);
  });

  it("emits upward-only { raiseAmount, reason } and blocks lower prices or blank reasons in raise mode", () => {
    const lines = [{ service: "pest_control", name: "Pest Control", enginePrice: 125 }];
    expect(
      buildLinePriceOverridesPayload(
        { pest_control: { price: "145", reason: " Heavy brush ", name: "Pest Control" } },
        { raiseMode: true, lines },
      ),
    ).toEqual({ payload: { pest_control: { raiseAmount: 20, reason: "Heavy brush" } }, error: null });

    expect(
      buildLinePriceOverridesPayload(
        { pest_control: { price: "120", reason: "Discount", name: "Pest Control" } },
        { raiseMode: true, lines },
      ).error,
    ).toMatch(/Use Discounts to lower a price/);

    expect(
      buildLinePriceOverridesPayload(
        { pest_control: { price: "145", reason: "   ", name: "Pest Control" } },
        { raiseMode: true, lines },
      ).error,
    ).toMatch(/Enter an internal reason/);
  });

  it("leaves out a raise whose service was cleared, and keeps every other one", () => {
    const entries = { lawn_care: { raiseAmount: 6 }, pest_control: { raiseAmount: 5 }, one_time_pest: { price: "250" } };
    expect(raisesForSelected(entries, { svcPest: true, svcLawn: false })).toEqual({ pest_control: { raiseAmount: 5 }, one_time_pest: { price: "250" } });
    expect(raisesForSelected(undefined, {})).toEqual({});
  });
});
