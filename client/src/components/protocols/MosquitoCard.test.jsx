// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import MosquitoCard from "./MosquitoCard";

afterEach(cleanup);
const piece = (name) => ({ name, photo: null });
const WATER = { gloves: piece("Gloves"), safety_glasses: piece("Safety glasses"), particle_mask: piece("N95 or P100 mask") };
const BLOWER = { mist_blower: { ...piece("Invatech sprayer"), steps: [{ title: "Start", lines: ["Pull the cord"], ordered: true }] }, trufuel: piece("TruFuel 50:1"), eye_ear_protection: piece("Eye and ear protection"), yard_sign: piece("Yard sign") };
const FIVE = ["Bring", "Check", "Water", "Spray", "Finish"];
const FIRST = { waits: [{ name: "PolyZone", days: 21 }, { name: "Tekko Pro", days: 14 }], parts: FIVE, visit: 1, kind: "spray", sqftPerGallon: 1500, gear: { ...BLOWER, ...WATER }, pictures: {},
  products: [{ name: "Adjourn SC", amount: 1.1, unit: "fl oz" }, { name: "Tekko Pro IGR", amount: 1, unit: "fl oz" }] };
const CALLBACK = { ...FIRST, waits: [], visit: 4, kind: "callback", sqftPerGallon: 1000, products: [{ name: "LESCO Crosscheck Plus", amount: 0.33, unit: "fl oz" }] };
const NO_SPRAY = { waits: [], parts: ["Bring", "Check", "Water", "Finish"], visit: 8, kind: "water", sqftPerGallon: null, gear: WATER, pictures: {}, products: [] };
const STATIONS = { ...NO_SPRAY, parts: ["Bring", "Stations", "Water", "Finish"], visit: 5, kind: "stations" };
const show = (card, note) => render(<MosquitoCard card={card} note={note} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const card = (title) => within(screen.getByRole("region", { name: title }));

it("lists what to bring, says no mask means no dunks, and the sprayer opens how to run it", () => {
  show(FIRST);
  expect(card("Safety").getByText("N95 or P100 mask")).toBeInTheDocument();
  expect(card("No mask").getByText("No dunks")).toBeInTheDocument();
  fireEvent.click(card("Spray").getByRole("button", { name: /Invatech sprayer/ }));
  expect(screen.getByText("Pull the cord")).toBeInTheDocument();
});

it("measures one full tank and what it covers", () => {
  show(FIRST);
  tab("Spray");
  expect(card("One full tank, 3.7 gal").getByText("5,550 sq ft")).toBeInTheDocument();
  expect(card("One full tank, 3.7 gal").getByText("4.07 fl oz")).toBeInTheDocument();
  cleanup();
  show(CALLBACK);
  tab("Spray");
  expect(card("One full tank, 3.7 gal").getByText("3,700 sq ft")).toBeInTheDocument();
});

it("keeps the 15 mph, water and drain limits, and what went down too recently", () => {
  show(FIRST, "PolyZone went down here on Dec 15, so none before Jan 5.");
  tab("Check");
  expect(card("No spray today").getByText("Over 15 mph")).toBeInTheDocument();
  expect(card("Keep off").getByText("25 ft")).toBeInTheDocument();
  expect(card("Sprayed here lately").getByText(/PolyZone went down here on Dec 15/)).toBeInTheDocument();
});

it("keeps the wait times with no home known, and no briquets near water on a visit that sprays nothing", () => {
  show(FIRST);
  tab("Check");
  expect(card("Do not spray again").getByText("Within 21 days")).toBeInTheDocument();
  expect(card("Do not spray again").getByText("Within 14 days")).toBeInTheDocument();
  cleanup();
  show(NO_SPRAY);
  tab("Water");
  expect(card("No dunks, or no mask").getByText("Within 25 ft of a lake, pond or canal")).toBeInTheDocument();
  expect(card("No dunks, or no mask").getAllByText("No briquets")).toHaveLength(2);
});

it("on a callback with no adults resting goes to Finish without spraying", () => {
  show(CALLBACK);
  tab("Spray");
  expect(card("Do not spray").getByText("Only because it rained")).toBeInTheDocument();
  fireEvent.click(card("Are adults resting?").getByRole("button", { name: /^No/ }));
  expect(screen.getByRole("tab", { name: "Finish" })).toHaveAttribute("aria-selected", "true");
});

it("on a no-spray visit gives one line for each product still waiting, and has no Spray step", () => {
  show(NO_SPRAY, "Bifenthrin went down here on Dec 8, so none before Jan 5. Adjourn or PolyZone went down here on Dec 15, so none before Jan 5.");
  expect(screen.queryByRole("tab", { name: "Spray" })).not.toBeInTheDocument();
  tab("Check");
  expect(card("No spray today").getAllByRole("listitem")).toHaveLength(2);
  cleanup();
  show(NO_SPRAY);
  tab("Check");
  expect(card("No spray today").getByText("Adjourn or PolyZone went down in the last 21 days")).toBeInTheDocument();
});

it("a station visit has its steps in order and no dunks", () => {
  show(STATIONS);
  expect(card("No mask").getByText("No station refills")).toBeInTheDocument();
  tab("Stations");
  expect(card("Each station").getAllByRole("listitem")).toHaveLength(10);
  tab("Water");
  expect(card("Bromeliads").getByText("Flush the cups with a hose")).toBeInTheDocument();
  expect(screen.queryByText("Mosquito dunk")).not.toBeInTheDocument();
});
