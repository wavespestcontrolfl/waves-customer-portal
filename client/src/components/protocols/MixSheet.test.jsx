// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminFetch } from "../../lib/adminFetch";
import { VisitRatesContext } from "../admin/useVisitRate";
import { visitRate } from "../../lib/visit-rates";
import { ProductWarningsProvider } from "../ProductWarnings";
import { grassNotes } from "../../../../server/config/grass-notes";
import MixSheet from "./MixSheet";

vi.mock("../../lib/adminFetch", () => ({ adminFetch: vi.fn() }));
vi.mock("../ProductPhoto", () => ({ ProductPhotoById: () => null }));

const RULES = { spreader: "LESCO rotary", firstUseRule: "Weigh test first.", handheldRule: "The handheld has its own dial." };
const rate = (site, siteLabel, line, more) => ({ site, siteLabel, serviceLines: [line], basis: "per_gallon", unit: "fl oz", rateMin: 0.5, rateMax: 1, defaultRate: 0.5, ...more });
const PRODUCTS = [
  { id: "a", name: "Spray A", labelUrl: "https://labels.test/a", burnOrSiteWarning: "Keep off when hot.", compatibilityNotes: "Needs a surfactant.", useSiteRates: [
    rate("m", "Mosquito leaves", "mosquito"), rate("p", "Outside band", "pest", { note: "Stay 25 ft from water." }),
    rate("l", "Lawn insects", "lawn", { basis: "per_1000", carrierGalPer1000: 4 }),
  ] },
  { id: "b", name: "Granule B", labelVerified: false, spreader: { ...RULES, rows: [{ lbPer1000: 2, settingLabel: "#8", basisLabel: "Label number" }, { lbPer1000: 3, settingLabel: "#10", basisLabel: "Math estimate", note: "Runs lean" }] },
    netBagWeightLb: 50, useSiteRates: [rate("g", "Lawn", "lawn", { basis: "per_1000", unit: "lb", rateMin: 2, rateMax: 4, defaultRate: 2 })] },
  { id: "c", name: "Chart C", spreader: { ...RULES, rows: [{ lbPer1000: 2, settingLabel: "#8", basisLabel: "Math estimate" }, { lbPer1000: 4, settingLabel: "#11", basisLabel: "Math estimate" }] }, useSiteRates: [] },
  { id: "d", name: "Bait D", spreader: { ...RULES, rows: [], noNumber: { reason: "Put down by hand." } }, useSiteRates: [rate("h", "Lawn", "lawn", { basis: "per_1000", unit: "lb" })] },
  { id: "e", name: "Drench E", useSiteRates: [rate("t", "Tree drench", "tree_shrub", { basis: "per_dbh_in" })] },
  { id: "k", name: "Block K", useSiteRates: [rate("m", "Mouse station", "pest", { basis: "direct", unit: "blocks", rateMin: 1, rateMax: 2, defaultRate: 1, note: "1 block a station." })] },
  { id: "f", name: "Foam F", useSiteRates: [rate("r", "Voids", "termite", { basis: "direct", defaultRate: 0, rateMin: 0, rateMax: 0 })] },
  { id: "n", name: "New N", rateNote: "Label not checked yet.", useSiteRates: [], spreader: { ...RULES, rows: [], weighTestOnly: { reason: "No dial on the bag." } } },
  { id: "s", name: "Yard sign", category: "supplies", useSiteRates: [] },
];
const PLAN = {
  walesOrder: [{ step: 1, code: "W", label: "Water first." }, { step: 2, code: "E", label: "Oils last." }],
  rinsateRules: ["Spray it out on the border."],
  stopServiceLines: { "row:two": "mosquito" },
  calculators: { bedGranularProducts: { x: { name: "Bed food", ratePer100Sqft: 0.75, note: "0.75 lb per 100 sq ft." }, y: { name: "Bed weeds", ratePer1000Min: 2, ratePer1000Max: 4, note: "By area." } }, soilDrenchProducts: { z: { name: "Drench Z", note: "By height." } } },
};
const RULES_ON_FILE = [
  { id: "r1", productAId: "a", productAName: "Spray A", productBId: "k", productBName: "Block K", groupLabel: null, verdict: "caution", reason: "Approved mix.", jarTestRequired: true },
  { id: "r2", productAId: "a", productAName: "Spray A", productBId: null, productBName: null, groupLabel: "Fertilizer", verdict: "never", reason: "No fertilizer with A.", jarTestRequired: false },
];
const reply = (body, ok = true) => ({ ok, json: async () => body });
let answers;
beforeEach(() => {
  window.localStorage.clear();
  answers = { "/tech/knowledge/reference?section=products": async () => reply({ products: PRODUCTS }), "/tech/mix-plan": async () => reply(PLAN), "/admin/product-mix-rules": async () => reply({ rules: RULES_ON_FILE }), "/tech/sos/field-flag": async () => reply({ ok: true }) };
  adminFetch.mockReset().mockImplementation((path) => answers[path]());
});
afterEach(cleanup);

