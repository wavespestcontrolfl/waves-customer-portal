// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminInvoicesPage from "./AdminInvoicesPage";
import { __resetDiscountStackingCache } from "../../hooks/useDiscountStacking";
import { refetchFlags } from "../../hooks/useFeatureFlag";

const customer = { id: "customer-example", first_name: "Avery", last_name: "Example", email: "avery@example.invalid", phone: "9415550100", property_type: "residential" };
const invoice = { ...customer, customer_id: customer.id, id: "invoice-example", invoice_number: "WPC-QA-001", status: "sent", total: 120, due_date: "2099-12-31", service_date: "2026-09-08", line_items: [{ description: "Quarterly pest control", quantity: 1, unit_price: 120, amount: 120 }], notes: "Existing notes" };
const recipients = { customerName: "Avery Example", emailRecipient: { name: "Example Accounts", email: "billing@example.invalid", role: "billing" }, smsRecipient: { phone: customer.phone } };
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let overrides, requests, unmatched, rows;

beforeEach(() => {
  overrides = new Map(); requests = []; unmatched = []; rows = [{ ...invoice }];
  __resetDiscountStackingCache();
  localStorage.clear(); localStorage.setItem("waves_admin_token", "synthetic-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "fixture-user", role: "admin" }));
  vi.stubGlobal("fetch", vi.fn(async (input, options = {}) => {
    const url = new URL(String(input), "http://localhost"), method = options.method || "GET", key = `${method} ${url.pathname}`;
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ key, url, body });
    if (overrides.has(key)) return overrides.get(key)(url, body);
    if (key === "GET /api/admin/feature-flags") return response({ flags: {} });
    if (key === "GET /api/admin/invoices") return response({ invoices: rows, total: rows.length, page: 1 });
    if (key === "GET /api/admin/invoices/stats") return response({ paid: 0, outstanding: rows.length, overdue: 0 });
    if (key === "GET /api/admin/invoices/payment-notices") return response({ notices: [] });
    if (key === "GET /api/admin/invoices/check-deposits") return response({ checks: [], orphans: [] });
    if (key === "GET /api/admin/invoices/customers/search") return response({ customers: [customer] });
    if (key === `GET /api/admin/invoices/service-records/${customer.id}`) return response({ records: [] });
    // Multi-property invoices: the editor loads the customer's saved properties for the per-line picker (hidden under 2).
    if (key === `GET /api/admin/invoices/customers/${customer.id}/properties`) return response({ properties: [] });
    if (key === "GET /api/admin/discounts") return response({ discounts: [] });
    // GATE_DISCOUNT_STACKING probe (useDiscountStacking.js) — every money
    // surface with a discount preview issues this once per mount; off by
    // default here, matching the gate's dark-ships-off contract.
    if (key === "GET /api/admin/discounts/stacking") return response({ enabled: false });
    if (key === "GET /api/admin/services") return response({ services: [] });
    if (key === `GET /api/admin/invoices/${invoice.id}`) return response(rows[0]);
    if (key === `GET /api/admin/invoices/${invoice.id}/recipients`) return response(recipients);
    if (key === `GET /api/admin/invoices/${invoice.id}/attachments`) return response({ attachments: [] });
    if (key === `GET /api/admin/invoices/${invoice.id}/followup`) return response({ sequence: null, steps: [] });
    if (key === `GET /api/admin/invoices/${invoice.id}/credit-context`) return response({ balance: 1000, amount_due: 120 });
    unmatched.push(key); return response({ error: "Unmatched test request" }, 500);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); expect(unmatched).toEqual([]); });

async function openPage(path = "/admin/invoices") {
  render(<MemoryRouter initialEntries={[path]}><AdminInvoicesPage /></MemoryRouter>);
  await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ });
}
async function expand() {
  fireEvent.click(await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ }));
  await screen.findByRole("button", { name: "Add payment", exact: true });
}
async function dialogFrom(button, title) {
  fireEvent.click(screen.getByRole("button", { name: button, exact: true }));
  return within(await screen.findByRole("dialog", { name: title, exact: true }));
}
// Answers the page's own question popup. `fill` is typed into its text box first.
async function answer(button, { fill, says } = {}) {
  const question = within(await screen.findByRole("dialog", { name: "Confirmation" }));
  if (says) expect(question.getByText(says)).toBeInTheDocument();
  if (fill !== undefined) fireEvent.change(question.getByRole("textbox"), { target: { value: fill } });
  fireEvent.click(question.getByRole("button", { name: button, exact: true }));
}
function pending(key) {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  overrides.set(key, () => promise);
  return release;
}

