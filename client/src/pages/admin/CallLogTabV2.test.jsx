// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CallLogTabV2, { renderTranscriptWithHighlight } from "./CallLogTabV2";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

beforeEach(_resetAdminReadCacheForTests);

// A row's name comes first, then its tags.
const openCall = (name) => fireEvent.click(screen.getAllByRole("button", { name: name instanceof RegExp ? name : (text) => text === name || text.startsWith(`${name}, `) })[0]);
const openPart = (title) => fireEvent.click(screen.getAllByRole("button", { name: title })[0]);
const showDetails = (name) => { openCall(name); openPart("Details"); };

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

describe("call source history", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("reads older sorted records without processing them", async () => {
    const source = { kind: "google_business", label: "Google Business Profile", detail: "Maps listing · Sarasota", basis: "The dialed number belongs to the Sarasota listing." };
    const recent = { id: "recent", first_name: "Recent caller", direction: "inbound", answered_by: "human", caller_history: "returning", source_evidence: source, created_at: "2022-05-02T01:00:00Z" };
    const old = { ...recent, id: "older", first_name: "Earlier caller", caller_history: "first", twilio_call_sid: "older-recording", recording_available: true, related_lead: { id: "lead-1", status: "won" } };
    const writes = [];
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      if (opts?.method && opts.method !== "GET") writes.push(String(url));
      const request = new URL(url, "http://localhost");
      let result = {};
      if (request.pathname.endsWith("/ai/admin/calls")) {
        if (request.searchParams.get("include_outcomes") === "1") result = { calls: [{ ...old, related_visits: [{ id: "visit-1", status: "completed", scheduled_date: "2022-05-10", invoices: [{ id: "invoice-1", status: "paid" }] }] }] };
        else if (request.searchParams.get("sort") === "source") result = { calls: [old] };
        else result = { calls: request.searchParams.has("search") ? [] : [recent] };
      }
      return { ok: true, json: async () => result };
    }));
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    expect(await screen.findByText("Recent caller")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Sort by source, ascending" }));
    expect(await screen.findByText("Earlier caller")).toBeInTheDocument();
    showDetails("Earlier caller");
    expect(screen.getByText(source.basis)).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Invoice · paid" })).toHaveAttribute("href", "/admin/invoices?invoice=invoice-1");
    expect(screen.getByRole("link", { name: /May 10 visit · completed/ })).toHaveAttribute("href", "/admin/dispatch?tab=schedule&date=2022-05-10&appointment=visit-1");
    expect(screen.getByRole("link", { name: "Open linked lead · won" })).toHaveAttribute("href", "/admin/leads?lead=lead-1");
    expect(screen.getAllByText("May 1, 2022, 9:00 PM")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Sort by received, descending" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search calls by name or phone" }), { target: { value: "missing" } });
    expect(await screen.findByText("No calls found.")).toBeInTheDocument();
    expect(writes).toEqual([]);
  });
});

describe("CallLogTabV2 call sources", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows an earlier source apart from this call", async () => {
    const calls = [
      { id: "lead", first_name: "Lead", direction: "inbound", answered_by: "human", created_at: "2026-12-02T15:00:00Z",
        source_evidence: { kind: "unknown", caller_type: "new_lead", label: "New lead", detail: null, basis: "Unproven." },
        original_source: { kind: "google_business", label: "Google Business Profile", detail: "Maps listing · Venice", basis: "Proven." } },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ calls }) })));
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    await screen.findByText("Lead");
    showDetails("Lead");
    expect(await screen.findByText("Originally came from Google Business Profile · Maps listing · Venice")).toBeVisible();
    expect(screen.getByText("New lead")).toBeInTheDocument();
  });
});

