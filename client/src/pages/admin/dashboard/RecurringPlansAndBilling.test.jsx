// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import MonthlyDuesCards from "./MonthlyDuesCards";
import BillingHealthPanel from "./BillingHealthPanel";
import MrrBridgeCard from "./MrrBridgeCard";

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  global.ResizeObserver = global.ResizeObserver || FakeResizeObserver;
});
afterEach(cleanup);
const rowsText = () => screen.getAllByRole("listitem").map((row) => row.textContent);

const none = { mrr: 0, count: 0 };
const month = { month: "2026-11-01", label: "Nov ’26", startMrr: 1000, endMrr: 1030, net: 30, new: { mrr: 50, count: 1 }, reactivated: none, expansion: { mrr: 10, count: 2 }, contraction: { mrr: 5, count: 1 }, churned: { mrr: 25, count: 1 } };

describe("MonthlyDuesCards", () => {
  it("shows the dues trend with its growth, and what moved them", () => {
    render(<MonthlyDuesCards mrrTrend={{ trend: [{ month: "2026-11", mrr: 1100, customers: 14 }], avg_growth_pct: 4 }} mrrBridge={{ months: [] }} />);
    expect(screen.getByText("Monthly dues grow 4% a month on average")).toBeInTheDocument();
    expect(screen.getByText("Monthly dues trend · last 12 months")).toBeInTheDocument();
    expect(screen.getByText("Monthly dues movement")).toBeInTheDocument();
    expect(screen.getByText("No recurring-plan movement yet")).toBeInTheDocument();
  });

  it("opens on the newest month, and its headline follows the month picked", () => {
    const newest = { ...month, month: "2026-12-01", label: "Dec ’26", net: -12 };
    render(<MonthlyDuesCards mrrBridge={{ months: [month, newest] }} />);
    expect(screen.getByText("Dues are down $12 a month in Dec ’26")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Nov ’26", hidden: true }));
    expect(screen.getByText("Dues are up $30 a month in Nov ’26")).toBeInTheDocument();
    expect(screen.queryByText(/in Dec ’26/)).not.toBeInTheDocument();
  });
});

describe("MrrBridgeCard", () => {
  it("walks from start to end with a sign on every movement", () => {
    render(<MrrBridgeCard bridge={{ months: [month] }} month={month} />);
    expect(rowsText()).toEqual([
      "Start$1,000", "New customers (1)+$50", "Reactivated$0", "Expansion (2)+$10", "Contraction (1)−$5", "Churned (1)−$25", "End$1,030",
    ]);
    expect(screen.queryByText(/Approximate/)).not.toBeInTheDocument();
  });

  it("says a month without customer snapshots is approximate, and shows only what was added and lost", () => {
    const rebuilt = { ...month, degraded: true };
    render(<MrrBridgeCard bridge={{ months: [rebuilt] }} month={rebuilt} />);
    expect(rowsText()).toEqual(["Added (approx.) (1)+$50", "Lost (approx.) (1)−$25"]);
    expect(screen.getByText(/Approximate: rebuilt from customer records .* no\s+customer snapshots to compare\./)).toBeInTheDocument();
  });
});

describe("BillingHealthPanel", () => {
  it("shows coverage for all recurring plans and for monthly dues, what needs attention, and the recovery link", () => {
    render(
      <MemoryRouter>
        <BillingHealthPanel
          summary={{
            total_billable: 14,
            autopay_active: 12,
            autopay_chargeable: 10,
            autopay_unchargeable: 2,
            autopay_paused: 1,
            no_payment_method: 3,
            failed_last_30_days: 1,
            in_retry_queue: 0,
            escalated_last_30_days: 0,
            expiring_cards_60_days: 4,
            charged_this_month: 10,
            recurring_plans: { total: 249, autopay_chargeable: 175, uncovered: 74 },
          }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("All recurring plans autopay")).toBeInTheDocument();
    expect(screen.getByText("Monthly dues autopay (MRR lane)")).toBeInTheDocument();
    expect(screen.getByText("175 of 249 · 70%")).toBeInTheDocument();
    expect(screen.getByText("10 of 14 · 71%")).toBeInTheDocument();
    expect(screen.getByText("No card").parentElement).toHaveTextContent("No card3");
    expect(screen.getByText("Cards expiring (60d)")).toBeInTheDocument();
    expect(screen.queryByText("Escalated")).not.toBeInTheDocument();
    expect(screen.queryByText("Healthy")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open billing recovery/ })).toHaveAttribute("href", "/admin/billing-recovery?tab=at-risk");
  });
});
