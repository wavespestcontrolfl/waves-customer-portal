// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DashboardPageV2 from "../DashboardPageV2";
import { adminFetch } from "../../../utils/admin-fetch";

vi.mock("../../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
  isForbiddenError: (error) => error?.status === 403,
  isRateLimitError: (error) => error?.status === 429 || error?.code === "RATE_LIMITED",
}));
vi.mock("../../../hooks/useIsMobile", () => ({ default: () => false }));
vi.mock("../../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => false,
}));
vi.mock("../../../components/dashboard/AiChartsPanel", () => ({
  default: () => null,
}));

// recharts' ResponsiveContainer needs ResizeObserver, which jsdom lacks.
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const CORE_KPIS = {
  periodLabel: "Month to Date",
  momentum: {
    mrr: { net: -55, new: 0, churned: 55 },
    customers: { net: -1, new: 0, lost: 1 },
  },
  sales: {
    conversion: 0,
    booked: 0,
    leads: 6,
    avgResponseMin: 35,
    callToBooking: 0,
    inboundCalls: 14,
  },
  service: {
    completionRate: 50,
    completed: 3,
    scheduled: 6,
    callbackRate: 0,
    callbacks: 0,
  },
  billing: {
    collectionRate: 20.3,
    issuedCount: 3,
    collectedCount: 1,
    collected: 129,
    billed: 634,
    autopayPct: 23,
    autopayCount: 40,
    customerBase: 173,
    staleDrafts: { count: 1, total: 145 },
  },
  financial: {
    grossMarginWeighted: 77,
    grossMarginAvg: 68,
    revPerJob: 110,
    jobsDone: 3,
    rpmh: 31,
    utilization: 74,
    stopsPerHour: 1.8,
    laborHours: 14,
    activeTechs: 2,
  },
  retention: { pct: 99.9, lost: 1 },
  ar: { days: 12, open: 2660, overdueCount: 5 },
  quality: { nps: null, csatAvg: null, csatResponses: 0 },
  leaderboard: [],
  membershipsSold: 0,
};