describe("CallLogTabV2 call row", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function showCall(extra, processAnswer = { success: true }) {
    const processed = [];
    const call = {
      id: "call-1", direction: "inbound", from_phone: "+19415550123", answered_by: "human", twilio_call_sid: "CA1",
      created_at: "2026-12-02T15:00:00Z", recording_available: true, transcription: "Hi, I have ants.", processing_status: "processed", ...extra,
    };
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/process/")) { processed.push(String(url)); return { ok: true, status: 200, json: async () => processAnswer }; }
      return { ok: true, status: 200, json: async () => (String(url).includes("/ai/admin/calls") ? { calls: [call] } : {}) };
    }));
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    await screen.findByText("(941) 555-0123");
    openCall(/^\(941\) 555-0123/);
    return processed;
  }

  it("keeps the AI route and Reprocess of a finished call inside the opened call", async () => {
    const processed = await showCall({ routeDecision: { id: "r1", finalAction: "auto_route" } }, { success: true, skipped: true, reason: "spam" });
    expect(screen.queryByText(/AI route/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reprocess" })).not.toBeInTheDocument();
    openPart("Details");
    expect(screen.getByText("AI route: auto route")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Right|Wrong)$/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Not reviewed/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reprocess" }));
    expect(await screen.findAllByText("Processed — classified as spam.")).toHaveLength(1);
    expect(processed).toEqual([expect.stringContaining("/process/CA1?force=true&operator=true")]);
  });

  it.each([
    ["Reprocess", "a failed call", { processing_status: "extraction_failed" }, "/process/CA1?operator=true"],
    ["Process", "a recording with no transcript", { transcription: null, processing_status: "no_transcription" }, "/process/CA1?operator=true"],
    ["Reprocess", "a finished call with no transcript or recording", { transcription: null, recording_available: false }, "/process/CA1?force=true&operator=true"],
  ])("shows %s in the row for %s", async (name, _call, extra, path) => {
    const processed = await showCall(extra);
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(processed).toEqual([expect.stringContaining(path)]));
  });

  it("offers no processing button to a login that gets no recording id", async () => {
    await showCall({ twilio_call_sid: undefined });
    openPart("Details");
    expect(screen.queryByRole("button", { name: /process/i })).not.toBeInTheDocument();
  });
});

describe("CallLogTabV2 standalone navigation", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (url) => ({
      ok: true,
      json: async () => String(url).includes("/admin/call-recordings/stats")
        ? { processing: 1, stalledClaims: 0, failed: 2, retrying: 1, reviewOpen: 3, parkedRecordings: 0, oldestUnfinishedMinutes: 12, p50PassMs7d: 41000 }
        : {
            calls: [{
              id: "call-1",
              direction: "inbound",
              from_phone: "+19415550123",
              caller_city: "Lakewood Ranch",
              caller_state: "FL",
              answered_by: "missed",
              created_at: new Date().toISOString(),
            }],
          },
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps customer creation inside the admin app", async () => {
    const openSpy = vi.spyOn(window, "open");

    render(
      <MemoryRouter initialEntries={["/admin/communications"]}>
        <Routes>
          <Route path="/admin/communications" element={<CallLogTabV2 />} />
          <Route path="/admin/customers/new" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Lead" }));

    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/admin/customers/new?phone=%2B19415550123&city=Lakewood+Ranch&state=FL",
      );
    });
    expect(openSpy).not.toHaveBeenCalled();
  });
});

// Call alerts (missed call, voicemail, repeat caller, ...) link
// /admin/communications#tab=calls&call=<call_log id>. An older call is outside
// the loaded window; the tab must fetch it by id and show it, not open empty.
describe("CallLogTabV2 call deep link from an alert", () => {
  const call = (id, phone) => ({ id, direction: "inbound", from_phone: phone, answered_by: "missed", created_at: new Date().toISOString() });
  beforeEach(() => {
    window.location.hash = "#tab=calls&call=call-old";
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url) => ({
      ok: true,
      json: async () => String(url).includes("/admin/call-recordings/stats")
        ? {}
        : { calls: [String(url).includes("id=call-old") ? call("call-old", "+19415550199") : call("call-new", "+19415550123")] },
    })));
  });
  afterEach(() => {
    cleanup();
    window.location.hash = "";
    vi.unstubAllGlobals();
  });

  it("fetches a linked call that is not in the loaded page and lists it", async () => {
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes("/ai/admin/calls?id=call-old"))).toBe(true));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Lead" })).toHaveLength(2));
  });
});

