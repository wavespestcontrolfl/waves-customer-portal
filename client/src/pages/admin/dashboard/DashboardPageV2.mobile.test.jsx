// @vitest-environment jsdom
//
// Mobile scorecard mode: below md the five sections render ONE at a time
// behind the jump-nav pills (real tabs). Separate file from the desktop tests
// because vi.mock is hoisted per-module — useIsMobile is true for every test
// here and false over there.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPageV2 from "../DashboardPageV2";
import { adminFetch } from "../../../utils/admin-fetch";

vi.mock("../../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
  isForbiddenError: () => false,
  isRateLimitError: () => false,
}));
vi.mock("../../../hooks/useIsMobile", () => ({ default: () => true }));
// The page reads one flag (dashboard-ai-charts); off unless a test turns it on.
const { aiCharts } = vi.hoisted(() => ({ aiCharts: { on: false } }));
vi.mock("../../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => aiCharts.on,
}));
// A stand-in builder with its own local state: if a section switch unmounted
// the panel, the typed prompt would be gone.
vi.mock("../../../components/dashboard/AiChartsPanel", async () => {
  const { createElement, useState } = await import("react");
  return {
    default: function AiChartsPanelStub({ active }) {
      const [draft, setDraft] = useState("");
      return createElement("input", {
        "aria-label": "Describe a metric",
        "data-active": String(active),
        value: draft,
        onChange: (e) => setDraft(e.target.value),
      });
    },
  };
});

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// Minimal fixtures — enough for every section to mount without errors.
const FIXTURES = {
  "/admin/kpi-targets": { targets: [] },
  "/admin/dashboard": {
    kpis: {
      revenueMTD: 497,
      revenueChangePercent: 10,
      activeCustomers: 725,
      newCustomersThisMonth: 2,
    },
    mrr: 9750,
    mrrBreakdown: { committed: 9374, atRisk: 376 },
    revenueChart: { daily: [{ date: "2026-07-01", total: 497 }] },
  },
  "/admin/dashboard/core-kpis": {
    periodLabel: "Month to Date",
    momentum: {
      mrr: { net: 100, new: 155, churned: 55 },
      customers: { net: 1, new: 2, lost: 1 },
    },
    sales: { conversion: 50, booked: 3, leads: 6, avgResponseMin: 12, callToBooking: 20, inboundCalls: 15 },
    service: { completionRate: 80, completed: 4, scheduled: 5, callbackRate: 0, callbacks: 0 },
    billing: { collectionRate: 90, issuedCount: 10, collectedCount: 9, collected: 900, billed: 1000, autopayPct: 40, autopayCount: 70, customerBase: 173 },
    financial: { grossMarginWeighted: 55, grossMarginAvg: 52, revPerJob: 120, jobsDone: 4, rpmh: 118 },
    retention: { pct: 98, lost: 1 },
    ar: { days: 12, open: 2660, overdueCount: 5 },
    quality: { ratedHighPct: null, csatAvg: null, csatResponses: 0 },
    leaderboard: [],
    membershipsSold: 1,
  },
  "/admin/dashboard/alerts": { alerts: [] },
  "/admin/dashboard/today-completion": { total: 0, completed: 0 },
  "/admin/command-center/stale-visits": { visits: [] },
  "/admin/dashboard/ops-scoreboard": { window: { from: "2026-07-01", to: "2026-07-07" } },
  "/admin/dashboard-ops/paid-callbacks": { items: [] },
  "/admin/dashboard/report-engagement": { total: { visits: 0 } },
  "/admin/dashboard/cash-runway": { opening: { bank_usd: 1000 } },
  "/admin/dashboard/recurring-plans-bridge": { today: "2026-07-01", reconstructed: true, basis: "customers_lifecycle", summary: { customers: 0, monthly: 0, byLane: {} }, months: [] },
};

function mockFetch() {
  adminFetch.mockImplementation((url) => {
    const key = String(url).split("?")[0];
    if (key in FIXTURES) return Promise.resolve(FIXTURES[key]);
    return Promise.resolve({});
  });
}

const navButton = (label) => {
  const nav = screen.getByRole("navigation", { name: "Dashboard sections" });
  return Array.from(nav.querySelectorAll("button")).find(
    (b) => b.textContent === label,
  );
};

