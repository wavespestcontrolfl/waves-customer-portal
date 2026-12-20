// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import BillingRecoveryPage, { formatMoney, daysSince, formatDateOnly, formatETDate, completionDeepLink } from "./BillingRecoveryPage";
import { FREE_REASONS } from "./billing-recovery/VisitDialogs";

const visit = { scheduled_service_id: "visit-1", customer: "Queue Customer", service_type: "Pest control", completed_at: "2026-10-20T14:00:00Z", price: 129, billable: true };
const payloads = {
  leaks: { summary: { leak_dollars: 129, leak_visits: 1, leak_customers: 1, review_dollars: 95, review_visits: 1 }, leaks: [visit], needs_review: [{ ...visit, scheduled_service_id: "visit-2", customer: "Review Customer", monthly_rate: 95 }] },
  aging: { total_outstanding: 80, total_overdue: 80, invoice_count: 1, aging: { current: 0, days_30: 80, days_60: 0, days_90_plus: 0 }, top_balances: [{ invoice_id: "invoice-1", customer: "AR Customer", status: "overdue", due_date: "2026-10-01", amount: 80 }] },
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

function renderPage(path = "/admin/billing-recovery") {
  return render(<MemoryRouter initialEntries={[path]}><BillingRecoveryPage /></MemoryRouter>);
}

function mockReads({ failLeaksOnce = false, failDrafts = false, draftsPayload = payloads.drafts, review, bill = { ok: true } } = {}) {
  let leakCalls = 0;
  const fetchMock = vi.fn(async (input, options = {}) => {
    const url = String(input);
    if (url.includes("/leaks?")) {
      leakCalls += 1;
      if (failLeaksOnce && leakCalls === 1) return response({ error: "Failed to load uninvoiced visits" }, false);
      return response(review ? { ...payloads.leaks, needs_review: review } : payloads.leaks);
    }
    if (url.endsWith("/aging")) return response(payloads.aging);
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

  it("daysSince returns null for bad input and a non-negative integer otherwise", () => {
    expect(daysSince(null)).toBeNull();
    expect(daysSince("not-a-date")).toBeNull();
    const d = daysSince(new Date(Date.now() - 3 * 86400000).toISOString());
    expect(d).toBeGreaterThanOrEqual(2);
    expect(d).toBeLessThanOrEqual(4);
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
    expect(await screen.findByText("Visit marked intentionally free. No invoice was created.")).toBeInTheDocument();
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
  };

  it.each([
    ["prepay_bill", { prepay_invoice_number: "WPC-TEST-0700" }, "a draft would bill it a second time. Cancel and use Billed elsewhere. Create a draft only if that prepay bill is wrong."],
    ["prepay_not_covering", { prepaid: 129 }, "does not cover it. Check that payment, and confirm the customer has not already paid for this visit."],
    ["per_application", { billing_mode: "per_application", monthly_rate: 55 }, "Confirm completion billing really did miss this visit."],
    ["monthly", { monthly_rate: 55 }, "Has a monthly rate ($55.00)."],
    ["service_type", { service_type: "WDO Inspection" }, "Confirm this one should be billed."],
  ])("states the real reason (%s) and drafts only after a yes", async (reason, extra, words) => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const fetchMock = mockReads({ review: [reviewVisit({ review_reasons: [reason], ...extra })] });
    renderPage();
    await tapReview();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(words));
    if (reason !== "monthly") expect(confirm).not.toHaveBeenCalledWith(expect.stringContaining("Has a monthly rate"));
    expect(posts(fetchMock)).toHaveLength(0);
    confirm.mockReturnValue(true);
    await tapReview();
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(posts(fetchMock)[0]).toEqual(["/api/admin/billing-recovery/visit-2/bill", expect.objectContaining({ body: "{}" })]);
    expect(await screen.findByText("Draft invoice created. Review and send it from Invoices.")).toBeInTheDocument();
  });

  it.each([["no reasons", undefined], ["a reason this page does not know", ["new_reason"]]])("still asks staff to check first when a review row has %s", async (_case, review_reasons) => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const fetchMock = mockReads({ review: [reviewVisit({ review_reasons })] });
    renderPage();
    await tapReview();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Confirm that no other bill, plan or payment already covers it."));
    expect(posts(fetchMock)).toHaveLength(0);
  });

  const statusOnly = { leak_kind: "completed_no_service_record", billable: false };
  const prepayBill = { prepay_invoice_number: "WPC-TEST-0700" };
  it.each([
    ["a finished visit", {}, ["Create draft", "Billed elsewhere", "Mark free"]],
    ["a status-only visit", statusOnly, ["Open completion", "Mark free"]],
    ["a visit on a prepay bill", { ...prepayBill, review_reasons: ["prepay_bill"] }, ["Create draft", "Billed elsewhere", "Mark free"]],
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
    expect(row.queryAllByText(/is already paid/).map((hint) => hint.textContent))
      .toEqual(extra.prepaid ? ["$50.00 of this visit is already paid — check that its invoice takes it off"] : []);
    // a note tells staff to do only what the row offers
    const billIt = steps[0] === "Create draft" && !extra.prepay_invoice_number ? " — bill this visit or mark it free" : "";
    expect(row.getByText(/^Marked as billed on/).textContent).toBe(`Marked as billed on WPC-TEST-0601, which is now void${billIt}`);
    const recordIt = steps.includes("Billed elsewhere") ? "mark it billed elsewhere on that bill, " : "";
    expect(row.queryAllByText(/^Prepay bill/).map((hint) => hint.textContent))
      .toEqual(extra.prepay_invoice_number ? [`Prepay bill WPC-TEST-0700 covers this visit — ${recordIt}do not bill it again`] : []);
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
      return String(url).includes("/leaks?days=30") ? response({ ...payloads.leaks, leaks: [], needs_review: [] }) : answer(url, options);
    });
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    fireEvent.change(screen.getByRole("combobox", { name: "Visit window" }), { target: { value: "30" } });
    expect(await screen.findByText("No uninvoiced visits in this window.")).toBeInTheDocument();
    await act(async () => { refused.resolve(response({ error: "Visit is already invoiced." }, false)); await refused.promise; });
    expect(await screen.findByRole("alert")).toHaveTextContent("Queue Customer: Visit is already invoiced.");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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
    const statuses = { sent: "Sent", viewed: "Viewed", overdue: "Overdue", processing: "Payment processing" };
    fetchMock.mockImplementation(async (url, options) => (String(url).endsWith("/aging")
      ? response({ ...payloads.aging, top_balances: Object.keys(statuses).map((status) => (
        { invoice_id: `invoice-${status}`, customer: `Customer ${status}`, status, due_date: "2026-01-05", amount: 80 }
      )) })
      : answer(url, options)));
    renderPage();
    expect(await screen.findByRole("link", { name: "Customer sent" })).toBeInTheDocument();
    for (const [status, words] of Object.entries(statuses)) {
      const bill = screen.getByRole("link", { name: `Customer ${status}` });
      expect(bill).toHaveAttribute("href", `/admin/invoices?invoice=invoice-${status}`);
      expect(bill.nextSibling).toHaveTextContent(words);
    }
  });
});