const open = async (lines, visit) => { render(<MixSheet lines={lines} visit={visit} onClose={vi.fn()} />); await screen.findByRole("searchbox", { name: "Product" }); await screen.findByRole("region", { name: "Guides" }); };
const select = (name) => screen.getByRole("combobox", { name });
const search = () => screen.getByRole("searchbox", { name: "Product" });
const listed = () => screen.queryAllByRole("list").flatMap((list) => within(list).queryAllByRole("button")).map((row) => row.textContent);
// A product is searched for; everything else is picked from its own list.
const pickProduct = (text) => { fireEvent.change(search(), { target: { value: "" } }); fireEvent.change(search(), { target: { value: text } }); fireEvent.click(screen.getByRole("button", { name: text })); };
const choose = (name, text) => (name === "Product" ? pickProduct(text) : fireEvent.change(select(name), { target: { value: within(select(name)).getByRole("option", { name: text }).value } }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const card = (name) => screen.getByRole("region", { name });
const rows = (name) => within(card(name)).getAllByRole("listitem").map((row) => row.textContent);
const amount = () => screen.getByRole("status").textContent;

it("starts with no product, finds one by part of its name, this service's first, and leaves the yard signs out", async () => {
  await open(["lawn"]);
  expect(search()).toHaveValue("");
  expect(screen.queryByRole("region", { name: "Add to tank" })).toBeNull();
  const names = PRODUCTS.map(({ name }) => name);
  const found = (text) => { fireEvent.change(search(), { target: { value: text } }); return listed().filter((name) => names.includes(name)); };
  expect(found("gra")).toEqual(["Granule B"]);
  expect(found("yard")).toEqual([]);
  expect(screen.getByText("No product by that name.")).toBeVisible();
});

it("opens a visit's own rates, and any when the visit is not on today's list", async () => {
  await open(undefined, "row:two");
  choose("Product", "Spray A");
  expect(within(select("Use")).getByRole("option", { selected: true })).toHaveTextContent("Mosquito leaves");
  choose("Product", "Drench E");
  expect(rows("Rate")[0]).toBe("No rate on file for this service. Check the label.");
  cleanup();
  await open(undefined, "row:other");
  choose("Product", "Drench E");
  expect(screen.getByLabelText("Trunk (inches)")).toBeVisible();
});

const onVisit = (props) => <VisitRatesContext.Provider value="v1"><MixSheet lines={["lawn"]} onClose={vi.fn()} {...props} /></VisitRatesContext.Provider>;
const yearAsks = () => adminFetch.mock.calls.map(([path]) => path).filter((path) => path.startsWith("/admin/schedule/v1/year-use"));

it("says how much of the year this property has used, at the rate picked, and keeps the amount", async () => {
  const words = (rate) => (Number(rate) > 0.8 ? { text: "65% of the yearly amount used", alert: "One more goes over the yearly limit.", details: [] } : { text: "65% of the yearly amount used", alert: null, details: [] });
  adminFetch.mockImplementation((path) => (path.includes("/year-use?") ? Promise.resolve(reply({ yearUse: words(new URLSearchParams(path.split("?")[1]).get("rate")) })) : answers[path]()));
  render(onVisit());
  await screen.findByRole("searchbox", { name: "Product" });
  choose("Product", "Spray A");
  expect(await screen.findByText("65% of the yearly amount used")).not.toHaveClass("text-alert-fg");
  expect(yearAsks()).toEqual(["/admin/schedule/v1/year-use?productId=a&rate=0.5&unit=fl+oz"]);
  fireEvent.click(screen.getByRole("button", { name: /^Rate/ }));
  type("Rate", "1");
  expect(await screen.findByText("65% of the yearly amount used. One more goes over the yearly limit.")).toHaveClass("text-alert-fg");
  expect(amount()).toBe("1 fl oz");
  expect(yearAsks()).toHaveLength(2);
});

it("says so when the year could not be read, and nothing off a visit or with no limit on file", async () => {
  adminFetch.mockImplementation((path) => (path.includes("/year-use?") ? Promise.resolve(reply({}, false)) : answers[path]()));
  render(onVisit());
  await screen.findByRole("searchbox", { name: "Product" });
  choose("Product", "Spray A");
  expect(await screen.findByText("Yearly limit could not be checked.")).toHaveClass("text-alert-fg");
  expect(amount()).toBe("0.5 fl oz");
  cleanup();
  adminFetch.mockClear().mockImplementation((path) => (path.includes("/year-use?") ? Promise.resolve(reply({ yearUse: null })) : answers[path]()));
  render(onVisit());
  await screen.findByRole("searchbox", { name: "Product" });
  choose("Product", "Spray A");
  await waitFor(() => expect(yearAsks()).toHaveLength(1));
  expect(screen.queryByText(/early/)).toBeNull();
  cleanup();
  adminFetch.mockClear();
  await open(["lawn"]);
  choose("Product", "Spray A");
  await new Promise((done) => { setTimeout(done, 300); });
  expect(yearAsks()).toEqual([]);
});

it("gives the amount for the sprayer, and for the water added on a top-off", async () => {
  await open(["pest", "mosquito"]);
  choose("Product", "Spray A");
  // The first line's use opens, though the mosquito one comes first in the catalog.
  expect(within(select("Use")).getByRole("option", { selected: true })).toHaveTextContent("Outside band");
  expect(select("Sprayer")).toHaveDisplayValue("4 gallon backpack");
  expect(rows("Add to tank")).toEqual(["Spray A2 fl oz", "RateLabel 0.5 to 10.5 fl oz per gallon", "LabelNo SDS on file"]);
  expect(rows("Safety")).toEqual(["Keep off when hot.", "Needs a surfactant.", "Stay 25 ft from water."]);
  choose("Sprayer", "110 gallon rig");
  expect(amount()).toBe("55 fl oz");
  choose("Sprayer", "Other amount");
  expect(screen.getByLabelText("Gallons")).toHaveValue(110);
  expect(screen.getByLabelText("Gallons")).toHaveAccessibleDescription("To top off a tank, only the water you add");
  type("Gallons", "30");
  expect(amount()).toBe("15 fl oz");
  type("Gallons", "");
  expect(amount()).toBe("");
});

it("keeps the rate open while it is edited or outside the label", async () => {
  await open(["lawn"]);
  choose("Product", "Spray A");
  expect(rows("Add to tank")).toContain("CoversAt 4 gal per 1,000 sq ft1,000 sq ft");
  const row = screen.getByRole("button", { name: /^Rate/ });
  expect(row).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(row);
  type("Rate", "2");
  expect(screen.getByRole("alert")).toHaveTextContent("Above the label");
  expect(amount()).toBe("2 fl oz");
  fireEvent.click(row);
  expect(row).toHaveAttribute("aria-expanded", "true");
  type("Rate", "");
  expect(screen.getByLabelText("Rate")).toBeVisible();
  type("Rate", "1");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByLabelText("Rate")).toBeVisible();
  type("Gallons per 1,000 sq ft", "2");
  expect(screen.getByRole("alert")).toHaveTextContent("Label at least 4");
  expect(rows("Add to tank").at(-2)).toBe("CoversAt 2 gal per 1,000 sq ft2,000 sq ft");
  // Another use starts from its own rate.
  choose("Use", "Outside band");
  expect(screen.getByRole("button", { name: /^Rate/ })).toHaveTextContent("0.5 fl oz per gallon");
});

it("asks for an area, not a lawn, for a dust that goes in cracks", async () => {
  const dust = { id: "w", name: "Dust W", useSiteRates: [rate("v", "Attic", "pest", { basis: "per_1000", unit: "lb", rateMin: 1, rateMax: 1, defaultRate: 1 })] };
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: [dust] });
  await open(["pest"]);
  choose("Product", "Dust W");
  type("Area (sq ft)", "2000");
  expect(amount()).toBe("2 lb");
  expect(screen.queryByLabelText("Lawn (sq ft)")).toBeNull();
});

