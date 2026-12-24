// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallLogTabV2 from "./CallLogTabV2";

// Synthetic numbers and ids only. Every request is answered here; nothing is dialed or sent.
const WAVES_LINE = "+19412975749";
const CUSTOMER_LINE = "+19415550123";
const NOW = new Date("2026-11-17T15:00:30.000Z");

const row = (over = {}) => ({
  id: "call-1",
  direction: "inbound",
  from_phone: CUSTOMER_LINE,
  to_phone: WAVES_LINE,
  answered_by: "human",
  duration_seconds: 60,
  created_at: NOW.toISOString(),
  ...over,
});

let listed;
let linked;
let requests;

const listUrls = () => requests.filter((r) => r.method === "GET" && /\/ai\/admin\/calls\?(?!id=|waiting=|promised=)/.test(r.url)).map((r) => r.url);
const posts = (path) => requests.filter((r) => r.method === "POST" && r.url.includes(path));

function answer(url, method) {
  if (method === "POST") return { success: true };
  if (url.includes("route-calibration") || url.includes("/admin/call-recordings/stats")) return {};
  if (url.includes("/ai/admin/calls?id=")) return { calls: linked };
  if (url.includes("/ai/admin/calls?")) return { calls: listed };
  return {};
}

beforeEach(() => {
  listed = [row()];
  linked = [];
  requests = [];
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const method = options.method || "GET";
    requests.push({ url: String(url), method, body: options.body ? JSON.parse(options.body) : null });
    return { ok: true, status: 200, json: async () => answer(String(url), method) };
  }));
});
afterEach(() => {
  cleanup();
  window.location.hash = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (props = {}, hash = "") => {
  window.location.hash = hash;
  return render(<MemoryRouter><CallLogTabV2 {...props} /></MemoryRouter>);
};

describe("Calls reloads keep what the screen shows", () => {
  it("keeps the search when the list reloads three seconds after Make a Call", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();
    await screen.findByRole("button", { name: "Lead" });
    fireEvent.change(screen.getByLabelText("Search calls by name or phone"), { target: { value: "Example" } });
    await act(() => vi.advanceTimersByTimeAsync(400));
    fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "9415550188" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Call" }).find((button) => !button.closest("[role=group]"))); // the dial form's
    await screen.findByText("Call initiated. Your phone will ring shortly.");
    const before = listUrls().length;
    await act(() => vi.advanceTimersByTimeAsync(3100));
    expect(listUrls().length).toBe(before + 1);
    expect(listUrls().at(-1)).toContain("search=Example");
  });

  it("sends no From number, because the server picks the caller ID", async () => {
    show();
    await screen.findByRole("button", { name: "Lead" });
    expect(screen.queryByText("From")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search by name or enter phone number"), { target: { value: "9415550188" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Call" }).find((button) => !button.closest("[role=group]"))); // the dial form's
    await waitFor(() => expect(posts("/admin/communications/call")).toHaveLength(1));
    expect(posts("/admin/communications/call")[0].body).not.toHaveProperty("fromNumber");
  });

  it("stops asking for a late summary while the Calls tab is hidden, and reloads when it is shown again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
    const waiting = { live_transcription: { stopped_at: "2026-11-17T15:00:00.000Z", early_summary_claimed_at: "2026-11-17T15:00:03.000Z" } };
    listed = [row({ metadata: waiting, created_at: "2026-11-17T14:58:00.000Z" })];
    const view = show({ active: true });
    await screen.findByRole("button", { name: "Lead" });
    await act(() => vi.advanceTimersByTimeAsync(20_500));
    const polled = listUrls().length;
    expect(polled).toBeGreaterThan(1);
    view.rerender(<MemoryRouter><CallLogTabV2 active={false} /></MemoryRouter>);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(listUrls().length).toBe(polled);
    view.rerender(<MemoryRouter><CallLogTabV2 active /></MemoryRouter>);
    await waitFor(() => expect(listUrls().length).toBe(polled + 1));
  });

  it("offers older calls when the list is full, and asks for the next page", async () => {
    listed = Array.from({ length: 200 }, (_, i) => row({ id: `call-${i}`, customer_id: `cust-${i}`, first_name: "Example" }));
    show();
    // Text queries: a role query over 200 rows takes too long.
    const older = await screen.findByText("Load", {}, { timeout: 10000 });
    expect(listUrls().at(-1)).toContain("limit=200");
    fireEvent.click(older);
    await waitFor(() => expect(listUrls().at(-1)).toContain("limit=400"));
    // 200 of 400 came back: there is nothing older.
    await waitFor(() => expect(screen.queryByText("Load")).not.toBeInTheDocument());
  });
});

