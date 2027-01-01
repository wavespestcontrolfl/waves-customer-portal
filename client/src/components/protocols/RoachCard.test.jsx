// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import RoachCard from "./RoachCard";

afterEach(cleanup);
const piece = (name) => ({ name, photo: null });
const GEAR = { bg_sprayer: { ...piece("B&G sprayer"), steps: [{ title: "Start", lines: ["Pump it up"], ordered: true }] }, handheld_sprayer: piece("Pro-Trade 1 gal sprayer"), antapex_cup: piece("Antapex cup"), gloves: piece("Gloves"),
  respirator: piece("P100 respirator"), safety_glasses: piece("Safety glasses"), vacuum: piece("Hoover vacuum"), fan: piece("AlorAir fan"), glue_boards: piece("Glue boards"), flashlight: piece("Flashlight") };
const SHARED = { parts: ["Bring", "Check", "Mix", "Treat", "Finish"], gear: GEAR, nextDay: null, sprayVolume: "1 gal per 1,000 sq ft",
  antapex: { name: "Atticus Antapex WSG", unit: "g", strengths: [{ name: "Low", amount: 10 }, { name: "Moderate", amount: 20 }, { name: "High", amount: 30 }] },
  gel: { name: "Advion Evolution Cockroach Gel Bait", each: "0.5 g", spots: "1 to 3 spots per 10 linear ft" } };
const GENTROL = { name: "Gentrol IGR", sprayVolume: "1 gal per 1,500 sq ft", amount: 1, unit: "fl oz", backup: false };
const TEKKO = { name: "Tekko Pro IGR", sprayVolume: "1 gal per 1,000 sq ft", amount: 2, unit: "fl oz", backup: true };
const GERMAN = { ...SHARED, visit: 1, kind: "german", regulators: [GENTROL, TEKKO] };
const VEHICLE = { ...SHARED, visit: 4, kind: "vehicle", regulators: [{ ...TEKKO, backup: false }] };
const SECOND = { ...SHARED, visit: 3, kind: "followup", regulators: [] };
const show = (card) => render(<RoachCard card={card} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const card = (title) => within(screen.getByRole("region", { name: title }));

it("lists what to bring, and the sprayer opens how to run it", () => {
  show(GERMAN);
  expect(card("Safety").getByText("P100 respirator")).toBeInTheDocument();
  expect(card("Optional").getByText("Glue boards")).toBeInTheDocument();
  expect(card("Optional").getByText("Advion Gel")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /B&G sprayer/ }));
  expect(screen.getByText("Pump it up")).toBeInTheDocument();
});

it("mixes Antapex by strength with one growth regulator", () => {
  show(GERMAN);
  tab("Mix");
  expect(card("Antapex, each 1 gal").getByText("20 g")).toBeInTheDocument();
  expect(card("Growth regulator, same tank").getByText("1 fl oz")).toBeInTheDocument();
  expect(card("Growth regulator, same tank").getByText("Only if out of Gentrol")).toBeInTheDocument();
  expect(card("Do not").getByText("Use both growth regulators")).toBeInTheDocument();
  expect(card("Do not").getByText("Keep the mix past 48 hours")).toBeInTheDocument();
  expect(screen.queryByText(/overnight/)).not.toBeInTheDocument();
});

it("says what a gallon covers with each growth regulator", () => {
  show(GERMAN);
  tab("Treat");
  const amounts = card("Amount, cracks, crevices and spots");
  expect(amounts.getByText("With Gentrol IGR")).toBeInTheDocument();
  expect(amounts.getByText("1 gal per 1,500 sq ft")).toBeInTheDocument();
  expect(amounts.getByText("1 gal per 1,000 sq ft")).toBeInTheDocument();
});

it("keeps spray off food, bedding and wiring, and bait off the spray", () => {
  show(GERMAN);
  tab("Treat");
  for (const line of ["Food, dishes or counters", "Mattresses, sheets or blankets", "Outlets, wiring or anything electrical"]) expect(card("Do not spray").getByText(line)).toBeInTheDocument();
  expect(card("No bait").getByText("On anything sprayed or just cleaned")).toBeInTheDocument();
  expect(card("Gel bait, optional").getByText("0.5 g a spot")).toBeInTheDocument();
});

it("has a vehicle's own limits, and its vacuum is not optional", () => {
  show(VEHICLE);
  expect(card("Clean").getByText("Hoover vacuum")).toBeInTheDocument();
  expect(card("Optional").queryByText("Hoover vacuum")).not.toBeInTheDocument();
  tab("Mix");
  expect(screen.queryByText("Use both growth regulators")).not.toBeInTheDocument();
  tab("Treat");
  expect(card("No bait").getByText("Where a child or pet can reach")).toBeInTheDocument();
  expect(card("No bait").getByText("On the dash, in a vent or in direct sun")).toBeInTheDocument();
  tab("Finish");
  expect(card("Until the spray is dry").getByText("No child seat goes back in")).toBeInTheDocument();
  expect(card("Next visit").getByText("Book it for 14 days from today")).toBeInTheDocument();
});

it("says the day of the next visit, or to book it", () => {
  show({ ...GERMAN, nextDay: "2027-01-11" });
  tab("Finish");
  expect(card("Next visit").getByText("January 11")).toBeInTheDocument();
  cleanup();
  show(GERMAN);
  tab("Finish");
  expect(card("Next visit").getByText("Book it for 10 to 14 days from today")).toBeInTheDocument();
});

it("on the second visit sprays nothing without live roaches: what the technician sees picks the next step", () => {
  show(SECOND);
  tab("Check");
  expect(screen.queryByRole("button", { name: "Mix" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /No live roaches/ }));
  expect(screen.getByRole("tab", { name: "Finish" })).toHaveAttribute("aria-selected", "true");
  tab("Check");
  fireEvent.click(screen.getByRole("button", { name: /^Live roaches/ }));
  expect(card("Before you spray").getByText("People and pets out")).toBeInTheDocument();
  expect(card("Do not").getByText("Add a growth regulator")).toBeInTheDocument();
  expect(card("Do not").getByText("Keep the mix past 48 hours")).toBeInTheDocument();
  expect(screen.queryByText(/overnight/)).not.toBeInTheDocument();
});

it.each([["German", GERMAN], ["vehicle", VEHICLE], ["second visit", SECOND]])("%s: no spray where there is gel bait", (_name, visit) => {
  show(visit);
  tab("Treat");
  expect(card("Do not spray").getByText("Anywhere with gel bait")).toBeInTheDocument();
});
