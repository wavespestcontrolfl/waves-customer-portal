// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LiveCallPanelV2, { elapsedLabel, buildQuoteActionUrl, buildBookActionUrl } from "./LiveCallPanelV2";

const NOW = new Date("2026-11-17T15:02:05.000Z");
const call = (lines) => ({
  id: "call-1",
  started_at: "2026-11-17T15:00:00.000Z",
  caller_phone: "+19415550101",
  customer: { id: "cust-1", name: "Casey Sample" },
  answered_by: "Pat Example",
  lines,
});
const lines = (n) => Array.from({ length: n }, (_, i) => ({
  speaker: i % 2 ? "staff" : "caller", text: `line ${i + 1}`, at: `2026-11-17T15:00:${String(i).padStart(2, "0")}.000Z`,
}));
const answer = (calls) => ({ ok: true, json: async () => ({ calls }) });
let visibility = "visible";

async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("LiveCallPanelV2", () => {
  it("renders nothing while no call is live", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer([])));
    const { container } = render(<LiveCallPanelV2 />);
    await flush();
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the caller, agent, running time and the newest 8 lines, newest last", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer([call(lines(10))])));
    render(<LiveCallPanelV2 />);
    await flush();
    expect(screen.getByRole("link", { name: "Casey Sample" })).toHaveAttribute("href", "/admin/customers?customerId=cust-1");
    expect(screen.getByRole("link", { name: "+19415550101" })).toHaveAttribute("href", "#tab=calls&call=call-1");
    expect(screen.getByText("Answered by Pat Example")).toBeInTheDocument();
    expect(screen.getByText("2:05")).toBeInTheDocument();
    const shown = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(shown).toHaveLength(8);
    expect(shown[0]).toBe("Callerline 3");
    expect(shown[7]).toBe("Agentline 10");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText("2:06")).toBeInTheDocument();
  });

  it("shows the ask, price and open times above the lines, and hides a row with no text", async () => {
    const withAssist = (assist) => ({ ...call(lines(2)), assist });
    vi.stubGlobal("fetch", vi.fn(async () => answer([
      withAssist({ intent: "Wants quarterly pest control", price: "Standard pest control pricing: $99 per application", times: "Tuesday November 18 at 9 AM; Wednesday November 19 at 10 AM", at: "2026-11-17T15:01:00.000Z" }),
    ])));
    const { unmount } = render(<LiveCallPanelV2 />);
    await flush();
    const rows = within(screen.getByTestId("live-call-assist")).getAllByRole("listitem").map((li) => li.textContent);
    expect(rows).toEqual([
      "Asking forWants quarterly pest control",
      "PriceStandard pest control pricing: $99 per application",
      "Open timesTuesday November 18 at 9 AM; Wednesday November 19 at 10 AM",
    ]);
    unmount();
    vi.stubGlobal("fetch", vi.fn(async () => answer([withAssist({ intent: "Billing question", price: null, times: null, at: null })])));
    render(<LiveCallPanelV2 />);
    await flush();
    const only = within(screen.getByTestId("live-call-assist")).getAllByRole("listitem").map((li) => li.textContent);
    expect(only).toEqual(["Asking forBilling question"]);
    expect(screen.queryByText("Price")).not.toBeInTheDocument();
    expect(screen.queryByText("Open times")).not.toBeInTheDocument();
  });

  it("shows no assist block when assist is null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer([{ ...call(lines(2)), assist: null }])));
    render(<LiveCallPanelV2 />);
    await flush();
    expect(screen.queryByTestId("live-call-assist")).not.toBeInTheDocument();
  });

  it("pauses while the tab is hidden and polls again when it shows", async () => {
    const fetchMock = vi.fn(async () => answer([call(lines(2))]));
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveCallPanelV2 />);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    visibility = "hidden";
    await act(async () => { vi.advanceTimersByTime(20000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good calls when a poll fails, and does not stack requests", async () => {
    let release;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(answer([call(lines(2))]))
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValue({ ok: false, status: 500 });
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveCallPanelV2 />);
    await flush();
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    release({ ok: false, status: 500 });
    await flush();
    expect(screen.getByText("line 2")).toBeInTheDocument();
  });

  it("asks only once a minute while live text is switched off", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ enabled: false, calls: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveCallPanelV2 />);
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(30000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(35000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe("Hold button (GATE_CALL_HOLD)", () => {
    const withHold = (hold) => ({ ...call(lines(2)), hold });
    // GET /live answers the calls; the POST answers the hold route's status.
    const server = (hold, postAnswer = { ok: true, json: async () => ({ result: "requested" }) }) => vi.fn(async (url, opts) => (
      opts?.method === "POST" ? postAnswer : answer([withHold(hold)])
    ));

    it("an answered conference-ring call shows Hold; a press posts to the call's hold route and waits for the hold", async () => {
      const fetchMock = server({ can_hold: true, on_hold: false, since: null });
      vi.stubGlobal("fetch", fetchMock);
      render(<LiveCallPanelV2 />);
      await flush();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Hold" })); });
      await flush();
      const post = fetchMock.mock.calls.find(([, opts]) => opts?.method === "POST");
      expect(post[0]).toBe("/api/admin/call-recordings/live/call-1/hold");
      expect(post[1].headers.Authorization).toMatch(/^Bearer /);
      expect(screen.getByRole("button", { name: "Putting on hold…" })).toBeDisabled();
    });

    it("a press that shows no hold within 15 s gives the button back", async () => {
      vi.stubGlobal("fetch", server({ can_hold: true, on_hold: false, since: null }));
      render(<LiveCallPanelV2 />);
      await flush();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Hold" })); });
      await flush();
      await act(async () => { vi.advanceTimersByTime(14000); });
      expect(screen.getByRole("button", { name: "Putting on hold…" })).toBeDisabled();
      await act(async () => { vi.advanceTimersByTime(2000); });
      expect(screen.getByRole("button", { name: "Hold" })).toBeEnabled();
    });

    it("a refused press says to press star and gives the button back", async () => {
      vi.stubGlobal("fetch", server({ can_hold: true, on_hold: false, since: null }, { ok: false, status: 502, json: async () => ({ result: "failed" }) }));
      render(<LiveCallPanelV2 />);
      await flush();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Hold" })); });
      await flush();
      expect(screen.getByText("The hold did not start. Press star on the phone.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Hold" })).toBeEnabled();
    });

    it("a call on hold shows how long, and the way back; no Hold button", async () => {
      vi.stubGlobal("fetch", server({ can_hold: false, on_hold: true, since: "2026-11-17T15:01:05.000Z" }));
      render(<LiveCallPanelV2 />);
      await flush();
      expect(screen.getByTestId("live-call-hold")).toHaveTextContent("On hold 1:00. Press 1 on the phone to go back.");
      expect(screen.queryByRole("button", { name: "Hold" })).not.toBeInTheDocument();
    });

    it("no Hold button when the hold is off, the call is not on the conference ring, or it cannot hold now", async () => {
      for (const hold of [undefined, null, { can_hold: false, on_hold: false, since: null }]) {
        vi.stubGlobal("fetch", server(hold));
        const { unmount } = render(<LiveCallPanelV2 />);
        await flush();
        expect(screen.getByText("line 2")).toBeInTheDocument();
        expect(screen.queryByTestId("live-call-hold")).not.toBeInTheDocument();
        unmount();
      }
    });

    it("C2-33: polls immediately after clicking Hold and surfaces failure text after 15 s if on_hold never arrives", async () => {
      const fetchMock = server({ can_hold: true, on_hold: false, since: null });
      vi.stubGlobal("fetch", fetchMock);
      render(<LiveCallPanelV2 />);
      await flush();
      const liveCallsBefore = fetchMock.mock.calls.filter(([u]) => !String(u).endsWith("/hold")).length;
      fireEvent.click(screen.getByRole("button", { name: "Hold" }));
      await flush();
      const liveCallsAfter = fetchMock.mock.calls.filter(([u]) => !String(u).endsWith("/hold")).length;
      expect(liveCallsAfter).toBeGreaterThan(liveCallsBefore);
      await vi.advanceTimersByTimeAsync(15000);
      await flush();
      expect(screen.getByRole("button", { name: "Hold" })).toBeEnabled();
      expect(screen.getByTestId("live-call-hold")).toHaveTextContent("The hold did not start. Press star on the phone.");
    });
  });

  it("renders Co-Pilot 2.0 brief, fixed vs variable catalog prices, best route slots, and missing-info checklist when present", async () => {
    const withCopilot = {
      ...call(lines(2)),
      copilot: {
        brief: {
          stage: "active_customer",
          tier: "Gold",
          address: "123 Maplewood Rd, Bradenton, 34202",
          lawn_sqft: 2400,
          lot_sqft: 8500,
          next_visit: { date: "2026-12-01", service: "Quarterly Pest Control", window: "9-11 AM" },
          open_estimates: [{ service: "Mosquito Control", status: "sent", price_summary: "$85/mo" }],
          recent_48h: { calls: 1, texts: 2 },
          property_notes: ["Pets: Dog inside"],
        },
        catalog_prices: [
          { name: "Bee/Wasp Removal", price: 250, pricing_type: "fixed", billing_type: "one_time" },
          { name: "Quarterly Pest", price: null, pricing_type: "variable", billing_type: "recurring" },
        ],
        route_slots: ["Tue Dec 1 at 9 AM", "Wed Dec 2 at 11 AM"],
        checklist: [
          { key: "name", label: "Name", ok: true },
          { key: "time_preference", label: "Time Preference", ok: false },
        ],
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => answer([withCopilot])));
    render(<LiveCallPanelV2 />);
    await flush();
    expect(screen.getByTestId("live-call-caller-brief")).toHaveTextContent("active customer");
    expect(screen.getByRole("img", { name: "WaveGuard Gold" })).toBeInTheDocument();
    expect(screen.getByTestId("live-call-caller-brief")).toHaveTextContent("2,400 sq ft lawn");
    expect(screen.getByTestId("live-call-caller-brief")).toHaveTextContent("Next visit: 2026-12-01 Quarterly Pest Control (9-11 AM)");
    expect(screen.getByTestId("live-call-caller-brief")).toHaveTextContent("Open estimate: Mosquito Control ($85/mo) [sent]");
    expect(screen.getByTestId("live-call-catalog-prices")).toHaveTextContent("Bee/Wasp Removal: $250");
    expect(screen.getByTestId("live-call-catalog-prices")).toHaveTextContent("Quarterly Pest: Variable (use engine)");
    expect(screen.getByTestId("live-call-route-slots")).toHaveTextContent("Tue Dec 1 at 9 AM · Wed Dec 2 at 11 AM");
    expect(screen.getByTestId("live-call-checklist")).toHaveTextContent("✓ Name");
    expect(screen.getByTestId("live-call-checklist")).toHaveTextContent("○ Time Preference");
    // Transcript lines list remains cleanly isolated.
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("renders 1-tap Quote, slot booking links, and the 2-time coach prompt while keeping transcript listitems isolated", async () => {
    const newCallerWithSlots = {
      ...call(lines(2)),
      customer: null,
      copilot: {
        action_context: {
          customer_id: null,
          customer_name: "Jordan Sample",
          customer_phone: "+19415550101",
          customer_email: "jordan@example.com",
          address: "410 Oakwood Ln, Bradenton, 34202",
          service_interest: "Quarterly Pest Control",
          open_estimate_id: null,
          open_estimate_status: null,
        },
        route_slot_options: [
          { date: "2026-12-02", window_start: "09:00", label: "Wed Dec 2 at 9 AM" },
          { date: "2026-12-03", window_start: "11:00", label: "Thu Dec 3 at 11 AM" },
        ],
        checklist: [{ key: "time_preference", label: "Time Preference", ok: false }],
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => answer([newCallerWithSlots])));
    const { unmount } = render(<LiveCallPanelV2 />);
    await flush();

    const quoteLink = screen.getByRole("link", { name: "Create & Send Quote" });
    expect(quoteLink).toHaveAttribute("target", "_blank");
    expect(quoteLink.getAttribute("href")).toContain("/admin/estimates?tab=new");
    expect(quoteLink.getAttribute("href")).toContain("customerName=Jordan+Sample");
    expect(quoteLink.getAttribute("href")).toContain("serviceInterest=Quarterly+Pest+Control");

    const slot1 = screen.getByRole("link", { name: "Book Wed Dec 2 at 9 AM" });
    expect(slot1).toHaveAttribute("href", "/admin/dispatch?tab=schedule&book=1&date=2026-12-02&windowStart=09%3A00");
    expect(screen.getByTestId("live-call-two-time-prompt")).toHaveTextContent(
      'Offer 2 times: "Would Wed Dec 2 at 9 AM or Thu Dec 3 at 11 AM work better?"',
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    unmount();

    // Existing draft quote switches button label to Open Draft Quote and hides 2-time prompt once time_preference is ok.
    const existingDraft = {
      ...call(lines(2)),
      copilot: {
        action_context: {
          customer_id: "cust-1",
          open_estimate_id: "est-draft-9",
          open_estimate_status: "draft",
        },
        route_slot_options: [
          { date: "2026-12-02", window_start: "09:00", label: "Wed Dec 2 at 9 AM" },
          { date: "2026-12-03", window_start: "11:00", label: "Thu Dec 3 at 11 AM" },
        ],
        checklist: [{ key: "time_preference", label: "Time Preference", ok: true }],
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => answer([existingDraft])));
    render(<LiveCallPanelV2 />);
    await flush();
    expect(screen.getByRole("link", { name: "Open Draft Quote" })).toHaveAttribute("href", "/admin/estimates?editEstimateId=est-draft-9");
    expect(screen.getByRole("link", { name: "Book Wed Dec 2 at 9 AM" })).toHaveAttribute(
      "href",
      "/admin/dispatch?tab=schedule&book=1&customer=cust-1&date=2026-12-02&windowStart=09%3A00",
    );
    expect(screen.queryByTestId("live-call-two-time-prompt")).not.toBeInTheDocument();

    // Sent open quote links to estimateId and fallback Book Slot routes to Schedule tab while omitting invalid date/window.
    expect(buildQuoteActionUrl({ copilot: { action_context: { open_estimate_id: "est-sent-2", open_estimate_status: "sent" } } }))
      .toBe("/admin/estimates?estimateId=est-sent-2");
    expect(buildBookActionUrl({ customer: { id: "cust-1" } }, { date: "bad", window_start: "9:30" }))
      .toBe("/admin/dispatch?tab=schedule&book=1&customer=cust-1");
  });

  it("renders battlecards and Moonshot 2 inline 1-click booking, flex booking, and draft quote preview/send when actions_enabled is true", async () => {
    const activeCall = {
      ...call(lines(2)),
      copilot: {
        actions_enabled: true,
        action_context: {
          customer_id: "cust-1",
          customer_name: "Casey Sample",
          address: "123 Maplewood Rd, Bradenton, 34202",
          property_id: "prop-1",
          property_ambiguous: false,
          is_commercial: false,
          service_id: "svc-1",
          service_type: "One-Time Pest Control Service",
          service_interest: "One-Time Pest Control Service",
          open_estimate_id: "est-draft-9",
          open_estimate_status: "draft",
        },
        route_slot_options: [
          { date: "2026-12-02", window_start: "09:00", window_end: "10:00", technician_id: "tech-1", label: "Wed Dec 2 at 9 AM" },
        ],
        battlecards: [
          { key: "pet_safety", title: "Pets & Family Safety", script: "Treated areas must dry completely before normal family and pet re-entry; wait for technician drying clearance and follow product label directions." },
        ],
        checklist: [{ key: "time_preference", label: "Time Preference", ok: false }],
      },
    };
    let bookCount = 0;
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/live")) return answer([activeCall]);
      if (String(url).endsWith("/book")) {
        bookCount += 1;
        const appt = bookCount === 1
          ? { id: `svc-${bookCount}`, date: "2026-12-02", confirmation: true }
          : { id: `svc-${bookCount}`, date: "2026-12-03", confirmation: false };
        const bookedSlot = bookCount === 1
          ? { date: "2026-12-02", window_start: "09:00", window_end: "10:00", technician_id: "tech-1" }
          : { date: "2026-12-03", window_start: "14:00", window_end: "15:00", technician_id: "tech-2" };
        const warnings = bookCount === 2 ? ["Confirm card on file"] : [];
        return { ok: true, status: 201, json: async () => ({ id: `svc-${bookCount}`, appointments: [appt], booked_slot: bookedSlot, warnings }) };
      }
      if (String(url).includes("/send-preview")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "est-draft-9",
            customerName: "Casey Sample",
            customerEmail: "casey@example.com",
            customerPhone: "+19415550101",
            address: "123 Maplewood Rd, Bradenton, 34202",
            editVersion: "v1",
            messageVersion: "mv1",
            messages: {
              sms: "Waves Pest Control: Your quote is ready to review.",
              email: { subject: "Your Waves Quote", text: "Hi Casey, here is your draft pest quote for review." },
            },
          }),
        };
      }
      if (String(url).endsWith("/send")) {
        return { ok: true, status: 200, json: async () => ({ sent: true, partialFailure: true, failedChannels: ["sms"] }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveCallPanelV2 />);
    await flush();

    expect(screen.getByTestId("live-call-battlecards")).toHaveTextContent("dry completely");

    // 1. Inline exact slot confirm-and-book sends idempotencyKey and reads booked_slot date/window
    fireEvent.click(screen.getByRole("button", { name: "Book Wed Dec 2 at 9 AM" }));
    expect(screen.getByTestId("live-call-inline-book")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm & Book" }));
    });
    await flush();
    expect(screen.getByTestId("live-call-book-success")).toHaveTextContent("Booked 2026-12-02 at 09:00");

    // 2. Flex-time range booking panel sends idempotencyKey and reads booked_slot date/window
    fireEvent.click(screen.getByTestId("live-call-flex-book-toggle"));
    expect(screen.getByTestId("live-call-flex-book")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Find & Book Best Slot" }));
    });
    await flush();
    const bookCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/book"));
    expect(bookCalls).toHaveLength(2);
    expect(JSON.parse(bookCalls[0][1].body)).toMatchObject({
      expectedCustomerId: "cust-1",
      expectedPropertyId: "prop-1",
    });
    expect(JSON.parse(bookCalls[0][1].body).idempotencyKey).toMatch(/^livecall-/);
    expect(JSON.parse(bookCalls[1][1].body)).toMatchObject({
      flexMode: true,
      serviceType: "One-Time Pest Control Service",
      expectedCustomerId: "cust-1",
      expectedPropertyId: "prop-1",
    });
    expect(JSON.parse(bookCalls[1][1].body).idempotencyKey).toMatch(/^livecall-/);
    expect(screen.getByTestId("live-call-book-success")).toHaveTextContent("Booked 2026-12-03 at 14:00");
    expect(screen.getByTestId("live-call-book-success")).toHaveTextContent("Confirm card on file");

    // 3. Inline draft quote preview + send renders SMS/email snippets, carries idempotencyKey, and surfaces partialFailure
    await act(async () => {
      fireEvent.click(screen.getByTestId("live-call-inline-quote-preview"));
    });
    await flush();
    const previewPanel = screen.getByTestId("live-call-quote-preview-panel");
    expect(previewPanel).toHaveTextContent("Subject: Your Waves Quote");
    expect(previewPanel).toHaveTextContent("draft pest quote for review");
    expect(previewPanel).toHaveTextContent("SMS: Waves Pest Control: Your quote is ready to review.");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send Quote Now" }));
    });
    await flush();
    const sendCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/send"));
    expect(JSON.parse(sendCall[1].body).idempotencyKey).toMatch(/^livecall-/);
    expect(screen.getByTestId("live-call-quote-partial")).toHaveTextContent("failed: sms");
  });

  it("blocks inline quote send when uncertainAttempt is true", async () => {
    const callWithDraft = {
      ...call(lines(2)),
      copilot: {
        actions_enabled: true,
        action_context: { customer_id: "cust-1", open_estimate_id: "est-draft-9", open_estimate_status: "draft" },
        route_slot_options: [],
        checklist: [],
      },
    };
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/live")) return answer([callWithDraft]);
      if (String(url).includes("/send-preview")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "est-draft-9",
            customerName: "Casey Sample",
            uncertainAttempt: true,
            editVersion: "v1",
            messageVersion: "mv1",
            messages: { sms: "Waves Pest Control", email: { subject: "Quote" } },
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveCallPanelV2 />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByTestId("live-call-inline-quote-preview"));
    });
    await flush();
    expect(screen.getByTestId("live-call-quote-preview-panel")).toHaveTextContent("prior send may already have been delivered");
    expect(screen.queryByRole("button", { name: "Send Quote Now" })).not.toBeInTheDocument();
  });

  it("retains pending flex attempt key across network error + reopen and invalidates open panel on poll target drift", async () => {
    const baseCall = {
      ...call(lines(2)),
      copilot: {
        actions_enabled: true,
        action_context: {
          customer_id: "cust-1",
          property_id: "prop-1",
          service_id: "svc-1",
          service_type: "One-Time Pest Control Service",
        },
        route_slot_options: [{ date: "2026-12-02", window_start: "09:00", label: "Wed Dec 2 at 9 AM" }],
        checklist: [],
      },
    };
    const relinkedCall = {
      ...baseCall,
      copilot: {
        ...baseCall.copilot,
        action_context: { ...baseCall.copilot.action_context, customer_id: "cust-2", property_id: "prop-2" },
      },
    };
    let livePoll = 0;
    let bookAttempt = 0;
    const flexKeys = [];
    const fetchMock = vi.fn(async (url, opts) => {
      if (String(url).endsWith("/live")) {
        livePoll += 1;
        return answer([livePoll >= 3 ? relinkedCall : baseCall]);
      }
      if (String(url).endsWith("/book")) {
        bookAttempt += 1;
        flexKeys.push(JSON.parse(opts.body).idempotencyKey);
        if (bookAttempt === 1) throw new Error("timeout");
        return { ok: true, status: 201, json: async () => ({ id: "svc-replayed", booked_slot: { date: "2026-12-02", window_start: "14:00" } }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveCallPanelV2 />);
    await flush();

    // Open Flex Book, fail with network error, Cancel, reopen -> must reuse identical idempotencyKey
    fireEvent.click(screen.getByTestId("live-call-flex-book-toggle"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Find & Book Best Slot" }));
    });
    await flush();
    expect(screen.getByTestId("live-call-book-error")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByTestId("live-call-flex-book-toggle"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Find & Book Best Slot" }));
    });
    await flush();
    expect(flexKeys).toHaveLength(2);
    expect(flexKeys[0]).toBe(flexKeys[1]);

    // Open Inline Book panel while cust-1 is active, then advance poll -> customer relinks -> open panel closes automatically
    fireEvent.click(screen.getByRole("button", { name: "Book Wed Dec 2 at 9 AM" }));
    expect(screen.getByTestId("live-call-inline-book")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await flush();
    expect(screen.queryByTestId("live-call-inline-book")).not.toBeInTheDocument();
  });

  it("surfaces saved home, prior quote, next missing question, and commercial note in the glanceable Live Call Booking Card", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer([{
      ...call(lines(2)),
      copilot: {
        actions_enabled: true,
        brief: {
          address: "100 Sample Oak Ave, Bradenton, FL 34210",
          open_estimates: [{ id: "est-9", service: "Lawn + Pest", price_summary: "$1,200/yr", status: "sent" }],
        },
        action_context: { customer_id: "cust-1", is_commercial: true },
        checklist: [
          { key: "address", label: "Confirm street address", ok: true },
          { key: "time_preference", label: "Lock preferred appointment window", ok: false },
        ],
        route_slot_options: [{ date: "2026-12-20", window_start: "10:00", label: "Sun Dec 20 at 10 AM" }],
      },
    }])));
    render(<LiveCallPanelV2 />);
    await flush();
    const card = screen.getByTestId("live-call-booking-card");
    expect(card).toHaveTextContent("Saved home:");
    expect(card).toHaveTextContent("100 Sample Oak Ave, Bradenton, FL 34210");
    expect(card).toHaveTextContent("Lawn + Pest ($1,200/yr) [sent]");
    expect(screen.getByTestId("live-call-next-question")).toHaveTextContent("Lock preferred appointment window");
    expect(screen.getByTestId("live-call-commercial-note")).toBeInTheDocument();
  });

  it("uses a neutral confirmation label when only action_context.address is present", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => answer([{
      ...call(lines(2)),
      copilot: {
        brief: {},
        action_context: { customer_id: "cust-1", address: "200 Palm Way, Sarasota, FL 34232" },
        checklist: [],
      },
    }])));
    render(<LiveCallPanelV2 />);
    await flush();
    const card = screen.getByTestId("live-call-booking-card");
    expect(card).toHaveTextContent("Address to confirm:");
    expect(card).toHaveTextContent("200 Palm Way, Sarasota, FL 34232");
    expect(card).not.toHaveTextContent("Caller-stated");
  });

  it("formats the running time as m:ss", () => {
    expect(elapsedLabel("2026-11-17T15:00:00.000Z", Date.parse("2026-11-17T15:57:05.000Z"))).toBe("57:05");
    expect(elapsedLabel("2026-11-17T15:03:00.000Z", NOW.getTime())).toBe("0:00");
  });
});
