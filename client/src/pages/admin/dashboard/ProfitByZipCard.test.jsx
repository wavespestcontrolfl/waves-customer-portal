// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import ProfitByZipCard from "./ProfitByZipCard";

afterEach(cleanup);

it("one row a ZIP with its money, cancels and callbacks, and a loss shown as a loss", () => {
  render(<ProfitByZipCard data={{ zips: [
    { zip: "00001", revenue: 5400, profit: 3100, visits: 60, callbacks: 2, cancels: 1 },
    { zip: "Other", revenue: 100, profit: -40, visits: 3, callbacks: 0, cancels: 0 },
  ] }} />);
  const [first, other] = screen.getAllByRole("listitem");
  expect(first).toHaveTextContent("000011 cancel · 2 callbacks$3,100 profitof $5,400");
  expect(other).toHaveTextContent("Other0 cancels · 0 callbacks−$40 profitof $100");
});

it("says so when there are no visits", () => {
  render(<ProfitByZipCard data={{ zips: [] }} />);
  expect(screen.getByText("No completed visits")).toBeInTheDocument();
});
