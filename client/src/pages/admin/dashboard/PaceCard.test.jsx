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
  const [revenue, visits, customers] = within(screen.getByRole("list", { name: "This month's pace" })).getAllByRole("listitem");
  expect(revenue).toHaveTextContent("Revenue$9,000 last month$8,100↓ 10%");
  expect(visits).toHaveTextContent("Visits done50 last month60↑ 20%");
  expect(customers).toHaveTextContent(/^New customers0 last month5$/);
});

it("a feed without totals is unavailable, never a zero", () => {
  render(<PaceCard data={{ deltas: {}, period: {}, against: {} }} pending={false} />);
  expect(screen.getByText("Could not load this month's pace.")).toBeInTheDocument();
  expect(screen.queryByRole("listitem")).toBeNull();
});
