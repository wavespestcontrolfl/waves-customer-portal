// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const adminFetch = vi.fn();
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: (...args) => adminFetch(...args) }));

import AgentActivityTab from "./AgentActivityTab";

const FEED = {
  available: true,
  windowHours: 24,
  agents: ["Blog Content Engine", "System"],
  summary: { total: 2, running: 0, awaiting_review: 1, blocked: 0, failed: 1, completed: 0, skipped: 0 },
  items: [
    {
      id: "run:1",
      kind: "content_run",
      agent: "Blog Content Engine",
      title: "How to Get Rid of Ghost Ants",
      subtitle: "new post · blog",
      status: "awaiting_review",
      startedAt: "2026-09-02T10:00:00Z",
      finishedAt: "2026-09-02T10:04:00Z",
      durationMs: 239000,
      steps: [
        { key: "claim", label: "Claim opportunity", status: "done", detail: null, ms: 120 },
        { key: "quality_gate", label: "Quality gate", status: "done", detail: null, ms: 40000 },
        { key: "publish", label: "Publish", status: "not_started", detail: null, ms: null },
      ],
      stepsDone: 2,
      stepsTotal: 3,
      link: "/admin/blog?tab=autopilot",
      detail: "Awaiting emailed reply (EA-12ab34cd)",
    },
    {
      id: "job:impact_verdict_digest",
      kind: "job",
      agent: "System",
      title: "impact verdict digest",
      subtitle: "3 consecutive failures",
      status: "failed",
      startedAt: "2026-09-02T08:00:00Z",
      finishedAt: "2026-09-02T08:00:01Z",
      durationMs: 1000,
      steps: [],
      stepsDone: 0,
      stepsTotal: 1,
      link: null,
      detail: "ECONNRESET",
    },
  ],
};

function renderTab(initialEntries = ["/"]) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <AgentActivityTab />
    </MemoryRouter>,
  );
}

const search = (text) => fireEvent.change(screen.getByRole("searchbox", { name: "Search runs" }), { target: { value: text } });

afterEach(() => {
  cleanup();
  adminFetch.mockReset();
});

