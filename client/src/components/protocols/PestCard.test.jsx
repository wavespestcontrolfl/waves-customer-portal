// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import protocols from "../../../../server/config/protocols.json";
import { pickedFeetByStop } from "../../lib/pest-tanks";
import PestCard from "./PestCard";

afterEach(() => { cleanup(); pickedFeetByStop.clear(); localStorage.clear(); });

const mixRates = [
  { product: "LESCO Crosscheck Plus", productId: "cross", perGallon: { amount: 0.625, unit: "fl oz" }, sprayVolume: "about 1.5 gal per 1,000 sq ft" },
  { product: "Taurus SC", generic: "Navigator SC", productId: "taurus", perGallon: { amount: 0.8, unit: "fl oz" }, sprayVolume: "2 qt per 160 linear ft" },
  { product: "LESCO 90/10 Nonionic Surfactant", generic: "Surf-AC 910", productId: "surf", perGallon: { amount: 0.0625, unit: "fl oz" } },
  { product: "Atticus Antapex WSG", productId: "ant", perGallon: { amount: 10, unit: "g" } },
  { product: "Gentrol IGR", productId: "gen", perGallon: { amount: 1, unit: "fl oz" } },
];
const insideTank = [{ name: "Atticus Antapex WSG", value: "10 g" }, { name: "Gentrol IGR", value: "1 fl oz", note: "Do not keep the mix overnight" }];
const sizing = { linearFtPerimeter: 240, taurusYearly: { count: 1, high: 1, eligible: true, eligibleHigh: true } };
const finds = [{ see: "Ants", note: "Antapex and ant gel", parts: [{ title: "Ants", rows: [{ name: "Antapex", value: "10 g" }] }, { title: "Do not", lines: ["Use Antapex on Pharaoh ants"] }] }];
const show = (over) => render(<PestCard card={{ visitId: "v1", sizing, stations: true, mixRates, finds, insideTank, pictures: {}, steps: {}, ...over }} />);
const step = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const part = (name) => within(screen.getByRole("region", { name }));

it("walks this home's own amounts from Bring to Finish", () => {
  show();
  expect(part("Products").getByText("0.6 fl oz")).toBeInTheDocument();
  expect(part("Products").getByText("1.25 fl oz")).toBeInTheDocument();
  expect(screen.queryByText("14 mil nitrile gloves")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check" }));
  expect(part("This home").getByText("240 ft")).toBeInTheDocument();
  expect(part("This home").getByText("1 of 2")).toBeInTheDocument();
  expect(part("This home").getByText("Yes")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Outside" }));
  expect(part("2. Foundation").getByText("¾ gal")).toBeInTheDocument();
  expect(part("4. Band").getByText("2 gal")).toBeInTheDocument();
  expect(part("4. Band").queryByText("Gentrol IGR")).toBeNull();
  expect(part("Keep Crosscheck off").getByText("Never over or around them")).toBeInTheDocument();
  expect(part("Keep Navigator and Taurus off").getByText("60 ft")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Inside" }));
  expect(part("Inside tank").getByText("1 fl oz")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Nothing/ }));
  expect(part("Tell the customer").getByText("Keep people and pets off until it is dry")).toBeInTheDocument();
});

it("names Navigator alone on the foundation once the stop's rows carry it, at the same strength", () => {
  show({ mixRates: mixRates.map((row) => (row.productId === "taurus" ? { ...row, product: "Navigator SC", generic: undefined, productId: "navigator" } : row)) });
  expect(part("Products").getByText("Navigator SC")).toBeInTheDocument();
  expect(part("Products").getByText("0.6 fl oz")).toBeInTheDocument();
  expect(part("Products").queryByText(/Taurus/)).toBeNull();
  step("Outside");
  expect(part("2. Foundation").getByText("Navigator SC")).toBeInTheDocument();
  expect(part("4. Band").queryByText("Navigator SC")).toBeNull();
});

it("follows the feet picked on the visit's mix sheet", () => {
  pickedFeetByStop.set("v1", 400);
  show();
  step("Outside");
  expect(part("2. Foundation").getByText("1¼ gal")).toBeInTheDocument();
  expect(part("2. Foundation").getByText("1 fl oz")).toBeInTheDocument();
});

it("says why Crosscheck is mixed weaker for a tested sprayer", () => {
  show({ mixRates: mixRates.map((row) => (row.productId === "cross" ? { ...row, perGallon: { amount: 0.5, unit: "fl oz" }, note: "Mixed weaker here" } : row)) });
  step("Outside");
  expect(part("4. Band").getByText("Mixed weaker here")).toBeInTheDocument();
  expect(part("4. Band").getByText("1 fl oz")).toBeInTheDocument();
});

it("splits a big home into fills, each with its own amount", () => {
  pickedFeetByStop.set("v1", 600);
  show();
  step("Outside");
  expect(part("4. Band").getByText("4 gal, then 1¼ gal")).toBeInTheDocument();
  expect(part("4. Band").getByText("2.5 fl oz, then 0.78 fl oz")).toBeInTheDocument();
});

it("says how many full tanks a very big home takes", () => {
  pickedFeetByStop.set("v1", 900);
  show();
  step("Outside");
  expect(part("4. Band").getByText("2 fills of 4 gal")).toBeInTheDocument();
  expect(part("4. Band").getByText("2.5 fl oz each fill")).toBeInTheDocument();
});

it("names every kind of water the protocol keeps Crosscheck from", () => {
  show();
  step("Outside");
  const rule = protocols.pest.safety_rules.find((line) => /water setback/.test(line));
  const row = part("Keep Crosscheck off").getByText(/^Lakes/).textContent.toLowerCase();
  for (const water of ["lake", "pond", "river", "stream", "marsh", "canal"]) { expect(rule).toContain(water); expect(row).toContain(water); }
  expect(part("Keep Navigator and Taurus off").getByText("Fresh water")).toBeInTheDocument();
});

it.each([
  ["the year is used up", { count: 2, high: 2, eligible: false, eligibleHigh: false }, "2 of 2", "Skip Navigator and Taurus: yearly label limit reached (2 this year)."],
  ["the count was not read", null, "Not read", "Skip Navigator and Taurus: yearly count unavailable."],
])("skips the foundation when %s", (_name, taurusYearly, said, reason) => {
  show({ sizing: { ...sizing, taurusYearly }, stations: false });
  expect(part("Products").queryByText(/Navigator|Taurus/)).toBeNull();
  step("Check");
  expect(part("This home").getByText(said)).toBeInTheDocument();
  expect(part("This home").queryByText("Termite bait stations")).toBeNull();
  step("Outside");
  expect(part("Skip today").getByText(reason)).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "2. Band" })).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Keep Navigator and Taurus off" })).toBeNull();
});

it("shows the rates alone in the library, and opens a find and goes back", () => {
  show({ visitId: null, sizing: null, stations: null });
  step("Check");
  expect(screen.queryByRole("region", { name: "This home" })).toBeNull();
  step("Outside");
  expect(part("2. Foundation").getByText("0.8 fl oz a gal")).toBeInTheDocument();
  expect(part("2. Foundation").getByText("Twice a year at most, then Crosscheck alone")).toBeInTheDocument();
  expect(part("4. Band").getByText("about 1.5 gal per 1,000 sq ft")).toBeInTheDocument();
  step("Inside");
  fireEvent.click(screen.getByRole("button", { name: /Ants/ }));
  expect(part("Do not").getByText("Use Antapex on Pharaoh ants")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("region", { name: "What do you see?" })).toBeInTheDocument();
});
