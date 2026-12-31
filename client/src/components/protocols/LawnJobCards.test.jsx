// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import PluggingCard from "./PluggingCard";
import SoilTestCard from "./SoilTestCard";

afterEach(cleanup);
const gearOf = (names) => Object.fromEntries(Object.entries(names).map(([key, name]) => [key, { name, photo: null }]));
const plugging = { parts: ["Bring", "Check", "Plant", "Finish"], gear: gearOf({ grass_plugs: "Grass plugs", sod_plugger: "Sod plugger", bow_rake: "Bow rake", tape_measure: "Tape measure", marking_flags: "Marking flags" }) };
const soil = { parts: ["Bring", "Check", "Sample", "Finish"], gear: gearOf({ soil_probe: "Soil probe", clean_bucket: "Clean plastic bucket", label_marker: "Marker" }) };
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const rows = (title) => within(screen.getByRole("region", { name: title })).getAllByRole("listitem").map((row) => row.textContent);

it("plugging: a 64-plug tray covers what the quote's plugs per square foot say", () => {
  render(<PluggingCard card={plugging} />);
  expect(rows("1 tray covers")).toEqual(["12 in apart64 sq ft", "9 in apart36 sq ft", "6 in apart16 sq ft"]);
  expect([1, 1.78, 4].map((perSqFt) => Math.round(64 / perSqFt))).toEqual([64, 36, 16]);
});

it("plugging: stops for the mosaic virus, and tells the customer what the estimate tells them", () => {
  render(<PluggingCard card={plugging} />);
  tab("Check");
  expect(rows("Call the office before you plant")[0]).toContain("Yellow streaks between the veins");
  tab("Finish");
  expect(rows("Tell the customer")).toEqual(["WaterEvery day for 2 weeks, then less", "MowAround the plugs for 3 to 4 weeks", "Weed preventerNone for 8 weeks"]);
});

it("soil test: 10 to 15 cores, 4 in deep, 1 pint, and good and bad grass never mixed", () => {
  render(<SoilTestCard card={soil} />);
  tab("Check");
  expect(rows("How many bags")[1]).toContain("Never mix it with the good part");
  tab("Sample");
  const cores = rows("Cores").join(" ");
  for (const fact of ["10 to 15 spots", "4 in", "1 pint"]) expect(cores).toContain(fact);
});

it.each([["plugging", PluggingCard, plugging], ["soil test", SoilTestCard, soil]])("%s: the yellow button walks to Finish and then goes away", (_name, Card, card) => {
  render(<Card card={card} />);
  for (const step of card.parts.slice(1)) fireEvent.click(screen.getByRole("button", { name: step }));
  expect(screen.getByRole("tab", { name: "Finish" })).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("button", { name: "Finish" })).not.toBeInTheDocument();
});
