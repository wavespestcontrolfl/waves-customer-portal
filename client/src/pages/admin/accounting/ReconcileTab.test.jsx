// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ReconcileTab from "./ReconcileTab";

const CHECKING = { id: "acct-checking", code: "1010", name: "Operating Checking", sub_type: "checking" };
const CARD = { id: "acct-card", code: "2000", name: "Business Credit Cards", sub_type: "credit_card" };
const SESSION = {
  id: "rec-1", account_code: "1010", account_name: "Operating Checking", statement_end_date: "2026-11-30",
  status: "in_progress", ending_balance_cents: 500000, difference_cents: 500000,
};
const workspaceOf = (extra = {}) => ({
  reconciliation: { ...SESSION, opening_balance_cents: 0, cleared_balance_cents: 0, ...extra },
  account: CHECKING,
  lines: [],
});

const answer = (body, status = 200) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });

// Reads answer from the fixtures below; every write is recorded and answered by `onWrite`.
function serveReconcile({ sessions = [], workspace = workspaceOf(), plaid = [], onWrite = () => answer(workspace) } = {}) {
  const sent = [];
  global.fetch = vi.fn((url, options = {}) => {
    const path = String(url).split("/admin/accounting")[1];
    if (options.method) {
      sent.push({ method: options.method, path, body: options.body ? JSON.parse(options.body) : null });
      return onWrite(sent.at(-1));
    }
    if (path === "/accounts") return answer({ accounts: [CHECKING, CARD] });
    if (path === "/reconciliations") return answer({ reconciliations: sessions });
    if (path === "/reconciliations/plaid-balances") return answer({ accounts: plaid });
    return answer(workspace);
  });
  return sent;
}

async function openStartPopup() {
  const start = await screen.findByRole("button", { name: "Start reconciliation" });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  return screen.findByRole("dialog");
}

