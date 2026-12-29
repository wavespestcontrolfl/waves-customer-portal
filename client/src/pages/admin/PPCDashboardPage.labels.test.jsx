// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PPCDashboardPage from "./PPCDashboardPage";

const campaign = (over) => ({
  id: 1, platform: "google_ads", campaign_type: "2", campaign_name: "Waves Pest Control - GBP Search",
  status: "active", budget_mode: "stop", daily_budget_current: 0.05, daily_budget_base: 5,
  last7d: { spend: 0.3, conversionValue: 12, conversions: 1, clicks: 4, impressions: 100 },
  last30d: { spend: 10, conversionValue: 20, conversions: 1 },
  ...over,
});

function mount(campaigns, charts = null) {
  vi.stubGlobal("fetch", vi.fn(async (url) => ({
    ok: true, status: 200,
    json: async () => (url === "/api/admin/ads/campaigns" ? { campaigns } : url.startsWith("/api/admin/ads/charts") ? charts : null),
  })));
  return render(<MemoryRouter><PPCDashboardPage /></MemoryRouter>);
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("says Active on a running campaign, and keeps an Inactive one behind Show inactive", async () => {
  mount([campaign(), campaign({ id: 5, campaign_name: "Paused Search", status: "paused" })]);
  expect(await screen.findByText("1 active · 1 inactive")).toBeInTheDocument();
  expect(screen.queryByText("Paused Search")).not.toBeInTheDocument();
  expect(screen.getByText("Active")).toHaveStyle({ color: "var(--waves-ring-quality)" });
  expect(screen.getByText("Active").querySelector(".ui-tag-dot--active")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show inactive" }));
  expect(screen.getByText("Paused Search")).toBeInTheDocument();
  expect(screen.getByText("Inactive").querySelector(".ui-tag-dot--active")).toBeNull();
});

it("puts a campaign's charts on its row, and leaves the row and its buttons when they cannot be read", async () => {
  const own = { buckets: [{ start: "2026-12-12", end: "2026-12-18", spend: 20, budget: 35 }], spend: 20, collected: 0, shown: 40, clicks: 8, leads: 1, booked: 0, sold: [], missed: null, searches: [] };
  const charts = { unit: "week", unfinished: false, buckets: own.buckets, campaigns: [], steps: { leads: 0, booked: 0, paid: 0 }, services: [], each: { 1: own } };
  const view = mount([campaign({ daily_budget_current: 5 })], charts);
  expect(await screen.findByRole("tablist", { name: "Waves Pest Control - GBP Search charts" })).toBeInTheDocument();
  expect(screen.getByText("Nothing collected yet from $20 in ads")).toBeInTheDocument();
  expect(screen.getByText("$5 a day")).toBeInTheDocument();
  view.unmount();
  mount([campaign({ id: 9 })]);
  expect(await screen.findByRole("button", { name: /^Budget for/ })).toBeInTheDocument();
  expect(screen.queryByRole("tablist", { name: /GBP Search charts/ })).not.toBeInTheDocument();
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
  expect(screen.queryByText("Search")).not.toBeInTheDocument();
  expect(screen.getByText("Venice · Leads · $0.05 a day")).toBeInTheDocument();
  expect(screen.getByText("Bradenton · Local Services · $0.05 a day")).toBeInTheDocument();
});