describe("CallLogTabV2 synced transcript", () => {
  const SEGMENTS = {
    segments: [
      { id: "seg_001", speaker: "A", start_ms: 0, end_ms: 2000, text: "Thanks for calling Waves." },
      { id: "seg_002", speaker: "B", start_ms: 2500, end_ms: 6000, text: "I need a termite inspection." },
    ],
  };
  const CALL = {
    id: "call-2",
    direction: "inbound",
    from_phone: "+19415550123",
    answered_by: "human",
    duration_seconds: 40,
    recording_available: true,
    recording_sid: "RE999",
    transcription: "Agent: Thanks for calling Waves.\nCaller: I need a termite inspection.",
    transcript_structured: SEGMENTS,
    created_at: new Date().toISOString(),
  };

  function stubCalls(payload) {
    vi.stubGlobal("fetch", vi.fn(async (url) => ({
      ok: true,
      json: async () => payload,
    })));
  }

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  function renderTab() {
    return render(
      <MemoryRouter initialEntries={["/admin/communications"]}>
        <Routes>
          <Route path="/admin/communications" element={<CallLogTabV2 />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it("renders clickable segments and clicking seeks the recording", async () => {
    localStorage.setItem("waves_admin_token", "staff-jwt");
    stubCalls({ calls: [CALL] });
    renderTab();

    await screen.findByText("(941) 555-0123");
    openCall("(941) 555-0123");
    openPart("Transcript");
    const lines = await screen.findAllByRole("button", { name: /Speaker/ });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toHaveTextContent("0:02");

    // Seeking an unloaded recording is a user-initiated load: the player
    // must fetch through the authenticated proxy, never a raw Twilio URL.
    fireEvent.click(lines[1]);
    await waitFor(() => {
      const audioCall = fetch.mock.calls.find(([u]) => String(u).includes("/call-recordings/audio/"));
      expect(audioCall?.[0]).toBe("/api/admin/call-recordings/audio/RE999");
    });
  });

  it("fails closed: a rejected reload drops the synced view", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (!/ai\/admin\/calls\?(days|search)/.test(String(url))) return { ok: true, json: async () => ({}) };
      calls += 1;
      if (calls === 1) return { ok: true, json: async () => ({ calls: [CALL] }) };
      throw new Error("network down");
    }));
    renderTab();

    await screen.findByText("(941) 555-0123");
    openCall("(941) 555-0123");
    openPart("Transcript");
    expect((await screen.findAllByRole("button", { name: /Speaker/ })).length).toBe(2);

    // The search debounce issues a second /ai/admin/calls request — which
    // now rejects. The synced view must not survive on stale data.
    fireEvent.change(screen.getByLabelText("Search calls by name or phone"), { target: { value: "jane" } });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Speaker/ })).not.toBeInTheDocument();
    });
  });

  it("falls back to plain text when the stored segments no longer match the transcript", async () => {
    stubCalls({ calls: [{ ...CALL, transcription: "Agent: Waves Pest Control.\nCaller: I want to cancel my lawn plan." }] });
    renderTab();
    await screen.findByText("(941) 555-0123");
    openCall("(941) 555-0123");
    openPart("Transcript");
    expect(screen.queryByRole("button", { name: /Speaker/ })).not.toBeInTheDocument();
    expect(screen.getByText(/cancel my lawn plan/)).toBeInTheDocument();
  });
});

describe("renderTranscriptWithHighlight", () => {
  afterEach(() => cleanup());

  it("marks a quote the server grounded through punctuation- and case-insensitive matching", () => {
    const text = "Agent: We'll call you back Tuesday, first thing. Caller: Thanks.";
    const { container } = render(<p>{renderTranscriptWithHighlight(text, "we\u2019ll call you back tuesday first thing", "c1")}</p>);
    const mark = container.querySelector("mark#call-transcript-mark-c1");
    expect(mark).not.toBeNull();
    expect(mark.textContent).toBe("We'll call you back Tuesday, first thing");
    expect(container.textContent).toBe(text);
  });

  it("returns the plain text when the quote is not in the transcript", () => {
    const { container } = render(<p>{renderTranscriptWithHighlight("Agent: fixture line.", "not here", "c1")}</p>);
    expect(container.querySelector("mark")).toBeNull();
    expect(container.textContent).toBe("Agent: fixture line.");
  });
});

