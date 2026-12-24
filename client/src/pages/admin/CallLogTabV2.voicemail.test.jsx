// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import CallLogTabV2, { VOICEMAIL_POLL_MS } from "./CallLogTabV2";

const now = new Date().toISOString();
const CALLS = [
  { id: "11111111-1111-4111-8111-111111111111", direction: "inbound", from_phone: "+19415550101", answered_by: "voicemail",
    customer_id: "cust-1", first_name: "Nora", last_name: "Open", transcription: "Please call me about ants", created_at: now },
  { id: "22222222-2222-4222-8222-222222222222", direction: "inbound", from_phone: "+19415550102", answered_by: "voicemail",
    customer_id: "cust-2", first_name: "Dana", last_name: "Done", transcription: "Already handled", created_at: now, voicemail_done_at: now },
  { id: "33333333-3333-4333-8333-333333333333", direction: "inbound", from_phone: "+19415550103", answered_by: "human",
    customer_id: "cust-3", first_name: "Hank", last_name: "Answered", created_at: now },
];

const ok = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });

function stubFetch(writes, returned = []) {
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path.includes("/admin/voicemail/returned")) return ok({ returned });
    if (path.includes("/admin/voicemail/")) {
      writes.push(`${opts.method} ${path}`);
      const id = path.split("/admin/voicemail/")[1].split("/")[0];
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id, voicemail_done_at: opts.method === "POST" ? now : null }) };
    }
    const body = path.includes("/ai/admin/calls?") ? { calls: CALLS } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
}

const section = (title) => {
  const heading = screen.queryByRole("heading", { name: title });
  return heading ? within(heading.closest("section")) : null;
};
const openCount = () => section("Open").queryAllByRole("group").length;
const doneNames = () => (section("Done")?.getAllByRole("button", { expanded: false }) || []).map((b) => b.getAttribute("aria-label"));

