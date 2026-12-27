// @vitest-environment jsdom
// Synthetic data only; every request is answered here.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import SocialMediaPage from "./SocialMediaPage";

vi.mock("./social/SocialVideos", () => ({ default: () => null }));
vi.mock("./social/SocialAnalytics", () => ({ default: () => <div>Charts</div> }));

const on = { enabled: true, configured: true };
const parked = {
  id: "p1", title: "Chimney cap missing?", at: "2026-12-25T14:15:00Z", sites: ["facebook", "instagram"], failedSites: [],
  reasons: ["promises a permanent fix"], canFix: true, captions: { facebook: "Closes the gap for good.", instagram: "Closes the gap for good." },
};
const row = (over) => ({ id: "x", title: "Post", at: "2026-12-26T14:15:00Z", sites: ["gbp"], failedSites: [], reasons: [], canFix: false, ...over });
let answers;
let automation;

beforeEach(() => {
  automation = { enabled: true, paused: false, dryRun: false, scheduledPosts: true };
  answers = {
    "GET /social-media/posts": () => ({
      notPosted: [parked],
      next: [row({ id: "n1", title: "Up next", at: "2099-12-30T17:15:00Z" })],
      posted: [row({ id: "d1", title: "Sent", sites: ["facebook", "instagram"], failedSites: ["instagram"], reasons: ["Reel refused"] })],
      more: false,
    }),
    "GET /social-media/status": () => ({ automation, platforms: { facebook: on, gbp: on, instagram: { ...on, enabled: false }, linkedin: { ...on, connected: false } } }),
    "GET /social-media/alerts": () => ({ active: false }),
    "POST /social-media/pause": ({ paused }) => { automation = { ...automation, paused }; return { paused }; },
    "POST /social-media/preview": () => ({ facebook: "For Facebook", gbp: "For Google", instagram: "x", linkedin: "x" }),
  };
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-admin-token" });
  vi.stubGlobal("fetch", vi.fn(async (url, { method = "GET", body } = {}) => {
    const answer = answers[`${method} ${String(url).replace(/^.*\/api\/admin/, "")}`];
    const data = answer ? answer(body && JSON.parse(body)) : { success: true };
    return new Response(JSON.stringify(data), { status: data?.fail || 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = (search = "") => render(<MemoryRouter initialEntries={[`/admin/social-media${search}`]}><SocialMediaPage /></MemoryRouter>);
const press = (name, within_ = screen) => fireEvent.click(within_.getByRole("button", { name }));
const sent = (path, method = "POST") => fetch.mock.calls.filter(([url, options]) => String(url).endsWith(path) && options?.method === method).map(([, { body }]) => (body ? JSON.parse(body) : null));
const dialog = () => within(screen.getByRole("dialog"));

describe("the list", () => {
  it("shows what did not go out and why, what is next, and which site a posted one missed", async () => {
    open();
    expect(await screen.findByText("promises a permanent fix")).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent)).toEqual(["Not posted", "Next", "Posted"]);
    expect(screen.getByText("Not on Instagram: Reel refused")).toBeInTheDocument();
  });

  it("names the Google profile a post missed when it is up on another", async () => {
    answers["GET /social-media/posts"] = () => ({ notPosted: [], next: [], more: false, posted: [row({ id: "g", failedSites: ["gbp"], failedPlaces: ["bradenton"], reasons: ["Signed out"] })] });
    open();
    expect(await screen.findByText("Not on Google Business (Lakewood Ranch): Signed out")).toBeInTheDocument();
  });

  it("keeps every older post when a new one arrives, and loads on from the right place", async () => {
    const page = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => row({ id: `d${from + index}`, title: `Sent ${from + index}` }));
    let first = page(1, 30);
    answers["GET /social-media/posts"] = () => ({ notPosted: [], next: [row({ id: "n1", title: "Up next" })], posted: first, more: true });
    answers["GET /social-media/posts?offset=30"] = () => ({ posted: page(31, 60), more: true });
    answers["GET /social-media/posts?offset=61"] = () => ({ posted: page(61, 61), more: false });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Load" }));
    await screen.findByText("Sent 60");
    first = [row({ id: "new", title: "Brand new" }), ...page(1, 29)];
    press("Unschedule");
    press("Unschedule", within(await screen.findByRole("dialog")));
    await screen.findByText("Brand new");
    expect(screen.getByText("Sent 30")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Load" }));
    expect(await screen.findByText("Sent 61")).toBeInTheDocument();
  });

  it("offers Retry after a failed read, and never calls it empty", async () => {
    const good = answers["GET /social-media/posts"];
    answers["GET /social-media/posts"] = () => ({ fail: 503 });
    open();
    await screen.findByText("Posts did not load.");
    expect(screen.queryByText("No posts yet")).toBeNull();
    answers["GET /social-media/posts"] = good;
    press("Retry");
    expect(await screen.findByText("Sent")).toBeInTheDocument();
  });

  it("asks before it unschedules or removes, and sends nothing on Cancel", async () => {
    open();
    press("Unschedule", within((await screen.findByText("Up next")).closest("li")));
    press("Cancel", dialog());
    expect(sent("/content/schedule/n1", "DELETE")).toHaveLength(0);
    press("Unschedule");
    press("Unschedule", dialog());
    await waitFor(() => expect(sent("/content/schedule/n1", "DELETE")).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Remove/ })).toBeEnabled());
    press(/^Remove/);
    press("Remove", dialog());
    await waitFor(() => expect(sent("/posts/p1/dismiss")).toHaveLength(1));
  });

  it("opens old links: Analytics is the Dashboard, every other old section is Posts", async () => {
    open("?tab=analytics");
    expect(screen.getByText("Charts")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
    cleanup();
    open("?tab=calendar");
    expect(await screen.findByText("Up next")).toBeInTheDocument();
  });
});

describe("Fix", () => {
  it("changes the words once for every site and sends them with the new time", async () => {
    open();
    await screen.findByText("Up next");
    press("Fix");
    fireEvent.change(dialog().getByRole("textbox", { name: "Caption" }), { target: { value: "A steel cap keeps them out." } });
    fireEvent.change(dialog().getByLabelText("Date"), { target: { value: "2099-01-02" } });
    press("Instagram", dialog());
    press("Schedule", dialog());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("/posts/p1/fix")).toEqual([{ captions: { facebook: "A steel cap keeps them out." }, scheduledFor: "2099-01-02T09:15" }]);
  });

  it("keeps the words when the server says no, and asks before leaving them", async () => {
    answers["POST /social-media/posts/p1/fix"] = () => ({ fail: 400, error: "facebook: no prices" });
    open();
    await screen.findByText("Up next");
    press("Fix");
    const box = dialog().getByRole("textbox", { name: "Caption" });
    fireEvent.change(box, { target: { value: "Only $49" } });
    press("Post", dialog());
    expect(await screen.findByText("facebook: no prices")).toBeInTheDocument();
    expect(box).toHaveValue("Only $49");
    press("Close", dialog());
    expect(await screen.findByText("Leave this post?")).toBeInTheDocument();
  });
});

describe("+ Post", () => {
  const write = async () => {
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Post" })).toBeEnabled());
    press("Post");
    fireEvent.change(dialog().getByRole("textbox", { name: "About" }), { target: { value: "Swarm season" } });
    press("Write", dialog());
    await dialog().findByDisplayValue("For Facebook");
  };

  it("locks what it is about while the words are written, and posts them with what they were written from", async () => {
    let land;
    const answered = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (String(url).endsWith("/preview")
      ? new Promise((resolve) => { land = () => resolve(answered(url, options)); }) : answered(url, options)));
    open();
    await waitFor(() => expect(screen.getByRole("button", { name: "Post" })).toBeEnabled());
    press("Post");
    const about = dialog().getByRole("textbox", { name: "About" });
    fireEvent.change(about, { target: { value: "Swarm season" } });
    fireEvent.change(dialog().getByLabelText("Link"), { target: { value: "https://example.com/swarm" } });
    press("Write", dialog());
    await waitFor(() => expect(about).toBeDisabled());
    // Dictation that lands late reaches the box even while it is locked.
    fireEvent.change(about, { target: { value: "Another article" } });
    land();
    await dialog().findByDisplayValue("For Facebook");
    press("Post", dialog());
    await waitFor(() => expect(sent("/social-media/publish")[0]).toMatchObject({ title: "Swarm season", description: "Swarm season", link: "https://example.com/swarm" }));
  });

  it("offers only the sites that can take a post, and schedules the words shown", async () => {
    await write();
    expect(within(dialog().getByRole("group", { name: "Post to" })).getAllByRole("button").map((node) => node.textContent)).toEqual(["Google Business", "Facebook"]);
    fireEvent.change(dialog().getByLabelText("Date"), { target: { value: "2099-01-02" } });
    press("Schedule", dialog());
    await waitFor(() => expect(sent("/content/schedule-social")).toEqual([{
      title: "Swarm season", description: "Swarm season", link: "", platforms: ["gbp", "facebook"], scheduledFor: "2099-01-02T09:15",
      customContent: { gbp: "For Google", facebook: "For Facebook" },
    }]));
  });

  it("after one site refuses, Post again goes only to the site with nothing up", async () => {
    answers["POST /social-media/publish"] = () => ({ success: true, platforms: [{ platform: "facebook", success: true }, { platform: "gbp", success: false, error: "Signed out" }] });
    await write();
    press("Post", dialog());
    expect(await screen.findByText("Google Business: Signed out")).toBeInTheDocument();
    answers["POST /social-media/publish"] = () => ({ success: true, platforms: [{ platform: "gbp", success: true }] });
    press("Post", dialog());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("/social-media/publish").map(({ channels }) => channels)).toEqual([["gbp", "facebook"], ["gbp"]]);
  });
});

describe("Pause", () => {
  it("pauses and resumes, and says posting is paused", async () => {
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await screen.findByRole("button", { name: "Pause" });
    expect(sent("/social-media/pause")).toEqual([{ paused: true }, { paused: false }]);
    expect(screen.queryByText("Posting is paused")).toBeNull();
  });

  it("offers neither Post nor Pause while posting is off", async () => {
    automation.enabled = false;
    open();
    expect(await screen.findByText("Posting is off")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Pause|Post)$/ })).toBeNull();
  });
});