// A failed load must not look like an empty log: the first load says so and offers Retry,
// and a failed refresh over a list already shown says the list may be out of date.
describe("CallLogTabV2 call history load failure", () => {
  const call = (id, phone) => ({ id, direction: "inbound", from_phone: phone, answered_by: "missed", created_at: new Date().toISOString() });
  let callsUp;
  let callsRequests;
  beforeEach(() => {
    callsUp = false;
    callsRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/ai/admin/calls?")) {
        callsRequests += 1;
        if (!callsUp) return { ok: false, status: 503, statusText: "Unavailable", json: async () => ({ error: "synthetic outage" }) };
        return { ok: true, status: 200, json: async () => ({ calls: [call("call-1", "+19415550123")] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows an error with Try again instead of 'No calls found.', then lists calls on Try again", async () => {
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    expect(await screen.findByText("Call history could not load.")).toBeInTheDocument();
    expect(screen.queryByText("No calls found.")).not.toBeInTheDocument();

    callsUp = true;
    const before = callsRequests;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Lead" })).toBeInTheDocument();
    expect(callsRequests).toBeGreaterThan(before);
    expect(screen.queryByText("Call history could not load.")).not.toBeInTheDocument();
  });

  it("keeps the list and warns it may be out of date when a later reload fails", async () => {
    callsUp = true;
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    await screen.findByRole("button", { name: "Lead" });

    callsUp = false;
    fireEvent.change(screen.getByLabelText("Search calls by name or phone"), { target: { value: "941" } });
    expect(await screen.findByText("Call history could not refresh. The list below may be out of date.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lead" })).toBeInTheDocument();
    expect(screen.queryByText("Call history could not load.")).not.toBeInTheDocument();
  });
});

// The main site's web-only line (+19412542617) is a Waves line no sender picker
// offers (constants/phoneNumbers.js REPLY_LINE_NUMBERS). A call to it with the
// caller ID withheld has no one to call back: the callback must never target
// the Waves line itself.
describe("CallLogTabV2 callback target on a reply-only Waves line", () => {
  const call = (id, fromPhone) => ({
    id, direction: "inbound", from_phone: fromPhone, to_phone: "+19412542617",
    answered_by: "missed", created_at: new Date().toISOString(),
  });
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (url) => ({
      ok: true,
      json: async () => String(url).includes("/admin/call-recordings/stats")
        ? {}
        : { calls: [call("call-withheld", null), call("call-known", "+19415550123")] },
    })));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("offers Call and Text only for the caller whose number is known", async () => {
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Call" }).filter((button) => button.closest("[role=group]"))).toHaveLength(1));
    expect(screen.getAllByRole("button", { name: "Text" })).toHaveLength(1);
  });
});

