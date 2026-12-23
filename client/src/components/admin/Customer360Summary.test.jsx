// @vitest-environment jsdom
// Latest communication card: a technician's thread loads from the SMS log (its own customers only), so the card
// shows the latest text like an admin's. Access notes: a technician is pointed to the visit card.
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

describe("Customer360Summary latest communication", () => {
  it("shows a non-admin the latest text, as the technician thread now loads", () => {
    renderSummary({
      isAdmin: false,
      comms: [{ id: "m1", channel: "sms", direction: "inbound", body: "Gate is open", createdAt: "2026-11-03T15:00:00Z" }],
    });

    expect(screen.queryByText("Message history requires admin access.")).not.toBeInTheDocument();
    expect(screen.getByText("Gate is open")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open conversation" })).toBeInTheDocument();
  });

  it("keeps the retry hint for an admin whose history failed to load", () => {
    renderSummary({ isAdmin: true, commsError: "Network error" });

    expect(
      screen.getByText("Communication history is unavailable. Open the conversation to retry."),
    ).toBeInTheDocument();
  });
});

describe("Customer360Summary access notes", () => {
  it("points a technician to the visit card instead of claiming no instructions exist", () => {
    renderSummary({ isAdmin: false });

    expect(screen.queryByText("No access instructions recorded.")).not.toBeInTheDocument();
    expect(screen.getByText(/show on the visit card on the day of service/)).toBeInTheDocument();
  });

  it("keeps the empty-state line for an admin", () => {
    renderSummary({ isAdmin: true });

    expect(screen.getByText("No access instructions recorded.")).toBeInTheDocument();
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

describe("Customer360Summary balance, order and jumps", () => {
  it.each([["confirmed", true, true], ["completed", true, false], ["confirmed", false, false]])(
    "links %s appointments directly, with a move link only for eligible admins (%s)", (status, isAdmin, move) => {
      renderSummary({ isAdmin, upcoming: [{ id: "visit-a", scheduled_date: "2026-12-20", status }] });
      const url = "/admin/dispatch?tab=schedule&date=2026-12-20&appointment=visit-a";
      expect(screen.getByRole("link", { name: "View appointment" })).toHaveAttribute("href", url);
      const link = screen.queryByRole("link", { name: "Reschedule" });
      if (move) expect(link).toHaveAttribute("href", url + "&moveVisit=visit-a");
      else expect(link).toBeNull();
    },
  );
  it("offers a booking link with an explicit time choice", () => {
    expect(bookingUrl("account/a")).toBe("/admin/dispatch?tab=schedule&customer=account%2Fa&chooseTime=1");
  });

  it("shows the verified balance once and opens Billing from it", () => {
    const onTab = vi.fn();
    renderSummary({ isAdmin: true, balance: { complete: true, openBalance: 200, overdueCount: 1, overdueBalance: 145.5 }, onTab });

    expect(screen.getByRole("heading", { name: "Needs attention" })).toBeInTheDocument();
    expect(screen.getAllByText(/overdue/)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Balance $200.00 · 1 overdue ($145.50)" }));
    expect(onTab).toHaveBeenCalledWith("billing");
  });

  it("does not repeat the amount when the whole balance is overdue", () => {
    renderSummary({ isAdmin: true, balance: { complete: true, openBalance: 129, overdueCount: 1, overdueBalance: 129 } });
    expect(screen.getByRole("button", { name: "Balance $129.00 · 1 overdue" })).toBeInTheDocument();
  });

  it("shows a balance that is not overdue without calling it attention", () => {
    renderSummary({ isAdmin: true, balance: { complete: true, openBalance: 0, overdueCount: 0, overdueBalance: 0 } });
    expect(screen.getByRole("button", { name: "Balance $0.00" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Attention" })).toBeInTheDocument();
    expect(screen.getByText("No alerts in the loaded records.")).toBeInTheDocument();
  });

  it.each([null, { complete: false, openBalance: 0 }])("never shows an unverified balance as $0.00 (%j)", (balance) => {
    renderSummary({ isAdmin: true, balance });
    expect(screen.getByRole("button", { name: "Balance unverified" })).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
  });

  it("hides the balance from non-admins even when complete balance data is passed", () => {
    renderSummary({ isAdmin: false, balance: { complete: true, openBalance: 145.5, overdueCount: 1, overdueBalance: 145.5 } });
    expect(screen.queryByText(/Balance|145\.50|overdue/)).not.toBeInTheDocument();
  });

  it("reads attention, visit, access notes, message, service, then account", () => {
    renderSummary({ isAdmin: true, unread: 1, discounts: [{ discount_name: "Referral credit", discount_type: "percentage", discount_value: 10 }] });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Needs attention", "Next appointment", "Access & important notes", "Latest communication", "Latest service", "Account",
    ]);
    expect(screen.getByText("Referral credit: 10%")).toBeInTheDocument();
  });

  it("leaves Account out when there is no discount or referral, and does not repeat the header", () => {
    renderSummary({ isAdmin: true, customer: { id: "customer-a", tier: "Gold", memberSince: "2024-03-05" } });
    expect(screen.queryByRole("heading", { name: "Account" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Gold|Customer since/)).not.toBeInTheDocument();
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
        billingSummary: { complete: true, openBalance: 120, overdueCount: 0, overdueBalance: 0 },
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
        upcomingScheduled: [{ id: "visit-a", service_type: "Quarterly Pest", scheduled_date: "2099-12-20", status: "confirmed" }],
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

  it("opens Billing at its tabs from the balance", async ({ onTestFinished }) => {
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
    const balance = await screen.findByRole("button", { name: "Balance $120.00" });
    // The summary leaves these to one place each: the header, and the access notes.
    for (const once of ["Customer since Mar 2024", "Please ring first."]) expect(screen.getAllByText(once)).toHaveLength(1);
    fireEvent.click(balance);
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
