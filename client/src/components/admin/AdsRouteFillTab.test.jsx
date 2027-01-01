// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import AdsRouteFillTab from "./AdsRouteFillTab";

beforeEach(_resetAdminReadCacheForTests);

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

function healthyPayload(overrides = {}) {
  return {
    status: "watch_only",
    gates: { routeFillLive: false, budgetLivePush: true, effectiveMode: "watch_only", lastRunMode: "watch_only", mismatch: false },
    health: { lastStatus: "succeeded", isStale: false, ageMinutes: 14, consecutiveFailures: 0, lastError: null },
    window: { at: "2026-12-20T18:00:00.000Z", startDate: "2026-12-20", endDate: "2027-01-02" },
    portfolio: {
      status: "ok",
      monthKey: "2026-12",
      monthSpend: 2140,
      capDollars: 4500,
      warnDollars: 3600,
      pctOfCap: 48,
      tripped: false,
      latched: false,
      isFloor: false,
      byPlatform: { google_ads: 940, google_lsa: 1200, facebook: 0 },
      alertableStaleJobs: [],
      scopeNote: "Watch-only mode: does not auto-pause campaigns; review and pause manually if reached. Other Search ads, LSA, and Meta spend separately.",
    },
    capacityPool: {
      sharedPool: true,
      openStops: 38,
      staffedCapacity: 102,
      bookedStops: 64,
      sundayOpen: 14,
      stopThreshold: 6,
      runThreshold: 12,
    },
    campaigns: [
      {
        id: "c-pest",
        line: "pest",
        campaignName: "Waves Pest Search - Route Fill",
        pausedInGoogle: true,
        dailyBudgetBase: 1,
        maxClickDollars: 15,
        cpaCeilingDollars: 400,
        decision: { action: "base", reason: "38 open stops" },
        config: { verified: true, ok: true, currentZips: 32, expectedZips: 32, nonSearch: false, error: null },
        cpaGuard: { status: "no_recorded_warning", spend: null, ceilingDollars: 400 },
        lowStreak: { count: 0, neededChecks: 2 },
        recoveryHold: { active: false, missingAnchor: false, earliestRestoreAt: null, restoreCeilingDollars: null },
        ownerHold: { active: false },
        stopPending: false,
      },
      {
        id: "c-lawn",
        line: "lawn",
        campaignName: "Waves Lawn Search - Route Fill",
        pausedInGoogle: true,
        dailyBudgetBase: 1,
        maxClickDollars: 10,
        cpaCeilingDollars: 400,
        decision: { action: "base", reason: "38 open stops" },
        config: { verified: false, ok: false, currentZips: null, expectedZips: 32, nonSearch: false, error: null },
        cpaGuard: { status: "no_recorded_warning", spend: null, ceilingDollars: 400 },
        lowStreak: { count: 0, neededChecks: 2 },
        recoveryHold: { active: false, missingAnchor: false, earliestRestoreAt: null, restoreCeilingDollars: null },
        ownerHold: { active: false },
        stopPending: false,
      },
    ],
    watchOnlySummary: { windowDays: 14, totalChecks: 42, wouldChangeCount: 3 },
    recentBudgetChanges: [],
    ...overrides,
  };
}

