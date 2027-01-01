// @vitest-environment jsdom
// Banking → Cash forecast tab: what the owner reads and what each editor sends.
// Synthetic numbers only.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CashForecastTab from "./CashForecastTab";

const response = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

// The cards follow their own width, and jsdom has no ResizeObserver.
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const IN = { stripe: 0, visits: 0, invoices: 0, dues: 0, new_work: 0, prepay_sales: 0 };
const OUT = {
  products_fuel: 0, products_fuel_extra: 0, ai_software: 0, card_payments_off_feed: 0, other_spending: 0,
  repeating_bills: 0, card_owed: 0, payroll: 0, taxes: 0, planned: 0, hire: 0,
};
const week = (start, end, over = {}) => ({
  week_start: start,
  week_end: end,
  days: over.days ?? 7,
  money_in: { ...IN, ...(over.in || {}) },
  money_out: { ...OUT, ...(over.out || {}) },
  end_booked: over.booked ?? 9000,
  end_expected: over.expected ?? null,
  end_booked_with_hire: over.bookedHire ?? over.booked ?? 9000,
  end_expected_with_hire: over.expectedHire ?? null,
  bills: over.bills || [],
});
const forecastBody = (over = {}) => ({
  fetched_at: "2026-11-05T14:00:00.000Z",
  today: "2026-11-05",
  window_end: "2027-01-31",
  opening: { bank_usd: 10000, partial: false, card_owed_usd: 300 },
  expected_available: false,
  weeks: [
    week("2026-11-02", "2026-11-08", { days: 4, booked: 9500, in: { visits: 1200 }, out: { payroll: 1700 } }),
    week("2026-11-09", "2026-11-15", { booked: 8000, in: { invoices: 400 }, out: { card_payments_off_feed: 1900 } }),
  ],
  lowest: { booked: { week_start: "2026-11-09", usd: 8000 }, expected: null, booked_with_hire: { week_start: "2026-11-09", usd: 8000 }, expected_with_hire: null },
  method: {},
  missing: [],
  ...over,
});
const inputsBody = (over = {}) => ({
  items: [],
  settings: { floor_cents: null, last_year_receipts: {}, updated_at: null },
  kinds: ["insurance", "health", "tax_account", "ads", "card_payoff", "hire", "other"],
  cadences: ["once", "weekly", "biweekly", "monthly"],
  ...over,
});

