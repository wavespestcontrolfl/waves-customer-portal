// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OwedTabV2, { dueLabel, whoLabel } from "./OwedTabV2";

const rows = () => [
  {
    id: "c1", call_log_id: "11111111-2222-4333-8444-555555555555", party: "waves", kind: "send_estimate", description: "Send the caller an estimate",
    status: "open", source: "ai", human_state: null, due_at: null, overdue: true, call_started_at: "2026-09-01T14:00:00Z",
    customer_id: "cust-1", customer_first_name: "Test", customer_last_name: "Customer", from_phone: "+15555550123", direction: "inbound",
    fulfillment: null, extractor_version: "commitments-v1",
  },
  {
    id: "c2", call_log_id: "22222222-2222-4333-8444-555555555555", party: "waves", kind: "callback", description: "Call the caller back (promised by the AI phone assistant)",
    status: "open", source: "ai", human_state: null, due_at: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(), overdue: false, call_started_at: "2026-09-02T14:00:00Z",
    customer_id: null, from_phone: "+15555550177", direction: "inbound",
    fulfillment: { kind: "outbound_call", strength: "association", basis: "completed_outbound_call_to_caller_within_14_days", matched_at: "2026-09-03T14:00:00Z" },
    extractor_version: "relay-v1",
  },
];

// The Closed-automatically read is its own request: walk-counting tests answer
// it separately so their request numbers keep meaning "queue reads".
const AUTO_CLOSED_EMPTY = { ok: true, status: 200, json: async () => ({ commitments: [] }) };
const isAutoClosed = (url) => String(url).includes("/commitments/auto-closed");

let calls;
let autoClosedRows;
beforeEach(() => {
  autoClosedRows = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-05T15:00:00Z"));
  calls = [];
  Object.assign(cards, { summary: null, proposals: 0, refreshKey: null });
  localStorage.setItem("waves_admin_token", "t");
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
    if (isAutoClosed(url)) return { ok: true, status: 200, json: async () => ({ commitments: autoClosedRows }) };
    if (String(url).includes("/commitments/open")) return { ok: true, status: 200, json: async () => ({ commitments: rows(), overdue_implicit_days: 3 }) };
    return { ok: true, status: 200, json: async () => ({ commitment: {} }) };
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = "";
});

// Follow-through has its own browser workflow; these tests isolate the legacy
// ledger. The stub reports whatever summary a test hands it (null = the card
// feed never loaded, which is also what a failed card request reports).
const cards = vi.hoisted(() => ({ summary: null, proposals: 0, refreshKey: null }));
vi.mock("../../components/admin/AdminFollowThroughCards", async () => {
  const { useEffect } = await import("react");
  return { default: ({ onSummary, onProposalCount, refreshKey }) => {
    cards.refreshKey = refreshKey;
    useEffect(() => { if (cards.summary) onSummary?.(cards.summary); onProposalCount?.(cards.proposals); return () => onProposalCount?.(0); }, [onSummary, onProposalCount]);
    return null;
  } };
});

const openMessages = vi.hoisted(() => vi.fn());
vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({ useCustomerSms: () => openMessages }));

const answer = async (name) => fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name }));