describe("AgentActivityTab", () => {
  it("explains itself while the gate is off", async () => {
    adminFetch.mockResolvedValue({ available: false, items: [], agents: [], summary: { total: 0 } });
    renderTab();
    expect(await screen.findByText(/not enabled on this deployment/)).toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/activity?hours=24");
  });

  it("renders rows with their status, a Review link for awaiting items, and expandable steps", async () => {
    adminFetch.mockResolvedValue(FEED);
    renderTab();
    expect(await screen.findByText("How to Get Rid of Ghost Ants")).toBeInTheDocument();
    expect(screen.getByText("Awaiting review")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    // search matches what the old Agent dropdown selected
    fireEvent.change(screen.getByRole("searchbox", { name: "Search runs" }), { target: { value: "blog content" } });
    expect(screen.queryByText("impact verdict digest")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search runs" }), { target: { value: "" } });
    // Review link (desktop + mobile variants both point at the review tab)
    const reviewLinks = screen.getAllByRole("link", { name: "Review" });
    expect(reviewLinks.length).toBeGreaterThan(0);
    expect(reviewLinks[0]).toHaveAttribute("href", "/admin/blog?tab=autopilot");
    // The step count shows only for a run with more than one step
    expect(screen.getByText(/2 of 3 steps/)).toBeInTheDocument();
    expect(screen.queryByText(/of 1 steps/)).not.toBeInTheDocument();
    // Steps hidden until expanded
    expect(screen.queryByText("Quality gate")).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Expand" })[0]);
    expect(screen.getByText("Quality gate")).toBeInTheDocument();
    expect(screen.getByText("Awaiting emailed reply (EA-12ab34cd)")).toBeInTheDocument();
  });

  it("marks an ACT digest read when Review is followed", async () => {
    adminFetch.mockResolvedValueOnce({
      ...FEED,
      items: [{
        id: "digest:n9", kind: "digest", agent: "Waves Ops", notificationId: "n9",
        title: "4 promised quotes never went out", subtitle: "promised estimate · needs you",
        status: "awaiting_review", startedAt: "2026-09-02T10:00:00Z", finishedAt: null, durationMs: null,
        steps: [], stepsDone: 0, stepsTotal: 1, link: "/admin/pipeline", detail: "Pat Tester",
      }],
    });
    adminFetch.mockResolvedValue({});
    renderTab();
    const links = await screen.findAllByRole("link", { name: "Review" });
    fireEvent.click(links[0]);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/notifications/n9/read", { method: "PUT" }));
  });

  describe("Done on a digest", () => {
    const VERSION = "a1".repeat(16);
    const pendingFeed = (extra = {}) => ({
      ...FEED,
      items: [{
        id: "digest:n5", kind: "digest", agent: "Waves Ops", notificationId: "n5", version: VERSION,
        title: "2 voicemails unreturned", subtitle: "voicemail · needs you",
        status: "awaiting_review", startedAt: "2026-09-02T10:00:00Z", finishedAt: null, durationMs: null,
        steps: [], stepsDone: 0, stepsTotal: 1, link: null, detail: "Pat Tester", ...extra,
      }],
    });

    it("sends the served version, then refetches the feed without navigating", async () => {
      adminFetch.mockImplementation(async (path) => (path.startsWith("/admin/agents/activity") ? pendingFeed() : { success: true }));
      renderTab();
      const buttons = await screen.findAllByRole("button", { name: "Done" });
      fireEvent.click(buttons[0]);
      await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/notifications/n5/done", {
        method: "PUT",
        body: JSON.stringify({ version: VERSION }),
      }));
      await waitFor(() => expect(adminFetch.mock.calls.filter(([p]) => p.startsWith("/admin/agents/activity")).length).toBe(2));
      expect(screen.queryByText(/That item changed/)).not.toBeInTheDocument();
    });

    it("on 409 refetches and shows the short changed note", async () => {
      adminFetch.mockImplementation(async (path) => {
        if (path.startsWith("/admin/agents/activity")) return pendingFeed();
        throw Object.assign(new Error("changed"), { status: 409 });
      });
      renderTab();
      fireEvent.click((await screen.findAllByRole("button", { name: "Done" }))[0]);
      expect(await screen.findByText("That item changed — the feed was refreshed.")).toBeInTheDocument();
      await waitFor(() => expect(adminFetch.mock.calls.filter(([p]) => p.startsWith("/admin/agents/activity")).length).toBe(2));
    });

    it("offers no Done without a version (done or resolved rows) or on non-digest rows", async () => {
      adminFetch.mockResolvedValue(pendingFeed({ version: null }));
      renderTab();
      await screen.findByText("2 voicemails unreturned");
      expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument();
    });

    it("an Activity-only row (no link, so no Review) still offers Done", async () => {
      adminFetch.mockResolvedValue(pendingFeed({ link: null }));
      renderTab();
      expect((await screen.findAllByRole("button", { name: "Done" })).length).toBeGreaterThan(0);
      expect(screen.queryByRole("link", { name: "Review" })).not.toBeInTheDocument();
    });
  });

  it("a done digest reads Done and shows its one-line resolution", async () => {
    adminFetch.mockResolvedValueOnce({
      ...FEED,
      items: [{
        id: "digest:n7", kind: "digest", agent: "Waves Ops", notificationId: "n7",
        title: "Schedule: price the series", subtitle: "schedule · done", doneAt: "2026-09-02T11:00:00Z",
        resolution: "Series priced", status: "completed", startedAt: "2026-09-02T10:00:00Z", finishedAt: "2026-09-02T11:00:00Z",
        durationMs: null, steps: [], stepsDone: 1, stepsTotal: 1, link: "/admin/schedule", detail: null,
      }],
    });
    renderTab();
    expect(await screen.findByText("Done")).toBeInTheDocument();
    expect(screen.queryByText("Completed")).toBeNull();
    expect(screen.getByText(/Series priced/)).toBeInTheDocument();
  });

  it("a FIX digest keeps its remediation link as Open and marks read on follow", async () => {
    adminFetch.mockResolvedValueOnce({
      ...FEED,
      items: [{
        id: "digest:n8", kind: "digest", agent: "Waves Ops", notificationId: "n8",
        title: "lead-to-cash invariants — 2 violations", subtitle: "lead to cash invariants · needs a fix",
        status: "failed", startedAt: "2026-09-02T10:00:00Z", finishedAt: null, durationMs: null,
        steps: [], stepsDone: 0, stepsTotal: 1, link: "/admin/invoices", detail: "INV-1042",
      }],
    });
    adminFetch.mockResolvedValue({});
    renderTab();
    const links = await screen.findAllByRole("link", { name: "Open" });
    expect(links[0]).toHaveAttribute("href", "/admin/invoices");
    fireEvent.click(links[0]);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/notifications/n8/read", { method: "PUT" }));
  });

  it("linkifies portal routes and absolute URLs inside a digest body", async () => {
    adminFetch.mockResolvedValueOnce({
      ...FEED,
      items: [{
        id: "digest:n7", kind: "digest", agent: "Waves Ops", notificationId: "n7",
        title: "2 reschedule requests by text with no schedule change", subtitle: "reschedule intent · needs you",
        status: "awaiting_review", startedAt: "2026-09-02T10:00:00Z", finishedAt: null, durationMs: null,
        steps: [], stepsDone: 0, stepsTotal: 1, link: "/admin/communications",
        detail: "Pat Tester: thread /admin/communications?thread=abc — see https://docs.example.com/why (tap).",
      }],
    });
    renderTab();
    await screen.findByText("2 reschedule requests by text with no schedule change");
    fireEvent.click(screen.getAllByRole("button", { name: "Expand" })[0]);
    expect(screen.getByRole("link", { name: "/admin/communications?thread=abc" })).toHaveAttribute("href", "/admin/communications?thread=abc");
    const ext = screen.getByRole("link", { name: "https://docs.example.com/why" });
    expect(ext).toHaveAttribute("href", "https://docs.example.com/why");
    expect(ext).toHaveAttribute("target", "_blank");
  });

  it("ignores a slower, superseded window response", async () => {
    let resolveFirst;
    adminFetch.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    adminFetch.mockResolvedValueOnce({ ...FEED, items: [FEED.items[1]], summary: { ...FEED.summary, total: 1 } });
    renderTab();
    search("7 days");
    expect(await screen.findByText("impact verdict digest")).toBeInTheDocument();
    // the stale 24h response lands late and must not replace the 7d rows
    resolveFirst(FEED);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("How to Get Rid of Ghost Ants")).not.toBeInTheDocument();
  });

  it("finds a status by typing it and refetches when a period is typed", async () => {
    adminFetch.mockResolvedValue(FEED);
    renderTab();
    await screen.findByText("How to Get Rid of Ghost Ants");
    search("failed");
    expect(screen.queryByText("How to Get Rid of Ghost Ants")).not.toBeInTheDocument();
    expect(screen.getByText("impact verdict digest")).toBeInTheDocument();
    search("7 days");
    await waitFor(() => expect(adminFetch).toHaveBeenLastCalledWith("/admin/agents/activity?hours=168"));
  });

  it("puts what needs attention first and has no filter or period buttons", async () => {
    const item = (id, status) => ({ ...FEED.items[1], id, status, title: `${status} one` });
    adminFetch.mockResolvedValue({ ...FEED, summary: { ...FEED.summary, healthyJobs: 41 }, items: [item("a", "completed"), item("b", "running"), item("c", "blocked"), item("d", "skipped"), item("e", "awaiting_review")] });
    renderTab();
    await screen.findByText("blocked one");
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Needs attention", "Running", "Finished"]);
    expect(within(screen.getByRole("region", { name: "Needs attention" })).getAllByRole("listitem")).toHaveLength(2);
    expect(within(screen.getByRole("region", { name: "Finished" })).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText(/Last 24 hours/)).toHaveTextContent("Last 24 hours · 41 scheduled jobs healthy");
    expect(screen.queryByRole("button", { name: /days|hours|^Failed|^All/ })).toBeNull();
    search("nothing like this");
    expect(screen.getByText("Nothing matches.")).toBeInTheDocument();
  });

  it("never shows one period's runs under another period's label", async () => {
    adminFetch.mockResolvedValueOnce(FEED);
    renderTab();
    await screen.findByText("impact verdict digest");
    adminFetch.mockRejectedValueOnce(new Error("offline"));
    search("7 days");
    expect(screen.queryByText("impact verdict digest")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
    expect(screen.queryByText("impact verdict digest")).toBeNull();
  });

  // The bell's deep link (client/src/components/NotificationBell.jsx)
  // appends &focus=<notification id> when an ops_digest row's own link is
  // this shared feed. digestItem's id is `digest:<that same id>`.
  it("?focus=<notification id> expands and scrolls to that digest item on load", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    adminFetch.mockResolvedValue({
      ...FEED,
      items: [
        {
          id: "digest:n9", kind: "digest", agent: "Waves Ops", notificationId: "n9",
          title: "3 promised quotes not sent", subtitle: "promised estimate · needs you",
          status: "awaiting_review", startedAt: "2026-09-02T10:00:00Z", finishedAt: null, durationMs: null,
          steps: [], stepsDone: 0, stepsTotal: 1, link: "/admin/pipeline", detail: "the whole report for n9",
        },
        {
          id: "digest:n8", kind: "digest", agent: "Waves Ops", notificationId: "n8",
          title: "Sends — duplicate detection failing", subtitle: "d17 duplicate sends · needs a fix",
          status: "failed", startedAt: "2026-09-02T09:00:00Z", finishedAt: null, durationMs: null,
          steps: [], stepsDone: 0, stepsTotal: 1, link: null, detail: "the whole report for n8",
        },
      ],
    });
    renderTab(["/?focus=n9"]);
    // The focused item (n9) is already expanded — its detail shows with no click.
    expect(await screen.findByText("the whole report for n9")).toBeInTheDocument();
    // The other item (n8) stays collapsed.
    expect(screen.queryByText("the whole report for n8")).not.toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalled();
    // The fetch itself carries ?focus= through, so the server can load that
    // ONE row even when it's read and older than the window.
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/activity?hours=24&focus=n9");
  });

  it("no focus param: nothing is pre-expanded", async () => {
    adminFetch.mockResolvedValue({
      ...FEED,
      items: [{
        id: "digest:n9", kind: "digest", agent: "Waves Ops", notificationId: "n9",
        title: "3 promised quotes not sent", subtitle: "promised estimate · needs you",
        status: "awaiting_review", startedAt: "2026-09-02T10:00:00Z", finishedAt: null, durationMs: null,
        steps: [], stepsDone: 0, stepsTotal: 1, link: "/admin/pipeline", detail: "the whole report for n9",
      }],
    });
    renderTab();
    await screen.findByText("3 promised quotes not sent");
    expect(screen.queryByText("the whole report for n9")).not.toBeInTheDocument();
    // No &focus= on the fetch when the route carries none.
    expect(adminFetch).toHaveBeenCalledWith("/admin/agents/activity?hours=24");
  });
});
