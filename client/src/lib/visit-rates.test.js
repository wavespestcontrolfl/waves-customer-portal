// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { atVisitRate, keepVisitPick, keepVisitRates, missedPicksNote, pickLineFor, settleVisitPicks, visitGallonRate, visitPicks, visitRate, visitRateIn } from "./visit-rates";
import { VISIT_RATES_KEY } from "./visit-rates-key";
import { atMixedRate, gallonsPatch, perGallonOf } from "./spray-gallons";
import { applyPropertySizedPestRows, pestFeetInUse, pestGallonsPatches } from "./fast-complete-dosage";

beforeEach(() => localStorage.clear());
const high = { label: "High", amount: 5.2, unit: "fl oz", per: "gallon" };

it("keeps a pick for its own visit, and a rate only shown never stands over it", () => {
  keepVisitRates("v1", { G: high }, true);
  keepVisitRates("v1", { g: { ...high, amount: 2.6 } }, false);
  expect(visitGallonRate("v1", "g")).toEqual({ amount: 5.2, unit: "fl_oz" });
  expect(visitRate("v2", "g")).toBeNull();
  keepVisitRates("v1", { g: { ...high, amount: 1.3 } }, true);
  expect(visitGallonRate("v1", "g").amount).toBe(1.3);
});

it("drops a visit's rates after two days, and reads nothing from a broken store", () => {
  localStorage.setItem(VISIT_RATES_KEY, JSON.stringify({ v1: { at: Date.now() - 49 * 3600000, rates: { g: high } } }));
  expect(visitRate("v1", "g")).toBeNull();
  keepVisitPick("v1", "pest", "p");
  expect(visitRate("v1", "g")).toBeNull(); // a new pick never brings an old rate back
  const old = Date.now() - 49 * 3600000;
  localStorage.setItem(VISIT_RATES_KEY, JSON.stringify({ v1: { at: old, rates: { g: high } }, "picks:v1": { line: "pest", at: old, picks: ["p"] } }));
  keepVisitRates("v1", { h: high }, true);
  expect([visitRate("v1", "g"), visitPicks("v1", "pest")]).toEqual([null, []]);
  localStorage.setItem(VISIT_RATES_KEY, "{");
  expect(visitRate("v1", "g")).toBeNull();
});

it("a pick, or a finish screen opening, never keeps an old rate going longer", () => {
  const nearly = Date.now() - 47 * 3600000;
  localStorage.setItem(VISIT_RATES_KEY, JSON.stringify({ v9: { at: nearly, rates: { g: high } }, "picks:v9": { line: "pest", at: nearly, picks: ["p"] } }));
  settleVisitPicks("v9", "pest", []);
  expect(JSON.parse(localStorage.getItem(VISIT_RATES_KEY))["picks:v9"]).toEqual({ line: "pest", at: nearly, picks: ["p"], added: ["p"] });
  keepVisitPick("v9", "pest", "q");
  expect(JSON.parse(localStorage.getItem(VISIT_RATES_KEY)).v9.at).toBe(nearly);
});

it("names what was picked in Diagnose and is not on the full form", () => {
  const products = [{ id: "G", name: "Gel" }, { id: "B", name: "Bait" }];
  expect(missedPicksNote("v1", "Quarterly Pest Control", products, [])).toBeNull();
  keepVisitPick("v1", "pest", "G");
  expect(missedPicksNote("v1", "Quarterly Pest Control", products, [{ productId: "B" }])).toBe("Picked in Diagnose and not added yet: Gel.");
  expect(missedPicksNote("v1", "Quarterly Pest Control", products, [{ productId: "G" }])).toBeNull();
  expect(missedPicksNote("v1", "Lawn Care", products, [])).toBeNull(); // the visit is a lawn now
});

it("a visit changed to other work forgets what its old picks put on the sheet", () => {
  keepVisitPick("v1", "pest", "G");
  settleVisitPicks("v1", "pest", []);
  keepVisitPick("v1", "lawn", "L");
  expect(settleVisitPicks("v1", "lawn", ["G"])).toEqual({ picked: ["l"], takenBack: [] });
});

it.each([["Quarterly Pest Control", "pest"], ["Pest & Rodent Control", "pest"], ["Cockroach Control Service", "pest"], ["Wasp Nest Removal", "pest"], ["Bed Bug Treatment", "pest"], ["Rodent Pest Control", null], ["Palmetto Roach Knockdown Service", "pest"], ["Lawn Fungicide Treatment", "lawn"], ["Tree & Shrub Fertilization", "tree_shrub"], ["Rodent Bait Stations", null], ["Termite Bait Station", null], ["Mosquito Treatment", null]])("%s takes Diagnose picks for %s", (service, line) => {
  expect(pickLineFor(service)).toBe(line);
});

it("records the gallons sprayed at the strength on the slider", () => {
  keepVisitRates("v1", { g: high }, true);
  const [row] = atMixedRate([{ productId: "g", name: "Gentrol Complete EC3", dimension: "liquid", amountUnit: "fl_oz", totalAmount: "", rateInput: "2.6", mixRate: "2.6", rateMethod: null, product: { id: "g" } }], "v1");
  const each = perGallonOf(row, "spot_treatment");
  expect(gallonsPatch(row, each, { sprayedGallons: 2 })).toMatchObject({ totalAmount: "10.4", rateInput: "5.2", rateUnitOverride: "fl_oz/gal" });
  expect(row).toMatchObject({ rateInput: "5.2", rateUnitOverride: "fl_oz/gal" });
});

