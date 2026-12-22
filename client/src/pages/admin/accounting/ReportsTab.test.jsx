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
  ACCOUNT_TYPE_LABELS: { asset: "Assets", liability: "Liabilities" },
}));

import { getJson, downloadCsv } from "./api";
import { fireEvent } from "@testing-library/react";

describe("ReportsTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders owner-paid expenses reconciling line when nonzero and omits it when zero", async () => {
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

    const { unmount } = render(<ReportsTab reportType="cash-flow" />);
    await waitFor(() => {
      expect(screen.getByText("Expenses the owner paid")).toBeInTheDocument();
    });
    expect(screen.getByText("$249.99")).toBeInTheDocument();
    expect(screen.getByText("($249.99)")).toBeInTheDocument();
    expect(screen.getByText("Matches the cash accounts")).toBeInTheDocument();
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

    render(<ReportsTab reportType="cash-flow" />);
    await waitFor(() => {
      expect(screen.getByText("Net income")).toBeInTheDocument();
    });
    expect(screen.queryByText("Expenses the owner paid")).not.toBeInTheDocument();
  });

  it("lists the trial balance one line per account under its type, with the word debit or credit", async () => {
    getJson.mockResolvedValueOnce({
      as_of: "2026-12-19", balanced: true, out_of_balance_cents: 0, total_debit_cents: 150000, total_credit_cents: 150000,
      rows: [
        { id: "a1", code: "1010", name: "Operating Checking", account_type: "asset", debit_balance_cents: 150000, credit_balance_cents: 0 },
        { id: "a2", code: "1100", name: "Accounts Receivable", account_type: "asset", debit_balance_cents: 0, credit_balance_cents: 0 },
        { id: "l1", code: "2000", name: "Credit Cards", account_type: "liability", debit_balance_cents: 0, credit_balance_cents: 150000 },
      ],
    });

    render(<ReportsTab reportType="trial-balance" />);
    const checking = (await screen.findByText("Operating Checking")).closest("tr");
    expect(checking).toHaveTextContent("1010");
    expect(checking).toHaveTextContent("$1,500.00 debit");
    expect(screen.getByText("Credit Cards").closest("tr")).toHaveTextContent("$1,500.00 credit");
    expect(screen.getByText("Accounts Receivable").closest("tr")).toHaveTextContent(/\$0\.00$/);
    expect(screen.getAllByText("Assets")).toHaveLength(1);
    expect(screen.getByText("Liabilities")).toBeInTheDocument();
    expect(screen.getByText("Total debits").closest("tr")).toHaveTextContent("$1,500.00");
    expect(screen.getByText("Total credits").closest("tr")).toHaveTextContent("$1,500.00");
    expect(screen.getByText("As of 12/19/2026")).toBeInTheDocument();
  });

  it("exports the active report CSV and the ledger CSV via authenticated downloadCsv", async () => {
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

    render(<ReportsTab reportType="pnl" />);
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

    fireEvent.click(screen.getByRole("button", { name: "Ledger CSV" }));
    await waitFor(() => {
      expect(downloadCsv).toHaveBeenCalledWith(
        expect.stringMatching(/^\/reports\/journal-entries\/export\.csv\?from=.*&to=.*$/),
        expect.stringMatching(/^waves-gl-journal-entries-.*\.csv$/),
      );
    });
  });

  it("omits hidden from-date when exporting the ledger CSV from the point-in-time balance sheet", async () => {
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

    render(<ReportsTab reportType="balance-sheet" />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Ledger CSV" })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Ledger CSV" }));
    await waitFor(() => {
      expect(downloadCsv).toHaveBeenCalledWith(
        expect.stringMatching(/^\/reports\/journal-entries\/export\.csv\?to=[^&]+$/),
        expect.stringMatching(/^waves-gl-journal-entries-.*\.csv$/),
      );
    });
  });

  const pnl = (from, to, extra = {}) => ({
    from, to, basis: "accrual",
    sections: {
      revenue: [{ id: "rev", code: "4000", name: "Residential pest", amount_cents: 100000, deductible_pct: 100 }],
      cogs: [{ id: "chem", code: "5200", name: "Chemicals", amount_cents: 25000, deductible_pct: 100 }],
      expenses: [{ id: "meals", code: "6100", name: "Meals", amount_cents: 5000, schedule_c_line: "24b", deductible_pct: 50 }],
    },
    totals: {
      revenue_cents: 100000, cogs_cents: 25000, gross_profit_cents: 75000, operating_expenses_cents: 5000,
      ebitda_cents: 70000, net_income_cents: 70000, ...extra,
    },
  });

  it("shows profit and loss sections with tax notes", async () => {
    getJson.mockResolvedValueOnce(pnl("2026-11-01", "2026-11-30"));
    render(<ReportsTab />);
    expect(await screen.findByText("Gross profit")).toBeVisible();
    expect(screen.getByText("11/1/2026 to 11/30/2026, accrual basis")).toBeVisible();
    expect(screen.getByRole("button", { name: /Cost of goods sold/ })).toHaveTextContent("25.0%");
    expect(screen.getByText("6100, Schedule C line 24b, 50% deductible")).toBeVisible();
  });

  it("lists what blocks the close in the packet", async () => {
    getJson.mockResolvedValueOnce({ exceptions: ["Stripe clearing is not zero"], pnlAccrual: { totals: { net_income_cents: 100 } }, unreviewedBankCount: 3 });
    render(<ReportsTab reportType="monthly-packet" linkedMonth="2026-11" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Stripe clearing is not zero");
    expect(getJson).toHaveBeenCalledWith("/reports/monthly-packet?month=2026-11");
    expect(screen.queryByText("Ready to close")).toBeNull();
  });
});