describe("A link to one call", () => {
  const LINK = "#tab=calls&call=call-1";

  it("scrolls to the call once; a later reload leaves the page where staff moved it", async () => {
    listed = [row({ routeDecision: { id: "route-1", finalAction: "lead", revision: "1" } })];
    show({}, LINK);
    fireEvent.click(await screen.findByRole("button", { name: "Right" }));
    await screen.findByText("Decision accepted.");
    await waitFor(() => expect(listUrls().length).toBeGreaterThan(1));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
    const go = (hash) => act(async () => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await go("#tab=owed");
    await go(LINK);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("says so when the call is not in the log, and Try again asks again", async () => {
    let found = [];
    const answerNow = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => (String(url).includes("?id=call-gone")
      ? { ok: true, status: 200, json: async () => ({ calls: found }) } : answerNow(url, options)));
    show({}, "#tab=calls&call=call-gone");
    expect(await screen.findByText("The linked call is not in the call log.")).toBeInTheDocument();
    found = [row({ id: "call-gone" })];
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(document.getElementById("call-intel-call-gone")).not.toBeNull());
    expect(screen.queryByText("The linked call is not in the call log.")).not.toBeInTheDocument();
  });

  it("opens the linked call with its Details", async () => {
    listed = [row(), row({ id: "call-2", from_phone: "+19415550124", answered_by: "missed", duration_seconds: 0 })];
    function Harness() {
      const location = useLocation();
      return <output data-testid="hash">{location.hash}</output>;
    }
    render(<MemoryRouter><Routes><Route path="*" element={<><Harness /><CallLogTabV2 /></>} /></Routes></MemoryRouter>);
    await waitFor(() => expect(document.getElementById("call-row-call-1")).not.toBeNull());
    expect(document.getElementById("call-intel-call-1")).toBeNull();
    await act(async () => {
      window.location.hash = LINK;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await waitFor(() => expect(document.getElementById("call-intel-call-1")).not.toBeNull());
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["on the call opened after it", LINK],
    ["on the list after the link is gone", "#tab=calls"],
  ])("does not put a late answer for one link %s", async (_place, next) => {
    let answerGone;
    const answerNow = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (String(url).includes("?id=call-gone")
      ? new Promise((resolve) => { answerGone = () => resolve({ ok: true, status: 200, json: async () => ({ calls: [] }) }); })
      : answerNow(url, options)));
    show({}, "#tab=calls&call=call-gone");
    await waitFor(() => expect(answerGone).toBeTypeOf("function"));
    await act(async () => {
      window.location.hash = next;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await act(async () => answerGone());
    expect(screen.queryByText("The linked call is not in the call log.")).not.toBeInTheDocument();
  });
});

describe("Call row actions", () => {
  function LeadProbe() {
    const location = useLocation();
    return <output data-testid="lead">{location.search}</output>;
  }

  it("creates a lead with the customer's number after a call Waves placed", async () => {
    listed = [row({ direction: "outbound", from_phone: WAVES_LINE, to_phone: CUSTOMER_LINE, caller_city: "Bradenton", caller_state: "FL" })];
    render(
      <MemoryRouter initialEntries={["/admin/communications"]}>
        <Routes>
          <Route path="/admin/communications" element={<CallLogTabV2 />} />
          <Route path="/admin/customers/new" element={<LeadProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Lead" }));
    expect((await screen.findByTestId("lead")).textContent).toBe("?phone=%2B19415550123");
  });

  it("holds the Right and Wrong buttons of every row while one answer saves", async () => {
    const decision = (id) => ({ id, finalAction: "lead", revision: "1" });
    listed = [row({ routeDecision: decision("route-1") }), row({ id: "call-2", from_phone: "+19415550124", routeDecision: decision("route-2") })];
    let finish;
    const answerNow = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (String(url).includes("/route-feedback")
      ? new Promise((resolve) => { finish = () => resolve({ ok: true, status: 200, json: async () => ({}) }); })
      : answerNow(url, options)));
    show();
    (await screen.findAllByRole("button", { name: /^\(941\) 555/ })).forEach((row) => fireEvent.click(row));
    screen.getAllByRole("button", { name: "Details" }).forEach((details) => fireEvent.click(details));
    const right = await screen.findAllByRole("button", { name: "Right" });
    fireEvent.click(right[0]);
    await waitFor(() => expect(right[1]).toBeDisabled());
    await act(async () => finish());
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Right" })[1]).toBeEnabled());
  });
});
