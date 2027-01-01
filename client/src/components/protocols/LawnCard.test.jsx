// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { keepVisitRates } from "../../lib/visit-rates";
import { VisitRatesContext } from "../admin/useVisitRate";
import LawnCard from "./LawnCard";

afterEach(() => { cleanup(); localStorage.clear(); });
const piece = (name, steps) => ({ name, photo: null, steps });
const GEAR = Object.fromEntries(["weed_backpack", "bg_sprayer", "flowzone_battery", "gloves", "safety_glasses", "sprinkler_gauges"].map((key) => [key, piece(key)]));
const use = (product, more) => ({ product, when: null, rate: null, held: false, how: [], stop: [], tell: [], ...more });
const WEEDS = { alone: false, how: ["In the morning"], blindside: { name: "Blindside Herbicide", rate: { low: 0.149, unit: "oz", gal: 2 } },
  mix: [{ name: "Celsius WG", rate: { low: 0.085, unit: "oz", gal: 2 } }, { name: "Certainty Turf Herbicide", rate: { low: 0.028, unit: "oz", gal: 2 } }, { name: "LESCO 90/10 Nonionic Surfactant", rate: { percent: 0.25 } }] };
const NUTRA = "LESCO Nutra-TECH T&O Micronutrient Package";
const JAN = { ways: ["Spray"], whole: [{ way: "Spray", name: NUTRA, rate: { low: 6, unit: "fl oz", gal: 2 }, stains: true }], weeds: WEEDS, seen: { "Large patch": "Back, on file" }, nextDay: "2027-02-09", pictures: {},
  gear: { ...GEAR, lawn_rig: piece("Udor pump", [{ title: "Start", lines: ["Open the choke"], ordered: true }]), lawn_gun_tip: piece("Tip") },
  spots: [{ see: "Large patch", look: "Brown patches", uses: [use("Velista", { held: true, when: "Next visit" })] },
    { see: "Red, sticky blades", note: "Mealybug", look: "Red, sticky blades", uses: [use("Zylam Insecticide", { rate: { low: 1.8, unit: "fl oz", gal: 2 }, stop: ["Soaked ground"] })] }] };
const planned = { name: NUTRA, planned: { amount: 30, unit: "fl oz" }, lawnDose: { waterGal: 10, sqft: 5000 } };
const show = (card = JAN, props = {}) => render(<LawnCard card={card} {...props} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const card = (title) => within(screen.getByRole("region", { name: title }));

it("lists what to bring, and the pump opens how to run it", () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: /Udor pump/ }));
  expect(screen.getByText("Open the choke")).toBeInTheDocument();
});

it("on a stop says this lawn's amount and what a full tank takes; in the library the program's rate", () => {
  show(JAN, { products: [planned], lawnSqft: 5000 });
  tab("Spray");
  expect(card("This lawn").getByText("30 fl oz")).toBeInTheDocument();
  expect(card("This lawn").getByText("10 gal")).toBeInTheDocument();
  expect(card("Full tank").getByText("2 gal + 74 fl oz")).toBeInTheDocument();
  expect(card("Keep off").getByText("It stains")).toBeInTheDocument();
  cleanup();
  show();
  tab("Spray");
  expect(card("Rate").getByText("6 fl oz per 1,000 sq ft")).toBeInTheDocument();
  expect(card("Full tank").getByText("2 gal + 74 fl oz")).toBeInTheDocument();
});

it("gives no amount for a product the plan holds today or has no amount for", () => {
  show(JAN, { products: [{ ...planned, lawnDose: { ...planned.lawnDose, skip: "Fixture reason" } }] });
  tab("Spray");
  expect(card("This lawn").getByText("Not today")).toBeInTheDocument();
  expect(screen.queryByText("30 fl oz")).not.toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Full tank" })).not.toBeInTheDocument();
  cleanup();
  show(JAN, { products: [{ ...planned, planned: null }] });
  tab("Spray");
  expect(screen.queryByRole("region", { name: "Full tank" })).not.toBeInTheDocument();
});