describe("Invoice foundation workflow preservation", () => {
  it("keeps selection separate from expansion and preserves the customer query on reads", async () => {
    await openPage("/admin/invoices?customerId=customer-example&source=qa");
    const row = screen.getByRole("button", { name: /Avery Example.*WPC-QA-001/ });
    // No checkbox crowds the list until "Select" is tapped.
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Select", exact: true }));
    const checkbox = screen.getByRole("checkbox", { name: "Select invoice WPC-QA-001" });
    expect(row).not.toContainElement(checkbox);
    // Nothing is picked for the owner: a picked invoice goes out to the customer.
    expect(checkbox).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "All 1" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Send 0" })).toBeDisabled();
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Add payment", exact: true })).not.toBeInTheDocument();
    expect(requests.find(request => request.key === "GET /api/admin/invoices").url.searchParams.get("customerId")).toBe(customer.id);
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(row.getAttribute("aria-controls"))).toBeInTheDocument();
  });

  it("shows unavailable totals and an invoice read error, then safely retries the list", async () => {
    overrides.set("GET /api/admin/invoices", () => response({ error: "List unavailable" }, 503));
    overrides.set("GET /api/admin/invoices/stats", () => response({ error: "Stats unavailable" }, 503));
    render(<MemoryRouter><AdminInvoicesPage /></MemoryRouter>);
    await screen.findByText("Could not load invoices");
    expect(await screen.findByText("Invoice totals could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByText("No invoices match")).not.toBeInTheDocument();
    expect(screen.queryByText(/0 paid/)).not.toBeInTheDocument();
    overrides.delete("GET /api/admin/invoices");
    fireEvent.click(screen.getAllByRole("button", { name: "Try again", exact: true }).at(-1));
    await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ });
    expect(requests.every(request => request.key.startsWith("GET "))).toBe(true);
  });

  it("reloads the section on screen when an action finishes after the section changed", async () => {
    await openPage(); await expand();
    const release = pending(`POST /api/admin/invoices/${invoice.id}/void`);
    fireEvent.click(screen.getByRole("button", { name: "Void", exact: true }));
    await answer("Void", { says: "Void this invoice?" });
    fireEvent.click(screen.getByRole("button", { name: "Paid", exact: true }));
    const lists = () => requests.filter(request => request.key === "GET /api/admin/invoices").map(request => request.url.searchParams.get("status"));
    await waitFor(() => expect(lists()).toEqual([null, "paid"]));
    await act(async () => release(response({ ok: true })));
    await waitFor(() => expect(lists()).toEqual([null, "paid", "paid"]));
  });

  it("retains invoice recipient overrides after failure and sends the same payload on explicit retry", async () => {
    await openPage(); await expand();
    const dialog = await dialogFrom("Resend", "Resend invoice");
    await dialog.findByText("billing@example.invalid");
    fireEvent.click(dialog.getByRole("checkbox", { name: "Send invoice email to someone else" }));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Example Accounts" } });
    fireEvent.change(dialog.getByLabelText("Email"), { target: { value: "alternate@example.invalid" } });
    const key = `POST /api/admin/invoices/${invoice.id}/send`, release = pending(key);
    const submit = dialog.getByRole("button", { name: /Send|Resend/, exact: false });
    act(() => { fireEvent.click(submit); fireEvent.click(submit); });
    expect(requests.filter(request => request.key === key)).toHaveLength(1);
    expect(dialog.getByLabelText("Email")).toBeDisabled();
    expect(submit).toHaveAttribute("aria-busy", "true");
    await act(async () => release(response({ error: "Delivery unavailable" }, 503)));
    await dialog.findByText("Invoice send failed: Delivery unavailable");
    expect(dialog.getByLabelText("Email")).toHaveValue("alternate@example.invalid");
    overrides.set(key, () => response({ ok: true, sms: { ok: true }, email: { ok: true } }));
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requests.filter(request => request.key === key).map(request => request.body)).toEqual([
      { resend: true, invoiceRecipientEmail: "alternate@example.invalid", invoiceRecipientName: "Example Accounts", saveBillingRecipient: false },
      { resend: true, invoiceRecipientEmail: "alternate@example.invalid", invoiceRecipientName: "Example Accounts", saveBillingRecipient: false },
    ]);
  });

  it("sends one CC with the invoice email and blocks a CC that is not an address", async () => {
    await openPage(); await expand();
    const dialog = await dialogFrom("Resend", "Resend invoice");
    await dialog.findByText("billing@example.invalid");
    const submit = dialog.getByRole("button", { name: /Send|Resend/, exact: false });
    fireEvent.change(dialog.getByLabelText("CC this time (optional)"), { target: { value: "not-an-email" } });
    expect(submit).toBeDisabled();
    fireEvent.change(dialog.getByLabelText("CC this time (optional)"), { target: { value: " manager@example.invalid " } });
    const key = `POST /api/admin/invoices/${invoice.id}/send`;
    overrides.set(key, () => response({ ok: true, sms: { ok: true }, email: { ok: true, cc: ["manager@example.invalid"] } }));
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requests.filter(request => request.key === key).map(request => request.body)).toEqual([
      { resend: true, invoiceCcEmail: "manager@example.invalid" },
    ]);
  });

  // Round-6 P1 (#4131): a draft/scheduled invoice has never been delivered
  // — this dialog's own "Send invoice" title (vs. "Resend invoice" above)
  // IS the first-delivery / explicit-resend distinction, and the request
  // body must say so: firstDelivery: true, never operator resend intent.
  it("a first (never-delivered) send states firstDelivery: true on the request", async () => {
    rows = [{ ...invoice, status: "draft" }];
    await openPage(); await expand();
    const dialog = await dialogFrom("Send", "Send invoice");
    await dialog.findByText("billing@example.invalid");
    const key = `POST /api/admin/invoices/${invoice.id}/send`;
    overrides.set(key, () => response({ ok: true, sms: { ok: true }, email: { ok: true } }));
    fireEvent.click(dialog.getByRole("button", { name: /Send/, exact: false }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requests.find(request => request.key === key).body).toEqual({ firstDelivery: true });
  });

  // Third audit P1 (#4131): a parked row (processScheduledSends left it
  // under a stale-claim review hold — status still 'scheduled' but the due
  // time cleared and an error note left in its place) must show as a
  // Resend, not a first delivery, and post the explicit override intent —
  // never firstDelivery: true, which can never clear the hold.
  it("a parked row (stale-claim review hold) shows as Resend — delivery unverified and posts resend: true", async () => {
    rows = [{
      ...invoice,
      status: "scheduled",
      scheduled_send_at: null,
      scheduled_send_error: "Recovered from stale sending claim — delivery unverified; check whether the customer received it, then resend or re-schedule manually",
      // The server's own predicate (isStaleClaimReviewHold), computed by
      // the list/detail serializers — the client reads this field
      // directly and must NEVER re-derive it from scheduled_send_error's
      // text (fourth audit gap #4131).
      review_hold: true,
    }];
    await openPage(); await expand();
    const dialog = await dialogFrom("Send", "Resend invoice — delivery unverified");
    await dialog.findByText("billing@example.invalid");
    const key = `POST /api/admin/invoices/${invoice.id}/send`;
    overrides.set(key, () => response({ ok: true, sms: { ok: true }, email: { ok: true } }));
    fireEvent.click(dialog.getByRole("button", { name: /Send/, exact: false }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requests.find(request => request.key === key).body).toEqual({ resend: true });
  });

  // Fourth audit gap #4131: /batch/send can report invoices "held" (parked
  // under a stale-claim review hold) separately from sent/failed — without
  // surfacing it, sent_count + failed_count looks like an unexplained
  // shortfall against total.
  it("a batch send with held invoices reports them in the toast, not just sent/failed", async () => {
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Select", exact: true }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All 1" }));
    overrides.set("POST /api/admin/invoices/batch/send", () => response({
      total: 3, sent_count: 1, failed_count: 1, held_count: 1,
      sent: [{ invoiceId: "a" }], failed: [{ invoiceId: "b", error: "no phone" }],
      held: [{ invoiceId: "c", code: "stale_claim_review_hold" }],
    }));
    fireEvent.click(screen.getByRole("button", { name: "Send 1", exact: true }));
    await answer("Send 1");
    await screen.findByText(/1 held for review/);
    expect(screen.getByText(/Sent 1 of 3 invoices/)).toBeInTheDocument();
    expect(screen.getByText(/1 failed/)).toBeInTheDocument();
  });

  // Fourth audit gap #4131: a scheduled row can carry a scheduled_send_error
  // for a reason that has NOTHING to do with the stale-claim review hold
  // (e.g. a provider rejected the number) — review_hold: false there, and
  // the modal must show the ORDINARY Resend title, never "delivery
  // unverified", since the server (not a client guess at the error text)
  // is the one that decides.
  it("a scheduled row with an unrelated send error (review_hold: false) shows the ordinary Resend, not delivery-unverified", async () => {
    rows = [{
      ...invoice,
      status: "scheduled",
      // A prior attempt actually reached the customer (this is a RETRY
      // scenario, not a first delivery) — the unrelated error is what a
      // provider rejection on the retry attempt looks like.
      sent_at: "2026-09-01T12:00:00Z",
      scheduled_send_at: null,
      scheduled_send_error: "Twilio rejected: invalid phone number",
      review_hold: false,
    }];
    await openPage(); await expand();
    const dialog = await dialogFrom("Send", "Resend invoice");
    expect(screen.queryByRole("dialog", { name: "Resend invoice — delivery unverified" })).not.toBeInTheDocument();
    const key = `POST /api/admin/invoices/${invoice.id}/send`;
    overrides.set(key, () => response({ ok: true, sms: { ok: true }, email: { ok: true } }));
    fireEvent.click(dialog.getByRole("button", { name: /Send/, exact: false }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requests.find(request => request.key === key).body).toEqual({ resend: true });
  });

  it("retains an offline-payment draft and its receipt choice after a failed request", async () => {
    await openPage(); await expand();
    const dialog = await dialogFrom("Add payment", "Add payment");
    await dialog.findByText(/billing@example.invalid/);
    fireEvent.click(dialog.getByRole("button", { name: "Zelle", exact: true }));
    fireEvent.change(dialog.getByLabelText("Zelle confirmation #"), { target: { value: "SYNTHETIC-123" } });
    fireEvent.change(dialog.getByLabelText("Note (optional)"), { target: { value: "Keep this payment note" } });
    fireEvent.click(dialog.getByRole("checkbox", { name: /Send receipt now/ }));
    const key = `POST /api/admin/invoices/${invoice.id}/record-payment`, release = pending(key);
    const submit = dialog.getByRole("button", { name: "Record payment", exact: true });
    act(() => { fireEvent.click(submit); fireEvent.click(submit); });
    expect(requests.filter(request => request.key === key)).toHaveLength(1);
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () => release(response({ error: "Payment unavailable" }, 503)));
    await dialog.findByText("Record payment failed: Payment unavailable");
    expect(dialog.getByLabelText("Note (optional)")).toHaveValue("Keep this payment note");
    expect(dialog.getByRole("checkbox", { name: /Send receipt now/ })).not.toBeChecked();
    expect(requests.find(request => request.key === key).body).toEqual({ method: "zelle", reference: "SYNTHETIC-123", note: "Keep this payment note", sendReceipt: false });
  });

  it("does not show a failed credit read as zero credit; retry restores the form and preserves a failed-save draft", async () => {
    const read = `GET /api/admin/invoices/${invoice.id}/credit-context`;
    overrides.set(read, () => response({ error: "Credit unavailable" }, 503));
    await openPage(); await expand();
    const dialog = await dialogFrom("Apply credit", "Apply account credit");
    await dialog.findByText("Couldn't load account credit: Credit unavailable");
    expect(dialog.queryByText("$0.00")).not.toBeInTheDocument();
    expect(dialog.queryByText(/This customer has no account credit/)).not.toBeInTheDocument();
    overrides.delete(read); fireEvent.click(dialog.getByRole("button", { name: "Try again" }));
    await dialog.findByLabelText("Note (optional)");
    fireEvent.change(dialog.getByLabelText("Note (optional)"), { target: { value: "Retain waiver note" } });
    fireEvent.click(dialog.getByRole("checkbox", { name: "Record the setup fee as waived" }));
    const key = `POST /api/admin/invoices/${invoice.id}/apply-credit`, release = pending(key);
    fireEvent.click(dialog.getByRole("button", { name: "Apply & mark prepaid" }));
    await act(async () => release(response({ error: "Apply unavailable" }, 503)));
    await dialog.findByText("Apply credit failed: Apply unavailable");
    expect(dialog.getByLabelText("Note (optional)")).toHaveValue("Retain waiver note");
    expect(requests.find(request => request.key === key).body).toEqual({ waiveSetupFee: true, note: "Retain waiver note" });
  });

  it("keeps annual-prepay writes disabled until its existing coverage is available", async () => {
    await openPage(); await expand();
    const read = `GET /api/admin/invoices/${invoice.id}`;
    overrides.set(read, () => response({ error: "Coverage unavailable" }, 503));
    const dialog = await dialogFrom("Annual prepay", "Mark as annual prepay");
    await dialog.findByText("Could not load annual prepay: Coverage unavailable");
    expect(dialog.getByLabelText("Coverage start")).toBeDisabled();
    expect(dialog.getByRole("button", { name: /Save|Mark/ })).toBeDisabled();
    overrides.delete(read); fireEvent.click(dialog.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(dialog.getByLabelText("Coverage start")).toBeEnabled());
    expect(requests.every(request => request.key.startsWith("GET "))).toBe(true);
  });

  it("preserves payment-plan dates, frequency and amount through a failed save", async () => {
    await openPage(); await expand();
    const dialog = await dialogFrom("Payment plan", "Create payment plan");
    fireEvent.change(dialog.getByLabelText("Payment amount"), { target: { value: "40" } });
    fireEvent.change(dialog.getByLabelText("Start date"), { target: { value: "2099-01-01" } });
    fireEvent.change(dialog.getByLabelText("Next payment"), { target: { value: "2099-02-01" } });
    fireEvent.change(dialog.getByLabelText("Note (optional)"), { target: { value: "Three payments" } });
    const key = `POST /api/admin/invoices/${invoice.id}/payment-plan`, release = pending(key);
    const submit = dialog.getByRole("button", { name: "Create plan" });
    act(() => { fireEvent.click(submit); fireEvent.click(submit); });
    await act(async () => release(response({ error: "Plan unavailable" }, 503)));
    await dialog.findByText("Payment plan failed: Plan unavailable");
    expect(dialog.getByLabelText("Next payment")).toHaveValue("2099-02-01");
    expect(requests.filter(request => request.key === key).map(request => request.body)).toEqual([{ totalBalance: 120, paymentAmount: 40, paymentFrequency: "monthly", planStartDate: "2099-01-01", nextPaymentDate: "2099-02-01", notes: "Three payments" }]);
  });

  it("keeps an edited invoice draft after failure and omits unchanged line items from the update", async () => {
    rows = [{ ...invoice, status: "draft" }];
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    fireEvent.change(await screen.findByLabelText("Notes (optional)"), { target: { value: "Edited notes" } });
    const key = `PUT /api/admin/invoices/${invoice.id}`, release = pending(key);
    const submit = screen.getByRole("button", { name: "Save changes" });
    act(() => { fireEvent.click(submit); fireEvent.click(submit); });
    expect(screen.getByRole("button", { name: "Invoice list" })).toBeDisabled();
    await act(async () => release(response({ error: "Update unavailable" }, 503)));
    expect(await screen.findAllByText("Error: Update unavailable")).not.toHaveLength(0);
    expect(screen.getByLabelText("Notes (optional)")).toHaveValue("Edited notes");
    expect(requests.filter(request => request.key === key)).toHaveLength(1);
    expect(requests.find(request => request.key === key).body).toEqual({ notes: "Edited notes", email_message: null, due_date: "2099-12-31" });
  });

  it("writes the email thank-you with AI from the title of the invoice being edited", async () => {
    const FLAGS = "GET /api/admin/feature-flags", WRITE = "POST /api/admin/invoices/email-message/ai";
    rows = [{ ...invoice, status: "draft", service_type: null, title: "Quarterly pest control" }];
    overrides.set(FLAGS, () => response({ flags: { ff_invoice_email_message: true } }));
    overrides.set(WRITE, () => response({ message: "Thank you, Avery." }));
    await refetchFlags();
    try {
      await openPage(); await expand();
      fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
      const message = await screen.findByLabelText("Email message (optional)");
      fireEvent.click(screen.getAllByRole("button", { name: "Write with AI" }).at(-1));
      await waitFor(() => expect(message).toHaveValue("Thank you, Avery."));
      expect(requests.find(({ key }) => key === WRITE).body.serviceType).toBe("Quarterly pest control");
    } finally {
      overrides.delete(FLAGS);
      await act(refetchFlags);
    }
  });

  it("keeps creation inputs after failure and never calls send when saving a draft", async () => {
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "120" } });
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    fireEvent.change(screen.getByLabelText("Notes (optional)"), { target: { value: "Preserve new draft" } });
    const key = "POST /api/admin/invoices", release = pending(key);
    const submit = screen.getByRole("button", { name: "Create draft", exact: true });
    act(() => { fireEvent.click(submit); fireEvent.click(submit); });
    expect(screen.getByLabelText("Price ($)")).toBeDisabled();
    await act(async () => release(response({ error: "Create unavailable" }, 503)));
    expect(await screen.findAllByText("Error: Create unavailable")).not.toHaveLength(0);
    expect(screen.getByLabelText("Notes (optional)")).toHaveValue("Preserve new draft");
    const writes = requests.filter(request => request.key.startsWith("POST "));
    expect(writes).toHaveLength(1); expect(writes[0].key).toBe(key);
    expect(writes[0].body).toMatchObject({ customerId: customer.id, serviceRecordId: null, notes: "Preserve new draft", lineItems: [{ description: "Quarterly pest control", quantity: 1, unit_price: 120, amount: 120 }] });
  });

  // GATE_DISCOUNT_STACKING (coordinator ruling after Codex round 2 on PR
  // #4655): the stacking-freshness probe must never gate a discount-free
  // save — an unreachable /admin/discounts/stacking endpoint (simulated
  // here as a hard failure on every call) must not block an ordinary
  // invoice create that carries no discount line items at all.
  it("a failed stacking probe never blocks a discount-free create", async () => {
    overrides.set("GET /api/admin/discounts/stacking", () => response({ error: "stacking probe down" }, 503));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "120" } });
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-1", invoice_number: "WPC-2026-0100", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some(request => request.key === key)).toBe(true));
    expect(screen.queryByText(/Discount rules just changed/)).not.toBeInTheDocument();
  });

  // Same probe failure, but the invoice now carries a discount line item —
  // the save must refuse rather than silently post additive totals the
  // server might actually compound (or vice versa).
  it("a failed stacking probe refuses a create that carries a discount line item", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [{ id: "ten-pct", name: "Ten Percent", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true }] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ error: "stacking probe down" }, 503));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "120" } });
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Ten" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ten Percent/ }));
    const key = "POST /api/admin/invoices";
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    expect(await screen.findAllByText(/Discount rules just changed/)).not.toHaveLength(0);
    expect(requests.some(request => request.key === key)).toBe(false);
  });

  // GitHub Codex round 2 on PR #4655, P2 (:5993 in that head): a CUSTOM
  // pick (operator-typed percentage) must compound with an existing fixed
  // credit already on the line, exactly like a catalog pick already does
  // — the inserted row must show the compounded $7, never the raw $10
  // getCustomDiscountValue alone would give.
  it("a custom percentage pick compounds with an existing fixed credit on the same line", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "thirty-fixed", name: "Thirty Dollars", discount_type: "fixed_amount", amount: 30, is_active: true, show_in_invoices: true },
      { id: "custom-pct", name: "Custom Percent", discount_type: "variable_percentage", amount: 0, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Thirty" } });
    fireEvent.click(await screen.findByRole("button", { name: /Thirty Dollars/ }));
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Custom" } });
    fireEvent.click(await screen.findByRole("button", { name: /Custom Percent/ }));
    await answer("Add discount", { fill: "10" });
    const creditValues = await waitFor(() => {
      const inputs = screen.getAllByLabelText("Credit ($)");
      expect(inputs).toHaveLength(2);
      return inputs.map((el) => el.value);
    });
    expect(creditValues).toContain("-30");
    expect(creditValues).toContain("-7");
    expect(creditValues).not.toContain("-10");
  });

  // GitHub Codex round 3 on PR #4655, P2 (:6089 in that head): a preset
  // that conflicts with a non-stackable group already on the invoice must
  // be filtered out of the picker BEFORE save, not just refused at Save.
  it("hides a non-stackable-group preset once its group is already chosen on the invoice", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "silver-id", name: "WaveGuard Silver", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true, stack_group: "tier", is_stackable: false },
      { id: "gold-id", name: "WaveGuard Gold", discount_type: "percentage", amount: 15, is_active: true, show_in_invoices: true, stack_group: "tier", is_stackable: false },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Wave" } });
    fireEvent.click(await screen.findByRole("button", { name: /WaveGuard Silver/ }));
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Wave" } });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /WaveGuard Gold/ })).not.toBeInTheDocument();
    });
  });

  // Slice 8 of #4405: this form gains its own document-wide (invoice-wide)
  // discount/credit picker — #4655 shipped the math (computeInvoiceLineDiscountTotal
  // etc. already interleave a document-wide credit) but had "no document-level
  // picker of its own" (its own words). Gated behind stackingEnabled so gate-off
  // rendering stays byte-identical to before this slice.
  it("gate off: no invoice-wide discount picker renders at all (byte-identical to before this slice)", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "ten-pct", name: "Ten Percent", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true },
    ] }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    expect(screen.queryByLabelText("Add an invoice-wide discount")).not.toBeInTheDocument();
  });

  it("gate on: picking a FIXED discount from the invoice-wide picker adds a document-wide credit sized by the shared stacking engine", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "twenty-five-fixed", name: "Twenty Five Dollars", discount_type: "fixed_amount", amount: 25, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add an invoice-wide discount"), { target: { value: "Twenty" } });
    fireEvent.click(await screen.findByRole("button", { name: /Twenty Five Dollars/ }));
    await waitFor(() => {
      expect(screen.getByLabelText("Credit ($)")).toHaveValue(-25);
    });
    expect(screen.getByText("Applies to: entire invoice")).toBeInTheDocument();
  });

  // Round 2 of this scope extension excluded a PERCENTAGE (or
  // free_service) document-wide pick here — once saved, every frozen
  // discount replays on the next edit as a fixed credit, which used to
  // ALSO decide its canonical-order position, silently changing the
  // invoice's total on a no-op resubmit (reproduced: $50 → $66.67).
  // Round 3 fixes the ROOT cause in discount-stack.js (a persisted sort
  // key rides along with a frozen term's dollars — see that file's own
  // module header), so every type this form's math already models is
  // offered here again. free_service is the one exclusion left — a
  // document-wide free_service term would zero out every eligible
  // line's remaining balance at once, untested and unrequested here.
  it("the invoice-wide picker offers fixed, percentage and stack-grouped rows, but excludes free_service", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "free-svc", name: "Free Service", discount_type: "free_service", amount: 0, is_active: true, show_in_invoices: true },
      { id: "ten-pct-doc", name: "Ten Percent Invoice-Wide", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true },
      { id: "grouped-fixed", name: "Grouped Fixed", discount_type: "fixed_amount", amount: 20, is_active: true, show_in_invoices: true, stack_group: "promo", is_stackable: false },
      { id: "twenty-five-fixed", name: "Twenty Five Dollars", discount_type: "fixed_amount", amount: 25, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.focus(await screen.findByLabelText("Add an invoice-wide discount"));
    expect(await screen.findByRole("button", { name: /Twenty Five Dollars/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Grouped Fixed/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Ten Percent Invoice-Wide/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Free Service/ })).not.toBeInTheDocument();
  });

  // Coordinator scope extension round 3: picking a PERCENTAGE discount
  // from the invoice-wide picker previews the correct compounded
  // amount — round 2 could not offer this at all.
  it("gate on: picking a PERCENTAGE discount from the invoice-wide picker previews the correct compounded amount", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "ten-pct-doc", name: "Ten Percent Invoice-Wide", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add an invoice-wide discount"), { target: { value: "Ten" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ten Percent Invoice-Wide/ }));
    await waitFor(() => {
      expect(screen.getByLabelText("Credit ($)")).toHaveValue(-10);
    });
  });

  // One-tier / stack-group enforcement (assertNewStackGroupConflicts
  // server-side, stackablePresets here) reaches across scopes: a tier
  // already picked on a LINE must hide the rest of its stack_group in
  // the invoice-wide picker too, not just within that same line's own
  // picker — using WaveGuard tiers themselves (percentage-typed), now
  // that the invoice-wide picker offers percentage rows again.
  it("one-tier enforcement reaches across scopes: a line-scoped WaveGuard tier hides its group in the invoice-wide picker", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "silver-id", name: "WaveGuard Silver", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true, stack_group: "tier", is_stackable: false },
      { id: "gold-id", name: "WaveGuard Gold", discount_type: "percentage", amount: 15, is_active: true, show_in_invoices: true, stack_group: "tier", is_stackable: false },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Wave" } });
    fireEvent.click(await screen.findByRole("button", { name: /WaveGuard Silver/ }));
    fireEvent.focus(await screen.findByLabelText("Add an invoice-wide discount"));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /WaveGuard Gold/ })).not.toBeInTheDocument();
    });
  });

  // Pre-push audit P1 round 1 (this slice's original push): the POST body
  // for a fresh document-wide catalog pick must be accepted by the server
  // at all. Coordinator scope extension (round 3): now that
  // server/services/invoice.js validates and prices a fresh document-wide
  // pick against its own catalog row, the client no longer needs (or
  // does) any submit-time workaround — the pick's discount_id rides
  // straight through, so invoice_discounts.discount_id is recorded and
  // discounts.times_applied / total_discount_given roll up correctly.
  it("a create carrying a fresh invoice-wide pick posts it WITH its discount_id (catalog attribution preserved end to end)", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "twenty-five-fixed", name: "Twenty Five Dollars", discount_type: "fixed_amount", amount: 25, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add an invoice-wide discount"), { target: { value: "Twenty" } });
    fireEvent.click(await screen.findByRole("button", { name: /Twenty Five Dollars/ }));
    await waitFor(() => expect(screen.getByLabelText("Credit ($)")).toHaveValue(-25));
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-2", invoice_number: "WPC-2026-0101", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some(request => request.key === key)).toBe(true));
    const posted = requests.find(request => request.key === key).body.lineItems.find(i => i.description === "Twenty Five Dollars");
    expect(posted).toBeTruthy();
    expect(posted.discount_id).toBe("twenty-five-fixed");
    expect(posted.unit_price).toBe(-25);
  });

  // GitHub review round 1 P1 (PR #4659): waveguard_member_wdo (100% off,
  // scoped to wdo_inspection) on a mixed invoice (a WDO line and a pest
  // line) must discount ONLY the WDO line — real search-and-pick flow
  // through pickService (which now stamps service_key/service_category
  // onto the picked line), through the invoice-wide picker, into both
  // the live preview AND the submitted payload.
  it("a service-scoped invoice-wide pick (waveguard_member_wdo shape) discounts only the matching line, real pick-a-service flow", async () => {
    overrides.set("GET /api/admin/services", () => response({ services: [
      { id: "svc-wdo", name: "WDO Inspection", service_key: "wdo_inspection", category: "wdo", base_price: 200 },
      { id: "svc-pest", name: "Quarterly Pest Control", service_key: "pest_control", category: "pest", base_price: 100 },
    ] }));
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "wdo-discount", name: "WaveGuard Member WDO", discount_type: "percentage", amount: 100, is_active: true, show_in_invoices: true, service_key_filter: "wdo_inspection" },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));

    // Line 1: search for and PICK the WDO service (not just typed text —
    // this is what actually runs pickService).
    const serviceField = screen.getByLabelText("Service", { exact: true });
    fireEvent.focus(serviceField);
    fireEvent.change(serviceField, { target: { value: "WDO" } });
    fireEvent.mouseDown(await screen.findByRole("button", { name: /WDO Inspection/ }));

    // Line 2: add a service line and pick Quarterly Pest Control.
    fireEvent.click(screen.getByRole("button", { name: "Add service" }));
    const serviceFields = screen.getAllByLabelText("Service", { exact: true });
    const secondServiceField = serviceFields[serviceFields.length - 1];
    fireEvent.focus(secondServiceField);
    fireEvent.change(secondServiceField, { target: { value: "Pest" } });
    fireEvent.mouseDown(await screen.findByRole("button", { name: /Quarterly Pest Control/ }));

    // Pick the WDO-scoped invoice-wide discount.
    fireEvent.change(await screen.findByLabelText("Add an invoice-wide discount"), { target: { value: "WaveGuard" } });
    fireEvent.click(await screen.findByRole("button", { name: /WaveGuard Member WDO/ }));

    // Preview: the invoice-wide credit resolves to $200 (the WDO line's
    // own gross), never $300 (both lines combined).
    await waitFor(() => {
      const credits = screen.getAllByLabelText("Credit ($)").map((el) => el.value);
      expect(credits).toContain("-200");
      expect(credits).not.toContain("-300");
    });

    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-wdo", invoice_number: "WPC-2026-0102", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some((request) => request.key === key)).toBe(true));
    const body = requests.find((request) => request.key === key).body;
    const wdoLine = body.lineItems.find((i) => i.description === "WDO Inspection");
    const pestLine = body.lineItems.find((i) => i.description === "Quarterly Pest Control");
    const discountLine = body.lineItems.find((i) => i.discount_id === "wdo-discount");
    expect(wdoLine.service_key).toBe("wdo_inspection");
    expect(pestLine.service_key).toBe("pest_control");
    expect(discountLine.unit_price).toBe(-200);
  });

  // GitHub review round 2 P1 (PR #4659): pickService stamps
  // service_key/service_category onto a line, but the SAME "Service"
  // field is an ordinary free-text input bound to updateLineItem the
  // rest of the time — a manual rename after the pick left those
  // catalog-derived fields stale, so a line renamed AWAY from WDO
  // Inspection still read as WDO-eligible (both in this form's own
  // preview, which reads line.service_key directly, and on save, since
  // the server trusts the submitted service_key verbatim and never
  // re-derives it from description). Reproduced and fixed by having
  // updateLineItem clear service_key/service_category on any
  // description edit that follows a pick.
  it("renaming a picked line's description by hand clears its service scope — a WDO-scoped invoice-wide discount no longer applies, in preview or on save", async () => {
    overrides.set("GET /api/admin/services", () => response({ services: [
      { id: "svc-wdo", name: "WDO Inspection", service_key: "wdo_inspection", category: "wdo", base_price: 200 },
      { id: "svc-pest", name: "Quarterly Pest Control", service_key: "pest_control", category: "pest", base_price: 100 },
    ] }));
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "wdo-discount", name: "WaveGuard Member WDO", discount_type: "percentage", amount: 100, is_active: true, show_in_invoices: true, service_key_filter: "wdo_inspection" },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));

    // Line 1: PICK the WDO service (runs pickService, stamps service_key).
    const serviceField = screen.getByLabelText("Service", { exact: true });
    fireEvent.focus(serviceField);
    fireEvent.change(serviceField, { target: { value: "WDO" } });
    fireEvent.mouseDown(await screen.findByRole("button", { name: /WDO Inspection/ }));
    await waitFor(() => expect(screen.getByLabelText("Service", { exact: true }).value).toBe("WDO Inspection"));

    // Line 2: a plain unkeyed Pest line, so an orphaned scope's "$0,
    // never a silent full-invoice widen" behavior is also exercised.
    fireEvent.click(screen.getByRole("button", { name: "Add service" }));
    const serviceFields = screen.getAllByLabelText("Service", { exact: true });
    const secondServiceField = serviceFields[serviceFields.length - 1];
    fireEvent.focus(secondServiceField);
    fireEvent.change(secondServiceField, { target: { value: "Pest" } });
    fireEvent.mouseDown(await screen.findByRole("button", { name: /Quarterly Pest Control/ }));

    // Pick the WDO-scoped invoice-wide discount WHILE line 1 is still
    // WDO Inspection — confirms it applies first, matching the sibling
    // test's baseline, before the rename below is what actually removes
    // it.
    fireEvent.change(await screen.findByLabelText("Add an invoice-wide discount"), { target: { value: "WaveGuard" } });
    fireEvent.click(await screen.findByRole("button", { name: /WaveGuard Member WDO/ }));
    await waitFor(() => {
      const credits = screen.getAllByLabelText("Credit ($)").map((el) => el.value);
      expect(credits).toContain("-200");
    });

    // Now RENAME line 1 by hand — a plain free-text edit, not a new
    // pick — away from the WDO service entirely.
    fireEvent.change(screen.getAllByLabelText("Service", { exact: true })[0], { target: { value: "Custom WDO Follow-Up Visit" } });

    // Preview: the renamed line no longer carries service_key
    // "wdo_inspection" — the ALREADY-ADDED discount resolves orphaned
    // ($0), never staying at -200 against the renamed line and never
    // widening onto Pest.
    await waitFor(() => {
      const credits = screen.getAllByLabelText("Credit ($)").map((el) => el.value);
      expect(credits).not.toContain("-200");
    });

    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-renamed", invoice_number: "WPC-2026-0103", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some((request) => request.key === key)).toBe(true));
    const body = requests.find((request) => request.key === key).body;
    const renamedLine = body.lineItems.find((i) => i.description === "Custom WDO Follow-Up Visit");
    const pestLine = body.lineItems.find((i) => i.description === "Quarterly Pest Control");
    const discountLine = body.lineItems.find((i) => i.discount_id === "wdo-discount");
    expect(renamedLine.service_key).toBeFalsy();
    expect(renamedLine.unit_price).toBe(200); // the renamed line's own price is untouched — full price, no credit
    expect(pestLine.unit_price).toBe(100); // never widened onto the unrelated line either
    // The orphaned $0 discount is dropped entirely by the submit-time
    // filter (lineItems.filter(i => Number(i.unit_price) !== 0)) — the
    // strongest possible confirmation that it no longer applies at all.
    expect(discountLine).toBeUndefined();
  });

  // GitHub review round 2, follow-up P1 (PR #4659): the mirror-image
  // gap of the rename fix above — pickService changes a line's OWN
  // scope (which can change what a SIBLING document-wide discount
  // resolves to) but called setLineItems(updated) directly, never
  // repricing any other row. Reproduced: apply the WDO-scoped $200
  // discount, edit the service text so the credit zeroes (the rename
  // fix above), then RE-PICK WDO Inspection on the same line — the
  // credit field stayed blank/$0 while the aggregate preview and the
  // submitted discount amount were already back to $200, a preview/row
  // display mismatch. Fixed by having pickService run
  // repriceAllFreshDiscounts too, the same call updateLineItem's own
  // scope-clearing branch already makes.
  it("re-picking a service after a scope-clearing rename brings a sibling discount row's displayed credit back in line — preview matches the submitted amount", async () => {
    overrides.set("GET /api/admin/services", () => response({ services: [
      { id: "svc-wdo", name: "WDO Inspection", service_key: "wdo_inspection", category: "wdo", base_price: 200 },
    ] }));
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "wdo-discount", name: "WaveGuard Member WDO", discount_type: "percentage", amount: 100, is_active: true, show_in_invoices: true, service_key_filter: "wdo_inspection" },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));

    // Pick WDO, apply the WDO-scoped 100%-off invoice-wide discount —
    // credit shows -200.
    const serviceField = screen.getByLabelText("Service", { exact: true });
    fireEvent.focus(serviceField);
    fireEvent.change(serviceField, { target: { value: "WDO" } });
    fireEvent.mouseDown(await screen.findByRole("button", { name: /WDO Inspection/ }));
    fireEvent.change(await screen.findByLabelText("Add an invoice-wide discount"), { target: { value: "WaveGuard" } });
    fireEvent.click(await screen.findByRole("button", { name: /WaveGuard Member WDO/ }));
    await waitFor(() => expect(screen.getByLabelText("Credit ($)")).toHaveValue(-200));

    // Rename by hand — the credit zeroes (round 2's own fix).
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Custom WDO Follow-Up Visit" } });
    await waitFor(() => expect(screen.getByLabelText("Credit ($)")).not.toHaveValue(-200));

    // RE-PICK WDO Inspection on the same line.
    fireEvent.focus(screen.getByLabelText("Service", { exact: true }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "WDO" } });
    fireEvent.mouseDown(await screen.findByRole("button", { name: /WDO Inspection/ }));

    // Preview: the credit is back to -200 immediately — no stale $0
    // display waiting for some OTHER trigger to catch it up.
    await waitFor(() => expect(screen.getByLabelText("Credit ($)")).toHaveValue(-200));

    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-repicked", invoice_number: "WPC-2026-0104", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some((request) => request.key === key)).toBe(true));
    const body = requests.find((request) => request.key === key).body;
    const wdoLine = body.lineItems.find((i) => i.description === "WDO Inspection");
    const discountLine = body.lineItems.find((i) => i.discount_id === "wdo-discount");
    // Preview == submitted: both read -200, not a stale $0.
    expect(wdoLine.service_key).toBe("wdo_inspection");
    expect(discountLine.unit_price).toBe(-200);
  });

  // Pre-push audit P1 (coordinator scope extension, round 2):
  // repriceLineWithNewDiscountPick only rewrote siblings on the SAME
  // line — a fresh invoice-wide row's own displayed dollars could go
  // stale the same way a same-line sibling's used to (#4655 round 1).
  // Reproduced with two fixed credits (both resolve in the SAME
  // canonical fixed-pass, so the reorder is real): a $100 line gets a
  // $30 invoice-wide credit first (shows -$30, uncontested); adding a
  // NEW $90 line-scoped credit outranks it (larger value sorts first),
  // clamping the invoice-wide credit's own share down to $10 — the row
  // must now display -$10, not the stale -$30.
  it("adding a larger line-scoped fixed pick reprices an existing invoice-wide fixed credit's own displayed row", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "thirty-doc", name: "Thirty Invoice-Wide", discount_type: "fixed_amount", amount: 30, is_active: true, show_in_invoices: true },
      { id: "ninety-line", name: "Ninety Dollars", discount_type: "fixed_amount", amount: 90, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add an invoice-wide discount"), { target: { value: "Thirty" } });
    fireEvent.click(await screen.findByRole("button", { name: /Thirty Invoice-Wide/ }));
    await waitFor(() => expect(screen.getByLabelText("Credit ($)")).toHaveValue(-30));
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Ninety" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ninety Dollars/ }));
    await waitFor(() => {
      const creditValues = screen.getAllByLabelText("Credit ($)").map((el) => el.value);
      expect(creditValues).toContain("-90");
      expect(creditValues).toContain("-10"); // was -30, clamped by the larger new pick
      expect(creditValues).not.toContain("-30");
    });
  });

  // Codex pre-push audit P1 (round 4 on PR #4655, LAST patch round): the
  // write binds the CONFIRMED gate state the preview ran under — the
  // server rejects a mismatch, so the client must actually send it.
  it("a create carrying a discount pick sends expected_discount_stacking bound to the confirmed probe value", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "ten-pct", name: "Ten Percent", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "120" } });
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Ten" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ten Percent/ }));
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-1", invoice_number: "WPC-2026-0100", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some(request => request.key === key)).toBe(true));
    expect(requests.find(request => request.key === key).body.expected_discount_stacking).toBe(true);
  });

  // A discount-FREE create never even probes the gate (established round-2
  // ruling) — expected_discount_stacking must therefore be entirely absent
  // from the body, not sent as a stale/undefined value the server would
  // still have to special-case.
  it("a discount-free create omits expected_discount_stacking entirely", async () => {
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "120" } });
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-2", invoice_number: "WPC-2026-0101", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some(request => request.key === key)).toBe(true));
    expect(requests.find(request => request.key === key).body).not.toHaveProperty("expected_discount_stacking");
  });

  // Same binding on the EDIT path — a save whose line_items changed and
  // carries a discount pick must also bind the confirmed gate state.
  it("an edit save that changes discounted line items sends expected_discount_stacking too", async () => {
    rows = [{ ...invoice, status: "draft" }];
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "ten-pct", name: "Ten Percent", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Ten" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ten Percent/ }));
    const key = `PUT /api/admin/invoices/${invoice.id}`;
    overrides.set(key, () => response({ ...rows[0], status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(requests.some(request => request.key === key)).toBe(true));
    expect(requests.find(request => request.key === key).body.expected_discount_stacking).toBe(true);
  });

  // Codex pre-push audit P1 (round 5 on PR #4655, addendum): the SUBMIT-time
  // freshness probe stackingStillFresh() issues must run ONLY when this
  // save actually changes line_items — a due-date/notes-only edit on an
  // invoice that already carries a discount line must succeed even while
  // /api/admin/discounts/stacking is failing (the component's own mount-time
  // poll for the preview still calls it once, fails closed, and is
  // unrelated to this submit-time gate — this pins that the SAVE itself
  // never depends on that endpoint when line_items isn't being sent).
  it("a notes-only edit on an already-discounted invoice still saves while the probe is down", async () => {
    const discountedInvoice = {
      ...invoice,
      status: "draft",
      line_items: [
        { client_id: "line-1", description: "Quarterly pest control", quantity: 1, unit_price: 120, amount: 120 },
        { client_id: "d1", _kind: "discount", discount_id: "ten-pct", discount_for: "line-1", description: "Ten Percent", quantity: 1, unit_price: -12, amount: -12 },
      ],
    };
    rows = [discountedInvoice];
    overrides.set(`GET /api/admin/invoices/${invoice.id}`, () => response(discountedInvoice));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ error: "stacking probe down" }, 503));
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    fireEvent.change(await screen.findByLabelText("Notes (optional)"), { target: { value: "Notes-only edit" } });
    const key = `PUT /api/admin/invoices/${invoice.id}`;
    overrides.set(key, () => response({ ...discountedInvoice, status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(requests.some(request => request.key === key)).toBe(true));
    expect(screen.queryByText(/Discount rules just changed/)).not.toBeInTheDocument();
    const saved = requests.find(request => request.key === key).body;
    expect(saved).not.toHaveProperty("line_items");
    expect(saved).not.toHaveProperty("expected_discount_stacking");
  });

  // Same discounted invoice, same failing probe — but this save DOES
  // change line_items (adds another discount pick), so the probe is
  // required and its failure must still refuse the save.
  it("an edit that changes discounted line items on the same invoice is still refused while the probe is down", async () => {
    const discountedInvoice = {
      ...invoice,
      status: "draft",
      line_items: [
        { client_id: "line-1", description: "Quarterly pest control", quantity: 1, unit_price: 120, amount: 120 },
        { client_id: "d1", _kind: "discount", discount_id: "ten-pct", discount_for: "line-1", description: "Ten Percent", quantity: 1, unit_price: -12, amount: -12 },
      ],
    };
    rows = [discountedInvoice];
    overrides.set(`GET /api/admin/invoices/${invoice.id}`, () => response(discountedInvoice));
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "twenty-fixed", name: "Twenty Dollars", discount_type: "fixed_amount", amount: 20, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ error: "stacking probe down" }, 503));
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    fireEvent.change(screen.getAllByLabelText("Price ($)")[0], { target: { value: "150" } });
    const key = `PUT /api/admin/invoices/${invoice.id}`;
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findAllByText(/Discount rules just changed/)).not.toHaveLength(0);
    expect(requests.some(request => request.key === key)).toBe(false);
  });

  // Codex pre-push audit P1 (round 6 on PR #4655): freeze only client_ids
  // that were ACTUALLY persisted — a legacy catalog-backed discount item
  // saved with NO client_id of its own gets one synthesized purely for
  // React/reprice bookkeeping; that synthetic id must never be treated as
  // persisted, or the preview would keep a $10 discount frozen after its
  // $100 parent line is edited to $200, while the server (which never
  // sees the synthetic id) correctly recomputes $20 — client and server
  // must agree.
  it("a legacy discount item with no stored client_id recomputes live on a price edit, matching the server", async () => {
    const legacyInvoice = {
      ...invoice,
      status: "draft",
      line_items: [
        { client_id: "line-1", description: "Quarterly pest control", quantity: 1, unit_price: 100, amount: 100 },
        // No client_id at all — a legacy row from before this field existed.
        { _kind: "discount", discount_id: "ten-pct", discount_for: "line-1", description: "Ten Percent", quantity: 1, unit_price: -10, amount: -10 },
      ],
    };
    rows = [legacyInvoice];
    overrides.set(`GET /api/admin/invoices/${invoice.id}`, () => response(legacyInvoice));
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "ten-pct", name: "Ten Percent", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    const priceInputs = await screen.findAllByLabelText("Price ($)");
    fireEvent.change(priceInputs[0], { target: { value: "200" } });
    // Before this fix the aggregate (and, since round 6, the row's own
    // Credit ($) field too — repriceAllFreshDiscounts now resyncs a fresh
    // sibling on ANY price edit) stayed frozen at $10 (10% of the OLD
    // $100), disagreeing with the server, which never sees the synthetic
    // client_id and always recomputes to $20 (10% of the new $200). Both
    // surfaces now show -$20.00, so at least one match is the proof.
    await waitFor(() => {
      expect(screen.getAllByText("-$20.00").length).toBeGreaterThan(0);
    });
  });

  // Codex pre-push audit P2 (round 6 on PR #4655): the picker's own
  // conflict check must include a PERSISTED discount whose catalog row is
  // now retired/hidden — not only active rows — or an operator could pick
  // a second same-group discount that previews fine and only 400s on Save.
  it("a retired persisted Silver still hides Gold in the picker (not just at Save)", async () => {
    const tieredInvoice = {
      ...invoice,
      status: "draft",
      line_items: [
        { client_id: "line-1", description: "Quarterly pest control", quantity: 1, unit_price: 100, amount: 100 },
        { client_id: "d1", _kind: "discount", discount_id: "silver-id", discount_for: "line-1", description: "WaveGuard Silver", quantity: 1, unit_price: -10, amount: -10 },
      ],
    };
    rows = [tieredInvoice];
    overrides.set(`GET /api/admin/invoices/${invoice.id}`, () => response(tieredInvoice));
    // The server's own GET /api/admin/discounts returns EVERY row,
    // retired included — only the picker's SELECTABLE list narrows it.
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "silver-id", name: "WaveGuard Silver", discount_type: "percentage", amount: 10, is_active: false, show_in_invoices: false, stack_group: "tier", is_stackable: false },
      { id: "gold-id", name: "WaveGuard Gold", discount_type: "percentage", amount: 15, is_active: true, show_in_invoices: true, stack_group: "tier", is_stackable: false },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Wave" } });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /WaveGuard Gold/ })).not.toBeInTheDocument();
    });
  });

  // Codex pre-push audit P0 (round 6 on PR #4655, post-push — Codex
  // itself, not the Claude fallback): removing a discount that was
  // clamping a sibling to $0 must reprice that sibling back up before
  // submit — not leave it at its stale $0 (which the submit filter would
  // then silently drop from the POST entirely).
  it("removing a $100 credit reprices a clamped 10% sibling back to $10, and the POST carries it", async () => {
    overrides.set("GET /api/admin/discounts", () => response({ discounts: [
      { id: "ten-pct", name: "Ten Percent", discount_type: "percentage", amount: 10, is_active: true, show_in_invoices: true },
      { id: "hundred-fixed", name: "Hundred Dollars", discount_type: "fixed_amount", amount: 100, is_active: true, show_in_invoices: true },
    ] }));
    overrides.set("GET /api/admin/discounts/stacking", () => response({ enabled: true }));
    await openPage(); fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: "Avery" } });
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example/ }));
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "100" } });
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Ten" } });
    fireEvent.click(await screen.findByRole("button", { name: /Ten Percent/ }));
    fireEvent.change(await screen.findByLabelText("Add a discount"), { target: { value: "Hundred" } });
    fireEvent.click(await screen.findByRole("button", { name: /Hundred Dollars/ }));
    // The $100 fixed credit (canonical: fixed credits first) fully
    // consumes the line, clamping the 10% row to $0.
    await waitFor(() => {
      const creditValues = screen.getAllByLabelText("Credit ($)").map((el) => el.value);
      expect(creditValues).toContain("-100");
      // The clamped-to-$0 row's own field renders blank (value={item.unit_price
      // || ""} treats -0 as falsy) — a separate, pre-existing display quirk,
      // not this fix's concern. The aggregate total below is the proof this
      // row is genuinely clamped to $0 right now.
      expect(creditValues).toContain("");
    });
    // Remove the $100 fixed credit — the 10% row must reprice back to $10.
    // Slice 8 of #4405: a discount row's own remove button now reads
    // "Remove discount" (was "Remove line item" for every row alike).
    const removeButtons = screen.getAllByRole("button", { name: /^Remove (line item|discount)$/ });
    fireEvent.click(removeButtons[removeButtons.length - 1]);
    await waitFor(() => {
      expect(screen.getByLabelText("Credit ($)").value).toBe("-10");
    });
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: "draft" } });
    const key = "POST /api/admin/invoices";
    overrides.set(key, () => response({ id: "new-invoice-3", invoice_number: "WPC-2026-0102", status: "draft" }));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.some(request => request.key === key)).toBe(true));
    const posted = requests.find(request => request.key === key).body;
    const discountLine = posted.lineItems.find((i) => i._kind === "discount");
    expect(discountLine).toBeDefined();
    expect(discountLine.amount).toBe(-10);
  });
});

