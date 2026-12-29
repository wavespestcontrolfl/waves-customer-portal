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

function mount(campaigns) {
  vi.stubGlobal("fetch", vi.fn(async (url) => ({
    ok: true, status: 200,
    json: async () => (url === "/api/admin/ads/campaigns" ? { campaigns } : null),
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

it("shows no cost per action for Local Services when Performance Max ran beside it", async () => {
  mount([campaign({ platform: "google_lsa", campaign_type: "google_lsa", performanceMaxPresent: true, last7d: { spend: 100, conversionValue: 0, conversions: 5, clicks: 0, impressions: 0 } })]);
  expect((await screen.findByText("CPA")).parentElement).toHaveTextContent("CPA--");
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
  expect(screen.getByText("Venice · Leads")).toBeInTheDocument();
  expect(screen.getByText("Bradenton · Local Services")).toBeInTheDocument();
});
