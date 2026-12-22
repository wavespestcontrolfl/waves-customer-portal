// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UiSurface } from "../../components/ui";
import BillingRecoveryPage from "./BillingRecoveryPage";
import PayersPage from "./PayersPage";
import PayerDetailSheet from "./PayerDetailSheet";
import PayerArAgingDialog from "./PayerArAgingDialog";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const payer = { id: 42, display_name: "Example payer", payment_terms: "net30", active: true, ap_email: "ap@example.invalid" };
const statement = { id: 71, status: "sent", total: 240, invoice_count: 1 };
const ar = { summary: { statement_count: 0 } };
const renderRecovery = () => render(
  <MemoryRouter initialEntries={["/admin/billing-recovery"]}><BillingRecoveryPage /></MemoryRouter>,
);

describe("Admin billing failure and draft boundaries", () => {
  it("does not turn a failed recovery read into zero balances or empty queues; safe retry restores data", async () => {
    let fail = true;
    const fetch = vi.fn(async (url) => {
      if (url.includes("/leaks?")) return fail ? response({ error: "Recovery unavailable" }, 503)
        : response({ summary: { leak_dollars: 0, review_dollars: 0, leak_visits: 0, leak_customers: 0, review_visits: 0 }, leaks: [], needs_review: [] });
      if (url.endsWith("/aging")) return response({ total_outstanding: 0, total_overdue: 0, invoice_count: 0, aging: {}, top_balances: [] });
      return response({ accounts: [], count: 0, atRisk: 0 });
    });
    vi.stubGlobal("fetch", fetch);
    renderRecovery();
    await screen.findByText("Visits couldn't be loaded.");
    expect(screen.queryByText("0 visits · 0 customers · $0.00")).not.toBeInTheDocument();
    expect(screen.queryByText(/No uninvoiced visits/)).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("No uninvoiced visits in the last 90 days.");
    expect(screen.getByText("0 visits · 0 customers · $0.00")).toBeInTheDocument();
    expect(fetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("keeps a payer save draft and its payload after failure, and suppresses repeated submission while pending", async () => {
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    const fetch = vi.fn(async (_url, options) => options?.method === "POST" ? pending : response({ payers: [] }));
    vi.stubGlobal("fetch", fetch);
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "New payer" }));
    const dialog = within(screen.getByRole("dialog", { name: "New payer" }));
    fireEvent.change(dialog.getByLabelText(/Payer name/), { target: { value: "Example payer" } });
    fireEvent.change(dialog.getByLabelText("Payment terms"), { target: { value: "net30" } });
    fireEvent.change(dialog.getByLabelText("Notes"), { target: { value: "Keep this draft" } });
    const save = dialog.getByRole("button", { name: "Save payer" });
    act(() => { fireEvent.click(save); fireEvent.click(save); });
    expect(save).toBeDisabled();
    expect(dialog.getByLabelText("Notes")).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    await act(async () => release(response({ error: "Payer save failed" }, 503)));
    await dialog.findByText("Payer save failed");
    expect(dialog.getByLabelText("Notes")).toHaveValue("Keep this draft");
    expect(dialog.getByLabelText("Payment terms")).toHaveValue("net30");
    expect(save).toBeEnabled();
    const write = fetch.mock.calls.find(([, options]) => options?.method === "POST");
    expect(write[0]).toBe("/api/admin/payers");
    expect(JSON.parse(write[1].body)).toEqual({ display_name: "Example payer", company_name: "", ap_email: "", ap_phone: "", billing_address_line1: "", billing_city: "", billing_state: "", billing_zip: "", payment_terms: "net30", requires_po: false, tax_exempt: false, tax_exempt_cert: "", notes: "Keep this draft", active: true });
  });

  it.each(["show older visits", "mark free"])("clears a previous Bill failure when the operator chooses to %s", async (nextAction) => {
    const fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") return url.endsWith("/bill") ? response({ error: "Invoice failed" }, 503) : response({ ok: true });
      if (url.includes("/leaks?")) return response({ summary: {}, leaks: [{ scheduled_service_id: "visit-a", customer: "Avery Example", price: 120, billable: true }] });
      if (url.endsWith("/aging")) return response({ aging: {}, top_balances: [] });
      return response({ accounts: [], count: 0, atRisk: 0 });
    });
    vi.stubGlobal("fetch", fetch);
    renderRecovery();
    fireEvent.click(await screen.findByRole("button", { name: "Create draft", exact: true }));
    await screen.findByText("Avery Example: Invoice failed");
    if (nextAction === "show older visits") {
      fireEvent.click(screen.getByRole("button", { name: "Show older visits" }));
      await screen.findByRole("button", { name: "Create draft", exact: true });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Mark free", exact: true }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Mark free", exact: true }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    }
    expect(screen.queryByText(/Invoice failed/)).not.toBeInTheDocument();
  });

  it("starts a new free-visit draft when opening another visit after cancelling", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url.includes("/leaks?")) return response({ summary: {}, leaks: [
        { scheduled_service_id: "visit-a", customer: "Avery Example", price: 120, billable: true },
        { scheduled_service_id: "visit-b", customer: "Jordan Example", price: 120, billable: true },
      ] });
      if (url.endsWith("/aging")) return response({ aging: {}, top_balances: [] });
      return response({ accounts: [], count: 0, atRisk: 0 });
    }));
    renderRecovery();
    const actions = await screen.findAllByRole("button", { name: "Mark free", exact: true });
    fireEvent.click(actions[0]);
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Other (see note)" } });
    fireEvent.change(screen.getByLabelText("Optional note"), { target: { value: "Visit A only" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(actions[1]);
    expect(screen.getByLabelText("Optional note")).toHaveValue("");
    expect(screen.getByLabelText("Reason")).toHaveValue("Warranty callback / re-treat");
    expect(screen.getByRole("dialog")).toHaveTextContent("Jordan Example");
  });

  it("records the covering invoice for a visit billed elsewhere and names a covering invoice that died", async () => {
    let posts = 0;
    const fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") {
        posts += 1;
        return posts === 1 ? response({ error: "Invoice WPC-2026-0600 belongs to a different customer." }, 409)
          : response({ ok: true, invoice: { id: "inv-c", invoice_number: "WPC-2026-0600", status: "viewed" } });
      }
      if (url.includes("/leaks?")) return response({ summary: {}, leaks: [
        { scheduled_service_id: "visit-a", customer: "Avery Example", price: 120, billable: true },
        { scheduled_service_id: "visit-b", customer: "Jordan Example", price: 117, billable: true, billed_elsewhere_invoice_number: "WPC-2026-0601", billed_elsewhere_invoice_status: "void" },
        { scheduled_service_id: "visit-c", customer: "Riley Example", price: 90, billable: false, leak_kind: "completed_no_service_record" },
      ] });
      if (url.endsWith("/aging")) return response({ aging: {}, top_balances: [] });
      return response({ accounts: [], count: 0, atRisk: 0 });
    });
    vi.stubGlobal("fetch", fetch);
    renderRecovery();
    await screen.findByText("Marked as billed on WPC-2026-0601, which is now void — bill this visit or mark it free");
    // A status-only visit finishes its closeout first: no Billed elsewhere button.
    const elsewhereButtons = await screen.findAllByRole("button", { name: "Billed elsewhere" });
    expect(elsewhereButtons).toHaveLength(2);
    fireEvent.click(elsewhereButtons[0]);
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/Avery Example/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await dialog.findByText("Enter the invoice number that bills this visit.");
    expect(posts).toBe(0);
    fireEvent.change(dialog.getByLabelText("Invoice number"), { target: { value: " WPC-2026-0600 " } });
    fireEvent.change(dialog.getByLabelText("Optional note"), { target: { value: "Two-home invoice" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await dialog.findByText("Invoice WPC-2026-0600 belongs to a different customer.");
    expect(dialog.getByLabelText("Invoice number")).toHaveValue(" WPC-2026-0600 ");
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const writes = fetch.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(writes).toHaveLength(2);
    expect(writes[1][0]).toBe("/api/admin/billing-recovery/visit-a/billed-elsewhere");
    expect(JSON.parse(writes[1][1].body)).toEqual({ invoiceNumber: "WPC-2026-0600", note: "Two-home invoice" });
  });

  // Owner 2026-11-06 "fix": a visit an unpaid annual prepay bill covers is recorded on that bill, never billed again.
  it("names the prepay bill that covers a visit and opens Billed elsewhere with that bill filled in", async () => {
    const fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") return response({ ok: true, invoice: { id: "inv-p", invoice_number: "WPC-TEST-0646", status: "sent" } });
      if (url.includes("/leaks?")) return response({ summary: {}, leaks: [
        { scheduled_service_id: "visit-a", customer: "Avery Example", price: 120, billable: true },
      ], needs_review: [
        { scheduled_service_id: "visit-p", customer: "Pat Example", price: 117, billable: true, prepay_invoice_number: "WPC-TEST-0646" },
      ] });
      if (url.endsWith("/aging")) return response({ aging: {}, top_balances: [] });
      return response({ accounts: [], count: 0, atRisk: 0 });
    });
    vi.stubGlobal("fetch", fetch);
    renderRecovery();
    const hint = "Prepay bill WPC-TEST-0646 covers this visit — mark it billed elsewhere on that bill, do not bill it again";
    await screen.findByText(hint);
    expect(screen.getAllByText(/^Prepay bill /)).toHaveLength(1);

    // The plain visit opens an empty dialog; the prepay visit opens with its bill's number.
    const rowOf = (customer) => within(screen.getByText(customer).closest("tr"));
    fireEvent.click(rowOf("Avery Example").getByRole("button", { name: "Billed elsewhere" }));
    expect(within(screen.getByRole("dialog")).getByLabelText("Invoice number")).toHaveValue("");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(rowOf("Pat Example").getByText(hint)).toBeInTheDocument();
    fireEvent.click(rowOf("Pat Example").getByRole("button", { name: "Billed elsewhere" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/Pat Example/)).toBeInTheDocument();
    expect(dialog.getByLabelText("Invoice number")).toHaveValue("WPC-TEST-0646");
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const writes = fetch.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(writes.map(([url]) => url)).toEqual(["/api/admin/billing-recovery/visit-p/billed-elsewhere"]);
    expect(JSON.parse(writes[0][1].body)).toEqual({ invoiceNumber: "WPC-TEST-0646", note: null });
  });

  it("distinguishes payer read failures from an empty directory and retries only the read", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response({ error: "Directory unavailable" }, 503)).mockResolvedValue(response({ payers: [payer] }));
    vi.stubGlobal("fetch", fetch);
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    await screen.findByText("Directory unavailable");
    expect(screen.queryByText(/No payers yet/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: `Edit ${payer.display_name}` });
    expect(fetch.mock.calls.every(([url, options]) => url === "/api/admin/payers?includeInactive=true" && !options?.method)).toBe(true);
  });

  it("retains failed offline-payment fields through tab navigation and clears them for a different payer", async () => {
    const fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") return response({ error: "Reconciliation unavailable" }, 503);
      if (url.endsWith("/statements")) return response({ statements: [statement] });
      if (url.endsWith("/ar")) return response(ar);
      if (url.endsWith("/followups")) return response({ sequence: null });
      return response({ lines: [] });
    });
    vi.stubGlobal("fetch", fetch);
    const changed = vi.fn();
    const { rerender } = render(<UiSurface><PayerDetailSheet key={payer.id} payer={payer} onClose={vi.fn()} onChanged={changed} /></UiSurface>);
    fireEvent.click(await screen.findByRole("button", { name: /S-71/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Record offline payment" }));
    fireEvent.change(screen.getByLabelText("Method"), { target: { value: "wire" } });
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "239.50" } });
    fireEvent.click(screen.getByRole("button", { name: "Record", exact: true }));
    await screen.findByText("Reconciliation unavailable");
    expect(screen.getByLabelText("Amount")).toHaveValue("239.50");
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Aging" }));
    expect(screen.queryByRole("textbox", { name: "Amount" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Statements" }));
    expect(screen.getByLabelText("Amount")).toHaveValue("239.50");
    expect(screen.getByLabelText("Method")).toHaveValue("wire");
    const write = fetch.mock.calls.find(([, options]) => options?.method === "POST");
    expect(write[0]).toBe("/api/admin/payers/42/statements/71/reconcile");
    expect(JSON.parse(write[1].body)).toEqual({ method: "wire", amount: 239.5 });
    rerender(<UiSurface><PayerDetailSheet key={43} payer={{ ...payer, id: 43 }} onClose={vi.fn()} onChanged={changed} /></UiSurface>);
    await screen.findByRole("button", { name: /S-71/ });
    expect(screen.queryByLabelText("Amount")).not.toBeInTheDocument();
  });

  it.each(["100abc", "1,00.00", "1e3", "12.345", "0"])(
    "blocks malformed offline-payment amount %s without submitting",
    async (invalidAmount) => {
      const fetch = vi.fn(async (url, options) => {
        if (options?.method === "POST") return response({ ok: true });
        if (url.endsWith("/statements")) return response({ statements: [statement] });
        if (url.endsWith("/ar")) return response(ar);
        if (url.endsWith("/followups")) return response({ sequence: null });
        return response({ lines: [] });
      });
      vi.stubGlobal("fetch", fetch);
      render(<UiSurface><PayerDetailSheet payer={payer} onClose={vi.fn()} onChanged={vi.fn()} /></UiSurface>);
      fireEvent.click(await screen.findByRole("button", { name: /S-71/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Record offline payment" }));
      fireEvent.change(screen.getByLabelText("Amount"), { target: { value: invalidAmount } });

      const record = screen.getByRole("button", { name: "Record", exact: true });
      expect(record).toBeDisabled();
      fireEvent.click(record);
      expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(0);
    },
  );

  it("submits a properly grouped offline-payment amount as the exact numeric value", async () => {
    const fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") return response({ ok: true });
      if (url.endsWith("/statements")) return response({ statements: [statement] });
      if (url.endsWith("/ar")) return response(ar);
      if (url.endsWith("/followups")) return response({ sequence: null });
      return response({ lines: [] });
    });
    vi.stubGlobal("fetch", fetch);
    render(<UiSurface><PayerDetailSheet payer={payer} onClose={vi.fn()} onChanged={vi.fn()} /></UiSurface>);
    fireEvent.click(await screen.findByRole("button", { name: /S-71/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Record offline payment" }));
    fireEvent.change(screen.getByLabelText("Method"), { target: { value: "wire" } });
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "1,000.00" } });
    fireEvent.click(screen.getByRole("button", { name: "Record", exact: true }));

    await waitFor(() => expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1));
    const write = fetch.mock.calls.find(([, options]) => options?.method === "POST");
    expect(write[0]).toBe("/api/admin/payers/42/statements/71/reconcile");
    expect(JSON.parse(write[1].body)).toEqual({ method: "wire", amount: 1000 });
  });

  it("keeps statement-authorized reminder controls available when the status read fails", async () => {
    const fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") return response({ error: "Reminder temporarily unavailable" }, 503);
      if (url.endsWith("/statements")) return response({ statements: [statement] });
      if (url.endsWith("/ar")) return response(ar);
      if (url.endsWith("/followups")) return response({ error: "Reminder status unavailable" }, 503);
      return response({ lines: [] });
    });
    vi.stubGlobal("fetch", fetch);
    render(<UiSurface><PayerDetailSheet payer={payer} onClose={vi.fn()} onChanged={vi.fn()} /></UiSurface>);
    fireEvent.click(await screen.findByRole("button", { name: /S-71/ }));
    await screen.findByText("Reminder status unavailable");
    expect(screen.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Send reminder now" }));
    const confirm = within(await screen.findByRole("dialog", { name: "Confirmation" }));
    // The server turns a paused chain back on when it sends; with no status, the ask says so.
    expect(confirm.getByText(/If reminders are paused, this turns them back on\./)).toBeInTheDocument();
    fireEvent.click(confirm.getByRole("button", { name: "Send reminder" }));
    await screen.findByText("Reminder temporarily unavailable");
    expect(fetch.mock.calls.filter(([, options]) => options?.method === "POST")).toEqual([
      ["/api/admin/payers/42/statements/71/followups/send-now", expect.objectContaining({ method: "POST", body: "{}" })],
    ]);
  });

  it("opens the existing aging dialog from Unpaid statements and the detail sheet from each row's Statements action", async () => {
    const fetch = vi.fn(async (url) => {
      if (url.includes("/admin/payers/ar-aging")) {
        return response({
          statement_count: 1,
          outstanding_total: 240,
          past_due_total: 100,
          oldest_days_past_due: 20,
          buckets: {
            current: { amount: 140, count: 1 },
            days_30: { total: 100, count: 1 },
            days_60: { total: 0, count: 0 },
            days_90: { total: 0, count: 0 },
            over_90: { total: 0, count: 0 },
          },
          by_terms: {},
          payers: [],
        });
      }
      if (url.endsWith("/statements")) return response({ statements: [] });
      if (url.endsWith("/ar")) return response(ar);
      if (url.includes("/admin/payers?")) return response({ payers: [{ ...payer, company_name: "Example Co", ap_email: "ap@example.com", requires_po: true }] });
      return response({});
    });
    vi.stubGlobal("fetch", fetch);
    render(<MemoryRouter><PayersPage /></MemoryRouter>);
    await screen.findByRole("button", { name: `Edit ${payer.display_name}` });
    expect(screen.getByText("Example Co")).toBeInTheDocument();
    expect(screen.getByText("ap@example.com")).toBeInTheDocument();
    expect(screen.getByText("Net 30 · Usually needs a PO")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Unpaid statements" }));
    const arDialog = within(await screen.findByRole("dialog", { name: "Unpaid statements" }));
    expect(await arDialog.findByText("Over 90 days")).toBeInTheDocument();
    fireEvent.click(arDialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unpaid statements" })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: `Statements for ${payer.display_name}` }));
    expect(await screen.findByRole("heading", { name: payer.display_name })).toBeInTheDocument();
  });

  it("reports failed payer AR as unavailable, while a successful zero-count response is empty", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response({ error: "AR unavailable" }, 503)).mockResolvedValue(response({ statement_count: 0, payers: [] }));
    vi.stubGlobal("fetch", fetch);
    render(<UiSurface><PayerArAgingDialog onClose={vi.fn()} /></UiSurface>);
    await screen.findByText("AR unavailable");
    expect(screen.queryByText(/No unpaid statements/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/No unpaid statements/);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  });
});

describe("Billing recovery visit rows", () => {
  it("names a voided invoice on the visit so the operator checks for its replacement", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url.includes("/leaks?")) return response({ summary: {}, leaks: [
        { scheduled_service_id: "visit-a", customer: "Avery Example", price: 117, billable: true, voided_invoice_number: "WPC-2026-0598" },
        { scheduled_service_id: "visit-b", customer: "Jordan Example", price: 120, billable: true, voided_invoice_number: null },
      ] });
      if (url.endsWith("/aging")) return response({ aging: {}, top_balances: [] });
      return response({ accounts: [], count: 0, atRisk: 0 });
    }));
    renderRecovery();
    await screen.findByText("Avery Example");
    expect(screen.getByText(/Invoice WPC-2026-0598 was voided/)).toBeInTheDocument();
    expect(screen.getAllByText(/was voided/)).toHaveLength(1);
  });
});
