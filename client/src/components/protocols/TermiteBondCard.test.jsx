// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import StepCard from "./StepCard";

afterEach(cleanup);
const show = (tab, coverage = null) => {
  render(<StepCard of={{ termiteBond: { parts: ["Explain", "Offer", "Renew", "Terms"], coverage } }} />);
  fireEvent.click(screen.getByRole("tab", { name: tab }));
};
const part = (title) => within(screen.getByRole("region", { name: title }));

it("shows the home's bond and the day it ends", () => {
  show("Explain", { kind: "bond", years: 5, ends: "2030-06-01" });
  expect(part("This home").getByText("5 years")).toBeInTheDocument();
  expect(part("This home").getByText("June 1, 2030")).toBeInTheDocument();
});

it("says nothing about a bond when none is on record", () => {
  show("Explain");
  expect(screen.queryByRole("region", { name: "This home" })).toBeNull();
});

it("says the bond treats again for free and repairs new damage up to its limit", () => {
  show("Explain");
  expect(part("Say").getByText(/we treat again at no charge/)).toBeInTheDocument();
  expect(part("Say").getByText(/we repair it, up to \$1,000,000 in total/)).toBeInTheDocument();
  expect(part("Not covered").getByText("Damage from before the bond")).toBeInTheDocument();
  expect(part("Not covered").getByText("Drywood termites and other pests")).toBeInTheDocument();
});

it("promises repair on a home that signed the repair agreement", () => {
  show("Explain", { kind: "bond", years: 5, ends: "2030-06-01", repairs: true });
  expect(part("Say").getByText(/we repair it, up to \$1,000,000 in total/)).toBeInTheDocument();
});

it.each([["was signed before repair was added", { kind: "bond", years: 5, ends: "2030-06-01", repairs: false }], ["could not be read", undefined]])("never promises repair on a bond that %s", (_, coverage) => {
  render(<StepCard of={{ termiteBond: { parts: ["Explain", "Offer", "Renew", "Terms"], coverage } }} />);
  expect(part("Say").getByText(/we treat again at no charge/)).toBeInTheDocument();
  expect(part("Call the office").getByText("If they ask about repairs")).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/we repair|\$1,000,000/);
});

it("never promises repair on a yearly agreement", () => {
  show("Explain", { kind: "agreement", years: null, ends: "2027-06-01" });
  expect(part("Not covered").getByText("Any repair, old or new damage")).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/we repair/);
});

it("never lets the technician call the bond insurance, full or unlimited", () => {
  show("Offer");
  for (const line of ["Call it insurance", "Say “full” or “unlimited”"]) expect(part("Do not").getByText(line)).toBeInTheDocument();
});

it("leaves the price to the office", () => {
  show("Offer");
  expect(part("Do not").getByText("Give a price or a discount")).toBeInTheDocument();
  expect(document.body.textContent.replace("$1,000,000", "")).not.toMatch(/\$\d/);
});

it("says what the office does with Yes, No and Unsure", () => {
  show("Renew");
  const answers = part("Save their answer");
  for (const answer of ["Yes", "No", "Unsure"]) expect(answers.getByText(answer)).toBeInTheDocument();
});

it("gives 30 days' notice of a higher price and moves the bond to a new owner for free", () => {
  show("Renew");
  expect(part("If the price goes up").getByText("The office tells them 30 days before")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Terms" }));
  expect(part("Selling the home").getByText("We inspect again first. No fee")).toBeInTheDocument();
});

it("says only a missed payment ends the bond, and the rest can stop a claim", () => {
  show("Terms");
  expect(part("Ends the bond").getAllByRole("listitem")).toHaveLength(1);
  expect(part("Ends the bond").getByText("A missed payment")).toBeInTheDocument();
  expect(part("Can stop a claim, if it is the main cause").getByText("Another company treating the house")).toBeInTheDocument();
});
