// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import WdoCard from "./WdoCard";

afterEach(cleanup);
const NAMES = { flashlight: "Flashlight", headlamp: "Milwaukee light", screwdriver: "6-in-1 screwdriver", ladder: "Ladder", gloves: "Gloves", wdo_notice: "Termite protection notice" };
const gear = Object.fromEntries(Object.entries(NAMES).map(([key, name]) => [key, { name, photo: null }]));
const card = { parts: ["Bring", "Check", "Inspect", "Identify", "Finish"], gear };
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const part = (title) => within(screen.getByRole("region", { name: title }));
beforeEach(() => { render(<WdoCard card={card} />); });

it("brings the termite protection notice, and fills in only its WDO inspection date and address", () => {
  expect(part("Paper").getByText("Termite protection notice")).toBeInTheDocument();
  tab("Finish");
  expect(part("Notice").getByText("WDO inspection date and the address. Leave the treatment lines blank")).toBeInTheDocument();
});

it("offers the flashlight and the Milwaukee light as one row to swipe", () => {
  const slides = within(screen.getByRole("list", { name: "Light: use either" })).getAllByRole("listitem");
  expect(slides.map((slide) => slide.textContent)).toEqual(["Flashlight", "Milwaukee light"]);
  expect(screen.getByText("1 of 2")).toBeInTheDocument();
});

it("walks the report in the order of the state form's five sections", () => {
  tab("Finish");
  expect(part("Report").getAllByRole("listitem").map((row) => row.textContent[0])).toEqual(["1", "2", "3", "4", "5"]);
});

it("probes only where there are signs, and writes down what was blocked", () => {
  tab("Inspect");
  expect(part("How").getByText("Look first. Probe or tap only where you see signs")).toBeInTheDocument();
  expect(part("How").getByText(/^Blocked, locked, too hot or not safe: photo, place and reason/)).toBeInTheDocument();
});

it("goes in where the industry baseline says there is room, and looks in from the opening where there is not", () => {
  tab("Inspect");
  const room = part("Big enough to go in");
  for (const size of [/^20 by 20 in/, "48 in high, 22 in wide", "16 in high, 24 in wide", "24 in"]) expect(room.getByText(size)).toBeInTheDocument();
  expect(room.getByText(/^Look in with the light/)).toBeInTheDocument();
});

it("reports the five the state counts, and leaves mold and carpenter ants off", () => {
  tab("Identify");
  expect(part("Goes on the report").getAllByRole("listitem")).toHaveLength(5);
  expect(part("Not a WDO").getByText("Surface mold")).toBeInTheDocument();
  expect(part("Not a WDO").getByText("Carpenter ants and carpenter bees")).toBeInTheDocument();
});

it("puts an exit hole under both evidence and damage, and an old bait station under neither", () => {
  tab("Identify");
  expect(part("Which box").getByText("Exit holes go in both").parentElement).toHaveTextContent("Evidence and Damage");
  expect(part("Which box").getByText(/^Bait stations, drill holes or stickers/).parentElement).toHaveTextContent("Old treatment");
});

it("finishes with the notice posted and no guarantee or disclaimer on the form", () => {
  tab("Finish");
  expect(part("Notice").getByText("On the electrical panel")).toBeInTheDocument();
  for (const line of ["Any guarantee or warranty", "Your own disclaimer"]) expect(part("Do not write").getByText(line)).toBeInTheDocument();
});

it("the yellow button walks to the last step and then goes away", () => {
  for (const step of ["Check", "Inspect", "Identify", "Finish"]) fireEvent.click(screen.getByRole("button", { name: step }));
  expect(screen.getByRole("tab", { name: "Finish" })).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("button", { name: "Finish" })).not.toBeInTheDocument();
});
