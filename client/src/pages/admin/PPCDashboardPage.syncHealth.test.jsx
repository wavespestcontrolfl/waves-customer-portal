// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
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
const CHARTS_URL = "/api/admin/ads/charts?period=90d";
const CHARTS = ok({
  unit: "week", unfinished: false, buckets: [{ start: "2026-12-12", end: "2026-12-18", spend: 400, budget: 500 }],
  campaigns: [{ key: "google_lsa", name: null, platform: "google_lsa", spend: 0, leads: 1, costKnown: false }],
  steps: { leads: 1, booked: 0, paid: 0 }, services: [{ name: "Pest Control", leads: 1 }],
});

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("PPC dashboard load errors and Integrations hub link", () => {
  it("a failed campaigns read says so instead of the empty state, keeps the other cards, and retries", async () => {
    const routes = { "/api/admin/ads/campaigns": { ok: false, status: 403, body: { error: "Forbidden" } }, [CHARTS_URL]: CHARTS };
    stubFetch(routes);
    const reads = (url) => fetch.mock.calls.filter(([called]) => called === url);
    render(<MemoryRouter><PPCDashboardPage /></MemoryRouter>);
    expect(await screen.findByRole("alert")).toHaveTextContent("Campaigns did not load.");
    expect(screen.queryByText("0 active")).not.toBeInTheDocument();
    // Ad health and Call matching have their own reads: one failed read does not hide them.
    // The health card starts its read just after it appears, so wait for it.
    await waitFor(() => expect(reads("/api/admin/ads/health")).toHaveLength(1));
    expect(screen.getByRole("link", { name: "Open call matching" })).toBeInTheDocument();

    routes["/api/admin/ads/campaigns"] = ok({ campaigns: [CAMPAIGN] });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Synthetic campaign 1")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // The retry read campaigns only: the other cards stayed in place.
    expect(reads("/api/admin/ads/health")).toHaveLength(1);
    expect(reads(CHARTS_URL)).toHaveLength(1);
  });

  it("still shows the charts with no synced campaigns", async () => {
    stubFetch({ "/api/admin/ads/campaigns": ok({ campaigns: [] }), [CHARTS_URL]: CHARTS });
    render(<MemoryRouter><PPCDashboardPage /></MemoryRouter>);
    expect(await screen.findByText("You spent $400, $100 under budget")).toBeInTheDocument();
    expect(screen.getByText("Google LSA, campaign not known")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Campaigns" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open call matching" })).toBeInTheDocument();
  });

  it("reads the charts again for another time, and says so when they cannot be read", async () => {
    stubFetch({ "/api/admin/ads/campaigns": ok({ campaigns: [CAMPAIGN] }), [CHARTS_URL]: CHARTS, "/api/admin/ads/charts?period=6m": { ok: false } });
    render(<MemoryRouter><PPCDashboardPage /></MemoryRouter>);
    await screen.findByText("You spent $400, $100 under budget");
    fireEvent.change(screen.getByRole("combobox", { name: "Time" }), { target: { value: "6m" } });
    expect(await screen.findByText("The charts could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByText("You spent $400, $100 under budget")).not.toBeInTheDocument();
    expect(screen.getByText("Synthetic campaign 1")).toBeInTheDocument();
  });

  it("shows no alert when every load succeeds", async () => {
    stubFetch({ "/api/admin/ads/campaigns": ok({ campaigns: [CAMPAIGN] }), [CHARTS_URL]: CHARTS });
    render(<MemoryRouter><PPCDashboardPage /></MemoryRouter>);
    await screen.findByText("Synthetic campaign 1");
    expect(await screen.findByText("You spent $400, $100 under budget")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