describe("CallLogTabV2 voicemail view", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists open voicemail, marks one done (sending nothing else), and can undo it", async () => {
    const writes = [];
    stubFetch(writes);
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);

    await screen.findByRole("heading", { name: "Open" });
    expect(section("Open").getByText("Nora Open")).toBeInTheDocument();
    expect(section("Done").getByText("Dana Done")).toBeInTheDocument();
    // The filter says Voicemail, so no row repeats it. Done rows have no buttons until opened.
    expect(screen.getAllByText("Voicemail")).toHaveLength(1);
    expect(section("Done").queryByRole("group")).not.toBeInTheDocument();
    expect(screen.queryByText("Hank Answered")).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search calls by name or phone" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Nora Open is done.")).toBeInTheDocument();
    expect(writes).toEqual(["POST /api/admin/voicemail/11111111-1111-4111-8111-111111111111/done"]);
    expect(screen.getByText("No open voicemails.")).toBeInTheDocument();
    expect(doneNames()).toEqual(["Nora Open", "Dana Done"]);

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(section("Open").getByText("Nora Open")).toBeInTheDocument());
    expect(writes[1]).toBe("DELETE /api/admin/voicemail/11111111-1111-4111-8111-111111111111/done");

    fireEvent.click(section("Done").getByRole("button", { name: "Dana Done" }));
    expect(screen.getByRole("button", { name: "Reopen" })).toBeInTheDocument();
  });

  it("counts a voicemail a text back answered as done, and says so", async () => {
    stubFetch([], [{ id: CALLS[0].id, via: "text", at: now }]);
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    await waitFor(() => expect(doneNames()).toEqual(["Nora Open, Texted back", "Dana Done"]));
    expect(fetch.mock.calls.map(([u]) => String(u)).find((u) => u.includes("/returned")))
      .toBe(`/api/admin/voicemail/returned?ids=${CALLS[0].id}`);
  });

  it("reads its own 30-day voicemail list, apart from the Calls page and search", async () => {
    const older = { ...CALLS[0], id: "44444444-4444-4444-8444-444444444444", first_name: "Olive", last_name: "Older" };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/ai/admin/calls?voicemail=1")) return ok({ calls: [older] });
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    expect(await screen.findByText("Olive Older")).toBeInTheDocument();
    expect(screen.queryByText("Nora Open")).not.toBeInTheDocument();
    expect(fetch.mock.calls.map(([u]) => String(u))).toContain("/api/ai/admin/calls?voicemail=1&days=30&limit=1000");
  });

  it("says the voicemail list failed to load instead of showing an empty inbox, and retries", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/ai/admin/calls?voicemail=1") && fail) return { ok: false, status: 500, headers: new Headers(), json: async () => ({ error: "down" }) };
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    expect(await screen.findByText("Could not load voicemail.")).toBeInTheDocument();
    expect(screen.queryByText("No open voicemails.")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Open" })).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Nora Open")).toBeInTheDocument();
    expect(screen.queryByText("Could not load voicemail.")).not.toBeInTheDocument();
  });

  it("after a Reopen, the reloaded list wins over this screen's write: a later return counts it done again", async () => {
    const reopenedAt = new Date(Date.now() + 1000).toISOString();
    let row = { ...CALLS[0], voicemail_done_at: now };
    // A call back logged after the Reopen (the server's /returned only reports those).
    const returned = [{ id: row.id, via: "call", at: new Date(Date.now() + 5000).toISOString() }];
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) return ok({ returned });
      if (path.includes("/admin/voicemail/") && opts.method === "DELETE") {
        row = { ...row, voicemail_done_at: null, voicemail_reopened_at: reopenedAt };
        return ok({ id: row.id, voicemail_done_at: null, voicemail_reopened_at: reopenedAt });
      }
      if (path.includes("/ai/admin/calls?voicemail=1")) return ok({ calls: [row] });
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Nora Open" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reopen" }));
    expect(await screen.findByText("Called back")).toBeInTheDocument();
    expect(screen.getByText("No open voicemails.")).toBeInTheDocument();
  });

  it("keeps Call, Text and Done on one swipe row (phone-first contract)", async () => {
    stubFetch([]);
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    const row = await screen.findByRole("group", { name: "Actions for Nora Open" });
    expect(row).toHaveClass("u-mobile-slider");
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Call", "Done", "Text"]);
  });

  it("reads return evidence for every loaded voicemail, in batches of the route's 200", async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ ...CALLS[0], id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const last = many[200].id;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) return ok({ returned: path.includes(last) ? [{ id: last, via: "text", at: now }] : [] });
      return ok(path.includes("/ai/admin/calls?") ? { calls: many } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    expect(await screen.findByText("Texted back")).toBeInTheDocument();
    expect(openCount()).toBe(25);
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(openCount()).toBe(50);
    const reads = fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/returned?ids="));
    expect([...new Set(reads.map((u) => u.split("ids=")[1].split(",").length))].sort((a, b) => a - b)).toEqual([1, 200]);
  });

  it("re-reads the list each minute while shown, so a text delivered after Text moves the voicemail to Done", async () => {
    let returned = [];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) return ok({ returned });
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
        render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
      expect(await screen.findByText("Nora Open")).toBeInTheDocument();
      returned = [{ id: CALLS[0].id, via: "text", at: new Date(Date.now() + 1000).toISOString() }];
      await act(async () => { await vi.advanceTimersByTimeAsync(VOICEMAIL_POLL_MS); });
      expect(await screen.findByText("No open voicemails.")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when the return check fails instead of showing returned voicemail as surely open, and retries", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const path = String(url);
      if (path.includes("/admin/voicemail/returned")) {
        return fail ? { ok: false, status: 500, headers: new Headers(), json: async () => ({ error: "down" }) } : ok({ returned: [{ id: CALLS[0].id, via: "call", at: now }] });
      }
      return ok(path.includes("/ai/admin/calls?") ? { calls: CALLS } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    expect(await screen.findByText("Could not load all voicemail. Some shown as open may already be done.")).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No open voicemails.")).toBeInTheDocument();
    expect(screen.queryByText(/Could not load all voicemail/)).not.toBeInTheDocument();
  });

  it("cancels a Call confirmation when the view changes to Calls (Back/Forward), so it cannot be approved there", async () => {
    stubFetch([]);
    const { rerender } = render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    const row = await screen.findByRole("group", { name: "Actions for Nora Open" });
    fireEvent.click(within(row).getByRole("button", { name: "Call" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    rerender(<MemoryRouter><CallLogTabV2 active view="calls" /></MemoryRouter>);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("is a filter on Calls: Voicemail asks for its own list, and All goes back to the calls", async () => {
    stubFetch([]);
    const onView = vi.fn();
    const filter = (name) => within(screen.getByRole("group", { name: "Filter calls" })).getByRole("button", { name });
    const { rerender } = render(<MemoryRouter><CallLogTabV2 active view="calls" onView={onView} /></MemoryRouter>);
    expect(await screen.findByRole("searchbox", { name: "Search calls by name or phone" })).toBeInTheDocument();
    expect(filter("All")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(filter("Voicemail"));
    expect(onView).toHaveBeenLastCalledWith("voicemail");
    rerender(<MemoryRouter><CallLogTabV2 active view="voicemail" onView={onView} /></MemoryRouter>);
    expect(await screen.findByRole("heading", { name: "Open" })).toBeInTheDocument();
    expect(filter("Voicemail")).toHaveAttribute("aria-pressed", "true");
    expect(filter("All")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(filter("All"));
    expect(onView).toHaveBeenLastCalledWith("calls");
  });

  it("saves why a voicemail's routing was wrong", async () => {
    const routed = { ...CALLS[0], routeDecision: { id: "rd1", revision: "7", finalAction: "ring" } };
    const saved = [];
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      if (String(url).includes("/route-feedback")) saved.push(JSON.parse(opts.body));
      return ok(String(url).includes("/ai/admin/calls?") ? { calls: [routed] } : {});
    }));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Nora Open" }));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: /^Call intelligence/ }));
    fireEvent.click(screen.getByRole("button", { name: "Wrong" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Save feedback" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ verdict: "deny", note: "routing" });
  });

  it("follows along in a voicemail that is not among the latest calls", async () => {
    const text = "Please call me about ants";
    const synced = { ...CALLS[0], recording_available: true, transcript_structured: { segments: [{ speaker: "caller", start_ms: 0, end_ms: 2000, text }] } };
    vi.stubGlobal("fetch", vi.fn(async (url) => ok({ calls: String(url).includes("voicemail=1") ? [synced] : [] })));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Nora Open" }));
    expect(screen.getByRole("button", { name: "Transcript" })).toBeInTheDocument();
  });

  it("never shows an older copy of a voicemail's transcript from the call list", async () => {
    const text = "Old words before the new pass";
    const old = { ...CALLS[0], transcription: text, recording_available: true, transcript_structured: { segments: [{ speaker: "caller", start_ms: 0, end_ms: 2000, text }] } };
    const fresh = { ...CALLS[0], transcription: "New words", recording_available: true };
    vi.stubGlobal("fetch", vi.fn(async (url) => ok({ calls: [String(url).includes("voicemail=1") ? fresh : old] })));
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Nora Open" }));
    expect(screen.queryByRole("button", { name: "Transcript" })).not.toBeInTheDocument();
  });

  it("jumps from the evidence to the quoted words in a voicemail that follows along", async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const text = "Please call me about ants";
    const synced = { ...CALLS[0], transcription: text, recording_available: true, transcript_structured: { segments: [{ speaker: "caller", start_ms: 0, end_ms: 2000, text }] } };
    const intelligence = {
      summary: null, outcome: {}, intent: { pests_observed: [] }, property: {}, appointment: {}, prices: {}, objections: [], buying_signals: [],
      links: { customer_link: {} }, recordings: { additional: [], superseded: [] }, processing: { phase: "complete" },
      outcomes: { lead: null, estimates: [], appointments: [], invoices: [], revenue_cents: 0 },
      commitments: [{ id: "p1", party: "waves", kind: "callback", description: "Call Nora", status: "open", source: "ai", evidence: [{ quote: "call me about ants", matched: true }] }],
    };
    vi.stubGlobal("fetch", vi.fn(async (url) => ok(String(url).includes("/intelligence") ? { features: {}, intelligence } : { calls: String(url).includes("voicemail=1") ? [synced] : [] })));
    const { container } = render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: "Nora Open" }));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: /^Call intelligence/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Jump" }));
    expect(container.querySelector(`#call-transcript-mark-${synced.id}`)).toHaveTextContent("call me about ants");
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    expect(container.querySelector(`#call-transcript-mark-${synced.id}`)).toBeNull();
  });

  it("shows the whole voicemail once its row is opened", async () => {
    stubFetch([]);
    render(<MemoryRouter><CallLogTabV2 active view="voicemail" /></MemoryRouter>);
    const row = await screen.findByRole("button", { name: "Nora Open" });
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByText("Please call me about ants")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Profile" })).toBeInTheDocument();
  });
});