describe("DashboardPageV2 mobile scorecard tabs", () => {
  beforeEach(() => {
    global.ResizeObserver = global.ResizeObserver || FakeResizeObserver;
    const store = new Map([
      ["waves_admin_user", JSON.stringify({ name: "Waves Owner" })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    });
    mockFetch();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    aiCharts.on = false;
  });

  it.each([
    ["Growth", "/admin/dashboard/funnel", "estimate funnel", "No estimates sent this period", { funnel: {}, rates: {} }, "No estimates sent this period"],
    ["Growth", "/admin/ads/capital-allocation", "lead sources", "No leads in the last 90 days", { channels: [] }, "No leads in the last 90 days"],
    ["Profit", "/admin/dashboard/service-mix", "service mix", "0 completed services this month", { mix: [], total_services: 8 }, "8 completed services this month"],
    ["Retention", "/admin/dashboard/review-trend", "reviews", "0 reviews · —★ avg", { trend: [], total: 12, avgRating: 5 }, "12 reviews · 5★ avg"],
    ["Cash", "/admin/dashboard/aging", "accounts receivable", "No outstanding invoices", { aging: {}, invoice_count: 4 }, "4 open invoices"],
    ["Cash", "/admin/billing-health", "billing health", "0 billable · 0 charged this month", { summary: { total_billable: 7 } }, "7 billable · 0 charged this month"],
  ])("shows loading and recovery for deferred %s feed %s", async (tab, path, label, falseEmpty, value, loadedText) => {
    const fetchFixture = adminFetch.getMockImplementation();
    let fail;
    const held = new Promise((_, reject) => { fail = reject; });
    adminFetch.mockImplementation((url) => String(url).split("?")[0] === path ? held : fetchFixture(url));
    render(<MemoryRouter initialEntries={["/admin/dashboard?tab=today"]}><DashboardPageV2 /></MemoryRouter>);
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });
    fireEvent.click(navButton(tab));
    if (label === "lead sources") fireEvent.click(await screen.findByText("Lead sources", {}, { timeout: 20000 }));
    await screen.findByText(`Loading ${label}…`, {}, { timeout: 20000 });
    expect(screen.queryByText(falseEmpty)).not.toBeInTheDocument();
    // Shared, already-loaded KPI tiles remain available beside the held feed.
    expect(screen.queryByText("Loading metrics…")).not.toBeInTheDocument();
    // The page asks for four feeds at a time, so "Loading" can show before this one is asked for.
    await waitFor(() => expect(adminFetch.mock.calls.some(([url]) => String(url).split("?")[0] === path)).toBe(true), { timeout: 20000 });
    await act(async () => fail(new Error("Offline")));
    await screen.findByText(`Could not load ${label}.`);
    expect(screen.queryByText(falseEmpty)).not.toBeInTheDocument();
    adminFetch.mockImplementation((url) => String(url).split("?")[0] === path
      ? Promise.resolve(value) : fetchFixture(url));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Try again" })[0]).toBeEnabled());
    fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]);
    await screen.findByText(loadedText);
    expect(screen.queryByText(`Could not load ${label}.`)).not.toBeInTheDocument();
  });

  it("mounts ONLY the active tab's section (Today first)", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/dashboard?tab=today"]}>
        <DashboardPageV2 />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });

    expect(document.getElementById("today")).toBeInTheDocument();
    for (const id of ["growth", "profit", "retention", "cash"]) {
      expect(document.getElementById(id)).not.toBeInTheDocument();
    }
    expect(navButton("Today").getAttribute("aria-current")).toBe("page");
  });

  it("keeps the chart builder's unfinished work across a section switch", async () => {
    aiCharts.on = true;
    render(
      <MemoryRouter initialEntries={["/admin/dashboard?tab=today"]}>
        <DashboardPageV2 />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });
    fireEvent.change(await screen.findByLabelText("Describe a metric", {}, { timeout: 20000 }), { target: { value: "new customers by city" } });

    // Hidden, not unmounted — and told it is inactive, so its mic unmounts.
    fireEvent.click(navButton("Growth"));
    expect(screen.getByLabelText("Describe a metric")).not.toBeVisible();
    expect(screen.getByLabelText("Describe a metric")).toHaveAttribute("data-active", "false");

    fireEvent.click(navButton("Today"));
    expect(screen.getByLabelText("Describe a metric")).toBeVisible();
    expect(screen.getByLabelText("Describe a metric")).toHaveAttribute("data-active", "true");
    expect(screen.getByLabelText("Describe a metric")).toHaveValue("new customers by city");
  });

  it("switches sections on pill tap and marks the pill current", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/dashboard?tab=today"]}>
        <DashboardPageV2 />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });

    fireEvent.click(navButton("Profit"));
    await waitFor(() => expect(document.getElementById("profit")).toBeInTheDocument(), { timeout: 20000 });
    expect(document.getElementById("today")).not.toBeInTheDocument();
    expect(navButton("Profit").getAttribute("aria-current")).toBe("page");
    expect(navButton("Today").getAttribute("aria-current")).toBeNull();

    fireEvent.click(navButton("Cash"));
    await waitFor(() => expect(document.getElementById("cash")).toBeInTheDocument(), { timeout: 20000 });
    expect(document.getElementById("profit")).not.toBeInTheDocument();
  });

  it("keeps the period row in every tab, in plain words", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/dashboard?tab=today"]}>
        <DashboardPageV2 />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });
    fireEvent.click(navButton("Retention"));
    const row = within(screen.getByRole("group", { name: "Period" }));
    expect(row.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "This week", "This month", "This quarter", "This year", "1 day", "7 days", "30 days", "90 days", "Custom",
    ]);
    fireEvent.click(row.getByRole("button", { name: "This quarter" }));
    expect(row.getByRole("button", { name: "This quarter" })).toHaveAttribute("aria-pressed", "true");
  });

  it("opens the section a ?tab= link names, and Key numbers without one", async () => {
    render(<MemoryRouter initialEntries={["/admin/dashboard?tab=cash"]}><DashboardPageV2 /></MemoryRouter>);
    await waitFor(() => expect(document.getElementById("cash")).toBeInTheDocument(), { timeout: 20000 });
    expect(document.getElementById("today")).not.toBeInTheDocument();
    cleanup();
    render(<MemoryRouter initialEntries={["/admin/dashboard?tab=nope"]}><DashboardPageV2 /></MemoryRouter>);
    expect(await screen.findByRole("list", { name: "Key numbers" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "All reports" }));
    await waitFor(() => expect(document.getElementById("today")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Key numbers" }));
    expect(document.getElementById("today")).not.toBeInTheDocument();
  });

  it("omits header description copy on Today and links directly to Alerts", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/dashboard?tab=today"]}>
        <DashboardPageV2 />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });
    expect(screen.queryByText("What is this?")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open alerts" })).toHaveAttribute("href", "/admin/alerts");
  });
});