describe("ReconcileTab", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    localStorage.setItem("waves_admin_token", "test-token");
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
  });

  it("asks before discarding a session, and keeps it on no", async () => {
    const sent = serveReconcile({ sessions: [SESSION], onWrite: () => answer({ canceled: true }) });
    render(<ReconcileTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Operating Checking/ }));

    fireEvent.click(await screen.findByRole("button", { name: "Discard session" }));
    const question = await screen.findByRole("dialog");
    expect(question).toHaveTextContent("Every line marked cleared in this session goes back to not cleared.");
    fireEvent.click(within(question).getByRole("button", { name: "Keep session" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(sent).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Discard session" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard session" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "DELETE", path: "/reconciliations/rec-1" });
  });

  it("does not offer to discard a statement that was finished and reopened", async () => {
    serveReconcile({ sessions: [SESSION], workspace: workspaceOf({ reopened_at: "2026-12-02T15:00:00.000Z" }) });
    render(<ReconcileTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Operating Checking/ }));

    expect(await screen.findByRole("button", { name: "Edit statement" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Discard session" })).not.toBeInTheDocument();
  });

  it("holds Finish while the statement details are being edited", async () => {
    serveReconcile({ sessions: [SESSION], workspace: workspaceOf({ difference_cents: 0 }) });
    render(<ReconcileTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Operating Checking/ }));
    const finish = await screen.findByRole("button", { name: "Finish" });
    expect(finish).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Edit statement" }));

    expect(finish).toBeDisabled();
  });

  it("keeps a refused start inside the popup with what was typed", async () => {
    const sent = serveReconcile({ onWrite: () => answer({ error: "Statement end date must be after the latest finalized statement." }, 409) });
    render(<ReconcileTab />);
    const popup = await openStartPopup();
    fireEvent.change(within(popup).getByLabelText("Statement ending balance ($)"), { target: { value: "5000.00" } });

    fireEvent.click(within(popup).getByRole("button", { name: "Start" }));

    expect(await within(popup).findByRole("alert")).toHaveTextContent("Statement end date must be after the latest finalized statement.");
    expect(within(popup).getByLabelText("Statement ending balance ($)")).toHaveValue("5000.00");
    expect(sent[0].body).toEqual({ accountId: "acct-checking", statementEndDate: expect.any(String), endingBalanceCents: 500000 });
  });

  it("clears a typed balance when the account changes", async () => {
    serveReconcile();
    render(<ReconcileTab />);
    const popup = await openStartPopup();
    fireEvent.change(within(popup).getByLabelText("Statement ending balance ($)"), { target: { value: "5000.00" } });

    fireEvent.change(within(popup).getByLabelText("Account"), { target: { value: "acct-card" } });

    expect(within(popup).getByLabelText("Statement ending balance ($)")).toHaveValue("");
  });

  it("fills the statement date with the Eastern day of the bank feed's balance time", async () => {
    serveReconcile({
      plaid: [{
        account_id: "acct-checking", plaid_balance_cents: 120000, gl_balance_cents: 120000, drift_cents: 0, matched: true,
        partial_feed: false, masks: ["1111"], balance_as_of: "2026-11-06T02:30:00Z",
      }],
    });
    render(<ReconcileTab />);
    const popup = await openStartPopup();

    fireEvent.click(within(popup).getByRole("button", { name: "Use Plaid balance" }));

    // 02:30 UTC on Nov 6 is still Nov 5 in Florida.
    expect(within(popup).getByLabelText("Statement ending date")).toHaveValue("2026-11-05");
    expect(within(popup).getByLabelText("Statement ending balance ($)")).toHaveValue("1200.00");
  });

  it("holds Start while a session is opening", async () => {
    let finishOpening;
    serveReconcile({ sessions: [SESSION] });
    const served = global.fetch;
    global.fetch = vi.fn((url, options) => (String(url).endsWith("/reconciliations/rec-1")
      ? new Promise((resolve) => { finishOpening = resolve; })
      : served(url, options)));
    render(<ReconcileTab />);
    const start = await screen.findByRole("button", { name: "Start reconciliation" });
    await waitFor(() => expect(start).toBeEnabled());

    fireEvent.click(await screen.findByRole("button", { name: /Operating Checking/ }));

    expect(start).toBeDisabled();
    finishOpening({ ok: true, status: 200, json: () => Promise.resolve(workspaceOf()) });
    expect(await screen.findByRole("button", { name: "Edit statement" })).toBeInTheDocument();
  });

  it("shows a partial bank feed but does not offer its balance", async () => {
    serveReconcile({
      plaid: [{ account_id: "acct-checking", plaid_balance_cents: 120000, gl_balance_cents: 150000, drift_cents: 30000, matched: false, partial_feed: true, masks: ["1111"] }],
    });
    render(<ReconcileTab />);
    const popup = await openStartPopup();

    expect(within(popup).getByText("Partial feed (includes non-Plaid cards)")).toBeInTheDocument();
    expect(within(popup).queryByRole("button", { name: "Use Plaid balance" })).not.toBeInTheDocument();
  });

  it("lists statements in progress ahead of reconciled ones", async () => {
    const done = { ...SESSION, id: "rec-0", status: "reconciled", statement_end_date: "2026-10-31", difference_cents: 0 };
    serveReconcile({ sessions: [done, SESSION] });
    render(<ReconcileTab />);

    const rows = await screen.findAllByRole("button", { name: /Operating Checking/ });

    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("statement ending 11/30/2026, difference $5,000.00"),
      expect.stringContaining("statement ending 10/31/2026"),
    ]);
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["In progress", "Reconciled"]);
  });

  it("ticks one line from its row and sends only that line", async () => {
    const line = { id: "line-7", entry_number: 7, entry_date: "2026-11-12", memo: "Sample deposit", debit_cents: 12500, credit_cents: 0, cleared: false };
    const sent = serveReconcile({ sessions: [SESSION], workspace: { ...workspaceOf(), lines: [line] } });
    render(<ReconcileTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Operating Checking/ }));

    fireEvent.click(await screen.findByText("Sample deposit"));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "PATCH", path: "/reconciliations/rec-1/lines", body: { lineIds: ["line-7"], cleared: true } });
  });

  it("shows a finished statement's lines without actions or live switches", async () => {
    const line = { id: "line-7", entry_number: 7, entry_date: "2026-11-12", memo: "Sample deposit", debit_cents: 12500, credit_cents: 0, cleared: true };
    serveReconcile({
      sessions: [{ ...SESSION, status: "reconciled", difference_cents: 0 }],
      workspace: { ...workspaceOf({ status: "reconciled", difference_cents: 0 }), lines: [line] },
    });
    render(<ReconcileTab />);
    fireEvent.click(await screen.findByRole("button", { name: /Operating Checking/ }));

    const mark = await screen.findByRole("switch", { name: "Mark entry #7 cleared" });

    expect(mark).toBeChecked();
    expect(mark).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Finish" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeEnabled();
  });
});