describe("Invoice sends and results tell the truth", () => {
  const drafts = (count, over = {}) => Array.from({ length: count }, (_, i) => ({ ...invoice, status: "draft", id: `invoice-${i}`, invoice_number: i ? `WPC-QA-1${i}` : "WPC-QA-001", ...over }));
  const batchKey = "POST /api/admin/invoices/batch/send";

  it("picks and sends at most 25 invoices at a time", async () => {
    rows = drafts(30); overrides.set(batchKey, () => response({ total: 25, sent_count: 25, settled_count: 0, failed_count: 0, held_count: 0, settled: [] }));
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Select", exact: true }));
    fireEvent.click(screen.getByRole("checkbox", { name: "First 25" }));
    expect(screen.getByRole("checkbox", { name: "First 25" })).toBeChecked();
    // The 26th cannot be added by hand either.
    expect(screen.getByRole("checkbox", { name: "Select invoice WPC-QA-125" })).toBeDisabled();
    // Another 25 are not the first 25.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select invoice WPC-QA-001" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select invoice WPC-QA-125" }));
    expect(screen.getByRole("button", { name: "Send 25" })).toBeEnabled();
    expect(screen.getByRole("checkbox", { name: "First 25" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Send 25" }));
    await answer("Send 25", { says: "Send 25 invoices via SMS + email?" });
    await screen.findByText("Sent 25 of 25 invoices");
    expect(requests.find(request => request.key === batchKey).body.invoiceIds).toHaveLength(25);
  });

  it("says how many picked invoices already went out before it sends them again", async () => {
    // The last one is a draft again after an undone void: it keeps the stamp of its first email.
    rows = [
      ...drafts(1),
      { ...invoice, id: "invoice-sent", invoice_number: "WPC-QA-002", status: "sent" },
      { ...invoice, id: "invoice-unvoided", invoice_number: "WPC-QA-003", status: "draft", email_sent_at: "2026-09-08T15:00:00Z" },
    ];
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Select", exact: true }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All 3" }));
    fireEvent.click(screen.getByRole("button", { name: "Send 3" }));
    await answer("Cancel", { says: "Send 3 invoices via SMS + email? 2 already went out and will be sent again." });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requests.some(request => request.key === batchKey)).toBe(false);
    // Only the two it named may go out again: the server treats the draft as a first delivery.
    overrides.set(batchKey, () => response({ total: 3, sent_count: 3 }));
    fireEvent.click(screen.getByRole("button", { name: "Send 3" }));
    await answer("Send 3");
    await waitFor(() => expect(requests.find(request => request.key === batchKey)?.body).toEqual({
      invoiceIds: rows.map(row => row.id), resendIds: ["invoice-sent", "invoice-unvoided"],
    }));
  });

  it("lets nothing be picked from the old rows while a typed search has not loaded", async () => {
    rows = drafts(1);
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Select", exact: true }));
    const row = () => screen.getByRole("checkbox", { name: "Select invoice WPC-QA-001" });
    fireEvent.click(row());
    expect(row()).toBeChecked();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: "Avery" } });
    expect(row()).not.toBeChecked();
    expect(row()).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "All 1" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send 0" })).toBeDisabled();
    await waitFor(() => expect(row()).toBeEnabled());
    expect(requests.filter(request => request.key === "GET /api/admin/invoices").at(-1).url.searchParams.get("search")).toBe("Avery");
  });

  it("shows a payer-billed invoice as going to the payer, with no text to the homeowner", async () => {
    rows = [{ ...invoice, payer_id: "payer-example" }];
    overrides.set(`GET /api/admin/invoices/${invoice.id}/recipients`, () => response({ customerName: "Avery Example", payerBilled: true, smsRecipient: null, emailRecipient: { name: "Example Builders", email: "ap@example.invalid", role: "payer" } }));
    await openPage();
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ }));
    await screen.findByRole("button", { name: "Resend", exact: true });
    const dialog = await dialogFrom("Resend", "Resend invoice");
    expect(await dialog.findByText("Bill-to payer")).toBeInTheDocument();
    expect(dialog.queryByText("SMS pay link")).not.toBeInTheDocument();
    expect(dialog.queryByText("Primary customer")).not.toBeInTheDocument();
  });

  it("names the payer number that gets a text after the email, unless the email goes to someone else, and says when that text failed", async () => {
    rows = [{ ...invoice, payer_id: "payer-example" }];
    overrides.set(`GET /api/admin/invoices/${invoice.id}/recipients`, () => response({ customerName: "Avery Example", payerBilled: true, smsRecipient: null, payerSmsPhone: "+19415550123", emailRecipient: { name: "Example Builders", email: "ap@example.invalid", role: "payer" } }));
    await openPage();
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ }));
    await screen.findByRole("button", { name: "Resend", exact: true });
    const dialog = await dialogFrom("Resend", "Resend invoice");
    expect(await dialog.findByText("(941) 555-0123")).toBeInTheDocument();
    expect(dialog.getByText("Goes to the payer once the email is accepted")).toBeInTheDocument();
    const someoneElse = dialog.getByRole("checkbox", { name: "Send invoice email to someone else" });
    fireEvent.click(someoneElse);
    expect(dialog.queryByText("(941) 555-0123")).not.toBeInTheDocument();
    fireEvent.click(someoneElse);
    overrides.set(`POST /api/admin/invoices/${invoice.id}/send`, () => response({ ok: true, sms: { ok: false }, email: { ok: true, payerText: { ok: false, error: "Recipient is suppressed" } } }));
    fireEvent.click(dialog.getByRole("button", { name: /Send|Resend/, exact: false }));
    expect(await screen.findByText("Invoice sent (email). Payer text failed: Recipient is suppressed.")).toBeInTheDocument();
  });

  it("opens an attachment in a tab made during the tap, and closes it again when the link fails", async () => {
    const tab = { opener: "page", close: vi.fn(), location: { assign: vi.fn() } };
    vi.stubGlobal("open", vi.fn(() => tab));
    overrides.set(`GET /api/admin/invoices/${invoice.id}/attachments`, () => response({ attachments: [{ id: "file-1", file_name: "before.jpg", file_size_bytes: 2048 }] }));
    const release = pending(`GET /api/admin/invoices/${invoice.id}/attachments/file-1/url`);
    await openPage(); await expand();
    fireEvent.click(await screen.findByRole("button", { name: "Open before.jpg" }));
    expect(window.open).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    await act(async () => release(response({ url: "https://files.example.invalid/before.jpg" })));
    expect(tab.location.assign).toHaveBeenCalledWith("https://files.example.invalid/before.jpg");
    overrides.set(`GET /api/admin/invoices/${invoice.id}/attachments/file-1/url`, () => response({ error: "File missing" }, 404));
    fireEvent.click(screen.getByRole("button", { name: "Open before.jpg" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Attachment open failed: File missing");
    expect(tab.close).toHaveBeenCalledTimes(1);
  });

  it("does not claim a pay link was copied when the phone refused", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Copy link", exact: true }));
    expect(await screen.findByText("Could not copy the pay link")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy link", exact: true }));
    expect(await screen.findByText("Pay link copied")).toBeInTheDocument();
  });
});

describe("Invoice form keeps one customer's work together and tells the truth", () => {
  const CREATE = "POST /api/admin/invoices";
  async function startInvoice(sendTiming = "draft") {
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    await pickCustomer("Avery");
    fireEvent.change(screen.getByLabelText("Service", { exact: true }), { target: { value: "Quarterly pest control" } });
    fireEvent.change(screen.getByLabelText("Price ($)"), { target: { value: "120" } });
    fireEvent.change(screen.getByLabelText("Send", { exact: true }), { target: { value: sendTiming } });
  }
  async function pickCustomer(name) {
    fireEvent.change(screen.getByLabelText("Find customer"), { target: { value: name } });
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`${name} Example`) }));
  }
  const changeCustomer = () => fireEvent.click(screen.getByRole("button", { name: "Clear selected customer" }));

  it("starts empty for another customer, so nothing from the first reaches the second", async () => {
    const other = { ...customer, id: "customer-other", first_name: "Riley" };
    overrides.set("GET /api/admin/invoices/customers/search", (url) => response({ customers: [url.search.includes("Riley") ? other : customer] }));
    overrides.set("GET /api/admin/invoices/service-records/customer-other", () => response({ records: [] }));
    overrides.set("GET /api/admin/invoices/customers/customer-other/properties", () => response({ properties: [] }));
    await startInvoice();
    fireEvent.change(screen.getByLabelText("Notes (optional)"), { target: { value: "Gate by the first customer's lanai" } });
    changeCustomer();
    await answer("Cancel", { says: "Change the customer? This clears the services, notes and files on this invoice." });
    expect(screen.getByLabelText("Notes (optional)")).toHaveValue("Gate by the first customer's lanai");
    changeCustomer();
    await answer("Change customer");
    await waitFor(() => expect(screen.getByLabelText("Find customer")).toHaveValue(""));
    await pickCustomer("Riley");
    expect(screen.getByLabelText("Notes (optional)")).toHaveValue("");
    expect(screen.getByLabelText("Service", { exact: true })).toHaveValue("");
  });

  it("changes a customer picked by mistake without asking while the form is still empty", async () => {
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Create invoice", exact: true }));
    await pickCustomer("Avery");
    changeCustomer();
    expect(await screen.findByLabelText("Find customer")).toHaveValue("");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says an invoice whose files failed is a draft that was not sent, and does not send it", async () => {
    await startInvoice("now");
    fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(["%PDF"], "report.pdf", { type: "application/pdf" })] } });
    overrides.set(CREATE, () => response({ id: "invoice-new", invoice_number: "WPC-QA-009" }, 201));
    const upload = vi.fn(() => response({ error: "storage is down" }, 503));
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input, options) => (String(input).endsWith("/invoice-new/attachments") ? Promise.resolve(upload()) : inner(input, options))));
    fireEvent.click(screen.getByRole("button", { name: "Send invoice", exact: true }));
    expect(await screen.findByText(/Invoice WPC-QA-009 is saved as a draft and was not sent: its files did not upload \(storage is down\)/)).toBeInTheDocument();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(requests.some((request) => request.key.endsWith("/send"))).toBe(false);
  });

  it("warns that the invoice may exist when the reply to a create is lost", async () => {
    await startInvoice();
    overrides.set(CREATE, () => Promise.reject(new TypeError("Failed to fetch")));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    expect(await screen.findAllByText(/this invoice may already exist\. Check the list before you create it again/)).not.toHaveLength(0);
    expect(requests.filter((request) => request.key === CREATE)).toHaveLength(1);
  });

  it("does not guess a commercial customer's tax before the server works it out", async () => {
    overrides.set("GET /api/admin/invoices/customers/search", () => response({ customers: [{ ...customer, property_type: "commercial" }] }));
    await startInvoice();
    expect(screen.getByText("Worked out when saved")).toBeInTheDocument();
    expect(screen.getByText("Total before tax")).toBeInTheDocument();
    expect(screen.queryByText("$128.40")).not.toBeInTheDocument();
    expect(screen.queryByText(/Tax \(7%\)/)).not.toBeInTheDocument();
  });

  it("takes a deposit already paid off the total while editing", async () => {
    rows = [{ ...invoice, status: "draft", total: 70, line_items: [
      { client_id: "line-1", description: "Quarterly pest control", quantity: 1, unit_price: 120, amount: 120 },
      { client_id: "line-2", description: "Deposit paid", quantity: 1, unit_price: -50, amount: -50, category: "deposit_credit" },
    ] }];
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    const total = await screen.findByText("Total", { exact: true });
    expect(total.parentElement).toHaveTextContent("$70.00");
  });

  it("rounds the tax to cents before the deposit comes off, like the saved invoice", async () => {
    rows = [{ ...invoice, status: "draft", total: 37.21, property_type: "commercial", tax_rate: 0.07, line_items: [
      { client_id: "line-1", description: "Commercial pest control", quantity: 1, unit_price: 81.5, amount: 81.5 },
      { client_id: "line-2", description: "Deposit paid", quantity: 1, unit_price: -50, amount: -50, category: "deposit_credit" },
    ] }];
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    const total = await screen.findByText("Total", { exact: true });
    expect(total.parentElement).toHaveTextContent("$37.21");
  });

  it("adds the lines up in cents before the tax, like the saved invoice", async () => {
    rows = [{ ...invoice, status: "draft", total: 132.66, property_type: "commercial", tax_rate: 0.075, line_items: [
      { client_id: "line-1", description: "Commercial pest control", quantity: 1, unit_price: 25.02, amount: 25.02 },
      { client_id: "line-2", description: "Commercial lawn care", quantity: 1, unit_price: 98.38, amount: 98.38 },
    ] }];
    await openPage(); await expand();
    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    const total = await screen.findByText("Total", { exact: true });
    expect(total.parentElement).toHaveTextContent("$132.66");
  });

  it("shows that saved properties did not load, and loads them on retry", async () => {
    const key = `GET /api/admin/invoices/customers/${customer.id}/properties`;
    overrides.set(key, () => response({ error: "Properties unavailable" }, 503));
    await startInvoice();
    expect(await screen.findByText(/Saved properties could not be loaded: Properties unavailable/)).toBeInTheDocument();
    overrides.set(key, () => response({ properties: [
      { id: "home", is_primary: true, label: "Home", address_line1: "1 Example Way" },
      { id: "rental", label: "Rental", address_line1: "2 Example Way" },
    ] }));
    fireEvent.click(screen.getByRole("button", { name: "Try again", exact: true }));
    await waitFor(() => expect(screen.queryByText(/Saved properties could not be loaded/)).not.toBeInTheDocument());
    overrides.set(CREATE, () => response({ id: "invoice-new", invoice_number: "WPC-QA-009" }, 201));
    fireEvent.click(screen.getByRole("button", { name: "Create draft", exact: true }));
    await waitFor(() => expect(requests.find((request) => request.key === CREATE)?.body.lineItems[0].property_id).toBe("home"));
  });
});

