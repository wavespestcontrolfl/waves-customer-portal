// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import BillingRecoveryPage, { formatMoney, formatDateOnly, formatETDate, completionDeepLink } from "./BillingRecoveryPage";
import { FREE_REASONS } from "./billing-recovery/VisitDialogs";

const visit = { scheduled_service_id: "visit-1", customer: "Queue Customer", service_type: "Pest control", completed_at: "2026-10-20T14:00:00Z", price: 129, billable: true };
const payloads = {
  leaks: { summary: { leak_dollars: 129, leak_visits: 1, leak_customers: 1, review_dollars: 95, review_visits: 1 }, leaks: [visit], needs_review: [{ ...visit, scheduled_service_id: "visit-2", customer: "Review Customer", monthly_rate: 95 }] },
  aging: { total_outstanding: 80, total_overdue: 80, invoice_count: 1, aging: { current: 0, days_30: 80, days_60: 0, days_90: 0, over_90: 0 }, top_balances: [{ invoice_id: "invoice-1", invoice_number: "WPC-2026-0201", customer: "AR Customer", status: "overdue", days_past_due: 3, due_date: "2026-10-01", amount: 80 }] },
  drafts: { window_days: 90, summary: { count: 2, total: 184.3 }, drafts: [
    { invoice_id: "invoice-d1", invoice_number: "WPC-2026-0101", total: 129, customer_id: "customer-d1", first_name: "Draft", last_name: "Customer", scheduled_date: "2026-10-20", completed_at: "2026-10-20T14:00:00Z", service_type: "Lawn care", visit_marked_free: true },
    { invoice_id: "invoice-d2", invoice_number: "WPC-2026-0102", total: 55.3, customer_id: "customer-d2", first_name: "Second", last_name: "Draft", scheduled_date: "2026-10-22", completed_at: "2026-10-22T14:00:00Z", service_type: "Pest control", visit_marked_free: false },
  ] },
  risk: { atRisk: 95, count: 1, accounts: [{ id: "customer-1", firstName: "Risk", lastName: "Account", monthlyRate: 95, causes: ["overdue"] }] },
};

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body, clone() { return response(body, ok); } };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function leaksFor(customer) {
  return { ...payloads.leaks, leaks: [{ ...visit, customer }], needs_review: [] };
}

function Address() {
  const { search } = useLocation();
  return <output data-testid="address">{search}</output>;
}

function renderPage(tab) {
  const path = `/admin/billing-recovery${tab ? `?tab=${tab}` : ""}`;
  return render(<MemoryRouter initialEntries={[path]}><BillingRecoveryPage /><Address /></MemoryRouter>);
}

const tabs = () => within(screen.getByRole("navigation", { name: "Recovery section" }));
const openTab = (name) => fireEvent.click(tabs().getByRole("button", { name: new RegExp(`^${name}`) }));
const tabNames = () => tabs().getAllByRole("button").map((button) => button.textContent);
const search = (value) => fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value } });

