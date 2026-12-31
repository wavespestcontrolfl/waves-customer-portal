// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetAdminReadCacheForTests } from "../../../lib/adminReadCache";
import SocialAnalytics from "./SocialAnalytics";

const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const routeFetch = ({ analytics }) => fetch.mockImplementation(analytics);

beforeEach(() => {
  _resetAdminReadCacheForTests();
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-admin-token" });
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Social dashboard", () => {
  it("shows an error with retry on a 503, not the empty state", async () => {
    let calls = 0;
    routeFetch({
      analytics: async () => {
        calls += 1;
        return calls === 1
          ? response({ error: "down" }, 503)
          : response({ byPlatform: { facebook: { total: 1, success: 1, failed: 0, skipped: 0 } }, summary: {} });
      },
    });
    render(<SocialAnalytics />);
    expect(await screen.findByText(/Analytics unavailable/)).toBeInTheDocument();
    expect(screen.queryByText("No analytics data yet")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("No posts failed")).toBeInTheDocument());
  });

  it("keeps the empty message for a successful empty response", async () => {
    routeFetch({ analytics: async () => response(null) });
    render(<SocialAnalytics />);
    expect(await screen.findByText("No analytics data yet")).toBeInTheDocument();
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
  });

  it("shows the skipped count beside each platform's numbers", async () => {
    routeFetch({
      analytics: async () => response({
        byPlatform: { linkedin: { total: 1, success: 0, failed: 0, skipped: 1 } },
        summary: {},
      }),
    });
    render(<SocialAnalytics />);
    expect(await screen.findByText("1 skipped")).toBeInTheDocument();
  });

  it("shows every place we post week by week, including the ones with nothing yet", async () => {
    routeFetch({
      analytics: async () => response({
        weeklyPosts: [
          { week: "2026-11-01", posts: 3, platforms: { gbp: 2, twitter: 1 } },
          { week: "2026-11-08", posts: 0, platforms: {} },
          { week: "2026-11-15", posts: 1, platforms: { gbp: 1 } },
        ],
        summary: {},
      }),
    });
    render(<SocialAnalytics />);
    await screen.findByText("Google Business gets the most posts");
    expect(screen.getAllByLabelText(/^Week of/).map((point) => point.getAttribute("aria-label"))).toEqual([
      "Week of Nov 1: 3 posts", "Week of Nov 8: 0 posts", "Week of Nov 15: 1 post",
    ]);
    expect(screen.getAllByRole("img", { name: / by week: / }).map((row) => row.getAttribute("aria-label"))).toEqual([
      "Google Business by week: Nov 1: 2, Nov 15: 1", "Facebook by week: no posts", "Instagram by week: no posts",
      "LinkedIn by week: no posts", "X (Twitter) by week: Nov 1: 1", "YouTube by week: no posts", "TikTok by week: no posts",
    ]);
    expect(screen.getByText("Not connected yet")).toBeInTheDocument();
  });

  it("names every result for a platform and only the reactions a post has", async () => {
    routeFetch({
      analytics: async () => response({
        byPlatform: { gbp: { total: 9, success: 5, failed: 2, skipped: 0, draft: 1, scheduled: 1 } },
        summary: { totalPosts: 9, published: 5, engagementSyncedPosts: 1, successRate: 56, postsPerWeek: 0.8, mostActivePlatform: "gbp", engagementRanked: true },
        topPosts: [
          { id: 1, title: "Ant post", publishedAt: "2026-11-02T15:00:00Z", engagement: { likes: 1, comments: 2, shares: null, score: 7 } },
          { id: 2, title: "New post", publishedAt: "2026-11-03T15:00:00Z", engagement: null },
        ],
      }),
    });
    render(<SocialAnalytics />);
    expect(await screen.findByText("Google Business has all the failed posts")).toBeInTheDocument();
    expect(screen.getByText("5 posted, 2 failed, 1 scheduled, 1 draft")).toBeInTheDocument();
    expect(screen.getByText("11/2/2026, 1 like, 2 comments")).toBeInTheDocument();
    expect(screen.getByText("Score 7")).toBeInTheDocument();
    expect(screen.getByText("New post").closest("li")).not.toHaveTextContent(/like/);
  });

  it("draws a chart when it scrolls into view, with its numbers readable before that", async () => {
    let reach;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback) { reach = () => callback([{ isIntersecting: true }]); }
      observe(node) { if (!node) throw new TypeError("nothing to watch"); }
      disconnect() {}
    });
    routeFetch({
      analytics: async () => response({ byPlatform: { gbp: { total: 5, success: 5 } }, summary: {} }),
    });
    render(<SocialAnalytics />);
    const chart = (await screen.findByText("5 posted")).closest("[data-chart-draw]");
    expect(chart).toHaveAttribute("data-chart-draw", "wait");
    expect(chart).toHaveTextContent("5 posted");
    act(() => reach());
    expect(chart).toHaveAttribute("data-chart-draw", "go");
  });
});
