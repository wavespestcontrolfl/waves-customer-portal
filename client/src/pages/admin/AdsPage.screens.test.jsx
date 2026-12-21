// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AdsPage from "./AdsPage";

vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));
vi.mock("./PPCDashboardPage", () => ({ default: () => <div>Existing PPC dashboard</div> }));

const CAMPAIGN = {
  id: "c1", campaign_name: "Waves Pest Control - GBP Search", campaign_type: "2", target_area: null,
  budget_mode: "stop", daily_budget_current: "0.05", daily_budget_base: "5.00",
  last7d: { spend: 0.3, conversionValue: 12, conversions: 1, clicks: 4, roas: 40, cpa: 0.3 },
};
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

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (url.endsWith("/admin/ads/gap-rule")) {
      return { ok: false, status: 404, json: async () => ({ error: "gap_rule_off" }) };
    }
    const data = url.endsWith("/campaigns")
      ? { campaigns: [CAMPAIGN, { ...CAMPAIGN, id: "c2", campaign_name: "Display test", campaign_type: "OUTCOME_LEADS", target_area: "Venice" }] }
      : url.endsWith("/route-fill") ? ROUTE_FILL : null;
    if (!data) throw new Error(`Unexpected fixture request: ${url}`);
    return { ok: true, json: async () => data };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = async (tab) => {
  render(<MemoryRouter initialEntries={[`/admin/ppc?tab=${tab}`]}><AdsPage /></MemoryRouter>);
};

it("Overview labels ad-platform value as reported, not revenue, drops Trend, and hides the numeric campaign type", async () => {
  await open("overview");
  expect(await screen.findByText("Reported value (7d)")).toBeInTheDocument();
  expect(screen.getByText("Google/Meta conversion value, not booked revenue")).toBeInTheDocument();
  expect(screen.getByText("Reported ROAS (7d)")).toBeInTheDocument();
  expect(screen.getByRole("columnheader", { name: "7d reported value" })).toBeInTheDocument();
  expect(screen.getByRole("columnheader", { name: "Reported ROAS" })).toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "Trend" })).not.toBeInTheDocument();
  expect(screen.queryByText("7-Day Revenue")).not.toBeInTheDocument();
  expect(screen.queryByText("Blended ROAS")).not.toBeInTheDocument();
  // enum digit "2" is mapped to its name; a null area prints nothing; a text type stays
  expect(screen.getByText("Search")).toBeInTheDocument();
  expect(screen.getByText("Venice • OUTCOME_LEADS")).toBeInTheDocument();
  expect(screen.queryByText(/•\s*2$/)).not.toBeInTheDocument();
});

it("Route Fill (and ?tab=capacity alias) shows watch-only status, shared pool, paused honesty, and stacked changes", async () => {
  await open("capacity");
  expect(await screen.findByText("Route Fill status")).toBeInTheDocument();
  expect(screen.getByText("Shared crew pool")).toBeInTheDocument();
  expect(screen.getByText("Paused in Google")).toBeInTheDocument();
  expect(screen.getByText("Verified · 32 ZIPs")).toBeInTheDocument();
  expect(screen.getByText("Real Google budget changes")).toBeInTheDocument();
  expect(screen.getByText("Oct 27, 2:00 PM ET")).toBeInTheDocument();
  expect(screen.getByText(/Spent to 1% stop \(\$5 to \$0\.05\/day\)/)).toBeInTheDocument();
  expect(screen.getByText("Sent to Google")).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});