const FIXTURES = {
  "/admin/kpi-targets": { targets: [] },
  "/admin/command-center/stale-visits": { visits: [] },
  "/admin/dashboard": {
    kpis: {
      revenueMTD: 497,
      revenueChangePercent: 230.6,
      activeCustomers: 725,
      newCustomersThisMonth: 0,
      googleReviewRating: 4.9,
      googleReviewCount: 182,
      googleUnresponded: 1,
    },
    mrr: 9750,
    mrrBreakdown: { committed: 9374, atRisk: 376 },
    revenueChart: { daily: [{ date: "2026-07-01", total: 497 }] },
  },
  "/admin/dashboard/ops-scoreboard": {
    window: { from: "2026-06-24", to: "2026-06-30" },
    aiCallShare: { aiHandled: 6, transferred: 1, humanAnswered: 3, voicemail: 2, share: 0.6 },
    driveMinutesPerStop: { share: 11.2, timedStops: 30, completedStops: 32, vanDrivingMiles: 210 },
    bookingsWithoutStaff: { share: 0.35, ai: 2, customerSelfServe: 1, staff: 5, aiPendingReview: 0 },
    aiRouteDays: { share: 0.8, daysFollowed: 4, denominator: 5 },
    customerPickerConversion: { numerator: 3, denominator: 6, share: 0.5 },
  },
  "/admin/dashboard-ops/bi/reports": {
    reports: [{ id: "bi-1", week_of: "2026-06-29", summary: "Strong week for pest renewals.", action_items: "- Call overdue accounts" }],
  },
  "/admin/dashboard/organic-traffic": {
    days: 30,
    gsc: { clicks: 310, impressions: 14200, avgPosition: 13.5, nonbrandClicks: 220, clicksDeltaPct: 12, latestDate: "2026-06-28" },
    ga4: { sessions: 820, users: 640, conversions: 19, pageviews: 1900, sessionsDeltaPct: 8, latestDate: "2026-06-30" },
  },
  "/admin/dashboard/report-engagement": {
    total: { sent: 80, opened: 52, open_rate_pct: 65 },
    reserviceWithin14Days: { pest: { visits: 60, reserviced: 1, rate_pct: 1.7 }, lawn: { visits: 20, reserviced: 0, rate_pct: 0 } },
  },
  "/admin/dashboard/cash-runway": {
    window_end: "2026-09-30",
    opening: { bank_usd: 15200, partial: false, card_owed_usd: 1200 },
    expected_available: true,
    lowest: { booked: { week_start: "2026-08-10", usd: 4200 }, expected: { week_start: "2026-07-20", usd: 9800 } },
  },
  "/admin/dashboard/compare": {
    deltas: { revenue: 230.6 },
    period: { series: [] },
    against: { series: [], label: "Last month" },
  },
  "/admin/dashboard/sales-capture": {
    captured: 0,
    missed: 887,
    captureRate: 0,
    wonCount: 0,
    lostCount: 3,
  },
  "/admin/dashboard/today-completion": {
    date: "2026-07-01",
    completed: 3,
    total: 7,
    remaining: 3,
    cancelled: 1,
    noShow: 0,
  },
  "/admin/billing-health": {
    summary: {
      total_billable: 173,
      autopay_active: 38,
      autopay_chargeable: 36,
      autopay_unchargeable: 2,
      autopay_paused: 2,
      autopay_disabled: 133,
      no_payment_method: 36,
      failed_last_30_days: 0,
      in_retry_queue: 0,
      escalated_last_30_days: 0,
      expiring_cards_60_days: 0,
      charged_this_month: 4,
    },
  },
  "/admin/dashboard/alerts": {
    alerts: [
      {
        id: "ar_overdue",
        severity: "critical",
        label: "$2.4k overdue AR",
        href: "/admin/invoices",
        amount: 2410,
      },
    ],
  },
  "/admin/dashboard/core-kpis": CORE_KPIS,
  "/admin/dashboard/funnel": {
    funnel: { sent: 4, viewed: 4, accepted: 1, declined: 1, pending: 2 },
    rates: { view_rate: 100, close_rate: 25, decline_rate: 25 },
    by_service: [
      { service: "Pest Control", sent: 2, won: 1, lost: 0, open: 1, wonValue: 248 },
      { service: "Termite", sent: 2, won: 0, lost: 1, open: 1, wonValue: 0 },
    ],
    period: { from: "2026-07-01", to: "2026-07-01" },
  },
  "/admin/dashboard/aging": {
    aging: {},
    invoice_count: 12,
    total_outstanding: 2660,
    total_overdue: 2410,
  },
  "/admin/dashboard/mrr-trend": { trend: [], avg_growth_pct: 7 },
  "/admin/dashboard/recurring-plans-bridge": {
    today: "2026-07-04",
    reconstructed: true,
    basis: "customers_lifecycle",
    summary: { customers: 249, monthly: 13320, byLane: { per_application: 190, annual_prepay: 45, monthly_membership: 14 } },
    months: [
      { month: "2026-06-01", label: "Jun ’26", inProgress: false, reconstructed: true, monthly: 13100, customers: 245, added: { monthly: 350, count: 6 }, lost: { monthly: 120, count: 2 }, net: 230 },
      { month: "2026-07-01", label: "Jul ’26", inProgress: true, reconstructed: true, monthly: 13320, customers: 249, added: { monthly: 300, count: 5 }, lost: { monthly: 80, count: 1 }, net: 220 },
    ],
  },
  "/admin/dashboard/churn-reasons": {
    period: { from: "2025-08-01", months: 12 },
    reasons: [
      { code: "price", label: "Price", customers: 4, mrr: 380, mrrShare: 54.3, cumulativePct: 54.3 },
      { code: "unclassified", label: "Unclassified", customers: 3, mrr: 320, mrrShare: 45.7, cumulativePct: 100 },
    ],
    totals: { customers: 7, mrr: 700 },
    unclassifiedShare: 42.9,
  },
  "/admin/dashboard/mrr-bridge": {
    months: [
      {
        month: "2026-06-01", label: "Jun \u201926", degraded: true, inProgress: false,
        startMrr: null, endMrr: null, net: 75,
        new: { mrr: 120, count: 2 }, reactivated: { mrr: 0, count: 0 },
        expansion: { mrr: 0, count: 0 }, contraction: { mrr: 0, count: 0 },
        churned: { mrr: 45, count: 1 },
      },
      {
        month: "2026-07-01", label: "Jul \u201926", degraded: false, inProgress: true,
        startMrr: 9804.69, endMrr: 9749.69, net: -55,
        new: { mrr: 0, count: 0 }, reactivated: { mrr: 0, count: 0 },
        expansion: { mrr: 0, count: 0 }, contraction: { mrr: 0, count: 0 },
        churned: { mrr: 55, count: 1 },
      },
    ],
    snapshotStart: "2026-06-01",
    today: "2026-07-04",
  },
  "/admin/dashboard/ebitda-bridge": {
    rows: [
      { key: "revenue", label: "Revenue", amount: 497, kind: "start" },
      { key: "cogs", label: "COGS (labor · materials · drive)", amount: -114, kind: "minus" },
      { key: "gross_profit", label: "Gross profit", amount: 383, kind: "subtotal", marginPct: 77 },
      { key: "marketing", label: "Marketing (ads · retainers · referral rewards)", amount: -50, kind: "minus" },
      { key: "contribution", label: "Contribution", amount: 333, kind: "subtotal", marginPct: 67 },
      { key: "overhead", label: "Overhead (vehicle · insurance · software · admin)", amount: -160, kind: "minus" },
      { key: "ebitda", label: "Adjusted EBITDA", amount: 173, kind: "result", marginPct: 34.8 },
    ],
    revenue: 497,
    cogs: 114,
    grossProfit: 383,
    grossMarginPct: 77,
    marketing: { adSpend: 50, fixedCosts: 0, referralRewards: 0, total: 50 },
    contribution: 333,
    contributionMarginPct: 67,
    overhead: { vehicle: 28, insurance: 13, software: 12, admin: 107, total: 160 },
    overheadEntered: true,
    ebitda: 173,
    ebitdaMarginPct: 34.8,
    monthFraction: 0.033,
    period: { from: "2026-07-01", to: "2026-07-01", label: "This month", elapsedDays: 1, daysInMonth: 31 },
    uncostedRevenue: 0,
  },
  "/admin/dashboard/office-cost-per-stop": {
    months: [
      { month: "2026-05-01", officeCost: 800, paidStops: 80, officeCostPerStop: 10 },
      { month: "2026-06-01", officeCost: 900, paidStops: 90, officeCostPerStop: 10 },
    ],
    trailing: { months: ["2026-05-01", "2026-06-01"], officeCost: 1700, paidStops: 170, officeCostPerStop: 10 },
    ownerOfficeTime: { status: "none", monthsWithAllowance: 0, months: 2 },
    pnlIncompleteMonths: [],
    officeCategories: ["Office Expenses"],
  },
  "/admin/dashboard/cross-sell": {
    series: [
      { month: "2026-09-01", recurringCustomers: 250, multiServiceCustomers: 30, share: 0.12 },
      { month: "2026-10-01", recurringCustomers: 260, multiServiceCustomers: 31, share: 0.1192 },
    ],
    now: { asOf: "2026-11-26", recurringCustomers: 275, multiServiceCustomers: 33, share: 0.12 },
    sources: { app: 2, office: 31 },
    pestOnly: [{ id: "c1", firstName: "Sample", lastName: "Customer", city: "Parrish", pestServiceKey: "pest_general_quarterly" }],
  },
  "/admin/dashboard/ops-buyer-metrics": {
    errors: {},
    ownerReliance: null,
    revenuePerRouteDay: null,
    routeFill: { scheduledStops: 24, routeDaysAvailable: 4, stopsPerFullDay: 12, fillRatio: 0.5, label: "planning only, not a pay target" },
    returnVisitRate: null,
  },
  "/admin/dashboard/buyer-view": {
    months: { count: 12, from: "2025-06-01", to: "2026-05-01" },
    revenue: { value: 120000, growthPct: 12.5, monthsCounted: 12, basis: "Revenue basis." },
    recurring: { share: 61.2, matureShareOfRecurring: 70, monthsCounted: 12, basis: "Recurring basis." },
    planRevenueKept: { pct: 94.1, customers: 40, basis: "Kept basis." },
    grossMargin: { bookPct: 48.3, bookMonthsCounted: 12, perJobAtStandardPct: 55.1, basis: "Margin basis." },
    ownerProfit: { marginPct: 14.2, sde: 31000, sdeMonthsCounted: 12, monthsCounted: 12, ownerPay: { officeMonths: 12, fieldMonths: 12, months: 12 }, basis: "Profit basis." },
    officeCost: { perStop: 11.5, pctOfRevenue: 8.1, monthsCounted: 12, basis: "Office basis." },
    ownerFieldHoursPerWeek: { value: 21.5, available: true },
    prepaidOwed: { value: 15500, month: "2026-05-01" },
    pnlIncompleteMonths: [],
  },
  "/admin/dashboard/service-mix": { mix: [], total_services: 3 },
  "/admin/dashboard/revenue-by-city": { cities: [], total: 331 },
  "/admin/dashboard/review-trend": { trend: [], total: 180, avgRating: 5 },
  "/admin/dashboard/retention-cohort": { cohorts: [], maxOffset: 0 },
  "/admin/ads/capital-allocation": null,
  "/admin/dashboard/calls-by-source": { sources: [], period: { label: "Month to Date" } },
  "/admin/dashboard/leads-by-source": { sources: [], period: {} },
  "/admin/dashboard/channel-mix": { channels: [] },
  "/admin/dashboard/channel-roi": {
    period: { from: "2026-07-01", to: "2026-07-04", label: "Month to Date" },
    sources: [
      { sourceKey: "google_ads", source: "Google Ads", revenue: 1200, grossProfit: 700, lifetimeValue: 2400, adSpend: 400, fixedCost: 100, allInSpend: 500, customers: 6, jobs: 8, roas: 2.4, ltvCac: 4.8, cac: 83, costPerJob: 63 },
      { sourceKey: "organic", source: "Organic", revenue: 800, grossProfit: 500, lifetimeValue: 900, adSpend: 0, fixedCost: 300, allInSpend: 300, customers: 2, jobs: 2, roas: 2.7, ltvCac: 3, cac: 150, costPerJob: 150 },
    ],
    totalRevenue: 2000,
    totalGrossProfit: 1200,
    totalLifetimeValue: 3300,
    totalAdSpend: 400,
    totalFixedCost: 400,
    totalAllInSpend: 800,
    totalJobs: 10,
    blendedROAS: 2.5,
    blendedLtvCac: 4.1,
  },
  "/admin/dashboard/lead-funnel": {
    period: { label: "Month to Date" },
    sources: [
      { sourceKey: "google_ads", source: "Google Ads", isPaid: true, leads: 8, contacted: 7, estimate: 5, booked: 4, completed: 3, lost: 1, rates: { contactRate: 88, estimateRate: 63, bookRate: 50, completeRate: 38 } },
      { sourceKey: "organic", source: "Organic", isPaid: false, leads: 3, contacted: 2, estimate: 1, booked: 1, completed: 1, lost: 0, rates: { contactRate: 67, estimateRate: 33, bookRate: 33, completeRate: 33 } },
    ],
    stagesPresent: { contacted: true, estimate: true, booked: true },
    totals: { leads: 11, contacted: 9, estimate: 6, booked: 5, completed: 4, lost: 1, bookRate: 45, completeRate: 36 },
    paid: { leads: 8, contacted: 7, estimate: 5, booked: 4, completed: 3, lost: 1, bookRate: 50 },
    organic: { leads: 3, contacted: 2, estimate: 1, booked: 1, completed: 1, lost: 0, bookRate: 33 },
  },
};