it("counts bags for a lawn and reads the spreader's dial for the rate", async () => {
  await open(["lawn"]);
  choose("Product", "Granule B");
  expect(screen.queryByRole("combobox", { name: "Sprayer" })).toBeNull();
  expect(amount()).toBe("");
  type("Lawn (sq ft)", "30000");
  expect(rows("Spread")).toEqual(["Granule B60 lb", "Dial8", "Weigh test", "Hand spreader", "50 lb bags40 lb left over2", "RateLabel 2 to 42 lb per 1,000 sq ft", "No label on fileNo SDS on file"]);
  expect(rows("Safety")).toEqual(["Label not verified. Check the rate on the container before mixing."]);
  fireEvent.click(screen.getByRole("button", { name: /^Rate/ }));
  type("Rate", "2.5");
  expect(rows("Spread")[1]).toMatch(/^Dial.*Weigh test$/); // no number at this rate
  fireEvent.click(screen.getByRole("button", { name: "Hand spreader" }));
  expect(screen.getByText("The handheld has its own dial.")).toBeVisible();
  // The lawn stays for the next product, which has only the chart's own rates.
  choose("Product", "Chart C");
  expect(screen.getByLabelText("Lawn (sq ft)")).toHaveValue(30000);
  expect(screen.queryByRole("button", { name: /^Rate/ })).toBeNull();
  choose("Use", "4 lb per 1,000 sq ft");
  expect(amount()).toBe("120 lb");
  expect(rows("Spread")).toContain("Dial11");
});