it("spreads at the dial, and asks for a weigh test until it is tested", () => {
  const spread = { ...JAN, ways: ["Spread"], gear: { ...GEAR, push_spreader: piece("LESCO spreader") }, whole: [{ way: "Spread", name: "LESCO 24-0-11", rate: { low: 2.1, unit: "lb" }, dial: { setting: 8, basis: "math_estimate" } }] };
  show(spread);
  tab("Spread");
  expect(card("Rate").getByText("2.1 lb per 1,000 sq ft")).toBeInTheDocument();
  expect(card("Rate").getByText("8")).toBeInTheDocument();
  expect(card("Rate").getByText("Weigh test at first use")).toBeInTheDocument();
});

it("mixes weeds for 4 gallons, with Celsius in ounces for its cup", () => {
  show();
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name: /^Weeds/ }));
  const mix = card("FlowZone #1, 4 gal, 2,000 sq ft");
  for (const amount of ["0.17 oz", "1.6 g", "Celsius cup"]) expect(mix.getByText(amount)).toBeInTheDocument();
  // Certainty's own measure is not Sertay's.
  expect(mix.queryByText("Certainty measure")).not.toBeInTheDocument();
  expect(card("Celsius used up this year").getByText("8.4 g")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("region", { name: "Check these first" })).toBeInTheDocument();
});

it("sets Certainty apart from the weed mix, at the same tank, with the weeds it is for", () => {
  const when = "Only if you see sedge, kyllinga or crowfootgrass";
  const mix = WEEDS.mix.map((each) => (each.name === "Certainty Turf Herbicide" ? { ...each, addOn: true, when } : each));
  show({ ...JAN, ways: [], whole: [], spots: [], seen: {}, weeds: { ...WEEDS, mix } });
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name: /Weeds/ }));
  expect(card("FlowZone #1, 4 gal, 2,000 sq ft").getAllByRole("listitem")).toHaveLength(2);
  expect(card("Add-on, same tank").getByText(/Certainty/)).toBeInTheDocument();
  expect(card("Add-on, same tank").getByText(new RegExp(when))).toBeInTheDocument();
});

it("mixes a one-time weed visit for the whole lawn from the truck, and for the backpack under Spots", () => {
  const card110 = { ...JAN, ways: ["Spray"], whole: [], spots: [], seen: {}, weeds: { ...WEEDS, onLawn: true } };
  show(card110, { products: [], lawnSqft: 4800 });
  tab("Spray");
  expect(card("This lawn").getByText("0.408 oz")).toBeInTheDocument();
  expect(card("This lawn").getByText("9.6 gal")).toBeInTheDocument();
  expect(card("Full tank").getByText("4.68 oz")).toBeInTheDocument();
  expect(card("Do not spray").getByText("Rain in the next 24 hours")).toBeInTheDocument();
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name: /Weeds/ }));
  expect(card("FlowZone #1, 4 gal, 2,000 sq ft").getByText("0.17 oz")).toBeInTheDocument();
  cleanup();
  show(card110, { products: [] });
  tab("Spray");
  expect(screen.getByText("No lawn size on file")).toBeInTheDocument();
});

it("has no Spots step or spot sprayers on a one-time feeding", () => {
  show({ ...JAN, weeds: null, spots: [], gear: { gloves: GEAR.gloves } });
  expect(screen.getAllByRole("tab").map((each) => each.textContent)).toEqual(["Bring", "Check", "Spray", "Finish"]);
  expect(screen.queryByRole("region", { name: "Spots" })).toBeNull();
});

