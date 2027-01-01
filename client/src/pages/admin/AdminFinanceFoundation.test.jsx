// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import BankingPage from "./BankingPage";
import TaxPage from "./TaxPage";
const response = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
let requests, overrides;
const defaults = {
  "/api/admin/feature-flags": { flags: {} },
  "/api/admin/banking/balance": {
    total_available: 1500,
    total_pending: 100,
    total_instant_available: 500,
  },
  "/api/admin/banking/stats": { mtd_deposited: 100, payout_count: 1 },
  "/api/admin/banking/payouts": { payouts: [], pages: 1 },
  "/api/admin/banking/reconciliation": {
    payouts: [
      {
        id: "payout-example",
        amount: 120,
        reconciled: false,
        // the route returns stripe_payouts.*: a midnight-UTC arrival marker
        arrival_date: "2026-07-21T00:00:00.000Z",
        created_at_stripe: "2026-07-19T14:05:00.000Z",
      },
    ],
  },
  "/api/admin/banking/charts": {
    unit: "month", unfinished: true, buckets: [{ start: "2026-07-01", end: "2026-07-20", in: 900, out: 400 }],
    categories: [{ name: "Supplies", total: 390 }], stripeFees: 10,
  },
  "/api/admin/tax/dashboard": {
    ytdTaxCollected: 0,
    expenses: { total: 0, count: 0 },
    equipment: { bookValue: 0, count: 0 },
    nextDeadlines: [],
  },
  "/api/admin/tax/bank-import/status": { enabled: false },
  "/api/admin/tax/pnl": {},
  "/api/admin/billing-recovery/aging": { total_outstanding: 0, invoice_count: 0, aging: { over_90: 0 } },
  "/api/admin/tax/rates": { rates: [] },
  "/api/admin/tax/service-taxability": {
    services: [
      {
        id: "service-example",
        serviceLabel: "Example pest control",
        serviceKey: "pest",
        isTaxable: true,
      },
    ],
  },
  "/api/admin/tax/expenses": { expenses: [], summary: [] },
  "/api/admin/tax/expense-categories": {
    categories: [{ id: "category-example", name: "Supplies", irsLine: "22" }],
  },
  "/api/admin/tax/equipment": { equipment: [] },
  "/api/admin/tax/filings": {
    filings: [
      {
        id: "filing-example",
        title: "Synthetic filing",
        dueDate: "2099-01-15",
        status: "upcoming",
        amountDue: 500,
      },
    ],
  },
  "/api/client-errors": {},
};
beforeEach(() => {
  _resetAdminReadCacheForTests();
  requests = [];
  overrides = new Map();
  localStorage.clear();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  vi.stubGlobal(
    "prompt",
    vi.fn(() => "500"),
  );
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, options = {}) => {
      const url = new URL(String(input), "http://localhost"),
        key = `${options.method || "GET"} ${url.pathname}`;
      let body = null;
      if (options.body) body = JSON.parse(options.body);
      requests.push({ key, query: url.search, body });
      if (overrides.has(key)) return overrides.get(key)(body);
      if (Object.hasOwn(defaults, url.pathname))
        return response(defaults[url.pathname]);
      throw Error(`Unexpected fixture ${key}`);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // the Taxes page keeps its open tab in the address: each test starts on the plain one
  window.history.replaceState(null, "", "/");
});
function open(Component) {
  render(
    <MemoryRouter>
      <Component />
    </MemoryRouter>,
  );
}
function hold(key) {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  overrides.set(key, () => promise);
  return release;
}
const edit = (label, value) =>
  fireEvent.change(screen.getByLabelText(label, { exact: true }), {
    target: { value },
  });