it("leaves the spreader's rules out for a bait put down by hand", async () => {
  await open(["lawn"]);
  choose("Product", "Bait D");
  expect(rows("Spread")[1]).toContain("Put down by hand.");
  expect(screen.queryByRole("region", { name: "Safety" })).toBeNull();
});

it("shows another service's rate only once it is picked", async () => {
  await open(["lawn"]);
  choose("Product", "Drench E");
  expect(rows("Rate")[0]).toBe("No rate on file for this service. Check the label.");
  expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
  choose("Use", "Tree drench");
  type("Trunk (inches)", "10");
  expect(amount()).toBe("5 fl oz");
  expect(rows("Safety")).toEqual(["This rate is for another service."]);
  choose("Product", "Foam F");
  choose("Use", "Voids");
  expect(rows("Use")).toEqual(["Foam FReady to use", "No label on fileNo SDS on file"]);
});

it("gives the dose of something put down as it is, with the label's limits", async () => {
  await open(["pest"]);
  choose("Product", "Block K");
  expect(rows("Use")).toEqual(["Block K1 block", "RateLabel 1 to 21 block", "No label on fileNo SDS on file"]);
  fireEvent.click(screen.getByRole("button", { name: /^Rate/ }));
  type("Rate", "2");
  expect(amount()).toBe("2 blocks");
  expect(screen.getByLabelText("Rate")).toBeVisible();
  type("Rate", "3");
  expect(screen.getByRole("alert")).toHaveTextContent("Above the label");
});

it("lists the rules on file for a product, the strictest first", async () => {
  await open([]);
  choose("Product", "Spray A");
  expect(rows("Mix with").slice(1)).toEqual(["FertilizerNeverNo fertilizer with A.", "Block KCautionApproved mix.Jar test first."]);
  expect(within(card("Mix with")).getByText("Never")).toHaveClass("text-alert-fg");
  choose("Product", "Block K");
  expect(rows("Mix with").slice(1)).toEqual(["Spray ACautionApproved mix.Jar test first."]);
  choose("Product", "New N"); // no rate on file, and no rule
  expect(rows("Mix with")).toHaveLength(1);
});

