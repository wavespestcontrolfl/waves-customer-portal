import { describe, expect, it } from "vitest";
import { fieldLabel, isMoney, rowCount, settingTitle, sizeLabel } from "./pricingWords";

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

describe("dollars", () => {
  it.each([
    ["pest_base", ["base"]], ["pest_base", ["initial_roach", "german", 0, "price"]], ["pest_features", ["pool_cage"]], ["rodent_bait_brackets", ["brackets", 0, "per_visit"]],
    ["rodent_bundles", ["full_remediation", "floors", "heavy"]], ["onetime_mosquito", ["LARGE"]], ["termite_annual_plan", ["annual_step"]],
  ])("%s %j is money", (key, path) => expect(isMoney(key, path)).toBe(true));
  it.each([
    ["rodent_bait_brackets", ["extension", "stations_per_step"]], ["onetime_bed_bug", ["heat", "protocol", "requiredMinimumTempF"]], ["onetime_trenching", ["baseline_trench_depth_ft"]],
    ["onetime_boracare", ["base_tank_count"]], ["onetime_bed_bug", ["targetCostRatio"]], ["onetime_foam", ["margin_divisor"]], ["waveguard_tiers", ["gold", "discount"]],
    ["mosquito_visits", ["monthly12"]], ["termite_annual_plan", ["bracket_floor"]], ["onetime_urgency", ["soon"]], ["global_drive_time", ["value"]],
  ])("%s %j is not", (key, path) => expect(isMoney(key, path)).toBe(false));
});

it("names a known setting in plain words and leaves an unknown one as stored", () => {
  expect(settingTitle({ config_key: "pest_base", name: "Pest Control Base Price" })).toBe("Regular visit");
  expect(settingTitle({ config_key: "new_fee", name: "New fee" })).toBe("New fee");
  expect(fieldLabel("new_fee", ["overAcreIncrementSqFt"])).toBe("Over acre increment sq ft");
  expect(rowCount({ note: "x", base: 1, sizes: [{ sqft: 1, price: 2 }, { sqft: null, price: 3 }] })).toBe(3);
});