async function bankDialog() {
  open(BankingPage);
  const buttons = await screen.findAllByRole("button", {
    name: "Standard payout",
    exact: true,
  });
  await waitFor(() => expect(buttons.at(-1)).toBeEnabled());
  fireEvent.click(buttons.at(-1));
  return within(
    await screen.findByRole("dialog", { name: "Transfer Stripe balance" }),
  );
}
async function taxSection(group, leaf) {
  fireEvent.click(
    screen
      .getByRole("navigation", { name: "Taxes section" })
      .querySelector(`[aria-current]`) ||
      screen.getByRole("heading", { name: "Taxes" }),
  );
  const nav = within(screen.getByRole("navigation", { name: "Taxes section" }));
  fireEvent.click(nav.getByRole("button", { name: group, exact: true }));
  if (leaf)
    fireEvent.click(
      await screen.findByRole("button", { name: leaf, exact: true }),
    );
}
describe("Finance workflow preservation", () => {
  it("flags failed, canceled and reversed payouts but not paid or pending ones", async () => {
    const statuses = ["failed", "canceled", "reversed", "paid", "pending", "in_transit"];
    overrides.set("GET /api/admin/banking/payouts", () =>
      response({ payouts: statuses.map((status) => ({ id: status, amount: 25, status })) }),
    );
    open(BankingPage);
    const table = within(await screen.findByRole("table", { name: "Stripe payouts" }));
    for (const status of ["Failed", "Canceled", "Reversed"]) {
      expect(await table.findByText(status)).toHaveClass("text-alert-fg");
    }
    for (const status of ["Paid", "Pending", "In transit"]) {
      expect(table.getByText(status)).not.toHaveClass("text-alert-fg");
    }
  });
  it("keeps a single Standard payout opener and returns focus to it when clicking does not focus it", async () => {
    open(BankingPage);
    const openers = await screen.findAllByRole("button", {
      name: "Standard payout",
      exact: true,
    });
    expect(openers).toHaveLength(1);
    await waitFor(() => expect(openers[0]).toBeEnabled());
    screen.getByRole("link", { name: /Stripe payouts/ }).focus();
    fireEvent.click(openers[0]);
    const dialog = within(
      await screen.findByRole("dialog", {
        name: "Transfer Stripe balance",
      }),
    );
    fireEvent.click(
      dialog.getByRole("button", { name: "Cancel", exact: true }),
    );
    await waitFor(() => expect(openers[0]).toHaveFocus());
  });
  it("keeps the payout amount and idempotency key on failed retry, with one in-flight write", async () => {
    const dialog = await bankDialog();
    fireEvent.change(dialog.getByLabelText("Payout amount"), {
      target: { value: "125" },
    });
    const key = "POST /api/admin/banking/payouts/standard",
      release = hold(key);
    const submit = dialog.getByRole("button", { name: "Confirm standard" });
    act(() => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    expect(requests.filter((r) => r.key === key)).toHaveLength(1);
    expect(dialog.getByLabelText("Payout amount")).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () =>
      release(response({ error: "Payout unavailable" }, 503)),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Payout unavailable",
    );
    expect(dialog.getByLabelText("Payout amount")).toHaveValue(125);
    const first = requests.find((r) => r.key === key).body;
    expect(first).toEqual({
      amount: 125,
      idempotency_key: expect.stringMatching(/^spo_/),
    });
    overrides.set(key, () => response({ error: "Still unavailable" }, 503));
    fireEvent.click(submit);
    await screen.findByText(/Still unavailable/);
    expect(requests.filter((r) => r.key === key)[1].body).toEqual(first);
  });
  it("changes the payout retry key when the operator changes the amount or method", async () => {
    const dialog = await bankDialog();
    const key = "POST /api/admin/banking/payouts/standard";
    overrides.set(key, () => response({ error: "Declined" }, 503));
    fireEvent.click(dialog.getByRole("button", { name: "Confirm standard" }));
    await screen.findByRole("alert");
    const first = requests.find((r) => r.key === key).body;
    fireEvent.change(dialog.getByLabelText("Payout amount"), {
      target: { value: "100" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Confirm standard" }));
    await waitFor(() =>
      expect(requests.filter((r) => r.key === key)).toHaveLength(2),
    );
    expect(
      requests.filter((r) => r.key === key)[1].body.idempotency_key,
    ).not.toBe(first.idempotency_key);
    await waitFor(() =>
      expect(dialog.getByLabelText("Payout amount")).toBeEnabled(),
    );
    fireEvent.click(dialog.getByRole("button", { name: /Instant.*fee/ }));
    const instant = "POST /api/admin/banking/payouts/instant";
    overrides.set(instant, () => response({ error: "Declined" }, 503));
    fireEvent.click(dialog.getByRole("button", { name: "Confirm instant" }));
    await waitFor(() =>
      expect(requests.some((r) => r.key === instant)).toBe(true),
    );
    expect(requests.find((r) => r.key === instant).body).toEqual({
      amount: 100,
      idempotency_key: expect.stringMatching(/^ipo_/),
    });
  });
  const payoutKey = "POST /api/admin/banking/payouts/standard";
  const payoutsSent = () => requests.filter((r) => r.key === payoutKey).map((r) => r.body);
  const reads = (path) => requests.filter((r) => r.key === `GET /api/admin/banking/${path}`).length;
  const confirmPayout = async (dialog) => {
    const button = dialog.getByRole("button", { name: "Confirm standard" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
  };
  async function reopenBankDialog() {
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Standard payout", exact: true }));
    return within(await screen.findByRole("dialog", { name: "Transfer Stripe balance" }));
  }
  it("sends the same request again from a reopened popup when the first answer never came", async () => {
    let dialog = await bankDialog();
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "125" } });
    overrides.set(payoutKey, () => Promise.reject(new TypeError("Load failed")));
    await confirmPayout(dialog);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Payout not confirmed: Load failed. It may or may not have gone through.",
    );
    // Closing after a try that was never confirmed reads the money again: it may have paid out.
    const before = { balance: reads("balance"), payouts: reads("payouts") };
    fireEvent.click(dialog.getByRole("button", { name: "Cancel", exact: true }));
    await waitFor(() => expect(reads("balance")).toBe(before.balance + 1));
    await waitFor(() => expect(reads("payouts")).toBe(before.payouts + 1));
    dialog = await reopenBankDialog();
    // The reopened popup opens on the try that was never confirmed: its amount, and the note about it.
    expect(dialog.getByLabelText("Payout amount")).toHaveValue(125);
    expect(dialog.getByRole("alert")).toHaveTextContent("Your last try at this amount was not confirmed.");
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "100" } });
    expect(screen.queryByText(/was not confirmed/)).toBeNull();
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "125" } });
    overrides.set(payoutKey, () => response({ payout_id: "po_example", amount: 125, status: "pending" }));
    await confirmPayout(dialog);
    await waitFor(() => expect(payoutsSent()).toHaveLength(2));
    expect(payoutsSent()[1]).toEqual(payoutsSent()[0]);
  });
  it.each([
    ["409", () => response({ error: "busy" }, 409)],
    ["429", () => response({ error: "busy" }, 429)],
    ["a page that is not the answer", () => new Response("<html>busy</html>", { status: 200 })],
  ])("keeps the request open when the first answer is %s", async (_name, answer) => {
    const dialog = await bankDialog();
    overrides.set(payoutKey, answer);
    await confirmPayout(dialog);
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Payout not confirmed: /);
    await confirmPayout(dialog);
    await waitFor(() => expect(payoutsSent()).toHaveLength(2));
    expect(payoutsSent()[1]).toEqual(payoutsSent()[0]);
  });
  it("starts a new request after a refusal, but never after a try that was not confirmed", async () => {
    const dialog = await bankDialog();
    overrides.set(payoutKey, () => response({ error: "Amount exceeds available balance" }, 400));
    await confirmPayout(dialog);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Payout failed: Amount exceeds available balance",
    );
    await confirmPayout(dialog);
    await waitFor(() => expect(payoutsSent()).toHaveLength(2));
    expect(payoutsSent()[1].amount).toBe(payoutsSent()[0].amount);
    expect(payoutsSent()[1].idempotency_key).not.toBe(payoutsSent()[0].idempotency_key);
    // A server error leaves the outcome open. A refusal that follows proves nothing about that first try.
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "200" } });
    for (const status of [502, 429, 400, 409]) {
      overrides.set(payoutKey, () => response({ error: `answer ${status}.` }, status));
      await confirmPayout(dialog);
      await screen.findByText(new RegExp(`Payout not confirmed: answer ${status}\\. It may`));
    }
    const keys = payoutsSent().filter((body) => body.amount === 200).map((body) => body.idempotency_key);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(1);
  });
  const pageButton = (name) => screen.getByRole("button", { name, exact: true });
  const balanceNow = (total_available, total_instant_available) =>
    overrides.set("GET /api/admin/banking/balance", () =>
      response({ total_available, total_pending: 0, total_instant_available }),
    );
  it("lets a try that was never confirmed be finished after its own payout emptied the balance", async () => {
    let dialog = await bankDialog();
    overrides.set(payoutKey, () => Promise.reject(new TypeError("Load failed")));
    await confirmPayout(dialog);
    await screen.findByText(/^Payout not confirmed: /);
    // It went through after all: the balance read on close comes back empty.
    balanceNow(0, 0);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Instant: $0.00")).toBeInTheDocument();
    // Standard stays on for its open try. Instant has nothing to send and no open try: it stays off.
    expect(pageButton("Standard payout")).toBeEnabled();
    expect(pageButton("Instant payout")).toBeDisabled();
    dialog = await reopenBankDialog();
    expect(dialog.getByLabelText("Payout amount")).toHaveValue(1500);
    expect(dialog.getByRole("alert")).toHaveTextContent("Your last try at this amount was not confirmed.");
    // Another amount is a new payout: the empty balance still refuses it.
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "1400" } });
    expect(dialog.getByRole("button", { name: "Confirm standard" })).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "1500" } });
    overrides.set(payoutKey, () => response({ payout_id: "po_example", amount: 1500, status: "pending" }));
    await confirmPayout(dialog);
    await waitFor(() => expect(payoutsSent()).toHaveLength(2));
    expect(payoutsSent()[1]).toEqual(payoutsSent()[0]);
    // Confirmed, and nothing left to send: the button is off again.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(pageButton("Standard payout")).toBeDisabled());
  });
  it("keeps Instant on offer for an instant try that was never confirmed, and comes back to its amount", async () => {
    const instantKey = "POST /api/admin/banking/payouts/instant";
    const instantSent = () => requests.filter((r) => r.key === instantKey).map((r) => r.body);
    const instantDialog = async () => {
      await waitFor(() => expect(pageButton("Instant payout")).toBeEnabled());
      fireEvent.click(pageButton("Instant payout"));
      return within(await screen.findByRole("dialog", { name: "Transfer Stripe balance" }));
    };
    open(BankingPage);
    await screen.findByText("Instant: $500.00");
    let dialog = await instantDialog();
    overrides.set(instantKey, () => Promise.reject(new TypeError("Load failed")));
    fireEvent.click(dialog.getByRole("button", { name: "Confirm instant" }));
    await screen.findByText(/^Payout not confirmed: /);
    // It went through after all: nothing is left to send instantly.
    balanceNow(1000, 0);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByText("Instant: $0.00");
    dialog = await instantDialog();
    expect(dialog.getByLabelText("Payout amount")).toHaveValue(500);
    expect(dialog.getByRole("alert")).toHaveTextContent("Your last try at this amount was not confirmed.");
    // Another method and amount, then back: Instant is still offered, and lands on the open try.
    fireEvent.click(dialog.getByRole("button", { name: /Standard.*No instant fee/ }));
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "200" } });
    fireEvent.click(dialog.getByRole("button", { name: /Instant.*fee/ }));
    expect(dialog.getByLabelText("Payout amount")).toHaveValue(500);
    overrides.set(instantKey, () => response({ payout_id: "po_example", amount: 500, status: "pending" }));
    const confirm = dialog.getByRole("button", { name: "Confirm instant" });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(instantSent()).toHaveLength(2));
    expect(instantSent()[1]).toEqual(instantSent()[0]);
  });
  it("reads the payouts list again after a payout, and treats the same amount as a new request next time", async () => {
    let dialog = await bankDialog();
    overrides.set(payoutKey, () => response({ payout_id: "po_example", amount: 1500, status: "pending" }));
    const before = reads("payouts");
    await confirmPayout(dialog);
    await waitFor(() => expect(reads("payouts")).toBe(before + 1));
    dialog = await reopenBankDialog();
    await confirmPayout(dialog);
    await waitFor(() => expect(payoutsSent()).toHaveLength(2));
    expect(payoutsSent()[1].amount).toBe(payoutsSent()[0].amount);
    expect(payoutsSent()[1].idempotency_key).not.toBe(payoutsSent()[0].idempotency_key);
  });
  it("shows an instant payout's amount as what arrives, with the fee beside it and not taken out of it", async () => {
    const dialog = await bankDialog();
    fireEvent.click(dialog.getByRole("button", { name: /Instant.*fee/ }));
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "100" } });
    expect(dialog.getByText("Arrives at your bank").parentElement).toHaveTextContent("$100.00");
    expect(
      dialog.getByText("Instant fee estimate, from your Stripe balance").parentElement,
    ).toHaveTextContent("$1.50");
    expect(dialog.queryByText("Net Transfer")).toBeNull();
    expect(dialog.queryByText("$98.50")).toBeNull();
  });
  it("does not expose a zero balance or payout action after a failed balance read", async () => {
    overrides.set("GET /api/admin/banking/balance", () =>
      response({ error: "Balance unavailable" }, 503),
    );
    open(BankingPage);
    await screen.findByText(/Couldn't load balance/);
    screen
      .getAllByRole("button", { name: "Standard payout", exact: true })
      .forEach((button) => expect(button).toBeDisabled());
    expect(
      screen.getByRole("button", { name: "Instant payout", exact: true }),
    ).toBeDisabled();
    overrides.delete("GET /api/admin/banking/balance");
    fireEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("button", { name: "Standard payout", exact: true })
          .at(-1),
      ).toBeEnabled(),
    );
  });
  it("retains reconciliation values and its original payload after failure", async () => {
    open(BankingPage);
    fireEvent.click(await screen.findByRole("button", { name: /^Payout 7\/19\/2026/ }));
    edit("Actual amount", "119.50");
    edit("Notes", "Keep this note");
    const key = "POST /api/admin/banking/reconciliation/payout-example";
    overrides.set(key, () => response({ error: "Write unavailable" }, 503));
    fireEvent.click(
      screen.getByRole("button", { name: "Reconcile", exact: true }),
    );
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Notes")).toHaveValue("Keep this note");
    expect(requests.find((r) => r.key === key).body).toEqual({
      actual_amount: 119.5,
      notes: "Keep this note",
    });
  });
  it.each(["0", "-5", "0.001", "1e2"])("does not take %s as the amount the bank received", async (typed) => {
    open(BankingPage);
    fireEvent.click(await screen.findByRole("button", { name: /^Payout 7\/19\/2026/ }));
    edit("Actual amount", typed);
    expect(screen.getByRole("button", { name: "Reconcile", exact: true })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Dollars and cents above $0");
    edit("Actual amount", "119.5");
    expect(screen.getByRole("button", { name: "Reconcile", exact: true })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("takes a payout that took money out of the bank only with its minus sign", async () => {
    overrides.set("GET /api/admin/banking/reconciliation", () =>
      response({ payouts: [{ ...defaults["/api/admin/banking/reconciliation"].payouts[0], amount: -45 }] }),
    );
    open(BankingPage);
    fireEvent.click(await screen.findByRole("button", { name: /^Payout 7\/19\/2026/ }));
    edit("Actual amount", "45");
    expect(screen.getByRole("button", { name: "Reconcile", exact: true })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("This payout took money out: type it with a minus sign");
    edit("Actual amount", "-45");
    const key = "POST /api/admin/banking/reconciliation/payout-example";
    overrides.set(key, () => response({ ok: true }));
    fireEvent.click(screen.getByRole("button", { name: "Reconcile", exact: true }));
    await waitFor(() => expect(requests.find((r) => r.key === key)?.body).toEqual({ actual_amount: -45, notes: "" }));
  });
  it("shows each reconciliation payout's arrival day", async () => {
    open(BankingPage);
    fireEvent.click(await screen.findByRole("button", { name: /^Payout 7\/19\/2026/ }));
    expect(screen.getByRole("group", { name: "Match the payout arriving 7/21/2026" })).toBeInTheDocument();
  });
  it("says once that the Dashboard charts could not be read, never $0, and reads them again on Retry", async () => {
    const key = "GET /api/admin/banking/charts";
    overrides.set(key, () => response({ error: "no" }, 500));
    open(BankingPage);
    fireEvent.click(within(screen.getByRole("navigation", { name: "Banking section" })).getByRole("button", { name: "Dashboard" }));
    await screen.findByText("The charts could not be loaded.");
    expect(screen.queryByText("Unavailable")).toBeNull();
    expect(screen.queryByText(/came in/)).toBeNull();
    overrides.delete(key);
    fireEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));
    expect(await screen.findByText("$500 more came in than went out")).toBeVisible();
    expect(screen.getByText("Supplies take 98% of what you spend")).toBeVisible();
  });
  it("keeps taxability confirmation and restores the enabled control after failure", async () => {
    open(TaxPage);
    await taxSection("Setup", "Taxability");
    const control = await screen.findByRole("button", {
      name: "Change Example pest control",
    });
    fireEvent.click(control);
    const question = await screen.findByRole("dialog");
    expect(question).toHaveTextContent(/Example pest control.*EXEMPT/);
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(control).toBeEnabled());
    expect(requests.filter((r) => r.key.startsWith("PUT"))).toHaveLength(0);
    const key = "PUT /api/admin/tax/service-taxability/service-example";
    overrides.set(key, () => response({ error: "Update unavailable" }, 503));
    fireEvent.click(control);
    fireEvent.click(await screen.findByRole("button", { name: "Change tax status" }));
    await screen.findByRole("alert");
    await waitFor(() => expect(control).toBeEnabled());
    expect(control.closest(".money-card")).toHaveTextContent("Taxable");
    expect(requests.find((r) => r.key === key).body).toEqual({
      isTaxable: false,
    });
  });
  it("retains a failed expense draft and blocks duplicate submission", async () => {
    open(TaxPage);
    await taxSection("Expenses");
    fireEvent.click(
      await screen.findByRole("button", { name: "Add expense", exact: true }),
    );
    edit("Description *", "Synthetic expense");
    edit("Amount *", "85.50");
    edit("Date *", "2099-01-01");
    const key = "POST /api/admin/tax/expenses",
      release = hold(key);
    const button = screen.getByRole("button", { name: "Save", exact: true });
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(requests.filter((r) => r.key === key)).toHaveLength(1);
    expect(screen.getByLabelText("Description *")).toBeDisabled();
    await act(async () =>
      release(response({ error: "Expense unavailable" }, 503)),
    );
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Description *")).toHaveValue(
      "Synthetic expense",
    );
    expect(requests.find((r) => r.key === key).body).toEqual({
      categoryId: "",
      description: "Synthetic expense",
      amount: 85.5,
      expenseDate: "2099-01-01",
      vendorName: "",
      paymentMethod: "card",
    });
  });
  it("renders failed expense reads with a safe retry instead of empty totals", async () => {
    overrides.set("GET /api/admin/tax/expenses", () =>
      response({ error: "Read unavailable" }, 503),
    );
    open(TaxPage);
    await taxSection("Expenses");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load expenses",
    );
    expect(
      screen.queryByText("Deductible", { exact: true }),
    ).not.toBeInTheDocument();
    overrides.set("GET /api/admin/tax/expenses", () =>
      response({ total: 1, expenses: [], summary: [{ category: "Example", total: 40, deductible: 25 }] }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Retry", exact: true }),
    );
    await screen.findByText("Deductible", { exact: true });
  });
  it.each([
    [{}, null],
    [{ matched_expense: 2, matched_payout: 3 }, "5"],
  ])(
    "shows no matched count while counts are unavailable, or when there are none (%j)",
    async (counts, expected) => {
      const key = "GET /api/admin/tax/bank-import/status";
      overrides.set(key, () => response({ enabled: true, counts: {} }));
      overrides.set("GET /api/admin/tax/bank-import/coverage", () =>
        response({ months: [] }),
      );
      overrides.set("GET /api/admin/tax/bank-import/transactions", () =>
        response({ transactions: [], hasMore: false }),
      );
      open(TaxPage);
      await taxSection("Expenses");
      await screen.findByRole("button", { name: "Import", exact: true });
      const release = hold(key);
      await taxSection("Expenses", "Import");
      expect(screen.queryByText("Matched", { exact: true })).not.toBeInTheDocument();
      await act(async () =>
        release(response({ error: "Counts unavailable" }, 503)),
      );
      const error = await screen.findByRole("alert");
      expect(error).toHaveTextContent("Counts unavailable");
      expect(screen.queryByText("Matched", { exact: true })).not.toBeInTheDocument();
      overrides.set(key, () => response({ enabled: true, counts }));
      fireEvent.click(
        within(error).getByRole("button", { name: "Retry", exact: true }),
      );
      await waitFor(() => expect(screen.queryByText("Counts unavailable", { exact: false })).not.toBeInTheDocument());
      if (expected === null) expect(screen.queryByText("Matched", { exact: true })).not.toBeInTheDocument();
      else expect(within((await screen.findByText("Matched", { exact: true })).parentElement).getByText(expected, { exact: true })).toBeInTheDocument();
    },
  );
  it("does not append an old page while a new bank-import filter is loading", async () => {
    const key = "GET /api/admin/tax/bank-import/transactions";
    const oldRow = { id: "old-row", description: "Previous filter row", status: "ignored", amount: 10 };
    const newRow = { ...oldRow, id: "new-row", description: "Filtered first page", status: "unmatched" };
    overrides.set("GET /api/admin/tax/bank-import/status", () => response({ enabled: true, counts: {} }));
    overrides.set("GET /api/admin/tax/bank-import/coverage", () => response({ months: [] }));
    overrides.set(key, () => response({ transactions: [oldRow], hasMore: true }));
    open(TaxPage);
    await taxSection("Expenses", "Import");
    await screen.findByText(oldRow.description);
    const releaseFilter = hold(key);
    edit("Status", "unmatched");
    await screen.findByText("Loading bank transactions…");
    expect(screen.queryByRole("button", { name: "Load 200 more" })).not.toBeInTheDocument();
    expect(screen.queryByText(oldRow.description)).not.toBeInTheDocument();
    expect(requests.filter((r) => r.key === key).map((r) => r.query)).toEqual([
      "?limit=200&offset=0", "?limit=200&offset=0&status=unmatched",
    ]);
    await act(async () => releaseFilter(response({ transactions: [newRow], hasMore: true })));
    await screen.findByText(newRow.description);
    const releaseMore = hold(key);
    const more = screen.getByRole("button", { name: "Load 200 more" });
    act(() => { fireEvent.click(more); fireEvent.click(more); });
    expect(more).toBeDisabled();
    expect(requests.filter((r) => r.key === key)).toHaveLength(3);
    expect(requests.filter((r) => r.key === key).at(-1).query).toBe("?limit=200&offset=1&status=unmatched");
    await act(async () => releaseMore(response({ transactions: [{ ...newRow, id: "next-row", description: "Filtered next page" }], hasMore: false })));
    await screen.findByText("Filtered next page");
    expect(screen.getByText(newRow.description)).toBeInTheDocument();
    expect(screen.queryByText(oldRow.description)).not.toBeInTheDocument();
  });
  it("sets up a Plaid connection: an existing CSV label continues its series the day after its last row", async () => {
    overrides.set("GET /api/admin/tax/bank-import/status", () =>
      response({ enabled: true, plaidEnabled: true, counts: {} }));
    overrides.set("GET /api/admin/tax/bank-import/coverage", () => response({ months: [] }));
    overrides.set("GET /api/admin/tax/bank-import/transactions", () => response({ transactions: [], hasMore: false }));
    overrides.set("GET /api/admin/tax/bank-import/plaid/status", () => response({
      configured: true, tokenKey: true, env: "sandbox",
      existingLabels: [{ label: "capone-checking", accountType: "bank", lastDate: "2026-09-10", rows: 42 }],
      items: [{
        id: "item-1", institutionName: "Synthetic Bank", status: "setup", lastSyncedAt: null, lastError: null,
        accounts: [{
          id: "acct-1", name: "Checking", mask: "0001", plaidType: "depository", plaidSubtype: "checking",
          accountLabel: "synthetic-bank-checking-0001", accountType: "bank", syncFrom: "2026-01-01", enabled: true,
        }],
      }],
    }));
    overrides.set("POST /api/admin/tax/bank-import/plaid/items/item-1/setup", () =>
      response({ success: true, sync: { inserted: 3, updated: 0, deleted: 0, flagged: 0, skips: { pending: 2 }, complete: true, matching: null, matchingError: null } }));
    open(TaxPage);
    await taxSection("Expenses", "Import");
    const label = await screen.findByDisplayValue("synthetic-bank-checking-0001");
    fireEvent.change(label, { target: { value: "capone-checking" } });
    expect(await screen.findByText("42 rows already imported, last 2026-09-10")).toBeInTheDocument();
    expect(screen.getByDisplayValue("2026-09-11")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save and sync" }));
    await screen.findByText("Synced: 3 new");
    expect(requests.find((r) => r.key === "POST /api/admin/tax/bank-import/plaid/items/item-1/setup").body).toEqual({
      accounts: [{ id: "acct-1", accountLabel: "capone-checking", accountType: "bank", syncFrom: "2026-09-11", enabled: true }],
    });
  });
  it("shows a bank correction on a reviewed row and applies it only once the row is unlinked", async () => {
    overrides.set("GET /api/admin/tax/bank-import/status", () =>
      response({ enabled: true, plaidEnabled: true, bankChanges: 2, counts: {} }));
    overrides.set("GET /api/admin/tax/bank-import/coverage", () => response({ months: [] }));
    overrides.set("GET /api/admin/tax/bank-import/plaid/status", () =>
      response({ configured: true, tokenKey: true, env: "sandbox", existingLabels: [], items: [] }));
    const base = { txn_date: "2026-09-05", account_label: "card", account_type: "card", direction: "debit", amount: 10 };
    overrides.set("GET /api/admin/tax/bank-import/transactions", () => response({
      hasMore: false,
      transactions: [
        { ...base, id: "row-linked", description: "Linked purchase", status: "matched_expense",
          suggestion: { plaidModified: { amount: 12.34, direction: "debit", txn_date: "2026-09-06", description: "FIXED" } } },
        { ...base, id: "row-created", description: "Created purchase", status: "created_expense",
          suggestion: { plaidModified: { amount: 8, direction: "debit", txn_date: "2026-09-04", description: "FIXED 3" } } },
        { ...base, id: "row-open", description: "Open purchase", status: "unmatched",
          suggestion: { plaidModified: { amount: 9, direction: "debit", txn_date: "2026-09-07", description: "FIXED 2" } } },
        { ...base, id: "row-plain", description: "Plain purchase", status: "unmatched", suggestion: null },
      ],
    }));
    overrides.set("POST /api/admin/tax/bank-import/plaid/rows/row-open/bank-change", () => response({ success: true }));
    open(TaxPage);
    await taxSection("Expenses", "Import");
    expect(await screen.findByText(/The bank changed this to \$12\.34 debit on 2026-09-06\. Unlink to apply it\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Changed by bank (2)" })).toBeInTheDocument();
    expect(screen.getByText(/\$8\.00 debit on 2026-09-04\. Edit the expense created from this row to match, then dismiss\./)).toBeInTheDocument();
    const apply = screen.getAllByRole("button", { name: "Apply bank's change" });
    expect(apply).toHaveLength(1); // only the unlinked row
    // the unlinked row still holds the pre-correction values: the server
    // refuses claims on it, so only the plain row offers Create expense
    expect(screen.getAllByRole("button", { name: "Create expense" })).toHaveLength(1);
    expect(
      within(screen.getByText("Open purchase").closest("tr")).queryByRole("button", { name: "Create expense" }),
    ).not.toBeInTheDocument();
    fireEvent.click(apply[0]);
    await waitFor(() =>
      expect(requests.find((r) => r.key === "POST /api/admin/tax/bank-import/plaid/rows/row-open/bank-change")?.body)
        .toEqual({ action: "apply", expected: { plaidModified: { amount: 9, direction: "debit", txn_date: "2026-09-07", description: "FIXED 2" }, plaidRemoved: null } }));
  });
  it("shows the ledger's note under a parked row and on its Create expense button", async () => {
    overrides.set("GET /api/admin/tax/bank-import/status", () =>
      response({ enabled: true, plaidEnabled: false, bankChanges: 0, counts: {} }));
    overrides.set("GET /api/admin/tax/bank-import/coverage", () => response({ months: [] }));
    const base = { txn_date: "2025-03-14", account_label: "ledger-3098", account_type: "bank", direction: "debit", amount: 61.5, status: "unmatched" };
    const note = 'no category in the portal for line 16b; the ledger says interest: "Card interest". Pick the category knowingly, or leave it for the return';
    overrides.set("GET /api/admin/tax/bank-import/transactions", () => response({
      hasMore: false,
      transactions: [
        { ...base, id: "row-parked", description: "INTEREST CHARGE ON PURCHASES", suggestion: { review: true, note } },
        { ...base, id: "row-near", description: "ACME SUPPLY 4471", suggestion: { review: true, manualLink: true, note: "an expense of the same amount already in the portal: \"Acme Supply\" dated the same day: link this row to that expense in Bank Import, or create the expense there if it is a different purchase", categoryId: "cat-1", categoryName: "Supplies", categorySource: "ledger" } },
        { ...base, id: "row-plain", description: "Plain purchase", suggestion: null },
      ],
    }));
    open(TaxPage);
    await taxSection("Expenses", "Import");
    const parked = (await screen.findByText("INTEREST CHARGE ON PURCHASES")).closest("tr");
    expect(within(parked).getByText(/no category in the portal for line 16b/)).toBeInTheDocument();
    // the note reads at the 14px floor, and a category the ledger carried is named as the ledger's, not the AI's
    expect(within(parked).getByText(/no category in the portal for line 16b/).className).toMatch(/\btext-sm\b/);
    const near = screen.getByText("ACME SUPPLY 4471").closest("tr");
    expect(within(near).getByText("Ledger: Supplies")).toBeInTheDocument();
    expect(within(parked).getByRole("button", { name: "Create expense" }).getAttribute("title")).toMatch(/no category in the portal for line 16b/);
    const plain = screen.getByText("Plain purchase").closest("tr");
    expect(within(plain).queryByText(/no category in the portal/)).not.toBeInTheDocument();
    expect(within(plain).getByRole("button", { name: "Create expense" }).getAttribute("title")).toBeNull();
  });
  it("keeps bank-change Dismiss and Disconnect reachable after the Plaid feed is switched off", async () => {
    overrides.set("GET /api/admin/tax/bank-import/status", () =>
      response({ enabled: true, plaidEnabled: false, bankChanges: 1, counts: {} }));
    overrides.set("GET /api/admin/tax/bank-import/coverage", () => response({ months: [] }));
    overrides.set("GET /api/admin/tax/bank-import/transactions", () => response({
      hasMore: false,
      transactions: [{ id: "row-gone", txn_date: "2026-09-05", account_label: "card", account_type: "card", direction: "debit",
        amount: 10, description: "Withdrawn purchase", status: "matched_expense", suggestion: { plaidRemoved: true } }],
    }));
    overrides.set("POST /api/admin/tax/bank-import/plaid/rows/row-gone/bank-change", () => response({ success: true }));
    // a connection still in place: listed with Disconnect only
    overrides.set("GET /api/admin/tax/bank-import/plaid/status", () => response({
      configured: true, tokenKey: true, env: "sandbox", existingLabels: [],
      items: [{ id: "item-1", institutionName: "Synthetic Bank", status: "active", tokenReadable: true, lastSyncedAt: null, lastError: null,
        accounts: [{ id: "acct-1", name: "Card", mask: "1234", accountLabel: "card", accountType: "card", syncFrom: "2026-09-01", enabled: true }] }],
    }));
    open(TaxPage);
    await taxSection("Expenses", "Import");
    expect(await screen.findByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    expect(screen.getByText(/Live bank feeds are switched off/)).toBeInTheDocument();
    for (const name of ["Connect a bank", "Sync now", "Edit accounts"])
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(requests.find((r) => r.key === "POST /api/admin/tax/bank-import/plaid/rows/row-gone/bank-change")?.body)
        .toEqual({ action: "dismiss", expected: { plaidModified: null, plaidRemoved: true } }));
  });
  it("resumes Plaid Link on the Bank Import tab after a bank's OAuth redirect", async () => {
    overrides.set("GET /api/admin/tax/bank-import/status", () =>
      response({ enabled: true, plaidEnabled: true, counts: {} }));
    overrides.set("GET /api/admin/tax/bank-import/coverage", () => response({ months: [] }));
    overrides.set("GET /api/admin/tax/bank-import/transactions", () => response({ transactions: [], hasMore: false }));
    overrides.set("GET /api/admin/tax/bank-import/plaid/status", () =>
      response({ configured: true, tokenKey: true, env: "sandbox", existingLabels: [], items: [] }));
    overrides.set("POST /api/admin/tax/bank-import/plaid/connect", () => response({ success: true, itemId: "item-9" }));
    const create = vi.fn((config) => ({
      open: () => config.onSuccess("public-sandbox-1", { institution: { name: "Synthetic Bank" } }),
      destroy: () => {},
    }));
    vi.stubGlobal("Plaid", { create });
    localStorage.setItem("waves_plaid_link_resume", JSON.stringify({ linkToken: "link-sandbox-1", itemId: null }));
    window.history.pushState(null, "", "/admin/tax?oauth_state_id=state-1");
    try {
      open(TaxPage);
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      expect(create.mock.calls[0][0]).toMatchObject({
        token: "link-sandbox-1",
        receivedRedirectUri: `${window.location.origin}/admin/tax?oauth_state_id=state-1`,
      });
      expect(window.location.search).toBe("");
      await waitFor(() =>
        expect(requests.find((r) => r.key === "POST /api/admin/tax/bank-import/plaid/connect")?.body)
          .toEqual({ publicToken: "public-sandbox-1", institutionName: "Synthetic Bank" }));
      expect(requests.some((r) => r.key === "POST /api/admin/tax/bank-import/plaid/link-token")).toBe(false);
      await waitFor(() => expect(localStorage.getItem("waves_plaid_link_resume")).toBeNull());
    } finally {
      localStorage.removeItem("waves_plaid_link_resume");
      window.history.replaceState(null, "", "/");
    }
  });
  const activePlaidItem = () => {
    overrides.set("GET /api/admin/tax/bank-import/status", () =>
      response({ enabled: true, plaidEnabled: true, counts: {} }));
    overrides.set("GET /api/admin/tax/bank-import/coverage", () => response({ months: [] }));
    overrides.set("GET /api/admin/tax/bank-import/transactions", () => response({ transactions: [], hasMore: false }));
    overrides.set("GET /api/admin/tax/bank-import/plaid/status", () => response({
      configured: true, tokenKey: true, env: "sandbox", existingLabels: [],
      items: [{
        id: "item-1", institutionName: "Synthetic Bank", status: "active", lastSyncedAt: null, lastError: null,
        accounts: [{
          id: "acct-1", name: "Checking", mask: "0001", plaidType: "depository", plaidSubtype: "checking",
          accountLabel: "synthetic-bank-checking-0001", accountType: "bank", syncFrom: "2026-01-01", enabled: true,
        }],
      }],
    }));
  };
  it("holds a swipe while an account's Import switch is changed and not saved", async () => {
    activePlaidItem();
    open(TaxPage);
    await taxSection("Expenses", "Import");
    fireEvent.click(await screen.findByRole("button", { name: "Edit accounts" }));
    const turn = await screen.findByRole("switch", { name: "Import Checking" });
    expect(document.querySelector("[data-swipe-hold]")).toBeNull();
    fireEvent.click(turn);
    expect(turn.closest("[data-swipe-hold]")).not.toBeNull();
    fireEvent.click(turn);
    expect(document.querySelector("[data-swipe-hold]")).toBeNull();
  });
  it("adds accounts to a connection: Link opens with account selection, then a new account waits for confirmation", async () => {
    activePlaidItem();
    overrides.set("POST /api/admin/tax/bank-import/plaid/link-token", () => response({ linkToken: "link-sandbox-2" }));
    overrides.set("POST /api/admin/tax/bank-import/plaid/items/item-1/accounts-changed", () =>
      response({ success: true, added: 1, setup: true, unshared: [], sync: null }));
    let resumeDuringLink = null;
    const create = vi.fn((config) => ({
      open: () => {
        resumeDuringLink = JSON.parse(localStorage.getItem("waves_plaid_link_resume"));
        config.onSuccess("public-sandbox-2", {});
      },
      destroy: () => {},
    }));
    vi.stubGlobal("Plaid", { create });
    open(TaxPage);
    await taxSection("Expenses", "Import");
    fireEvent.click(await screen.findByRole("button", { name: "Add accounts" }));
    await screen.findByText(/^Confirm the accounts below: turn on Import for each account to sync/);
    expect(requests.find((r) => r.key === "POST /api/admin/tax/bank-import/plaid/link-token").body)
      .toEqual({ itemId: "item-1", addAccounts: true });
    // a bank's OAuth redirect resumes this session as Add accounts, not as a re-login
    expect(resumeDuringLink).toEqual({ linkToken: "link-sandbox-2", itemId: "item-1", addAccounts: true });
    expect(requests.some((r) => r.key.endsWith("/reconnected"))).toBe(false);
  });
  it("resumes an Add accounts session after the bank's OAuth redirect and flags an account left unticked", async () => {
    activePlaidItem();
    overrides.set("POST /api/admin/tax/bank-import/plaid/items/item-1/accounts-changed", () =>
      response({
        success: true, added: 0, setup: false,
        unshared: [{ id: "acct-1", name: "Checking", mask: "0001" }],
        sync: { inserted: 0, updated: 0, deleted: 0, flagged: 0 },
      }));
    const create = vi.fn((config) => ({ open: () => config.onSuccess("public-sandbox-3", {}), destroy: () => {} }));
    vi.stubGlobal("Plaid", { create });
    localStorage.setItem("waves_plaid_link_resume",
      JSON.stringify({ linkToken: "link-sandbox-3", itemId: "item-1", addAccounts: true }));
    window.history.pushState(null, "", "/admin/tax?oauth_state_id=state-2");
    try {
      open(TaxPage);
      expect(await screen.findByText(/The bank no longer shares Checking ••0001/)).toHaveTextContent(
        "No new account was shared. Synced: 0 new. The bank no longer shares Checking ••0001, so no new transactions arrive for it. Click Add accounts again and tick it.",
      );
      expect(create.mock.calls[0][0].token).toBe("link-sandbox-3");
      expect(requests.some((r) => r.key.endsWith("/reconnected"))).toBe(false);
      expect(requests.some((r) => r.key === "POST /api/admin/tax/bank-import/plaid/link-token")).toBe(false);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
  it("keeps the bank-import gate closed on a failed status read", async () => {
    overrides.set("GET /api/admin/tax/bank-import/status", () =>
      response({ error: "Read unavailable" }, 503),
    );
    open(TaxPage);
    await taxSection("Expenses");
    await screen.findByRole("button", { name: "Add expense" });
    expect(
      screen.queryByRole("button", { name: "Import", exact: true }),
    ).not.toBeInTheDocument();
    // the ledger leaf is nested under bank import: nothing asks for it
    expect(screen.queryByRole("button", { name: "Inbox", exact: true })).not.toBeInTheDocument();
    expect(requests.some((r) => r.key === "GET /api/admin/tax/bank-import/ledger/status")).toBe(false);
  });
  // With bank import on, the Inbox leaf exists and opens the ledger.
  it("shows the Inbox leaf when bank import is on", async () => {
    const key = "GET /api/admin/tax/bank-import/ledger/status";
    overrides.set("GET /api/admin/tax/bank-import/status", () => response({ enabled: true, counts: {} }));
    overrides.set(key, () => response({ rules: 0, inbox: 0, income: 0, bankImport: 0, unexamined: 0 }));
    overrides.set("GET /api/admin/tax/bank-import/ledger/inbox", () => response({ rows: [], total: 0 }));
    overrides.set("GET /api/admin/tax/bank-import/ledger/rules", () => response({ rules: [] }));
    open(TaxPage);
    await taxSection("Expenses");
    await screen.findByRole("button", { name: "Import", exact: true });
    fireEvent.click(await screen.findByRole("button", { name: "Inbox", exact: true }));
    expect(await screen.findByRole("button", { name: "Apply rules now", exact: true })).toBeInTheDocument();
    expect(requests.some((r) => r.key === "GET /api/admin/tax/bank-import/ledger/inbox")).toBe(true);
  });
});

describe("Taxes overview", () => {
  it("shows deadlines once and links to Filings and Exports", async () => {
    overrides.set("GET /api/admin/tax/dashboard", () =>
      response({
        ytdTaxCollected: 1680,
        expenses: { total: 24860, count: 142 },
        equipment: { bookValue: 9500, count: 8 },
        nextDeadlines: [
          { id: "dl-1", title: "Quarterly return", dueDate: "2099-01-15", status: "upcoming" },
        ],
      }),
    );
    overrides.set("GET /api/admin/billing-recovery/aging", () =>
      response({ total_outstanding: 840, invoice_count: 6, aging: { over_90: 120 } }),
    );
    open(TaxPage);
    expect(await screen.findAllByText("Quarterly return")).toHaveLength(1);
    expect(screen.getByText("$120.00 over 90 days")).toBeInTheDocument();

    expect(screen.queryByRole("combobox", { name: /section/i })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Filings" }));
    expect(await screen.findByText("Synthetic filing")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Overview" }));
    fireEvent.click(await screen.findByRole("button", { name: "Exports" }));
    expect(screen.getByRole("button", { name: "Exports" })).toHaveAttribute("aria-current", "page");
  });
});

describe("Banking: Cash today card", () => {
  const cashToday = {
    fetched_at: "2026-11-05T15:00:00.000Z",
    accounts: [
      {
        name: "Synthetic Checking", mask: "1111", account_label: "Synthetic Checking",
        account_type: "bank", available: 1000, current: 1100, currency: "USD",
        balance_as_of: "2026-11-05T13:30:00Z",
      },
      {
        name: "Second Checking", mask: "2222", account_label: "Second Checking",
        account_type: "bank", available: null, current: 250.5, currency: "USD",
        balance_as_of: null,
      },
    ],
    cards: [
      {
        name: "Synthetic Card", mask: "3333", account_label: "Synthetic Card",
        account_type: "card", available: 5000, current: 400, currency: "USD",
        balance_as_of: null,
      },
    ],
    unavailable: [
      { institution_name: "Synthetic Bank", reason: "login_required" },
      { institution_name: "Other Bank", reason: "error" },
    ],
    in_transit: {
      total: 300,
      payouts: [{ amount: 300, arrival_day: "2026-11-06", status: "in_transit", bank_last_four: "9999" }],
    },
    totals: { bank_usd: 1250.5, owed_usd: 400, in_transit_usd: 300 },
  };

  it("shows the selected section above the fold by keeping the cash summary and payout controls on Payouts", async () => {
    const cashKey = "GET /api/admin/banking/cash-today";
    overrides.set(cashKey, () => response(cashToday));
    const scrollTo = vi.fn();
    render(
      <MemoryRouter>
        <main id="admin-main" ref={(el) => { if (el) el.scrollTo = scrollTo; }}>
          <BankingPage />
        </main>
      </MemoryRouter>,
    );
    const nav = within(screen.getByRole("navigation", { name: "Banking section" }));
    const summary = await screen.findByText("Cash today");
    expect(summary).toBeVisible();
    fireEvent.click(nav.getByRole("button", { name: "Dashboard" }));
    expect(await screen.findByText("$500 more came in than went out")).toBeVisible();
    expect(summary).not.toBeVisible();
    expect(screen.queryAllByRole("button", { name: /^(Standard|Instant) payout$/ })).toHaveLength(0);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" });

    fireEvent.click(nav.getByRole("button", { name: "Payouts" }));
    expect(summary).toBeVisible();
    expect(screen.getByRole("button", { name: "Instant payout" })).toBeVisible();
    expect(requests.filter((r) => r.key === cashKey)).toHaveLength(1);
  });

  it("shows balances, the Stripe parts, the total and the muted lines", async () => {
    overrides.set("GET /api/admin/banking/cash-today", () => response(cashToday));
    open(BankingPage);
    expect(await screen.findByText("Cash today")).toBeInTheDocument();
    expect(screen.getByText(/Synthetic Checking ••1111/)).toBeInTheDocument();
    expect(screen.getByText(/as of Nov 5, 8:30 AM ET/)).toBeInTheDocument();
    expect(screen.getByText("as of the last bank update")).toBeInTheDocument();
    expect(screen.getByText("Stripe: available and pending")).toBeInTheDocument();
    expect(screen.getByText("Stripe payouts on the way")).toBeInTheDocument();
    expect(screen.getByText(/next arrives/)).toHaveTextContent("11/6/2026");
    // 1250.50 + (1500 + 100) + 300
    expect(screen.getByText("$3,150.50")).toBeInTheDocument();
    expect(screen.getByText("Total")).toBeInTheDocument();
    expect(screen.getByText("Owed on card ••3333: $400.00 (not counted)")).toBeInTheDocument();
    expect(screen.getByText("Synthetic Bank needs a new sign-in: Tax page → Live bank feeds")).toBeInTheDocument();
    expect(screen.getByText("Other Bank balance is unavailable right now")).toBeInTheDocument();
  });

  it("labels the total honestly when the Stripe balance failed", async () => {
    overrides.set("GET /api/admin/banking/cash-today", () => response(cashToday));
    overrides.set("GET /api/admin/banking/balance", () => response({ error: "down" }, 503));
    open(BankingPage);
    expect(await screen.findByText("Total without Stripe")).toBeInTheDocument();
    expect(screen.queryByText("Stripe: available and pending")).not.toBeInTheDocument();
  });

  it("names an account the bank stopped sharing and shows a dash for a missing balance", async () => {
    overrides.set("GET /api/admin/banking/cash-today", () =>
      response({
        ...cashToday,
        accounts: [
          { ...cashToday.accounts[0] },
          { ...cashToday.accounts[1], available: null, current: null },
        ],
        cards: [{ ...cashToday.cards[0], current: null }],
        unavailable: [
          { institution_name: "Synthetic Bank", reason: "not_shared", mask: "4444", account_type: "bank" },
          { institution_name: "Other Bank", reason: "needs_confirmation" },
        ],
      }),
    );
    open(BankingPage);
    expect(await screen.findByText("Cash today")).toBeInTheDocument();
    expect(
      screen.getByText("Synthetic Bank no longer shares ••4444: Tax page → Live bank feeds → Add accounts (not counted)"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Other Bank reported a new or changed account: confirm it on Tax page → Live bank feeds"),
    ).toBeInTheDocument();
    // an unknown card balance is no proof the card owes nothing
    expect(screen.getByText("Owed on card ••3333: balance unavailable (not counted)")).toBeInTheDocument();
    // in the card: the Next payout tile shows its own dash when no payout is scheduled
    expect(within(screen.getByText("Cash today").closest("section")).getByText("—")).toBeInTheDocument();
  });

  it("reads the card again after a payout succeeds, so the new payout shows as on the way", async () => {
    const cashKey = "GET /api/admin/banking/cash-today";
    overrides.set(cashKey, () => response(cashToday));
    overrides.set("POST /api/admin/banking/payouts/standard", () =>
      response({ id: "po_example", amount: 100, status: "pending" }),
    );
    const dialog = await bankDialog();
    await waitFor(() => expect(requests.filter((r) => r.key === cashKey)).toHaveLength(1));
    fireEvent.change(dialog.getByLabelText("Payout amount"), { target: { value: "100" } });
    fireEvent.click(dialog.getByRole("button", { name: "Confirm standard" }));
    await waitFor(() => expect(requests.filter((r) => r.key === cashKey)).toHaveLength(2));
  });

  it.each([403, 500])("renders nothing when the card read answers %i", async (status) => {
    overrides.set("GET /api/admin/banking/cash-today", () => response({ error: "no" }, status));
    open(BankingPage);
    await waitFor(() =>
      expect(requests.some((r) => r.key === "GET /api/admin/banking/cash-today")).toBe(true),
    );
    await screen.findByText("Deposited");
    expect(screen.queryByText("Cash today")).not.toBeInTheDocument();
  });
});

describe("Banking: Cash forecast tab", () => {
  const nav = () => within(screen.getByRole("navigation", { name: "Banking section" }));
  const inputsKey = "GET /api/admin/banking/cash-forecast/inputs";

  it("lists Forecast when the forecast inputs read answers, and opens it", async () => {
    overrides.set(inputsKey, () => response({ items: [], settings: { floor_cents: null, last_year_receipts: {}, updated_at: null }, kinds: ["other"], cadences: ["once"] }));
    overrides.set("GET /api/admin/banking/cash-forecast", () => response({
      fetched_at: "2026-11-05T15:00:00.000Z", today: "2026-11-05", window_end: "2027-01-31",
      opening: { bank_usd: 4321, partial: false, card_owed_usd: 0 }, expected_available: false, weeks: [],
      lowest: { booked: null, expected: null, booked_with_hire: null, expected_with_hire: null }, method: {}, missing: [],
    }));
    open(BankingPage);
    fireEvent.click(await nav().findByRole("button", { name: "Forecast" }));
    expect(await screen.findByText("Week by week")).toBeInTheDocument();
  });

  it("opens straight on the tab from the low-week bell's link (?tab=forecast)", async () => {
    overrides.set(inputsKey, () => response({ items: [], settings: { floor_cents: null, last_year_receipts: {}, updated_at: null }, kinds: ["other"], cadences: ["once"] }));
    overrides.set("GET /api/admin/banking/cash-forecast", () => response({
      fetched_at: "2026-11-05T15:00:00.000Z", today: "2026-11-05", window_end: "2027-01-31",
      opening: { bank_usd: 4321, partial: false, card_owed_usd: 0 }, expected_available: false, weeks: [],
      lowest: { booked: null, expected: null, booked_with_hire: null, expected_with_hire: null }, method: {}, missing: [],
    }));
    render(
      <MemoryRouter initialEntries={["/admin/banking?tab=forecast"]}>
        <BankingPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Week by week")).toBeInTheDocument();
    expect(await nav().findByRole("button", { name: "Forecast" })).toHaveAttribute("aria-current", "page");
  });

  it("keeps Forecast hidden when the inputs read answers 403", async () => {
    overrides.set(inputsKey, () => response({ error: "no" }, 403));
    open(BankingPage);
    await waitFor(() => expect(requests.some((r) => r.key === inputsKey)).toBe(true));
    expect(nav().getAllByRole("button").map((b) => b.textContent)).toEqual(["Payouts", "Dashboard", "Exports"]);
    expect(screen.queryByRole("button", { name: "Forecast" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: /section/i })).not.toBeInTheDocument();
  });
});

describe("Banking: sections, amounts and the export preview", () => {
  const nav = () => within(screen.getByRole("navigation", { name: "Banking section" }));
  const listKey = "GET /api/admin/banking/payouts";
  function Where() {
    return <output data-testid="where">{useLocation().search}</output>;
  }
  const openAt = (address) =>
    render(
      <MemoryRouter initialEntries={[address]}>
        <BankingPage />
        <Where />
      </MemoryRouter>,
    );

  it("opens the section its link names, an old Cashflow link too, and keeps the rest of the address when the section changes", async () => {
    openAt("/admin/banking?tab=cashflow&from=bell");
    expect(await screen.findByText("$500 more came in than went out")).toBeVisible();
    expect(nav().getByRole("button", { name: "Dashboard" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(nav().getByRole("button", { name: "Exports" }));
    expect(screen.getByTestId("where").textContent).toBe("?tab=exports&from=bell");
    fireEvent.click(nav().getByRole("button", { name: "Payouts" }));
    expect(screen.getByTestId("where").textContent).toBe("?tab=payouts&from=bell");
    expect(await screen.findByText("Recent payouts")).toBeInTheDocument();
  });

  it("opens Payouts when the link names a section that does not exist", async () => {
    openAt("/admin/banking?tab=nonsense");
    expect(await screen.findByText("Recent payouts")).toBeInTheDocument();
  });

  it("shows a dash when no payout is scheduled, the instant amount, and no month count before it is read", async () => {
    const release = hold("GET /api/admin/banking/stats");
    open(BankingPage);
    expect(await screen.findByText("Instant: $500.00")).toBeInTheDocument();
    const next = screen.getByText("Next payout").parentElement;
    expect(next).toHaveTextContent("—");
    expect(next).toHaveTextContent("No payout scheduled");
    expect(next).not.toHaveTextContent("$0.00");
    expect(screen.queryByText(/payouts? this month/)).toBeNull();
    await act(async () => release(response({ mtd_deposited: 100, payout_count: 1 })));
    expect(await screen.findByText("1 payout this month")).toBeInTheDocument();
  });

  it("puts the minus sign before the dollar sign", async () => {
    overrides.set("GET /api/admin/banking/reconciliation", () => response({ payouts: [] }));
    overrides.set(listKey, () =>
      response({
        payouts: [{ id: "payout-a", amount: 120, status: "paid", created_at_stripe: "2026-07-19T14:05:00.000Z" }],
        total: 1,
        page: 1,
        pages: 1,
      }),
    );
    overrides.set(`${listKey}/payout-a`, () =>
      response({ payout: {}, transactions: [{ type: "refund", description: "Synthetic refund", amount: -45, fee: 0, net: -45 }] }),
    );
    open(BankingPage);
    fireEvent.click(await screen.findByRole("button", { name: "Payout 7/19/2026, $120.00" }));
    expect(await screen.findAllByText("-$45.00")).toHaveLength(2);
    // One page of payouts says how many there are, with no "1–1 of 1".
    expect(screen.getByText("1 payout")).toBeInTheDocument();
    expect(screen.queryByText(/1–1 of/)).toBeNull();
    expect(screen.queryByText("$-45.00")).toBeNull();
  });

  it("does not leave a payout open when its page of the list is left and opened again", async () => {
    overrides.set(listKey, () => {
      const page = new URLSearchParams(requests.at(-1).query).get("page");
      return response({
        payouts: [{ id: `payout-page-${page}`, amount: 120, status: "paid", created_at_stripe: `2026-07-0${page}T14:05:00.000Z` }],
        total: 21,
        page: Number(page),
        pages: 2,
      });
    });
    overrides.set(`${listKey}/payout-page-1`, () => response({ payout: {}, transactions: [] }));
    open(BankingPage);
    fireEvent.click(await screen.findByRole("button", { name: "Payout 7/1/2026, $120.00" }));
    expect(await screen.findByText("No transaction details available")).toBeInTheDocument();
    expect(screen.getByText("1–20 of 21 payouts")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next page", exact: true }));
    await screen.findByRole("button", { name: "Payout 7/2/2026, $120.00" });
    fireEvent.click(screen.getByRole("button", { name: "Previous page", exact: true }));
    expect(await screen.findByRole("button", { name: "Payout 7/1/2026, $120.00" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("No transaction details available")).toBeNull();
  });

  it("previews the paid payouts the file will hold, with their count, and needs both days", async () => {
    overrides.set(listKey, () =>
      response({
        payouts: [{ id: "payout-a", amount: 120, status: "paid", arrival_date: "2026-07-21T00:00:00.000Z" }],
        total: 7,
        page: 1,
        pages: 2,
      }),
    );
    openAt("/admin/banking?tab=exports");
    expect(await screen.findByText("Newest 1 of 7 paid payouts in the file")).toBeInTheDocument();
    const previews = () => requests.filter((r) => r.key === listKey);
    expect(previews()[0].query).toContain("status=paid");
    const before = previews().length;
    edit("Start date", "");
    expect(screen.getByText("Pick a start date and an end date, start first.")).toBeInTheDocument();
    expect(screen.queryByText(/paid payouts? in the file/)).toBeNull();
    expect(screen.getByRole("button", { name: "Download" })).toBeDisabled();
    expect(previews()).toHaveLength(before);
  });

  it("builds the export days from the ET calendar", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 9 PM ET on Dec 31: already Jan 1 in UTC.
    vi.setSystemTime(new Date("2027-01-01T02:00:00Z"));
    try {
      openAt("/admin/banking?tab=exports");
      expect(await screen.findByLabelText("Start date")).toHaveValue("2026-12-01");
      expect(screen.getByLabelText("End date")).toHaveValue("2026-12-31");
      expect(screen.getByRole("button", { name: "This month" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Last month" }));
      expect(screen.getByRole("button", { name: "Last month" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("button", { name: "This month" })).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByLabelText("Start date")).toHaveValue("2026-11-01");
      expect(screen.getByLabelText("End date")).toHaveValue("2026-11-30");
      fireEvent.click(screen.getByRole("button", { name: "This quarter" }));
      expect(screen.getByLabelText("Start date")).toHaveValue("2026-10-01");
      expect(screen.getByLabelText("End date")).toHaveValue("2026-12-31");
      fireEvent.click(screen.getByRole("button", { name: "Year to date" }));
      expect(screen.getByLabelText("Start date")).toHaveValue("2026-01-01");
      vi.setSystemTime(new Date("2027-01-15T15:00:00Z"));
      fireEvent.click(screen.getByRole("button", { name: "Last month" }));
      expect(screen.getByLabelText("Start date")).toHaveValue("2026-12-01");
      expect(screen.getByLabelText("End date")).toHaveValue("2026-12-31");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Banking: phone-first layout", () => {
  const reconciled = (n, more) => ({
    id: `done-${n}`,
    amount: 100 + n,
    actual_amount: 100 + n,
    reconciled: true,
    arrival_date: `2026-07-${String(n).padStart(2, "0")}T00:00:00.000Z`,
    reconciled_at: "2026-07-20T15:00:00.000Z",
    reconciled_by: "bank-import:synthetic-row",
    reconciliation_notes: "row 17",
    ...more,
  });
  const waiting = defaults["/api/admin/banking/reconciliation"].payouts[0];
  const listKey = "GET /api/admin/banking/payouts";
  // The list endpoint sends one page of payouts; the reconciliation endpoint sends every paid one.
  const openPayouts = (paid, page = paid) => {
    overrides.set("GET /api/admin/banking/reconciliation", () => response({ payouts: paid }));
    overrides.set(listKey, () => response({ payouts: page, total: paid.length, page: 1, pages: 2 }));
    render(
      <MemoryRouter initialEntries={["/admin/banking?tab=reconciliation"]}>
        <BankingPage />
      </MemoryRouter>,
    );
  };
  const payoutButtons = () => screen.getAllByRole("button", { name: /^Payout / }).map((button) => button.getAttribute("aria-label"));

  it("puts the payout buttons above the section tabs, in the page header", async () => {
    open(BankingPage);
    const actions = await screen.findByRole("group", { name: "Payout actions" });
    expect(within(actions).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Standard payout",
      "Instant payout",
    ]);
    const tabs = screen.getByRole("navigation", { name: "Banking section" });
    expect(actions.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("puts what still needs matching first, even when it is older than the page, and lists it once", async () => {
    const old = { ...waiting, id: "payout-old", amount: 80, created_at_stripe: "2026-03-02T15:00:00.000Z" };
    const recent = reconciled(1, { created_at_stripe: "2026-07-20T15:00:00.000Z" });
    openPayouts([recent, waiting, old], [recent, { ...waiting }]);
    expect(await screen.findByText("2 payouts to match to the bank")).toBeInTheDocument();
    expect(payoutButtons()).toEqual(["Payout 7/19/2026, $120.00", "Payout 3/2/2026, $80.00", "Payout 7/20/2026, $101.00"]);
    expect(screen.getAllByText("To match")).toHaveLength(2);
    // Open forms made the phone list long: none shows until a payout is opened.
    expect(screen.queryByLabelText("Actual amount")).toBeNull();
  });

  it("matches a payout on its own row, sends it once, then reads both lists again", async () => {
    let done = false;
    overrides.set("GET /api/admin/banking/reconciliation", () =>
      response({ payouts: [{ ...waiting, reconciled: done, reconciled_by: "staff-example", actual_amount: done ? 119.5 : null, reconciled_at: "2026-07-22T15:00:00.000Z" }] }));
    overrides.set(listKey, () => response({ payouts: [{ ...waiting, reconciled: done }], total: 1, page: 1, pages: 1 }));
    const key = "POST /api/admin/banking/reconciliation/payout-example";
    const release = hold(key);
    open(BankingPage);
    fireEvent.click(await screen.findByRole("button", { name: "Payout 7/19/2026, $120.00" }));
    edit("Actual amount", "119.50");
    expect(screen.getByText(/^Difference:/)).toHaveTextContent("Difference: -$0.50");
    const button = screen.getByRole("button", { name: "Reconcile", exact: true });
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(requests.filter((r) => r.key === key).map((r) => r.body)).toEqual([{ actual_amount: 119.5, notes: "" }]);
    done = true;
    await act(async () => release(response({ ok: true })));
    expect(await screen.findByText("Received $119.50")).toHaveClass("text-alert-fg");
    expect(screen.queryByText("To match")).toBeNull();
    expect(screen.queryByLabelText("Actual amount")).toBeNull();
  });

  it("keeps a typed amount with its payout when another one is opened", async () => {
    openPayouts([waiting, { ...waiting, id: "payout-second", amount: 80 }]);
    const second = await screen.findByRole("button", { name: "Payout 7/19/2026, $80.00" });
    fireEvent.click(second);
    edit("Actual amount", "79.5");
    fireEvent.click(screen.getByRole("button", { name: "Payout 7/19/2026, $120.00" }));
    expect(second).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByLabelText("Actual amount")).toHaveLength(1);
    expect(screen.getByLabelText("Actual amount")).toHaveValue(null);
    fireEvent.click(second);
    expect(screen.getByLabelText("Actual amount")).toHaveValue(79.5);
  });

  it("says how a payout was matched, and warns only when the bank amount differs", async () => {
    openPayouts([
      reconciled(1, { created_at_stripe: "2026-07-01T15:00:00.000Z" }),
      reconciled(2, { created_at_stripe: "2026-07-02T15:00:00.000Z", amount: 50, actual_amount: 49.5, reconciled_by: "staff-example", reconciliation_notes: "Bank kept 50 cents" }),
      reconciled(3, { created_at_stripe: "2026-07-03T15:00:00.000Z", actual_amount: null }),
    ]);
    fireEvent.click(await screen.findByRole("button", { name: "Payout 7/1/2026, $101.00" }));
    expect(screen.getByText("Bank import on 7/20/2026")).toBeInTheDocument();
    // The bank import writes row ids into its notes: they are not words for the screen.
    expect(screen.queryByText(/row 17/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Payout 7/2/2026, $50.00" }));
    expect(screen.getByText("Entered here on 7/20/2026 · Bank kept 50 cents")).toBeInTheDocument();
    expect(screen.queryByLabelText("Actual amount")).toBeNull();
    // An amount never recorded counts as the expected one, so only the 50 cents is flagged.
    expect(screen.getAllByText(/^Received /).map((el) => el.textContent)).toEqual(["Received $49.50"]);
  });

  it("warns that payouts may be hidden when the matches cannot be read, and still lists the page", async () => {
    openPayouts([], [{ ...waiting }]);
    cleanup();
    overrides.set("GET /api/admin/banking/reconciliation", () => response({ error: "Read unavailable" }, 503));
    open(BankingPage);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load reconciliation (Read unavailable). Payouts still to match may be hidden.");
    fireEvent.click(screen.getByRole("button", { name: "Payout 7/19/2026, $120.00" }));
    expect(screen.queryByLabelText("Actual amount")).toBeNull();
  });

  it("says why Instant cannot be chosen when there is nothing to send instantly", async () => {
    overrides.set("GET /api/admin/banking/balance", () =>
      response({ total_available: 1500, total_pending: 100, total_instant_available: 0 }),
    );
    const dialog = await bankDialog();
    expect(dialog.getByRole("button", { name: /Instant.*\$0\.00 to send/ })).toBeDisabled();
    expect(dialog.getByRole("button", { name: /Standard.*No instant fee/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("shows the forecast's Add a planned item above the section tabs on a phone, once, and opens its form", async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      overrides.set("GET /api/admin/banking/cash-forecast/inputs", () =>
        response({ items: [], settings: { floor_cents: null, last_year_receipts: {}, updated_at: null }, kinds: ["other"], cadences: ["once"] }),
      );
      overrides.set("GET /api/admin/banking/cash-forecast", () => response({
        fetched_at: "2026-11-05T15:00:00.000Z", today: "2026-11-05", window_end: "2027-01-31",
        opening: { bank_usd: 4321, partial: false, card_owed_usd: 0 }, expected_available: false, weeks: [],
        lowest: { booked: null, expected: null, booked_with_hire: null, expected_with_hire: null }, method: {}, missing: [],
      }));
      render(
        <MemoryRouter initialEntries={["/admin/banking?tab=forecast"]}>
          <BankingPage />
        </MemoryRouter>,
      );
      const add = await screen.findByRole("button", { name: "Add a planned item" });
      const tabs = screen.getByRole("navigation", { name: "Banking section" });
      expect(add.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Add a planned item" })).toHaveLength(1);
      // the payout buttons belong to Payouts: they are not on this section
      expect(screen.queryByRole("group", { name: "Payout actions" })).toBeNull();
      fireEvent.click(add);
      expect(await screen.findByLabelText("Amount ($)", { exact: true })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add a planned item" })).toBeNull();
    } finally {
      window.innerWidth = width;
    }
  });
});
