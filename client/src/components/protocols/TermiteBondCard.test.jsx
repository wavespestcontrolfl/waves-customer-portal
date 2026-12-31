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

it("says the bond treats again for free and never pays for repairs", () => {
  show("Explain");
  expect(part("Say").getByText(/we treat again at no extra charge/)).toBeInTheDocument();
  expect(part("Not covered").getByText("Any repair, old or new damage")).toBeInTheDocument();
  expect(part("Not covered").getByText("Drywood termites and other pests")).toBeInTheDocument();
});

it("leaves the price to the office", () => {
  show("Offer");
  expect(part("Do not").getByText("Give a price or a discount")).toBeInTheDocument();
  expect(document.body.textContent).not.toMatch(/\$\d/);
});

it("says what the office does with Yes, No and Unsure", () => {
  show("Renew");
  const answers = part("Save their answer");
  for (const answer of ["Yes", "No", "Unsure"]) expect(answers.getByText(answer)).toBeInTheDocument();
});

it("says a missed payment can end the bond", () => {
  show("Terms");
  expect(part("Can end the bond").getByText("A missed payment")).toBeInTheDocument();
});