it("sizes the outside tanks at the slider's rate, for the home and for the gallons tapped", () => {
  keepVisitRates("v1", { t: { label: "High", amount: 0.8, unit: "fl_oz", per: "gallon" } }, true);
  const rows = [{ productId: "t", name: "Taurus SC", active: true, amountUnit: "fl_oz" }, { productId: "c", name: "LESCO Crosscheck Plus", active: true, amountUnit: "fl_oz" }];
  const sized = applyPropertySizedPestRows(atMixedRate(rows, "v1"), { shownFeet: 320 });
  expect(sized[0]).toMatchObject({ totalAmount: "0.8", rateInput: "0.8", plannedGallons: 1 });
  expect(sized[1].rateInput).toBe("0.625");
  expect(pestFeetInUse(sized, 320)).toBe(320);
  expect(pestGallonsPatches(sized, "taurus", { sprayedGallons: 2 }).t).toMatchObject({ totalAmount: "1.6", rateInput: "0.8" });
});

it("puts a lawn plan item at the slider's rate, its amount and water too", () => {
  const arena = { productId: "a", ratePer1000: 0.2203, rateUnit: "oz", carrierGalPer1000: 4, amount: 0.4406 };
  expect(atVisitRate(arena, "v1", "a")).toBe(arena);
  keepVisitRates("v1", { a: { label: "High", amount: 0.2938, unit: "oz", per: "1000", carrier: 4 } }, true);
  expect(atVisitRate(arena, "v1", "a")).toMatchObject({ ratePer1000: 0.2938, carrierGalPer1000: 4, amount: 0.588 });
  expect(atVisitRate({ ...arena, rateUnit: "g" }, "v1", "a").ratePer1000).toBe(8.3291);
  expect(atVisitRate({ ...arena, rateUnit: "fl_oz" }, "v1", "a").ratePer1000).toBe(0.2203);
});

it("answers in a finish row's own unit: per gallon, or per 1,000 sq ft with grams and ounces read alike", () => {
  keepVisitRates("v1", { a: { amount: 6.2, unit: "g", per: "1000", carrier: 2 }, g: high }, true);
  expect(visitRateIn("v1", "a", "oz")).toBe(0.2187);
  expect(visitRateIn("v1", "a", "oz/1000sf")).toBe(0.2187);
  expect(visitRateIn("v1", "a", "g/gal")).toBe(3.1);
  expect(visitRateIn("v1", "a", "fl_oz")).toBeNull();
  expect(visitRateIn("v1", "a", "oz/acre")).toBeNull();
  expect(visitRateIn("v1", "g", "fl oz/gal")).toBe(5.2);
  expect(visitRateIn("v1", "g", "fl_oz")).toBeNull();
  expect(visitRateIn("v1", "z", "oz")).toBeNull();
});

it("reads a liquid kept in mL or teaspoons in fl oz", () => {
  keepVisitRates("v1", { x: { amount: 6.8, unit: "mL", per: "1000", carrier: 2 }, b: { amount: 3, unit: "tsp", per: "gallon" } }, true);
  expect(visitRateIn("v1", "x", "fl_oz")).toBe(0.2299);
  expect(visitRateIn("v1", "x", "oz")).toBeNull();
  expect(visitGallonRate("v1", "x")).toEqual({ amount: 0.115, unit: "fl_oz" });
  expect(visitGallonRate("v1", "b")).toEqual({ amount: 0.5, unit: "fl_oz" });
  expect(atVisitRate({ ratePer1000: 0.46, rateUnit: "fl_oz", amount: 0.92 }, "v1", "x")).toMatchObject({ ratePer1000: 0.2299, amount: 0.46 });
});

it("a dry product measured out in teaspoons keeps the label's own weight for the finish screen (DiPel)", async () => {
  const { visitProductRates } = await import("./visit-product-rates");
  const row = { product: "DiPel", productId: "d", perGallon: { amount: 0.08, amountMax: 0.16, unit: "oz" }, smallSprayer: { tsp: 2, tspMax: 4 }, sprayers: ["bg_1_gal"] };
  const [{ steps }] = visitProductRates({ procedure: { mixRates: [row] } }, { id: "d" }, 1);
  expect(steps.map(({ text }) => text)).toEqual(["2 tsp", "3 tsp", "4 tsp"]);
  expect(steps.map(({ each }) => [each.amount, each.unit])).toEqual([[0.08, "oz"], [0.12, "oz"], [0.16, "oz"]]);
});

it("a phone that will not store the change still finishes at the strength just picked", () => {
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  keepVisitRates("v-full", { p: { label: "High", amount: 30, unit: "g", per: "gallon" } }, true);
  expect(visitRate("v-full", "p")).toMatchObject({ amount: 30 });
  full.mockRestore();
  keepVisitRates("v-full", { q: { label: "Low", amount: 1, unit: "g", per: "gallon" } }, true);
  expect(visitRate("v-full", "p")).toMatchObject({ amount: 30 });
});
