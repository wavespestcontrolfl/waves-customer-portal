// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DashboardTab } from "./DashboardTab";

afterEach(cleanup);

const show = (funnel) => render(
  <DashboardTab
    month={{
      funnel: { clicks: 60, uniqueClicks: 50, referrals: 15, clickToReferralRate: 30, conversionRate: 40, converted: 6, pending: 5, lost: 4, ...funnel },
      financial: { totalMonthlyValue: 385, estimatedAnnualRevenue: 4620 },
    }}
    queue={[]} promoters={[]} errors={{}}
  />,
);
const names = () => screen.getAllByRole("listitem").map((row) => row.textContent);

it("shows the month from clicks to converted, then where the referrals stand", () => {
  show();
  expect(names()).toEqual([
    "Clicks60 · 50 unique", "Referrals15 · 30% of unique clicks", "Converted6 · 40% of referrals",
    "Converted 6", "Pending 5", "Lost 4",
  ]);
});

it("names the referrals that are in none of the three counts", () => {
  show({ pending: 3 });
  expect(names()).toContain("Other 2");
});

it("leaves the split out when there are no referrals", () => {
  show({ referrals: 0, converted: 0, pending: 0, lost: 0 });
  expect(screen.queryByText("Where they stand")).not.toBeInTheDocument();
});