let requests, routes;
beforeEach(() => {
  requests = [];
  routes = new Map([
    ["GET /api/admin/banking/cash-forecast", () => response(forecastBody())],
    ["GET /api/admin/banking/cash-forecast/inputs", () => response(inputsBody())],
  ]);
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, options = {}) => {
      const url = new URL(String(input), "http://localhost");
      const key = `${options.method || "GET"} ${url.pathname}`;
      const body = options.body ? JSON.parse(options.body) : null;
      requests.push({ key, body });
      if (routes.has(key)) return routes.get(key)(body);
      throw Error(`Unexpected fixture ${key}`);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reads = (key) => requests.filter((r) => r.key === key).length;
const field = (scope, label) => scope.getByLabelText(label, { exact: true });

describe("Cash forecast tab", () => {
  it("shows the lowest week, what goes out and each week's end; a week opens to its lines", async () => {
    render(<CashForecastTab />);
    expect(await screen.findByText("Cash dips to $8,000 the week of Nov 9")).toBeInTheDocument();
    expect(screen.getByText("Payments to cards outside the feed take 53% of the money going out")).toBeInTheDocument();
    const table = within(screen.getByRole("table"));
    expect(table.getAllByRole("row")[1]).toHaveTextContent("Nov 2 (4 days)"); // week 0 starts today
    fireEvent.click(table.getByText("Nov 9"));
    expect(table.getByText("Open invoices")).toBeInTheDocument();
    expect(table.getByText("Payments to cards outside the feed")).toBeInTheDocument();
    expect(table.getByText("-$1,900")).toBeInTheDocument();
  });

  it("says what the forecast cannot see in plain sentences", async () => {
    routes.set("GET /api/admin/banking/cash-forecast", () => response(forecastBody({
      missing: [
        { kind: "account_unavailable", institution: "Example Bank", reason: "login_required", mask: "1234" },
        { kind: "card_not_in_feed", account: "example-card-5678", last_day: "2026-10-27", debits_30d_usd: 900 },
        { kind: "last_year_months", months: ["2025-11", "2025-12"] },
        { kind: "draft_invoices", count: 2, usd: 300 },
        { kind: "card_payments_left_out", usd: 9000 },
        { kind: "payouts_overdue", count: 1, usd: 500, first_day: "2026-11-03" },
      ],
    })));
    render(<CashForecastTab />);
    expect(await screen.findByText("Example Bank ••1234 is not counted. The Cash today card on the Payouts tab says how to fix it.")).toBeInTheDocument();
    expect(screen.getByText(/Card ••5678 is not in the bank feed .*\$900 of charges in its last 30 days/)).toBeInTheDocument();
    expect(screen.getByText(/last year's money in for November 2025, December 2025/)).toBeInTheDocument();
    expect(screen.getByText(/^\$9,000 paid to cards outside the feed did not repeat .* not counted as a weekly cost/)).toBeInTheDocument();
    expect(screen.getByText("2 draft invoices ($300) were never sent. They are not counted.")).toBeInTheDocument();
    expect(screen.getByText("Stripe still shows a payout ($500) on the way past the arrival day (the first was due Nov 3). It is not counted: check that it reached the bank.")).toBeInTheDocument();
  });

  it("adds a planned item in cents, then reads the forecast again", async () => {
    let sent;
    routes.set("POST /api/admin/banking/cash-forecast/items", (body) => {
      sent = body;
      return response({ item: { id: "i1", ...body } }, 201);
    });
    render(<CashForecastTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a planned item" }));
    const card = screen; // one form is open
    fireEvent.change(field(card, "Name"), { target: { value: "Truck insurance" } });
    fireEvent.change(field(card, "Amount ($)"), { target: { value: "$1,234.56" } });
    fireEvent.change(field(card, "First date"), { target: { value: "2026-11-20" } });
    fireEvent.click(card.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(reads("GET /api/admin/banking/cash-forecast")).toBe(2));
    expect(sent).toEqual({ kind: "insurance", label: "Truck insurance", amount_cents: 123456, cadence: "monthly", first_date: "2026-11-20", last_date: null });
  });

  it("edits a planned item with PATCH and removes one with DELETE", async () => {
    const item = { id: "i9", kind: "ads", label: "Ads", amount_cents: 50000, cadence: "weekly", first_date: "2026-11-09", last_date: null };
    let patched;
    routes.set("GET /api/admin/banking/cash-forecast/inputs", () => response(inputsBody({ items: [item] })));
    routes.set("PATCH /api/admin/banking/cash-forecast/items/i9", (body) => {
      patched = body;
      return response({ item: { ...item, ...body } });
    });
    routes.set("DELETE /api/admin/banking/cash-forecast/items/i9", () => response({ item: { ...item, active: false } }));
    render(<CashForecastTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Amount ($)", { exact: true }), { target: { value: "650" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patched).toMatchObject({ amount_cents: 65000, cadence: "weekly", first_date: "2026-11-09" }));
    // Remove asks first: the way out sends nothing, the yellow Remove sends the DELETE.
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const question = within(await screen.findByRole("dialog"));
    expect(question.getByText('Remove "Ads" from the forecast?')).toBeInTheDocument();
    fireEvent.click(question.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(reads("DELETE /api/admin/banking/cash-forecast/items/i9")).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(reads("DELETE /api/admin/banking/cash-forecast/items/i9")).toBe(1));
  });

  it("locks an item's buttons while its removal is on the way, so it is not sent twice", async () => {
    const item = { id: "i9", kind: "ads", label: "Ads", amount_cents: 50000, cadence: "weekly", first_date: "2026-11-09", last_date: null };
    let finish;
    routes.set("GET /api/admin/banking/cash-forecast/inputs", () => response(inputsBody({ items: [item] })));
    routes.set("DELETE /api/admin/banking/cash-forecast/items/i9", () => new Promise((resolve) => { finish = resolve; }));
    render(<CashForecastTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
    await act(async () => finish(response({ item: { ...item, active: false } })));
    expect(reads("DELETE /api/admin/banking/cash-forecast/items/i9")).toBe(1);
  });

  it("a slow save closes its own form only, not the item opened since", async () => {
    const items = [
      { id: "i1", kind: "ads", label: "Ads", amount_cents: 50000, cadence: "weekly", first_date: "2026-11-09", last_date: null },
      { id: "i2", kind: "insurance", label: "Truck insurance", amount_cents: 20000, cadence: "monthly", first_date: "2026-11-20", last_date: null },
    ];
    let finish;
    routes.set("GET /api/admin/banking/cash-forecast/inputs", () => response(inputsBody({ items })));
    routes.set("PATCH /api/admin/banking/cash-forecast/items/i1", () => new Promise((resolve) => { finish = resolve; }));
    render(<CashForecastTab />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    fireEvent.click(screen.getByRole("button", { name: "Edit" })); // the other item
    expect(screen.getByLabelText("Name", { exact: true })).toHaveValue("Truck insurance");
    await act(async () => finish(response({ item: items[0] })));
    await waitFor(() => expect(reads("GET /api/admin/banking/cash-forecast")).toBe(2));
    expect(screen.getByLabelText("Name", { exact: true })).toHaveValue("Truck insurance");
  });

  it("opens and closes a week from its own button, and says which state it is in", async () => {
    render(<CashForecastTab />);
    const table = within(await screen.findByRole("table"));
    const week = table.getByRole("button", { name: "Nov 9" });
    expect(week).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(week);
    expect(week).toHaveAttribute("aria-expanded", "true");
    expect(table.getByText("Open invoices")).toBeInTheDocument();
    fireEvent.click(week);
    expect(week).toHaveAttribute("aria-expanded", "false");
    expect(table.queryByText("Open invoices")).not.toBeInTheDocument();
  });

  it("a refused save keeps the form and shows the server's reason", async () => {
    routes.set("POST /api/admin/banking/cash-forecast/items", () => response({ error: "label must be 1 to 120 characters" }, 400));
    render(<CashForecastTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a planned item" }));
    fireEvent.change(screen.getByLabelText("Amount ($)", { exact: true }), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("First date", { exact: true }), { target: { value: "2026-11-20" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("label must be 1 to 120 characters")).toBeInTheDocument();
    expect(screen.getByLabelText("Amount ($)", { exact: true })).toHaveValue("10");
  });

  it("saves the floor and last year's months in cents; a blank month is left out", async () => {
    let put;
    routes.set("GET /api/admin/banking/cash-forecast", () => response(forecastBody({ missing: [{ kind: "last_year_months", months: ["2025-11", "2025-12"] }] })));
    routes.set("PUT /api/admin/banking/cash-forecast/settings", (body) => {
      put = body;
      return response({ settings: { ...body, updated_at: "2026-11-05T15:00:00.000Z" } });
    });
    render(<CashForecastTab />);
    fireEvent.change(await screen.findByLabelText("Floor: the lowest cash you want both accounts to hold ($)", { exact: true }), { target: { value: "5,500" } });
    fireEvent.change(screen.getByLabelText("November 2025 ($)", { exact: true }), { target: { value: "21000.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(put).toEqual({ floor_cents: 550000, last_year_receipts: { "2025-11": 2100050 } }));
  });

  it("refuses a slip like \"$\" or \"12,50\" instead of saving it as another amount", async () => {
    const put = "PUT /api/admin/banking/cash-forecast/settings";
    routes.set(put, (body) => response({ settings: { ...body, updated_at: "2026-11-05T15:00:00.000Z" } }));
    render(<CashForecastTab />);
    const floor = await screen.findByLabelText("Floor: the lowest cash you want both accounts to hold ($)", { exact: true });
    for (const slip of ["$", "12,50", "1,5", "1234,567"]) {
      fireEvent.change(floor, { target: { value: slip } });
      fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
      expect(await screen.findByText("Type each amount as a number of dollars.")).toBeInTheDocument();
    }
    expect(reads(put)).toBe(0);
    fireEvent.change(floor, { target: { value: "$1,250.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(requests.find((r) => r.key === put)?.body.floor_cents).toBe(125050));
  });

  it("a planned hire is in the headline and has its own column", async () => {
    routes.set("GET /api/admin/banking/cash-forecast", () => response(forecastBody({
      lowest: { booked: { week_start: "2026-11-09", usd: 8000 }, expected: null, booked_with_hire: { week_start: "2026-11-09", usd: 6400 }, expected_with_hire: null },
    })));
    routes.set("GET /api/admin/banking/cash-forecast/inputs", () => response(inputsBody({
      items: [{ id: "h1", kind: "hire", label: "Second tech", amount_cents: 80000, cadence: "weekly", first_date: "2026-11-09", last_date: null }],
    })));
    render(<CashForecastTab />);
    expect(await screen.findByText("Cash dips to $6,400 the week of Nov 9 with the hire")).toBeInTheDocument();
    expect(within(screen.getByRole("table")).getByText("With the hire")).toBeInTheDocument();
  });

  it("lists each repeating bill; a mark is sent with PUT, cleared with DELETE, then the forecast is read again", async () => {
    const bill = { key: "ACME LOAN", label: "ACME LOAN 1", line: "other_spending", amount_usd: 366.5, day_of_month: 7,
      last_day: "2026-10-07", count: 3, next_day: "2026-11-07", mark: null };
    let mark = null;
    const sent = [];
    routes.set("GET /api/admin/banking/cash-forecast", () => response(forecastBody({
      repeating: [{ ...bill, mark }],
      weeks: [
        week("2026-11-02", "2026-11-08", { days: 4, out: { repeating_bills: 366.5 }, bills: [{ key: "ACME LOAN", label: "ACME LOAN 1", day: "2026-11-07", amount_usd: 366.5, mark }] }),
        week("2026-11-09", "2026-11-15"),
      ],
    })));
    routes.set("PUT /api/admin/banking/cash-forecast/marks/ACME%20LOAN", (body) => {
      sent.push(["PUT", body]);
      mark = body.mark;
      return response({ key: "ACME LOAN", mark, updated_at: "T" });
    });
    routes.set("DELETE /api/admin/banking/cash-forecast/marks/ACME%20LOAN", () => {
      sent.push(["DELETE", null]);
      mark = null;
      return response({ key: "ACME LOAN", mark: null, removed: true });
    });
    render(<CashForecastTab />);
    expect(await screen.findByText("Repeating bills take 100% of the money going out")).toBeInTheDocument();
    expect(screen.getByText("About $367 every month, next Nov 7")).toBeInTheDocument();
    const choice = screen.getByLabelText("Business or household: ACME LOAN 1");
    expect(choice).toHaveValue("");
    fireEvent.change(choice, { target: { value: "household" } });
    await waitFor(() => expect(reads("GET /api/admin/banking/cash-forecast")).toBe(2));
    expect(await screen.findByLabelText("Business or household: ACME LOAN 1")).toHaveValue("household");
    // the week's lines name the bill, its day and its mark
    const table = within(screen.getByRole("table"));
    fireEvent.click(table.getByText("Nov 2 (4 days)"));
    expect(table.getByText("Repeating bills")).toBeInTheDocument();
    expect(table.getByText("ACME LOAN 1 · Nov 7 · Household")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Business or household: ACME LOAN 1"), { target: { value: "" } });
    await waitFor(() => expect(reads("GET /api/admin/banking/cash-forecast")).toBe(3));
    expect(sent).toEqual([["PUT", { mark: "household" }], ["DELETE", null]]);
  });

  it("shows the newest read when an older one finishes last", async () => {
    const bill = (key) => ({ key, label: `${key} 1`, line: "other_spending", amount_usd: 100, day_of_month: 7,
      last_day: "2026-10-07", count: 3, next_day: "2026-11-07", mark: null });
    const body = (low) => forecastBody({ repeating: [bill("ACME"), bill("BOLT")], lowest: { booked: { week_start: "2026-11-09", usd: low } }, opening: { bank_usd: 50000, partial: false, card_owed_usd: 0 } });
    const held = [];
    let read = 0;
    routes.set("GET /api/admin/banking/cash-forecast", () => {
      read += 1;
      return read === 1 ? response(body(10000)) : new Promise((resolve) => held.push(resolve));
    });
    routes.set("PUT /api/admin/banking/cash-forecast/marks/ACME", () => response({ key: "ACME", mark: "business" }));
    routes.set("PUT /api/admin/banking/cash-forecast/marks/BOLT", () => response({ key: "BOLT", mark: "business" }));
    render(<CashForecastTab />);
    fireEvent.change(await screen.findByLabelText("Business or household: ACME 1"), { target: { value: "business" } });
    // every mark waits for the one being saved, then the second change starts a second read
    expect(screen.getByLabelText("Business or household: BOLT 1")).toBeDisabled();
    await waitFor(() => expect(held).toHaveLength(1));
    await waitFor(() => expect(screen.getByLabelText("Business or household: BOLT 1")).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Business or household: BOLT 1"), { target: { value: "business" } });
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1](response(body(30000))));
    expect(await screen.findByText("Cash dips to $30,000 the week of Nov 9")).toBeInTheDocument();
    await act(async () => held[0](response(body(20000))));
    expect(screen.getByText("Cash dips to $30,000 the week of Nov 9")).toBeInTheDocument();
    expect(screen.queryByText("Cash dips to $20,000 the week of Nov 9")).not.toBeInTheDocument();
  });

  it("with no repeating bill, the section is its title alone", async () => {
    render(<CashForecastTab />);
    const title = await screen.findByText("Repeating bills");
    expect(title.closest("section")).toHaveTextContent(/^Repeating bills$/);
  });

  it("a failed first read offers a retry; a failed refresh keeps the last numbers", async () => {
    let fail = true;
    routes.set("GET /api/admin/banking/cash-forecast", () => (fail ? response({ error: "the forecast read failed" }, 500) : response(forecastBody())));
    render(<CashForecastTab />);
    expect(await screen.findByText("The forecast could not be read: the forecast read failed")).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Cash dips to $8,000 the week of Nov 9")).toBeInTheDocument();
    fail = true;
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    fireEvent.focus(window);
    expect(await screen.findByText(/could not be read again: the forecast read failed\. These numbers are from the last read\./)).toBeInTheDocument();
    expect(screen.getByText("Cash dips to $8,000 the week of Nov 9")).toBeInTheDocument();
  });

  it("names each week figure for the phone layout and marks the balance a closed week keeps", async () => {
    render(<CashForecastTab />);
    const table = within(await screen.findByRole("table"));
    const week = table.getAllByRole("row")[2]; // Nov 9
    expect(week).toHaveAttribute("data-expanded", "false");
    expect(within(week).getByText("$400")).toHaveAttribute("data-label", "Money in");
    expect(within(week).getByText("$1,900")).toHaveAttribute("data-label", "Money out");
    const end = within(week).getByText("$8,000");
    expect(end).toHaveAttribute("data-label", "End, booked only");
    expect(end).toHaveClass("forecast-week-end");
    // The closed line shows that one balance without its label, so the card head names it.
    expect(screen.getByText("End, booked only", { selector: ".forecast-weeks-caption" })).toBeInTheDocument();
    fireEvent.click(within(week).getByRole("button", { name: "Nov 9" }));
    expect(week).toHaveAttribute("data-expanded", "true");
  });

  it("groups last year's month boxes under one label and says when the numbers were read", async () => {
    routes.set("GET /api/admin/banking/cash-forecast", () => response(forecastBody({ missing: [{ kind: "last_year_months", months: ["2025-11"] }] })));
    render(<CashForecastTab />);
    const months = within(await screen.findByRole("group", { name: "Last year's money in by month" }));
    expect(months.getByLabelText("November 2025 ($)", { exact: true })).toBeInTheDocument();
    expect(months.queryByLabelText("Floor: the lowest cash you want both accounts to hold ($)", { exact: true })).toBeNull();
    // 14:00 UTC on Nov 5 is 9:00 AM in Eastern time.
    expect(screen.getByText("As of Nov 5, 9:00 AM ET")).toBeInTheDocument();
  });

  it("shows no month group when no month is asked for or typed", async () => {
    render(<CashForecastTab />);
    await screen.findByRole("button", { name: "Save settings" });
    expect(screen.queryByRole("group", { name: "Last year's money in by month" })).toBeNull();
  });
});
