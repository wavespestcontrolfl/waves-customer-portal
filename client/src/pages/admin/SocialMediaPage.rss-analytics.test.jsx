// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

vi.mock("./ContentCalendar", () => ({ default: () => <div>Calendar fixture</div> }));

import SocialMediaPage from "./SocialMediaPage";

function renderTab(tab) {
  return render(
    <MemoryRouter initialEntries={[`/admin/social-media?tab=${tab}`]}>
      <SocialMediaPage />
    </MemoryRouter>,
  );
}

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Shared fixtures for the page chrome; each test overrides one route.
function baseFixture(path) {
  if (path === "/admin/social-media/status") {
    return { automation: { enabled: true, paused: false }, platforms: {} };
  }
  if (path === "/admin/social-media/stats") return { total: 0, published: 0, failed: 0, last7d: 0 };
  if (path.startsWith("/admin/social-media/history")) return { posts: [] };
  if (path === "/admin/social-media/health") return { credentials: [] };
  if (path === "/admin/social-media/alerts") return { active: false };
  if (path === "/admin/social-media/autonomous/status") return { enabled: true, channels: [] };
  return undefined;
}

function routeFetch(overrides) {
  fetch.mockImplementation(async (url, options = {}) => {
    const path = String(url).replace(/^\/api/, "");
    const key = `${options.method || "GET"} ${path}`;
    if (overrides[key]) return overrides[key]();
    const base = baseFixture(path);
    if (base !== undefined) return response(base);
    throw new Error(`Unexpected synthetic request: ${key}`);
  });
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-admin-token" });
  vi.stubGlobal("fetch", vi.fn());
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RSS tab", () => {
  it("shows an error with retry on a 503, not the empty state", async () => {
    let calls = 0;
    routeFetch({
      "GET /admin/social-media/rss": async () => {
        calls += 1;
        return calls === 1
          ? response({ error: "down" }, 503)
          : response({ items: [{ title: "Synthetic post", link: "https://example.test/p", posted: false }] });
      },
    });
    renderTab("rss");
    expect(await screen.findByText(/RSS feed unavailable: HTTP 503/)).toBeInTheDocument();
    expect(screen.queryByText("No RSS items found")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Synthetic post")).toBeInTheDocument();
  });

  it("keeps the empty message for a successful empty response", async () => {
    routeFetch({ "GET /admin/social-media/rss": async () => response({ items: [] }) });
    renderTab("rss");
    expect(await screen.findByText("No RSS items found")).toBeInTheDocument();
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
  });

  async function runCheck(result) {
    routeFetch({
      "GET /admin/social-media/rss": async () => response({ items: [] }),
      "POST /admin/social-media/check-rss": async () => response(result),
    });
    renderTab("rss");
    fireEvent.click(await screen.findByRole("button", { name: "Check & Auto-Publish New" }));
  }

  it("does not say published for a skipped-only check, and shows the reason", async () => {
    await runCheck({
      processed: 1, published: 0, skipped: 1, failed: 0,
      results: [{ item: "Synthetic post", success: false, platforms: [{ platform: "all", skipped: "Automation is paused" }] }],
    });
    expect(
      await screen.findByText("RSS check done: 0 published, 1 skipped, 0 failed (Automation is paused)"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/new post\(s\) published/)).not.toBeInTheDocument();
  });

  it("reports a failed item with its error", async () => {
    await runCheck({
      processed: 1, published: 0, skipped: 0, failed: 1,
      results: [{ item: "Synthetic post", success: false, platforms: [{ platform: "facebook", success: false, error: "token expired" }] }],
    });
    expect(
      await screen.findByText("RSS check done: 0 published, 0 skipped, 1 failed (token expired)"),
    ).toBeInTheDocument();
  });

  it("reports mixed counts without a reason when something published", async () => {
    await runCheck({
      processed: 3, published: 1, skipped: 1, failed: 1,
      results: [{ item: "a", error: "boom" }],
    });
    expect(await screen.findByText("RSS check done: 1 published, 1 skipped, 1 failed")).toBeInTheDocument();
  });

  it("says no new items when nothing was attempted, and names a locked run", async () => {
    await runCheck({ processed: 0, published: 0, skipped: 0, failed: 0, results: [] });
    expect(await screen.findByText("RSS check done: no new items")).toBeInTheDocument();
    cleanup();
    await runCheck({ processed: 0, published: 0, skipped: 0, failed: 0, results: [], locked: true });
    expect(await screen.findByText("RSS check skipped: another RSS check is running")).toBeInTheDocument();
  });
});