function mockReads({ failLeaksOnce = false, failDrafts = false, draftsPayload = payloads.drafts, leaks = payloads.leaks, aging = payloads.aging, review, bill = { ok: true } } = {}) {
  let leakCalls = 0;
  const fetchMock = vi.fn(async (input, options = {}) => {
    const url = String(input);
    if (url.includes("/leaks?")) {
      leakCalls += 1;
      if (failLeaksOnce && leakCalls === 1) return response({ error: "Failed to load uninvoiced visits" }, false);
      return response(review ? { ...leaks, needs_review: review } : leaks);
    }
    if (url.endsWith("/aging")) return response(aging);
    if (url.endsWith("/at-risk-mrr")) return response(payloads.risk);
    if (url.endsWith("/bill")) return response(bill, !bill.error);
    if (options.method === "POST") return response({ ok: true });
    if (url.includes("/unsent-drafts?")) {
      if (failDrafts) return response({ error: "Failed to load unsent draft invoices" }, false);
      return response(draftsPayload);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("BillingRecoveryPage helpers", () => {
  it("formats money with USD + thousands separators", () => {
    expect(formatMoney(3473.85)).toBe("$3,473.85");
    expect(formatMoney(0)).toBe("$0.00");
    expect(formatMoney(null)).toBe("$0.00");
    expect(formatMoney(undefined)).toBe("$0.00");
    expect(formatMoney("129")).toBe("$129.00");
  });

  it("formatDateOnly renders date-only fields without UTC drift", () => {
    expect(formatDateOnly("2026-06-19")).toBe("6/19/2026");
    expect(formatDateOnly("2026-06-19T00:00:00Z")).toBe("6/19/2026");
    expect(formatDateOnly(null)).toBe("—");
    expect(formatDateOnly("garbage")).toBe("garbage");
  });

  it("formatETDate renders timestamps in ET and handles bad input", () => {
    expect(formatETDate(null)).toBe("—");
    expect(formatETDate("garbage")).toBe("—");
    expect(formatETDate("2026-06-18T12:00:00Z")).toMatch(/^\d{1,2}\/\d{1,2}\/\d{4}$/);
  });

  it("free reasons cover the Adam-locked no-cost taxonomy", () => {
    expect(FREE_REASONS).toContain("In-window rodent trap check");
    expect(FREE_REASONS).toContain("Appointment service (no-cost)");
    expect(FREE_REASONS).toContain("Warranty callback / re-treat");
    expect(FREE_REASONS.length).toBeGreaterThanOrEqual(5);
  });
});

describe("completionDeepLink (status-only completions)", () => {
  it("builds the dispatch ?completeService= deep link with the visit's day", () => {
    expect(completionDeepLink({ scheduled_service_id: "ss-9", scheduled_date: "2026-06-17" }))
      .toBe("/admin/dispatch?tab=schedule&date=2026-06-17&completeService=ss-9");
  });
  it("omits a malformed date and returns null without a visit id", () => {
    expect(completionDeepLink({ scheduled_service_id: "ss-9", scheduled_date: "garbage" }))
      .toBe("/admin/dispatch?tab=schedule&completeService=ss-9");
    expect(completionDeepLink({})).toBeNull();
  });
});

describe("BillingRecoveryPage tabs and search", () => {
  it("opens the tab in the link, falls back to Visits, and keeps the link in step", async () => {
    mockReads();
    renderPage("at-risk");
    expect(await screen.findByText("Risk Account")).toBeInTheDocument();
    expect(screen.queryByText("Queue Customer")).not.toBeInTheDocument();
    openTab("Drafts");
    expect(screen.getByTestId("address")).toHaveTextContent("?tab=drafts");
    openTab("Visits");
    expect(screen.getByTestId("address")).toBeEmptyDOMElement();
    cleanup();
    renderPage("nonsense");
    expect(await screen.findByText("Queue Customer")).toBeInTheDocument();
    expect(tabs().getByRole("button", { current: "page" })).toHaveTextContent("Visits 2");
  });

  it("searches every list at once by name, number, date, amount and status words", async () => {
    mockReads({ review: [{ ...visit, scheduled_service_id: "visit-2", customer: "Review Customer", prepaid: 50, review_reasons: ["partial_prepay", "service_type"] }] });
    renderPage();
    await waitFor(() => expect(tabNames()).toEqual(["Visits 2", "Drafts 2", "Unpaid 1", "Risk 1"]));
    expect(screen.getByRole("searchbox", { name: "Search" })).toHaveAttribute("placeholder", "Search");
    const expected = {
      "queue customer": [1, 0, 0, 0],
      "  10/20 ": [2, 1, 0, 0],
      "$129.00": [2, 1, 0, 0],
      "may be a free visit": [1, 0, 0, 0],
      "already paid": [1, 0, 0, 0],
      "wpc-2026-0102": [0, 1, 0, 0],
      "wpc-2026-0201": [0, 0, 1, 0],
      "marked free": [0, 1, 0, 0],
      "late": [0, 0, 1, 0],
      "overdue": [0, 0, 1, 1],
      "overdue invoice": [0, 0, 0, 1],
      "nobody": [0, 0, 0, 0],
    };
    for (const [words, [visits, drafts, unpaid, atRisk]] of Object.entries(expected)) {
      search(words);
      const name = (label, count) => (count ? `${label} ${count}` : label); // no row of zeros
      expect([words, ...tabNames()]).toEqual([words, name("Visits", visits), name("Drafts", drafts), name("Unpaid", unpaid), name("Risk", atRisk)]);
    }
    expect(screen.getByText("No match in the last 90 days.")).toBeInTheDocument();
    search("");
    expect(screen.getByText("Queue Customer")).toBeInTheDocument();
  });

  it("counts and totals the visits in a list's header, and the header follows the search", async () => {
    const rows = [["visit-1", "customer-1", "Queue Customer"], ["visit-3", "customer-1", "Queue Customer"], ["visit-4", "customer-4", "Fourth Customer"]];
    mockReads({ leaks: { ...payloads.leaks, needs_review: [], leaks: rows.map(([id, customer_id, customer]) => ({ ...visit, scheduled_service_id: id, customer_id, customer })) } });
    renderPage();
    expect(await screen.findByText("3 visits · $387.00")).toBeInTheDocument();
    search("queue");
    expect(screen.getByText("2 visits · $258.00")).toBeInTheDocument();
  });

  it("lists every unpaid bill, and counts and totals only the ones a search finds", async () => {
    const balances = [["invoice-1", "AR Customer", 80], ["invoice-2", "Other Customer", 40]];
    mockReads({ aging: { ...payloads.aging, invoice_count: 2, total_outstanding: 120, top_balances: balances.map(([invoice_id, customer, amount]) => ({ ...payloads.aging.top_balances[0], invoice_id, customer, amount })) } });
    renderPage("unpaid");
    expect(await screen.findByText("2 invoices · $120.00")).toBeInTheDocument();
    expect(tabNames()).toContain("Unpaid 2");
    expect(screen.getAllByText(/^WPC-2026-0201 · Due /)).toHaveLength(2);
    search("ar customer");
    expect(screen.getByText("1 invoice · $80.00")).toBeInTheDocument();
    expect(tabNames()).toContain("Unpaid 1");
  });

  it("shows older visits and drafts on request, and goes back to the last 90 days", async () => {
    const fetchMock = mockReads();
    renderPage();
    await screen.findByText("Queue Customer");
    const days = (path) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(path)).map((url) => new URL(url, "http://local").searchParams.get("days"));
    fireEvent.click(screen.getByRole("button", { name: "Load older visits" }));
    await waitFor(() => expect(days("/leaks?")).toEqual(["90", "365"]));
    expect(days("/unsent-drafts?")).toEqual(["90", "365"]);
    fireEvent.click(await screen.findByRole("button", { name: "Recent visits only" }));
    await waitFor(() => expect(days("/leaks?")).toEqual(["90", "365", "90"]));
    openTab("Unpaid");
    expect(screen.queryByRole("button", { name: /^Load older/ })).not.toBeInTheDocument();
  });
});

const posts = (fetchMock) => fetchMock.mock.calls.filter(([, options]) => options?.method === "POST");

describe("BillingRecoveryPage visit popups", () => {
  const openPopup = async (name) => {
    fireEvent.click((await screen.findAllByRole("button", { name }))[0]);
    return within(screen.getByRole("dialog"));
  };

  it.each([
    ["a preset reason", "Warranty callback / re-treat", "", "Warranty callback / re-treat"],
    ["a preset reason with a note", "Inspection (waived/credited)", " second look ", "Inspection (waived/credited) — second look"],
    ["Other with a note", "Other (see note)", " Owner approved ", "Owner approved"],
    ["Other with no note", "Other (see note)", "  ", "Other"],
  ])("records %s as the reason a visit is free", async (_case, reason, note, recorded) => {
    const fetchMock = mockReads();
    renderPage();
    const popup = await openPopup("Mark free");
    expect(popup.getByLabelText("Reason")).toHaveValue("Warranty callback / re-treat");
    fireEvent.change(popup.getByLabelText("Reason"), { target: { value: reason } });
    fireEvent.change(popup.getByLabelText("Optional note"), { target: { value: note } });
    fireEvent.click(popup.getByRole("button", { name: "Mark free" }));
    expect(await screen.findByText("Queue Customer marked free.")).toBeInTheDocument();
    expect(posts(fetchMock).map(([url, { body }]) => [url, JSON.parse(body)])).toEqual([["/api/admin/billing-recovery/visit-1/dismiss", { reason: recorded }]]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the popup open with what was typed when a save is refused, and saves once per answer", async () => {
    const refused = deferred();
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, options) => (String(url).endsWith("/dismiss") ? refused.promise : answer(url, options)));
    renderPage();
    const popup = await openPopup("Mark free");
    fireEvent.change(popup.getByLabelText("Optional note"), { target: { value: "second look" } });
    const save = popup.getByRole("button", { name: "Mark free" });
    act(() => { fireEvent.click(save); fireEvent.click(save); });
    expect(popup.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(popup.getByLabelText("Optional note")).toBeDisabled();
    await act(async () => { refused.resolve(response({ error: "Visit is already invoiced." }, false)); await refused.promise; });
    expect(await popup.findByText("Visit is already invoiced.")).toBeInTheDocument();
    expect(popup.getByLabelText("Optional note")).toHaveValue("second look");
    expect(save).toBeEnabled();
    expect(posts(fetchMock)).toHaveLength(1);
  });

  it("asks for the covering invoice's number before it saves", async () => {
    const fetchMock = mockReads();
    renderPage();
    const popup = await openPopup("Billed elsewhere");
    fireEvent.change(popup.getByLabelText("Invoice number"), { target: { value: "  " } });
    fireEvent.click(popup.getByRole("button", { name: "Save" }));
    expect(await popup.findByText("Enter the invoice number that bills this visit.")).toBeInTheDocument();
    expect(posts(fetchMock)).toHaveLength(0);
  });
});

describe("BillingRecoveryPage create draft step", () => {
  const reviewVisit = (extra) => ({ ...visit, scheduled_service_id: "visit-2", customer_id: "customer-2", customer: "Review Customer", ...extra });
  const tapReview = async () => {
    const table = await screen.findByRole("table", { name: "Needs review visits" });
    fireEvent.click(within(table).getByRole("button", { name: "Create draft" }));
    return screen.findByRole("dialog", { name: "Create a draft invoice?" });
  };

  it.each([
    ["prepay_bill", { prepay_invoice_number: "WPC-TEST-0700" }, "a draft would bill it a second time. Cancel and use Billed elsewhere. Create a draft only if that prepay bill is wrong."],
    ["prepay_not_covering", { prepaid: 129 }, "does not cover it. Check that payment, and confirm the customer has not already paid for this visit."],
    ["per_application", { billing_mode: "per_application", monthly_rate: 55 }, "Confirm completion billing really did miss this visit."],
    ["monthly", { monthly_rate: 55 }, "Has a monthly rate ($55.00)."],
    ["service_type", { service_type: "WDO Inspection" }, "Confirm this one should be billed."],
  ])("states the real reason (%s) and drafts only after a yes", async (reason, extra, words) => {
    const browserQuestion = vi.spyOn(window, "confirm");
    const fetchMock = mockReads({ review: [reviewVisit({ review_reasons: [reason], ...extra })] });
    renderPage();
    let dialog = await tapReview();
    expect(dialog).toHaveTextContent(words);
    if (reason !== "monthly") expect(dialog).not.toHaveTextContent("Has a monthly rate");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(posts(fetchMock)).toHaveLength(0);
    dialog = await tapReview();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create draft" }));
    expect(browserQuestion).not.toHaveBeenCalled();
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]).toEqual(["/api/admin/billing-recovery/visit-2/bill", expect.objectContaining({ body: "{}" })]);
    expect(await screen.findByText("Draft made for Review Customer, not sent yet.")).toBeInTheDocument();
  });

  it.each([["no reasons", undefined], ["a reason this page does not know", ["new_reason"]]])("still asks staff to check first when a review row has %s", async (_case, review_reasons) => {
    const fetchMock = mockReads({ review: [reviewVisit({ review_reasons })] });
    renderPage();
    const dialog = await tapReview();
    expect(dialog).toHaveTextContent("This visit needs review. Confirm that no other bill, plan or payment already covers it.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(posts(fetchMock)).toHaveLength(0);
  });

  const statusOnly = { leak_kind: "completed_no_service_record", billable: false };
  const prepayBill = { prepay_invoice_number: "WPC-TEST-0700" };
  it.each([
    ["a finished visit", {}, ["Create draft", "Billed elsewhere", "Mark free"]],
    ["a status-only visit", statusOnly, ["Open completion", "Mark free"]],
    ["a visit on a prepay bill", { ...prepayBill, review_reasons: ["prepay_bill"] }, ["Billed elsewhere", "Create draft", "Mark free"]],
    ["a status-only visit on a prepay bill", { ...statusOnly, ...prepayBill, review_reasons: ["prepay_bill"] }, ["Open completion", "Mark free"]],
    ["a failed check for another bill", { review_reasons: ["coverage_unchecked"] }, ["Check again", "Billed elsewhere", "Mark free"]],
    ["a failed check on a prepay bill", { ...prepayBill, review_reasons: ["prepay_bill", "coverage_unchecked"] }, ["Check again", "Billed elsewhere", "Mark free"]],
    ["a failed check on a status-only visit", { ...statusOnly, review_reasons: ["coverage_unchecked"] }, ["Check again", "Mark free"]],
    ["a part-paid visit", { prepaid: 50, review_reasons: ["partial_prepay"] }, ["Open invoices", "Billed elsewhere"]],
    ["a part-paid visit on a prepay bill", { ...prepayBill, prepaid: 50, review_reasons: ["prepay_bill", "partial_prepay"] }, ["Billed elsewhere"]],
    ["a part-paid status-only visit", { ...statusOnly, prepaid: 50, review_reasons: ["partial_prepay"] }, ["Open completion"]],
    ["a visit whose combined invoice needs review", { review_reasons: ["combined_invoice"] }, ["Open customer", "Billed elsewhere", "Mark free"]],
    ["a part-paid visit whose combined invoice needs review", { prepaid: 50, review_reasons: ["combined_invoice", "partial_prepay"] }, ["Open customer", "Billed elsewhere"]],
    ["a failed check beside a combined invoice to review", { review_reasons: ["combined_invoice", "coverage_unchecked"] }, ["Check again", "Billed elsewhere", "Mark free"]],
    ["a failed check on a part-paid visit", { prepaid: 50, review_reasons: ["coverage_unchecked", "partial_prepay"] }, ["Check again", "Billed elsewhere"]],
  ])("offers %s only the steps that fit it", async (_state, extra, steps) => {
    const voidCover = { billed_elsewhere_invoice_number: "WPC-TEST-0601", billed_elsewhere_invoice_status: "void" };
    mockReads({ review: [reviewVisit({ review_reasons: ["monthly"], ...voidCover, ...extra })] });
    renderPage();
    const row = within(await screen.findByRole("table", { name: "Needs review visits" }));
    expect([...row.queryAllByRole("link"), ...row.queryAllByRole("button")].map((step) => step.textContent)).toEqual(steps);
    // only the next step is yellow
    expect([...row.queryAllByRole("link"), ...row.queryAllByRole("button")].map((step) => step.classList.contains("ui-btn-primary")))
      .toEqual(steps.map((_step, i) => i === 0));
    expect(row.queryAllByText(/is already paid/).map((hint) => hint.textContent))
      .toEqual(extra.prepaid ? ["$50.00 is already paid. Check that the invoice takes it off."] : []);
    // a note tells staff to do only what the row offers
    const billIt = steps[0] === "Create draft" && !extra.prepay_invoice_number ? " Bill this visit or mark it free." : "";
    expect(row.getByText(/^Billed on/).textContent).toBe(`Billed on WPC-TEST-0601, which is now void.${billIt}`);
    const recordIt = steps.includes("Billed elsewhere") ? "Mark it billed elsewhere, do" : "Do";
    expect(row.queryAllByText(/^Prepay bill/).map((hint) => hint.textContent))
      .toEqual(extra.prepay_invoice_number ? [`Prepay bill WPC-TEST-0700 covers this visit. ${recordIt} not bill it again.`] : []);
    if (steps[0] === "Open invoices") expect(row.getByRole("link")).toHaveAttribute("href", "/admin/invoices?customerId=customer-2");
    if (steps[0] === "Open customer") expect(row.getByRole("link")).toHaveAttribute("href", "/admin/customers?customerId=customer-2");
  });

  it("checks for another bill again from the row, and offers the draft once the check works", async () => {
    const fetchMock = mockReads({ review: [reviewVisit({ review_reasons: ["coverage_unchecked"] })] });
    renderPage();
    const table = () => within(screen.getByRole("table", { name: "Needs review visits" }));
    expect(await screen.findByText("Check for another bill failed")).toBeInTheDocument();
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, options) => (String(url).includes("/leaks?")
      ? response({ ...payloads.leaks, leaks: [], needs_review: [reviewVisit({ review_reasons: ["monthly"], monthly_rate: 55 })] })
      : answer(url, options)));
    fireEvent.click(table().getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(table().getByRole("button", { name: "Create draft" })).toBeEnabled());
    expect(screen.queryByText("Check for another bill failed")).not.toBeInTheDocument();
    expect(posts(fetchMock)).toHaveLength(0);
  });

  it("keeps a refused draft's reason on screen, with the customer's name, even when its row is gone", async () => {
    const refused = deferred();
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).endsWith("/bill")) return refused.promise;
      return String(url).includes("/leaks?days=365") ? response({ ...payloads.leaks, leaks: [], needs_review: [] }) : answer(url, options);
    });
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Load older visits" }));
    expect(await screen.findByText("No uninvoiced visits in the last 365 days.")).toBeInTheDocument();
    await act(async () => { refused.resolve(response({ error: "Visit is already invoiced." }, false)); await refused.promise; });
    expect(await screen.findByRole("alert")).toHaveTextContent("Queue Customer: Visit is already invoiced.");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("takes a visit someone else already billed off the list when its draft is refused", async () => {
    const fetchMock = mockReads({ bill: { error: "An invoice already exists for this visit." } });
    const answer = fetchMock.getMockImplementation();
    let refused = false;
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).endsWith("/bill")) refused = true;
      return refused && String(url).includes("/leaks?") ? response({ ...payloads.leaks, leaks: [] }) : answer(url, options);
    });
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Queue Customer: An invoice already exists for this visit.");
    await waitFor(() => expect(screen.queryByText("Queue Customer")).not.toBeInTheDocument());
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("opens the draft it just made from the success message", async () => {
    mockReads({ bill: { ok: true, invoice: { id: "invoice-new" } } });
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    expect(await screen.findByRole("link", { name: "Open draft" })).toHaveAttribute("href", "/admin/invoices?invoice=invoice-new");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("link", { name: "Open draft" })).not.toBeInTheDocument();
  });
});