let routes;
beforeEach(() => {
  routes = {
    "GET /admin/ads/route-fill": () => json(healthyPayload()),
    "GET /admin/ads/gap-rule": () => json({ error: "gap_rule_off" }, 404),
    "GET /admin/ads/lsa-simulation": () => json(null),
  };
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, opts = {}) => {
      const key = `${opts.method || "GET"} ${url.replace(/^\/api/, "")}`;
      const handler = routes[key];
      if (!handler) throw new Error(`Unexpected request: ${key}`);
      return handler();
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AdsRouteFillTab", () => {
  it("a problem in the LSA simulation never hides the Route Fill status", async () => {
    routes["GET /admin/ads/lsa-simulation"] = () => json({ error: "down" }, 500);
    render(<AdsRouteFillTab />);
    expect(await screen.findByText(/The LSA simulation did not load: down/)).toBeInTheDocument();
    expect(screen.getByText("Route Fill status")).toBeInTheDocument();
  });

  it("renders healthy watch-only state with honest Paused in Google status, $400 cost guard, and shared pool", async () => {
    render(<AdsRouteFillTab />);
    expect(await screen.findByText("Route Fill status")).toBeInTheDocument();
    expect(screen.getByText("Watch only")).toBeInTheDocument();
    expect(screen.getByText("Off")).toBeInTheDocument();
    expect(screen.getByText("$2,140, under cap")).toBeInTheDocument();
    expect(screen.getByText("38 stops are open in the next 14 days")).toBeInTheDocument();
    expect(screen.getByText("Ads used 48% of this month's $4,500 cap")).toBeInTheDocument();
    expect(screen.getByText("$1,200")).toBeInTheDocument();
    expect(screen.getByText("12 or more open stops")).toBeInTheDocument();
    expect(screen.getByText("Sunday openings, not staffed").nextElementSibling).toHaveTextContent("14");
    expect(screen.getAllByText("Paused in Google")).toHaveLength(2);

    const pest = screen.getByTestId("route-fill-campaign-pest");
    expect(within(pest).getByText(/Campaign stays paused in Google; no change sent/)).toBeInTheDocument();
    expect(within(pest).getByText("$1/day · max click $15")).toBeInTheDocument();
    expect(within(pest).getByText("Verified · 32 ZIPs")).toBeInTheDocument();
    expect(within(pest).getByText("90d cost guard ($400 limit)")).toBeInTheDocument();
    expect(within(pest).getByText("No recorded warning")).toBeInTheDocument();

    const lawn = screen.getByTestId("route-fill-campaign-lawn");
    expect(within(lawn).getByText("$1/day · max click $10")).toBeInTheDocument();
    expect(within(lawn).getByText("Not checked yet")).toBeInTheDocument();
    expect(screen.queryByText("Real Google budget changes")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("counts one check and one change as one", async () => {
    routes["GET /admin/ads/route-fill"] = () => json(healthyPayload({ watchOnlySummary: { windowDays: 14, totalChecks: 1, wouldChangeCount: 1 } }));
    render(<AdsRouteFillTab />);
    expect(await screen.findByText("1 check, 1 change suggested")).toBeInTheDocument();
  });

  it("surfaces all P0/P1 failure states, floor spend wording, low streak, and 24h recovery hold", async () => {
    routes["GET /admin/ads/route-fill"] = () =>
      json(
        healthyPayload({
          status: "mode_mismatch",
          gates: { routeFillLive: true, budgetLivePush: true, effectiveMode: "live", lastRunMode: "watch_only", mismatch: true },
          health: { lastStatus: "failed", isStale: true, ageMinutes: 195, consecutiveFailures: 2, lastError: "Capacity query timed out" },
          portfolio: {
            status: "sync_stale",
            monthKey: "2026-12",
            monthSpend: 3920,
            capDollars: 4500,
            warnDollars: 3600,
            pctOfCap: 87,
            tripped: false,
            latched: false,
            isFloor: true,
            byPlatform: { google_ads: 2020, google_lsa: 1900, facebook: 0 },
            alertableStaleJobs: ["meta-ads-performance"],
            scopeNote: "Auto-pauses Route Fill search campaigns when reached.",
          },
          campaigns: [
            {
              id: "c-pest",
              line: "pest",
              campaignName: "Waves Pest Search - Route Fill",
              pausedInGoogle: false,
              dailyBudgetBase: 50,
              maxClickDollars: 15,
              cpaCeilingDollars: 400,
              decision: { action: "stop", reason: "4 open stops" },
              config: { verified: true, ok: false, currentZips: 31, expectedZips: 32, nonSearch: false, error: "31 of 32 ZIPs matched" },
              cpaGuard: { status: "latched", spend: 840, ceilingDollars: 400 },
              lowStreak: { count: 1, neededChecks: 2 },
              recoveryHold: { active: true, missingAnchor: false, earliestRestoreAt: "2026-12-21T16:00:00.000Z", restoreCeilingDollars: 50 },
              ownerHold: { active: true, mode: "stop", until: "2026-12-28" },
              stopPending: true,
            },
            {
              id: "c-lawn",
              line: "lawn",
              campaignName: "Waves Lawn Search - Route Fill",
              pausedInGoogle: false,
              dailyBudgetBase: 40,
              maxClickDollars: 10,
              cpaCeilingDollars: 400,
              decision: { action: "stop", reason: "No anchor" },
              config: { verified: true, ok: false, nonSearch: true, error: "Channel type changed" },
              cpaGuard: { status: "warning_500", spend: 525, ceilingDollars: 400 },
              lowStreak: { count: 0, neededChecks: 2 },
              recoveryHold: { active: false, missingAnchor: true, earliestRestoreAt: null, restoreCeilingDollars: null },
              ownerHold: { active: false },
              stopPending: false,
            },
          ],
        }),
      );
    render(<AdsRouteFillTab />);
    expect(await screen.findByText("Mode mismatch")).toBeInTheDocument();
    expect(screen.getByText("Route Fill check is stale")).toBeInTheDocument();
    expect(screen.getByText("Latest Route Fill check failed")).toBeInTheDocument();
    expect(screen.getByText("Live switch changed since the last check")).toBeInTheDocument();
    expect(screen.getByText("Spend sync stale (raises blocked)")).toBeInTheDocument();
    expect(screen.getByText("At least $3,920, sync stale")).toBeInTheDocument();
    expect(screen.getByText(/stop ordered, not confirmed/)).toBeInTheDocument();
    expect(screen.getByText(/90-day cost guard locked/)).toBeInTheDocument();
    expect(screen.getAllByText(/Google setup drift \(raises blocked\)/)).toHaveLength(2);
    expect(screen.getByText(/missing recovery anchor/)).toBeInTheDocument();
    expect(screen.getByText("1 of 2 checks")).toBeInTheDocument();
    expect(screen.getByText(/max \$50\/d/)).toBeInTheDocument();
    expect(screen.getByText(/Held off until Dec 28/)).toBeInTheDocument();
    expect(screen.getByText("Warning ($525 · 0 wins)")).toBeInTheDocument();
  });

  it("never says Unavailable: a campaign outside the last check and a spend that could not be read say so", async () => {
    const payload = healthyPayload();
    payload.portfolio = { ...payload.portfolio, status: "unavailable", monthSpend: null, error: null };
    payload.campaigns[0].cpaGuard = { status: "unavailable", spend: null, ceilingDollars: 400 };
    routes["GET /admin/ads/route-fill"] = () => json(payload);
    render(<AdsRouteFillTab />);
    expect(await screen.findByText("Not in the last check")).toBeInTheDocument();
    expect(screen.getByText("Could not be read")).toBeInTheDocument();
    expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
  });

  it("shows a real error with Try again when the status read fails", async () => {
    let fail = true;
    routes["GET /admin/ads/route-fill"] = () => (fail ? json({ error: "db offline" }, 503) : json(healthyPayload()));
    render(<AdsRouteFillTab />);
    expect(await screen.findByText(/Route Fill status did not load: db offline/)).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Route Fill status")).toBeInTheDocument();
  });

  it("renders stacked real Google budget changes with a Load button and zero sideways table", async () => {
    const changes = Array.from({ length: 6 }, (_, i) => ({
      createdAt: `2026-12-${String(10 + i).padStart(2, "0")}T15:00:00.000Z`,
      campaignName: `Route Fill ${i + 1}`,
      previousMode: "base",
      newMode: "stop",
      previousBudget: 50,
      newBudget: 0.5,
      trigger: "auto",
      reason: `Change reason ${i + 1}`,
      googleAdsUpdated: true,
    }));
    routes["GET /admin/ads/route-fill"] = () => json(healthyPayload({ recentBudgetChanges: changes }));
    render(<AdsRouteFillTab />);
    expect(await screen.findByText(/Route Fill 1/)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(/Route Fill 6/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(screen.getByText(/Route Fill 6/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
  });

  it("never shows the legacy 7-day Gap-fill editor even when GATE_ADS_GAP_RULE is on, and shows active manual holds release-only", async () => {
    routes["GET /admin/ads/gap-rule"] = () =>
      json({
        mode: "shadow",
        settings: { weekday_limit: 8, saturday_limit: 6, sunday_limit: 0, window_days: 7, run_at_open: 5, stop_below_open: 2 },
        window: { start: "2026-12-20", end: "2026-12-26", total_stops: 20, total_limit: 40, total_open: 20, days: [] },
        decision: { mode: "base", reason: "20 open" },
        campaigns: [
          {
            id: "legacy-1",
            campaign_name: "Legacy Campaign",
            budget_mode: "stop",
            daily_budget_current: 0.05,
            daily_budget_base: 5,
            hold: { mode: "stop", until: "2026-12-28", set_at: "2026-12-19T14:00:00Z", set_by: "owner" },
          },
        ],
      });
    render(<AdsRouteFillTab />);
    expect(await screen.findByText("Active budget holds")).toBeInTheDocument();
    expect(screen.getByText("Legacy Campaign")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to automatic" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Weekday limit")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save settings" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Keep ads off until this date" })).not.toBeInTheDocument();
  });

  it("distinguishes manual pause from automatic pause in the monthly spend cap alert", async () => {
    routes["GET /admin/ads/route-fill"] = () =>
      json(healthyPayload({
        gates: { routeFillLive: false, budgetLivePush: true, effectiveMode: "shadow", lastRunMode: "shadow", mismatch: false },
        portfolio: { status: "tripped", monthKey: "2026-12", monthSpend: 4550, capDollars: 4500, warnDollars: 3600, pctOfCap: 101, tripped: true, latched: true, isFloor: false, byPlatform: { google_ads: 4550 }, alertableStaleJobs: [], scopeNote: "Watch-only mode." },
      }));
    render(<AdsRouteFillTab />);
    expect(await screen.findByText(/Watch-only mode does not auto-pause campaigns; review and pause manually/)).toBeInTheDocument();
    expect(screen.queryByText(/Route Fill campaigns auto-pause/)).not.toBeInTheDocument();
  });

  it("reloads Route Fill status after releasing an active manual hold", async () => {
    let held = true;
    routes["GET /admin/ads/route-fill"] = () =>
      json(healthyPayload({
        campaigns: [{
          ...healthyPayload().campaigns[0],
          ownerHold: held ? { active: true, mode: "stop", until: "2026-12-28" } : { active: false },
        }],
      }));
    routes["GET /admin/ads/gap-rule"] = () =>
      json({
        mode: "off",
        campaigns: held ? [{ id: "c-pest", campaign_name: "Waves Pest Search - Route Fill", budget_mode: "stop", daily_budget_current: 0.05, daily_budget_base: 5, hold: { mode: "stop", until: "2026-12-28" } }] : [],
      });
    routes["DELETE /admin/ads/campaigns/c-pest/hold"] = () => { held = false; return json({ ok: true }); };
    render(<AdsRouteFillTab />);
    expect(await screen.findByText(/Held off until Dec 28/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back to automatic" }));
    fireEvent.click(await screen.findByRole("button", { name: "Release hold" }));
    await waitFor(() => expect(screen.queryByText(/Held off until Dec 28/)).not.toBeInTheDocument());
  });

  it("shows skipped recovery explicitly when manual Google budget edit blocked restore", async () => {
    routes["GET /admin/ads/route-fill"] = () =>
      json(healthyPayload({
        campaigns: [{
          ...healthyPayload().campaigns[0],
          pausedInGoogle: false,
          decision: { action: "base", reason: "38 open stops — restoring base", push: { skipped: "manual_budget_edit" }, pushSkipped: "manual_budget_edit" },
        }],
      }));
    render(<AdsRouteFillTab />);
    expect(await screen.findByText(/Recovery skipped: manual Google budget edit detected; keeping current budget/)).toBeInTheDocument();
    expect(screen.queryByText(/restoring base/)).not.toBeInTheDocument();
  });
});