describe("Analytics tab", () => {
  it("shows an error with retry on a 503, not the empty state", async () => {
    let calls = 0;
    routeFetch({
      "GET /admin/social-media/analytics": async () => {
        calls += 1;
        return calls === 1
          ? response({ error: "down" }, 503)
          : response({ byPlatform: { facebook: { total: 1, success: 1, failed: 0, skipped: 0 } }, summary: {} });
      },
    });
    renderTab("analytics");
    expect(await screen.findByText(/Analytics unavailable/)).toBeInTheDocument();
    expect(screen.queryByText("No analytics data yet")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("Platforms")).toBeInTheDocument());
  });

  it("keeps the empty message for a successful empty response", async () => {
    routeFetch({ "GET /admin/social-media/analytics": async () => response(null) });
    renderTab("analytics");
    expect(await screen.findByText("No analytics data yet")).toBeInTheDocument();
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
  });

  it("shows the skipped count beside each platform's numbers", async () => {
    routeFetch({
      "GET /admin/social-media/analytics": async () => response({
        byPlatform: { linkedin: { total: 1, success: 0, failed: 0, skipped: 1 } },
        summary: {},
      }),
    });
    renderTab("analytics");
    expect((await screen.findByText("Skipped")).closest("li")).toHaveTextContent("Skipped 1");
  });

  it("shows every place we post week by week, including the ones with nothing yet", async () => {
    routeFetch({
      "GET /admin/social-media/analytics": async () => response({
        weeklyPosts: [
          { week: "2026-11-01", posts: 3, platforms: { gbp: 2, twitter: 1 } },
          { week: "2026-11-08", posts: 0, platforms: {} },
          { week: "2026-11-15", posts: 1, platforms: { gbp: 1 } },
        ],
        summary: {},
      }),
    });
    renderTab("analytics");
    await screen.findByText("Posts each week");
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
      "GET /admin/social-media/analytics": async () => response({
        byPlatform: { gbp: { total: 9, success: 5, failed: 2, skipped: 0, draft: 1, scheduled: 1 } },
        summary: { totalPosts: 9, published: 5, engagementSyncedPosts: 1, successRate: 56, postsPerWeek: 0.8, mostActivePlatform: "gbp", engagementRanked: true },
        topPosts: [
          { id: 1, title: "Ant post", publishedAt: "2026-11-02T15:00:00Z", engagement: { likes: 1, comments: 2, shares: null, score: 7 } },
          { id: 2, title: "New post", publishedAt: "2026-11-03T15:00:00Z", engagement: null },
        ],
      }),
    });
    renderTab("analytics");
    expect(await screen.findByText("9 posts, 5 published (56%), 0.8 a week, most on Google Business")).toBeInTheDocument();
    const platform = screen.getByText("Posted").closest("ul");
    expect(within(platform).getAllByRole("listitem").map((part) => part.textContent)).toEqual(["Posted 5", "Failed 2", "Scheduled 1", "Draft 1"]);
    expect(screen.getByText("11/2/2026, 1 like, 2 comments")).toBeInTheDocument();
    expect(screen.getByText("Score 7")).toBeInTheDocument();
    expect(screen.getByText("1 post with data. A like scores 1, a comment 3, a share 5.")).toBeInTheDocument();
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
      "GET /admin/social-media/analytics": async () => response({ byPlatform: { gbp: { total: 5, success: 5 } }, summary: {} }),
    });
    renderTab("analytics");
    const chart = (await screen.findByText("Posted")).closest("[data-chart-draw]");
    expect(chart).toHaveAttribute("data-chart-draw", "wait");
    expect(chart).toHaveTextContent("Posted 5");
    act(() => reach());
    expect(chart).toHaveAttribute("data-chart-draw", "go");
  });
});