describe("CallLogTabV2 C2-11 & C2-29 regressions", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("never auto-POSTs /admin/call-recordings/process on tab load (C2-11)", async () => {
    const postUrls = [];
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      if (opts?.method === "POST") postUrls.push(String(url));
      return {
        ok: true,
        json: async () => String(url).includes("/admin/call-recordings/stats")
          ? {}
          : {
              calls: [{
                id: "call-unprocessed",
                twilio_call_sid: "CA" + "1".repeat(32),
                direction: "inbound",
                from_phone: "+19415550123",
                answered_by: "human",
                duration_seconds: 8,
                recording_available: true,
                transcription: null,
                processing_status: null,
                created_at: new Date().toISOString(),
              }],
            },
      };
    }));
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    const processBtn = await screen.findByRole("button", { name: "Process" });
    expect(processBtn).toBeInTheDocument();
    expect(postUrls).toEqual([]);
  });

  it("fetches /ai/admin/calls once on mount (no double mount fetch) (C2-29)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listFetches = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("/ai/admin/calls?days")) {
        listFetches += 1;
        return { ok: false, status: 503, json: async () => ({ error: "down" }) };
      }
      return { ok: true, json: async () => ({}) };
    }));
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    expect(await screen.findByText("Call history could not load.")).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(500);
    expect(listFetches).toBe(1);
  });

  it("ignores stale out-of-order Make-a-Call autocomplete responses (C2-29)", async () => {
    let resolveFirst;
    let resolveSecond;
    vi.stubGlobal("fetch", vi.fn((url) => {
      const u = String(url);
      if (u.includes("/admin/customers?search=ja")) {
        return new Promise((resolve) => {
          if (u.includes("search=jan")) resolveSecond = resolve;
          else resolveFirst = resolve;
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ calls: [] }) });
    }));
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    const toInput = await screen.findByLabelText("Search by name or enter phone number");
    fireEvent.change(toInput, { target: { value: "ja" } });
    await waitFor(() => expect(resolveFirst).toBeTruthy());
    fireEvent.change(toInput, { target: { value: "jan" } });
    await waitFor(() => expect(resolveSecond).toBeTruthy());
    resolveSecond({ ok: true, json: async () => ({ customers: [{ id: "c2", firstName: "Janet", lastName: "New", phone: "+19415550002" }] }) });
    expect(await screen.findByText("Janet New")).toBeInTheDocument();
    resolveFirst({ ok: true, json: async () => ({ customers: [{ id: "c1", firstName: "Jack", lastName: "Stale", phone: "+19415550001" }] }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("Janet New")).toBeInTheDocument();
    expect(screen.queryByText("Jack Stale")).not.toBeInTheDocument();
  });

  it("collapses the phone dialer below 768px", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn(async (url) => ({
      ok: true,
      json: async () => String(url).includes("/ai/admin/calls")
        ? {
            calls: [
              { id: "c-missed", direction: "inbound", from_phone: "+19415550111", first_name: "Missed Caller", answered_by: "missed", created_at: new Date().toISOString() },
              { id: "c-ans", direction: "inbound", from_phone: "+19415550112", first_name: "Answered Caller", answered_by: "human", created_at: new Date().toISOString() },
            ],
          }
        : {},
    })));
    try {
      render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
      expect(await screen.findByText("Missed Caller")).toBeInTheDocument();
      // The dialer starts collapsed below 768px so Call History stays above the fold.
      const dialerSummary = screen.getByLabelText("Search by name or enter phone number").closest("details");
      expect(dialerSummary).not.toHaveAttribute("open");
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});

const INTELLIGENCE = {
  call_id: "3", summary: null, outcome: {}, intent: { pests_observed: [] }, property: {}, appointment: {}, prices: {}, objections: [], buying_signals: [],
  links: { customer_link: {} }, recordings: { additional: [], superseded: [] }, processing: { phase: "complete" },
  outcomes: { lead: null, estimates: [], appointments: [], invoices: [], revenue_cents: 0 },
  commitments: [{ id: "p1", party: "waves", kind: "callback", description: "Call Dana about the quote", status: "open", source: "ai", evidence: [] }],
};

