// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import ReportsTab from "./ReportsTab";

vi.mock("./api", () => ({
  ACCOUNT_TYPE_LABELS: { asset: "Assets", liability: "Liabilities" },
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

// The page keeps the basis in the address; here it is plain state.
function Income({ start }) {
  const [basis, setBasis] = React.useState(start);
  return <ReportsTab reportType="pnl" basis={basis} onBasisChange={setBasis} />;
}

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
    await screen.findByText("Operating Checking");
    const row = (name) => screen.getByText(name).parentElement.parentElement;
    expect(row("Operating Checking")).toHaveTextContent("1010$1,500.00 debit");
    expect(row("Credit Cards")).toHaveTextContent("$1,500.00 credit");
    expect(row("Accounts Receivable")).toHaveTextContent(/\$0\.00$/);
    expect(screen.getByRole("button", { name: /^Assets/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Liabilities/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Assets/ })).toHaveTextContent("$1,500.00 debit");
    expect(row("Total debits")).toHaveTextContent("$1,500.00");
    expect(row("Total credits")).toHaveTextContent("$1,500.00");
    expect(screen.getByText("As of 12/19/2026")).toBeVisible();

    getJson.mockResolvedValueOnce({ opening_balance_cents: 0, closing_balance_cents: 150000, total: 0, transactions: [] });
    fireEvent.click(screen.getByRole("button", { name: /^Operating Checking/ }));
    expect((await screen.findByText("Closing balance")).nextSibling).toHaveTextContent("$1,500.00");
    expect(getJson.mock.calls.at(-1)[0]).toMatch(/^\/accounts\/a1\/register\?.*statement=trial-balance&to=[\d-]+$/);
  });

  it("exports the active report CSV and Ledger CSV via authenticated downloadCsv", async () => {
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

  it("omits hidden from-date when exporting Ledger CSV from point-in-time Balance Sheet", async () => {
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

  it("opens on last month and opens an account's register for the same dates", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-15T17:00:00Z") });
    try {
      getJson.mockResolvedValueOnce(pnl("2025-12-01", "2025-12-31"));
      render(<Income />);
      expect(await screen.findByText("Schedule C line 24b, 50% deductible", { exact: false })).toBeVisible();
      expect(getJson).toHaveBeenCalledWith("/reports/pnl?from=2025-12-01&to=2025-12-31&basis=accrual");
      expect(screen.getByLabelText("Period")).toHaveDisplayValue("December 2025");

      getJson.mockResolvedValueOnce({ opening_balance_cents: 900000, closing_balance_cents: 925000, total: 0, transactions: [] });
      fireEvent.click(screen.getByRole("button", { name: /^Chemicals/ }));
      expect((await screen.findByText("Total for these dates")).nextSibling).toHaveTextContent("$250.00");
      expect(screen.queryByText(/^Closing balance/)).toBeNull();
      expect(getJson.mock.calls.at(-1)[0]).toMatch(/^\/accounts\/chem\/register\?.*statement=pnl&from=2025-12-01&to=2025-12-31$/);

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      getJson.mockResolvedValueOnce(pnl("2025-10-01", "2025-12-31"));
      fireEvent.change(screen.getByLabelText("Period"), { target: { value: "last-quarter" } });
      expect(getJson.mock.calls.at(-1)[0]).toBe("/reports/pnl?from=2025-10-01&to=2025-12-31&basis=accrual");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not link cash-basis figures to accrual registers, or draw a split for a loss", async () => {
    getJson.mockResolvedValueOnce(pnl("2026-11-01", "2026-11-30"));
    render(<Income />);
    expect(await screen.findByText("Operating")).toBeVisible();
    getJson.mockResolvedValueOnce(pnl("2026-11-01", "2026-11-30", { net_income_cents: -500 }));
    expect(screen.getByText("11/1/2026 to 11/30/2026, accrual basis")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Basis"), { target: { value: "cash" } });
    expect(await screen.findAllByText("($5.00)")).toHaveLength(2);
    expect(screen.queryByText("Operating")).toBeNull();
    expect(screen.getByText("Chemicals")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Chemicals/ })).toBeNull();
  });

  it("waits for both custom dates and retries a failed load", async () => {
    getJson.mockRejectedValueOnce(new Error("Statement unavailable"));
    render(<Income />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Statement unavailable");
    getJson.mockResolvedValueOnce(pnl("2026-11-01", "2026-11-30"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Gross profit")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Period"), { target: { value: "custom" } });
    const calls = getJson.mock.calls.length;
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "" } });
    expect(screen.getByText("Choose the dates to see this statement.")).toBeVisible();
    expect(getJson).toHaveBeenCalledTimes(calls);
  });

  it("shows the tax figures as a third basis, to the cent, for the same dates as the other bases, and says why they differ", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-22T17:00:00Z") });
    const asked = [];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      asked.push(String(url).replace(/^\/api/, ""));
      return { ok: true, json: async () => ({
        startDate: "2026-12-01", endDate: "2026-12-22",
        revenue: { serviceRevenue: 1000.1, otherRevenue: 0, total: 1000.1, salesTaxCollected: 12.35 },
        cogs: { labor: 200, materials: 100.05, total: 300.05 }, grossProfit: 700.05,
        operatingExpenses: { categories: [{ name: "Fuel", amount: 80.29 }], total: 80.29 },
        deductions: { mileage: 0, depreciation: 1.15, depreciationComplete: false, total: 1.15 }, netIncome: 618.61,
        payroll: { checks: 1, wages: 180, employerTaxes: 20 },
        coverage: { note: "Refunds are not in yet." }, depreciationDisclosure: { note: "One asset is left out." },
        vehicleDeduction: { method: null, standardMileageComputed: 45.5 },
      }) };
    }));
    try {
      render(<Income start="tax" />);
      expect(await screen.findAllByText("$618.61")).toHaveLength(2);
      ["$1,000.10", "$300.05", "$700.05", "$80.29", "$12.35", "$1.15"].forEach((amount) => expect(screen.getAllByText(amount).length).toBeGreaterThan(0));
      ["70.0% of revenue", "61.9% of revenue"].forEach((margin) => expect(screen.getByText(margin)).toBeInTheDocument());
      expect(screen.getByText("Depreciation (incomplete)")).toBeVisible();
      expect(screen.getByText("From 1 pay check: wages $180.00, employer taxes $20.00")).toBeVisible();
      expect(screen.getByText("Refunds and card fees are missing. Sync them in Banking.")).toBeVisible();
      expect(screen.getByText("One asset is left out.")).toBeVisible();
      expect(screen.getByText(/Standard mileage for the period would be \$45.50/)).toBeVisible();
      expect(screen.getByText(/totals can differ from Accrual and Cash/)).toBeVisible();
      expect(getJson).not.toHaveBeenCalled();
      fireEvent.change(screen.getByLabelText("Period"), { target: { value: "last-year" } });
      await waitFor(() => expect(asked).toEqual([
        "/admin/tax/pnl?period=custom&start_date=2026-12-01&end_date=2026-12-22",
        "/admin/tax/pnl?period=custom&start_date=2025-01-01&end_date=2025-12-31",
      ]));

      getJson.mockResolvedValue(pnl("2025-01-01", "2025-12-31"));
      fireEvent.change(screen.getByLabelText("Basis"), { target: { value: "accrual" } });
      await waitFor(() => expect(getJson).toHaveBeenLastCalledWith("/reports/pnl?from=2025-01-01&to=2025-12-31&basis=accrual"));
      fireEvent.change(screen.getByLabelText("Period"), { target: { value: "custom" } });
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "2025-03-05" } });
      fireEvent.change(screen.getByLabelText("Basis"), { target: { value: "tax" } });
      expect(screen.getByLabelText("From")).toHaveValue("2025-03-05");
      await waitFor(() => expect(asked.at(-1)).toBe("/admin/tax/pnl?period=custom&start_date=2025-03-05&end_date=2025-12-31"));
    } finally {
      vi.useRealTimers();
      getJson.mockReset();
      vi.unstubAllGlobals();
    }
  });
});
