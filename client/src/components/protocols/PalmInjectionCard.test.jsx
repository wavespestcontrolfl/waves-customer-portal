// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import PalmInjectionCard, { otcBatches, teaspoons } from "./PalmInjectionCard";

afterEach(cleanup);
const OTC = { sizes: [["Under 6 ft", 16], ["6 to 15 ft", 26], ["Over 15 ft", 35]], batch: { ml: 26.4, grams: 2.8, waterTsp: 5 } };
const BRONZING = { key: "bronzing", see: "Lethal bronzing nearby", name: "Arbor-OTC", epa: "74578-7", before: ["Negative UF test on file"] };
const ROYAL = { key: "royal_palm_bug", see: "Royal palm bug", name: "IMA-jet 10", epa: "74578-6", rate: "per inch", labelUrl: "https://example.test/ima.pdf", not: ["In flower"],
  widths: [{ from: 0, rows: [["Light to moderate", 2, 2]] }, { from: 12, rows: [["Light to moderate", 4, 4], ["Moderate to severe", 6, 6]] }] };
const WEEVIL = { key: "weevil", see: "Palmetto weevil", name: "Tree-Age G-4", epa: "74578-10", gloves14: true, widths: [{ from: 4, rows: [["Dose", 10, 20]] }, { from: 7, rows: [["Dose", 20, 30]] }] };
const NUTRITION = { key: "nutrition", see: "Poor nutrition", name: "PALM-jet Mg", epa: null, amounts: [["Canopy 6 to 12 ft", 5, 10, "Trunk 5 to 19 ft"], ["In all", "1 to 2 fl oz"]] };
const PARTS = { 1: ["Bring", "Check", "Test", "Finish"], 2: ["Bring", "Check", "Mix", "Inject", "Finish"], 3: ["Bring", "Check", "Finish"], 4: ["Bring", "Check", "Mix", "Inject", "Finish"] };
const show = (visit, more) => render(<PalmInjectionCard card={{ visit, parts: PARTS[visit], otc: OTC, pictures: {}, steps: {}, finds: { 2: [BRONZING, ROYAL, WEEVIL, NUTRITION], 4: [BRONZING] }[visit] || [], ...more }} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const card = (title) => within(screen.getByRole("region", { name: title }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it("turns a label's mL into teaspoons that never leave the label", () => {
  expect([16, 26, 35].map((ml) => teaspoons(ml, ml))).toEqual(["3¼ tsp", "5¼ tsp", "7 tsp"]);
  expect(teaspoons(5, 10)).toBe("1¼ to 2 tsp");
  for (const [low, high] of [[10, 20], [25, 35], [120, 240], [42, 84], [16, 40]]) {
    const [from, to] = teaspoons(low, high).replace(" tsp", "").split(" to ").map((text) => (parseFloat(text) || 0) + ({ "¼": 0.25, "½": 0.5, "¾": 0.75 }[text.slice(-1)] || 0));
    expect(from * 4.92892).toBeGreaterThanOrEqual(low - 0.03);
    expect(to * 4.92892).toBeLessThanOrEqual(high + 0.03);
  }
});

it("mixes enough Arbor-OTC for the palms counted, and no more batches than they need", () => {
  expect(otcBatches(OTC, { 1: "3", 2: "1" })).toBe(5); // 113 mL
  expect(otcBatches(OTC, { 1: "1" })).toBe(1);
  expect(otcBatches(OTC, { 2: "1" })).toBe(2); // one large palm takes more than one batch makes
  expect(otcBatches(OTC, { 0: "-2", 1: "x" })).toBe(0);
  show(4);
  tab("Mix");
  expect(screen.queryByRole("region", { name: "Mix" })).not.toBeInTheDocument();
  type("6 to 15 ft", "3");
  type("Over 15 ft", "1");
  expect(card("Mix").getByText("5 tsp")).toBeInTheDocument();
  expect(card("Mix").getByText("14 g")).toBeInTheDocument();
  expect(card("Mix").getByText("25 tsp")).toBeInTheDocument();
  expect(screen.getByText("Count it one size up")).toBeInTheDocument();
  tab("Inject");
  tab("Mix");
  expect(screen.getByLabelText("6 to 15 ft")).toHaveValue("3");
});

it("lists what to bring, and the injector opens how to run it once it has its page", () => {
  show(4, { steps: { injector: [{ title: "Start", lines: ["Fill the tank with air"], ordered: true }] } });
  expect(card("Drill").getByText("3/16 in bit")).toBeInTheDocument();
  for (const name of ["3/8 in bit and #4 plugs", "9/32 in bit and #3 plugs"]) expect(card("Drill").getByText(name)).toBeInTheDocument();
  expect(card("Safety").getByText("Rubbing alcohol")).toBeInTheDocument();
  expect(screen.queryByText("14 mil nitrile gloves")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /QUIK-jet Air/ }));
  expect(screen.getByText("Fill the tank with air")).toBeInTheDocument();
  cleanup();
  show(2);
  expect(card("Safety").getByText("For Tree-Age G-4")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /QUIK-jet Air/ })).not.toBeInTheDocument();
});

