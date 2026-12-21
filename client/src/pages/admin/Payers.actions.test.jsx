// @vitest-environment jsdom
/**
 * Payers audit (owner 2026-12-19 admin audit program): statement sends and
 * reminder sends email a real AP inbox, so each asks first and names the
 * address the server will use; a settled payment's warning reaches staff;
 * an edit writes only what staff changed.
 */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiSurface } from "../../components/ui";
import PayersPage from "./PayersPage";
import PayerDetailSheet from "./PayerDetailSheet";

const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const payer = { id: 41, display_name: "Example Builders", payment_terms: "net30", active: true, ap_email: "ap-live@example.invalid" };
const frozen = { ap_email: "ap-frozen@example.invalid" };
const STATEMENTS = {
  open: { id: 75, status: "open", total: 450, invoice_count: 3 },
  finalized: { id: 70, status: "finalized", total: 380, invoice_count: 1, payer_snapshot: frozen },
  sent: { id: 71, status: "sent", total: 1000, invoice_count: 2, payer_snapshot: frozen },
  paid: { id: 66, status: "paid", total: 620, invoice_count: 2, paid_at: "2026-10-20T15:00:00Z", payer_snapshot: frozen },
  processing: { id: 72, status: "processing", total: 900, invoice_count: 2, payer_snapshot: frozen },
};
const posts = (fetch) => fetch.mock.calls.filter(([, options]) => options?.method === "POST")
  .map(([url, options]) => [url, JSON.parse(options.body)]);

function stubSheet({ statement, sequence = { status: "active", next_step_label: "Second reminder" }, post = () => response({ ok: true }) }) {
  const fetch = vi.fn(async (url, options) => {
    if (options?.method === "POST") return post(url, JSON.parse(options.body));
    if (url.endsWith("/statements")) return response({ statements: [statement] });
    if (url.endsWith("/ar")) return response({ summary: { statement_count: 0 } });
    if (url.endsWith("/followups")) return response({ sequence: typeof sequence === "function" ? sequence() : sequence });
    return response({ lines: [] });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function openStatement(statement, sheetPayer = payer) {
  render(<UiSurface><PayerDetailSheet payer={sheetPayer} onClose={vi.fn()} onChanged={vi.fn()} /></UiSurface>);
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(`S-${statement.id}`) }));
}

const confirmDialog = async () => within(await screen.findByRole("dialog", { name: "Confirmation" }));

