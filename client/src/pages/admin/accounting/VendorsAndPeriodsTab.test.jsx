// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render as mount, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import VendorsAndPeriodsTab from "./VendorsAndPeriodsTab";

const render = (ui) => mount(ui, { wrapper: MemoryRouter });

const PERIODS = [
  { period_month: "2026-11", status: "open", entry_count: 12, notes: null },
  { period_month: "2026-10", status: "soft_closed", entry_count: 9, notes: "Statements reconciled" },
  { period_month: "2026-09", status: "locked", entry_count: 7, notes: null },
];
const PACKET = { exceptions: [], pnlAccrual: { totals: { net_income_cents: 100 } }, unreviewedBankCount: 0 };
const VENDOR = {
  id: "vendor-1", display_name: "Sample Fumigation Co", legal_name: "Sample Fumigation LLC", entity_type: "single_member_llc",
  is_1099_eligible: true, w9_received_at: null, tin_last4: "4321", email: "ap@example.test",
};
const bucket = (extra = {}) => ({ posted: 0, skipped: 0, would_post: 0, errors: [], ...extra });

const answer = (body, status = 200) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });

// Reads answer from the fixtures.
// Each write is recorded and takes the next queued answer, or a plain ok.
function serve({ writes = [], vendors = [VENDOR], packet = () => answer(PACKET) } = {}) {
  const sent = [];
  const read = [];
  global.fetch = vi.fn((url, options = {}) => {
    const path = String(url).split("/admin/accounting")[1];
    if (options.method) {
      sent.push({ method: options.method, path, body: JSON.parse(options.body) });
      return (writes.shift() || (() => answer({})))();
    }
    read.push(path);
    if (path.startsWith("/vendors")) return answer({ vendors });
    if (path.startsWith("/reports/monthly-packet")) return packet();
    return answer({ periods: PERIODS });
  });
  return { sent, read };
}

