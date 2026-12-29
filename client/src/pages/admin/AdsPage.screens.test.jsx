// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import AdsPage from "./AdsPage";

beforeEach(_resetAdminReadCacheForTests);

vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));
vi.mock("./PPCDashboardPage", () => ({ default: () => <div>Existing PPC dashboard</div> }));

const ROUTE_FILL = {
  status: "watch_only",
  gates: { routeFillLive: false, budgetLivePush: true, effectiveMode: "watch_only", lastRunMode: "watch_only", mismatch: false },
  health: { lastStatus: "succeeded", isStale: false, ageMinutes: 10, consecutiveFailures: 0, lastError: null },
  window: { at: "2026-12-20T18:00:00.000Z", startDate: "2026-12-20", endDate: "2027-01-02" },
  portfolio: { status: "ok", monthKey: "2026-12", monthSpend: 1800, capDollars: 4500, warnDollars: 3600, pctOfCap: 40, tripped: false, latched: false, isFloor: false, byPlatform: { google_ads: 900, google_lsa: 900, facebook: 0 }, alertableStaleJobs: [], scopeNote: "Watch-only mode." },
  capacityPool: { sharedPool: true, openStops: 38, staffedCapacity: 102, bookedStops: 64, sundayOpen: 14, stopThreshold: 6, runThreshold: 12 },
  campaigns: [{
    id: "c1", line: "pest", campaignName: "Waves Pest Search - Route Fill", pausedInGoogle: true,
    dailyBudgetBase: 1, maxClickDollars: 15, cpaCeilingDollars: 400,
    decision: { action: "base", reason: "38 open stops" },
    config: { verified: true, ok: true, currentZips: 32, expectedZips: 32, nonSearch: false, error: null },
    cpaGuard: { status: "no_recorded_warning", spend: null, ceilingDollars: 400 },
    lowStreak: { count: 0, neededChecks: 2 },
    recoveryHold: { active: false, missingAnchor: false, earliestRestoreAt: null, restoreCeilingDollars: null },
    ownerHold: { active: false }, stopPending: false,
  }],
  watchOnlySummary: { windowDays: 14, totalChecks: 12, wouldChangeCount: 1 },
  recentBudgetChanges: [{
    createdAt: "2026-10-27T18:00:00.000Z", campaignName: "Waves Pest Search - Route Fill",
    previousMode: "spent", newMode: "stop", previousBudget: 5, newBudget: 0.05,
    reason: "Low open stops", trigger: "auto", googleAdsUpdated: true,
  }],
};

const SERVICE_LINES = {
  totalLeads: 14,
  byBucket: [{
    bucket: "recurring", leads: 14, booked: 10, completed: 9, leadToBookRate: 71.4, bookToCompleteRate: 90,
    adSpend: 600, costPerLead: 42.86, costPerBookedJob: 60, completedRevenue: 2400,
    roas: 4, avgTicket: 267, grossMargin: 65, ltvToCAC: 14, verdict: "Strong return",
    services: ["General Pest"],
  }],
  bySpecificService: [{
    service: "General Pest", leads: 14, booked: 10, closeRate: 71.4, adSpend: 600,
    cpa: 60, avgTicket: 267, roas: 4, ltvROAS: 14, margin: 65,
  }],
};

const CALL_BRIDGE = {
  configured: true,
  targetNumber: { formatted: "(941) 318-7612" },
  summary: { googleCalls: 4, ready: 1, alreadyBridged: 2, crmMainLineCalls: 5 },
  matches: [{
    confidence: 95, status: "ready",
    googleCall: { resourceName: "gc/1", startLabel: "Dec 20, 2:10 PM", durationSeconds: 95, callerAreaCode: "941", campaignName: "Pest Search", adGroupName: "Ants" },
    callLog: { fromPhone: "(941) 555-0100", customerName: "Test Caller" },
  }],
  recentMainLineCalls: [{ id: 1, fromPhone: "(941) 555-0100", customerName: "Test Caller", durationSeconds: 95, source: "google_ads" }],
};

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (url.endsWith("/admin/ads/gap-rule")) {
      return { ok: false, status: 404, json: async () => ({ error: "gap_rule_off" }) };
    }
    const data = url.endsWith("/route-fill")
      ? ROUTE_FILL
      : url.includes("/service-lines?")
        ? SERVICE_LINES
        : url.includes("/call-bridge?")
          ? CALL_BRIDGE
          : null;
    if (!data) throw new Error(`Unexpected fixture request: ${url}`);
    return { ok: true, json: async () => data };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = async (tab) => {
  render(<MemoryRouter initialEntries={[`/admin/ppc?tab=${tab}`]}><AdsPage /></MemoryRouter>);
};

it("maps legacy ?tab=overview to Dashboard", async () => {
  await open("overview");
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Overview" })).not.toBeInTheDocument();
});

it("Route Fill (and ?tab=capacity alias) shows watch-only status, shared pool, paused honesty, and stacked changes", async () => {
  await open("capacity");
  expect(await screen.findByText("Route Fill status")).toBeInTheDocument();
  expect(screen.getByText("Normal budget").nextElementSibling).toHaveTextContent("or more open stops");
  expect(screen.getByText("Paused in Google")).toBeInTheDocument();
  expect(screen.getByText("Verified · 32 ZIPs")).toBeInTheDocument();
  expect(screen.getByText("Real Google budget changes")).toBeInTheDocument();
  expect(screen.getByText("Oct 27, 2:00 PM ET")).toBeInTheDocument();
  expect(screen.getByText(/Spent to 1% stop \(\$5 to \$0\.05\/day\)/)).toBeInTheDocument();
  expect(screen.getByText("Sent to Google")).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});

it("Services renders stacked buckets, stacked per-service list, and collapsed Funnel & sources with zero tables", async () => {
  await open("service-lines");
  expect(await screen.findByText("Recurring programs")).toBeInTheDocument();
  expect(screen.getByText("By service")).toBeInTheDocument();
  expect(screen.getByText("General Pest")).toBeInTheDocument();
  expect(screen.getByText("Funnel & sources (30 days)")).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});

it("Services: a recurring bucket with no LTV:CAC shows no verdict about LTV:CAC", async () => {
  const bucket = { ...SERVICE_LINES.byBucket[0], ltvToCAC: null, verdict: "Monitor: LTV:CAC could improve" };
  const oneTime = { ...SERVICE_LINES.byBucket[0], bucket: "one_time_entry", ltvToCAC: null, verdict: "Profitable entry point" };
  fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ ...SERVICE_LINES, byBucket: [bucket, oneTime] }) }));
  await open("service-lines");

  expect(await screen.findByText("Recurring programs")).toBeInTheDocument();
  expect(screen.queryByText(/LTV:CAC could improve/)).not.toBeInTheDocument();
  // Other buckets are judged on return, so their verdict stays.
  expect(screen.getByText("Profitable entry point")).toBeInTheDocument();
});

it("Call Bridge sub-view stays reachable via ?tab=call-bridge and renders stacked lists with zero tables", async () => {
  await open("call-bridge");
  expect(await screen.findByText("Bridge queue")).toBeInTheDocument();
  expect(screen.getByText("Pest Search")).toBeInTheDocument();
  expect(screen.getByText("Ready · 95%")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});