it("puts what is on file first, gives a spot its 1 gallon amount, and keeps a held amount off", () => {
  show(JAN, { products: [{ name: "Velista", lawnDose: { rate: { ratePer1000: 0.5, unit: "oz", galPer1000: 2 } } }] });
  tab("Spots");
  fireEvent.click(card("Check these first").getByRole("button", { name: /Large patch/ }));
  expect(card("Next visit").getByText("Velista")).toBeInTheDocument();
  expect(screen.queryByText(/\d g/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(card("Anything else?").getByRole("button", { name: /Red, sticky blades/ }));
  expect(card("1 gal, 500 sq ft").getByText("0.9 fl oz")).toBeInTheDocument();
  expect(card("Do not use").getByText("Soaked ground")).toBeInTheDocument();
});

it("rounds half of a top rate down", () => {
  show({ ...JAN, seen: {}, spots: [{ see: "Root rot", look: "Soaked areas", uses: [use("Artavia 2 SC (Azoxy)", { rate: { low: 0.77, unit: "fl oz", gal: 2 } })] }] });
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name: /Root rot/ }));
  expect(card("1 gal, 500 sq ft").getByText("0.38 fl oz")).toBeInTheDocument();
});

it("takes a spot's rate from the stop when the program's line has none", () => {
  const spots = [{ see: "Chinch bugs", look: "Damage at sunny edges", uses: [use("LESCO Crosscheck Plus")] }];
  show({ ...JAN, seen: {}, spots, chinch: { steps: ["Part the grass"], photos: [], bigEyed: [] } }, { products: [{ name: "LESCO Crosscheck Plus", lawnDose: { rate: { ratePer1000: 1, unit: "fl oz", galPer1000: 2 } } }] });
  expect(card("Site").getByText("Plain water")).toBeInTheDocument();
  tab("Check");
  expect(card("Chinch bug check").getByText("Part the grass")).toBeInTheDocument();
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name: /Chinch bugs/ }));
  expect(card("1 gal, 500 sq ft").getByText(/0\.5 fl oz|3 tsp/)).toBeInTheDocument();
});

it("has no spray step in July, and Nothing goes to Finish with the day of the next visit", () => {
  show({ ...JAN, ways: [], whole: [] });
  expect(screen.getAllByRole("tab").map(({ textContent }) => textContent)).toEqual(["Bring", "Check", "Spots", "Finish"]);
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name: "Nothing" }));
  expect(card("Next visit").getByText("February 9")).toBeInTheDocument();
});

it("has both steps when the plan adds a bag to a hose month, each with its own products", () => {
  const bag = { name: "LESCO Elite 0-0-28", way: "Spread", rate: { low: 1.8, unit: "lb" }, dial: null };
  show({ ...JAN, ways: ["Spray", "Spread"], whole: [...JAN.whole, bag], gear: { ...JAN.gear, push_spreader: piece("LESCO spreader") } });
  tab("Spray");
  expect(screen.queryByText("LESCO Elite 0-0-28")).not.toBeInTheDocument();
  tab("Spread");
  expect(card("Rate").getByText("LESCO Elite 0-0-28")).toBeInTheDocument();
  expect(card("Rate").queryByText(/Nutra/)).not.toBeInTheDocument();
});

it("goes by the strength this visit mixed, at once, and by the stop's own rate before that", () => {
  const celsius = { id: "p1", name: "Celsius WG", lawnDose: { rate: { ratePer1000: 0.085, unit: "oz", galPer1000: 1 } } };
  const alone = { ...JAN, weeds: { ...WEEDS, alone: true, blindside: null, mix: [WEEDS.mix[0]] } };
  const feed = { ...planned, id: "p2", lawnDose: { ...planned.lawnDose, rate: { ratePer1000: 6, unit: "fl oz", galPer1000: 2 } } };
  render(<VisitRatesContext.Provider value="v1"><LawnCard card={alone} products={[celsius, feed]} /></VisitRatesContext.Provider>);
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name: /^Weeds/ }));
  expect(card("FlowZone #1, 4 gal, 4,000 sq ft").getByText("0.34 oz")).toBeInTheDocument();
  act(() => keepVisitRates("v1", { p1: { label: "High", amount: 0.113, unit: "oz", per: "1000", carrier: 1 }, p2: { amount: 3, unit: "fl oz", per: "1000", carrier: 1 } }, true));
  expect(card("FlowZone #1, 4 gal, 4,000 sq ft").getByText("0.452 oz")).toBeInTheDocument();
  tab("Spray");
  expect(card("This lawn").getByText("15 fl oz")).toBeInTheDocument();
  expect(card("This lawn").getByText("5 gal")).toBeInTheDocument();
});

