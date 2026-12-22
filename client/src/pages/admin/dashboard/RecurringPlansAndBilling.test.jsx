// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RecurringPlansToggleCard from "./RecurringPlansToggleCard";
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

describe("RecurringPlansToggleCard", () => {
  const recurringPlansBridge = {
    today: "2026-11-27",
    reconstructed: true,
    basis: "customers_lifecycle",
    summary: { customers: 249, monthly: 13320, byLane: { per_application: 190, annual_prepay: 45, monthly_membership: 14 } },
    months: [
      { month: "2026-10-01", label: "Oct ’26", inProgress: false, reconstructed: true, monthly: 13100, customers: 245, added: { monthly: 350, count: 6 }, lost: { monthly: 120, count: 2 }, net: 230 },
      { month: "2026-11-01", label: "Nov ’26", inProgress: true, reconstructed: true, monthly: 13320, customers: 249, added: { monthly: 300, count: 5 }, lost: { monthly: 80, count: 1 }, net: 220 },
    ],
  };
  const mrrTrend = { trend: [{ month: "2026-11", mrr: 1100, customers: 14 }], avg_growth_pct: 4 };
  const mrrBridge = {
    months: [{
      month: "2026-11-01", label: "Nov ’26", degraded: false, inProgress: true,
      startMrr: 1050, endMrr: 1100, net: 50,
      new: { mrr: 50, count: 1 }, reactivated: { mrr: 0, count: 0 },
      expansion: { mrr: 0, count: 0 }, contraction: { mrr: 0, count: 0 },
      churned: { mrr: 0, count: 0 },
    }],
    snapshotStart: "2026-06-01",
  };

  it("defaults to All recurring plans (clearly labeled distinct from MRR) and toggles to Monthly dues", () => {
    render(
      <RecurringPlansToggleCard
        recurringPlansBridge={recurringPlansBridge}
        mrrTrend={mrrTrend}
        mrrBridge={mrrBridge}
        pending={{}}
        onRetry={vi.fn()}
      />,
    );

    expect(screen.getByText("Recurring plans trend")).toBeInTheDocument();
    expect(screen.getByText("Recurring plans movement")).toBeInTheDocument();
    expect(screen.getByText(/249 active plans/)).toBeInTheDocument();
    expect(screen.getByText("reconstructed · all billing types")).toBeInTheDocument();
    // The sentence under the chart counts the same plans as the movement card beside it.
    expect(screen.getByText(/\$300 new recurring revenue vs \$80 lost this month — net \+\$220\./)).toBeInTheDocument();

    // The newest month is first and open; another month shows its own movement.
    const months = within(screen.getByRole("tablist", { name: "Month" }));
    expect(months.getAllByRole("tab").map((b) => b.textContent)).toEqual(["Nov ’26", "Oct ’26"]);
    expect(screen.getByText("in progress")).toBeInTheDocument();
    expect(rowsText()).toEqual(["Added plans (5)+$300", "Lost plans (1)−$80"]);
    expect(screen.getByText("Net").nextSibling).toHaveTextContent("+$220");
    fireEvent.click(months.getByRole("tab", { name: "Oct ’26" }));
    expect(screen.queryByText("in progress")).not.toBeInTheDocument();
    expect(rowsText()).toEqual(["Added plans (6)+$350", "Lost plans (2)−$120"]);
    // Arrow keys move between months too.
    fireEvent.keyDown(months.getByRole("tab", { name: "Oct ’26" }), { key: "ArrowLeft" });
    expect(months.getByRole("tab", { name: "Nov ’26" })).toHaveAttribute("aria-selected", "true");
    expect(rowsText()).toEqual(["Added plans (5)+$300", "Lost plans (1)−$80"]);

    fireEvent.click(screen.getByRole("tab", { name: "Monthly dues" }));
    expect(screen.getByText("Monthly dues trend")).toBeInTheDocument();
    expect(screen.getByText("Monthly dues movement")).toBeInTheDocument();
  });

  it("keeps a card that was opened on a phone open when the scope changes", () => {
    vi.stubGlobal("innerWidth", 390);
    const { container } = render(<MemoryRouter><RecurringPlansToggleCard recurringPlansBridge={recurringPlansBridge} mrrTrend={{ trend: [] }} mrrBridge={{ months: [] }} /></MemoryRouter>);
    const movement = container.querySelectorAll("details")[1];
    movement.open = true;
    fireEvent.click(screen.getByRole("tab", { name: "Monthly dues" }));
    expect(within(movement).getByText("Monthly dues movement")).toBeInTheDocument();
    expect(movement).toBeInTheDocument();
    expect(movement.open).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("MrrBridgeCard", () => {
  const none = { mrr: 0, count: 0 };
  const month = { month: "2026-11-01", label: "Nov ’26", startMrr: 1000, endMrr: 1030, net: 30, new: { mrr: 50, count: 1 }, reactivated: none, expansion: { mrr: 10, count: 2 }, contraction: { mrr: 5, count: 1 }, churned: { mrr: 25, count: 1 } };

  it("walks from start to end with a sign on every movement", () => {
    render(<MrrBridgeCard bridge={{ months: [month], snapshotStart: "2026-06-01" }} />);
    expect(rowsText()).toEqual([
      "Start$1,000", "New customers (1)+$50", "Reactivated$0", "Expansion (2)+$10", "Contraction (1)−$5", "Churned (1)−$25", "End$1,030",
    ]);
    expect(screen.queryByText(/Approximate/)).not.toBeInTheDocument();
  });

  it("says a month without customer snapshots is approximate, and shows only what was added and lost", () => {
    render(<MrrBridgeCard bridge={{ months: [{ ...month, degraded: true }], snapshotStart: "2026-06-01" }} />);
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
