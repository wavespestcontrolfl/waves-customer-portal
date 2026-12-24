import { describe, expect, it } from "vitest";
import { fieldLabel, labelsIn, percentProblem, rowCount, settingFacts, settingTitle, sharedColumns, sizeLabel, toStored, toTyped, unitOf, valueText } from "./pricingWords";

const ranges = (key, limits, name) => limits.map((limit, index) => sizeLabel(key, limits.map((value) => ({ [name]: value })), index, name));

describe("price sizes read as the price engine reads them", () => {
  it("roach prices stop below the stored limit, so 2,500 sq ft is in the middle row", () => {
    expect(ranges("pest_base", [1500, 2501, null], "sqft")).toEqual(["Under 1,500 sq ft", "1,500 to 2,500 sq ft", "Over 2,500 sq ft"]);
  });
  it("other lists include the stored limit", () => {
    expect(ranges("onetime_wdo", [2500, 3500, 999999], "max_sqft")).toEqual(["Up to 2,500 sq ft", "2,501 to 3,500 sq ft", "Over 3,500 sq ft"]);
    expect(ranges("onetime_exclusion", [1500, "Infinity"], "max_sqft")).toEqual(["Up to 1,500 sq ft", "Over 1,500 sq ft"]);
    expect(ranges("onetime_wdo", [999999], "max_sqft")).toEqual(["Any size"]);
  });
  it("a pest visit slides between sizes, so its rows name one size", () => {
    expect(ranges("pest_footprint", [800, 1200], "sqft")).toEqual(["800 sq ft", "1,200 sq ft"]);
  });
});

describe("units", () => {
  it.each([
    ["pest_base", ["base"]], ["pest_base", ["initial_roach", "german", 0, "price"]], ["pest_features", ["pool_cage"]], ["rodent_bait_brackets", ["brackets", 0, "per_visit"]],
    ["rodent_bundles", ["full_remediation", "floors", "heavy"]], ["onetime_mosquito", ["LARGE"]], ["termite_annual_plan", ["annual_step"]],
    ["onetime_bed_bug", ["heat", "roomRates", "oneRoom"]], ["onetime_bed_bug", ["heat", "inHouseEquipmentFee", "perExtraRoom"]], ["ts_material_rates", ["per_tree"]], ["lawn_pricing_v2", ["minimumPerVisitAfterDiscount"]],
    ["lawn_pricing_v2", ["costPlusList", "materialPer1000SqftPerYear", "9"]], ["termite_install", ["misc_per_station"]], ["onetime_topdress", ["eighth_delivery_rate"]],
  ])("%s %j is money", (key, path) => expect(unitOf(key, path)).toBe("money"));
  it.each([
    ["rodent_bait_brackets", ["extension", "stations_per_step"]], ["onetime_bed_bug", ["heat", "protocol", "requiredMinimumTempF"]], ["onetime_trenching", ["baseline_trench_depth_ft"]],
    ["onetime_boracare", ["base_tank_count"]], ["onetime_bed_bug", ["targetCostRatio"]], ["onetime_foam", ["margin_divisor"]], ["waveguard_tiers", ["gold", "discount"]],
    ["mosquito_visits", ["monthly12"]], ["termite_annual_plan", ["bracket_floor"]], ["onetime_urgency", ["soon"]], ["global_drive_time", ["value"]],
  ])("%s %j is not", (key, path) => expect(unitOf(key, path)).not.toBe("money"));
  it.each([
    ["global_drive_time", ["value"], 20, "20 min"], ["ts_access_time", ["moderate"], 8, "8 min"], ["area_addon_pricing", ["items", "web_sweep", "setupMin"], 25, "25 min"],
    ["onetime_bed_bug", ["chemical", "visitMinutes", "visit1", "perExtraRoom"], 30, "30 min"], ["lawn_pricing_v2", ["routeDensityMinutes", "DENSE"], 5, "5 min"],
    ["onetime_pest", ["multiplier"], 2.2, "2.20×"], ["onetime_urgency", ["soon"], 1.25, "1.25×"], ["onetime_exclusion", ["roof_multipliers", "tile"], 1.25, "1.25×"], ["mosquito_pressure", ["cap"], 2, "2×"],
    ["waveguard_tiers", ["gold", "discount"], 0.15, "15%"], ["global_margin_floor", ["value"], 0.35, "35%"], ["mosquito_pressure", ["pool"], 0.05, "5%"],
    ["pest_footprint", ["breakpoints", 0, "adj"], -15, "-$15"], ["waveguard_tiers", ["gold", "min_services"], 3, "3"], ["estimate_card_hold", ["cancelWindowHours"], 24, "24"],
  ])("%s %j: %s reads %s", (key, path, value, text) => expect(valueText(value, unitOf(key, path))).toBe(text));
});