describe("BillingRecoveryPage invoice aging section", () => {
  it("says each open bill's status in words, and opens that bill", async () => {
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    const statuses = { sent: "Sent", viewed: "Viewed", overdue: "Overdue" };
    fetchMock.mockImplementation(async (url, options) => (String(url).endsWith("/aging")
      ? response({ ...payloads.aging, top_balances: Object.keys(statuses).map((status) => (
        { invoice_id: `invoice-${status}`, customer: `Customer ${status}`, status, due_date: "2026-01-05", amount: 80 }
      )) })
      : answer(url, options)));
    renderPage("unpaid");
    expect(await screen.findByRole("link", { name: /Customer sent/ })).toBeInTheDocument();
    for (const [status, words] of Object.entries(statuses)) {
      const bill = screen.getByRole("link", { name: new RegExp(`Customer ${status}`) });
      expect(bill).toHaveAttribute("href", `/admin/invoices?invoice=invoice-${status}`);
      expect(bill).toHaveTextContent(words);
    }
  });

  it("names the payer that owes a bill first, with the customer under it, and finds the bill by either name", async () => {
    mockReads({ aging: { ...payloads.aging, top_balances: [{ ...payloads.aging.top_balances[0], payer: "Synthetic Property Management" }] } });
    renderPage("unpaid");
    const bill = await screen.findByRole("link", { name: /Synthetic Property Management/ });
    expect(bill.querySelector(".money-row-label")).toHaveTextContent("Synthetic Property Management");
    expect(within(bill).getByText("AR Customer")).toBeInTheDocument();
    for (const words of ["property management", "ar customer"]) {
      search(words);
      expect(tabNames()).toContain("Unpaid 1");
    }
  });

  it.each([
    ["sent", 12, ["12 days late", "Sent"]],
    ["overdue", 1, ["1 day late"]],
    ["overdue", 0, ["Overdue"]], // a card dispute sets this before the due date passes
    ["viewed", -3, ["Viewed"]], // not due yet
  ])("tags a bill stored as %s and %s days past due", async (status, days_past_due, tags) => {
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (url, options) => (String(url).endsWith("/aging")
      ? response({ ...payloads.aging, top_balances: [{ invoice_id: "invoice-1", customer: "AR Customer", status, days_past_due, due_date: "2026-12-01", amount: 80 }] })
      : answer(url, options)));
    renderPage("unpaid");
    const bill = await screen.findByRole("link", { name: /AR Customer/ });
    expect([...bill.querySelectorAll("span.ui-tag")].map((tag) => tag.textContent)).toEqual(tags);
  });
});

