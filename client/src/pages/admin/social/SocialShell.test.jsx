// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import SocialMediaPage from "../SocialMediaPage";

vi.mock("./SocialVideos", () => ({ default: () => null }));

const API = "/api/admin/social-media";
let automation;
let down;

function renderPage(tab = "history") {
  return render(
    <MemoryRouter initialEntries={[`/admin/social-media?tab=${tab}`]}><SocialMediaPage /></MemoryRouter>,
  );
}
const calls = (method, path) => fetch.mock.calls.filter(([url, options = {}]) => (options.method || "GET") === method && url === `${API}${path}`);

beforeEach(() => {
  automation = { enabled: true, paused: false, dryRun: false, rssAutopublish: true, scheduledPosts: false, newsletterAutoshare: true };
  down = false;
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-admin-token" });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const path = url.replace(API, "");
    if (path === "/pause") automation = { ...automation, paused: JSON.parse(options.body).paused };
    const data = {
      "/status": { automation },
      "/stats": { total: 8, published: 6, failed: 1, last7d: 3 },
      "/alerts": { active: false },
      "/pause": {},
      "/history?limit=20": { posts: [
        { id: 1, title: "Sent post", status: "published", created_at: "2026-10-30T16:00:00Z", source_url: "https://example.test/post",
          platforms_posted: [{ platform: "facebook", success: true }, { platform: "gbp", location: "Venice", success: false, error: "The access token for this location has expired" }] },
        { id: 2, title: "Parked post", status: "compliance_rejected", created_at: "2026-10-30T16:00:00Z", source_url: "javascript:alert(1)",
          platforms_posted: JSON.stringify([{ platform: "instagram", skipped: "Automation is paused" }]) },
      ] },
    }[path];
    return new Response(JSON.stringify(data), { status: down ? 503 : 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Social automation", () => {
  it("pauses and resumes with the same request", async () => {
    renderPage("campaigns");
    fireEvent.click(await screen.findByRole("button", { name: /^Pause/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await screen.findByRole("button", { name: /^Pause/ });
    expect(calls("POST", "/pause").map(([, options]) => JSON.parse(options.body))).toEqual([{ paused: true }, { paused: false }]);
  });

  it("offers no pause when automation is disabled", async () => {
    automation.enabled = false;
    renderPage("campaigns");
    expect(await screen.findByText("Automation is off")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Pause/ })).toBeNull();
  });
});

describe("Post history", () => {
  it("says what happened on each platform, in full", async () => {
    renderPage();
    expect(await screen.findByText("8 posts: 6 published, 1 failed, 3 in the last 7 days")).toBeInTheDocument();
    expect(screen.getByText("Facebook: posted")).toBeInTheDocument();
    expect(screen.getByText("Google Business (Venice): The access token for this location has expired").closest("li")).toHaveClass("text-alert-fg");
    expect(screen.getByText("Instagram: skipped, Automation is paused").closest("li")).not.toHaveClass("text-alert-fg");
    expect(screen.getByText("Compliance rejected")).toBeInTheDocument();
    expect(screen.queryByText("Published")).toBeNull();
  });

  it("links only safe addresses", async () => {
    renderPage();
    expect(await screen.findByRole("link", { name: "https://example.test/post" })).toHaveAttribute("target", "_blank");
    expect(document.querySelector('[href^="javascript"]')).toBeNull();
  });

  it("offers Retry after a failed read and never calls it empty", async () => {
    down = true;
    renderPage();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByText("No posts yet")).toBeNull();
    down = false;
    fireEvent.click(retry);
    expect(await screen.findByText("Sent post")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("names the automation that is off, and nothing that is on", async () => {
    renderPage("campaigns");
    expect(await screen.findByText("Off: Scheduled posts")).toBeInTheDocument();
  });
});
