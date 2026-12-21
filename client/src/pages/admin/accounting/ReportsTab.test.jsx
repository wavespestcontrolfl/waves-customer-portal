// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import ReportsTab from "./ReportsTab";

vi.mock("./api", () => ({
  getJson: vi.fn(),
  downloadCsv: vi.fn().mockResolvedValue("waves-gl-cash-flow.csv"),
  formatCents: (cents) => {
    const n = Number(cents || 0) / 100;
    const abs = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n < 0 ? `($${abs})` : `$${abs}`;
  },
}));

import { getJson, downloadCsv } from "./api";
import { fireEvent } from "@testing-library/react";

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

  it("exports the active report CSV and GL Detail CSV via authenticated downloadCsv", async () => {
    getJson.mockResolvedValueOnce({
      from: "2026-01-01",
      to: "2026-12-19",
      basis: "accrual",
      sections: { revenue: [], cogs: [], expenses: [] },
      totals: {
        revenue_cents: 0,
        cogs_cents: 0,
        gross_profit_cents: 0,
        gross_margin_pct: 0,
        operating_expenses_cents: 0,
        ebitda_cents: 0,
        net_income_cents: 0,
        net_margin_pct: 0,
      },
    });

    render(<ReportsTab initialReportType="pnl" />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Export CSV" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => {
      expect(downloadCsv).toHaveBeenCalledWith(
        expect.stringMatching(/^\/reports\/pnl\/export\.csv\?from=.*&to=.*&basis=accrual$/),
        expect.stringMatching(/^waves-gl-pnl-.*\.csv$/),
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "GL Detail CSV" }));
    await waitFor(() => {
      expect(downloadCsv).toHaveBeenCalledWith(
        expect.stringMatching(/^\/reports\/journal-entries\/export\.csv\?from=.*&to=.*$/),
        expect.stringMatching(/^waves-gl-journal-entries-.*\.csv$/),
      );
    });
  });

  it("omits hidden from-date when exporting GL Detail CSV from point-in-time Balance Sheet", async () => {
    getJson.mockResolvedValueOnce({
      as_of: "2026-12-19",
      sections: { current_assets: [], fixed_assets: [], other_assets: [], current_liabilities: [], long_term_liabilities: [], equity: [] },
      totals: {
        balanced: true,
        current_assets_cents: 0,
        fixed_assets_net_cents: 0,
        total_assets_cents: 0,
        current_liabilities_cents: 0,
        total_liabilities_cents: 0,
        net_income_cents: 0,
        total_equity_cents: 0,
        liabilities_and_equity_cents: 0,
      },
    });

    render(<ReportsTab initialReportType="balance-sheet" />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "GL Detail CSV" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "GL Detail CSV" }));
    await waitFor(() => {
      expect(downloadCsv).toHaveBeenCalledWith(
        expect.stringMatching(/^\/reports\/journal-entries\/export\.csv\?to=[^&]+$/),
        expect.stringMatching(/^waves-gl-journal-entries-.*\.csv$/),
      );
    });
  });
});