describe("BillingRecoveryPage unsent drafts section", () => {
  it("lists unsent drafts with invoice links and the visit-marked-free tag", async () => {
    const fetchMock = mockReads();
    renderPage();
    expect(await screen.findByText("Unsent drafts")).toBeInTheDocument();
    expect(await screen.findByText("Review drafts in Invoices. If a visit is marked free, resolve the conflict before sending.")).toBeInTheDocument();
    expect(await screen.findByText("Draft Customer")).toBeInTheDocument();
    expect(screen.getByText("Second Draft")).toBeInTheDocument();
    expect(screen.getByText("2 drafts · $184.30")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "WPC-2026-0101" })).toHaveAttribute("href", "/admin/invoices?invoice=invoice-d1");
    expect(screen.getAllByText("visit marked free")).toHaveLength(1);
    expect(screen.queryByText("No unsent drafts older than 24 hours.")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/billing-recovery/unsent-drafts?days=90", expect.anything());
  });

  it("labels recurring revenue and each account rate as monthly", async () => {
    mockReads();
    renderPage();
    expect(await screen.findByText("Monthly revenue at risk")).toBeInTheDocument();
    expect(await screen.findByText("$95.00/mo · 1 account")).toBeInTheDocument();
    expect(screen.getByText("$95.00/mo")).toBeInTheDocument();
  });

  it("shows the empty line when there are no unsent drafts", async () => {
    mockReads({ draftsPayload: { window_days: 90, summary: { count: 0, total: 0 }, drafts: [] } });
    renderPage();
    expect(await screen.findByText("No unsent drafts older than 24 hours.")).toBeInTheDocument();
  });

  it("keeps the visit queues when the drafts read fails and retries only the drafts", async () => {
    const fetchMock = mockReads({ failDrafts: true });
    renderPage();
    expect(await screen.findByText("Queue Customer")).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("Unsent drafts couldn't be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/unsent-drafts?")).length).toBe(2));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/leaks?"))).toHaveLength(1);
  });
});