// A month row opens to its note and steps; one month is open at a time.
const openMonth = (month) => {
  const row = screen.getByRole("button", { name: new RegExp(`^${month}`) });
  if (row.getAttribute("aria-expanded") !== "true") fireEvent.click(row);
  return document.getElementById(row.getAttribute("aria-controls"));
};
// A vendor is one row: name and facts.
const vendorRow = (name) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
describe("VendorsAndPeriodsTab", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T17:00:00Z"));
    localStorage.setItem("waves_admin_token", "test-token");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    global.fetch = originalFetch;
  });

  it("offers last month to close, asks first, and sends nothing on no", async () => {
    const { sent } = serve();
    render(<VendorsAndPeriodsTab />);
    await screen.findByText("October 2026");
    expect(screen.getByLabelText("Month")).toHaveValue("2026-11");
    fireEvent.change(screen.getByLabelText("Month"), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Soft close" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Lock month" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Month"), { target: { value: "2026-11" } });
    fireEvent.change(screen.getByLabelText("Close or lock note"), { target: { value: "Bank and card reconciled" } });

    fireEvent.click(screen.getByRole("button", { name: "Soft close" }));
    const ask = await screen.findByRole("dialog");
    expect(within(ask).getByText("Soft close November 2026?")).toBeInTheDocument();
    expect(within(ask).getByText(/Automatic postings dated in it move to the next open date/)).toBeInTheDocument();
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Soft close" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Soft close month" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ method: "POST", path: "/periods/2026-11/close", body: { notes: "Bank and card reconciled" } });
    expect(await screen.findByText("November 2026 is soft closed.")).toBeInTheDocument();
    expect(screen.getByLabelText("Close or lock note")).toHaveValue("");
  });

  it("shows what blocks the month in the box, and checks again after a sync", async () => {
    let exceptions = ["Stripe clearing is not zero"];
    const { read } = serve({ packet: () => answer({ ...PACKET, exceptions }) });
    render(<VendorsAndPeriodsTab linkedMonth="2026-10" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Stripe clearing is not zero");
    expect(screen.queryByText("Ready to close")).toBeNull();
    expect(read).toContain("/reports/monthly-packet?month=2026-10");

    exceptions = [];
    fireEvent.click(screen.getByRole("button", { name: "Sync to ledger" }));
    expect(await screen.findByText("Ready to close")).toBeInTheDocument();

    const asked = read.length;
    fireEvent.change(screen.getByLabelText("Month"), { target: { value: "" } });
    expect(screen.queryByText("Ready to close")).toBeNull();
    fireEvent.change(screen.getByLabelText("Month"), { target: { value: "2026-11" } });
    await screen.findByText("Ready to close");
    expect(read.slice(asked)).toEqual(["/reports/monthly-packet?month=2026-11"]);
  });

  it("locks from a row without replacing the month's note", async () => {
    const { sent } = serve();
    render(<VendorsAndPeriodsTab />);
    await screen.findByText("October 2026");
    fireEvent.change(screen.getByLabelText("Close or lock note"), { target: { value: "A note for another month" } });
    fireEvent.click(within(openMonth("October 2026")).getByRole("button", { name: "Lock October" }));
    const ask = await screen.findByRole("dialog");
    expect(within(ask).getByText(/Automatic postings dated in it fail and show as sync errors/)).toBeInTheDocument();
    fireEvent.click(within(ask).getByRole("button", { name: "Lock month" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ method: "POST", path: "/periods/2026-10/lock", body: { notes: "" } });
    expect(await screen.findByText("October 2026 is locked.")).toBeInTheDocument();
    expect(screen.getByLabelText("Close or lock note")).toHaveValue("A note for another month");
  });

  it("reopens a closed or locked month only with the reason typed", async () => {
    const { sent } = serve();
    render(<VendorsAndPeriodsTab />);
    await screen.findByText("October 2026");
    expect(within(openMonth("October 2026")).getByRole("button", { name: "Reopen October" })).toBeInTheDocument();
    expect(within(openMonth("November 2026")).queryByRole("button", { name: "Reopen November" })).toBeNull();
    expect(within(openMonth("September 2026")).queryByRole("button", { name: "Lock September" })).toBeNull();

    fireEvent.click(within(openMonth("September 2026")).getByRole("button", { name: "Reopen September" }));
    const ask = await screen.findByRole("dialog");
    const go = within(ask).getByRole("button", { name: "Reopen month" });
    expect(go).toBeDisabled();
    fireEvent.change(within(ask).getByRole("textbox"), { target: { value: "Late vendor bill" } });
    fireEvent.click(go);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ method: "POST", path: "/periods/2026-09/reopen", body: { notes: "Late vendor bill" } });
  });

  it("says no vendor is on file", async () => {
    serve({ vendors: [] });
    render(<VendorsAndPeriodsTab />);

    expect(await screen.findByText("No vendors added yet.")).toBeInTheDocument();
  });

  it("shows each month's status in plain words and opens it to its note", async () => {
    serve();
    render(<VendorsAndPeriodsTab />);
    await screen.findByText("October 2026");

    expect(screen.getByRole("button", { name: /^October 2026/ })).toHaveTextContent("Soft closed, 9 posted entries");
    expect(openMonth("October 2026")).toHaveTextContent("Statements reconciled");
    expect(openMonth("September 2026")).toHaveTextContent("No note.");
    expect(screen.getByRole("button", { name: /^October 2026/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("says why a period step was refused", async () => {
    serve({ writes: [() => answer({ error: "Period 2026-09 is locked. Reopen it first." }, 409)] });
    render(<VendorsAndPeriodsTab />);
    await screen.findByText("October 2026");
    fireEvent.change(screen.getByLabelText("Month"), { target: { value: "2026-09" } });
    fireEvent.click(screen.getByRole("button", { name: "Soft close" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Soft close month" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Period 2026-09 is locked. Reopen it first.");
  });

  it("lists every bucket of a sync preview with the text of its errors", async () => {
    const result = {
      from: "2026-01-01", to: "2026-12-21", dry_run: true,
      shifted_entries: [{ bucket: "invoices" }, { bucket: "payments" }],
      invoices: bucket({ would_post: 3, would_adjust: 1 }),
      bank_flows: bucket({ would_post: 2, errors: Array.from({ length: 7 }, (_, i) => ({ idempotencyKey: `k${i}`, message: `Bank flow ${i + 1} has no account` })) }),
      check_deposits: bucket({ errors: ["Check deposit lost its bank evidence"], needs_review: [{ check_deposit_id: "c1" }] }),
      expenses: bucket({ unmatched_contractor_vendors: [{ vendor_name: "Sample Crew LLC", count: 2, total_cents: 120000 }] }),
    };
    const { sent } = serve({ writes: [() => answer(result)] });
    render(<VendorsAndPeriodsTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }));

    expect(await screen.findByText("bank flows:")).toBeInTheDocument();
    expect(sent[0].body).toMatchObject({ dryRun: true });
    expect(screen.getByText("would post 3, would adjust 1, skipped 0, errors 0")).toBeInTheDocument();
    expect(screen.getByText("Bank flow 5 has no account")).toBeInTheDocument();
    expect(screen.queryByText("Bank flow 6 has no account")).toBeNull();
    expect(screen.getByText("and 2 more")).toBeInTheDocument();
    expect(screen.getByText("Check deposit lost its bank evidence")).toBeInTheDocument();
    expect(screen.getByText("would post 0, skipped 0, errors 1, needs review 1")).toBeInTheDocument();
    expect(screen.getByText(/2 dated in a closed or reconciled period would move/)).toBeInTheDocument();
    expect(screen.getByText(/Sample Crew LLC \(\$1,200\.00\)/)).toBeInTheDocument();
  });

  it("says a sync finished with errors, and tells the ledger summary to reload", async () => {
    const result = {
      from: "2026-01-01", to: "2026-12-21", dry_run: false,
      invoices: bucket({ posted: 2 }),
      payments: bucket({ errors: [{ idempotencyKey: "k1", message: "Period 2026-09 is locked" }] }),
    };
    serve({ writes: [() => answer(result)] });
    const onChanged = vi.fn();
    render(<VendorsAndPeriodsTab onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sync to ledger" }));
    expect(await screen.findByText("Sync finished with errors (1). The results below name each one.")).toBeInTheDocument();
    expect(screen.queryByText("Sync completed.")).toBeNull();
    expect(screen.getByText("Period 2026-09 is locked")).toBeInTheDocument();
    expect(screen.getByText("posted 2, skipped 0, errors 0")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("runs one sync at a time and marks only the pressed button busy", async () => {
    let finish;
    serve({ writes: [() => new Promise((resolve) => { finish = resolve; })] });
    render(<VendorsAndPeriodsTab />);
    const preview = await screen.findByRole("button", { name: "Preview" });
    const sync = screen.getByRole("button", { name: "Sync to ledger" });
    fireEvent.click(preview);
    await waitFor(() => expect(preview).toHaveAttribute("aria-busy", "true"));
    expect(sync).toBeDisabled();
    expect(sync).not.toHaveAttribute("aria-busy", "true");
    finish({ ok: true, status: 200, json: () => Promise.resolve({ dry_run: true, from: "2026-01-01", to: "2026-12-21" }) });
    await waitFor(() => expect(sync).toBeEnabled());
  });

  it("edits a vendor in a popup filled from its row and keeps the TIN on file when none is typed", async () => {
    const { sent, read } = serve();
    render(<VendorsAndPeriodsTab />);
    await screen.findByText("Sample Fumigation Co");
    fireEvent.click(vendorRow("Sample Fumigation Co"));
    const popup = await screen.findByRole("dialog");
    expect(within(popup).getByLabelText("Display name")).toHaveValue("Sample Fumigation Co");
    expect(within(popup).getByLabelText("Entity type")).toHaveValue("single_member_llc");
    expect(within(popup).getByText("On file, ending 4321. Leave blank to keep it.")).toBeInTheDocument();

    fireEvent.change(within(popup).getByLabelText("W-9 received date"), { target: { value: "2026-12-01" } });
    const readsBefore = read.length;
    fireEvent.click(within(popup).getByRole("button", { name: "Save vendor" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: "PATCH",
      path: "/vendors/vendor-1",
      body: {
        displayName: "Sample Fumigation Co", legalName: "Sample Fumigation LLC", entityType: "single_member_llc",
        is1099Eligible: true, w9ReceivedAt: "2026-12-01", tin: null, email: "ap@example.test",
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(read.length).toBeGreaterThan(readsBefore);
  });

  it("keeps a refused vendor save in the popup, and the popup open while it saves", async () => {
    let finish;
    const { sent } = serve({ writes: [() => new Promise((resolve) => { finish = resolve; })] });
    render(<VendorsAndPeriodsTab />);
    fireEvent.click(await screen.findByRole("button", { name: "Add vendor" }));
    const popup = await screen.findByRole("dialog");
    fireEvent.change(within(popup).getByLabelText("Display name"), { target: { value: "Sample Fumigation Co" } });
    fireEvent.click(within(popup).getByRole("button", { name: "Save vendor" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "POST", path: "/vendors" });

    expect(within(popup).getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(popup, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    finish({ ok: false, status: 409, json: () => Promise.resolve({ error: "That vendor already exists" }) });
    expect(await within(popup).findByRole("alert")).toHaveTextContent("That vendor already exists");
    expect(within(popup).getByLabelText("Display name")).toHaveValue("Sample Fumigation Co");
    expect(within(popup).getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("keeps the vendor file and sends who needs a 1099 to Taxes", async () => {
    const { read } = serve();
    render(<VendorsAndPeriodsTab />);
    expect(await screen.findByRole("button", { name: /^Sample Fumigation Co/ })).toHaveTextContent("Missing W-9");
    expect(screen.getByRole("link", { name: "Taxes, 1099s" })).toHaveAttribute("href", "/admin/tax?tab=form1099");
    expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
    expect(read.some((path) => path.startsWith("/reports/1099"))).toBe(false);
  });
});
