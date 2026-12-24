// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PPCDashboardPage from "./PPCDashboardPage";

const campaign = (over) => ({
  id: 1, platform: "google_ads", campaign_type: "2", campaign_name: "Waves Pest Control - GBP Search",
  status: "active", budget_mode: "stop", daily_budget_current: 0.05, daily_budget_base: 5,
  last7d: { spend: 0.3, conversionValue: 12, conversions: 1, clicks: 4, impressions: 100 },
  last30d: { spend: 10, conversionValue: 20, conversions: 1 },
  ...over,
});

function mount(campaigns) {
  vi.stubGlobal("fetch", vi.fn(async (url) => ({
    ok: true, status: 200,
    json: async () => (url === "/api/admin/ads/campaigns" ? { campaigns } : null),
  })));
  return render(<PPCDashboardPage />);
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("labels ad-platform numbers as reported (Google and Meta) and measures the budget against base, not the $0.05 Stop budget", async () => {
  mount([campaign()]);
  expect(await screen.findByText("Reported value (7d)")).toBeInTheDocument();
  expect(screen.getByText("ad-platform conversion value, not booked revenue")).toBeInTheDocument();
  expect(screen.getByText("Reported ROAS")).toBeInTheDocument();
  expect(screen.getByText("Cost per reported conversion")).toBeInTheDocument();
  expect(screen.queryByText("7-Day Revenue")).not.toBeInTheDocument();
  expect(screen.queryByText("Cost Per Lead")).not.toBeInTheDocument();
  expect(screen.queryByText("Waves PPC command center")).not.toBeInTheDocument();
  expect(screen.queryByText("Google Ads and Meta Ads — synced daily")).not.toBeInTheDocument();
  // $5/day base x 7 = $35.00, not 0.05 x 7 = $0.35
  expect(screen.getByText("of $35.00 base budget")).toBeInTheDocument();
  expect(screen.getByText("1 active")).toBeInTheDocument();
});

it("falls back to the current budget when base is unset, and counts active campaigns", async () => {
  mount([campaign({ daily_budget_base: null, daily_budget_current: 2 }), campaign({ id: 2, campaign_name: "Second" })]);
  expect(await screen.findByText("2 active")).toBeInTheDocument();
  expect(screen.getByText("of $49.00 base budget")).toBeInTheDocument();
});

it("shows the Local Service Ads card only when an LSA campaign exists", async () => {
  const first = mount([campaign()]);
  await screen.findByText("Google Search Ads");
  expect(screen.queryByText("Google LSA")).not.toBeInTheDocument();
  first.unmount();
  mount([campaign(), campaign({ id: 3, platform: "google_lsa", campaign_type: "google_lsa", campaign_name: "LSA" })]);
  expect(await screen.findByText("Google LSA")).toBeInTheDocument();
});

it("keeps the combined totals platform-neutral when a Meta campaign is active", async () => {
  mount([
    campaign(),
    campaign({
      id: 4, platform: "facebook", campaign_type: "OUTCOME_LEADS", campaign_name: "Meta Leads",
      budget_mode: "base", daily_budget_current: 10, daily_budget_base: 10,
      last7d: { spend: 20, conversionValue: 40, conversions: 2, clicks: 9, impressions: 300 },
    }),
  ]);
  // Combined KPIs name no platform: Google $0.30 + Meta $20.00 spend, $12 + $40 value.
  expect(await screen.findByText("Reported value (7d)")).toBeInTheDocument();
  expect(screen.getByText("Reported ROAS")).toBeInTheDocument();
  expect(screen.queryByText(/Google-reported/)).not.toBeInTheDocument();
  expect(screen.getByText("$20.30")).toBeInTheDocument();
  expect(screen.getByText("of $105.00 base budget")).toBeInTheDocument();
});

// 10-29 Ads screen audit #2: spend from a campaign paused in Google Ads stays
// in the 7-day totals; the budget yardstick counts active campaigns only.
it("keeps a paused campaign's 7-day spend in the totals and leaves its budget out", async () => {
  mount([
    campaign(),
    campaign({
      id: 5, campaign_name: "Paused Search", status: "paused",
      last7d: { spend: 20, conversionValue: 40, conversions: 2, clicks: 9, impressions: 300 },
    }),
  ]);
  // $0.30 active + $20.00 paused spend, against the active campaign's $5 x 7 base budget.
  expect(await screen.findByText("$20.30")).toBeInTheDocument();
  expect(screen.getByText("of $35.00 base budget")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Show paused" })).toBeInTheDocument();
  expect(screen.queryByText("Paused Search")).not.toBeInTheDocument();
});

it("suppresses distorted CPL/CPA when an LSA campaign has performance_max_present (P1-4)", async () => {
  mount([
    campaign({
      id: 9,
      platform: "google_lsa",
      campaign_type: "google_lsa",
      campaign_name: "Local Service Ads",
      performanceMaxPresent: true,
      cpaUnavailable: true,
      last7d: { spend: 100, conversionValue: 0, conversions: 5, clicks: 0, impressions: 0, cpa: null },
      last30d: { spend: 300, conversionValue: 0, conversions: 15, cpa: null },
    }),
  ]);
  expect(await screen.findByText("unavailable: LSA includes PMax")).toBeInTheDocument();
  expect(screen.queryByText("$20.00")).not.toBeInTheDocument();
  expect(screen.queryByText("$--")).not.toBeInTheDocument();
});

it("keeps 30-day service and city breakdowns collapsed by default with platform-neutral labels and no table", async () => {
  mount([
    campaign({ id: 1, platform: "facebook", service_category: "Pest Control", target_area: "Bradenton", last30d: { spend: 100, conversionValue: 400, conversions: 4 } }),
    campaign({ id: 2, service_category: "Lawn Care", target_area: "Sarasota", performanceMaxPresent: true, last30d: { spend: 200, conversionValue: 300, conversions: 5 } }),
  ]);
  const toggle = await screen.findByRole("button", { name: "Show breakdown" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Bradenton")).not.toBeInTheDocument();
  expect(screen.queryByText("Pest Control")).not.toBeInTheDocument();

  fireEvent.click(toggle);
  expect(screen.getByText("By service")).toBeInTheDocument();
  expect(screen.getByText("By city")).toBeInTheDocument();
  expect(screen.getByText("Pest Control")).toBeInTheDocument();
  expect(screen.getByText("Lawn Care")).toBeInTheDocument();
  expect(screen.getByText("Bradenton")).toBeInTheDocument();
  expect(screen.getByText("Sarasota")).toBeInTheDocument();
  expect(screen.getAllByText("$25.00")).toHaveLength(2);
  expect(screen.queryByText("$40.00")).not.toBeInTheDocument();
  expect(screen.getAllByText("Reported value").length).toBeGreaterThanOrEqual(4);
  // The two Google cards above say "Google value"; a breakdown row can be Meta, so it must not.
  expect(within(toggle.closest('[data-qa="breakdowns-30d-card"]')).queryByText("Google value")).not.toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});

it("shows a badge only for the Spent and Stop budget modes, and the channel in plain words, on Dashboard campaign rows", async () => {
  mount([
    campaign({ id: 1, campaign_name: "Search A", budget_mode: "stop", campaign_type: "2", target_area: null }),
    campaign({ id: 2, campaign_name: "Search B", budget_mode: "spent", campaign_type: "OUTCOME_LEADS", target_area: "Venice" }),
    campaign({ id: 3, campaign_name: "Search C", budget_mode: "base", campaign_type: "11", target_area: "Bradenton" }),
  ]);
  expect(await screen.findByText("Stop")).toBeInTheDocument();
  expect(screen.getByText("Spent")).toBeInTheDocument();
  expect(screen.queryByText("Base")).not.toBeInTheDocument();
  expect(screen.getByText("Search")).toBeInTheDocument();
  expect(screen.getByText("Venice · Leads")).toBeInTheDocument();
  expect(screen.getByText("Bradenton · Local Services")).toBeInTheDocument();
});