describe("BillingRecoveryPage section reads", () => {
  it("keeps healthy sections visible and retries only a failed source", async () => {
    const fetchMock = mockReads({ failLeaksOnce: true });
    renderPage();
    expect(await screen.findByText("AR Customer")).toBeInTheDocument();
    expect(await screen.findByText("Risk Account")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Visits couldn't be loaded.");
    expect(screen.queryByText("No uninvoiced visits in this window.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Queue Customer")).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/leaks?")).length).toBe(2));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/aging"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/at-risk-mrr"))).toHaveLength(1);
  });

  it("does not let a slow 90-day response replace the selected 30-day queue", async () => {
    const slow90 = deferred();
    vi.stubGlobal("fetch", vi.fn(async (input) => {
      const url = String(input);
      if (url.includes("/leaks?days=90")) return slow90.promise;
      if (url.includes("/leaks?days=30")) return response(leaksFor("Thirty Day Customer"));
      if (url.endsWith("/aging")) return response(payloads.aging);
      if (url.endsWith("/at-risk-mrr")) return response(payloads.risk);
      if (url.includes("/unsent-drafts?")) return response(payloads.drafts);
      throw new Error(`Unexpected fetch: ${url}`);
    }));
    renderPage();
    fireEvent.change(screen.getByRole("combobox", { name: "Visit window" }), { target: { value: "30" } });
    expect(await screen.findByText("Thirty Day Customer")).toBeInTheDocument();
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
    expect(screen.getByText("Draft invoice created. Review and send it from Invoices.")).toBeInTheDocument();
    expect(screen.getByText("Queue Customer")).toBeInTheDocument();
    const rowActions = () => screen.getAllByRole("button", { name: /^(Create draft|Billed elsewhere|Mark free)$/ });
    rowActions().forEach((button) => expect(button).toBeDisabled());
    // The total still counts the visit just billed, so it is not stated as fact.
    const uninvoicedTile = within(screen.getByText("Uninvoiced").parentElement);
    expect(uninvoicedTile.queryByText(/\$/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(leakCalls).toBe(3));
    rowActions().forEach((button) => expect(button).toBeDisabled());
    await act(async () => { retry.resolve(response(payloads.leaks)); await retry.promise; });
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    await waitFor(() => rowActions().forEach((button) => expect(button).toBeEnabled()));
    expect(uninvoicedTile.getByText(/\$/)).toBeInTheDocument();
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
    renderPage();
    expect(await screen.findByText("No unsent drafts older than 24 hours.")).toBeInTheDocument();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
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
    const totals = ["2 drafts · $184.30", "$95.00/mo · 1 account"];
    for (const total of totals) expect(await screen.findByText(total)).toBeInTheDocument();
    const lateBucket = within(screen.getByText("1–30 days").parentElement);
    expect(lateBucket.getByText("$80.00")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Create draft" })[0]);
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(4));
    for (const total of [...totals, "1 visit"]) expect(screen.queryByText(total)).not.toBeInTheDocument();
    expect(lateBucket.getByText("—")).toBeInTheDocument();
    for (const name of ["Queue Customer", "Review Customer", "Draft Customer", "AR Customer", "Risk Account"]) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }
  });

  it("announces a successful bill and refreshes every billing recovery source", async () => {
    const fetchMock = mockReads();
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    expect(await screen.findByText("Draft invoice created. Review and send it from Invoices.")).toBeInTheDocument();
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
        return response(leaksFor(url.includes("days=30") ? "Thirty Day Customer" : "Ninety Day Customer"));
      }
      if (url.endsWith("/aging")) return response(payloads.aging);
      if (url.endsWith("/at-risk-mrr")) return response(payloads.risk);
      if (url.includes("/unsent-drafts?")) return response(payloads.drafts);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create draft" }))[0]);
    fireEvent.change(screen.getByRole("combobox", { name: "Visit window" }), { target: { value: "30" } });
    expect(await screen.findByText("Thirty Day Customer")).toBeInTheDocument();
    pendingPost.resolve(response({ ok: true }));
    expect(await screen.findByText("Draft invoice created. Review and send it from Invoices.")).toBeInTheDocument();
    await waitFor(() => expect(leakUrls).toHaveLength(3));
    expect(leakUrls.map((url) => new URL(url, "http://local").searchParams.get("days"))).toEqual(["90", "30", "30"]);
    // The window covers visits and drafts only; the other two read on open and after the action.
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/aging"))).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/at-risk-mrr"))).toHaveLength(2);
  });
});