const pair = (a, b, verdict, reason, more) => ({ productAId: a, productBId: b, productBName: PRODUCTS.find(({ id }) => id === b).name, verdict, reason, jarTestRequired: false, entries: [], ...more });
const checked = (ids, ...pairs) => { answers[`/admin/product-mix-rules/check?productIds=${ids}`] = async () => reply({ pairs }); };

it("answers for every pair in the tank, and takes a product off with its ×", async () => {
  checked("k,a", pair("k", "a", "caution", "Approved mix.", { jarTestRequired: true, entries: [
    { reason: "Approved mix." },
    { reason: "Spray A label note: Needs a surfactant.", field: "compatibility_notes", productId: "a" }, // Safety says it above
    { reason: "Block K label note: Keep it dry.", field: "compatibility_notes", productId: "k" },
  ] }));
  checked("b,a,k", pair("b", "a", "never", "No fertilizer with A.", { entries: [{ reason: "No fertilizer with A." }, { reason: "Another no." }] }),
    pair("b", "k", "unknown", "No rule on file. Read both labels; jar test first."), pair("a", "k", "caution", "Approved mix."));
  checked("b,a", pair("b", "a", "never", "No fertilizer with A."));
  await open([]);
  choose("Product", "Spray A");
  choose("Mix with", "Block K");
  expect(rows("Mix with").slice(1)).toEqual(["Block KChecking"]);
  await waitFor(() => expect(rows("Mix with").slice(1)).toEqual(["Block KCautionApproved mix.Block K label note: Keep it dry.Jar test first."]));
  expect(within(select("Mix with")).getAllByRole("option").map((option) => option.textContent)).not.toEqual(expect.arrayContaining(["Spray A"]));
  choose("Mix with", "Granule B");
  await waitFor(() => expect(rows("Mix with").at(-1)).toBe("Granule BNeverSpray A: Never. No fertilizer with A.Block K: No rule. Read both labels; jar test first."));
  fireEvent.click(screen.getByRole("button", { name: "Remove Block K" }));
  await waitFor(() => expect(rows("Mix with").slice(1)).toEqual(["Granule BNeverNo fertilizer with A."]));
  fireEvent.click(screen.getByRole("button", { name: "Remove Granule B" }));
  expect(rows("Mix with")).toHaveLength(3); // the rules on file are back
});

it("never calls a mix safe when it could not check it", async () => {
  answers["/admin/product-mix-rules/check?productIds=k,a"] = async () => reply({}, false);
  await open([]);
  choose("Product", "Spray A");
  choose("Mix with", "Block K");
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not check. Read both labels and jar test before mixing.");
  expect(rows("Mix with")[1]).not.toMatch(/Yes|Caution/);
  checked("k,a", pair("k", "a", "ok", "Card mix."));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(rows("Mix with").slice(1)).toEqual(["Block KYesCard mix."]));
});

it("holds five products at most", async () => {
  checked("k,a"); checked("b,a,k"); checked("c,a,k,b"); checked("d,a,k,b,c");
  await open([]);
  choose("Product", "Spray A");
  ["Block K", "Granule B", "Chart C", "Bait D"].forEach((name) => choose("Mix with", name));
  expect(screen.queryByRole("combobox", { name: "Mix with" })).toBeNull();
  await waitFor(() => expect(screen.queryByText("Checking")).toBeNull());
});