beforeEach(() => localStorage.setItem("waves_admin_token", "test-token"));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("statement sends ask first and name the real recipient", () => {
  it.each([
    ["open", "Close & send", "Close & send", "/close", { send: true }, "ap-live@example.invalid", "Statement closed and sent to ap-live@example.invalid."],
    ["finalized", "Send to AP", "Send to AP", "/send", { force: true }, "ap-frozen@example.invalid", "Statement sent to ap-frozen@example.invalid."],
    ["sent", "Resend", "Resend", "/send", {}, "ap-frozen@example.invalid", "Statement sent to ap-frozen@example.invalid."],
    ["sent", "Send reminder now", "Send reminder", "/followups/send-now", {}, "ap-frozen@example.invalid", "Reminder sent."],
  ])("%s statement: %s sends nothing until confirmed", async (status, button, confirmLabel, path, body, recipient, done) => {
    const statement = STATEMENTS[status];
    // The send routes answer with the delivery's recipient object, as the server builds it.
    const delivery = { ok: true, recipient: { email: recipient, company: "Example Builders LLC", count: 2 }, total: statement.total };
    const fetch = stubSheet({ statement, post: (url) => response(url.endsWith("/send-now") ? { ok: true } : { delivery }) });
    await openStatement(statement);

    fireEvent.click(await screen.findByRole("button", { name: button }));
    let dialog = await confirmDialog();
    expect(dialog.getByText(new RegExp(recipient))).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirmation" })).not.toBeInTheDocument());
    expect(posts(fetch)).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: button }));
    dialog = await confirmDialog();
    fireEvent.click(dialog.getByRole("button", { name: confirmLabel }));
    await waitFor(() => expect(posts(fetch)).toEqual([[`/api/admin/payers/41/statements/${statement.id}${path}`, body]]));
    expect(await screen.findByText(done)).toBeInTheDocument();
  });

  it("says a send another tap already started is still sending, not sent", async () => {
    const delivery = { ok: true, deduped: true, pending: true, recipient: { email: "ap-frozen@example.invalid", company: "Example Builders LLC", count: 2 } };
    stubSheet({ statement: STATEMENTS.sent, post: () => response({ delivery }) });
    await openStatement(STATEMENTS.sent);
    fireEvent.click(await screen.findByRole("button", { name: "Resend" }));
    fireEvent.click((await confirmDialog()).getByRole("button", { name: "Resend" }));
    expect(await screen.findByText("The email is already sending. Check this statement again in a minute.")).toBeInTheDocument();
    expect(screen.queryByText(/Statement sent/)).not.toBeInTheDocument();
  });

  it("does not claim an earlier send when the close found the statement already closed", async () => {
    const delivery = { ok: true, skipped: "already_delivered", status: "paid" };
    stubSheet({ statement: STATEMENTS.open, post: () => response({ statement: { ...STATEMENTS.open, status: "paid" }, delivery }) });
    await openStatement(STATEMENTS.open);
    fireEvent.click(await screen.findByRole("button", { name: "Close & send" }));
    fireEvent.click((await confirmDialog()).getByRole("button", { name: "Close & send" }));
    expect(await screen.findByText("This statement was already closed, so nothing was emailed.")).toBeInTheDocument();
  });

  it("rereads the reminder status after a failed reminder send", async () => {
    let sequence = { status: "active", next_step_label: "Second reminder" };
    // The server pauses the chain when a reminder fails to send.
    const failSend = () => { sequence = { status: "paused", paused_reason: "delivery_failed" }; return response({ error: "delivery_failed" }, 422); };
    stubSheet({ statement: STATEMENTS.sent, sequence: () => sequence, post: failSend });
    await openStatement(STATEMENTS.sent);
    fireEvent.click(await screen.findByRole("button", { name: "Send reminder now" }));
    // Someone may pause the chain after this sheet loaded, so the ask always says what a send does.
    const first = await confirmDialog();
    expect(first.getByText(/If reminders are paused, this turns them back on\./)).toBeInTheDocument();
    fireEvent.click(first.getByRole("button", { name: "Send reminder" }));
    expect(await screen.findByText(/Reminders:\s*paused/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send reminder now" }));
    expect((await confirmDialog()).getByText(/This turns reminders back on\./)).toBeInTheDocument();
  });

  it("keeps Pause and Stop while a payment is processing, without Send reminder now", async () => {
    // A failed payment puts the statement back to sent, and its reminders resume.
    stubSheet({ statement: STATEMENTS.processing });
    await openStatement(STATEMENTS.processing);
    expect(await screen.findByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send reminder now" })).not.toBeInTheDocument();
  });

  it("asks before Close only and before Stop, and sends the optional stop reason", async () => {
    const fetch = stubSheet({ statement: STATEMENTS.open });
    await openStatement(STATEMENTS.open);
    fireEvent.click(await screen.findByRole("button", { name: "Close only" }));
    const dialog = await confirmDialog();
    expect(dialog.getByText(/Later visits go on the next statement/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Close only" }));
    await waitFor(() => expect(posts(fetch)).toEqual([["/api/admin/payers/41/statements/75/close", {}]]));
    cleanup();

    const stopFetch = stubSheet({ statement: STATEMENTS.sent });
    await openStatement(STATEMENTS.sent);
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    const stop = await confirmDialog();
    fireEvent.change(stop.getByLabelText("Reason (optional)"), { target: { value: "Paid by phone" } });
    fireEvent.click(stop.getByRole("button", { name: "Stop reminders" }));
    await waitFor(() => expect(posts(stopFetch)).toEqual([["/api/admin/payers/41/statements/71/followups/stop", { reason: "Paid by phone" }]]));
  });

  it("offers no email action when the payer has no AP email, and says why", async () => {
    const fetch = stubSheet({ statement: STATEMENTS.open });
    await openStatement(STATEMENTS.open, { ...payer, ap_email: null });
    expect(await screen.findByRole("button", { name: "Close only" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close & send" })).not.toBeInTheDocument();
    expect(screen.getByText("This payer has no AP email. Add one to email this statement.")).toBeInTheDocument();
    expect(posts(fetch)).toEqual([]);
  });

  it("shows no reminder actions on a paid statement", async () => {
    stubSheet({ statement: STATEMENTS.paid, sequence: { status: "completed" } });
    await openStatement(STATEMENTS.paid);
    expect(await screen.findByText(/Settled on/)).toBeInTheDocument();
    for (const name of ["Send reminder now", "Pause", "Stop"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
  });
});

describe("action results in plain words", () => {
  it("shows the warning a settled payment carries", async () => {
    const warning = "The statement is settled, but the review ask for one or more visits could not be recorded.";
    stubSheet({ statement: STATEMENTS.sent, post: () => response({ ok: true, warning }) });
    await openStatement(STATEMENTS.sent);
    fireEvent.click(await screen.findByRole("button", { name: "Record offline payment" }));
    fireEvent.click(screen.getByRole("button", { name: "Record", exact: true }));
    expect((await screen.findByText(`Payment recorded. ${warning}`)).closest("[role=alert]")).not.toBeNull();
  });

  it("turns raw send codes into sentences and says when a close went through without the send", async () => {
    stubSheet({ statement: STATEMENTS.open, post: () => response({ statement: { ...STATEMENTS.open, status: "finalized" }, error: "suppressed" }, 422) });
    await openStatement(STATEMENTS.open);
    fireEvent.click(await screen.findByRole("button", { name: "Close & send" }));
    fireEvent.click((await confirmDialog()).getByRole("button", { name: "Close & send" }));
    expect(await screen.findByText("Statement closed, but not sent. Email to this AP address is blocked, so nothing was sent.")).toBeInTheDocument();
    cleanup();

    stubSheet({ statement: STATEMENTS.finalized, post: () => response({ error: "no_ap_email" }, 422) });
    await openStatement(STATEMENTS.finalized);
    fireEvent.click(await screen.findByRole("button", { name: "Send to AP" }));
    fireEvent.click((await confirmDialog()).getByRole("button", { name: "Send to AP" }));
    expect(await screen.findByText("This payer has no AP email. Add one, then try again.")).toBeInTheDocument();
  });
});

describe("payer list and editor", () => {
  const existing = { ...payer, company_name: "Example Builders LLC", notes: null, requires_po: false, tax_exempt: false };

  function stubPage(put = () => response({ payer: existing })) {
    const fetch = vi.fn(async (url, options) => {
      if (options?.method === "PUT") return put(url, JSON.parse(options.body));
      if (url.includes("/admin/payers?")) return response({ payers: [existing] });
      if (url.endsWith("/admin/payers/41")) return response({ payer: existing });
      if (url.endsWith("/statements")) return response({ statements: [] });
      if (url.endsWith("/ar")) return response({ summary: { statement_count: 0 } });
      return response({});
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  const puts = (fetch) => fetch.mock.calls.filter(([, options]) => options?.method === "PUT")
    .map(([url, options]) => [url, JSON.parse(options.body)]);

  it("loads inactive payers too, with no Show inactive filter", async () => {
    const fetch = stubPage();
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    await screen.findByRole("button", { name: "Edit Example Builders" });
    expect(fetch.mock.calls[0][0]).toBe("/api/admin/payers?includeInactive=true");
    expect(screen.queryByLabelText("Show inactive")).not.toBeInTheDocument();
  });

  it("says when the list stops at the route's 100-payer cap", async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ id: 500 + i, display_name: `Example Payer ${i}`, payment_terms: "due_on_receipt", active: true }));
    vi.stubGlobal("fetch", vi.fn(async () => response({ payers: many })));
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    expect(await screen.findByText("Showing the first 100 payers. Search to find the rest.")).toBeInTheDocument();
  });

  it("an edit sends only the changed fields", async () => {
    const fetch = stubPage();
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Example Builders" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit payer" }));
    fireEvent.change(dialog.getByLabelText("Notes"), { target: { value: "Gate code at the office" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save payer" }));
    await waitFor(() => expect(puts(fetch)).toEqual([["/api/admin/payers/41", { notes: "Gate code at the office" }]]));
  });

  it("asks before turning a payer off, and writes nothing on Cancel", async () => {
    const fetch = stubPage();
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Example Builders" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit payer" }));
    fireEvent.click(dialog.getByLabelText("Active"));
    fireEvent.click(dialog.getByRole("button", { name: "Save payer" }));
    let confirm = await confirmDialog();
    expect(confirm.getByText(/will go to the homeowner/)).toBeInTheDocument();
    fireEvent.click(confirm.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirmation" })).not.toBeInTheDocument());
    expect(puts(fetch)).toEqual([]);

    fireEvent.click(dialog.getByRole("button", { name: "Save payer" }));
    confirm = await confirmDialog();
    fireEvent.click(confirm.getByRole("button", { name: "Turn off payer" }));
    await waitFor(() => expect(puts(fetch)).toEqual([["/api/admin/payers/41", { active: false }]]));
  });

  it("shows a missing name on the name field and sends nothing", async () => {
    const fetch = stubPage();
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /New payer/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New payer" }));
    fireEvent.click(dialog.getByRole("button", { name: "Save payer" }));
    const name = dialog.getByLabelText(/Payer name/);
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveFocus();
    expect(dialog.getByText("Payer name is required.")).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([, options]) => options?.method)).toEqual([]);
  });

  it("opens a payer from a link followed while the page is open", async () => {
    stubPage();
    function Go() {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate("/admin/payers?payer=41")}>Follow link</button>;
    }
    render(<MemoryRouter initialEntries={["/admin/payers"]}><PayersPage /><Go /></MemoryRouter>);
    await screen.findByRole("button", { name: "Edit Example Builders" });
    fireEvent.click(screen.getByRole("button", { name: "Follow link" }));
    expect(await screen.findByRole("heading", { name: "Example Builders" })).toBeInTheDocument();
  });
});
