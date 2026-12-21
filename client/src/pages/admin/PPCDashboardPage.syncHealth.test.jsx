// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PPCDashboardPage from "./PPCDashboardPage";

const CAMPAIGN = {
  id: 1, platform: "google_ads", campaign_type: "SEARCH", campaign_name: "Synthetic campaign 1",
  status: "active", daily_budget_current: 10,
  last7d: { spend: 0, conversionValue: 0, conversions: 0, clicks: 0, impressions: 0 },
  last30d: { spend: 10, conversionValue: 20, conversions: 1 },
};

function stubFetch(routes) {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const r = routes[url] || { ok: true, body: null };
    return { ok: r.ok, status: r.status || (r.ok ? 200 : 500), json: async () => r.body };
  }));
}
const ok = (body) => ({ ok: true, body });

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("PPC dashboard load errors and Integrations hub link", () => {
  it("shows an inline error instead of the empty state when the campaigns load fails", async () => {
    stubFetch({ "/api/admin/ads/campaigns": { ok: false, status: 403, body: { error: "Forbidden" } } });
    render(<PPCDashboardPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Couldn't load campaigns/);
    expect(screen.queryByText("No Campaigns Yet")).not.toBeInTheDocument();
  });

  it("still shows paid source results with no synced campaigns", async () => {
    stubFetch({
      "/api/admin/ads/campaigns": ok({ campaigns: [] }),
      "/api/admin/ads/results?period=90d": ok({
        rows: [{ date: "2026-12-15", campaign: "(no campaign)", platform: "google_lsa", leads: 1 }], totals: { leads: 1 },
      }),
    });
    render(<PPCDashboardPage />);
    expect(await screen.findByRole("button", { name: "Show days for (no campaign) · Google LSA" })).toBeInTheDocument();
  });

  it("shows no alert when every load succeeds and links to Settings > Integrations for ad sync status", async () => {
    stubFetch({ "/api/admin/ads/campaigns": ok({ campaigns: [CAMPAIGN] }) });
    render(<PPCDashboardPage />);
    await screen.findByText("Google Search Ads");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Open Integrations" });
    expect(link).toHaveAttribute("href", "/admin/settings?tab=integrations&category=ads");
  });
});