describe("Undo payment (GATE_UNDO_MANUAL_PAYMENT)", () => {
  const paidToday = (over = {}) => ({ ...invoice, status: "paid", payment_method: "check", payment_recorded_at: new Date().toISOString(), ...over });
  const undoKey = `/api/admin/invoices/${invoice.id}/undo-payment`;
  const listWith = (undoPaymentEnabled) => overrides.set("GET /api/admin/invoices", () => response({ invoices: rows, total: rows.length, page: 1, undoPaymentEnabled }));
  async function expandPaid() {
    fireEvent.click(await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Avery Example.*WPC-QA-001/ })).toHaveAttribute("aria-expanded", "true"));
    await screen.findByRole("button", { name: /^(Send|Resend) receipt$/ });
  }

  it("shows the button only while the gate is on, for an off-card payment recorded today with no receipt out", async () => {
    rows = [paidToday()]; listWith(false);
    await openPage(); await expandPaid();
    expect(screen.queryByRole("button", { name: "Undo payment", exact: true })).not.toBeInTheDocument();
    cleanup(); listWith(true);
    const yesterday = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
    for (const over of [{ payment_method: "card" }, { payment_recorded_at: yesterday }, { receipt_sent_at: new Date().toISOString() }]) {
      rows = [paidToday(over)];
      await openPage(); await expandPaid();
      expect(screen.queryByRole("button", { name: "Undo payment", exact: true })).not.toBeInTheDocument();
      cleanup();
    }
    rows = [paidToday()];
    await openPage(); await expandPaid();
    expect(screen.getByRole("button", { name: "Undo payment", exact: true })).toBeInTheDocument();
  });

  it("asks the server first and shows its refusal in plain words, with no way to submit", async () => {
    rows = [paidToday()]; listWith(true);
    const message = "This payment can only be undone on the day it was recorded, before any receipt or reminder.";
    overrides.set(`GET ${undoKey}`, () => response({ eligible: false, code: "receipt", message }));
    await openPage(); await expandPaid();
    const dialog = await dialogFrom("Undo payment", "Undo payment");
    expect(await dialog.findByText(message)).toBeInTheDocument();
    expect(dialog.queryByLabelText(/Reason/)).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Undo payment", exact: true })).not.toBeInTheDocument();
    expect(requests.some(request => request.key === `POST ${undoKey}`)).toBe(false);
  });

  it("will not undo without a reason, then sends the reason and closes", async () => {
    rows = [paidToday()]; listWith(true);
    overrides.set(`GET ${undoKey}`, () => response({ eligible: true, payment: { id: "payment-a", amount: 120, method: "check", recordedAt: rows[0].payment_recorded_at } }));
    overrides.set(`POST ${undoKey}`, () => response({ ok: true, remindersRearmed: true }));
    await openPage(); await expandPaid();
    const dialog = await dialogFrom("Undo payment", "Undo payment");
    const confirm = await dialog.findByRole("button", { name: "Undo payment", exact: true });
    expect(confirm).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/Reason/), { target: { value: "   " } });
    expect(confirm).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/Reason/), { target: { value: "Recorded on the wrong invoice" } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(requests.find(request => request.key === `POST ${undoKey}`)?.body).toEqual({ reason: "Recorded on the wrong invoice", paymentId: "payment-a" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Undo payment" })).not.toBeInTheDocument());
  });
});

