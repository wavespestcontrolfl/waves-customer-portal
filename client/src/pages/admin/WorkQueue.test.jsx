// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

import CommunicationsPageV2 from "./CommunicationsPageV2";
import WorkQueue from "./WorkQueue";
import { isReallyMissed } from "./callClassification";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function mountPage(role, entry = "/admin/communications") {
  window.history.replaceState({}, "", entry);
  return render(
    <BrowserRouter>
      <Routes>
        <Route element={<Outlet context={{ user: { id: `${role}-1`, role } }} />}>
          <Route path="/admin/communications" element={<CommunicationsPageV2 />} />
        </Route>
      </Routes>
    </BrowserRouter>,
  );
}

function mountQueue() {
  return render(
    <MemoryRouter initialEntries={["/admin/communications#tab=queue"]}>
      <WorkQueue />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

describe("WorkQueue for a technician who may use office messages", () => {
  it("opens a lead as a text thread and has no quotes or leads link", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => json(String(url).includes("/followup-queue")
      ? { hotClicks: [{ bucket: "hot_click", hotClickId: "h1", leadId: "lead-1", name: "Synthetic Lead", phone: "+15557654321" }], staleDrafts: [], quietCallers: [] }
      : String(url).includes("/calls") ? { calls: [] } : { messages: [] })));
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<Outlet context={{ user: { id: "t1", role: "technician", canUseOfficeMessages: true } }} />}>
            <Route path="/" element={<WorkQueue />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("link", { name: /Synthetic Lead/ })).toHaveAttribute("href", "/admin/communications?phone=%2B15557654321#tab=sms");
    expect(screen.queryByRole("link", { name: /Quotes awaiting approval|View leads/ })).not.toBeInTheDocument();
  });
});

describe("callClassification.isReallyMissed", () => {
  it("excludes screened, recorded, transcribed, and multi-second calls", () => {
    expect(isReallyMissed({ direction: "inbound", answered_by: "missed", duration_seconds: 0 })).toBe(true);
    expect(isReallyMissed({ direction: "inbound", answered_by: "missed", metadata: { preconnect_screen: "gated" } })).toBe(false);
    expect(isReallyMissed({ direction: "inbound", answered_by: "missed", metadata: JSON.stringify({ preconnect_screen: "gated" }) })).toBe(false);
    expect(isReallyMissed({ direction: "inbound", answered_by: "missed", recording_available: true })).toBe(false);
    expect(isReallyMissed({ direction: "inbound", answered_by: "missed", transcription: "Hello" })).toBe(false);
    expect(isReallyMissed({ direction: "inbound", answered_by: "missed", duration_seconds: 9 })).toBe(false);
    expect(isReallyMissed({ direction: "inbound", answered_by: "human", duration_seconds: 0 })).toBe(false);
  });
});

describe("CommunicationsPageV2 Queue tab gating and lazy load", () => {
  it("hides Queue from technicians and falls back #tab=queue to SMS with zero unauthorized reads", async () => {
    const fetchMock = vi.fn(async (url) => {
      const path = new URL(String(url), "http://localhost").pathname;
      if (path.endsWith("/log")) return json({ messages: [{ id: "m1", conversationId: "c1", from: "+15550001111", to: "+19415550199", direction: "inbound", body: "Tech thread", createdAt: "2026-12-15T12:00:00Z", isRead: false }] });
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    mountPage("technician", "/admin/communications#tab=queue");
    await screen.findByText("Tech thread");

    expect(screen.queryByRole("button", { name: /^Queue/ })).not.toBeInTheDocument();
    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes("needsResponse=true"))).toBe(false);
    expect(urls.some((u) => u.includes("/admin/leads/followup-queue"))).toBe(false);
    expect(urls.some((u) => u.includes("/ai/admin/calls"))).toBe(false);
  });

  it("keeps SMS default for admins, places Queue after SMS, and lazy-loads only when selected", async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/log") && u.searchParams.get("needsResponse") === "true") {
        return json({ messages: [{ id: "u1", twilioSid: "SM111", customerName: "Pat Queue", body: "Need quote", responseNeedsResponse: true, createdAt: "2026-12-15T14:00:00Z" }], hasMore: false });
      }
      if (u.pathname.endsWith("/log")) return json({ messages: [{ id: "m1", conversationId: "c1", from: "+15550001111", to: "+19415550199", direction: "inbound", body: "Default SMS text", createdAt: "2026-12-15T12:00:00Z", isRead: false }] });
      if (u.pathname.endsWith("/followup-queue")) return json({ hotClicks: [], staleDrafts: [], quietCallers: [], winback: [] });
      if (u.pathname.endsWith("/ai/admin/calls")) return json({ calls: [] });
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    mountPage("admin");
    await screen.findByText("Default SMS text");

    const nav = screen.getByRole("navigation", { name: "Messages section" });
    const labels = within(nav).getAllByRole("button").map((b) => b.textContent.trim());
    expect(labels.slice(0, 6)).toEqual(["SMS", "Calls", "Voicemail", "Email", "Portal", "Queue"]);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/admin/leads/followup-queue"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /^Queue/ }));
    expect(await screen.findByText("Pat Queue")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Quotes awaiting approval" }))
      .toHaveAttribute("href", "/admin/pipeline?tab=estimates&filter=awaiting_approval");
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/admin/leads/followup-queue"))).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/ai/admin/calls?days=7&limit=50&include_month=0"))).toBe(true);
  });
});