function mockFetchWithFixtures() {
  adminFetch.mockImplementation((url) => {
    const key = String(url).split("?")[0];
    if (key in FIXTURES) return Promise.resolve(FIXTURES[key]);
    return Promise.resolve({});
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <DashboardPageV2 />
    </MemoryRouter>,
  );
}

describe("DashboardPageV2 sections", () => {
  beforeEach(() => {
    global.ResizeObserver = global.ResizeObserver || FakeResizeObserver;
    // This jsdom setup exposes a non-functional localStorage — stub a real one
    // so adminFirstName() can read the greeting name.
    const store = new Map([
      ["waves_admin_user", JSON.stringify({ name: "Waves Owner" })],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    });
    mockFetchWithFixtures();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the five command-center sections with jump-nav pills", async () => {
    renderPage();

    await screen.findByRole("heading", { name: "Dashboard", level: 1 });
    expect(document.querySelector('[data-ui-density="comfortable"]')).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    expect(screen.queryByText(/^Updated /)).not.toBeInTheDocument();

    // One anchor <section> per command-center section.
    // The first test pays for the cold load of every lazy section.
    await waitFor(() => expect(document.getElementById("cash")).toBeInTheDocument(), { timeout: 20000 });
    for (const id of ["today", "growth", "profit", "retention", "cash"]) {
      expect(document.getElementById(id)).toBeInTheDocument();
      expect(document.getElementById(id).tagName).toBe("SECTION");
    }

    // Jump-nav renders a pill per section (plus the section's own heading).
    const nav = screen.getByRole("navigation", { name: "Dashboard sections" });
    for (const label of ["Today", "Growth", "Profit", "Retention", "Cash"]) {
      expect(
        Array.from(nav.querySelectorAll("button")).some(
          (b) => b.textContent === label,
        ),
      ).toBe(true);
    }
  }, 30000);

  it("keeps the existing cards, re-homed into their sections", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });

    // TODAY — consolidated Alerts handoff + completion + collapsible extra reports
    expect(document.getElementById("today")).toContainElement(
      screen.getByText("Today's Completion"),
    );
    expect(document.getElementById("today")).toContainElement(
      screen.getByRole("link", { name: "Open alerts" }),
    );
    expect(document.getElementById("today")).toContainElement(
      screen.getByRole("link", { name: "Board alerts" }),
    );
    // The only screen that shows it.
    expect(document.getElementById("today")).toContainElement(
      screen.getByTestId("fill-open-hours-panel"),
    );
    expect(document.getElementById("today")).toContainElement(
      screen.getByText("Weekly ops scoreboard"),
    );
    expect(document.getElementById("today")).toContainElement(
      screen.getByText("Weekly Monday BI briefing"),
    );
    // GROWTH
    await screen.findByText("Google Reviews");
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Google Reviews"),
    );
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Organic search & website traffic"),
    );
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Sales capture"),
    );
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Marketing attribution"),
    );
    // Estimate funnel: pending row + per-requested-service outcomes
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Pending"),
    );
    // Lead funnel: card + a source row with visible low-sample pill
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Lead funnel"),
    );
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Low sample · n=3"),
    );
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("What leads asked for"),
    );
    // Channel ROI: the ad-dollars card's tabular twin — table renders with the
    // ad/fixed spend split visible on the row (never tooltip-only).
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Channel ROI"),
    );
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("$400 ad + $100 fixed"),
    );
    expect(document.getElementById("growth")).toContainElement(
      screen.getByText("Termite"),
    );
    // PROFIT — the adjusted-EBITDA bridge is its own card NEXT TO the margin
    // tiles (company-level vs job-level; never combined).
    expect(document.getElementById("profit")).toContainElement(
      screen.getByText("Tech Utilization"),
    );
    expect(document.getElementById("profit")).toContainElement(
      screen.getByText("Stops / Hour"),
    );
    expect(document.getElementById("profit")).toContainElement(
      screen.getByText("Service mix"),
    );
    expect(document.getElementById("profit")).toContainElement(
      screen.getByText("Adjusted EBITDA bridge"),
    );
    expect(document.getElementById("profit")).toContainElement(
      screen.getByText("Adjusted EBITDA"),
    );
    // Buyer view: six tiles under the alerts, the books margin beside the per-job one, AR days from the core-KPI feed.
    expect(document.getElementById("today")).toBeInTheDocument();
    expect(screen.getByLabelText("Buyer view")).toBeInTheDocument();
    expect(screen.getByText("Revenue, 12 months")).toBeInTheDocument();
    expect(screen.getByText("$120.0k")).toBeInTheDocument();
    // The scorecard above the fold repeats the recurring share, so the fold's figure is read inside the buyer view.
    expect(within(screen.getByLabelText("Buyer view")).getByText("61.2%")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "More scorecard numbers" })).getAllByRole("listitem")).toHaveLength(7);
    expect(screen.getByText("94.1%")).toBeInTheDocument();
    expect(screen.getByText(/per job at standard minutes 55.1%/)).toBeInTheDocument();
    expect(screen.getByText("$11.50")).toBeInTheDocument();
    // Office cost per stop: the stored-snapshot card, with the owner-time note while it is not counted.
    expect(document.getElementById("profit")).toContainElement(
      screen.getByText("per stop, last 2 months"),
    );
    expect(document.getElementById("profit")).toContainElement(
      screen.getByText(/Your own office time is not counted yet/),
    );
    // RETENTION — defaults to All recurring plans and toggles cleanly to Monthly dues (MRR)
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("Recurring plans trend"),
    );
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("Recurring plans movement"),
    );
    fireEvent.click(screen.getByRole("tab", { name: "Monthly dues (MRR)" }));
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("14d Re-Service (30d)"),
    );
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("MRR trend"),
    );
    // Net-MRR bridge: month strip + waterfall rows + in-progress flag
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("MRR bridge"),
    );
    // Churn Pareto card + always-visible unclassified share
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("Why customers leave"),
    );
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("42.9% unclassified"),
    );
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("Churned (1)"),
    );
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("in progress"),
    );
    expect(document.getElementById("retention")).toContainElement(
      screen.getByText("Retention by cohort"),
    );
    // CASH
    expect(document.getElementById("cash")).toContainElement(
      screen.getByText("Prepaid Owed"),
    );
    expect(document.getElementById("cash")).toContainElement(
      screen.getByText("May ’26 snapshot"),
    );
    // Unsent drafts are their own number, in red while any wait.
    expect(screen.getByText("Unsent Drafts").closest(".ui-card, [class*=rounded]")).toHaveTextContent("1 invoice, 3+ days old");
    expect(document.getElementById("cash")).toContainElement(
      screen.getByText("Cash forecast & runway"),
    );
    expect(document.getElementById("cash")).toContainElement(
      screen.getByText("Accounts receivable aging"),
    );
    expect(document.getElementById("cash")).toContainElement(
      screen.getByText("Billing health"),
    );
  }, 30000);

  it("moves the period selector into the sticky bar and switches periods", async () => {
    renderPage();
    await screen.findByRole("heading", { name: "Dashboard", level: 1 });

    const mtd = screen.getByRole("button", { name: "This month" });
    expect(mtd).toBeInTheDocument();

    adminFetch.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    // The period effects re-fetch core-kpis + the three attribution endpoints.
    await vi.waitFor(() => {
      const urls = adminFetch.mock.calls.map((c) => String(c[0]));
      expect(
        urls.some((u) => u.startsWith("/admin/dashboard/core-kpis?period=last_7")),
      ).toBe(true);
      expect(
        urls.some((u) => u.startsWith("/admin/dashboard/leads-by-source?period=last_7")),
      ).toBe(true);
    });
  });

  it("shows the dedicated admin-only state for a forbidden feed without retry controls", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    const forbidden = Object.assign(new Error("Forbidden"), { status: 403 });
    adminFetch.mockImplementation((path, options) => path.split("?")[0] === "/admin/dashboard"
      ? Promise.reject(forbidden) : fetchFixture(path, options));

    renderPage();

    expect(await screen.findByText("Dashboard access requires an admin account.")).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: "Try again" })).toHaveLength(0);
    expect(screen.queryByRole("navigation", { name: "Dashboard sections" })).not.toBeInTheDocument();
  });

  it("suppresses every retry control while a retry batch is already running", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => path.includes("/ebitda-bridge")
      ? Promise.reject(new Error("Unavailable")) : fetchFixture(path, options));
    renderPage();
    await screen.findByText("Could not load profitability.");
    await act(async () => {});
    const retry = screen.getAllByRole("button", { name: "Try again" })[0];
    const completedCalls = adminFetch.mock.calls.length;
    adminFetch.mockImplementation(() => new Promise(() => {}));

    fireEvent.click(retry);

    await waitFor(() => expect(screen.queryAllByRole("button", { name: "Try again" })).toHaveLength(0));
    expect(screen.queryByRole("button", { name: "Refresh", exact: true })).not.toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledTimes(completedCalls + 4);
    fireEvent.click(retry);
    expect(adminFetch).toHaveBeenCalledTimes(completedCalls + 4);
  });

  it.each(["/admin/dashboard", "/admin/dashboard/today-completion"])("gives wait guidance for exhausted rate limits on %s", async (limitedPath) => {
    const fetchFixture = adminFetch.getMockImplementation();
    const error = Object.assign(new Error("Slow down"), { status: 429, code: "RATE_LIMITED" });
    adminFetch.mockImplementation((path, options) => path.split("?")[0] === limitedPath
      ? Promise.reject(error) : fetchFixture(path, options));
    renderPage();
    await screen.findByText("Too many requests. The dashboard will retry automatically.");
    await act(async () => {});
    expect(screen.queryAllByRole("button", { name: "Try again" })).toHaveLength(0);
    expect(screen.queryByText(/Some dashboard data could not be refreshed/)).not.toBeInTheDocument();

    adminFetch.mockImplementation(fetchFixture);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.queryByText(/Too many requests/)).not.toBeInTheDocument());
  });

  it("keeps current-period KPI values visible after a failed refresh", async () => {
    renderPage();
    await screen.findByText("3/6 jobs");
    await act(async () => {});
    const fetchFixture = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => path.includes("/core-kpis")
      ? Promise.reject(new Error("Unavailable")) : fetchFixture(path, options));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await screen.findByText(/Previously loaded values may be out of date/);
    expect(screen.getByText("3/6 jobs")).toBeInTheDocument();
    expect(screen.queryByText("Failed to load KPIs for this period")).not.toBeInTheDocument();
  });

  it("keeps attribution visible when optional channel ROI is unavailable", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => {
      if (path.includes("/channel-roi")) return Promise.reject(new Error("Unavailable"));
      if (path.includes("/leads-by-source")) return Promise.resolve({ sources: [{ name: "Fixture source", sourceType: "organic", leads: 2, booked: 1, revenue: 100 }] });
      return fetchFixture(path, options);
    });
    renderPage();
    expect(await screen.findByText("Fixture source")).toBeInTheDocument();
    expect(await screen.findByText("Could not load channel ROI.")).toBeInTheDocument();
    expect(screen.queryByText("Could not load marketing attribution.")).not.toBeInTheDocument();
  });

  it("renders KPI history sparklines from the history response and removes them outside MTD", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => path.includes("/kpi-history")
      ? Promise.resolve({ days: 90, series: { completion_rate: [{ value: 40 }, { value: 50 }] } })
      : fetchFixture(path, options));
    renderPage();
    const label = await screen.findByText("Service Completion");
    await waitFor(() => expect(label.parentElement.querySelector("polyline")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    await waitFor(() => expect(within(document.getElementById("today")).getByText("Service Completion").parentElement.querySelector("polyline")).toBeNull());
  });

  it("hides the owner-only cash forecast card on 403 without locking non-owner admins out of the dashboard", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    const forbidden = Object.assign(new Error("Forbidden"), { status: 403 });
    adminFetch.mockImplementation((path, options) => {
      const key = path.split("?")[0];
      if (key === "/admin/dashboard/cash-runway") return Promise.reject(forbidden);
      if (key === "/admin/ads/capital-allocation") return Promise.resolve({ channels: [] });
      return fetchFixture(path, options);
    });

    renderPage();

    await screen.findByRole("heading", { name: "Dashboard", level: 1 });
    await waitFor(() => expect(screen.queryByText("Cash forecast & runway")).not.toBeInTheDocument());
    expect(screen.queryByText("Dashboard access requires an admin account.")).not.toBeInTheDocument();
    expect(screen.queryByText(/Some dashboard data could not be refreshed/)).not.toBeInTheDocument();
    expect(document.getElementById("cash")).toContainElement(screen.getByText("Billing health"));
  });

  it("says unavailable, never zero, for every number the server could not read", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    const answers = {
      "/admin/dashboard/core-kpis": {
        ...CORE_KPIS,
        momentum: null,
        ar: { days: null, open: null, overdueCount: null },
        retention: { pct: null, lost: null },
        leaderboard: null,
        sales: { ...CORE_KPIS.sales, callToBooking: null, inboundCalls: null },
        billing: {
          ...CORE_KPIS.billing, collectionFailed: true, collectionRate: null, issuedCount: 0,
          autopayPct: null, autopayCount: null, customerBase: null,
        },
      },
      "/admin/dashboard": {
        ...FIXTURES["/admin/dashboard"],
        kpis: { ...FIXTURES["/admin/dashboard"].kpis, googleReviewRating: null, googleReviewCount: null },
      },
      "/admin/dashboard/cash-runway": {
        ...FIXTURES["/admin/dashboard/cash-runway"],
        opening: { bank_usd: 15200, partial: true, card_owed_usd: null },
      },
      "/admin/dashboard/ops-scoreboard": {
        ...FIXTURES["/admin/dashboard/ops-scoreboard"],
        customerPickerConversion: { error: "unavailable" },
      },
    };
    const down = ["/admin/dashboard/sales-capture", "/admin/dashboard/revenue-by-city"];
    adminFetch.mockImplementation((path, options) => {
      const key = path.split("?")[0];
      if (down.includes(key)) return Promise.reject(new Error("down"));
      return key in answers ? Promise.resolve(answers[key]) : fetchFixture(path, options);
    });
    renderPage();

    // Both failed cards stay on the page and say so.
    expect(await screen.findByText("Could not load sales capture.", {}, { timeout: 20000 })).toBeInTheDocument();
    expect(screen.getByText("Could not load revenue by city.")).toBeInTheDocument();
    expect(screen.getByText("Could not load tech leaderboard.")).toBeInTheDocument();
    for (const label of [
      "Google Reviews", "Call → Booking", "Net Plan Revenue", "Net Customers", "Retention",
      "Collection Rate", "AR Days", "Autopay Coverage", "Card Balance Owed",
    ]) {
      const tile = screen.getAllByText(label).filter((node) => node.tagName !== "H2").map((node) => node.parentElement.textContent)
        .find((text) => text.startsWith(label) && text.includes("—"));
      expect(tile, label).toMatch(/unavailable$/);
    }
    expect(screen.getAllByText(/ · card balance not counted$/)).toHaveLength(2);
    expect(screen.getByText(/Online time-picker conversion/)).toHaveTextContent("unavailable");
  }, 30000);

  it("passes the alerts response's failed checks to the action inbox instead of All clear", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => path.includes("/dashboard/alerts")
      ? Promise.resolve({ asOf: "2026-11-05", alerts: [], failures: [{ id: "ar_overdue_60" }], hasCritical: false })
      : fetchFixture(path, options));
    renderPage();
    await waitFor(() => expect(within(document.getElementById("today")).getByText(/1 check couldn't run: invoices 60\+ days overdue/)).toBeInTheDocument());
    const today = document.getElementById("today");
    expect(within(today).getByText("incomplete")).toBeInTheDocument();
    expect(within(today).queryByText(/All clear/)).not.toBeInTheDocument();
  });

  it("counts the critical alerts in the Today summary, without the standing ones", async () => {
    const fetchFixture = adminFetch.getMockImplementation();
    adminFetch.mockImplementation((path, options) => path.includes("/dashboard/alerts")
      ? Promise.resolve({ alerts: [
        { id: "failed_payments", severity: "critical", label: "Failed payments", href: "/admin/invoices" },
        { id: "drafts", severity: "warn", label: "Drafts", href: "/admin/invoices" },
        { id: "backlog", severity: "critical", tier: "standing", label: "Backlog", href: "/admin/customers" },
      ] })
      : fetchFixture(path, options));
    renderPage();
    expect(await screen.findByText("2 open alerts · 1 critical · 0 overdue visits")).toBeInTheDocument();
  });

});
