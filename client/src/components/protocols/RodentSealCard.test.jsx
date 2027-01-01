// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import StepCard from "./StepCard";

const KEYS = ["hardware_cloth", "sheet_metal", "steel_wool", "wall_sealant", "metal_sealant", "mortar", "hex_screws", "fender_washers", "seal_washers", "concrete_screws", "headlamp", "flashlight", "impact_driver", "nut_driver", "station_drill", "caulk_gun", "tin_snips", "tape_measure", "ladder", "gloves", "safety_glasses"];
const gear = Object.fromEntries(KEYS.map((key) => [key, { name: key, photo: null }]));
const PLACES = ["Bird box, where rooflines meet", "Soffit gaps", "Eave gaps", "Plumbing vent pipes", "Gable and ridge vents", "Dryer, bath and kitchen vents", "AC lines and wall holes", "Garage door corners", "Chimney or flue", "Other pipe and wire holes"];
const open = (job) => render(<StepCard of={{ rodentSeal: { gear, safety: ["Bleach, then double-bag"], traps: ["Attic only"], leaving: [], whole: null, guaranteeMonths: null, visitId: "v1", ...job } }} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const part = (title) => within(screen.getByRole("region", { name: title }));
const lines = (title) => part(title).getAllByRole("listitem").map((row) => row.textContent);
const answer = (place, said) => {
  tab("Seal");
  fireEvent.click(part("Every place").getByRole("button", { name: new RegExp(`^${place}`) }));
  fireEvent.click(part("What did you do?").getByRole("button", { name: said }));
};
beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("opens every place with a picture of the gap, what to do and what to use", () => {
  open();
  tab("Seal");
  for (const place of PLACES) {
    fireEvent.click(part("Every place").getByRole("button", { name: new RegExp(`^${place}`) }));
    expect(screen.getByRole("button", { name: `Enlarge picture of ${place}, gap` }).querySelector("img").getAttribute("src")).toMatch(/-gap/);
    expect(lines("Gap: do this").at(-1)).toMatch(/Photo( after)?$/);
    if (place !== "Chimney or flue") expect(part("Use").getAllByRole("listitem").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
  }
});

it("keeps wire mesh off a dryer vent and a vent pipe, and closes nothing at a chimney", () => {
  open();
  tab("Seal");
  fireEvent.click(part("Every place").getByRole("button", { name: /^Chimney/ }));
  expect(lines("Gap: do this")[0]).toMatch(/Seal nothing. Call the office/);
  expect(screen.queryByRole("region", { name: "Use" })).not.toBeInTheDocument();
  expect(lines("What did you do?")).toEqual(["No gap", "Cannot reach", "Sent to office"]);
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  for (const place of ["Dryer, bath", "Plumbing vent"]) {
    fireEvent.click(part("Every place").getByRole("button", { name: new RegExp(`^${place}`) }));
    expect(part("Use").queryByText("hardware_cloth")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
  }
});

it("keeps the answers of a visit when the card is closed and opened, and never shows them on another visit", () => {
  const first = open();
  answer("Soffit gaps", "Sealed");
  first.unmount();
  const second = open();
  tab("Finish");
  expect(lines("Sealed")).toEqual(["Soffit gaps"]);
  expect(lines("Not checked yet")).toHaveLength(9);
  second.unmount();
  open({ visitId: "v2" });
  tab("Finish");
  expect(screen.queryByRole("region", { name: "Sealed" })).not.toBeInTheDocument();
});

it("sends a place nobody can reach to the office, and never calls that home sealed", () => {
  open({ whole: true, guaranteeMonths: 12 });
  tab("Finish");
  expect(screen.queryByRole("region", { name: "Before you leave" })).not.toBeInTheDocument();
  answer("Eave gaps", "Cannot reach");
  tab("Finish");
  expect(lines("Cannot reach")).toEqual(["Eave gaps"]);
  expect(lines("Before you leave")).toContain("Do not call the home sealed");
});

it("names the bird boxes that go to the office before the steps", () => {
  open();
  tab("Seal");
  fireEvent.click(part("Every place").getByRole("button", { name: /^Bird box/ }));
  expect(lines("Call the office first")).toEqual(["Tile, metal or flat roof", "Soft wood"]);
  expect(lines("Gap: do this").join()).toContain("Soffit comes out whole: steel goes behind it");
  expect(part("Use").getByText("fender_washers")).toBeInTheDocument();
});

it("keeps a place sent to the office open, and never calls that home sealed", () => {
  open({ whole: true });
  answer("Chimney or flue", "Sent to office");
  tab("Finish");
  expect(lines("Sent to office")).toEqual(["Chimney or flue"]);
  expect(lines("Before you leave")).toEqual(expect.arrayContaining(["Do not call the home sealed", "Say in your note what is still open"]));
});

it("names the guarantee only when the estimate sold one", () => {
  const said = () => { tab("Check"); const check = document.body.textContent; tab("Finish"); return check + document.body.textContent; };
  for (const job of [{}, { whole: false }]) {
    const { unmount } = open(job);
    expect(said()).not.toMatch(/guarantee/i);
    unmount();
  }
  open({ whole: true, guaranteeMonths: 12 });
  expect(said()).toMatch(/Guarantee12 months.*The guarantee covers what we sealed/);
});

it("does not list the other places as unchecked on a job of spots", () => {
  open({ whole: false });
  tab("Finish");
  expect(screen.queryByRole("region", { name: "Not checked yet" })).not.toBeInTheDocument();
  expect(lines("Tell the customer")[0]).toMatch(/^We sealed only these spots/);
});

it("shows the plan's own safety rules, trap steps and leaving steps, and warns about bats before anything is sealed", () => {
  open({ leaving: ["Flag declined repairs"] });
  tab("Finish");
  expect(lines("Before you leave")).toEqual(["Flag declined repairs"]);
  tab("Traps");
  expect(lines("After the last seal")).toEqual(["Attic only"]);
  tab("Check");
  expect(lines("Stay safe")).toEqual(["Bleach, then double-bag"]);
  expect(lines("Do not seal, call the office")).toContain("Bats");
});