const VELISTA_USES = { ...JAN, seen: {}, spots: [
  { see: "Large patch", look: "Brown patches", uses: [use("Velista", { rate: { low: 0.5, high: 0.7, unit: "oz", gal: 2 } })] },
  { see: "Dollar spot", look: "Dollar spot", uses: [use("Velista", { rate: { low: 0.3, high: 0.5, unit: "oz", gal: 2 } })] }] };
const openSpot = (name, card, products, rates) => {
  cleanup();
  localStorage.clear();
  keepVisitRates("v1", rates, true);
  render(<VisitRatesContext.Provider value="v1"><LawnCard card={card} products={products} /></VisitRatesContext.Provider>);
  tab("Spots");
  fireEvent.click(screen.getByRole("button", { name }));
};

it("gives a spot the strength this visit mixed only inside that spot's own range, else its own rate and a mix of its own", () => {
  const products = [{ id: "p1", name: "Velista", lawnDose: { rate: { ratePer1000: 0.5, unit: "oz", galPer1000: 2 } } }];
  const high = { p1: { label: "High", amount: 0.7, unit: "oz", per: "1000", carrier: 2 } };
  openSpot(/^Large patch/, VELISTA_USES, products, high);
  expect(card("1 gal, 500 sq ft").getByText("9.9 g")).toBeInTheDocument();
  expect(screen.queryByText(/Needs its own mix/)).not.toBeInTheDocument();
  openSpot(/^Dollar spot/, VELISTA_USES, products, high);
  expect(screen.queryByText("9.9 g")).not.toBeInTheDocument();
  expect(card("1 gal, 500 sq ft").getByText("4.3 to 7.1 g")).toBeInTheDocument();
  expect(screen.getByText("Needs its own mix")).toBeInTheDocument();
  // The calculator keeps grams: 8.5 g is the label's 0.3 oz, so it fits here and not large patch.
  const grams = { p1: { site: "dollar_spot", amount: 8.5, unit: "g", per: "1000", carrier: 2 } };
  openSpot(/^Dollar spot/, VELISTA_USES, products, grams);
  expect(card("1 gal, 500 sq ft").getByText("4.3 g")).toBeInTheDocument();
  openSpot(/^Large patch/, VELISTA_USES, products, grams);
  expect(card("1 gal, 500 sq ft").getByText("7.1 to 9.9 g")).toBeInTheDocument();
});

it("reads a strength kept by the gallon through the spot's own water, and one it cannot compare is not used", () => {
  const products = [{ id: "p1", name: "Velista" }];
  // 0.35 oz a gallon in 2 gal is 0.7 oz per 1,000 sq ft; 0.2 oz a gallon is 0.4.
  openSpot(/^Dollar spot/, VELISTA_USES, products, { p1: { amount: 0.35, unit: "oz", per: "gallon" } });
  expect(card("1 gal, 500 sq ft").getByText("4.3 to 7.1 g")).toBeInTheDocument();
  openSpot(/^Dollar spot/, VELISTA_USES, products, { p1: { amount: 0.2, unit: "oz", per: "gallon" } });
  expect(card("1 gal, 500 sq ft").getByText("5.7 g")).toBeInTheDocument();
  openSpot(/^Dollar spot/, VELISTA_USES, products, { p1: { amount: 0.4, unit: "fl oz", per: "1000", carrier: 2 } });
  expect(card("1 gal, 500 sq ft").getByText("4.3 to 7.1 g")).toBeInTheDocument();
  expect(screen.getByText("Needs its own mix")).toBeInTheDocument();
});

