// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import PaceCard from "./PaceCard";

afterEach(cleanup);
const totals = (revenue, servicesCompleted, newCustomers) => ({ totals: { revenue, servicesCompleted, newCustomers } });

it("shows each number beside the same days last month, and no change where last month had none", () => {
  render(<PaceCard data={{
    period: totals(8100, 60, 5), against: totals(9000, 50, 0), deltas: { revenue: -10, servicesCompleted: 20, newCustomers: null },
  }} />);
  const [revenue, visits, customers] = within(screen.getByRole("group", { name: "This month's pace" })).getAllByRole("list");
  expect(revenue).toHaveTextContent("Revenue$8,100, down 10%Last month$9,000");
  expect(visits).toHaveTextContent("Visits done60, up 20%Last month50");
  expect(customers).toHaveTextContent(/^New customers5Last month0$/);
});

it("claims no change when this month has run more days than last month had", () => {
  const window = (from, to, rest) => ({ from, to, ...rest });
  render(<PaceCard data={{
    period: window("2027-03-01", "2027-03-31", totals(8100, 60, 5)), against: window("2027-02-01", "2027-02-28", totals(9000, 50, 4)),
    deltas: { revenue: -10, servicesCompleted: 20, newCustomers: 25 },
  }} />);
  expect(screen.getByText("This month has run 31 days, and last month had 28")).toBeInTheDocument();
  expect(screen.queryByText(/ahead|behind|, up|, down/)).not.toBeInTheDocument();
  expect(screen.getByText("$8,100")).toBeInTheDocument();
});

it("a feed without totals is unavailable, never a zero", () => {
  render(<PaceCard data={{ deltas: {}, period: {}, against: {} }} pending={false} />);
  expect(screen.getByText("Could not load this month's pace.")).toBeInTheDocument();
  expect(screen.queryByRole("listitem")).toBeNull();
});
