// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import BillingHealthPanel from "./BillingHealthPanel";

afterEach(cleanup);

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