it("keeps High on weeds, and one strength for two spots that share one rate", () => {
  const alone = { ...JAN, weeds: { ...WEEDS, alone: true, blindside: null, mix: [WEEDS.mix[0]] } };
  openSpot(/^Weeds/, alone, [{ id: "p1", name: "Celsius WG" }], { p1: { label: "High", site: "weed_spots_celsius_alone", amount: 0.113, unit: "oz", per: "1000", carrier: 1 } });
  expect(card("FlowZone #1, 4 gal, 4,000 sq ft").getByText("0.452 oz")).toBeInTheDocument();
  const artavia = { rate: { low: 0.77, unit: "fl oz", gal: 2 } };
  const shared = { ...JAN, seen: {}, spots: ["Gray leaf spot", "Root rot"].map((see) => ({ see, look: see, uses: [use("Artavia 2 SC (Azoxy)", artavia)] })) };
  openSpot(/^Root rot/, shared, [{ id: "p2", name: "Artavia 2 SC (Azoxy)" }], { p2: { label: "Low", amount: 0.38, unit: "fl oz", per: "1000", carrier: 2 } });
  expect(card("1 gal, 500 sq ft").getByText("0.19 fl oz")).toBeInTheDocument();
});

it("never gives one use's rate to another when they differ or the program names none", () => {
  const products = [{ id: "p1", name: "Fixture spray", lawnDose: { rate: { ratePer1000: 1, unit: "fl oz", galPer1000: 2 } } }];
  const two = (first, second) => ({ ...JAN, seen: {}, spots: [{ see: "Chinch bugs", look: "Edges", uses: [use("Fixture spray", { rate: first })] }, { see: "Caterpillars", look: "Chewed grass", uses: [use("Fixture spray", { rate: second })] }] });
  const rate = (low) => ({ low, unit: "fl oz", gal: 2 });
  const kept = { p1: { amount: 1, unit: "fl oz", per: "1000", carrier: 2, site: "chinch_bugs_lawn" } };
  openSpot(/^Caterpillars/, two(rate(1), rate(0.2)), products, kept);
  expect(card("1 gal, 500 sq ft").getByText("0.1 fl oz")).toBeInTheDocument();
  expect(screen.getByText("Needs its own mix")).toBeInTheDocument();
  openSpot(/^Caterpillars/, two(null, null), products, kept);
  expect(card("Use").getByText("Check the label rate for this pest")).toBeInTheDocument();
  expect(screen.queryByText(/\d fl oz/)).not.toBeInTheDocument();
  openSpot(/^Chinch bugs/, two(null, null), products, kept);
  expect(card("1 gal, 500 sq ft").getByText("0.5 fl oz")).toBeInTheDocument();
});

it("names the cheaper generic first and its brand as the backup, and leaves a brand that stays first alone", () => {
  const rate = { low: 0.092, unit: "fl oz", gal: 2 };
  show({ ...JAN, seen: {}, spots: [{ see: "Caterpillars", look: "Chewed grass", uses: [use("Acelepryn Insecticide", { rate })] }, { see: "Take-all", look: "Take-all", uses: [use("Headway Fungicide", { rate })] }] });
  tab("Spots");
  expect(screen.getByText("Atticus Asenra SC")).toBeInTheDocument();
  expect(screen.getByText("Headway")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Caterpillars/ }));
  expect(card("1 gal, 500 sq ft").getByText("Atticus Asenra SC (or Acelepryn)")).toBeInTheDocument();
  expect(card("1 gal, 500 sq ft").getByText("0.04 fl oz")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: /^Weeds/ }));
  for (const name of ["Atticus Sertay (or Certainty)", "Surf-AC 910 (or 90/10 Surfactant)", "Celsius"]) expect(screen.getByText(name)).toBeInTheDocument();
});
