// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import { AdvisorTab } from "./AdsPage";

beforeEach(_resetAdminReadCacheForTests);

const CAMPAIGN = {
  id: 1, platform: "google_ads", campaign_type: "SEARCH", campaign_name: "Synthetic campaign 1",
  status: "active", daily_budget_current: 5,
  last7d: { spend: 0, conversionValue: 0, conversions: 0, clicks: 0, impressions: 0 },
  last30d: { spend: 46, conversionValue: 0, conversions: 2 },
};
const CAMPAIGN_ID = "11111111-1111-4111-8111-111111111111";

const REPORT_DATA = {
  grade: "B",
  overall_assessment: "Thin data: $46 and 2 conversions in 30 days.",
  model: "claude-fable-5-1",
  provider: "anthropic",
  recommendations: [
    {
      priority: "high", campaign: "Synthetic Search", campaign_id: CAMPAIGN_ID,
      action: "Raise the daily budget", reasoning: "Lost 40% impression share to budget at $5/day.",
      estimated_impact: "+2 clicks/day", apply_action: "increase_budget", apply_value: 8,
    },
    {
      priority: "medium", campaign: "Synthetic Search", action: "Add a negative keyword",
      reasoning: "3 clicks, $4.10, 0 conversions.", apply_action: "add_negative",
    },
  ],
  waste_alerts: [{ search_term: "synthetic waste term", spend: 4.1, conversions: 0, action: "add_negative" }],
  scaling_opportunities: [], capacity_warnings: [], insights: [],
};

