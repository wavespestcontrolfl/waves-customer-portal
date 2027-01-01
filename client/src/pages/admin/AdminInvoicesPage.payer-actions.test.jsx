// @vitest-environment jsdom
// Invoice row actions mirror the server's payer rules: a payer invoice refuses
// card, credit, plan and Tap to Pay; a statement invoice also refuses manual
// payment (record it on the payer statement); a withdrawn invoice refuses all.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminInvoicesPage from "./AdminInvoicesPage";
import { IntelligenceBarPageDataProvider, useIntelligenceBarPageData } from "../../hooks/useIntelligenceBarPageData";
import { __resetDiscountStackingCache } from "../../hooks/useDiscountStacking";

const customer = { id: "customer-example", first_name: "Avery", last_name: "Example", email: "avery@example.invalid", phone: "9415550100", property_type: "residential" };
const baseInvoice = {
  ...customer,
  customer_id: customer.id,
  id: "invoice-example",
  invoice_number: "WPC-QA-001",
  status: "sent",
  total: 120,
  due_date: "2099-12-31",
  service_date: "2026-09-08",
  line_items: [{ description: "Quarterly pest control", quantity: 1, unit_price: 120, amount: 120 }],
  card_on_file: { last_four: "4242", brand: "visa" },
};
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let rows;

