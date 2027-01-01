// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import FleaCard from "./FleaCard";

afterEach(cleanup);
const piece = (name) => ({ name, photo: null });
const GEAR = { bg_sprayer: { ...piece("B&G sprayer"), steps: [{ title: "Start", lines: ["Pump it up"], ordered: true }] }, flashlight: piece("Flashlight"), gloves: piece("Gloves"), respirator: piece("P100 respirator"), safety_glasses: piece("Safety glasses") };
const FIRST = { visit: 1, homeSqft: 1850, nextDay: "2027-01-11", gear: { ...GEAR, antapex_cup: piece("Antapex cup (10, 20, 30 g)") },
  products: [{ name: "Atticus Antapex WSG", amount: 10, unit: "g" }, { name: "Tekko Pro IGR", amount: 0.66, unit: "fl oz" }] };
const DAY_14 = { visit: 2, homeSqft: 1850, nextDay: null, gear: GEAR, products: [{ name: "Onslaught FastCap", amount: 0.5, unit: "fl oz" }] };
const show = (card) => render(<FleaCard card={card} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const card = (title) => within(screen.getByRole("region", { name: title }));

it("lists what to bring, and the sprayer opens how to run it", () => {
  show(FIRST);
  expect(card("Safety").getByText("P100 respirator")).toBeInTheDocument();
  expect(card("Safety").getByText("Long sleeves, long pants, shoes and socks")).toBeInTheDocument();
  expect(card("Spray").getByText("Antapex cup (10, 20, 30 g)")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /B&G sprayer/ }));
  expect(screen.getByText("Pump it up")).toBeInTheDocument();
});

it("treats a home that was not vacuumed, and keeps the spray off mattresses", () => {
  show(FIRST);
  tab("Check");
  expect(card("Ask").getByText("If not, treat anyway")).toBeInTheDocument();
  tab("Spray");
  expect(card("Do not spray").getByText("Mattresses")).toBeInTheDocument();
});

it("measures treatment 1 for the home, and leaves the home out when its size is not known", () => {
  show(FIRST);
  tab("Mix");
  expect(card("This home").getByText("1,850 sq ft")).toBeInTheDocument();
  expect(card("This home").getByText("1.75 gal")).toBeInTheDocument();
  expect(card("Each 1 gal fill").getByText("10 g")).toBeInTheDocument();
  expect(card("Each 1 gal fill").getByText("3⅞ tsp")).toBeInTheDocument();
  cleanup();
  show({ ...FIRST, homeSqft: null });
  tab("Mix");
  expect(screen.queryByRole("region", { name: "This home" })).not.toBeInTheDocument();
});

it("says the day of the next visit, or to book it", () => {
  show(FIRST);
  tab("Finish");
  expect(card("Next visit").getByText("January 11")).toBeInTheDocument();
  cleanup();
  show({ ...FIRST, nextDay: null });
  tab("Finish");
  expect(card("Next visit").getByText("Book it for 14 days from today")).toBeInTheDocument();
});

it("on day 14 sprays nothing without live fleas: what the technician sees picks the next step", () => {
  show(DAY_14);
  tab("Check");
  expect(screen.queryByRole("button", { name: "Mix" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /No live fleas/ }));
  expect(screen.getByRole("tab", { name: "Finish" })).toHaveAttribute("aria-selected", "true");
  tab("Check");
  fireEvent.click(screen.getByRole("button", { name: /^Live fleas/ }));
  expect(card("Before you spray").getByText("Take pet bedding out")).toBeInTheDocument();
  expect(card("Each 1 gal fill").getByText("3 tsp")).toBeInTheDocument();
  expect(card("Do not").getByText("Add Tekko Pro")).toBeInTheDocument();
});

it("walks the rooms with no white socks to bring, on both visits", () => {
  for (const [visit, line] of [[FIRST, "Walk each room and look for fleas"], [DAY_14, "Same rooms as last time"]]) {
    show(visit);
    expect(screen.queryByText("White socks")).not.toBeInTheDocument();
    tab("Check");
    expect(card("Look").getByText(line)).toBeInTheDocument();
    cleanup();
  }
});
