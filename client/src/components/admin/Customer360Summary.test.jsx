// @vitest-environment jsdom
// The Summary: only what waits on someone, the next and last visit, and access. A technician sees no money, and is
// pointed to the visit card for gate codes.
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import Customer360Summary, { bookingUrl } from "./Customer360Summary";
import Customer360ProfileV2 from "./Customer360ProfileV2";

vi.mock("./AuthenticatedCallAudio", () => ({ default: () => null }));
vi.mock("./CustomerRequestsPanel", () => ({ default: () => null }));
vi.mock("./CallBridgeLink", () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock("../../pages/admin/SchedulePage", () => ({
  ZoneMarkingStep: () => null,
  StationMarkingStep: () => null,
}));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderSummary(props) {
  return render(
    <Customer360Summary
      isAdmin={false}
      customer={{ id: "customer-a", phone: "+19415550100" }}
      upcoming={[]}
      services={[]}
      comms={[]}
      commsLoading={false}
      commsError={null}
      balance={null}
      unread={0}
      alerts={[]}
      onMessage={vi.fn()}
      onTab={vi.fn()}
      onViewServices={vi.fn()}
      discounts={[]}
      referral={null}
      {...props}
    />, { wrapper: MemoryRouter },
  );
}

describe("Customer360Summary needs attention", () => {
  const inbound = { id: "m1", channel: "sms", direction: "inbound", body: "Gate is open", createdAt: "2026-11-03T15:00:00Z" };
  const clear = { complete: true, openBalance: 0, overdueCount: 0, overdueBalance: 0 };

  it("leaves only the balance when nothing waits, for the office and a technician", () => {
    renderSummary({ isAdmin: true, comms: [inbound], balance: clear });
    expect(screen.queryByRole("heading", { name: "Needs attention" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Balance" })).toBeInTheDocument();
    expect(screen.getByText("$0.00 owed")).toBeInTheDocument();
    cleanup();
    renderSummary({ comms: [inbound], balance: clear });
    expect(screen.getByRole("heading", { name: "Balance" })).toBeInTheDocument();
  });

  it("shows a technician the customer's own latest text, past our newer one, with Reply", () => {
    const onMessage = vi.fn();
    renderSummary({ unread: 1, onMessage, comms: [{ id: "m2", channel: "sms", direction: "outbound", body: "On our way" }, inbound] });
    expect(screen.getByText("Gate is open")).toBeInTheDocument();
    expect(screen.queryByText("On our way")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("previews the unread text, not a newer call or a text already read", () => {
    const call = { id: "c1", channel: "voice", direction: "inbound", aiSummary: "Asked about a bill" };
    const read = { ...inbound, id: "m0", body: "Thanks for coming", isRead: true };
    renderSummary({ unread: 1, comms: [call, read, inbound] });
    expect(screen.getByText("Gate is open")).toBeInTheDocument();
    expect(screen.queryByText("Asked about a bill")).not.toBeInTheDocument();
    cleanup();
    renderSummary({ unread: 1, comms: [call, read] });
    expect(screen.getByText("Open the conversation to read it.")).toBeInTheDocument();
  });

  it("says where to read a waiting text whose history failed to load", () => {
    renderSummary({ isAdmin: true, unread: 1, commsError: "Network error", balance: clear });
    expect(screen.getByText("Open the conversation to read it.")).toBeInTheDocument();
  });

  it("keeps money that is owed but not late yet", () => {
    renderSummary({ isAdmin: true, balance: { complete: true, openBalance: 80, overdueCount: 0, overdueBalance: 0 } });
    expect(screen.getByText("$80.00 owed")).not.toHaveClass("text-alert-fg");
    expect(screen.getByRole("button", { name: "Billing" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Needs attention" })).not.toBeInTheDocument();
  });

  it("says one amount when all of it is late", () => {
    renderSummary({ isAdmin: true, balance: { complete: true, openBalance: 129, overdueCount: 1, overdueBalance: 129 } });
    expect(screen.getByText("$129.00 overdue")).toHaveClass("text-alert-fg");
    expect(screen.getByRole("heading", { name: "Needs attention" })).toBeInTheDocument();
  });

  it("lists overdue money, a pause and account alerts for the office, and opens Billing", () => {
    const onTab = vi.fn();
    renderSummary({
      isAdmin: true, onTab, customer: { id: "customer-a", servicePausedAt: "2026-12-01" },
      balance: { complete: true, openBalance: 200, overdueCount: 1, overdueBalance: 145.5 },
      alerts: [{ alert: true, label: "$", text: "Open balance: $200.00" }, { alert: true, label: "CARD", text: "Card ending 4242 expiring 1/2027" }],
    });
    expect(screen.getByText("$145.50 overdue · $200.00 owed")).toBeInTheDocument();
    expect(screen.getByText("Billing is paused")).toBeInTheDocument();
    expect(screen.getByText("Card ending 4242 expiring 1/2027")).toBeInTheDocument();
    expect(screen.queryByText("Open balance: $200.00")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Billing" }));
    expect(onTab).toHaveBeenCalledWith("billing");
  });

  it.each([null, { complete: false, openBalance: 0 }, { complete: true }])("never calls an unverified balance zero (%j)", (balance) => {
    renderSummary({ isAdmin: true, balance });
    expect(screen.getByText("Balance unverified")).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
  });

  it("shows a technician what is overdue", () => {
    renderSummary({ balance: { complete: true, openBalance: 145.5, overdueCount: 1, overdueBalance: 145.5 } });
    expect(screen.getByText(/145\.50 overdue/)).toBeInTheDocument();
  });
});

describe("Customer360Summary order, last message and account", () => {
  const text = { id: "m1", channel: "sms", direction: "inbound", body: "Gate is open", createdAt: "2026-11-03T15:00:00Z" };
  const headings = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

  it("reads attention, next visit, access, message, then account, with no last visit until there is one", () => {
    renderSummary({
      isAdmin: true, comms: [text], alerts: [{ alert: false, text: "Ring first" }], customer: { id: "customer-a", phone: "+19415550100", referralCode: "AVERY1" },
      balance: { complete: true, openBalance: 5, overdueCount: 1, overdueBalance: 5 }, referral: { total_referrals: 2 },
      discounts: [{ discount_name: "Referral credit", discount_type: "percentage", discount_value: 10 }],
    });
    expect(headings()).toEqual(["Needs attention", "Next visit", "Access and notes", "Last message", "Account"]);
    expect(screen.getByText("Referral credit: 10%")).toBeInTheDocument();
    expect(screen.getByText("Referral code: AVERY1 · 2 referred")).toBeInTheDocument();
  });

  it("shows the last message once: here, or under Needs attention while it waits", () => {
    const onMessage = vi.fn();
    renderSummary({ comms: [text], onMessage });
    expect(screen.getByText("Gate is open")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }));
    expect(onMessage).toHaveBeenCalledTimes(1);
    cleanup();
    renderSummary({ comms: [text], unread: 1 });
    expect(screen.getAllByText("Gate is open")).toHaveLength(1);
    expect(headings()).not.toContain("Last message");
  });

  it("leaves out a message from before the last completed visit, and still opens the conversation", () => {
    const onMessage = vi.fn();
    const visit = (service_date, status) => ({ id: service_date, service_type: "Pest Control", service_date: `${service_date}T00:00:00.000Z`, status });
    renderSummary({ comms: [text], services: [visit("2026-12-03", "completed")], onMessage });
    expect(screen.queryByText("Gate is open")).not.toBeInTheDocument();
    expect(screen.getByText("None since the last visit.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }));
    expect(onMessage).toHaveBeenCalledTimes(1);
    cleanup();
    // The day of the visit counts, by the Eastern day: 9 PM on Nov 3 is already Nov 4 in UTC.
    renderSummary({ comms: [{ ...text, createdAt: "2026-11-04T02:00:00Z" }], services: [visit("2026-11-03", null)] });
    expect(screen.getByText("Gate is open")).toBeInTheDocument();
    cleanup();
    renderSummary({ comms: [{ ...text, createdAt: "2026-11-04T02:00:00Z" }], services: [visit("2026-11-04", null)] });
    expect(screen.queryByText("Gate is open")).not.toBeInTheDocument();
    cleanup();
    // A visit that was not completed is not the last visit.
    renderSummary({ comms: [text], services: [visit("2026-12-03", "incomplete"), visit("2026-10-01", "completed")] });
    expect(screen.getByText("Gate is open")).toBeInTheDocument();
  });

  it("says when the history failed to load, and leaves out what is not on file", () => {
    renderSummary({ commsError: "Network error" });
    expect(screen.getByText("Could not load.")).toBeInTheDocument();
    cleanup();
    renderSummary({ isAdmin: true, customer: { id: "customer-a", tier: "Gold", memberSince: "2024-03-05" }, referral: { total_referrals: 0 } });
    expect(headings()).toEqual(["Balance", "Next visit"]);
    expect(screen.queryByText(/Gold|Customer since/)).not.toBeInTheDocument();
  });
});

describe("Customer360Summary access notes", () => {
  it("points a technician to the visit card", () => {
    renderSummary({ isAdmin: false });
    expect(screen.getByText("Gate codes show on the visit card on service day.")).toBeInTheDocument();
  });

  it("is left out for the office when nothing is on file", () => {
    renderSummary({ isAdmin: true });
    expect(screen.queryByRole("heading", { name: "Access and notes" })).not.toBeInTheDocument();
  });
});

describe("Customer360Summary booked window display", () => {
  it("shows only the booked window even when planned_arrival_min is present", () => {
    renderSummary({
      isAdmin: true,
      upcoming: [{
        id: "svc-1",
        service_type: "Quarterly Pest Control Service",
        scheduled_date: "2026-12-05",
        window_start: "09:00:00",
        window_end: "10:00:00",
        planned_arrival_min: 9 * 60 + 50,
        technician_name: "Adam",
        status: "confirmed",
      }],
    });

    expect(screen.getByText(/December 5 · 9:00–10:00 AM/)).toBeInTheDocument();
    expect(screen.queryByText(/Planned ~9:50 AM/)).not.toBeInTheDocument();
  });

  it("shows the full booked window for multi-hour jobs when planned arrival is absent", () => {
    renderSummary({
      isAdmin: true,
      upcoming: [{
        id: "svc-2",
        service_type: "Bora-Care Wood Treatment Service",
        scheduled_date: "2026-12-19",
        window_start: "07:00:00",
        window_end: "10:00:00",
        technician_name: "Adam",
        status: "confirmed",
      }],
    });

    expect(screen.getByText(/December 19 · 7:00–10:00 AM/)).toBeInTheDocument();
  });
});

describe("Customer360Summary visits", () => {
  it.each([["confirmed", true, true], ["completed", true, false], ["confirmed", false, false]])(
    "links %s appointments directly, with a move link only for eligible admins (%s)", (status, isAdmin, move) => {
      renderSummary({ isAdmin, upcoming: [{ id: "visit-a", scheduled_date: "2026-12-20", status }] });
      const url = "/admin/dispatch?tab=schedule&date=2026-12-20&appointment=visit-a";
      expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", url);
      const link = screen.queryByRole("link", { name: "Move" });
      if (move) expect(link).toHaveAttribute("href", url + "&moveVisit=visit-a");
      else expect(link).toBeNull();
    },
  );
  it("offers a booking link with an explicit time choice", () => {
    expect(bookingUrl("account/a")).toBe("/admin/dispatch?tab=schedule&customer=account%2Fa&chooseTime=1");
  });

  it("opens the last visit's own report for the office", () => {
    renderSummary({ isAdmin: true, services: [{ id: "s1", service_type: "Lawn Care", service_date: "2026-11-10", report_view_token: "tok/1" }] });
    const report = screen.getByRole("link", { name: "Report" });
    expect(report).toHaveAttribute("href", "/report/tok%2F1");
    expect(report).toHaveAttribute("target", "_blank");
  });

  it("opens the service records from Last visit, and the other visits only when there are more", () => {
    const onViewServices = vi.fn();
    const visit = { id: "u1", service_type: "Quarterly Pest", scheduled_date: "2026-12-20", status: "pending" };
    renderSummary({ services: [{ id: "s1", service_type: "Lawn Care", service_date: "2026-11-10" }], upcoming: [visit], onViewServices });
    expect(screen.getByText("Unassigned · pending")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Visits" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    expect(onViewServices).toHaveBeenCalledTimes(1);
    cleanup();
    renderSummary({ upcoming: [visit, { ...visit, id: "u2" }], onViewServices });
    fireEvent.click(screen.getByRole("button", { name: "Visits" }));
    expect(onViewServices).toHaveBeenCalledTimes(2);
  });

  it("offers no visit buttons when there is no visit either way", () => {
    renderSummary();
    expect(screen.getByText("None booked.")).toBeInTheDocument();
    expect(screen.queryByText("Last visit")).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Billing"]);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

function jsonResponse(body, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function stubEmbeddedCustomerFetch() {
  vi.stubGlobal("fetch", vi.fn((url) => {
    const path = String(url).split("?")[0];
    if (path.endsWith("/customer-a")) {
      return jsonResponse({
        customer: {
          id: "customer-a",
          tier: "Gold",
          memberSince: "2024-03-05",
          firstName: "Avery",
          lastName: "Customer",
          phone: "+19415550100",
          address: { line1: "1 Main St", city: "Naples", state: "FL", zip: "34102" },
          active: true,
          billingMode: "per_application",
        },
        billingSummary: { complete: true, openBalance: 120, overdueCount: 1, overdueBalance: 120 },
        estimates: [{ id: "est-1", estimate_slug: "EST-100", service_interest: "Quarterly Pest", status: "sent" }],
        invoices: [{ id: "inv-1", invoice_number: "INV-100", amount_due: 120, amount_paid: 0, status: "sent", created_at: "2026-12-01T12:00:00Z" }],
        notificationPrefs: {},
        preferences: { special_instructions: "Please ring first." },
        healthScore: {},
        cards: [],
        paymentMethodConsents: [],
        contracts: [],
        photos: [],
        customerDiscounts: [],
        complianceRecords: [],
        nutrientLedger: {},
        services: [],
        payments: [],
        scheduled: [],
        upcomingScheduled: [],
        accountProperties: [],
        annualPrepayTerms: [],
      });
    }
    if (path.endsWith("/autopay-state")) return jsonResponse({ state: "none" });
    if (path.endsWith("/credits")) return jsonResponse({ balance: 0, ledger: [] });
    return jsonResponse({ comms: [], timeline: [], commitments: [], hasMore: false, has_more: false });
  }));
}

describe("Customer360ProfileV2 embedded summary to Billing", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("waves_admin_token", "test-token");
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
  });

  it("opens Billing at its tabs from an overdue balance", async ({ onTestFinished }) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
    stubEmbeddedCustomerFetch();
    const original = Element.prototype.scrollTo;
    onTestFinished(() => { Element.prototype.scrollTo = original; });
    Element.prototype.scrollTo = vi.fn();
    render(
      <MemoryRouter>
        <Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />
      </MemoryRouter>,
    );
    const billing = await screen.findByRole("button", { name: "Billing" });
    // The summary leaves these to one place each: the header, and the access notes.
    for (const once of ["Customer since Mar 2024", "Please ring first."]) expect(screen.getAllByText(once)).toHaveLength(1);
    fireEvent.click(billing);
    await waitFor(() => expect(Element.prototype.scrollTo).toHaveBeenCalled());
    expect(screen.getByRole("tab", { name: "Billing" })).toHaveAttribute("aria-selected", "true");
  });

  it("keeps a linked billing section below the sticky tabs", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(process.cwd(), "src/components/admin/customer360-workspace.css"), "utf8");
    document.head.appendChild(style);
    const rules = Array.from(style.sheet.cssRules);
    style.remove();
    for (const selector of [".c360-invoices-heading", ".c360-estimates"]) {
      const target = rules.findLast((rule) => rule.selectorText?.split(/,\s*/).includes(selector));
      expect(target.style.getPropertyValue("scroll-margin-top")).toContain("100px");
    }
  });
});