describe("Part payments (GATE_PARTIAL_PAYMENTS)", () => {
  const key = `POST /api/admin/invoices/${invoice.id}/record-payment`;
  const listWith = (partialPaymentsEnabled) => overrides.set("GET /api/admin/invoices", () => response({ invoices: rows, total: rows.length, page: 1, partialPaymentsEnabled }));

  it("shows no amount field while the gate is off, and the request carries no amount", async () => {
    listWith(false);
    await openPage(); await expand();
    const dialog = await dialogFrom("Add payment", "Add payment");
    expect(dialog.queryByLabelText("Amount received")).not.toBeInTheDocument();
    overrides.set(key, () => response({ ok: true, invoice: rows[0], receipt: null }));
    fireEvent.click(dialog.getByRole("button", { name: /Record/, exact: false }));
    await waitFor(() => expect(requests.find(request => request.key === key)).toBeTruthy());
    expect(requests.find(request => request.key === key).body).not.toHaveProperty("amount");
  });

  it("starts at the amount still owed; the whole amount keeps the receipt choice and sends the amount as the figure to check", async () => {
    rows = [{ ...invoice, amount_paid: 0 }]; listWith(true);
    await openPage(); await expand();
    const dialog = await dialogFrom("Add payment", "Add payment");
    expect(dialog.getByLabelText("Amount received")).toHaveValue("120.00");
    expect(dialog.getByRole("checkbox", { name: /Send receipt now/ })).toBeInTheDocument();
    overrides.set(key, () => response({ ok: true, invoice: rows[0], receipt: { email: { ok: true } } }));
    await dialog.findByText(/billing@example.invalid/);
    fireEvent.click(dialog.getByRole("button", { name: "Record & send receipt", exact: true }));
    await waitFor(() => expect(requests.find(request => request.key === key)).toBeTruthy());
    expect(requests.find(request => request.key === key).body).toMatchObject({ method: "cash", amount: 120, sendReceipt: true });
  });

  it("a smaller amount is a part payment: no receipt choice, its own button and words, the amount sent, and the answer reports what is still owed", async () => {
    listWith(true);
    await openPage(); await expand();
    const dialog = await dialogFrom("Add payment", "Add payment");
    fireEvent.change(dialog.getByLabelText("Amount received"), { target: { value: "45.50" } });
    expect(dialog.queryByRole("checkbox", { name: /Send receipt now/ })).not.toBeInTheDocument();
    expect(dialog.getByText(/The invoice stays open, reminders continue for what is still owed, and no receipt is sent/)).toBeInTheDocument();
    overrides.set(key, () => response({ ok: true, invoice: rows[0], receipt: null, partial: { amount: 45.5, remaining: 74.5 } }));
    fireEvent.click(dialog.getByRole("button", { name: "Record part payment", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add payment" })).not.toBeInTheDocument());
    expect(requests.find(request => request.key === key).body).toEqual({ method: "cash", amount: 45.5, owedSeen: 120, sendReceipt: false });
    expect(await screen.findByText("Part payment recorded · $74.50 still owed")).toBeInTheDocument();
  });

  it("blocks an amount of zero, over the amount owed, or not money, and shows the server's refusal inline", async () => {
    listWith(true);
    await openPage(); await expand();
    const dialog = await dialogFrom("Add payment", "Add payment");
    for (const bad of ["0", "120.01", "12.345", "abc", ""]) {
      fireEvent.change(dialog.getByLabelText("Amount received"), { target: { value: bad } });
      expect(dialog.getByRole("button", { name: /Record/, exact: false })).toBeDisabled();
      expect(dialog.getByText("Enter an amount above $0.00, up to $120.00")).toBeInTheDocument();
    }
    fireEvent.change(dialog.getByLabelText("Amount received"), { target: { value: "20" } });
    overrides.set(key, () => response({ error: "This customer is on Auto Pay, so a part payment cannot be recorded on this invoice yet. Nothing was recorded." }, 409));
    fireEvent.click(dialog.getByRole("button", { name: "Record part payment", exact: true }));
    await dialog.findByText(/Record payment failed: This customer is on Auto Pay/);
    expect(dialog.getByLabelText("Amount received")).toHaveValue("20");
  });

  it("shows Paid so far beside the amount still owed on an open invoice, and starts the amount at what is left", async () => {
    rows = [{ ...invoice, amount_paid: "45.50" }]; listWith(true);
    await openPage();
    expect(screen.getByText("Paid so far $45.50 · $74.50 owed")).toBeInTheDocument();
    await expand();
    const dialog = await dialogFrom("Add payment", "Add payment");
    expect(dialog.getByText(/\$74\.50 owed/)).toBeInTheDocument();
    expect(dialog.getByText("Paid so far $45.50 of $120.00")).toBeInTheDocument();
    expect(dialog.getByLabelText("Amount received")).toHaveValue("74.50");
  });

  it("a paid invoice shows no Paid so far line", async () => {
    rows = [{ ...invoice, status: "paid", amount_paid: 0 }]; listWith(true);
    await openPage();
    expect(screen.queryByText(/Paid so far/)).not.toBeInTheDocument();
  });

  it("offers Undo on an open invoice with a part payment recorded today, and says what it reverses", async () => {
    rows = [{ ...invoice, amount_paid: "40.00", payment_recorded_at: new Date().toISOString() }];
    overrides.set("GET /api/admin/invoices", () => response({ invoices: rows, total: 1, page: 1, undoPaymentEnabled: true, partialPaymentsEnabled: true }));
    const undoKey = `/api/admin/invoices/${invoice.id}/undo-payment`;
    overrides.set(`GET ${undoKey}`, () => response({ eligible: true, payment: { id: "payment-part", amount: 40, method: "cash", part: true } }));
    overrides.set(`POST ${undoKey}`, () => response({ ok: true, remindersRearmed: true }));
    await openPage(); await expand();
    const dialog = await dialogFrom("Undo payment", "Undo payment");
    expect(await dialog.findByText("This reverses the $40.00 cash part payment. The invoice stays open and reminders are not changed.")).toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText(/Reason/), { target: { value: "Typed the wrong amount" } });
    fireEvent.click(dialog.getByRole("button", { name: "Undo payment", exact: true }));
    await waitFor(() => expect(requests.find(request => request.key === `POST ${undoKey}`)?.body).toEqual({ reason: "Typed the wrong amount", paymentId: "payment-part" }));
    expect(await screen.findByText("Part payment undone")).toBeInTheDocument();
  });
});
