// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import StepCard from "./StepCard";

afterEach(cleanup);
const NAMES = { flashlight: "Flashlight", headlamp: "Milwaukee light", screwdriver: "6-in-1 screwdriver", ladder: "Ladder", tape_measure: "Tape measure", gloves: "Gloves", safety_glasses: "Safety glasses", wdo_notice: "Termite protection notice" };
const gear = Object.fromEntries(Object.entries(NAMES).map(([key, name]) => [key, { name, photo: null }]));
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const part = (title) => within(screen.getByRole("region", { name: title }));
beforeEach(() => { render(<StepCard of={{ termiteInspection: { parts: ["Bring", "Check", "Inspect", "Identify", "Finish"], gear } }} />); });

it("offers the flashlight and the Milwaukee light as one row to swipe", () => {
  const slides = within(screen.getByRole("list", { name: "Light: use either" })).getAllByRole("listitem");
  expect(slides.map((slide) => slide.textContent)).toEqual(["Flashlight", "Milwaukee light"]);
});

it("sends a home sale to the office before the inspection, as that is a WDO", () => {
  tab("Check");
  expect(part("Call the office before you inspect").getByText("That is a WDO inspection")).toBeInTheDocument();
});

it("looks outside, in the garage, inside, in the attic and in the crawlspace", () => {
  tab("Inspect");
  for (const place of ["Garage", "Inside, every room and closet", "Attic", "Crawlspace"]) expect(screen.getByRole("region", { name: place })).toBeInTheDocument();
});

it("tells a termite with wings from an ant, and live termites from old damage", () => {
  tab("Identify");
  expect(part("Termites").getByText(/^Straight antennae/)).toBeInTheDocument();
  expect(part("Not termites").getByText(/^Bent antennae/)).toBeInTheDocument();
  expect(part("Which one").getAllByRole("listitem")).toHaveLength(3);
});

it("finishes with what Complete service waits for: the notice, what was found and what could not be checked", () => {
  tab("Finish");
  expect(part("Notice").getByText("Termite protection notice")).toBeInTheDocument();
  expect(part("Notice").getByText(/Leave the treatment lines blank/)).toBeInTheDocument();
  expect(part("Say in your note").getByText("Checked everywhere, or what you could not check and why")).toBeInTheDocument();
  expect(part("Termites found").getByText("The office checks and sends it")).toBeInTheDocument();
  expect(screen.queryByText(/FDACS|state form/)).not.toBeInTheDocument();
});