describe("BillingRecoveryPage unsent drafts section", () => {
  it("lists unsent drafts as links to the invoice and warns on a visit marked free", async () => {
    const fetchMock = mockReads();
    renderPage("drafts");
    const draft = await screen.findByRole("link", { name: /Draft Customer/ });
    expect(draft).toHaveAttribute("href", "/admin/invoices?invoice=invoice-d1");
    expect(draft).toHaveTextContent("WPC-2026-0101");
    expect(screen.getByRole("link", { name: /Second Draft/ })).toBeInTheDocument();
    expect(screen.getByText("2 drafts · $184.30")).toBeInTheDocument();
    expect(screen.getAllByText("Visit marked free — resolve the conflict before sending")).toHaveLength(1);
    expect(screen.queryByText("No unsent drafts older than 24 hours.")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/billing-recovery/unsent-drafts?days=90", expect.anything());
  });

  it("labels recurring revenue and each account rate as monthly", async () => {
    mockReads();
    renderPage("at-risk");
    const account = await screen.findByRole("link", { name: /Risk Account/ });
    expect(account).toHaveAttribute("href", "/admin/customers?customerId=customer-1");
    expect(account).toHaveTextContent("$95.00/mo");
    expect(screen.getByText("1 account · $95.00/mo")).toBeInTheDocument();
  });

  it("shows the empty line when there are no unsent drafts", async () => {
    mockReads({ draftsPayload: { window_days: 90, summary: { count: 0, total: 0 }, drafts: [] } });
    renderPage("drafts");
    expect(await screen.findByText("No unsent drafts older than 24 hours.")).toBeInTheDocument();
  });

  it("keeps the visit queues when the drafts read fails and retries only the drafts", async () => {
    const fetchMock = mockReads({ failDrafts: true });
    renderPage();
    expect(await screen.findByText("Queue Customer")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    openTab("Drafts");
    expect(await screen.findByRole("alert")).toHaveTextContent("Unsent drafts couldn't be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/unsent-drafts?")).length).toBe(2));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/leaks?"))).toHaveLength(1);
  });
});