describe("CallLogTabV2 calls by time", () => {
  // Noon in Florida: near midnight a call from a moment ago is already yesterday's.
  const NOON = new Date("2026-12-29T17:00:00Z");
  const at = (days) => new Date(NOON.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  const call = (id, name, over) => ({ id, first_name: name, direction: "inbound", from_phone: `+1941555010${id}`, answered_by: "human", created_at: at(1), ...over });
  const missed = call("1", "Marcus", { answered_by: "missed" });
  const stale = call("2", "Stale", { answered_by: "missed", created_at: at(9) });
  const promised = call("3", "Dana");
  const plain = call("4", "Priya");
  const older = call("5", "Olive", { answered_by: "voicemail", transcription: "Please call me", created_at: at(20) });
  let promises;
  let oldPromised;
  let recent;
  let waiting;
  let down;
  let writes;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOON });
    waiting = [missed, stale, older];
    promises = [{ id: "p1", updated_at: "v1", call_log_id: "3", description: "Call Dana about the quote" }];
    recent = [plain, missed, promised, stale];
    oldPromised = [];
    down = () => false;
    writes = [];
    vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
      const u = String(url);
      const ok = (body) => ({ ok: true, status: 200, json: async () => body });
      if (down(u)) return { ok: false, status: down(u), headers: new Headers(), clone: () => ({ json: async () => ({}) }), json: async () => ({}) };
      if (u.includes("/admin/voicemail/")) {
        writes.push(`${opts.method} ${u}`);
        waiting = opts.method === "POST" ? waiting.filter((c) => c.id !== "1") : [missed, ...waiting];
        return ok({ id: "1", voicemail_done_at: opts.method === "POST" ? at(0) : null, voicemail_reopened_at: opts.method === "POST" ? null : new Date(Date.now() + 1000).toISOString() });
      }
      if (u.includes("/commitments/p1")) {
        const { action, expected_at } = JSON.parse(opts.body);
        writes.push(`${opts.method} p1 ${action} ${expected_at}`);
        promises = action === "fulfill" ? [] : [{ id: "p1", updated_at: "v3", call_log_id: "3", description: "Call Dana about the quote" }];
        return ok({ commitment: { id: "p1", updated_at: "v2" } });
      }
      if (u.includes("waiting=1")) return ok({ calls: waiting });
      if (u.includes("/commitments/open")) return ok({ commitments: promises, enabled: true });
      if (u.includes("/intelligence")) return ok({ features: { commitments: true, admin: true }, intelligence: INTELLIGENCE });
      if (u.includes("promised=1")) return ok({ calls: oldPromised });
      if (u.includes("search=")) return ok({ calls: [missed, plain] });
      return ok(u.includes("/ai/admin/calls?") ? { calls: recent } : {});
    }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  const rowsOf = (root) => [...root.querySelectorAll('[id^="call-row-"]')].map((r) => r.id.slice(9));
  const names = (title) => { const heading = screen.queryByRole("heading", { name: title }); return heading ? rowsOf(heading.closest("section")) : []; };
  const allRows = () => rowsOf(document);
  const toReturn = () => allRows().filter((id) => [...document.getElementById(`call-row-${id}`).querySelectorAll(".ui-tag")].some((t) => t.textContent === "Call back"));
  const show = async () => { render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>); await screen.findByText("Dana"); };
  const showCallBack = async () => { await show(); fireEvent.click(await screen.findByRole("button", { name: /^Call back/ })); };
  const pulses = (id) => [...document.getElementById(`call-row-${id}`).querySelectorAll(".ui-tag")].filter((t) => t.querySelector(".ui-tag-dot--active")).map((t) => t.textContent);

  it("lists every call by the time it came in, a call to return among them", async () => {
    recent = [call("4", "Priya", { created_at: at(0), duration_seconds: 120 }), { ...missed, created_at: at(0.0001) }, promised, stale];
    waiting = [recent[1], stale, older];
    await show();
    await waitFor(() => expect(toReturn()).toEqual(["1", "3"]));
    // Olive's voicemail is past the week and the list has not reached it: it is under the filter only.
    expect(allRows()).toEqual(["4", "1", "3", "2"]);
    expect(names("Yesterday")).toEqual(["3"]);
    expect(names("Earlier")).toEqual(["2"]);
    expect(document.getElementById("call-row-4")).toHaveTextContent("Answered, 2 min");
    expect(pulses("1")).toEqual(["Call back", "Missed"]);
    expect(pulses("3")).toEqual(["Call back"]);
  });

  it("has Call and Text on every row, and Done where a call waits", async () => {
    await show();
    await waitFor(() => expect(toReturn()).toHaveLength(2));
    const buttons = (group) => within(screen.getByRole("group", { name: group })).getAllByRole("button").map((b) => b.textContent);
    expect(buttons("Call or text Priya")).toEqual(["Call", "Text"]);
    expect(buttons("Actions for Marcus")).toEqual(["Call", "Done", "Text"]);
    expect(buttons("Actions for Dana")).toEqual(["Call", "Done", "Text"]);
  });

  it("filters to the calls to return, however old, and counts them", async () => {
    await showCallBack();
    await waitFor(() => expect(screen.getByRole("button", { name: "Call back (3)" })).toHaveAttribute("aria-pressed", "true"));
    expect(allRows().sort()).toEqual(["1", "3", "5"]);
    expect(names("Older than 7 days")).toEqual(["5"]);
    expect(screen.getByText("Call Dana about the quote")).toBeInTheDocument();
  });

  it("folds a caller's calls of one day into the newest, and never a call that waits", async () => {
    const from = { from_phone: "+17865550188", created_at: at(0) };
    const t = (s) => new Date(Date.now() - s * 1000).toISOString();
    recent = [call("a", "", { ...from, created_at: t(1), answered_by: "voicemail", transcription: "[NO SPEECH]" }), call("b", "", { ...from, created_at: t(2) }),
      call("c", "", { ...from, created_at: t(3), answered_by: "voicemail", transcription: "Call me" }), call("d", "", { ...from, created_at: t(4) }), promised];
    waiting = [recent[2]];
    await show();
    await waitFor(() => expect(toReturn()).toContain("c"));
    expect(allRows()).toEqual(["b", "c", "3"]);
    const row = document.getElementById("call-row-c");
    expect(row).toHaveTextContent("3 calls");
    fireEvent.click(within(row).getAllByRole("button")[0]);
    expect(rowsOf(row)).toEqual(["a", "d"]);
  });

  it("folds dead air and spam from strangers under one line, never a customer's", async () => {
    recent = [call("j1", "", { created_at: at(0), answered_by: "voicemail", transcription: "[NO SPEECH]" }), call("j2", "", { created_at: at(0), processing_status: "spam" }),
      call("k", "Kay", { created_at: at(0), customer_id: "cust-k", processing_status: "spam" }), promised];
    waiting = [recent[1]];
    await show();
    await waitFor(() => expect(toReturn()).toEqual(["3"]));
    expect(allRows()).toEqual(["k", "3"]);
    fireEvent.click(screen.getByRole("button", { name: "2 dead air or spam" }));
    expect(allRows()).toEqual(["k", "j1", "j2", "3"]);
  });

  it("closes a promised callback with Done, and Undo opens it again", async () => {
    await show();
    fireEvent.click(within(await screen.findByRole("group", { name: "Actions for Dana" })).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Dana is done.")).toBeInTheDocument();
    await waitFor(() => expect(toReturn()).not.toContain("3"));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(toReturn()).toContain("3"));
    // Nothing else is written: the call was answered, so only its promise was open. Undo names the version Done saved.
    expect(writes).toEqual(["PATCH p1 fulfill v1", "PATCH p1 reopen v2"]);
  });

  it("keeps a promised callback on a call too old for the list", async () => {
    const text = "Please call me about termites";
    oldPromised = [call("6", "Theo", { created_at: at(200), transcription: text, recording_available: true, transcript_structured: { segments: [{ speaker: "caller", start_ms: 0, end_ms: 2000, text }] } })];
    promises.push({ call_log_id: "6", description: "Call Theo about termites" });
    await showCallBack();
    await waitFor(() => expect(toReturn()).toContain("6"));
    expect(screen.getByText("Call Theo about termites")).toBeInTheDocument();
    // Its transcript follows the recording like any other call's.
    fireEvent.click(screen.getByRole("button", { name: /^Theo/ }));
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    expect(screen.getByRole("button", { name: new RegExp(text) })).toBeInTheDocument();
  });

  it("keeps a promised callback on a voicemail marked Done, until the promise is closed", async () => {
    oldPromised = [call("7", "Uma", { answered_by: "voicemail", transcription: "Call me", voicemail_done_at: at(0) })];
    promises.push({ call_log_id: "7", description: "Call Uma on Friday" });
    await showCallBack();
    await waitFor(() => expect(toReturn()).toContain("7"));
  });

  it("reads every page of open promises", async () => {
    oldPromised = [call("8", "Vic", { created_at: at(200) })];
    const read = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      if (!String(url).includes("/commitments/open")) return read(url, opts);
      const more = !String(url).includes("offset=200");
      return { ok: true, status: 200, json: async () => ({ commitments: more ? promises : [{ call_log_id: "8", description: "Call Vic" }], next_offset: more ? 200 : null }) };
    });
    await showCallBack();
    await waitFor(() => expect(toReturn()).toEqual(expect.arrayContaining(["3", "8"])));
  });

  it("drops the tag from a call once its promise is closed inside the call", async () => {
    await show();
    fireEvent.click(await screen.findByRole("button", { name: /^Dana/ }));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const done = await waitFor(() => within(document.getElementById("call-intel-3")).getByRole("button", { name: "Done" }));
    fireEvent.click(done);
    const how = await screen.findByRole("dialog", { name: "How was it done?" });
    expect(toReturn()).toContain("3");
    promises = [];
    fireEvent.click(within(how).getByRole("button", { name: "Call" }));
    await waitFor(() => expect(toReturn()).not.toContain("3"));
    expect(allRows()).toContain("3");
  });

  it("marks a missed call done where it stands, and can undo it", async () => {
    await show();
    fireEvent.click(within(await screen.findByRole("group", { name: "Actions for Marcus" })).getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Marcus is done.")).toBeInTheDocument();
    await waitFor(() => expect(toReturn()).not.toContain("1"));
    expect(allRows()).toContain("1");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(toReturn()).toContain("1"));
    expect(writes).toEqual(["POST /api/admin/voicemail/1/done", "DELETE /api/admin/voicemail/1/done"]);
  });

  it("keeps Undo for the half of Done that saved, and undoes both halves after a retry", async () => {
    promises = [{ id: "p1", updated_at: "v1", call_log_id: "1", description: "Call Marcus" }];
    down = (u) => (u.includes("/commitments/p1") ? 409 : 0);
    await show();
    await waitFor(() => expect(toReturn()).toEqual(["1"]));
    const done = () => fireEvent.click(within(screen.getByRole("group", { name: "Actions for Marcus" })).getByRole("button", { name: "Done" }));
    done();
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(screen.queryByText("Marcus is done.")).not.toBeInTheDocument();
    await waitFor(() => expect(undo).toBeEnabled());
    down = () => false;
    done();
    expect(await screen.findByText("Marcus is done.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(writes).toEqual(["POST /api/admin/voicemail/1/done", "PATCH p1 fulfill v1", "DELETE /api/admin/voicemail/1/done", "PATCH p1 reopen v2"]));
  });

  it("shows only what a search found", async () => {
    await show();
    fireEvent.change(screen.getByLabelText("Search calls by name or phone"), { target: { value: "a" } });
    await waitFor(() => expect(allRows()).toEqual(["1", "4"]));
    expect(toReturn()).toEqual(["1"]);
  });

  it("says so when the waiting calls cannot load, and lists every call; a 403 on promises is not an error", async () => {
    down = (u) => (u.includes("waiting=1") ? 500 : u.includes("/commitments/open") ? 403 : 0);
    render(<MemoryRouter><CallLogTabV2 /></MemoryRouter>);
    expect(await screen.findByText(/Could not load every call to return/)).toBeInTheDocument();
    expect(screen.getByText("Marcus")).toBeInTheDocument();
    down = (u) => (u.includes("/commitments/open") ? 403 : 0);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(toReturn()).toEqual(["1"]));
    expect(screen.queryByText(/Could not load every call to return/)).not.toBeInTheDocument();
  });

  it("shows the arrow only for text that is cut off, and opens it in place", async () => {
    const heights = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function read() { return this.textContent === "Please call me" ? 60 : 0; });
    await showCallBack();
    const arrow = await screen.findByRole("button", { name: "Show all of the text from Olive" });
    expect(screen.queryByRole("button", { name: "Show all of the text from Dana" })).not.toBeInTheDocument();
    fireEvent.click(arrow);
    expect(screen.getByRole("button", { name: "Show less of the text from Olive" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Olive, Call back, Voicemail" })).toHaveAttribute("aria-expanded", "false");
    heights.mockRestore();
  });
});
