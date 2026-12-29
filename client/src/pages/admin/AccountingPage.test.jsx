// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import { BrowserRouter } from "react-router-dom";
import AccountingPage from "./AccountingPage";

function jsonResponse(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

describe("AccountingPage (QuickBooks-style General Ledger UI)", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
  _resetAdminReadCacheForTests();
    localStorage.setItem("waves_admin_token", "test-token");
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
    vi.restoreAllMocks();
    window.history.pushState({}, "", "/");
  });

  it("renders dark-gate notice cleanly when GATE_ACCOUNTING_GL is off", async () => {
    global.fetch = vi.fn((url) => {
      if (String(url).endsWith("/admin/accounting/status")) return jsonResponse({ enabled: false });
      return jsonResponse({ enabled: false }, 404);
    });

    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    expect((await screen.findAllByText("Turned off")).length).toBeGreaterThan(0);
  });

  it("retries an unavailable status without presenting the ledger as disabled", async () => {
    global.fetch = vi.fn()
      .mockImplementationOnce(() => jsonResponse({ error: "Status unavailable" }, 503))
      .mockImplementationOnce(() => jsonResponse({ enabled: false }));

    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    expect((await screen.findByRole("alert")).textContent).toContain("Status unavailable");
    expect(screen.queryByText("Turned off")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Turned off")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("allows an overview retry without losing the selected tab", async () => {
    let attempts = 0;
    global.fetch = vi.fn((url) => {
      if (url.endsWith("/status")) return jsonResponse({ enabled: true });
      if (url.endsWith("/overview")) {
        if (++attempts === 1) return jsonResponse({ error: "Summary unavailable" }, 503);
        return jsonResponse({ as_of: "2026-12-19", trial_balance_ok: true, balance_sheet_ok: true });
      }
      return jsonResponse({ accounts: [] });
    });

    window.history.pushState({}, "", "/admin/accounting?tab=coa");
    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    expect((await screen.findByRole("alert")).textContent).toContain("Summary unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Balanced, no months locked")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Accounts", current: "page" })).toBeTruthy();
  });

  it("renders the balance status, P&L statement, and Chart of Accounts register when enabled", async () => {
    global.fetch = vi.fn((url) => {
      const u = String(url);
      if (u.endsWith("/admin/accounting/status")) return jsonResponse({ enabled: true });
      if (u.endsWith("/admin/accounting/overview")) {
        return jsonResponse({
          as_of: "2026-11-27",
          posted_entries: 14,
          trial_balance_ok: true,
          balance_sheet_ok: true,
          cash_total_cents: 2936397,
          accounts_receivable_cents: 120000,
          sales_tax_payable_cents: 6300,
          unearned_revenue_cents: 45000,
          ytd: { net_income_cents: 4820000 },
          locked_through: "2026-10",
        });
      }
      if (u.includes("/admin/accounting/reports/pnl")) {
        return jsonResponse({
          from: "2026-01-01",
          to: "2026-11-27",
          basis: "accrual",
          sections: {
            revenue: [{ id: "a1", code: "4000", name: "Residential Pest & Mosquito Revenue", amount_cents: 9500000, deductible_pct: 100 }],
            cogs: [{ id: "a2", code: "5100", name: "Field Technician Wages", amount_cents: 3200000, deductible_pct: 100 }],
            expenses: [{ id: "a3", code: "6610", name: "Interest Expense (Non-Mortgage, Line 16b)", schedule_c_line: "16b", amount_cents: 75000, deductible_pct: 100 }],
          },
          totals: {
            revenue_cents: 9500000,
            cogs_cents: 3200000,
            gross_profit_cents: 6300000,
            gross_margin_pct: 66.32,
            operating_expenses_cents: 75000,
            ebitda_cents: 6300000,
            net_income_cents: 6225000,
            net_margin_pct: 65.53,
          },
        });
      }
      if (u.includes("/admin/accounting/accounts?includeInactive=true")) {
        return jsonResponse({
          accounts: [
            { id: "acc-1010", code: "1010", name: "Capital One Operating Checking", account_type: "asset", sub_type: "checking", balance_cents: 2500000, deductible_pct: 100 },
          ],
        });
      }
      if (u.includes("/admin/accounting/accounts/acc-1010/register")) {
        return jsonResponse({
          account: { id: "acc-1010", code: "1010", name: "Capital One Operating Checking" },
          opening_balance_cents: 2500000,
          closing_balance_cents: 2651397,
          total: 150,
          limit: 100,
          offset: 0,
          transactions: [
            { id: "l1", entry_id: "e1", entry_number: 7, entry_date: "2026-11-08", memo: "Stripe payout settled", debit_cents: 151397, credit_cents: 0, running_balance_cents: 2651397, reconciled: true },
          ],
        });
      }
      if (u.includes("/admin/accounting/journal-entries")) {
        const isPageTwo = u.includes("offset=50");
        return jsonResponse({
          total: 120,
          limit: 50,
          offset: isPageTwo ? 50 : 0,
          entries: [
            {
              id: isPageTwo ? "je-older" : "je-newest",
              entry_number: isPageTwo ? 70 : 120,
              entry_date: isPageTwo ? "2026-06-15" : "2026-11-27",
              entry_type: "operational",
              memo: isPageTwo ? "Older June Entry" : "Latest Nov Entry",
              total_cents: 10000,
              lines: [],
            },
          ],
        });
      }
      if (u.endsWith("/admin/accounting/accounts")) {
        return jsonResponse({
          accounts: [
            { id: "acc-1010", code: "1010", name: "Capital One Operating Checking", account_type: "asset", sub_type: "checking" },
          ],
        });
      }
      return jsonResponse({});
    });

    render(<BrowserRouter><AccountingPage /></BrowserRouter>);

    expect(await screen.findByText("Balanced, locked through October 2026")).toBeTruthy();
    expect(await screen.findByText(/Residential Pest & Mosquito Revenue/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Accounts" }));
    expect(await screen.findByText("Capital One Operating Checking")).toBeTruthy();

    const filter = screen.getByRole("searchbox", { name: "Search accounts" });
    fireEvent.change(filter, { target: { value: "no match" } });
    expect(screen.getByText("No accounts found.")).toBeTruthy();
    fireEvent.change(filter, { target: { value: "" } });
    expect(screen.queryByText("No accounts found.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Capital One Operating Checking/ }));
    await waitFor(() => expect(screen.getByText("Stripe payout settled")).toBeTruthy());
    expect(screen.getByText("1–100 of 150 entries")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next page" }).disabled).toBe(false);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));

    // New Account dialog switches Account Subtype options to match selected Account Type using canonical statement subtypes
    fireEvent.click(screen.getByRole("button", { name: "New account" }));
    const typeSelect = screen.getByLabelText("Account type");
    const subSelect = screen.getByLabelText("Account subtype");
    fireEvent.change(typeSelect, { target: { value: "asset" } });
    expect(subSelect.value).toBe("checking");
    const assetValues = Array.from(subSelect.options).map((o) => o.value);
    expect(assetValues).toContain("ar");
    expect(assetValues).toContain("accum_depreciation");
    expect(assetValues).not.toContain("accounts_receivable");
    expect(assetValues).not.toContain("accumulated_depreciation");

    fireEvent.change(typeSelect, { target: { value: "liability" } });
    expect(subSelect.value).toBe("credit_card");
    const liabilityValues = Array.from(subSelect.options).map((o) => o.value);
    expect(liabilityValues).toContain("ap");
    expect(liabilityValues).toContain("net_pay_clearing");
    expect(liabilityValues).not.toContain("accounts_payable");

    fireEvent.change(typeSelect, { target: { value: "expense" } });
    const expenseValues = Array.from(subSelect.options).map((o) => o.value);
    expect(expenseValues).toContain("depreciation_expense");
    expect(expenseValues).not.toContain("depreciation");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Journal Entries tab paginates past the initial 50 entries so older entries can be inspected & reversed
    fireEvent.click(screen.getByRole("button", { name: "Journal" }));
    expect(await screen.findByText("Latest Nov Entry")).toBeTruthy();
    expect(screen.getByText("1–50 of 120 entries")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByText("Older June Entry")).toBeTruthy();
    expect(screen.getByText("51–100 of 120 entries")).toBeTruthy();
  });

  it("switches from Profit & Loss to Balance Sheet without crashing and ignores stale responses", async () => {
    let resolveBalanceSheet;
    const balanceSheetPromise = new Promise((resolve) => {
      resolveBalanceSheet = resolve;
    });

    global.fetch = vi.fn((url) => {
      const u = String(url);
      if (u.endsWith("/admin/accounting/status")) return jsonResponse({ enabled: true });
      if (u.endsWith("/admin/accounting/overview")) {
        return jsonResponse({
          as_of: "2026-11-27",
          posted_entries: 4,
          trial_balance_ok: true,
          balance_sheet_ok: true,
          cash_total_cents: 100000,
          accounts_receivable_cents: 0,
          sales_tax_payable_cents: 0,
          unearned_revenue_cents: 0,
          ytd: { net_income_cents: 100000 },
          locked_through: null,
        });
      }
      if (u.includes("/admin/accounting/reports/pnl")) {
        return jsonResponse({
          from: "2026-01-01",
          to: "2026-11-27",
          basis: "accrual",
          sections: {
            revenue: [{ id: "a1", code: "4000", name: "Residential Pest & Mosquito Revenue", amount_cents: 100000, deductible_pct: 100 }],
            cogs: [],
            expenses: [],
          },
          totals: {
            revenue_cents: 100000,
            cogs_cents: 0,
            gross_profit_cents: 100000,
            gross_margin_pct: 100,
            operating_expenses_cents: 0,
            ebitda_cents: 100000,
            net_income_cents: 100000,
            net_margin_pct: 100,
          },
        });
      }
      if (u.includes("/admin/accounting/reports/balance-sheet")) {
        return balanceSheetPromise;
      }
      return jsonResponse({});
    });

    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    expect(await screen.findByText(/Residential Pest & Mosquito Revenue/)).toBeTruthy();

    // Switching immediately while Balance Sheet request is still pending must NOT pass P&L shape to the balance sheet.
    fireEvent.click(screen.getByRole("button", { name: "Balance" }));
    expect(await screen.findByText("Loading statement...")).toBeTruthy();

    resolveBalanceSheet({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        as_of: "2026-11-27",
        sections: {
          current_assets: [{ id: "c1", code: "1010", name: "Capital One Operating Checking", amount_cents: 100000 }],
          fixed_assets: [],
          other_assets: [{ id: "o1", code: "1700", name: "Security Deposit (Warehouse)", amount_cents: 25000 }],
          current_liabilities: [],
          long_term_liabilities: [],
          equity: [],
        },
        totals: {
          current_assets_cents: 100000,
          fixed_assets_net_cents: 0,
          other_assets_cents: 25000,
          total_assets_cents: 125000,
          current_liabilities_cents: 0,
          long_term_liabilities_cents: 0,
          total_liabilities_cents: 0,
          recorded_equity_cents: 0,
          net_income_cents: 125000,
          total_equity_cents: 125000,
          liabilities_and_equity_cents: 125000,
          discrepancy_cents: 0,
          balanced: true,
        },
      }),
    });

    expect(await screen.findByText("Assets equal liabilities plus equity")).toBeTruthy();
    expect(screen.getByText(/Capital One Operating Checking/)).toBeTruthy();
    expect(screen.getByText(/Security Deposit \(Warehouse\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Other assets/ }).textContent).toContain("$250.00");
  });

  it("keeps sections and statements in the address so Back returns to them", async () => {
    global.fetch = vi.fn((url) => jsonResponse(String(url).endsWith("/status") ? { enabled: true } : { error: "No data" }, String(url).endsWith("/status") ? 200 : 503));
    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Tax" }));
    expect(window.location.search).toBe("?tab=reports&report=sales-tax");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(window.location.search).toBe("?tab=close");
    expect(screen.queryByRole("button", { name: "Tax" })).toBeNull();
    window.history.back();
    expect(await screen.findByRole("button", { name: "Tax", current: "page" })).toBeTruthy();
  });

  it("raises an alert when the books do not balance", async () => {
    global.fetch = vi.fn((url) => jsonResponse(String(url).endsWith("/overview")
      ? { trial_balance_ok: false, balance_sheet_ok: true }
      : { enabled: true, accounts: [] }));
    window.history.pushState({}, "", "/admin/accounting?tab=coa");
    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    expect((await screen.findByRole("alert")).textContent).toContain("Out of balance");
  });

  it("opens the close packet on Close for the linked month, from the old statement link too", async () => {
    window.history.pushState({}, "", "/admin/accounting?tab=reports&report=monthly-packet&month=2026-11");
    global.fetch = vi.fn((url) => {
      const u = String(url);
      if (u.endsWith("/admin/accounting/status")) return jsonResponse({ enabled: true });
      if (u.endsWith("/admin/accounting/overview")) {
        return jsonResponse({
          trial_balance_ok: true,
          balance_sheet_ok: true,
          cash_total_cents: 100000,
          accounts_receivable_cents: 0,
          sales_tax_payable_cents: 42000,
          unearned_revenue_cents: 0,
          ytd: { net_income_cents: 250000 },
        });
      }
      if (u.endsWith("/admin/accounting/reports/monthly-packet?month=2026-11")) {
        return jsonResponse({
          month: "2026-11",
          from: "2026-11-01",
          to: "2026-11-30",
          pnlAccrual: { totals: { net_income_cents: 250000 } },
          pnlCash: { totals: { net_income_cents: 210000 } },
          salesTax: { ending_payable_cents: -500 },
          stripeClearing: { code: "1050", balanceCents: 0, cleared: true },
          unreviewedBankCount: 0,
          exceptions: ["Florida sales tax payable shows a negative ending balance"],
        });
      }
      if (u.includes("/admin/accounting/reports/")) return new Promise(() => {}); // other statements stay loading
      return jsonResponse({});
    });

    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    expect((await screen.findByLabelText("Month")).value).toBe("2026-11");
    expect(await screen.findByText(/Florida sales tax payable shows a negative ending balance/)).toBeTruthy();
    expect(screen.getByText("Florida sales tax owed at the end")).toBeTruthy();

    // Moving around keeps the linked month in the address, so a refresh or a shared link opens the same month.
    expect(screen.queryByRole("button", { name: "Trial" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Statements" }));
    expect(screen.queryByRole("button", { name: "Close packet" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Trial" }));
    await waitFor(() => expect(window.location.search).toBe("?tab=reports&report=trial-balance&month=2026-11"));
    fireEvent.click(screen.getByRole("button", { name: "Journal" }));
    await waitFor(() => expect(window.location.search).toBe("?tab=journal&month=2026-11"));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(window.location.search).toBe("?tab=close&month=2026-11"));
    expect((await screen.findByLabelText("Month")).value).toBe("2026-11");
  });

  it("auto-fills live Plaid balances and supports Auto-Clear Plaid Lines on the Reconcile tab", async () => {
    window.history.pushState({}, "", "/admin/accounting?tab=reconcile");
    const patchCalls = [];
    global.fetch = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.endsWith("/admin/accounting/status")) return jsonResponse({ enabled: true });
      if (u.endsWith("/admin/accounting/overview")) {
        return jsonResponse({
          trial_balance_ok: true,
          balance_sheet_ok: true,
          cash_total_cents: 1697403,
          accounts_receivable_cents: 0,
          sales_tax_payable_cents: 0,
          unearned_revenue_cents: 0,
          ytd: { net_income_cents: 100000 },
        });
      }
      if (u.endsWith("/admin/accounting/accounts")) {
        return jsonResponse({
          accounts: [
            { id: "acc-1010", code: "1010", name: "Capital One Operating Checking", sub_type: "checking" },
          ],
        });
      }
      if (u.endsWith("/admin/accounting/reconciliations")) {
        return jsonResponse({ reconciliations: [] });
      }
      if (u.endsWith("/admin/accounting/reconciliations/plaid-balances")) {
        return jsonResponse({
          as_of: "2026-12-01",
          accounts: [
            {
              account_id: "acc-1010",
              code: "1010",
              name: "Capital One Operating Checking",
              gl_balance_cents: 1697403,
              plaid_balance_cents: 1697403,
              drift_cents: 0,
              matched: true,
              partial_feed: false,
              masks: ["3965", "3098"],
              balance_as_of: "2026-11-30",
              as_of: "2026-12-01",
            },
          ],
        });
      }
      if (u.endsWith("/admin/accounting/reconciliations/rec-1")) {
        return jsonResponse({
          reconciliation: {
            id: "rec-1",
            status: "in_progress",
            statement_end_date: "2026-12-01",
            opening_balance_cents: 0,
            ending_balance_cents: 1697403,
            cleared_balance_cents: 0,
            difference_cents: 1697403,
          },
          account: { id: "acc-1010", code: "1010", name: "Capital One Operating Checking" },
          lines: [
            { id: "l-plaid", entry_number: 1, entry_date: "2026-12-01", memo: "Plaid card payoff", source_type: "bank_flow", plaid_backed: true, debit_cents: 0, credit_cents: 5000, cleared: false },
            { id: "l-manual", entry_number: 2, entry_date: "2026-12-01", memo: "Manual entry", source_type: "manual", plaid_backed: false, debit_cents: 0, credit_cents: 1000, cleared: false },
          ],
        });
      }
      if (u.endsWith("/admin/accounting/reconciliations/rec-1/lines")) {
        const body = JSON.parse(opts.body || "{}");
        patchCalls.push(body);
        return jsonResponse({
          reconciliation: {
            id: "rec-1",
            status: "in_progress",
            statement_end_date: "2026-12-01",
            opening_balance_cents: 0,
            ending_balance_cents: 1697403,
            cleared_balance_cents: 1697403,
            difference_cents: 0,
          },
          account: { id: "acc-1010", code: "1010", name: "Capital One Operating Checking" },
          lines: [
            { id: "l-plaid", entry_number: 1, entry_date: "2026-12-01", memo: "Plaid card payoff", source_type: "bank_flow", plaid_backed: true, debit_cents: 0, credit_cents: 5000, cleared: true },
            { id: "l-manual", entry_number: 2, entry_date: "2026-12-01", memo: "Manual entry", source_type: "manual", plaid_backed: false, debit_cents: 0, credit_cents: 1000, cleared: false },
          ],
        });
      }
      return jsonResponse({});
    });

    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    const start = await screen.findByRole("button", { name: "Start reconciliation" });
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    expect(await screen.findByText(/Live Plaid balance \(••3965 \+ ••3098\)/)).toBeTruthy();
    expect(screen.getByText(/Matched \$0\.00/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Use Plaid balance" }));
    expect(screen.getByLabelText("Statement ending balance ($)").value).toBe("16974.03");
    // The balance carries the feed's own date, not the day the page was opened.
    expect(screen.getByLabelText("Statement ending date").value).toBe("2026-11-30");

    // Open an existing in-progress workspace via fetch mock by switching reconciliations
    // Trigger Auto-Clear Plaid Lines directly after opening workspace
    await waitFor(() => expect(screen.getByRole("button", { name: "Start" })).toBeTruthy());

    // Simulate POST /reconciliations returning workspace
    global.fetch = vi.fn((url, opts = {}) => {
      const u = String(url);
      if (u.endsWith("/admin/accounting/reconciliations") && opts.method === "POST") {
        return jsonResponse({
          reconciliation: {
            id: "rec-1",
            status: "in_progress",
            statement_end_date: "2026-12-01",
            opening_balance_cents: 0,
            ending_balance_cents: 1697403,
            cleared_balance_cents: 0,
            difference_cents: 1697403,
          },
          account: { id: "acc-1010", code: "1010", name: "Capital One Operating Checking" },
          lines: [
            { id: "l-plaid", entry_number: 1, entry_date: "2026-12-01", memo: "Plaid card payoff", source_type: "bank_flow", plaid_backed: true, debit_cents: 0, credit_cents: 5000, cleared: false },
            { id: "l-manual", entry_number: 2, entry_date: "2026-12-01", memo: "Manual entry", source_type: "manual", plaid_backed: false, debit_cents: 0, credit_cents: 1000, cleared: false },
          ],
        });
      }
      if (u.endsWith("/admin/accounting/reconciliations/rec-1/lines")) {
        patchCalls.push(JSON.parse(opts.body || "{}"));
        return jsonResponse({
          reconciliation: {
            id: "rec-1",
            status: "in_progress",
            statement_end_date: "2026-12-01",
            opening_balance_cents: 0,
            ending_balance_cents: 1697403,
            cleared_balance_cents: 1697403,
            difference_cents: 0,
          },
          account: { id: "acc-1010", code: "1010", name: "Capital One Operating Checking" },
          lines: [
            { id: "l-plaid", entry_number: 1, entry_date: "2026-12-01", memo: "Plaid card payoff", source_type: "bank_flow", plaid_backed: true, debit_cents: 0, credit_cents: 5000, cleared: true },
            { id: "l-manual", entry_number: 2, entry_date: "2026-12-01", memo: "Manual entry", source_type: "manual", plaid_backed: false, debit_cents: 0, credit_cents: 1000, cleared: false },
          ],
        });
      }
      return jsonResponse({});
    });

    fireEvent.submit(screen.getByRole("button", { name: "Start" }).closest("form"));
    expect(await screen.findByRole("button", { name: "Mark Plaid (1)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark Plaid (1)" }));
    await waitFor(() => expect(patchCalls).toEqual([{ lineIds: ["l-plaid"], cleared: true }]));
  });

  it("opens the Tax basis its link names, keeps it across statements, and drops it for Accrual", async () => {
    global.fetch = vi.fn((url) => {
      if (url.endsWith("/status")) return jsonResponse({ enabled: true });
      if (url.endsWith("/overview")) return jsonResponse({ as_of: "2026-12-19", trial_balance_ok: true, balance_sheet_ok: true });
      return jsonResponse({ error: "Not needed here" }, 503);
    });
    window.history.pushState({}, "", "/admin/accounting?tab=reports&report=pnl&basis=tax");
    render(<BrowserRouter><AccountingPage /></BrowserRouter>);
    expect((await screen.findByLabelText("Basis")).value).toBe("tax");
    expect(global.fetch.mock.calls.some(([url]) => /\/admin\/tax\/pnl\?period=custom&start_date=\d{4}-\d\d-01&end_date=/.test(String(url)))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Balance" }));
    expect(window.location.search).toBe("?tab=reports&report=balance-sheet&basis=tax");
    fireEvent.click(screen.getByRole("button", { name: "Income" }));
    fireEvent.change(await screen.findByLabelText("Basis"), { target: { value: "accrual" } });
    expect(window.location.search).toBe("?tab=reports&report=pnl");
  });
});
