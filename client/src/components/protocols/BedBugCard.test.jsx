// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import BedBugCard from "./BedBugCard";

afterEach(cleanup);
const GEAR = Object.fromEntries(["flashlight", "interceptor_cups", "gloves", "bulb_duster", "screwdriver", "vacuum", "bags", "respirator", "safety_glasses", "encasement"].map((key) => [key, { name: key, photo: null }]));
GEAR.bg_sprayer = { name: "B&G sprayer", photo: null, steps: [{ title: "Start", lines: ["Pump it up"], ordered: true }] };
const TREATMENT = { parts: ["Bring", "Check", "Mix", "Treat", "Finish"], nextDay: "2027-01-11", gear: GEAR, mix: { name: "MGK Crossfire Bed Bug Concentrate", amount: 13, unit: "fl oz" }, dust: { name: "CimeXa Insecticide Dust", dose: "2 oz per 100 sq ft" } };
const FIRST = { ...TREATMENT, visit: 2 };
const FOLLOW_UP = { ...TREATMENT, visit: 3 };
const show = (card) => render(<BedBugCard card={card} />);
const tab = (name) => fireEvent.click(screen.getByRole("tab", { name }));
const selected = (name) => expect(screen.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
const card = (title) => within(screen.getByRole("region", { name: title }));

it("lists what to bring to treatment 1, and the sprayer opens how to run it", () => {
  show(FIRST);
  expect(card("Dust").getByText("2 oz per 100 sq ft")).toBeInTheDocument();
  expect(card("Bed").getByText("Bags for the vacuum waste")).toBeInTheDocument();
  expect(card("Safety").getByText("Long sleeves, long pants, shoes and socks")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /B&G sprayer/ }));
  expect(screen.getByText("Pump it up")).toBeInTheDocument();
});

it("measures each fill as the label does, from the program's gallon", () => {
  show(FIRST);
  tab("Mix");
  for (const amount of ["3.2 fl oz", "6.5 fl oz", "13 fl oz"]) expect(card("Crossfire").getByText(amount)).toBeInTheDocument();
});

it("walks treatment 1 from step to step, and ends with the day of the next visit, or to book it", () => {
  show(FIRST);
  for (const next of ["Check", "Mix", "Treat", "Finish"]) { fireEvent.click(screen.getByRole("button", { name: next })); selected(next); }
  expect(card("Next visit").getByText("January 11")).toBeInTheDocument();
  cleanup();
  show({ ...FIRST, nextDay: null });
  tab("Finish");
  expect(card("Next visit").getByText("Book it for 14 days from today")).toBeInTheDocument();
});

it("always treats on day 14", () => {
  show(FOLLOW_UP);
  selected("Day 14");
  tab("Check");
  expect(card("Prep is done").getByText("Clutter cleared from the bed")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Mix" }));
  tab("Treat");
  expect(card("Treat").getByText("The bed, the frame, every spot that had bugs last time, and anything new")).toBeInTheDocument();
});

it("after day 14 sprays nothing unless something is found: what the technician finds picks the next step", () => {
  show(FOLLOW_UP);
  tab("Later");
  tab("Check");
  expect(screen.queryByRole("button", { name: "Mix" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Nothing/ }));
  selected("Finish");
  expect(card("Next visit").getByText("Not after the third clear check")).toBeInTheDocument();
  tab("Check");
  fireEvent.click(screen.getByRole("button", { name: /^Live bugs or fresh eggs.*call the office before you spray/ }));
  selected("Mix");
  tab("Treat");
  expect(card("Prep is done").getByText("Clutter cleared from the bed")).toBeInTheDocument();
  expect(card("Treat").getByText("Only where you found bugs or eggs")).toBeInTheDocument();
  expect(card("Treat").getByText("Only where it was cleaned away, in cracks you did not spray")).toBeInTheDocument();
  expect(card("Never").getByText("Dust a mattress, where people sleep, or what people touch")).toBeInTheDocument();
});

it("grades an inspection, with nothing to mix or treat", () => {
  show({ parts: ["Bring", "Check", "Grade", "Finish"], visit: 1, nextDay: null, mix: null, dust: null, gear: GEAR });
  expect(screen.queryByRole("tab", { name: "Mix" })).not.toBeInTheDocument();
  tab("Grade");
  expect(card("Grade").getByText("3 treatments")).toBeInTheDocument();
  expect(card("Heavy, if any").getByText("2 or more rooms")).toBeInTheDocument();
});

it("brings no lidded bin, to an inspection or a treatment", () => {
  for (const visit of [FIRST, FOLLOW_UP, { parts: ["Bring", "Check", "Grade", "Finish"], visit: 1, nextDay: null, mix: null, dust: null, gear: GEAR }]) {
    show(visit);
    expect(screen.queryByText(/lidded bin/i)).not.toBeInTheDocument();
    cleanup();
  }
});
