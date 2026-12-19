// @vitest-environment jsdom
// Latest communication card: a technician's thread loads from the SMS log (its own customers only), so the card
// shows the latest text like an admin's. Access notes: a technician is pointed to the visit card.
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import Customer360Summary from "./Customer360Summary";
import Customer360ProfileV2 from "./Customer360ProfileV2";

vi.mock("./StickyActionBar", async (importOriginal) => ({
  ...await importOriginal(),
  CustomerActionBar: () => null,
}));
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
      preferences={{}}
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

describe("Customer360Summary at-a-glance visibility and jumps", () => {
  it.each([["confirmed", true, true], ["completed", true, false], ["confirmed", false, false]])(
    "links %s appointments directly, with a move link only for eligible admins (%s)", (status, isAdmin, move) => {
      renderSummary({ isAdmin, upcoming: [{ id: "visit-a", scheduled_date: "2026-12-20", status }] });
      const url = "/admin/dispatch?tab=schedule&date=2026-12-20&appointment=visit-a";
      expect(screen.getByRole("link", { name: "Visit" })).toHaveAttribute("href", url);
      expect(screen.getByRole("link", { name: "View appointment" })).toHaveAttribute("href", url);
      const link = screen.queryByRole("link", { name: "Reschedule" });
      if (move) expect(link).toHaveAttribute("href", url + "&moveVisit=visit-a");
      else expect(link).toBeNull();
    },
  );
  it("opens a prefilled booking with an explicit time choice when an admin has no visit to review", () => {
    renderSummary({ isAdmin: true, customer: { id: "account/a" }, upcoming: [] });
    const book = within(screen.getByRole("group", { name: "Quick access" })).getByRole("link", { name: "Book" });
    expect(book).toHaveAttribute("href", "/admin/dispatch?tab=schedule&customer=account%2Fa&chooseTime=1");
    cleanup();
    renderSummary({ isAdmin: false, upcoming: [] });
    expect(screen.queryByRole("link", { name: "Book" })).toBeNull();
  });

  it("shows next visit, latest service, and verified open balance for office users", () => {
    const onTab = vi.fn();
    renderSummary({
      isAdmin: true,
      upcoming: [{ id: "u1", service_type: "Quarterly Pest", scheduled_date: "2026-12-20" }],
      services: [{ id: "s1", service_type: "Lawn Care", service_date: "2026-11-10" }],
      balance: { complete: true, openBalance: 145.5, overdueCount: 1, overdueBalance: 145.5 },
      onTab,
    });

    const glance = screen.getByRole("region", { name: "At a glance" });
    expect(within(glance).getByText("Dec 20")).toBeInTheDocument();
    expect(within(glance).getByText("Nov 10")).toBeInTheDocument();
    const balanceButton = within(glance).getByRole("button", { name: /Balance/ });
    expect(balanceButton).toHaveTextContent("$145.50");
    expect(balanceButton).toHaveTextContent("1 overdue");
    fireEvent.click(balanceButton);
    expect(onTab).toHaveBeenCalledWith("billing");
  });

  it("never guesses or treats unverified balance as $0.00 for office users", () => {
    const { rerender } = renderSummary({ isAdmin: true, balance: { complete: false, openBalance: 0 } });
    const glance = screen.getByRole("region", { name: "At a glance" });
    expect(within(glance).getByText("Unverified")).toBeInTheDocument();
    expect(within(glance).queryByText("$0.00")).not.toBeInTheDocument();

    rerender(
      <Customer360Summary
        isAdmin
        customer={{ id: "customer-a", phone: "+19415550100" }}
        upcoming={[]}
        services={[]}
        comms={[]}
        commsLoading={false}
        commsError={null}
        balance={{ complete: true, openBalance: 0, overdueCount: 0, overdueBalance: 0 }}
        unread={0}
        preferences={{}}
        alerts={[]}
        onMessage={vi.fn()}
        onTab={vi.fn()}
        onViewServices={vi.fn()}
        discounts={[]}
        referral={null}
      />,
    );
    expect(within(screen.getByRole("region", { name: "At a glance" })).getByText("$0.00")).toBeInTheDocument();
  });

  it("hides balance from non-admins even when complete balance data is passed", () => {
    renderSummary({
      isAdmin: false,
      balance: { complete: true, openBalance: 145.5, overdueCount: 1, overdueBalance: 145.5 },
    });

    const glance = screen.getByRole("region", { name: "At a glance" });
    expect(within(glance).queryByText("Balance")).not.toBeInTheDocument();
    expect(within(glance).queryByText("$145.50")).not.toBeInTheDocument();
  });

  it("wires Notes, Texts, and History quick-access jumps and hides Texts without phone", () => {
    const onTab = vi.fn();
    const onMessage = vi.fn();
    const onViewServices = vi.fn();
    renderSummary({ isAdmin: false, unread: 2, onTab, onMessage, onViewServices });

    const jumps = screen.getByRole("group", { name: "Quick access" });
    fireEvent.click(within(jumps).getByRole("button", { name: "Notes" }));
    fireEvent.click(within(jumps).getByRole("button", { name: /Texts/ }));
    fireEvent.click(within(jumps).getByRole("button", { name: "History" }));

    expect(onTab).toHaveBeenCalledWith("comms");
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onViewServices).toHaveBeenCalledTimes(1);

    cleanup();
    renderSummary({ isAdmin: true, customer: { id: "customer-b", phone: "" } });
    expect(within(screen.getByRole("group", { name: "Quick access" })).queryByRole("button", { name: /Texts/ })).not.toBeInTheDocument();
  });

  it("places admin-only Estimates and Invoices shortcuts directly after History and hides them from non-admins", () => {
    const onTab = vi.fn();
    renderSummary({
      isAdmin: true,
      balance: { complete: true, openBalance: 85, overdueCount: 0, overdueBalance: 0 },
      onTab,
    });

    const jumps = screen.getByRole("group", { name: "Quick access" });
    const labels = within(jumps).getAllByRole("button").map((btn) => btn.textContent.trim());
    expect(labels).toEqual(["Notes", "Texts", "History", "Estimates", "Invoices"]);

    fireEvent.click(within(jumps).getByRole("button", { name: "Estimates" }));
    expect(onTab).toHaveBeenLastCalledWith("billing", ".c360-estimates");

    fireEvent.click(within(jumps).getByRole("button", { name: "Invoices" }));
    expect(onTab).toHaveBeenLastCalledWith("billing", ".c360-invoices-heading");

    fireEvent.click(within(screen.getByRole("region", { name: "At a glance" })).getByRole("button", { name: /Balance/ }));
    expect(onTab).toHaveBeenLastCalledWith("billing");

    cleanup();
    renderSummary({ isAdmin: false });
    const techJumps = screen.getByRole("group", { name: "Quick access" });
    expect(within(techJumps).queryByRole("button", { name: "Estimates" })).not.toBeInTheDocument();
    expect(within(techJumps).queryByRole("button", { name: "Invoices" })).not.toBeInTheDocument();
    expect(within(techJumps).getAllByRole("button").map((btn) => btn.textContent.trim())).toEqual([
      "Notes",
      "Texts",
      "History",
    ]);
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
        preferences: {},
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

describe("Customer360ProfileV2 embedded Quick access billing shortcuts", () => {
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

  it("jumps admins from Quick access to Estimates and Invoices with scroll and focus while preserving Balance", async ({ onTestFinished }) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
    stubEmbeddedCustomerFetch();
    const original = { scrollIntoView: Element.prototype.scrollIntoView, scrollTo: Element.prototype.scrollTo };
    onTestFinished(() => Object.assign(Element.prototype, original));
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const scrollTo = vi.fn();
    Element.prototype.scrollTo = scrollTo;

    render(
      <MemoryRouter>
        <Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />
      </MemoryRouter>,
    );

    const jumps = await screen.findByRole("group", { name: "Quick access" });
    fireEvent.click(within(jumps).getByRole("button", { name: "Estimates" }));

    const estimatesSection = await waitFor(() => {
      const el = document.querySelector(".c360-estimates");
      expect(el).toBeInTheDocument();
      return el;
    });
    await waitFor(() => expect(document.activeElement).toBe(estimatesSection));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "instant" });

    scrollIntoView.mockClear();
    fireEvent.click(screen.getByRole("tab", { name: "Summary" }));
    const summaryJumps = await screen.findByRole("group", { name: "Quick access" });
    fireEvent.click(within(summaryJumps).getByRole("button", { name: "Invoices" }));

    const invoicesHeading = await waitFor(() => {
      const el = document.querySelector(".c360-invoices-heading");
      expect(el).toBeInTheDocument();
      return el;
    });
    await waitFor(() => expect(document.activeElement).toBe(invoicesHeading));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "instant" });

    scrollIntoView.mockClear();
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole("tab", { name: "Summary" }));
    const glance = await screen.findByRole("region", { name: "At a glance" });
    fireEvent.click(within(glance).getByRole("button", { name: /Balance/ }));

    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("omits Estimates and Invoices Quick access shortcuts for non-admin staff", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    stubEmbeddedCustomerFetch();

    render(
      <MemoryRouter>
        <Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />
      </MemoryRouter>,
    );

    const jumps = await screen.findByRole("group", { name: "Quick access" });
    expect(within(jumps).getByRole("button", { name: "Notes" })).toBeInTheDocument();
    expect(within(jumps).getByRole("button", { name: "History" })).toBeInTheDocument();
    expect(within(jumps).queryByRole("button", { name: "Estimates" })).not.toBeInTheDocument();
    expect(within(jumps).queryByRole("button", { name: "Invoices" })).not.toBeInTheDocument();
  });

  it("keeps phone jump targets at 44px and below sticky headers", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(process.cwd(), "src/components/admin/customer360-workspace.css"), "utf8");
    document.head.appendChild(style);
    const rules = Array.from(style.sheet.cssRules);
    style.remove();
    const phone = rules.findLast((rule) => rule.media?.mediaText === "(max-width: 767px)");
    const styleFor = (selector) => Array.from(phone.cssRules).find((r) => r.selectorText === selector).style;
    const layout = styleFor(".c360-workspace .c360-glance-jumps");
    expect(layout.display).toBe("flex");
    expect(layout.getPropertyValue("flex-wrap")).toBe("nowrap");
    expect(layout.getPropertyValue("overflow-x")).toBe("auto");
    expect(styleFor(".c360-workspace .c360-glance-jump").getPropertyValue("min-height")).toBe("44px");
    expect(styleFor(".c360-workspace .c360-glance-jump[aria-haspopup]").display).not.toBe("none");
    for (const selector of [".c360-invoices-heading", ".c360-estimates"]) {
      const target = rules.findLast((rule) => rule.selectorText?.split(/,\s*/).includes(selector));
      expect(target.style.getPropertyValue("scroll-margin-top")).toContain("100px");
    }
  });
});
