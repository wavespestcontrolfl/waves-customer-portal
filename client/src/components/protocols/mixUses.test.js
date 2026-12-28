import { expect, it } from "vitest";
import { acreMix, byWater, dialFor, firstUse, fits, groupProducts, mixOf, noDial, rateLimits, sizeOf, usesOf } from "./mixUses";

const use = (site, serviceLines, more) => ({ site, serviceLines, basis: "per_gallon", unit: "fl oz", defaultRate: 1, ...more });
const lawn = use("lawn", ["lawn"]);
const pest = use("pest", ["pest"]);
const mosquito = use("mosquito", ["mosquito"]);
const anyLine = use("any", ["general"]);
const PEST_VIEW = ["pest", "termite", "mosquito", "rodent"];
const ROWS = [{ lbPer1000: 2, settingLabel: "#8" }, { lbPer1000: 3, settingLabel: "#10" }];

it("offers a product's reviewed uses, else the spreader chart's rates, for lawns", () => {
  expect(usesOf({ useSiteRates: [lawn], spreader: { rows: ROWS } })).toEqual([lawn]);
  expect(usesOf({ useSiteRates: [], spreader: { rows: ROWS } })).toEqual([
    expect.objectContaining({ siteLabel: "2 lb per 1,000 sq ft", serviceLines: ["lawn"], basis: "per_1000", unit: "lb", defaultRate: 2, chart: true }),
    expect.objectContaining({ siteLabel: "3 lb per 1,000 sq ft", defaultRate: 3 }),
  ]);
  expect(usesOf({})).toEqual([]);
});

it("opens the use of the first line it was opened for, and none that is only for another service", () => {
  expect(firstUse([mosquito, pest], PEST_VIEW)).toBe(pest);
  expect(firstUse([mosquito, lawn], PEST_VIEW)).toBe(mosquito);
  expect(firstUse([lawn, anyLine], ["tree_shrub"])).toBe(anyLine);
  expect(firstUse([lawn, pest], ["tree_shrub"])).toBeUndefined();
  expect(firstUse([mosquito, pest], [])).toBe(mosquito);
  expect(fits(mosquito, ["pest"])).toBe(false);
});

it("lists the products of these lines first, then other services', then those with no rate", () => {
  const products = [{ id: 1, useSiteRates: [pest] }, { id: 2 }, { id: 3, useSiteRates: [pest, lawn] }, { id: 4, spreader: { rows: ROWS } }, { id: 5, useSiteRates: [anyLine] }];
  const ids = (lines) => groupProducts(products, lines).map(([title, rows]) => [title, rows.map(({ id }) => id)]);
  expect(ids(["lawn"])).toEqual([["", [3, 4, 5]], ["Other services", [1]], ["No rate on file", [2]]]);
  expect(ids([])).toEqual([["", [1, 3, 4, 5]], ["Other services", []], ["No rate on file", [2]]]);
});

const BASES = [
  ["a rate per gallon", { basis: "per_gallon", unit: "fl oz" }, "gallons", 0.5, "2 fl oz"],
  ["a share of the tank", { basis: "pct_tank_volume", unit: "% v/v" }, "gallons", 0.25, "1.28 fl oz"],
  ["a rate per 1,000 sq ft in water", { basis: "per_1000", unit: "fl oz", carrierGalPer1000: 2 }, "gallons", 1.5, "3 fl oz"],
  ["pounds per 1,000 sq ft in water", { basis: "per_1000", unit: "lb", carrierGalPer1000: 2 }, "gallons", 1, "2 lb"],
  ["a granule per 1,000 sq ft", { basis: "per_1000", unit: "lb" }, "sqft", 3, "0.192 oz"],
  ["a bed rate", { basis: "per_100_bed", unit: "lb" }, "bedSqft", 25, "1 lb"],
  ["a rate per inch of trunk", { basis: "per_dbh_in", unit: "fl oz" }, "dbhIn", 0.5, "2 fl oz"],
  ["a rate per foot of height", { basis: "per_shrub_ft", unit: "fl oz" }, "shrubHeightFt", 0.5, "2 fl oz"],
];
it.each(BASES)("asks for the size of %s and counts with it", (_name, basis, size, rate, formatted) => {
  expect(sizeOf(basis)).toBe(size);
  const ask = (sizes, given = rate, carrier = "2") => mixOf({ product: { name: "P" }, use: basis, rate: given, carrier, sizes });
  expect(ask({ [size]: "4" })).toMatchObject({ formatted });
  expect(ask({ [size]: "" })).toEqual({});
  expect(ask({ [size]: "4" }, "")).toEqual({});
  expect(byWater(basis)).toBe(basis.carrierGalPer1000 > 0);
  if (byWater(basis)) expect(ask({ [size]: "4" }, rate, "")).toEqual({});
});

it("needs no size for something put down as it is, and gives its dose when it has one", () => {
  const blocks = { basis: "direct", unit: "blocks", defaultRate: 2 };
  expect(sizeOf(blocks)).toBe("");
  const dose = (rate, use = blocks) => mixOf({ product: {}, use, rate, carrier: "2", sizes: {} });
  expect(dose("2")).toEqual({ formatted: "2 blocks" });
  expect(dose("1")).toEqual({ formatted: "1 block" });
  expect(dose("")).toEqual({});
  expect(dose("0", { ...blocks, defaultRate: 0 })).toEqual({ formatted: "Ready to use" });
});

it("says the label's limits, and when a rate is outside them", () => {
  const range = { rateMin: 0.75, rateMax: 3 };
  expect(rateLimits(range, 3)).toEqual({ help: "Label 0.75 to 3", error: false });
  expect(rateLimits(range, 3.1).error).toBe("Above the label");
  expect(rateLimits(range, 0.5).error).toBe("Below the label");
  expect(rateLimits(range, 0).error).toBe(false);
  expect(rateLimits({ rateMin: 2, rateMax: 2 }, 2).help).toBe(false);
  expect(rateLimits({ rateMin: 0, rateMax: 0 }, 5)).toEqual({});
});

it("reads the dial within 3 percent of a rate on the chart, and says why there is none", () => {
  expect(dialFor(ROWS, 2.06)).toBe(ROWS[0]);
  expect(dialFor(ROWS, 3)).toBe(ROWS[1]);
  expect(dialFor(ROWS, 2.5)).toBeNull();
  expect(dialFor([], 2)).toBeNull();
  expect(noDial({ noNumber: { reason: "By hand" }, weighTestOnly: { reason: "Weigh" } })).toBe("By hand");
  expect(noDial({ weighTestOnly: { reason: "Weigh" } })).toBe("Weigh");
  expect(noDial(undefined)).toBeUndefined();
});

it("keeps a per-acre product inside its label for the area covered", () => {
  const mites = { defaultRate: 1.18294, perAcre: { min: 236.588, max: 473.176 } };
  expect(acreMix(mites, "4", "")).toEqual({});
  expect(acreMix(mites, "4", "600").formatted).toBe("4.73 mL");
  expect(acreMix(mites, "4", "2000").formatted).toBe("10.86 mL"); // 8 fl oz per acre
  expect(acreMix(mites, "4", "300")).toEqual({ formatted: "3.26 mL", limit: "Most the label allows per acre" }); // 16 fl oz
});

it("gives a label's milliliters as they are", () => {
  const grubs = { basis: "per_1000", unit: "mL", carrierGalPer1000: 2, defaultRate: 10.2 };
  expect(mixOf({ product: {}, use: grubs, rate: "10.2", carrier: "2", sizes: { gallons: "4" } })).toEqual({ formatted: "20.4 mL", coverageSqft: 2000 });
});