describe("OwedTabV2", () => {
  it("a promise with a visit on the books says when the visit is, and asks how when staff press Done", async () => {
    const [first] = rows();
    const visit = { ...first, kind: "schedule_visit", description: "Come out for the ants", overdue: false,
      fulfillment: { kind: "appointment_booked", strength: "association", awaiting_visit: true, matched_at: "2026-09-04T14:00:00Z", visit_due_at: "2026-09-09T03:59:00Z" } };
    fetch.mockImplementation(async (url) => ({ ok: true, status: 200, json: async () => ({ commitments: isAutoClosed(url) ? [] : [visit] }) }));
    render(<OwedTabV2 />);
    // The Eastern day, though it is already the 9th in UTC.
    expect(await screen.findByText("Visit booked for Tue, Sep 8")).toBeInTheDocument();
    expect(screen.queryByText(/Possibly kept/)).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    expect(await screen.findByText("How was it done?")).toBeInTheDocument();
  });

  it("a promise only the owner clears offers Move, and neither Done nor Dismiss", async () => {
    const owed = { ...rows()[0], kind: "other", description: "Refund the July visit", owner_only: true };
    fetch.mockImplementation(async (url) => ({ ok: true, status: 200, json: async () => ({ commitments: isAutoClosed(url) ? [] : [owed] }) }));
    render(<OwedTabV2 />);
    expect(await screen.findByText("Only Adam can clear this")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move" })).toBeInTheDocument();
    for (const name of ["Done", "Dismiss"]) expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
  });

  it("paints only the latest response: a filter change while an earlier load is pending is not overwritten when the older reply lands", async () => {
    let releaseFirst;
    const firstReply = new Promise((resolve) => { releaseFirst = resolve; });
    globalThis.fetch.mockImplementation(async (url) => {
      if (isAutoClosed(url)) return AUTO_CLOSED_EMPTY;
      if (String(url).includes("party=waves")) { await firstReply; return { ok: true, status: 200, json: async () => ({ commitments: rows(), overdue_implicit_days: 3 }) }; }
      return { ok: true, status: 200, json: async () => ({ commitments: [], overdue_implicit_days: 3 }) };
    });
    render(<OwedTabV2 />);
    fireEvent.click(screen.getByRole("button", { name: "Customer" }));
    await waitFor(() => expect(screen.getByText(/Nothing owed/)).toBeInTheDocument());
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("Send the caller an estimate")).not.toBeInTheDocument();
    expect(screen.getByText(/Nothing owed/)).toBeInTheDocument();
  });

  it("shows whose promises in the page's second row, not as record tabs", async () => {
    render(<OwedTabV2 />);
    const row = within(screen.getByRole("navigation", { name: "Whose promises" }));
    expect(row.getByRole("button", { name: "Waves" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(row.getByRole("button", { name: "All" }));
    expect(row.getByRole("button", { name: "All" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("lists open promises overdue-first with who, source, and the possibly-kept hint", async () => {
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText("Send the caller an estimate")).toBeInTheDocument());
    expect(calls.find((c) => c.url.includes("/commitments/open")).url).toContain("/admin/call-recordings/commitments/open?party=waves");
    expect(screen.getByText(/Overdue · open since/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Test Customer" })).toHaveAttribute("href", "/admin/customers?customerId=cust-1");
    expect(screen.getByText("AI assistant")).toBeInTheDocument();
    expect(screen.getByText(/Possibly kept: outbound call/)).toBeInTheDocument();
    expect(screen.getByText(/2 open · 1 overdue/)).toBeInTheDocument();
  });

  it("puts the promised quote's own step first: its draft, else the builder filled in", async () => {
    const base = { ...rows()[0], fulfillment: null };
    const list = [
      { ...base, id: "q1", description: "Has a draft", quote: { draft: { id: "est-1", price: "$84 a month", proposal: false }, lead: null } },
      { ...base, id: "q2", description: "Has none", quote: { draft: null, lead: { id: "lead-1", first_name: "Sam", phone: "+15555550123", service_interest: "Lawn" } } },
      { ...base, id: "q3", description: "Technician login" },
    ];
    globalThis.fetch.mockImplementation(async (url) => (isAutoClosed(url) ? AUTO_CLOSED_EMPTY : { ok: true, status: 200, json: async () => ({ commitments: list }) }));
    render(<OwedTabV2 />);
    const card = async (text) => within((await screen.findByText(text)).closest("li"));
    const draft = await card("Has a draft");
    expect(draft.getByRole("link", { name: "Review" })).toHaveAttribute("href", "/admin/estimates?editEstimateId=est-1");
    expect(draft.getByText("Draft: $84 a month")).toBeInTheDocument();
    expect((await card("Has none")).getByRole("link", { name: "Estimate" })).toHaveAttribute("href", "/admin/pipeline?tab=new&leadId=lead-1&customerName=Sam&customerPhone=%2B15555550123&serviceInterest=Lawn");
    expect((await card("Technician login")).queryByRole("link", { name: /Review|Estimate/ })).not.toBeInTheDocument();
  });

  it("never marks customer-party promises as overdue even when due_at passed", async () => {
    const customerRows = [{
      id: "cust-p1", call_log_id: "33333333-2222-4333-8444-555555555555", party: "customer", kind: "send_photos",
      description: "Customer will text photos", status: "open", source: "ai", human_state: null,
      due_at: "2020-01-01T14:00:00Z", overdue: true, call_started_at: "2020-01-01T12:00:00Z",
      customer_id: "cust-1", customer_first_name: "Test", customer_last_name: "Customer", from_phone: "+15555550123", direction: "inbound",
    }];
    globalThis.fetch.mockImplementation(async (url) => (isAutoClosed(url) ? AUTO_CLOSED_EMPTY
      : { ok: true, status: 200, json: async () => ({ commitments: customerRows, overdue_implicit_days: 3 }) }));
    render(<OwedTabV2 />);
    fireEvent.click(screen.getByRole("button", { name: "Customer" }));
    await waitFor(() => expect(screen.getByText("Customer will text photos")).toBeInTheDocument());
    expect(screen.getByText(/1 open$/)).toBeInTheDocument();
    expect(screen.queryByText(/overdue/i)).not.toBeInTheDocument();
  });

  it("keeps Waves' callback rows in the ledger until the card feed itself loads enabled", async () => {
    globalThis.fetch.mockImplementation(async (url) => (isAutoClosed(url) ? AUTO_CLOSED_EMPTY
      : { ok: true, status: 200, json: async () => ({ commitments: rows(), overdue_implicit_days: 3, callbacks_enabled: true }) }));
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText("Send the caller an estimate")).toBeInTheDocument());
    expect(screen.getByText(/Call the caller back/)).toBeInTheDocument();
    expect(screen.getByText(/2 open · 1 overdue/)).toBeInTheDocument();
  });

  it("hands Waves' callbacks to the cards once they load, folding their counts and pagination into the summary", async () => {
    cards.summary = { enabled: true, open: 100, overdue: 4, hasMore: true };
    globalThis.fetch.mockImplementation(async (url) => (isAutoClosed(url) ? AUTO_CLOSED_EMPTY
      : { ok: true, status: 200, json: async () => ({ commitments: rows(), overdue_implicit_days: 3, callbacks_enabled: true }) }));
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText("Send the caller an estimate")).toBeInTheDocument());
    expect(screen.queryByText(/Call the caller back/)).not.toBeInTheDocument();
    expect(screen.getByText(/101\+ open · 5 overdue/)).toBeInTheDocument();
  });

  it("searches the whole queue once typing pauses, listing callbacks itself, and Clear search brings the cards back", async () => {
    cards.summary = { enabled: true, open: 3, overdue: 0, hasMore: false };
    globalThis.fetch.mockImplementation(async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET" });
      if (isAutoClosed(url)) return { ok: true, status: 200, json: async () => ({ commitments: [{ ...rows()[1], id: "k1", description: "Closed by itself" }] }) };
      const none = String(url).includes("q=nobody");
      const more = String(url).includes("q=pat") && !String(url).includes("offset=");
      return { ok: true, status: 200, json: async () => ({ commitments: none ? [] : rows(), has_more: more, next_offset: more ? 200 : null, overdue_implicit_days: 3 }) };
    });
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText(/4 open/)).toBeInTheDocument());
    expect(screen.queryByText(/Call the caller back/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Closed by itself")).toBeInTheDocument());

    const box = screen.getByRole("searchbox", { name: "Search promises" });
    for (const typed of ["p", "pa", "pat o'neil "]) fireEvent.change(box, { target: { value: typed } });
    await waitFor(() => expect(screen.getByText(/Call the caller back/)).toBeInTheDocument());
    expect(screen.queryByText("Closed by itself")).not.toBeInTheDocument();
    const searches = () => calls.map((c) => new URL(c.url, "http://x").searchParams).filter((q) => q.get("q"));
    expect(searches().map((q) => [q.get("q"), q.get("party")])).toEqual([["pat o'neil", "waves"]]);
    fireEvent.click(await screen.findByRole("button", { name: "Load" }));
    await waitFor(() => expect(searches().some((q) => q.get("offset") === "200" && q.get("q") === "pat o'neil")).toBe(true));

    fireEvent.change(box, { target: { value: "nobody" } });
    await waitFor(() => expect(screen.getByText("No open promise matches this search.")).toBeInTheDocument());
    expect(screen.queryByText("Nothing owed.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(box).toHaveValue("");
    await waitFor(() => expect(screen.getByText(/4 open/)).toBeInTheDocument());
    expect(screen.queryByText(/Call the caller back/)).not.toBeInTheDocument();
  });

  it.each([
    ["the customer's own number", { phone_on_file: true }, { id: "cust-1", phone: "+15555550123" }],
    ["another number, by itself", { phone_on_file: false }, { id: null, phone: "+15555550123" }],
    ["the number the caller asked for", { phone_on_file: false, phone: "+15555550188" }, { id: null, phone: "+15555550188" }],
  ])("Text goes to %s", async (_name, extra, expected) => {
    openMessages.mockClear();
    globalThis.fetch.mockImplementation(async (url) => (isAutoClosed(url) ? AUTO_CLOSED_EMPTY
      : { ok: true, status: 200, json: async () => ({ commitments: [{ ...rows()[0], ...extra }] }) }));
    render(<OwedTabV2 />);
    fireEvent.click(await screen.findByRole("button", { name: "Text" }));
    expect(openMessages).toHaveBeenCalledWith(expect.objectContaining(expected), { layout: "sheet" });
  });

  it("has one yellow button on a row: Call, before Done", async () => {
    render(<OwedTabV2 />);
    const row = (await screen.findByText(/Call the caller back/)).closest("li");
    const done = within(row).getByRole("button", { name: "Done" });
    expect(within(row).getByRole("button", { name: /^Call/ }).compareDocumentPosition(done)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(done.className).toBe(within(row).getByRole("button", { name: "Open call" }).className);
    expect(done.className).not.toBe(within(row).getByRole("button", { name: /^Call/ }).className);
  });

  it("refreshes the hidden cards when a callback is marked done from search results", async () => {
    cards.summary = { enabled: true, open: 1, overdue: 0, hasMore: false };
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText(/2 open/)).toBeInTheDocument());
    fireEvent.change(screen.getByRole("searchbox", { name: "Search promises" }), { target: { value: "caller" } });
    const row = (await screen.findByText(/Call the caller back/)).closest("li");
    const before = cards.refreshKey;
    fireEvent.click(within(row).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(cards.refreshKey).not.toBe(before));
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body.action)).toEqual(["fulfill"]);
  });

  it("walks a queue longer than one page with Load more, appending rows at the server's next offset", async () => {
    globalThis.fetch.mockImplementation(async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET", body: null });
      if (isAutoClosed(url)) return AUTO_CLOSED_EMPTY;
      if (String(url).includes("offset=200")) return { ok: true, status: 200, json: async () => ({ commitments: [{ ...rows()[1], id: "c3", description: "Send the WDO paperwork" }], has_more: false, next_offset: null, overdue_implicit_days: 3 }) };
      return { ok: true, status: 200, json: async () => ({ commitments: rows(), has_more: true, next_offset: 200, overdue_implicit_days: 3 }) };
    });
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText(/2\+ open/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(screen.getByText("Send the WDO paperwork")).toBeInTheDocument());
    expect(calls.find((c) => c.url.includes("offset=200")).url).toContain("limit=200");
    expect(screen.getByText("Send the caller an estimate")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
    expect(screen.getByText(/3 open/)).toBeInTheDocument();
  });

  it("marks a promise done through the PATCH endpoint and reloads", async () => {
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Done" })[0]).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    await answer("Text");
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.url).toContain("/admin/call-recordings/commitments/c1");
    expect(patch.body).toEqual({ action: "fulfill", ending: "text" });
    expect(calls.filter((c) => c.url.includes("/commitments/open"))).toHaveLength(2);
  });

  it("recovers polling when a failed action invalidates a pending filter read", async () => {
    let resolvePendingRead;
    let customerReads = 0;
    const stale = { ...rows()[0], id: "stale", description: "Stale customer read" };
    globalThis.fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url);
      if (isAutoClosed(url)) return AUTO_CLOSED_EMPTY;
      if (options.method === "PATCH") {
        return {
          ok: false,
          status: 500,
          statusText: "Server Error",
          clone: () => ({ json: async () => ({ error: "Synthetic action failure" }) }),
        };
      }
      if (path.includes("party=customer")) {
        customerReads += 1;
        if (customerReads === 1) {
          return new Promise((resolve) => { resolvePendingRead = resolve; });
        }
        return { ok: true, status: 200, json: async () => ({ commitments: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ commitments: rows() }) };
    });

    render(<OwedTabV2 />);
    await screen.findByText("Send the caller an estimate");
    fireEvent.click(screen.getByRole("button", { name: "Customer" }));
    await waitFor(() => expect(resolvePendingRead).toBeTypeOf("function"));

    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    await answer("Text");
    expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic action failure");

    await act(async () => {
      resolvePendingRead({ ok: true, status: 200, json: async () => ({ commitments: [stale] }) });
      await Promise.resolve();
    });
    expect(screen.queryByText(stale.description)).toBeNull();

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(await screen.findByText(/Nothing owed/)).toBeInTheDocument();
    expect(customerReads).toBe(2);
    expect(screen.getByRole("alert")).toHaveTextContent("Synthetic action failure");
  });

  it("keeps an action error through poll failure and recovery until the next action", async () => {
    let failPatch = true;
    let failRead = false;
    globalThis.fetch.mockImplementation(async (url, options = {}) => {
      if (isAutoClosed(url)) return AUTO_CLOSED_EMPTY;
      if (options.method === "PATCH") {
        if (!failPatch) return { ok: true, status: 200, json: async () => ({ commitment: {} }) };
        return {
          ok: false,
          status: 500,
          statusText: "Server Error",
          clone: () => ({ json: async () => ({ error: "Synthetic action failure" }) }),
        };
      }
      if (failRead) {
        return {
          ok: false,
          status: 503,
          statusText: "Unavailable",
          clone: () => ({ json: async () => ({ error: "Synthetic read failure" }) }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ commitments: rows() }) };
    });

    render(<OwedTabV2 />);
    await screen.findByText("Send the caller an estimate");
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    await answer("Text");
    expect(await screen.findByText("Synthetic action failure")).toBeInTheDocument();

    failRead = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(await screen.findByText("Synthetic read failure")).toBeInTheDocument();
    expect(screen.getByText("Synthetic action failure")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

    failRead = false;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.queryByText("Synthetic read failure")).toBeNull());
    expect(screen.getByText("Synthetic action failure")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    failPatch = false;
    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    await answer("Text");
    await waitFor(() => expect(screen.queryByText("Synthetic action failure")).toBeNull());
  });

  it("Open call deep-links the Calls tab to that call", async () => {
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Open call" })[0]).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole("button", { name: "Open call" })[0]);
    expect(window.location.hash).toBe("#tab=calls&call=11111111-2222-4333-8444-555555555555");
  });

  it("shows the empty state and a load error with retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ commitments: [], overdue_implicit_days: 3 }) })));
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText(/Nothing owed/)).toBeInTheDocument());
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, statusText: "Server Error", clone: () => ({ json: async () => ({ error: "boom" }) }) })));
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("boom"));
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("hides Done / Dismiss when the gate is off, keeps Open call", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ commitments: rows(), overdue_implicit_days: 3, enabled: false }) })));
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText("Send the caller an estimate")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Open call" })).toHaveLength(2);
    expect(screen.getByText("Promise tracking is off")).toBeInTheDocument();
  });

  it("asks why before a promise is dismissed, and backing out changes nothing", async () => {
    render(<OwedTabV2 />);
    await screen.findByText("Send the caller an estimate");
    const patched = () => calls.filter((c) => c.method === "PATCH");
    fireEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Why is it not needed?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(patched()).toHaveLength(0);
    fireEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0]);
    await answer("Customer said no");
    await waitFor(() => expect(patched()).toHaveLength(1));
    expect(patched()[0].body).toEqual({ action: "dismiss", ending: "customer_declined" });
  });

  it("moves a promise only with a new date and the customer told", async () => {
    render(<OwedTabV2 />);
    await screen.findByText("Send the caller an estimate");
    fireEvent.click(screen.getAllByRole("button", { name: "Move" })[0]);
    const dialog = await screen.findByRole("dialog");
    const move = within(dialog).getByRole("button", { name: "Move" });
    fireEvent.change(within(dialog).getByLabelText("New date"), { target: { value: "2099-01-05T10:00" } });
    expect(move).toBeDisabled();
    fireEvent.click(within(dialog).getByLabelText("Customer told"));
    fireEvent.click(move);
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH").body).toEqual({ action: "move", due_at: "2099-01-05T15:00:00.000Z", customer_told: true });
  });

  it("offers no Move on a reschedule link, which sends itself", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ commitments: [{ ...rows()[0], kind: "send_reschedule_link" }], overdue_implicit_days: 3, enabled: true }) })));
    render(<OwedTabV2 />);
    await screen.findByRole("button", { name: "Done" });
    expect(screen.queryByRole("button", { name: "Move" })).not.toBeInTheDocument();
  });

  it("lists what the portal closed on its own with the stored proof, and Reopen sends the reopen action at the row's version", async () => {
    autoClosedRows = [
      { id: "k1", kind: "send_estimate", party: "waves", status: "fulfilled", customer_id: "cust-1", customer_first_name: "Test", customer_last_name: "Customer",
        description: "Send the quote for the quarterly plan",
        updated_at: "2026-09-04T15:00:00.123Z", fulfillment: { kind: "estimate_sent", strength: "association", matched_at: "2026-09-03T12:45:00Z" } },
      { id: "k2", kind: "callback", party: "waves", status: "dismissed", customer_id: null, from_phone: "+15555550166", direction: "inbound",
        updated_at: "2026-09-04T16:00:00.456Z", fulfillment: { kind: "customer_left", strength: "association", matched_at: "2026-09-04T16:00:00Z" } },
    ];
    render(<OwedTabV2 />);
    await screen.findByText("Closed automatically (last 7 days)");
    expect(calls.some((c) => c.url.includes("/commitments/auto-closed?days=7"))).toBe(true);
    expect(screen.getByText(/Kept: estimate sent Sep 3, 8:45 AM/)).toBeInTheDocument();
    // The promise itself, so two of the same kind can be told apart before a Reopen.
    expect(screen.getByText("Send the quote for the quarterly plan")).toBeInTheDocument();
    expect(screen.getByText(/Customer left Sep 4/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Reopen" })[0]);
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.url).toContain("/admin/call-recordings/commitments/k1");
    expect(patch.body).toEqual({ action: "reopen", expected_at: "2026-09-04T15:00:00.123Z" });
    // The action reloads both lists.
    await waitFor(() => expect(calls.filter((c) => c.url.includes("/commitments/auto-closed"))).toHaveLength(2));
    // The callback cards own a reopened callback: they read again at once, not at their next poll.
    expect(cards.refreshKey).toBe(1);
  });
  it("does not say nothing is owed while a visit change waits above the list", async () => {
    Object.assign(cards, { summary: { enabled: true, open: 0, overdue: 0, hasMore: false }, proposals: 1 });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ commitments: [] }) })));
    render(<OwedTabV2 />);
    await screen.findByText("0 open");
    expect(screen.queryByText(/Nothing owed/)).not.toBeInTheDocument();
    // The customer's own promises have no visit changes above them.
    fireEvent.click(screen.getByRole("button", { name: "Customer" }));
    expect(await screen.findByText(/Nothing owed/)).toBeInTheDocument();
  });

  it("describes a close a model judged from a person's text or call back, with the quote it rested on", async () => {
    autoClosedRows = [
      { id: "k1", kind: "other", party: "waves", status: "fulfilled", customer_id: "cust-1", customer_first_name: "Test", customer_last_name: "Customer",
        description: "Check on the warranty and let the caller know", updated_at: "2026-09-04T15:00:00.123Z",
        fulfillment: { kind: "person_contact", strength: "association", record_type: "sms_log", matched_at: "2026-09-03T12:45:00Z", quote: "Your warranty covers the retreatment." } },
      { id: "k2", kind: "other", party: "waves", status: "fulfilled", customer_id: "cust-2", customer_first_name: "Test", customer_last_name: "Other",
        description: "Find out about the gate code", updated_at: "2026-09-04T16:00:00.456Z",
        fulfillment: { kind: "person_contact", strength: "association", record_type: "call_log", matched_at: "2026-09-03T14:00:00Z", quote: "The code is on the lockbox." } },
    ];
    render(<OwedTabV2 />);
    await screen.findByText("Closed automatically (last 7 days)");
    expect(screen.getByText(/Kept: staff text Sep 3, 8:45 AM/)).toBeInTheDocument();
    expect(screen.getByText(/Kept: staff call back Sep 3, 10:00 AM/)).toBeInTheDocument();
    expect(screen.getByText(/Judged kept from: "Your warranty covers the retreatment\."/)).toBeInTheDocument();
    expect(screen.getByText(/Judged kept from: "The code is on the lockbox\."/)).toBeInTheDocument();
  });

  it("describes a close the AI check made on any line, and shows no quote", async () => {
    autoClosedRows = [
      { id: "k1", kind: "schedule_visit", party: "waves", status: "fulfilled", customer_id: "cust-1", customer_first_name: "Test", customer_last_name: "Customer",
        description: "Book the follow-up visit", updated_at: "2026-09-04T15:00:00.123Z",
        fulfillment: { kind: "ai_check", strength: "association", closed_agent: "ai-check", record_type: "scheduled_service", matched_at: "2026-09-03T12:45:00Z" } },
      { id: "k2", kind: "other", party: "waves", status: "fulfilled", customer_id: "cust-2", customer_first_name: "Test", customer_last_name: "Other",
        description: "Confirm the gate code", updated_at: "2026-09-04T16:00:00.456Z",
        fulfillment: { kind: "ai_check", strength: "association", closed_agent: "ai-check", witness: "customer", record_type: "sms_log", matched_at: "2026-09-03T14:00:00Z" } },
      { id: "k3", kind: "other", party: "waves", status: "fulfilled", customer_id: "cust-3", customer_first_name: "Test", customer_last_name: "Third",
        description: "Send the updated invoice", updated_at: "2026-09-04T17:00:00.456Z",
        fulfillment: { kind: "ai_check", strength: "association", closed_agent: "ai-check", record_type: "invoice", matched_at: "2026-09-03T15:00:00Z" } },
    ];
    render(<OwedTabV2 />);
    await screen.findByText("Closed automatically (last 7 days)");
    expect(screen.getByText(/Kept \(AI check\): visit booked or moved Sep 3, 8:45 AM/)).toBeInTheDocument();
    expect(screen.getByText(/Kept \(AI check\): customer confirmed by text Sep 3, 10:00 AM/)).toBeInTheDocument();
    expect(screen.getByText(/Kept \(AI check\): invoice sent Sep 3, 11:00 AM/)).toBeInTheDocument();
    expect(screen.queryByText(/Judged kept from/)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Reopen" })).toHaveLength(3);
  });

  it("describes a promise the nightly age-out dismissed as expired, never as kept, with its Reopen", async () => {
    autoClosedRows = [
      { id: "k1", kind: "other", party: "waves", status: "dismissed", customer_id: "cust-1", customer_first_name: "Test", customer_last_name: "Customer",
        description: "Look into the warranty question", updated_at: "2026-09-04T05:44:00.000Z",
        fulfillment: { kind: "aged_out", basis: "no_action_in_30_days", closed_by: "promise_age_out", closed_at: "2026-09-04T05:44:00.000Z", run: "2026-09-04T05:44:00.000Z", days: 30 } },
    ];
    render(<OwedTabV2 />);
    await screen.findByText("Closed automatically (last 7 days)");
    expect(screen.getByText(/Expired: no action in 30 days/)).toBeInTheDocument();
    expect(screen.queryByText(/Kept/)).toBeNull();
    expect(screen.getAllByRole("button", { name: "Reopen" })).toHaveLength(1);
  });

  it("pages the Closed-automatically list: Load more asks for the page after the cursor and appends it", async () => {
    const closedRow = (id, n) => ({ id, kind: "send_estimate", party: "waves", status: "fulfilled", customer_id: `cust-${n}`, customer_first_name: `Test${n}`, customer_last_name: "Customer",
      updated_at: `2026-09-04T1${n}:00:00.000Z`, fulfillment: { kind: "estimate_sent", strength: "association", matched_at: "2026-09-03T12:45:00Z" } });
    const cursor = { before_at: "2026-09-04T15:00:00.000Z", before_id: "8a3f5c1e-2b4d-4e6f-9a1b-3c5d7e9f1a2b" };
    fetch.mockImplementation(async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
      if (isAutoClosed(url)) {
        const later = String(url).includes("before_at=");
        return { ok: true, status: 200, json: async () => (later
          ? { commitments: [closedRow("k2", 4)], has_more: false, next: null }
          : { commitments: [closedRow("k1", 5)], has_more: true, next: cursor }) };
      }
      if (String(url).includes("/commitments/open")) return { ok: true, status: 200, json: async () => ({ commitments: rows(), overdue_implicit_days: 3 }) };
      return { ok: true, status: 200, json: async () => ({ commitment: {} }) };
    });
    render(<OwedTabV2 />);
    await screen.findByText("Closed automatically (last 7 days)");
    expect(screen.getAllByRole("button", { name: "Reopen" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Reopen" })).toHaveLength(2));
    const next = calls.filter((c) => isAutoClosed(c.url)).at(-1).url;
    expect(next).toContain(`before_at=${encodeURIComponent(cursor.before_at)}`);
    expect(next).toContain(`before_id=${cursor.before_id}`);
    // The last page: no more to load.
    expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
  });

  it("shows no Closed-automatically section when nothing closed, or while looking at the customer's promises", async () => {
    render(<OwedTabV2 />);
    await waitFor(() => expect(screen.getByText("Send the caller an estimate")).toBeInTheDocument());
    expect(screen.queryByText(/Closed automatically/)).not.toBeInTheDocument();
    cleanup();
    autoClosedRows = [{ id: "k1", kind: "send_estimate", party: "waves", status: "fulfilled", updated_at: "2026-09-04T15:00:00.123Z", fulfillment: { kind: "estimate_sent", strength: "association", matched_at: "2026-09-03T12:45:00Z" } }];
    render(<OwedTabV2 />);
    await screen.findByText(/Closed automatically/);
    fireEvent.click(screen.getByRole("button", { name: "Customer" }));
    await waitFor(() => expect(screen.queryByText(/Closed automatically/)).not.toBeInTheDocument());
  });

  it("labels due state honestly", () => {
    const now = new Date("2026-09-05T15:00:00Z").getTime();
    expect(dueLabel({ overdue: true, due_at: "2026-09-04T15:00:00Z" }, now).tone).toBe("alert");
    expect(dueLabel({ overdue: false, due_at: "2026-09-05T20:00:00Z" }, now).tone).toBe("strong");
    // A stated deadline that passed after the page loaded is overdue now, whatever the snapshot said (codex #3725 r19 P2).
    expect(dueLabel({ overdue: false, due_at: "2026-09-05T14:00:00Z" }, now)).toMatchObject({ tone: "alert" });
    expect(dueLabel({ overdue: false, due_at: null, effective_due_at: "2026-09-05T20:00:00Z" }, now))
      .toMatchObject({ text: expect.stringContaining("Due Sep 5"), tone: "strong" });
    expect(dueLabel({ overdue: false, due_at: null, effective_due_at: "2026-09-05T14:00:00Z" }, now).tone).toBe("alert");
    expect(dueLabel({ overdue: false, due_at: null }, now)).toEqual({ text: "No due time", tone: "neutral" });
    // The server's effective_due_at already carries an active snooze; the label says so.
    expect(dueLabel({ overdue: false, due_at: null, effective_due_at: "2026-09-05T18:00:00Z", snoozed_until: "2026-09-05T18:00:00Z" }, now))
      .toEqual({ text: expect.stringMatching(/^Snoozed until /), tone: "neutral" });
    expect(dueLabel({ overdue: false, due_at: null, effective_due_at: "2026-09-05T14:30:00Z", snoozed_until: "2026-09-05T14:30:00Z" }, now).tone).toBe("alert");
    // A snooze that ends before the deadline is not the deadline.
    expect(dueLabel({ overdue: false, due_at: null, effective_due_at: "2026-09-05T20:00:00Z", snoozed_until: "2026-09-05T17:00:00Z" }, now).text).toMatch(/^Due /);
    // A human-recorded promise is open since it was recorded, not since the (older) call.
    expect(dueLabel({ overdue: true, due_at: null, source: "human", created_at: "2026-09-01T15:00:00Z", call_started_at: "2026-07-01T15:00:00Z" }, now).text).toMatch(/open since Sep 1/);
    expect(dueLabel({ overdue: true, due_at: null, source: "ai", created_at: "2026-09-01T15:00:00Z", call_started_at: "2026-07-01T15:00:00Z" }, now).text).toMatch(/open since Jul 1/);
    expect(whoLabel({ customer_first_name: "A", customer_last_name: "B" })).toBe("A B");
    expect(whoLabel({ direction: "outbound", to_phone: "+15555550101", from_phone: "+15555550100" })).toBe("(555) 555-0101");
  });
});


it("keeps expanded owed pages when refreshing automatically", async () => {
  const first = rows()[0];
  const second = { ...rows()[1], description: "Second page promise" };
  const requested = [];
  globalThis.fetch.mockImplementation(async (url) => {
    if (isAutoClosed(url)) return AUTO_CLOSED_EMPTY;
    requested.push(String(url));
    const later = String(url).includes("offset=200");
    return { ok: true, status: 200, json: async () => ({
      commitments: later ? [second] : [first], has_more: !later, next_offset: later ? null : 200,
    }) };
  });
  render(<OwedTabV2 />);
  await screen.findByText(first.description);
  fireEvent.click(screen.getByRole("button", { name: /^Load$/ }));
  await screen.findByText(second.description);
  await act(async () => window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(requested.filter((url) => url.includes("offset=200"))).toHaveLength(3));
  expect(screen.getByText(first.description)).toBeInTheDocument();
  expect(screen.getByText(second.description)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
});

it("restarts an expanded refresh when page-boundary drift skips a row", async () => {
  const first = rows()[0];
  const second = { ...rows()[1], description: "Second page promise" };
  const inserted = { ...first, id: "inserted", description: "Inserted then fulfilled" };
  let requestNumber = 0;
  globalThis.fetch.mockImplementation(async (url) => {
    if (isAutoClosed(url)) return AUTO_CLOSED_EMPTY;
    requestNumber += 1;
    const later = String(url).includes("offset=200");
    let commitments;
    // Initial two-page view.
    if (requestNumber <= 2) commitments = later ? [second] : [first];
    // Walk one: a new first row shifts the old first row across the page
    // boundary, then disappears before offset 200 is read. The offset page
    // skips `first`, producing the incomplete [inserted, second] walk.
    else if (requestNumber <= 4) commitments = later ? [second] : [inserted];
    // Walks two and three see the settled ordering and must agree before it
    // can replace the previously rendered rows.
    else commitments = later ? [second] : [first];
    return { ok: true, status: 200, json: async () => ({
      commitments,
      has_more: !later,
      next_offset: later ? null : 200,
    }) };
  });

  render(<OwedTabV2 />);
  await screen.findByText(first.description);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  await screen.findByText(second.description);

  await act(async () => window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(requestNumber).toBe(8));
  expect(screen.getByText(first.description)).toBeInTheDocument();
  expect(screen.getByText(second.description)).toBeInTheDocument();
  expect(screen.queryByText(inserted.description)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps the rendered expanded queue when three walks never stabilize", async () => {
  const first = rows()[0];
  const second = { ...rows()[1], description: "Second page promise" };
  let requestNumber = 0;
  let unstable = true;
  globalThis.fetch.mockImplementation(async (url) => {
    if (isAutoClosed(url)) return AUTO_CLOSED_EMPTY;
    requestNumber += 1;
    const later = String(url).includes("offset=200");
    const walk = Math.max(0, Math.ceil((requestNumber - 2) / 2));
    const changing = { ...first, id: `changing-${walk}`, description: `Changing row ${walk}` };
    return { ok: true, status: 200, json: async () => ({
      commitments: requestNumber <= 2 || !unstable
        ? (later ? [second] : [first])
        : (later ? [second] : [changing]),
      has_more: !later,
      next_offset: later ? null : 200,
    }) };
  });

  render(<OwedTabV2 />);
  await screen.findByText(first.description);
  fireEvent.click(screen.getByRole("button", { name: "Load" }));
  await screen.findByText(second.description);

  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The owed queue changed while refreshing",
  );
  expect(requestNumber).toBe(8);
  expect(screen.getByText(first.description)).toBeInTheDocument();
  expect(screen.getByText(second.description)).toBeInTheDocument();
  unstable = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(requestNumber).toBe(12));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(first.description)).toBeInTheDocument();
  expect(screen.getByText(second.description)).toBeInTheDocument();
});