beforeEach(() => {
  rows = [];
  __resetDiscountStackingCache();
  localStorage.clear();
  localStorage.setItem("waves_admin_token", "synthetic-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "fixture-user", role: "admin" }));
  vi.stubGlobal("fetch", vi.fn(async (input, options = {}) => {
    const url = new URL(String(input), "http://localhost");
    const key = `${options.method || "GET"} ${url.pathname}`;
    if (key === "GET /api/admin/feature-flags") return response({ flags: {} });
    if (key === "GET /api/admin/invoices") return response({ invoices: rows, total: rows.length, page: 1 });
    if (key === "GET /api/admin/invoices/stats") return response({ paid: 0, outstanding: rows.length, overdue: 0 });
    if (key === "GET /api/admin/invoices/payment-notices") return response({ notices: [] });
    if (key === "GET /api/admin/discounts") return response({ discounts: [] });
    if (key === "GET /api/admin/discounts/stacking") return response({ enabled: false });
    if (key === `GET /api/admin/invoices/${baseInvoice.id}`) return response(rows[0]);
    if (key === `GET /api/admin/invoices/${baseInvoice.id}/recipients`) return response({ customerName: "Avery Example", emailRecipient: null, smsRecipient: null });
    if (key === `GET /api/admin/invoices/${baseInvoice.id}/attachments`) return response({ attachments: [] });
    if (key === `GET /api/admin/invoices/${baseInvoice.id}/followup`) return response({ sequence: null, steps: [] });
    return response({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function expandInvoice(extra, at = "/admin/invoices") {
  rows = [{ ...baseInvoice, ...extra }];
  render(<MemoryRouter initialEntries={[at]}><AdminInvoicesPage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ }));
  await screen.findByRole("group", { name: "Invoice actions" });
}
// What the open row offers, on its bar and inside its Payment and More lists.
function offered() {
  const bar = within(screen.getByRole("group", { name: "Invoice actions" }));
  const words = (view) => view.queryAllByRole("button").map((button) => button.textContent);
  const names = words(bar);
  for (const menu of ["Payment", "More actions"]) {
    const trigger = bar.queryByRole("button", { name: menu, exact: true });
    if (!trigger) continue;
    fireEvent.click(trigger);
    names.push(...words(within(screen.getByRole("dialog"))));
    fireEvent.click(screen.getByRole("button", { name: "Close actions menu" }));
  }
  return names;
}
const has = (name) => offered().includes(name);
const barWords = () => [...screen.getByRole("group", { name: "Invoice actions" }).children].map((node) => node.textContent);
const FIVE = ["Charge in person", "Add payment", "Apply credit", "Payment plan", "Charge card on file"];
const STATEMENT_LINK = "Record payment on the payer statement";

it("tells Ask Waves which invoice is open, and nothing once it closes", async () => {
  rows = [baseInvoice];
  const OpenId = () => <output aria-label="Open invoice">{useIntelligenceBarPageData()?.invoice_id || "none"}</output>;
  render(<MemoryRouter initialEntries={["/admin/invoices"]}><IntelligenceBarPageDataProvider><AdminInvoicesPage /><OpenId /></IntelligenceBarPageDataProvider></MemoryRouter>);
  const row = await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ });
  fireEvent.click(row);
  await waitFor(() => expect(screen.getByLabelText("Open invoice")).toHaveTextContent(baseInvoice.id));
  fireEvent.click(row);
  await waitFor(() => expect(screen.getByLabelText("Open invoice")).toHaveTextContent("none"));
});

describe("invoice row actions for payer invoices", () => {
  it("a self-pay open invoice keeps every collection action", async () => {
    await expandInvoice({});
    for (const name of FIVE) expect(has(name), name).toBe(true);
    expect(screen.queryByRole("link", { name: STATEMENT_LINK })).not.toBeInTheDocument();
  });

  it("a payer invoice with no statement still takes a manual payment but nothing else", async () => {
    await expandInvoice({ payer_id: "payer-example" });
    expect(has("Add payment")).toBe(true);
    for (const name of ["Charge in person", "Apply credit", "Payment plan", "Charge card on file"]) {
      expect(has(name), name).toBe(false);
    }
    expect(screen.queryByRole("link", { name: STATEMENT_LINK })).not.toBeInTheDocument();
  });

  it("a statement invoice hides all five and links to the payer statement", async () => {
    await expandInvoice({ payer_id: "payer example/1", payer_statement_id: "statement-example" });
    for (const name of FIVE) expect(has(name), name).toBe(false);
    const link = screen.getByRole("link", { name: STATEMENT_LINK });
    expect(link).toHaveAttribute("href", "/admin/payers?payer=payer%20example%2F1");
  });

  it("a plain statement link keeps the payer id as the param", async () => {
    await expandInvoice({ payer_id: "payer-example", payer_statement_id: "statement-example" });
    expect(screen.getByRole("link", { name: STATEMENT_LINK })).toHaveAttribute("href", "/admin/payers?payer=payer-example");
  });

  it("a withdrawn-to-payer invoice hides all five", async () => {
    await expandInvoice({ scheduled_send_error: "payer_billed: moved to the payer statement" });
    for (const name of FIVE) expect(has(name), name).toBe(false);
    expect(screen.queryByRole("link", { name: STATEMENT_LINK })).not.toBeInTheDocument();
  });
});

describe("invoice row bar", () => {
  it.each([
    ["draft", {}, ["Send", "Payment", "More", "Add files"]],
    ["sent", {}, ["Resend", "Payment", "More", "Add files"]],
    ["paid", { token: "synthetic" }, ["Receipt", "PDF", "More", "Add files"]],
    ["paid", { token: "synthetic", receipt_sent_at: "2026-09-08T12:00:00Z" }, ["Receipt", "PDF", "More", "Add files"]],
    ["prepaid", { token: "synthetic" }, ["PDF", "More", "Add files"]],
    ["void", {}, ["Unvoid", "Archive", "Add files"]],
    ["void", { archived_at: "2026-09-08T12:00:00Z" }, ["Unvoid", "Unarchive", "Add files"]],
    ["void", { active_payment_plan: { id: "plan-example" } }, ["Unvoid", "Archive", "More", "Add files"]],
    ["sent", { payer_id: "payer-example", payer_statement_id: "statement-example" }, ["Resend", "Statement", "More", "Add files"]],
  ])("a %s invoice %j shows %j", async (status, extra, words) => {
    await expandInvoice({ status, ...extra });
    expect(barWords()).toEqual(words);
  });

  it("adds files from the bar, and shows the file list only once there is a file", async () => {
    await expandInvoice({});
    expect(screen.queryByText("Files on the customer's pay link")).not.toBeInTheDocument();
    const picker = document.querySelector("input[name=invoice_attachments]");
    const pick = vi.spyOn(picker, "click").mockImplementation(() => {});
    await waitFor(() => expect(screen.getByRole("button", { name: "Add files" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Add files" }));
    expect(pick).toHaveBeenCalledTimes(1);
  });

  it("keeps every other action in More, with Void last", async () => {
    await expandInvoice({ token: "synthetic" });
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const words = within(screen.getByRole("dialog", { name: "More" })).getAllByRole("listitem").map((node) => node.textContent);
    expect(words).toEqual(["Edit", "Copy link", "Download PDF", "Edit address", "Annual prepay", "Void"]);
  });

  describe("for a technician who handles billing", () => {
    const THEIRS = `/admin/invoices?customerId=${customer.id}`;
    const words = () => screen.getAllByRole("button").map((button) => button.textContent.trim());
    const calls = () => fetch.mock.calls.map(([url]) => new URL(String(url), "http://localhost").pathname);
    beforeEach(() => localStorage.setItem("waves_admin_user", JSON.stringify({ id: "fixture-user", role: "technician", canManageBilling: true })));

    // What the new-invoice form reads.
    const answerForm = () => {
      const real = fetch.getMockImplementation();
      fetch.mockImplementation(async (input, options) => (String(input).includes(`/admin/customers/${customer.id}?view=booking`)
        ? response({ customer: { id: customer.id, firstName: "Avery", lastName: "Example", phone: customer.phone, tier: null, propertyType: "residential" } })
        : String(input).endsWith("/schedule/services-dropdown") ? response({ groups: [{ category: "mosquito", items: [{ name: "Mosquito fallback", base_price: 1 }, { id: "s0", name: "Mosquito retired", base_price: 1, retiredForSale: true }, { id: "s1", name: "Mosquito treatment", base_price: 45, serviceKey: "mosquito", serviceCategory: "mosquito" }] }] }) : real(input, options)));
    };

    // Linked, and not in the list itself.
    it.each([["their customer", customer.id, true], ["somebody else", "someone-else", false]])("opens a linked invoice of %s: %s", async (_, customerId, opens) => {
      rows = [{ ...baseInvoice, customer_id: customerId }];
      const answer = fetch.getMockImplementation();
      fetch.mockImplementation((url, ...rest) => (/admin\/invoices\?/.test(String(url)) ? response({ invoices: [], total: 0, page: 1 }) : answer(url, ...rest)));
      render(<MemoryRouter initialEntries={[`${THEIRS}&invoice=${baseInvoice.id}`]}><AdminInvoicesPage /></MemoryRouter>);
      if (opens) return expect(await screen.findByRole("group", { name: "Invoice actions" })).toBeInTheDocument();
      expect(await screen.findByText(/another customer's/)).toBeInTheDocument();
      expect(screen.queryByText(/WPC-QA-001/)).not.toBeInTheDocument();
    });

    it("offers a payment, a void and files on a bill with a plan, no sending, and nothing that is the office's", async () => {
      await expandInvoice({ active_payment_plan: { id: "plan-example" } }, THEIRS);
      expect(offered().filter(Boolean).sort()).toEqual(["Add files", "Add payment", "Apply credit", "Cancel plan", "More", "Payment", "Void"]);
      for (const name of ["Record check", "Show all", "Archived", "Dashboard"]) expect(words()).not.toContain(name);
      expect(calls().filter((path) => /payment-notices|check-deposits|charts/.test(path))).toEqual([]);
    });

    const openYear = async (invoice, detail) => {
      await expandInvoice(invoice, THEIRS);
      const real = fetch.getMockImplementation();
      fetch.mockImplementation(async (url, options) => (String(url).includes("full=1") ? response({ ...rows[0], ...detail }) : real(url, options)));
      fireEvent.click(screen.getByRole("button", { name: "More actions", exact: true }));
      fireEvent.click(screen.getByRole("button", { name: /^Annual prepay/ }));
      await waitFor(() => expect(screen.queryByText("Loading annual prepay…")).not.toBeInTheDocument());
    };

    it("makes a bill a prepaid year for its own total", async () => {
      await openYear({}, { annual_prepay: null, suggested_coverage: { serviceType: "Quarterly Pest Control", cadence: "quarterly" } });
      expect(screen.getByLabelText("Prepay amount")).toBeDisabled();
      expect(screen.getByLabelText("Plan label")).toBeEnabled();
      expect(screen.getByLabelText("Service name on the schedule")).toBeEnabled();
      expect(screen.getByRole("button", { name: "Mark prepaid" })).toBeEnabled();
      // The server takes no year from a technician that names no service.
      fireEvent.change(screen.getByLabelText("Service name on the schedule"), { target: { value: " " } });
      expect(screen.getByRole("button", { name: "Mark prepaid" })).toBeDisabled();
      expect(screen.getByText("Enter the service and 1 to 24 visits.")).toBeInTheDocument();
    });

    it("only reads a prepaid year the server says is not theirs to undo", async () => {
      // Opened from a link, the bill says it only in the year itself.
      await openYear({ status: "paid", annual_prepay: {} }, { annual_prepay: { planLabel: "Year", termStart: "2026-03-01", removable: false } });
      expect(screen.getByLabelText("Plan label")).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Remove annual prepay" })).not.toBeInTheDocument();
    });

    it.each([["credit_applied", false], ["amount_paid", false], [null, true]])("offers the year on an open bill with %s: %s", async (field, offers) => {
      await expandInvoice(field ? { [field]: "20.00" } : { credit_applied: "0.00" }, THEIRS);
      fireEvent.click(screen.getByRole("button", { name: "More actions", exact: true }));
      expect(screen.queryAllByRole("button", { name: /^Annual prepay/ })).toHaveLength(offers ? 1 : 0);
    });

    it("can undo a prepaid year, not change it", async () => {
      await openYear({ annual_prepay_status: "payment_pending" }, { annual_prepay: { planLabel: "Year", termStart: "2026-03-01", removable: true } });
      expect(screen.getByLabelText("Plan label")).toBeDisabled();
      expect(screen.queryByText(/Enter the service/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Update" })).not.toBeInTheDocument();
      // It says whose year, and which one, this box showed.
      fireEvent.click(screen.getByRole("button", { name: "Remove annual prepay" }));
      fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
      const removal = () => fetch.mock.calls.find(([, options]) => options?.method === "DELETE");
      await waitFor(() => expect(removal()).toBeTruthy());
      expect(JSON.parse(removal()[1].body)).toEqual({ customerId: customer.id, termStart: "2026-03-01" });
    });

    it.each(["paid", "prepaid", "processing"])("does not make a %s bill a prepaid year", async (status) => {
      await expandInvoice({ status, token: "synthetic" }, THEIRS);
      // It was all that More would have held.
      expect(offered()).toContain("Add files");
      expect(screen.queryByRole("button", { name: "More actions" })).not.toBeInTheDocument();
    });

    it.each([["a third party pays", { payer_billed: true }], ["is held for the office", { chemical_review_hold: true }], ["belongs to a customer with no visit yet", { read_only: true }], ["may have gone out already", { status: "scheduled", review_hold: true }]])("offers nothing on a bill that %s", async (_, extra) => {
      rows = [{ ...baseInvoice, ...extra }];
      render(<MemoryRouter initialEntries={[THEIRS]}><AdminInvoicesPage /></MemoryRouter>);
      fireEvent.click(await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ }));
      expect(await screen.findByRole("link", { name: "Customer" })).toBeInTheDocument();
      expect(screen.queryByRole("group", { name: "Invoice actions" })).not.toBeInTheDocument();
    });

    it("records cash or a check for the whole balance the box showed", async () => {
      await expandInvoice({ credit_applied: 20 }, THEIRS);
      fireEvent.click(screen.getByRole("button", { name: "Payment", exact: true }));
      fireEvent.click(screen.getByRole("button", { name: "Add payment", exact: true }));
      const box = await screen.findByRole("dialog", { name: "Add payment" });
      expect([...within(box).getByRole("group", { name: "Payment method" }).children].map((node) => node.textContent)).toEqual(["Cash", "Check"]);
      fireEvent.click(await within(box).findByRole("button", { name: "Record payment" }));
      await waitFor(() => expect(calls()).toContain(`/api/admin/invoices/${baseInvoice.id}/record-payment`));
      const [, { body }] = fetch.mock.calls.find(([url]) => String(url).endsWith("/record-payment"));
      expect(JSON.parse(body)).toMatchObject({ method: "cash", totalSeen: 100 });
    });

    it("pays a bill with the customer's credit, without the office's setup fee switch", async () => {
      const real = fetch.getMockImplementation();
      fetch.mockImplementation(async (input, options) => (String(input).includes(`/admin/customers/${customer.id}/credits`) ? response({ balance: 200, ledger: [] }) : real(input, options)));
      await expandInvoice({ customer_id: customer.id }, THEIRS);
      fireEvent.click(screen.getByRole("button", { name: "Payment", exact: true }));
      fireEvent.click(screen.getByRole("button", { name: "Apply credit", exact: true }));
      const box = await screen.findByRole("dialog", { name: "Apply account credit" });
      await within(box).findByText("$200.00");
      expect(within(box).queryByText(/setup fee/i)).not.toBeInTheDocument();
      fireEvent.click(within(box).getByRole("button", { name: "Apply & mark prepaid" }));
      await waitFor(() => expect(calls()).toContain(`/api/admin/invoices/${baseInvoice.id}/apply-credit`));
      expect(calls().filter((path) => /credit-context/.test(path))).toEqual([]);
    });

    it("sets up a payment plan", async () => {
      await expandInvoice({}, THEIRS);
      fireEvent.click(screen.getByRole("button", { name: "Payment", exact: true }));
      fireEvent.click(screen.getByRole("button", { name: "Payment plan", exact: true }));
      expect(await screen.findByRole("button", { name: "Create & email plan" })).toBeEnabled();
    });

    it.each([["active", ["Pause"]], ["paused", ["Resume"]], ["stopped", []]])("reminders that are %s offer %j", async (status, offers) => {
      const real = fetch.getMockImplementation();
      fetch.mockImplementation(async (input, options) => (String(input).endsWith("/followup") ? response({ sequence: { status, step_index: 0, touches_sent: 1 }, steps: [{ label: "Day 7" }] }) : real(input, options)));
      await expandInvoice({}, THEIRS);
      await screen.findByText(/Reminders sent:/);
      expect(words().filter((name) => /^(Pause|Resume|Stop|Send next now|Send now)$/.test(name))).toEqual(offers);
    });

    it.each([[true], [undefined]])("offers Edit only when the server says the bill can be edited: %s", async (canEdit) => {
      await expandInvoice({ can_edit: canEdit }, THEIRS);
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
      expect(Boolean(within(screen.getByRole("dialog", { name: "More" })).queryByRole("button", { name: "Edit" }))).toBe(Boolean(canEdit));
    });

    it("starts a new invoice for the customer on the page, who cannot be changed, without AI writing or a review request", async () => {
      answerForm();
      rows = [baseInvoice];
      render(<MemoryRouter initialEntries={[THEIRS]}><AdminInvoicesPage /></MemoryRouter>);
      fireEvent.click(await screen.findByRole("button", { name: "Invoice", exact: true }));
      await waitFor(() => expect(document.querySelector("[data-workspace='New invoice']")).not.toBeNull());
      expect(screen.getAllByText(/Avery Example/).length).toBeGreaterThan(0);
      expect(screen.queryAllByRole("button", { name: /^Change$|with AI/ })).toEqual([]);
      expect(document.body).not.toHaveTextContent(/review request/i);
      fireEvent.focus(screen.getByLabelText("Service"));
      fireEvent.change(screen.getByLabelText("Service"), { target: { value: "mosquito" } });
      const treatment = await screen.findByRole("button", { name: /Mosquito treatment/ }, { timeout: 3000 });
      expect(screen.queryByText(/Mosquito (retired|fallback)/)).toBeNull();
      fireEvent.click(treatment);
      expect(screen.getByLabelText("Price ($)")).toHaveValue(45);
      expect(calls().filter((path) => /customers\/search|\/ai$|admin\/services/.test(path))).toEqual([]);
    });

    it.each([[false, 1], [true, 0]])("an edit says what the form was opened on; with a note that is not theirs (%s) there is no Notes box", async (locked, boxes) => {
      await expandInvoice({ can_edit: true, updated_at: "v1", notes_locked: locked, line_items: [{ client_id: "a", description: "Ant treatment", quantity: 1, unit_price: 45 }] }, THEIRS);
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "More" })).getByRole("button", { name: "Edit" }));
      fireEvent.click((await screen.findAllByRole("button", { name: /^Save/ }))[0]);
      expect(screen.queryAllByLabelText("Notes (optional)")).toHaveLength(boxes);
      const saved = () => fetch.mock.calls.find(([, options]) => options?.method === "PUT");
      await waitFor(() => expect(saved()).toBeTruthy());
      expect(JSON.parse(saved()[1].body)).toMatchObject({ edit_version: "v1" });
    });

    it("says at once that a bill for a home off the route is the office's to edit", async () => {
      const real = fetch.getMockImplementation();
      fetch.mockImplementation(async (input, options) => (String(input).endsWith("/properties") ? response({ properties: [{ id: "main", is_primary: true }] }) : real(input, options)));
      await expandInvoice({ can_edit: true, line_items: [{ client_id: "a", description: "Ant treatment", quantity: 1, unit_price: 45, property_id: "other" }] }, THEIRS);
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "More" })).getByRole("button", { name: "Edit" }));
      expect((await screen.findAllByText(/charges for a home off your route/)).length).toBeGreaterThan(0);
    });

    it("starts over on another customer, with nothing of the last one open", async () => {
      rows = [baseInvoice];
      render(<MemoryRouter initialEntries={[THEIRS]}><Link to="/admin/invoices?customerId=someone-else">Next customer</Link><AdminInvoicesPage /></MemoryRouter>);
      fireEvent.click(await screen.findByRole("button", { name: /Avery Example.*WPC-QA-001/ }));
      await screen.findByRole("group", { name: "Invoice actions" });
      const answer = fetch.getMockImplementation();
      fetch.mockImplementation((url, ...rest) => (/customerId=someone-else/.test(String(url)) ? new Promise(() => {}) : answer(url, ...rest)));
      fireEvent.click(screen.getByText("Next customer"));
      await waitFor(() => expect(screen.queryByText(/WPC-QA-001/)).not.toBeInTheDocument());
    });

    it("asks before another customer's page closes an invoice that is not saved", async () => {
      const asked = vi.spyOn(window, "confirm").mockReturnValue(false);
      window.history.replaceState(null, "", THEIRS);
      answerForm();
      try {
        render(<BrowserRouter><Link to="/admin/invoices?customerId=someone-else">Next customer</Link><Link to={`${THEIRS}&from=bell`}>Same customer</Link><AdminInvoicesPage /></BrowserRouter>);
        fireEvent.click(await screen.findByRole("button", { name: "Invoice" }));
        fireEvent.change(await screen.findByLabelText("Service"), { target: { value: "Ant treatment" } });
        // The form counts as unsaved work once it has loaded.
        await waitFor(() => expect(fireEvent(window, new Event("beforeunload", { cancelable: true }))).toBe(false));
        fireEvent.click(screen.getByText("Same customer"));
        expect(asked).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText("Next customer"));
        expect(asked).toHaveBeenCalledTimes(1);
        expect(window.location.search).toMatch(/from=bell/);
        expect(screen.getByLabelText("Service")).toHaveValue("Ant treatment");
      } finally {
        window.history.replaceState(null, "", "/");
        asked.mockRestore();
      }
    });

    it("needs a customer: without one it opens Customers", async () => {
      render(<MemoryRouter initialEntries={["/admin/invoices"]}><Routes><Route path="/admin/invoices" element={<AdminInvoicesPage />} /><Route path="/admin/customers" element={<p>Customers page</p>} /></Routes></MemoryRouter>);
      expect(await screen.findByText("Customers page")).toBeInTheDocument();
    });
  });

  it("gives focus back to the button after a dialog opened from its list closes", async () => {
    await expandInvoice({});
    const trigger = screen.getByRole("button", { name: "Payment", exact: true });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Add payment", exact: true }));
    await screen.findByRole("dialog", { name: "Add payment" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });
});