it("says on every injection who not to inject and what to wear", () => {
  for (const visit of [2, 4]) {
    show(visit);
    tab("Check");
    expect(card("Do not inject").getByText("Anyone eats, sells or gives away its fruit or nuts")).toBeInTheDocument();
    expect(card("Do not inject").getByText("Bronzing symptoms")).toBeInTheDocument();
    expect(card("People").getByText("Gloves, glasses, long sleeves, long pants, shoes and socks")).toBeInTheDocument();
    cleanup();
  }
});

it("keeps Arbor-OTC off coconut palms wherever its palms are counted, and off no other product", () => {
  show(4);
  tab("Mix");
  expect(card("Do not use Arbor-OTC").getByText("Coconut palm")).toBeInTheDocument();
  expect(card("Do not use Arbor-OTC").getByText("Not until the office confirms the label")).toBeInTheDocument();
  cleanup();
  show(2);
  tab("Mix");
  fireEvent.click(screen.getByRole("button", { name: /Lethal bronzing nearby/ }));
  expect(card("Do not use Arbor-OTC").getByText("Coconut palm")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: /Royal palm bug/ }));
  expect(screen.queryByText("Coconut palm")).not.toBeInTheDocument();
});

it("on visit 2 what was found picks the product, its dose for the trunk and the next step", () => {
  show(2);
  tab("Mix");
  expect(card("What was found?").getByText("No injection. Call the office")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inject" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Lethal bronzing nearby/ }));
  expect(card("Only if").getByText("Negative UF test on file")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: /Royal palm bug/ }));
  expect(screen.getByRole("link", { name: "Label" })).toHaveAttribute("href", ROYAL.labelUrl);
  type("Trunk width, in, 4½ ft up", "14");
  expect(card("This palm gets").getByText("11¼ tsp")).toBeInTheDocument(); // 56 mL
  expect(card("This palm gets").getByText("17 tsp")).toBeInTheDocument(); // 84 mL
  fireEvent.click(screen.getByRole("button", { name: "Inject" }));
  tab("Finish");
  expect(card("Product").getByText("74578-6")).toBeInTheDocument();
  expect(card("Next injection").getByText("Only after a new check of the diagnosis")).toBeInTheDocument();
});

it("gives no dose for a trunk under the label's smallest, and forgets the width when the find changes", () => {
  show(2);
  tab("Mix");
  fireEvent.click(screen.getByRole("button", { name: /Palmetto weevil/ }));
  type("Trunk width, in, 4½ ft up", "3");
  expect(card("This palm gets").getByText("Too thin for the label")).toBeInTheDocument();
  type("Trunk width, in, 4½ ft up", "6.9");
  expect(card("This palm gets").getByText("2¼ to 4 tsp")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: /Royal palm bug/ }));
  expect(screen.getByLabelText("Trunk width, in, 4½ ft up")).toHaveValue("");
});

it("shows a dose that goes by the size of the palm, and no EPA number for plant food", () => {
  show(2);
  tab("Mix");
  fireEvent.click(screen.getByRole("button", { name: /Poor nutrition/ }));
  expect(card("This palm gets").getByText("1¼ to 2 tsp")).toBeInTheDocument();
  expect(card("This palm gets").getByText("1 to 2 fl oz")).toBeInTheDocument();
  tab("Finish");
  expect(card("Product").queryByText("EPA number")).not.toBeInTheDocument();
});

it("never promises a cure for lethal bronzing, and comes back in 3 months", () => {
  show(4);
  tab("Finish");
  expect(card("Tell the customer").getByText("This protects the palm. It is not a cure or a guarantee")).toBeInTheDocument();
  expect(card("Next injection").getByText("In 3 months")).toBeInTheDocument();
});

it("tests before the first dose, and a follow-up injects nothing", () => {
  show(1);
  tab("Test");
  expect(card("Next palm").getByText("Flame it with the torch")).toBeInTheDocument();
  tab("Finish");
  expect(card("Tell the customer").getByText("No injection until the test is negative")).toBeInTheDocument();
  cleanup();
  show(3);
  expect(screen.queryByRole("tab", { name: "Inject" })).not.toBeInTheDocument();
  tab("Check");
  expect(card("New bronzing symptoms").getByText("Remove it only if its own test is positive")).toBeInTheDocument();
});

it("never drills past a third of the trunk, takes the smaller plug on a thin palm, and wipes with alcohol between palms", () => {
  for (const visit of [2, 4]) {
    show(visit);
    tab("Inject");
    expect(card("New hole").getByText("4 in deep, or a third of the trunk if that is less")).toBeInTheDocument();
    expect(screen.getByText("9/32 in bit, #3 plug")).toBeInTheDocument();
    expect(card("Next palm").getByText("Wipe the bit and the needle with rubbing alcohol")).toBeInTheDocument();
    cleanup();
  }
});
