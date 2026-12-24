// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
const RESULTS_URL = "/api/admin/ads/results?period=90d";
const NO_RESULTS = ok({ rows: [], totals: { leads: 0 } });

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("PPC dashboard load errors and Integrations hub link", () => {
  it("a failed campaigns read says so instead of the empty state, keeps the other cards, and retries", async () => {
    const routes = { "/api/admin/ads/campaigns": { ok: false, status: 403, body: { error: "Forbidden" } }, [RESULTS_URL]: NO_RESULTS };
    stubFetch(routes);
    const reads = (url) => fetch.mock.calls.filter(([called]) => called === url);
    render(<PPCDashboardPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Campaigns did not load.");
    expect(screen.queryByText("0 active")).not.toBeInTheDocument();
    // Ad health and Call matching have their own reads: one failed read does not hide them.
    // The health card starts its read just after it appears, so wait for it.
    await waitFor(() => expect(reads("/api/admin/ads/health")).toHaveLength(1));
    expect(screen.getByRole("link", { name: "Open call matching" })).toBeInTheDocument();

    routes["/api/admin/ads/campaigns"] = ok({ campaigns: [CAMPAIGN] });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Google Search Ads")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // The retry read campaigns only: the other cards stayed in place.
    expect(reads("/api/admin/ads/health")).toHaveLength(1);
    expect(reads(RESULTS_URL)).toHaveLength(1);
  });

  it("still shows paid source results with no synced campaigns", async () => {
    stubFetch({
      "/api/admin/ads/campaigns": ok({ campaigns: [] }),
      [RESULTS_URL]: ok({
        rows: [{ date: "2026-12-15", campaign: "(no campaign)", platform: "google_lsa", leads: 1 }], totals: { leads: 1 },
      }),
    });
    render(<PPCDashboardPage />);
    expect(await screen.findByRole("button", { name: "Show days for (no campaign) · Google LSA" })).toBeInTheDocument();
    // No campaigns: the card keeps its title and count, and there is no "none yet" card.
    expect(screen.getByRole("heading", { name: "Campaigns" })).toBeInTheDocument();
    expect(screen.getByText("0 active")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open call matching" })).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("/api/admin/ads/health", expect.anything());
  });

  it("shows no alert when every load succeeds and links to Integrations for ad sync status", async () => {
    stubFetch({ "/api/admin/ads/campaigns": ok({ campaigns: [CAMPAIGN] }), [RESULTS_URL]: NO_RESULTS });
    render(<PPCDashboardPage />);
    await screen.findByText("Google Search Ads");
    expect(await screen.findByText("No ad spend or leads in this period.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Open Integrations" });
    expect(link).toHaveAttribute("href", "/admin/settings?tab=integrations&category=ads");
  });
});