it("sends the office a product that has no rate", async () => {
  await open([]);
  choose("Product", "New N");
  expect(rows("Rate").slice(0, 2)).toEqual(["Label not checked yet.", "No dial on the bag."]);
  answers["/tech/sos/field-flag"] = async () => reply({}, false);
  fireEvent.click(screen.getByRole("button", { name: "Report" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not send it.");
  answers["/tech/sos/field-flag"] = async () => reply({ ok: true });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Sent to the office.")).toBeVisible();
  expect(adminFetch).toHaveBeenLastCalledWith("/tech/sos/field-flag", { method: "POST", body: { kind: "missing_rate", note: "New N" } });
  expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
});

it("opens one guide at a time, and the plant ones where plants are treated", async () => {
  await open(["tree_shrub"]);
  expect(within(card("Guides")).getAllByRole("button").map((button) => button.firstChild.firstChild.textContent)).toEqual(["Mixing order", "Jar test", "Leftover mix", "Palms and beds", "Soil drench"]);
  fireEvent.click(screen.getByRole("button", { name: /^Mixing order/ }));
  expect(within(card("Guides")).getByText("Water first.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /^Leftover mix/ }));
  expect(within(card("Guides")).queryByText("Water first.")).toBeNull();
  expect(within(card("Guides")).getByText("Under 10 gallons left in the 110 gallon rig: spray it out before topping off.")).toBeVisible();
  expect(within(card("Guides")).getByText(/^FlowZone #1 is for turf herbicides only\. Plain water rinse will not clear/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Jar test" }));
  expect(within(card("Guides")).getByText("A jar test proves physical mixing only, not plant safety or label legality.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Palms and beds" }));
  type("Palm canopy (ft)", "12");
  type("Beds (sq ft)", "400");
  const amounts = within(card("Guides")).getAllByRole("listitem").map((row) => row.textContent);
  expect(amounts).toEqual(expect.arrayContaining(["Palm8-0-12, or 0-0-16 in the summer blackout1.3 lb", "Bed food0.75 lb per 100 sq ft.3 lb", "Bed weedsBy area.0.8 to 1.6 lb"]));
  fireEvent.click(screen.getByRole("button", { name: /^Soil drench/ }));
  expect(within(card("Guides")).getByText("Drench Z: By height.")).toBeVisible();
  cleanup();
  await open(["lawn"]);
  expect(screen.queryByRole("button", { name: "Palms and beds" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Soil drench/ })).toBeNull();
});

it("mixes from the device's own copy without signal, and says so once", async () => {
  await open([]);
  cleanup();
  const lost = async () => { throw new TypeError("Failed to fetch"); };
  answers["/tech/knowledge/reference?section=products"] = lost;
  answers["/admin/product-mix-rules"] = lost;
  answers["/tech/mix-plan"] = lost;
  await open([]);
  expect(await screen.findByRole("alert")).toHaveTextContent("Not up to date.");
  choose("Product", "Spray A");
  expect(amount()).toBe("2 fl oz");
  expect(rows("Mix with")).toHaveLength(3);
  // The rate has changed since: the old one goes, and the tank stays.
  choose("Sprayer", "100 gallon rig");
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: PRODUCTS.map((product) => (product.id === "a"
    ? { ...product, useSiteRates: product.useSiteRates.map((use) => ({ ...use, defaultRate: 0.8 })) } : product)) });
  answers["/admin/product-mix-rules"] = async () => reply({ rules: RULES_ON_FILE });
  answers["/tech/mix-plan"] = async () => reply(PLAN);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(amount()).toBe("80 fl oz"));
  expect(screen.queryByRole("alert")).toBeNull();
  cleanup();
  answers["/tech/knowledge/reference?section=products"] = lost;
  answers["/tech/mix-plan"] = lost;
  window.localStorage.clear();
  render(<MixSheet onClose={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load everything.");
  expect(screen.queryByRole("combobox")).toBeNull();
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: PRODUCTS });
  answers["/tech/mix-plan"] = async () => reply(PLAN);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("searchbox", { name: "Product" })).toBeVisible();
  expect(await screen.findByRole("region", { name: "Guides" })).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("records the water typed on a visit with the rate, and opens with both again", async () => {
  const { unmount } = render(onVisit());
  await screen.findByRole("region", { name: "Guides" });
  choose("Product", "Spray A");
  expect(visitRate("v1", "a")).toMatchObject({ amount: 0.5, carrier: 4 });
  fireEvent.click(screen.getByRole("button", { name: /^Rate/ }));
  type("Gallons per 1,000 sq ft", "5");
  expect(visitRate("v1", "a")).toMatchObject({ amount: 0.5, carrier: 5 });
  type("Rate", "1");
  expect(visitRate("v1", "a")).toMatchObject({ amount: 1, carrier: 5 });
  unmount();
  render(onVisit());
  await screen.findByRole("region", { name: "Guides" });
  choose("Product", "Spray A");
  expect(rows("Add to tank")).toContain("CoversAt 5 gal per 1,000 sq ft800 sq ft");
  expect(visitRate("v1", "a")).toMatchObject({ amount: 1, carrier: 5 });
});

it.each([[["tree_shrub"]], [[]], [["lawn"]]])("offers no truck tank on shrubs, and forgets one picked for another product (%j)", async (lines) => {
  const leaf = { id: "u", name: "Leaf U", useSiteRates: [rate("t", "Shrub leaves", "tree_shrub", { basis: "per_1000", defaultRate: 1, carrierGalPer1000: 4 })] };
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: [PRODUCTS[0], leaf] });
  await open(lines);
  if (lines[0] !== "tree_shrub") { choose("Product", "Spray A"); choose("Sprayer", "110 gallon rig"); }
  choose("Product", "Leaf U");
  if (lines[0] === "lawn") choose("Use", "Shrub leaves");
  expect(within(select("Sprayer")).getAllByRole("option").map(({ value }) => value)).toEqual(["1", "4", "other"]);
  expect(select("Sprayer")).toHaveDisplayValue("4 gallon backpack");
  expect(amount()).toBe("1 fl oz");
  choose("Sprayer", "Other amount");
  expect(amount()).toBe("1 fl oz");
  expect(Boolean(screen.queryByText("This rate is for another service."))).toBe(lines[0] === "lawn");
});

it("names the one sprayer a product goes in", async () => {
  const gentrol = { id: "q", name: "Gentrol Q", useSiteRates: [rate("r", "Cracks", "pest", { sprayer: "1" })] };
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: [...PRODUCTS, gentrol] });
  await open(["pest"]);
  choose("Product", "Gentrol Q");
  expect(rows("Add to 1 gallon B&G")[0]).toBe("Gentrol Q0.5 fl oz");
});

