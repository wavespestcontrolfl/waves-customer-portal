// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import BeeWaspCard from "./BeeWaspCard";

afterEach(cleanup);
const STEPS = [{ title: "Start", lines: ["Pump it up"], ordered: true }];
const NAMES = { bee_suit: "Bee suit, veil and gloves", boot_tape: "Tape for boots", gloves: "Gloves", safety_glasses: "Safety glasses", respirator: "P100 respirator", bg_sprayer: "B&G sprayer", backpack_sprayer: "FlowZone backpack", antapex_cup: "Antapex cup", ladder: "Ladder", scraper: "Pole scraper", bags: "Contractor bags" };
const gear = Object.fromEntries(Object.entries(NAMES).map(([key, name]) => [key, { name, photo: null, ...(/sprayer/.test(key) && { steps: STEPS }) }]));
const product = (name, amount, unit) => ({ name, amount, unit, picture: null });
const products = { crosscheck: product("LESCO Crosscheck Plus", 1, "fl oz"), surfactant: product("LESCO 90/10 Nonionic Surfactant", 0.0625, "fl oz"), antapex: product("Atticus Antapex WSG", 30, "g") };
const FIRST = { visit: 1, gear, sealant: null, products: { ...products, taurus: product("Taurus SC", 0.8, "fl oz") } };
const FOLLOW_UP = { visit: 2, gear, sealant: null, products };
const show = (card) => render(<BeeWaspCard card={card} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const open = (name) => fireEvent.click(screen.getByRole("button", { name }));
const card = (title) => within(screen.getByRole("region", { name: title }));

it("lists the bee suit and the rest to wear, and a sprayer opens how to run it", () => {
  show(FIRST);
  for (const name of ["Bee suit, veil and gloves", "Tape for boots", "Goggles", "P100 respirator"]) expect(card("Wear").getByText(name)).toBeInTheDocument();
  open(/B&G sprayer/);
  expect(screen.getByText("Pump it up")).toBeInTheDocument();
});

it.each([["Yellowjackets", "Yellowjackets"], ["Paper wasps", "Paper wasps"], ["Bald-faced hornets", "Bald-faced hornets"], ["Honey bees", "If we take it"]])("%s get Crosscheck with its surfactant, by day or in the evening", (see, title) => {
  show(FIRST);
  tab("Treat");
  open(new RegExp(see));
  expect(card(title).getByText("1 fl oz per gal")).toBeInTheDocument();
  expect(card(title).getByText("⅜ tsp per gal")).toBeInTheDocument();
  expect(card("How").getByText(/^Day or evening/)).toBeInTheDocument();
});

it("honey bees: both choices come first, and never Antapex", () => {
  show(FIRST);
  tab("Treat");
  open(/Honey bees/);
  expect(card("Tell the customer both choices first").getByText(/registered beekeeper/)).toBeInTheDocument();
  expect(card("Do not").getByText("Use Antapex on honey bees")).toBeInTheDocument();
  expect(screen.queryByText("30 g per gal")).not.toBeInTheDocument();
  open("Back");
  expect(screen.getByText("What do you see?")).toBeInTheDocument();
});

it("carpenter bees get Taurus only", () => {
  show(FIRST);
  tab("Treat");
  open(/Round holes in wood/);
  expect(card("Round holes in wood").getByText("Taurus")).toBeInTheDocument();
  expect(screen.queryByText("Crosscheck")).not.toBeInTheDocument();
  for (const line of ["Spray near wiring", "Spray open blooms"]) expect(card("Do not").getByText(line)).toBeInTheDocument();
});

it("the follow-up sprays Crosscheck again only after 7 days, at a nest and at a closed comb", () => {
  show(FOLLOW_UP);
  tab("Treat");
  expect(card("Still busy, 7 days or more since Crosscheck").getByText("Crosscheck")).toBeInTheDocument();
  expect(card("Still busy sooner: hornets, honey bees").getByText("Call the office")).toBeInTheDocument();
  for (const line of ["Use Antapex on honey bees", "Seal the hole", "Spray near wiring", "Spray open blooms, or within 25 ft of water"]) expect(card("Do not").getByText(line)).toBeInTheDocument();
  expect(card("Wear to spray").getByText("Respirator")).toBeInTheDocument();
  open(/Honey bee comb/);
  expect(card("Then spray, 7 days or more since Crosscheck").getByText("Crosscheck")).toBeInTheDocument();
  expect(card("Do not").getByText("Let anyone eat the honey or comb")).toBeInTheDocument();
});

it("the yellow button goes to the next step, and leaves an opened insect alone", () => {
  show(FIRST);
  for (const step of ["Check", "Treat", "Finish"]) open(step);
  expect(card("Tell the customer").getByText("Do not seal the hole")).toBeInTheDocument();
  tab("Treat");
  open(/Yellowjackets/);
  expect(screen.queryByRole("button", { name: "Finish" })).not.toBeInTheDocument();
});
