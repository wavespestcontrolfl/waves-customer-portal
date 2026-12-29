// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PPCDashboardPage from "../../pages/admin/PPCDashboardPage";

const campaign = {
  id: "c-1", platform: "google_ads", campaign_type: "2", campaign_name: "Search A", status: "active",
  budget_mode: "base", daily_budget_current: "5.00", daily_budget_base: "5.00", last7d: {}, last30d: {},
};
let posts;
function mount(campaigns, answer) {
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    if (options.method === "POST") {
      posts.push([url, JSON.parse(options.body)]);
      const { status = 200, body } = answer;
      return { ok: status < 400, status, json: async () => body };
    }
    return { ok: true, status: 200, json: async () => (url === "/api/admin/ads/campaigns" ? { campaigns } : null) };
  }));
  return render(<MemoryRouter><PPCDashboardPage /></MemoryRouter>);
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("offers the buttons on Google Search campaigns only", async () => {
  mount([campaign, { ...campaign, id: "c-2", platform: "google_lsa", campaign_name: "Google LSA" }, { ...campaign, id: "c-3", platform: "facebook", campaign_name: "Meta" }]);
  expect(await screen.findByRole("button", { name: "Pause Search A" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Google LSA|Meta/ })).not.toBeInTheDocument();
});

it("pauses only after a yes, then offers Start on the same row", async () => {
  mount([campaign, { ...campaign, id: "c-4", campaign_name: "Search B" }], { body: { campaign: { status: "paused" } } });
  fireEvent.click(await screen.findByRole("button", { name: "Pause Search A" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(posts).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Pause Search A" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Pause" }));
  expect(await screen.findByRole("button", { name: "Start Search A" })).toBeInTheDocument();
  expect(posts).toEqual([["/api/admin/ads/campaigns/c-1/pause", {}]]);
  expect(screen.getByText("1 active · 1 inactive")).toBeInTheDocument();
});

it("leaves the campaign running and says so when Google does not confirm the pause", async () => {
  mount([campaign], { status: 502, body: { error: "Google Ads did not confirm the pause. Nothing changed." } });
  fireEvent.click(await screen.findByRole("button", { name: "Pause Search A" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Pause" }));
  expect(await screen.findByText("Google Ads did not confirm the pause. Nothing changed.")).toBeInTheDocument();
  expect(screen.getByText("1 active")).toBeInTheDocument();
});

it("warns when only the portal changed", async () => {
  mount([{ ...campaign, platform_campaign_id: "123" }], { body: { campaign: { status: "paused" }, googleAdsUpdated: false } });
  fireEvent.click(await screen.findByRole("button", { name: "Pause Search A" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Pause" }));
  expect(await screen.findByText(/^Changed in the portal only\./)).toBeInTheDocument();
});

it("turns a weekly amount into the daily one Google takes, and shows the month before saving", async () => {
  mount([campaign], { body: { newBudget: 10, effectiveBudget: 10 } });
  fireEvent.click(await screen.findByRole("button", { name: "Budget for Search A" }));
  const save = screen.getByRole("button", { name: "Save" });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Dollars a week"), { target: { value: "70" } });
  expect(screen.getByLabelText("Dollars a day")).toHaveValue("10.00");
  expect(screen.getByText("Google can charge up to $304.00 a month.")).toBeInTheDocument();
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(posts).toEqual([["/api/admin/ads/campaigns/c-1/budget", { budget: 10 }]]);
  expect(screen.getByText("Budget/day").parentElement).toHaveTextContent("$10.00");
});

it.each(["", "0", "-5", "5x", "1.234"])("does not save %j as a budget", async (typed) => {
  mount([campaign]);
  fireEvent.click(await screen.findByRole("button", { name: "Budget for Search A" }));
  fireEvent.change(screen.getByLabelText("Dollars a day"), { target: { value: typed } });
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
});

it("keeps the typed budget and shows the reason when Google refuses it", async () => {
  mount([campaign], { status: 502, body: { applied: false, error: "Google Ads refused the budget update." } });
  fireEvent.click(await screen.findByRole("button", { name: "Budget for Search A" }));
  fireEvent.change(screen.getByLabelText("Dollars a day"), { target: { value: "8" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Google Ads refused the budget update.")).toBeInTheDocument();
  expect(screen.getByLabelText("Dollars a day")).toHaveValue("8");
  expect(screen.getByText("Budget/day").parentElement).toHaveTextContent("$5.00");
});

it("says what Google still runs when the campaign is held down", async () => {
  mount([{ ...campaign, budget_mode: "stop", daily_budget_current: "0.05" }], { body: { newBudget: 8, effectiveBudget: 0.08 } });
  fireEvent.click(await screen.findByRole("button", { name: "Budget for Search A" }));
  fireEvent.change(screen.getByLabelText("Dollars a day"), { target: { value: "8" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText(/Google stays at \$0\.08 a day/)).toBeInTheDocument();
});