describe("WorkQueue", () => {
  it("reopens the same selected message after returning to the queue", async () => {
    const row = { id: "qa", customerName: "Sam Example", twilioSid: "SM123", from: "+19415550199", to: "+19415550100", direction: "inbound", body: "Visit time?", responseNeedsResponse: true, createdAt: "2026-12-15T10:00:00Z", isRead: true };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = new URL(String(url), "http://localhost").pathname;
      if (path.endsWith("/log")) return json({ messages: [row] });
      if (path.endsWith("/followup-queue")) return json({ hotClicks: [], staleDrafts: [], quietCallers: [] });
      if (path.endsWith("/ai/admin/calls")) return json({ calls: [] });
      return json({});
    }));
    mountPage("admin", "/admin/communications#tab=queue");
    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(await screen.findByRole("link", { name: /Sam Example/ }));
      const back = await screen.findByRole("button", { name: /^Back/ });
      fireEvent.click(back);
      fireEvent.click(screen.getByRole("button", { name: /^Queue/ }));
    }
  });

  it("renders canonical SMS, active lead buckets only, filtered missed calls, and guarded PII-free links", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/communications/log")) {
        return json({
          messages: [
            { id: "s1", twilioSid: "SMabc123", customerName: "Alice Text", from: "+19415550101", body: "Can you come Friday?", responseNeedsResponse: true, createdAt: "2026-12-15T15:00:00Z" },
            { id: "s2", twilioSid: null, customerName: "No Sid Sender", from: "+19415550102", body: "Fallback link", responseNeedsResponse: true, createdAt: "2026-12-15T14:30:00Z" },
            { id: "s3", twilioSid: "SMhist", customerName: "History Only", body: "Already answered", responseNeedsResponse: false, createdAt: "2026-12-15T13:00:00Z" },
          ],
          hasMore: false,
        });
      }
      if (u.pathname.endsWith("/followup-queue")) {
        return json({
          hotClicks: [{ bucket: "hot_click", leadId: "lead-1", name: "Dana Click", serviceLabel: "pest control", city: "Sarasota", clickedAt: "2026-12-15T15:00:00Z" }],
          staleDrafts: [{ bucket: "stale_draft", leadId: "lead-2", estimateId: "quote-2", name: "Evan Draft", serviceLabel: "lawn care", draftCreatedAt: "2026-12-14T15:00:00Z" }],
          quietCallers: [{ bucket: "quiet_caller", leadId: "lead-3", name: "Fran Quiet", serviceLabel: "rodent control", createdAt: "2026-12-13T15:00:00Z" },
            { bucket: "quiet_caller", leadId: "lead-4", name: "Fourth Quiet", serviceLabel: "pest control", createdAt: "2026-12-12T15:00:00Z" }],
          winback: [{ bucket: "winback", leadId: "lead-wb", name: "Ignored Winback", serviceLabel: "pest control" }],
        });
      }
      if (u.pathname.endsWith("/ai/admin/calls")) {
        return json({
          calls: [
            { id: "call-1", direction: "inbound", answered_by: "missed", duration_seconds: 0, first_name: "Gail", last_name: "Caller", from_phone: "+19415550999", created_at: "2026-12-15T15:10:00Z" },
            { id: "call-screened", direction: "inbound", answered_by: "missed", duration_seconds: 0, from_phone: "+19415550888", metadata: { preconnect_screen: "gated" } },
            { id: "call-rec", direction: "inbound", answered_by: "missed", duration_seconds: 0, recording_available: true, from_phone: "+19415550777" },
            { id: "call-out", direction: "outbound", answered_by: "missed", duration_seconds: 0, from_phone: "+19415550666" },
          ],
        });
      }
      return json({});
    }));

    mountQueue();
    expect(await screen.findByText("Alice Text")).toBeInTheDocument();
    expect(screen.queryByText("History Only")).not.toBeInTheDocument();
    expect(screen.queryByText("Ignored Winback")).not.toBeInTheDocument();
    expect(screen.queryByText("(941) 555-0888")).not.toBeInTheDocument();
    expect(screen.queryByText("(941) 555-0777")).not.toBeInTheDocument();
    expect(screen.queryByText("(941) 555-0666")).not.toBeInTheDocument();

    const smsLink = screen.getByRole("link", { name: /Alice Text/ });
    expect(smsLink).toHaveAttribute("href", "/admin/communications?message=SMabc123#tab=sms");
    expect(smsLink.getAttribute("href")).not.toContain("9415550101");

    expect(screen.getByRole("link", { name: /No Sid Sender/ })).toHaveAttribute("href", "/admin/communications?needsResponse=true#tab=sms");
    expect(screen.getByRole("link", { name: /Dana Click/ })).toHaveAttribute("href", "/admin/pipeline?tab=leads&lead=lead-1");
    expect(screen.getByRole("link", { name: /Evan Draft/ })).toHaveAttribute("href", "/admin/pipeline?tab=estimates&selectedQuote=quote-2");
    expect(screen.getByRole("link", { name: /Fran Quiet/ })).toHaveAttribute("href", "/admin/pipeline?tab=leads&lead=lead-3");
    // No other page lists these people, so the queue shows past the usual three.
    expect(screen.getByRole("link", { name: /Fourth Quiet/ })).toHaveAttribute("href", "/admin/pipeline?tab=leads&lead=lead-4");

    const missedSection = screen.getByRole("region", { name: "Missed calls for review" });
    const callLink = within(missedSection).getByRole("link", { name: /Gail Caller/ });
    expect(callLink).toHaveAttribute("href", "/admin/communications#tab=calls&call=call-1");
    expect(callLink.getAttribute("href")).not.toContain("9415550999");
  });

  it("shows empty states, isolates single-feed errors with Retry, and discards stale responses on refresh", async () => {
    let callsFail = true;
    let resolveSlowSms;
    let smsAttempt = 0;

    vi.stubGlobal("fetch", vi.fn((url, init) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/communications/log")) {
        smsAttempt += 1;
        if (smsAttempt === 1) {
          return new Promise((resolve) => {
            resolveSlowSms = () => resolve(json({ messages: [{ id: "stale", twilioSid: "SMstale", customerName: "Stale SMS", body: "Old", responseNeedsResponse: true }] }));
            init?.signal?.addEventListener("abort", () => resolveSlowSms());
          });
        }
        return Promise.resolve(json({ messages: [], hasMore: false }));
      }
      if (u.pathname.endsWith("/followup-queue")) return Promise.resolve(json({ hotClicks: [], staleDrafts: [], quietCallers: [] }));
      if (u.pathname.endsWith("/ai/admin/calls")) {
        return callsFail
          ? Promise.resolve(json({ error: "Calls feed unavailable" }, 500))
          : Promise.resolve(json({ calls: [] }));
      }
      return Promise.resolve(json({}));
    }));

    mountQueue();
    expect(await screen.findByText("No lead follow-ups waiting right now.")).toBeInTheDocument();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Calls feed unavailable");

    // Retry only the failed calls feed.
    callsFail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No missed calls in recent activity.")).toBeInTheDocument();

    // Refresh while attempt #1 SMS is still pending: abort + discard stale response.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("No unresolved texts right now.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Stale SMS")).not.toBeInTheDocument());
  });

  it("offers a retry when a list is missing instead of reporting zero work", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({})));
    mountQueue();
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(3));
    expect(screen.getAllByRole("button", {name: "Retry"})).toHaveLength(3);
    expect(screen.queryByText("No unresolved texts right now.")).toBeNull();
  });

  it("caps each preview group at 3 rows and shows how many there are in all", async () => {
    const tenSms = Array.from({ length: 10 }, (_, i) => ({
      id: `s-${i}`, twilioSid: `SM${i}`, customerName: `Customer ${i}`, body: `Msg ${i}`, responseNeedsResponse: true, createdAt: "2026-12-15T15:00:00Z",
    }));
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const p = new URL(String(url), "http://localhost").pathname;
      if (p.endsWith("/communications/log")) return json({ messages: tenSms, hasMore: true });
      if (p.endsWith("/followup-queue")) return json({ hotClicks: [], staleDrafts: [], quietCallers: [] });
      if (p.endsWith("/ai/admin/calls")) return json({ calls: [] });
      return json({});
    }));

    mountQueue();
    expect(await screen.findByText("Customer 0")).toBeInTheDocument();
    expect(screen.queryByText("Customer 3")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Needs a reply/ })).toHaveTextContent("10+");
  });

  it("leaves out texts marked Done, and does not claim more when the page already reached older history", async () => {
    const waiting = { id: "w", twilioSid: "SMw", customerName: "Waiting Sender", body: "Are you coming?", responseNeedsResponse: true, createdAt: "2026-12-15T15:00:00Z" };
    const history = Array.from({ length: 24 }, (_, i) => ({ id: `h-${i}`, body: `Old ${i}`, responseNeedsResponse: false }));
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const p = new URL(String(url), "http://localhost").pathname;
      if (p.endsWith("/communications/log")) return json({ messages: [waiting, ...history], hasMore: true });
      if (p.endsWith("/followup-queue")) return json({ hotClicks: [], staleDrafts: [], quietCallers: [] });
      return json({ calls: [] });
    }));
    mountQueue();
    const group = (await screen.findByText("Waiting Sender")).closest("[class*='overflow-hidden']");
    expect(within(group).getByText("1", { exact: true })).toBeInTheDocument();
    expect(within(group).queryByText(/\+/)).not.toBeInTheDocument();
    const log = fetch.mock.calls.map(([url]) => String(url)).find((url) => url.includes("/communications/log"));
    expect(new URL(log, "http://localhost").searchParams.get("excludeHandled")).toBe("true");
  });
});