it("finds a fertilizer by its grade and a product by an ingredient with a comma", async () => {
  const more = [{ ...PRODUCTS[0], id: "k", name: "LESCO 0-0-18 Bio KMAG" }, { ...PRODUCTS[0], id: "d", name: "Broadleaf D", activeIngredient: "2,4-D, dicamba" }];
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: [...PRODUCTS, ...more] });
  await open(["lawn"]);
  for (const [text, name] of [["0-0-18", more[0].name], ["kmag", more[0].name], ["2,4-d", more[1].name]]) {
    fireEvent.change(search(), { target: { value: text } });
    expect(screen.getByRole("button", { name })).toBeVisible();
  }
});

it("says what to measure a tank amount with", async () => {
  const taurus = { id: "t", name: "Taurus SC", useSiteRates: [rate("p", "Outside band", "pest", { defaultRate: 0.4 })] };
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: [taurus] });
  await open(["pest"]);
  choose("Product", "Taurus SC");
  expect(rows("Add to tank")[0]).toBe("Taurus SCMeasure with: Tip-to-pour bottle1.6 fl oz");
});

it.each([["Celsius WG", "bahia", true], ["Blindside Herbicide", "bahia", true], ["Atrazine 4L", "bahia", false], ["Celsius WG", "st_augustine", false]])("with product warnings off, %s on a %s lawn says to stay off Bahia: %s", async (name, grassType, says) => {
  answers["/tech/knowledge/reference?section=products"] = async () => reply({ products: [{ ...PRODUCTS[0], name, grassNotes: grassNotes(name) }] });
  render(<ProductWarningsProvider value={false}>{onVisit({ lawnGrass: { grassType, lawnSqft: 5000 } })}</ProductWarningsProvider>);
  await screen.findByRole("searchbox", { name: "Product" });
  choose("Product", name);
  expect(!!screen.queryByText("Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.")).toBe(says);
});
