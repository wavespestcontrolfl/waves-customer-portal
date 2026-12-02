// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import ReportsTab from "./ReportsTab";

vi.mock("./api", () => ({
  getJson: vi.fn(),
  formatCents: (cents) => {
    const n = Number(cents || 0) / 100;
    const abs = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n < 0 ? `($${abs})` : `$${abs}`;
  },
}));

import { getJson } from "./api";

describe("ReportsTab CashFlowView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders Non-Cash Owner-Paid Expenses reconciling line when nonzero and omits it when zero", async () => {
    getJson.mockResolvedValueOnce({
      from: "2026-10-01",
      to: "2026-10-31",
      operating: {
        net_income_cents: -24999,
        depreciation_addback_cents: 0,
        disposal_gain_loss_adjustment_cents: 0,
        owner_contributed_expense_adjustment_cents: 24999,
        working_capital: [],
        total_cents: 0,
      },
      investing: { items: [], total_cents: 0 },
      financing: { items: [], total_cents: 0 },
      non_cash_investing_financing: [{ entry_id: "je-1", amount_cents: 24999 }],
      summary: {
        net_cash_change_cents: 0,
        beginning_cash_cents: 100000,
        ending_cash_cents: 100000,
        discrepancy_cents: 0,
        reconciles_to_cash: true,
      },
    });

    const { unmount } = render(<ReportsTab initialReportType="cash-flow" />);
    await waitFor(() => {
      expect(screen.getByText("Non-Cash Owner-Paid Expenses")).toBeInTheDocument();
    });
    expect(screen.getByText("$249.99")).toBeInTheDocument();
    expect(screen.getByText("($249.99)")).toBeInTheDocument();
    expect(screen.getByText("Reconciles to Cash")).toBeInTheDocument();
    unmount();

    getJson.mockResolvedValueOnce({
      from: "2026-10-01",
      to: "2026-10-31",
      operating: {
        net_income_cents: 50000,
        depreciation_addback_cents: 0,
        disposal_gain_loss_adjustment_cents: 0,
        owner_contributed_expense_adjustment_cents: 0,
        working_capital: [],
        total_cents: 50000,
      },
      investing: { items: [], total_cents: 0 },
      financing: { items: [], total_cents: 0 },
      non_cash_investing_financing: [],
      summary: {
        net_cash_change_cents: 50000,
        beginning_cash_cents: 100000,
        ending_cash_cents: 150000,
        discrepancy_cents: 0,
        reconciles_to_cash: true,
      },
    });

    render(<ReportsTab initialReportType="cash-flow" />);
    await waitFor(() => {
      expect(screen.getByText("Net Income")).toBeInTheDocument();
    });
    expect(screen.queryByText("Non-Cash Owner-Paid Expenses")).not.toBeInTheDocument();
  });
});
