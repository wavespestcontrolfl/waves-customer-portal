// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdsFunnelAttributionCard from "./AdsFunnelAttributionCard";

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AdsFunnelAttributionCard", () => {
  it("starts collapsed and loads funnel stages and revenue by source when opened", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.endsWith("/admin/ads/funnel?period=30d")) {
        return json({ funnel: { lead: 40, booked: 28, completed: 22, lost: 6 }, totalLeads: 40, totalRevenue: 7200, roas: 3.6 });
      }
      if (url.endsWith("/admin/ads/revenue-attribution?period=month")) {
        return json({ totalRevenue: 7200, sources: [{ source: "Google Ads", revenue: 5000, roas: 4.1 }, { source: "Local Service Ads", revenue: 2200, roas: 2.9 }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AdsFunnelAttributionCard />);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Show funnel & sources" }));

    expect(await screen.findByText("22 of 40 ad leads became finished jobs")).toBeInTheDocument();
    expect(screen.getAllByText("40")).toHaveLength(2);
    expect(screen.getByText("$7,200.00")).toBeInTheDocument();
    expect(screen.getByText("3.6x")).toBeInTheDocument();
    expect(screen.getByText("Google Ads brings in the most, 69% of revenue")).toBeInTheDocument();
    expect(screen.getByText("Google Ads")).toBeInTheDocument();
    expect(screen.getByText("$5,000.00")).toBeInTheDocument();
    expect(screen.getByText("4.1x ROAS")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("surfaces a failed load with Try again while keeping the section that succeeded", async () => {
    let failFunnel = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url.endsWith("/admin/ads/funnel?period=30d")) {
        return failFunnel ? json({ error: "boom" }, 500) : json({ funnel: { lead: 5 }, totalLeads: 5, totalRevenue: 900, roas: 3 });
      }
      return json({ totalRevenue: 900, sources: [{ source: "Google Ads", sourceKey: "google_ads", revenue: 900, roas: 3 }, { source: "Unattributed (web)", sourceKey: "website", revenue: 0 }] });
    }));

    render(<AdsFunnelAttributionCard />);
    fireEvent.click(screen.getByRole("button", { name: "Show funnel & sources" }));
    expect(await screen.findByText(/Couldn't load funnel/)).toBeInTheDocument();
    // The half that failed shows the error only, never "no data yet".
    expect(screen.queryByText("No leads from ads in the last 30 days.")).not.toBeInTheDocument();
    expect(screen.queryByText("Acquisition funnel")).not.toBeInTheDocument();
    expect(screen.getByText("Google Ads")).toBeInTheDocument();
    expect(screen.getByText("Google Ads").parentElement.querySelector("img")).not.toBeNull();
    expect(screen.getByText("Unattributed (web)").parentElement.querySelector("img")).toBeNull();

    failFunnel = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Acquisition funnel")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load funnel/)).not.toBeInTheDocument();
  });
});