function stubFetch({ report, history = [], onApply, onGenerate, loadFails, historyFails } = {}) {
  const fetchMock = vi.fn(async (url, options = {}) => {
    const json = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });
    if (url === "/api/admin/ads/campaigns") return json({ campaigns: [CAMPAIGN] });
    if (url === "/api/admin/ads/funnel?period=30d" || url === "/api/admin/ads/revenue-attribution?period=month") return json(null);
    if (url === "/api/admin/ads/sync-status") return json({ syncs: [] });
    if (url === "/api/admin/ads/advisor" && loadFails) return json({ error: "boom" }, false, 500);
    if (url === "/api/admin/ads/advisor") return json({ report: report === undefined ? { date: "2026-10-01", grade: "B", report_data: REPORT_DATA } : report });
    if (url === "/api/admin/ads/advisor/history" && historyFails) return json({ error: "boom" }, false, 500);
    if (url === "/api/admin/ads/advisor/history") return json({ reports: history });
    if (url === "/api/admin/ads/advisor/apply") return onApply ? onApply(options) : json({ applied: true, result: {} });
    if (url === "/api/admin/ads/advisor/generate") return onGenerate ? onGenerate(options) : json({ report: REPORT_DATA });
    if (url === "/api/admin/ads/negatives") return json({ error: "not_found" }, false, 404);
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function openAdvisor() {
  render(<AdvisorTab />);
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Ads page Advisor tab", () => {
  it("shows the report: grade, assessment, model, recommendations and waste alerts", async () => {
    stubFetch();
    await openAdvisor();
    expect(await screen.findByText(REPORT_DATA.overall_assessment)).toBeInTheDocument();
    expect(screen.getByText("B")).toBeInTheDocument();
    expect(screen.getByText(/Written by claude-fable-5-1 \(anthropic\)/)).toBeInTheDocument();
    expect(screen.getByText("Raise the daily budget")).toBeInTheDocument();
    expect(screen.getByText("Lost 40% impression share to budget at $5/day.")).toBeInTheDocument();
    expect(screen.getByText("Est. impact: +2 clicks/day")).toBeInTheDocument();
    expect(screen.getByText("synthetic waste term")).toBeInTheDocument();
    expect(screen.queryByText(/No recommendations today/)).not.toBeInTheDocument();
    // Empty secondary lists render no card.
    expect(screen.queryByText("Capacity warnings")).not.toBeInTheDocument();
    expect(screen.queryByText("Insights")).not.toBeInTheDocument();
  });

  it("shows a clear empty state when the advisor recommends nothing", async () => {
    stubFetch({ report: { date: "2026-10-01", grade: "B", report_data: { ...REPORT_DATA, recommendations: [], waste_alerts: [] } } });
    await openAdvisor();
    expect(await screen.findByText("No recommendations today")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
  });

  it("Apply confirms campaign + value, then POSTs the body the route expects and shows success", async () => {
    const fetchMock = stubFetch();
    await openAdvisor();
    fireEvent.click(await screen.findByRole("button", { name: /^Apply: increase budget to \$8\/day/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent('Set "Synthetic Search" daily budget to $8/day?');
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/advisor/apply"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Apply change" }));
    await screen.findByRole("button", { name: /^Applied at/ });
    const call = fetchMock.mock.calls.find(([url]) => url === "/api/admin/ads/advisor/apply");
    expect(call[1].method).toBe("POST");
    expect(JSON.parse(call[1].body)).toEqual({
      action: "increase_budget", campaignId: CAMPAIGN_ID, campaignName: "Synthetic Search",
      value: 8, reason: "Raise the daily budget",
    });
  });

  it("a declined confirm sends nothing; a route refusal shows inline and never reads as applied", async () => {
    const fetchMock = stubFetch({
      onApply: () => ({ ok: false, status: 422, json: async () => ({ applied: false, error: "Refusing a 3x move." }) }),
    });
    await openAdvisor();
    const button = await screen.findByRole("button", { name: /^Apply: increase budget/ });
    fireEvent.click(button);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/admin/ads/advisor/apply")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: "Apply change" }));
    expect(await screen.findByText("Refusing a 3x move.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Applied at/ })).not.toBeInTheDocument();
  });

  it("manual recommendations say 'Manual action' and carry no Apply button", async () => {
    stubFetch();
    await openAdvisor();
    await screen.findByText("Add a negative keyword");
    expect(screen.getByText(/Manual action:\s*add negative/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Apply/ })).toHaveLength(1);
  });

  it("Regenerate is disabled while running, shows a running note, and swaps in the new report", async () => {
    let release;
    stubFetch({
      onGenerate: () => new Promise((resolve) => {
        release = () => resolve({ ok: true, status: 200, json: async () => ({ report: { ...REPORT_DATA, overall_assessment: "Fresh report text." } }) });
      }),
    });
    await openAdvisor();
    const button = await screen.findByRole("button", { name: "Get advice" });
    fireEvent.click(button);
    const running = await screen.findByRole("button", { name: "Getting advice..." });
    expect(running).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(/few minutes/);
    release();
    expect(await screen.findByText("Fresh report text.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Get advice" })).not.toBeDisabled());
  });

  it("a failed Regenerate shows an inline alert and re-enables the button", async () => {
    stubFetch({ onGenerate: () => ({ ok: false, status: 500, json: async () => ({ error: "advice dispatch failed" }) }) });
    await openAdvisor();
    fireEvent.click(await screen.findByRole("button", { name: "Get advice" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Couldn't get advice: advice dispatch failed/);
    expect(screen.getByRole("button", { name: "Get advice" })).not.toBeDisabled();
  });
  it("a successful Regenerate clears a failed initial load's alert", async () => {
    stubFetch({ loadFails: true });
    await openAdvisor();
    expect(await screen.findByText("The advisor report did not load.")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Get advice" }));
    await waitFor(() => expect(screen.queryByText("The advisor report did not load.")).not.toBeInTheDocument());
  });

  // A run costs an AI call: a failed read must not read as "no reports, press Regenerate".
  it("a failed report read offers Retry and never says there are no reports", async () => {
    stubFetch({ loadFails: true });
    await openAdvisor();
    expect(await screen.findByRole("alert")).toHaveTextContent("The advisor report did not load.");
    expect(screen.queryByText("No Reports Yet")).not.toBeInTheDocument();
    expect(screen.queryByText(/Press "Regenerate"/)).not.toBeInTheDocument();

    const fetchMock = stubFetch();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(REPORT_DATA.overall_assessment)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/ads/advisor/history", expect.anything());
  });

  it("offers no Retry while a run is in progress", async () => {
    stubFetch({ historyFails: true, onGenerate: () => new Promise(() => {}) });
    await openAdvisor();
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Get advice" }));
    await screen.findByRole("button", { name: "Getting advice..." });
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("a double tap on Regenerate starts one run", async () => {
    let release;
    const fetchMock = stubFetch({
      onGenerate: () => new Promise((resolve) => {
        release = () => resolve({ ok: true, status: 200, json: async () => ({ report: REPORT_DATA }) });
      }),
    });
    const runs = () => fetchMock.mock.calls.filter(([url]) => url === "/api/admin/ads/advisor/generate");
    await openAdvisor();
    const button = await screen.findByRole("button", { name: "Get advice" });
    // Two taps in one tick: the second lands before the button re-renders as disabled.
    act(() => {
      button.click();
      button.click();
    });
    expect(runs()).toHaveLength(1);
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Get advice" })).toBeEnabled());
    expect(runs()).toHaveLength(1);
  });

  it("after Regenerate the previous reports are read again, so the replaced report is listed", async () => {
    const history = [
      { date: "2026-12-14", grade: "B", recommendation_count: 2, applied_count: 0 },
      { date: "2026-12-07", grade: "A", recommendation_count: 1, applied_count: 1 },
    ];
    stubFetch({
      report: { date: "2026-12-14", grade: "B", report_data: REPORT_DATA },
      history,
      onGenerate: () => {
        history.unshift({ date: "2026-12-21", grade: "A", recommendation_count: 2, applied_count: 0 });
        return { ok: true, status: 200, json: async () => ({ report: REPORT_DATA }) };
      },
    });
    await openAdvisor();
    expect(await screen.findByText("Dec 7")).toBeInTheDocument();
    expect(screen.queryByText("Dec 14")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Get advice" }));
    expect(await screen.findByText("Dec 14")).toBeInTheDocument();
    expect(screen.getByText("Dec 7")).toBeInTheDocument();
  });

  // Codex r2 on #5486: adminFetch does not check r.ok, so a history 500 body
  // ({error}) used to become an empty history with no signal.
  it("a failed history request shows an inline alert while the report still renders", async () => {
    stubFetch({ historyFails: true });
    await openAdvisor();
    expect(await screen.findByText(REPORT_DATA.overall_assessment)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Previous reports did not load.");
    expect(screen.queryByText(/The advisor report did not load/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("a healthy history request shows no alert", async () => {
    stubFetch();
    await openAdvisor();
    await screen.findByText(REPORT_DATA.overall_assessment);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it("with no recommendations but flagged items, the empty state points at them instead of 'nothing worth changing'", async () => {
    stubFetch({ report: { date: "2026-10-01", grade: "B", report_data: { ...REPORT_DATA, recommendations: [] } } });
    await openAdvisor();
    expect(await screen.findByText("See the flagged items below.")).toBeInTheDocument();
    expect(screen.queryByText(/nothing worth changing/)).not.toBeInTheDocument();
  });
  it("an N/A (advisor unavailable) report says no analysis ran, never 'nothing worth changing' (Codex r7)", async () => {
    stubFetch({ report: { date: "2026-10-01", grade: "N/A", report_data: {
      ...REPORT_DATA, grade: "N/A", overall_assessment: "AI advisor unavailable — no recommendations generated.",
      recommendations: [], waste_alerts: [], scaling_opportunities: [], capacity_warnings: [], seo_insights: [],
    } } });
    await openAdvisor();
    expect(await screen.findByText("No analysis today")).toBeInTheDocument();
    expect(screen.getByText(/did not analyse the campaigns/)).toBeInTheDocument();
    expect(screen.queryByText(/nothing worth changing/)).not.toBeInTheDocument();
  });

  it("removes the broken SWFL Keyword Planner and renders stacked waste alerts without a table", async () => {
    stubFetch();
    await openAdvisor();
    expect(await screen.findByText("Add a negative keyword")).toBeInTheDocument();
    expect(screen.getByText("synthetic waste term")).toBeInTheDocument();
    expect(screen.queryByText("SWFL Keyword Planner")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("formats ISO timestamps and plain calendar dates in the header and history without Invalid Date", async () => {
    stubFetch({
      report: { date: "2026-12-14T00:00:00.000Z", grade: "B", report_data: REPORT_DATA },
      history: [
        { date: "2026-12-14T00:00:00.000Z", grade: "B", recommendation_count: 2, applied_count: 0 },
        { date: "2026-12-07T00:00:00.000Z", grade: "A", recommendation_count: 1, applied_count: 1 },
        { date: "2026-11-30", grade: "C", recommendation_count: 3, applied_count: 0 },
      ],
    });
    await openAdvisor();
    expect(await screen.findByText("AI campaign advisor · Last run December 14, 2026")).toBeInTheDocument();
    expect(screen.getByText("Dec 7")).toBeInTheDocument();
    expect(screen.getByText("Nov 30")).toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });

  it("formats a plain calendar date in the header", async () => {
    stubFetch({
      report: { date: "2026-10-01", grade: "B", report_data: REPORT_DATA },
    });
    await openAdvisor();
    expect(await screen.findByText("AI campaign advisor · Last run October 1, 2026")).toBeInTheDocument();
  });

  it("falls back to 'Date unavailable' for malformed and impossible rollover dates", async () => {
    stubFetch({
      report: { date: "2026-02-31", grade: "B", report_data: REPORT_DATA },
      history: [
        { date: "2026-02-31", grade: "B", recommendation_count: 2, applied_count: 0 },
        { date: "not-a-date", grade: "B", recommendation_count: 1, applied_count: 0 },
        { date: "2026-02-29T00:00:00.000Z", grade: "B", recommendation_count: 0, applied_count: 0 },
      ],
    });
    await openAdvisor();
    expect(await screen.findByText("AI campaign advisor · Last run Date unavailable")).toBeInTheDocument();
    expect(screen.getAllByText("Date unavailable")).toHaveLength(2);
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Mar/)).not.toBeInTheDocument();
  });
});
