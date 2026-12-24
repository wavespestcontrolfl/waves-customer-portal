// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import QuotePathPanel from "./QuotePathPanel";

afterEach(cleanup);

const report = {
  windowDays: 90, bookedDays: 14, paidDays: 30, minGroup: 30, existingCustomers: 2,
  rows: [
    { path: "form", label: "Quote request", people: 80, stillOpen: 7, priceSeen: 20, linkSent: 24, booked: 16, assessment: 12, paid: 15, paidOf: 60, small: false },
    { path: "wizard", label: "Quote wizard", people: 18, stillOpen: 0, priceSeen: 15, linkSent: 12, booked: 6, assessment: 1, paid: 0, paidOf: 0, small: true },
  ],
};
const rowOf = async (label) => within((await screen.findByText(label)).closest("tr"));

it("shows counts with a percent for a large group, and assessments apart from booked", async () => {
  render(<QuotePathPanel report={report} />);
  const form = await rowOf("Quote request");
  expect(form.getByText("16 of 80 (20%)")).toHaveAttribute("data-label", "Booked in 14 days");
  expect(form.getByText("12 of 80 (15%)")).toHaveAttribute("data-label", "Free assessment");
  expect(form.getByText("15 of 60 (25%)")).toHaveAttribute("data-label", "Paid in 30 days");
  expect(form.getByText("+7 too new to count")).toBeInTheDocument();
  expect(screen.getByText(/2 existing left out\./)).toBeInTheDocument();
});

it("gives no percent under 30 people and says the group is small", async () => {
  render(<QuotePathPanel report={report} />);
  const wizard = await rowOf("Quote wizard");
  expect(wizard.getByText("6 of 18")).toBeInTheDocument();
  expect(wizard.queryByText(/%/)).toBeNull();
  expect(wizard.getByText("Fewer than 30 people: too few to compare")).toBeInTheDocument();
  expect(wizard.getByText("--")).toHaveAttribute("data-label", "Paid in 30 days");
});