it("lists every label a setting shows, for search", () => {
  expect(labelsIn("pest_base", { base: 1, floor: 2, note: "x", initial_roach: { german: [{ sqft: 1, price: 2 }] } })).toEqual(expect.arrayContaining(["Starting price", "Lowest price", "German roach, first visit", "Price"]));
});

it("names a known setting in plain words and leaves an unknown one as stored", () => {
  expect(settingTitle({ config_key: "pest_base", name: "Pest Control Base Price" })).toBe("Regular visit");
  expect(settingTitle({ config_key: "new_fee", name: "New fee" })).toBe("New fee");
  expect(fieldLabel("new_fee", ["overAcreIncrementSqFt"])).toBe("Over acre increment sq ft");
  expect(rowCount({ note: "x", base: 1, sizes: [{ sqft: 1, price: 2 }, { sqft: null, price: 3 }] })).toBe(3);
});

describe("percents", () => {
  it("are typed as shown and stored as the same share as before, for every tenth of a percent", () => {
    for (let tenths = 0; tenths < 1000; tenths += 1) {
      const share = Number((tenths / 1000).toFixed(6));
      expect(toStored(toTyped(share, "share"), "share")).toBe(share);
    }
    expect([toTyped(0.5294, "share"), toStored(52.94, "share"), toStored(7, "percent")]).toEqual([52.94, 0.5294, 0.07]);
  });
  it("leave every other number as it is", () => {
    for (const unit of ["money", "times", "min", ""]) expect([toTyped(0.15, unit), toStored(0.15, unit)]).toEqual([0.15, 0.15]);
  });
  it.each([[0, 0.2, true], [1, 0.2, true], [2.9, 0.2, true], [99.9, 0.2, true], [0.2, 0.2, false], [0.2, 0, false], [100, 0.2, false], [-5, 0.2, false], [0.5, 0.004, true]])("%s over a stored %s is a percent: %s", (typed, stored, fine) => {
    expect(percentProblem(typed, stored) === "").toBe(fine);
  });
});

it("sums up a closed setting by its first two prices, with percents and no bare counts", () => {
  const facts = (config_key, data) => settingFacts({ config_key, data });
  expect(facts("pest_base", { base: 112, floor: 89, note: "x" })).toBe("Starting price $112 · Lowest price $89");
  expect(facts("global_margin_floor", { value: 0.35, unit: "ratio" })).toBe("Share of the price 35%");
  expect(facts("termite_annual_plan", { bracket_floor: 10 })).toBe("");
  expect([facts("lawn_st_augustine", [[0, 35]]), facts("new_fee", null)]).toEqual(["", ""]);
});

it("lines up groups that hold the same one or two numbers, and no others", () => {
  expect(sharedColumns([{ seasonal9: 77, monthly12: 69 }, { seasonal9: 80, monthly12: 72 }])).toEqual(["seasonal9", "monthly12"]);
  expect(sharedColumns([{ a: 1 }, { b: 1 }])).toBeNull();
  expect(sharedColumns([{ a: 1, b: 2, c: 3 }, { a: 1, b: 2, c: 3 }])).toBeNull();
  expect(sharedColumns([{ a: 1 }])).toBeNull();
});