describe("BillingRecoveryPage section reads", () => {
  it("keeps the other tabs working when one read fails, states no count for it, and retries only that read", async () => {
    const fetchMock = mockReads({ failLeaksOnce: true });
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("Visits couldn't be loaded.");
    expect(screen.queryByText(/No uninvoiced visits/)).not.toBeInTheDocument();
    await waitFor(() => expect(tabNames()).toEqual(["Visits", "Drafts 2", "Unpaid 1", "Risk 1"]));
    openTab("Unpaid");
    expect(screen.getByText("AR Customer")).toBeInTheDocument();
    openTab("Risk");
    expect(screen.getByText("Risk Account")).toBeInTheDocument();
    openTab("Visits");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Queue Customer")).toBeInTheDocument();
    expect(tabNames()[0]).toBe("Visits 2");
    const reads = (path) => fetchMock.mock.calls.filter(([url]) => String(url).includes(path));
    expect([reads("/leaks?"), reads("/aging"), reads("/at-risk-mrr"), reads("/unsent-drafts?")].map((calls) => calls.length)).toEqual([2, 1, 1, 1]);
  });

  it("does not let a slow 90-day response replace the older visits", async () => {
    const slow90 = deferred();
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/leaks?days=90")) return slow90.promise;
      if (url.includes("/leaks?days=365")) return response(leaksFor("Older Customer"));
      if (url.endsWith("/aging")) return response(payloads.aging);
      if (url.endsWith("/at-risk-mrr")) return response(payloads.risk);
      if (url.includes("/unsent-drafts?")) return response(payloads.drafts);
      throw new Error(`Unexpected fetch: ${url}`);
    }));
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Load older visits" }));
    expect(await screen.findByText("Older Customer")).toBeInTheDocument();
    await act(async () => { slow90.resolve(response(leaksFor("Ninety Day Customer"))); await slow90.promise; });
    expect(screen.queryByText("Ninety Day Customer")).not.toBeInTheDocument();
  });

  it("keeps the rows on screen while the lists refresh after an action, with every action off until they are current", async () => {
    const refresh = deferred();
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    // Completing a status-only visit makes its invoice, and a part-paid one is billed by hand, so their links count as actions too.
    const statusOnly = { ...payloads.leaks.leaks[0], scheduled_service_id: "visit-status-only", customer: "Status Customer", leak_kind: "completed_no_service_record", billable: false };
    const partPaid = { ...payloads.leaks.needs_review[0], scheduled_service_id: "visit-part-paid", customer: "Part Paid Customer", review_reasons: ["partial_prepay"], prepaid: 50 };
    let leakCalls = 0;
    fetchMock.mockImplementation(async (url, options) => {
      if (!String(url).includes("/leaks?")) return answer(url, options);
      return ++leakCalls === 2 ? refresh.promise : response({ ...payloads.leaks, leaks: [...payloads.leaks.leaks, statusOnly], needs_review: [...payloads.leaks.needs_review, partPaid] });
    });
    renderPage();
    expect(await screen.findByRole("link", { name: "Open completion" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open invoices" })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Create draft" })[0]);
    await waitFor(() => expect(leakCalls).toBe(2));
    expect(screen.getByText("Queue Customer")).toBeInTheDocument();
    expect(screen.getByText("Review Customer")).toBeInTheDocument();
    for (const name of ["Create draft", "Billed elsewhere", "Mark free", "Open completion", "Open invoices"]) {
      for (const button of screen.getAllByRole("button", { name })) expect(button).toBeDisabled();
    }
    expect(screen.queryByRole("link", { name: /^Open (completion|invoices)$/ })).not.toBeInTheDocument();
    await act(async () => { refresh.resolve(response({ ...payloads.leaks, leaks: [] })); await refresh.promise; });
    await waitFor(() => expect(screen.queryByText("Queue Customer")).not.toBeInTheDocument());
    expect(screen.getByText("Review Customer")).toBeInTheDocument();
  });

  it("says the list may be out of date when the refresh after an action fails, and keeps billing off until it is read again", async () => {
    const retry = deferred();
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    let leakCalls = 0;
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).includes("/leaks?")) {
        leakCalls += 1;
        if (leakCalls === 2) return response({ error: "down" }, false);
        if (leakCalls === 3) return retry.promise;
      }
      return answer(url, options);
    });
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Visits couldn't be refreshed. This list may be out of date.");
    expect(screen.getByText("Draft made for Queue Customer, not sent yet.")).toBeInTheDocument();
    expect(screen.getByText("Queue Customer")).toBeInTheDocument();
    const rowActions = () => screen.getAllByRole("button", { name: /^(Create draft|Billed elsewhere|Mark free)$/ });
    rowActions().forEach((button) => expect(button).toBeDisabled());
    // The total still counts the visit just billed, so it is not stated as fact.
    expect(screen.queryByText("1 visit · $129.00")).not.toBeInTheDocument();
    expect(tabNames()[0]).toBe("Visits");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(leakCalls).toBe(3));
    rowActions().forEach((button) => expect(button).toBeDisabled());
    await act(async () => { retry.resolve(response(payloads.leaks)); await retry.promise; });
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    await waitFor(() => rowActions().forEach((button) => expect(button).toBeEnabled()));
    expect(screen.getAllByText("1 visit · $129.00")).toHaveLength(2);
    expect(tabNames()[0]).toBe("Visits 2");
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });

  it("does not claim there are no unsent drafts when the read after a new draft fails", async () => {
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    let draftCalls = 0;
    fetchMock.mockImplementation(async (url, options) => {
      if (String(url).includes("/unsent-drafts?")) {
        draftCalls += 1;
        return draftCalls === 1 ? response({ drafts: [], summary: { count: 0, total: 0 } }) : response({ error: "down" }, false);
      }
      return answer(url, options);
    });
    renderPage("drafts");
    expect(await screen.findByText("No unsent drafts older than 24 hours.")).toBeInTheDocument();
    openTab("Visits");
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    openTab("Drafts");
    expect(await screen.findByRole("alert")).toHaveTextContent("Unsent drafts couldn't be refreshed.");
    expect(screen.queryByText("No unsent drafts older than 24 hours.")).not.toBeInTheDocument();
  });

  it("keeps every row but states no section total when the whole refresh fails", async () => {
    const fetchMock = mockReads();
    const answer = fetchMock.getMockImplementation();
    let drafted = false;
    fetchMock.mockImplementation(async (url, options) => {
      if (options?.method === "POST") { drafted = true; return response({ ok: true }); }
      return drafted ? response({ error: "down" }, false) : answer(url, options);
    });
    renderPage();
    const views = [
      ["Visits", ["Queue Customer", "Review Customer"], "1 visit · $129.00"],
      ["Drafts", ["Draft Customer", "Second Draft"], "2 drafts · $184.30"],
      ["Unpaid", ["AR Customer"], "1 invoice · $80.00"],
      ["Risk", ["Risk Account"], "1 account · $95.00/mo"],
    ];
    const overdue = () => within(screen.getByText("Overdue total").parentElement);
    await screen.findByText("Queue Customer");
    await waitFor(() => expect(tabNames()).toEqual(["Visits 2", "Drafts 2", "Unpaid 1", "Risk 1"]));
    for (const [name, , total] of views) {
      openTab(name);
      expect(screen.getAllByText(total).length).toBeGreaterThan(0);
      if (name === "Unpaid") expect(overdue().getByText("$80.00")).toBeInTheDocument();
    }
    openTab("Visits");
    fireEvent.click(screen.getAllByRole("button", { name: "Create draft" })[0]);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    await waitFor(() => expect(tabNames()).toEqual(["Visits", "Drafts", "Unpaid", "Risk"]));
    for (const [name, rows, total] of views) {
      openTab(name);
      expect(screen.getByRole("alert")).toHaveTextContent("This list may be out of date.");
      expect(screen.queryByText(total)).not.toBeInTheDocument();
      if (name === "Unpaid") expect(overdue().getByText("—")).toBeInTheDocument();
      for (const row of rows) expect(screen.getByText(row)).toBeInTheDocument();
    }
  });

  it("announces a successful bill and refreshes every billing recovery source", async () => {
    const fetchMock = mockReads();
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    expect(await screen.findByText("Draft made for Queue Customer, not sent yet.")).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/leaks?")).length).toBe(2));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/billing-recovery/visit-1/bill",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/aging"))).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/at-risk-mrr"))).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/unsent-drafts?"))).toHaveLength(2);
  });

  it("refreshes unsent drafts immediately after Create draft, Mark free, and Billed elsewhere", async () => {
    // Create draft
    let fetchMock = mockReads();
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/unsent-drafts?")).length).toBe(2));

    // Mark free
    cleanup();
    fetchMock = mockReads();
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Mark free" }))[0]);
    const freeButtons = screen.getAllByRole("button", { name: "Mark free" });
    fireEvent.click(freeButtons[freeButtons.length - 1]);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/unsent-drafts?")).length).toBe(2));

    // Billed elsewhere
    cleanup();
    fetchMock = mockReads();
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Billed elsewhere" }))[0]);
    fireEvent.change(screen.getByPlaceholderText("WPC-2026-0000"), { target: { value: "WPC-2026-9999" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/unsent-drafts?")).length).toBe(2));
  });

  it("refreshes the current window after a pending action resolves", async () => {
    const pendingPost = deferred();
    const leakUrls = [];
    const fetchMock = vi.fn(async (input, options = {}) => {
      const url = String(input);
      if (options.method === "POST") return pendingPost.promise;
      if (url.includes("/leaks?")) {
        leakUrls.push(url);
        return response(leaksFor(url.includes("days=365") ? "Older Customer" : "Ninety Day Customer"));
      }
      if (url.endsWith("/aging")) return response(payloads.aging);
      if (url.endsWith("/at-risk-mrr")) return response(payloads.risk);
      if (url.includes("/unsent-drafts?")) return response(payloads.drafts);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Load older visits" }));
    expect(await screen.findByText("Older Customer")).toBeInTheDocument();
    pendingPost.resolve(response({ ok: true }));
    expect(await screen.findByText("Draft made for Ninety Day Customer, not sent yet.")).toBeInTheDocument();
    await waitFor(() => expect(leakUrls).toHaveLength(3));
    expect(leakUrls.map((url) => new URL(url, "http://local").searchParams.get("days"))).toEqual(["90", "365", "365"]);
    // The window covers visits and drafts only; the other two read on open and after the action.
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/aging"))).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/at-risk-mrr"))).toHaveLength(2);
  });
});
