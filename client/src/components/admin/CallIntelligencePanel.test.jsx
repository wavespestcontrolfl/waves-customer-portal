// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallIntelligencePanel, { SoundCheckRows, commitmentStatusTone } from "./CallIntelligencePanel";

const CALL_ID = "11111111-2222-4333-8444-555555555555";

function intelligence(overrides = {}) {
  return {
    call_id: CALL_ID,
    summary: "Caller has ants in the kitchen and wants a price.",
    outcome: { disposition: "estimate_send", recommended_disposition: null, call_nature: "new_lead", lead_quality: "warm", sentiment: "neutral" },
    intent: { primary_service_category: "pest_general", specific_service_name: null, service_intent: "quote_only", urgency: "within_one_week", pests_observed: ["ants_general"] },
    property: { address: "123 Fixture Ln, Bradenton, FL", property_type: "single_family", pets_on_property: true, pet_notes: "two dogs" },
    appointment: { status: "requested", confirmed_start_at: null, preferred_time_of_day: "morning" },
    prices: { quoted_price_usd: 149, quote_type: "estimate_to_follow", quote_promised: true, quote_requested: true },
    objections: ["price"],
    buying_signals: [],
    confidence: { overall: 0.8 },
    next_action: { action: "Send the caller an estimate", owner: "office", due_at: null, commitment_id: "c1" },
    links: { customer_id: "cust-1", customer_name: "Test Customer", lead_id: null, customer_link: { source: "generated", customer_id: "cust-1" } },
    recordings: { current: "RE1", additional: [], superseded: [] },
    processing: { status: "processed", phase: "complete", detail: null, review_status: null, generation: 2, timings: { total_ms: 4200 }, validation_errors: null },
    commitments: [
      {
        id: "c1", party: "waves", kind: "send_estimate", description: "Send the caller an estimate", status: "open", source: "ai", human_state: null,
        confidence: 0.8, due_at: null, last_seen_generation: 2,
        evidence: [{ quote: "I'll email you an estimate this afternoon", speaker: "agent", matched: true, segment_index: 2, start_ms: 6200 }],
      },
      {
        id: "c2", party: "customer", kind: "send_photos", description: "Text photos of the ant trail", status: "fulfilled", source: "ai", human_state: null,
        confidence: 0.9, due_at: null, last_seen_generation: 1,
        fulfillment: { kind: "inbound_media", basis: "inbound_message_with_media_from_caller_after_call", matched_at: "2026-09-01T16:00:00Z" },
        evidence: [],
      },
    ],
    outcomes: { lead: { status: "new", lost_reason: null, basis: "stamped_on_call" }, estimates: [], appointments: [], invoices: [], revenue_cents: 0, basis_note: "" },
    ...overrides,
  };
}

let calls;
beforeEach(() => {
  calls = [];
  localStorage.setItem("waves_admin_token", "t");
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
    if (String(url).includes("/intelligence")) return { ok: true, status: 200, json: async () => ({ intelligence: intelligence(), features: { commitments: true, admin: true } }) };
    if (String(url).includes("/commitments/")) return { ok: true, status: 200, json: async () => ({ commitment: {} }) };
    return { ok: true, status: 200, json: async () => ({}) };
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CallIntelligencePanel", () => {
  it("opens when a deep link reaches an already-mounted panel (defaultOpen turning true after mount)", async () => {
    const { rerender } = render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    expect(calls).toHaveLength(0);
    rerender(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} defaultOpen />);
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(calls[0].url).toContain(`/admin/call-recordings/calls/${CALL_ID}/intelligence`);
  });

  it("loads only when opened and renders the honest processing state, the commitments, and their provenance", async () => {
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(calls[0].url).toContain(`/admin/call-recordings/calls/${CALL_ID}/intelligence`);
    expect(screen.getByText("Caller has ants in the kitchen and wants a price.")).toBeInTheDocument();
    // The description appears both as the commitment row and as the next action.
    expect(screen.getAllByText("Send the caller an estimate", { selector: "div" })).toHaveLength(2);
    expect(screen.getByText(/Next:/)).toBeInTheDocument();
    expect(screen.getByText("not detected on pass 2")).toBeInTheDocument();
    expect(screen.getByText(/Kept: inbound media/)).toBeInTheDocument();
    expect(screen.getByText("generated")).toBeInTheDocument();
    expect(screen.getByText("$149 (estimate to follow)")).toBeInTheDocument();
  });

  it("renders every price only when the call stated more than one, labeled Agent/Caller from stated_by (schema 1.13.0, codex #4722 r1 P2 + r2 P2)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
      if (String(url).includes("/intelligence")) {
        const view = intelligence();
        view.prices = {
          quoted_price_usd: null,
          quote_type: null,
          quote_promised: false,
          quote_requested: false,
          list: [
            // stated_by absent -> defaults to the "Agent" label.
            { amount_usd: 300, unit: "one_time", caller_response: "accepted", accepted: true },
            // A competitor's price the CALLER mentioned — must read "Caller",
            // never mistaken for a Waves quote.
            { amount_usd: 40, amount_max_usd: null, unit: "per_month", caller_response: "not_at_issue", accepted: null, tier_mentioned: "gold", stated_by: "caller" },
          ],
        };
        return { ok: true, status: 200, json: async () => ({ intelligence: view, features: { commitments: true, admin: true } }) };
      }
      if (String(url).includes("/commitments/")) return { ok: true, status: 200, json: async () => ({ commitment: {} }) };
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.getByText("Agent: $300 · one time · accepted; Caller: $40 · per month · not at issue · gold")).toBeInTheDocument();
  });

  it("does not render the all-prices row for a single price", async () => {
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.queryByText(/All prices/)).not.toBeInTheDocument();
  });

  // caller_id_disclaimed / phone_note (schema 1.14.0, live miss 2026-09-25,
  // call 6fee5f34): the caller said the incoming number isn't theirs.
  it("shows the Caller ID row only when caller_id_disclaimed is true", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
      if (String(url).includes("/intelligence")) {
        const view = intelligence({ caller: { caller_id_disclaimed: true, phone_note: "office line, routes to me" } });
        return { ok: true, status: 200, json: async () => ({ intelligence: view, features: { commitments: true, admin: true } }) };
      }
      if (String(url).includes("/commitments/")) return { ok: true, status: 200, json: async () => ({ commitment: {} }) };
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.getByText("Not caller's own number · office line, routes to me")).toBeInTheDocument();
  });

  it("hides the Caller ID row when caller_id_disclaimed is absent", async () => {
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.queryByText(/Not caller's own number/)).not.toBeInTheDocument();
  });

  it("shows the call sound check note inside the panel: caller mood, staff, and a risky claim", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/intelligence")) {
        const view = intelligence({ sound_check: { status: "done", no_conversation: false, caller_tone_start: "worried", caller_tone_end: "calm", caller_upset: true, talk_over_count: 1, agent_sounded_rushed: false, risky_claim: { flag: true, what: "Said the spray is safe for any pet." } } });
        return { ok: true, status: 200, json: async () => ({ intelligence: view, features: { commitments: true, admin: true } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.getByText("worried → calm · upset at some point")).toBeInTheDocument();
    expect(screen.getByText("talked over the caller 1 time · did not sound rushed")).toBeInTheDocument();
    expect(screen.getByText("Said the spray is safe for any pet.")).toBeInTheDocument();
  });

  it("shows advisory audio spelling recovery notes inside the panel when present", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/intelligence")) {
        const view = intelligence({
          sound_check_recovery: {
            status: "done",
            no_spelling_heard: false,
            spelled_email_note: "j-o-h-n at example.com",
            spelled_street_note: "Oakridge Blvd",
            confidence: "high",
            advisory_only: true,
          },
        });
        return { ok: true, status: 200, json: async () => ({ intelligence: view, features: { commitments: true, admin: true } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.getByText(/email: j-o-h-n at example\.com · street: Oakridge Blvd · confidence: high \(advisory\)/)).toBeInTheDocument();
  });

  it("shows no sound check rows when the call has none, and one state line for an unfinished check", () => {
    const { container, rerender } = render(<SoundCheckRows check={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<SoundCheckRows check={{ status: "skipped", reason: "too_long" }} />);
    expect(screen.getByText("not checked: recording too long")).toBeInTheDocument();
    rerender(<SoundCheckRows check={{ status: "started", at: null }} />);
    expect(screen.getByText("check started · no result saved")).toBeInTheDocument();
    rerender(<SoundCheckRows check={{ status: "failed", reason: "timeout" }} />);
    expect(screen.getByText("could not check this call")).toBeInTheDocument();
    rerender(<SoundCheckRows check={{ status: "done", no_conversation: true }} />);
    expect(screen.getByText("no conversation heard")).toBeInTheDocument();
    rerender(<SoundCheckRows check={{ status: "done", no_conversation: false, caller_tone_start: "calm", caller_tone_end: "calm", caller_upset: false, talk_over_count: 0, agent_sounded_rushed: false, risky_claim: { flag: false, what: null } }} />);
    expect(screen.queryByText("Risky claim")).not.toBeInTheDocument();
    expect(screen.getByText("talked over the caller 0 times · did not sound rushed")).toBeInTheDocument();
  });

  it("hands the verbatim quote to the transcript on Jump", async () => {
    const onJump = vi.fn();
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={onJump} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Jump" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Jump" }));
    expect(onJump).toHaveBeenCalledWith("I'll email you an estimate this afternoon");
  });

  it("posts a confirm verdict for a commitment and reloads", async () => {
    render(<CallIntelligencePanel callId={CALL_ID} onJumpToQuote={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.url).toContain("/admin/call-recordings/commitments/c1");
    expect(patch.body).toEqual({ action: "confirm" });
    // Reloaded after the write.
    expect(calls.filter((c) => c.url.includes("/intelligence"))).toHaveLength(2);
  });

  it("shows the load error with a retry instead of an empty panel", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, statusText: "Server Error", clone: () => ({ json: async () => ({ error: "boom" }) }) })));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("boom"));
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("edits show the due time as Eastern wall clock and send an instant, never a naive string", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
      if (String(url).includes("/intelligence")) {
        const view = intelligence();
        view.commitments[0].due_at = "2026-09-05T17:00:00.000Z"; // 1 pm EDT
        return { ok: true, status: 200, json: async () => ({ intelligence: view, features: { commitments: true, admin: true } }) };
      }
      return { ok: true, status: 200, json: async () => ({ commitment: {} }) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Edit" })[0]).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    const due = screen.getByLabelText("Edit due date");
    expect(due.value).toBe("2026-09-05T13:00");
    fireEvent.change(due, { target: { value: "2026-09-05T15:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH").body).toEqual({ action: "edit", description: "Send the caller an estimate", due_at: "2026-09-05T19:30:00.000Z" });
  });

  it("shows the staffed deadline without pre-filling a stated deadline in the editor", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      const view = intelligence();
      view.commitments[0].kind = "callback";
      view.commitments[0].effective_due_at = "2040-09-05T17:00:00.000Z";
      return { ok: true, status: 200, json: async () => ({ intelligence: view, features: { commitments: true, admin: true } }) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    expect(await screen.findByText(/due Sep 5.*1:00/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    expect(screen.getByLabelText("Edit due date").value).toBe("");
  });

  it("renders an association-only match as 'possibly kept', never as kept", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const view = intelligence();
      view.commitments = [{
        id: "c9", party: "waves", kind: "send_appointment_confirmation", description: "Send the confirmation", status: "open", source: "ai", human_state: null,
        confidence: 0.7, due_at: null, last_seen_generation: 2, evidence: [],
        fulfillment: { kind: "sms_sent", strength: "association", basis: "confirmation_text_to_caller_within_14_days", matched_at: "2026-09-02T14:00:00Z" },
      }];
      return { ok: true, status: 200, json: async () => ({ intelligence: view, features: { commitments: true, admin: true } }) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText(/Possibly kept: sms sent/)).toBeInTheDocument());
    expect(screen.queryByText(/^Kept:/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mark done" })).toBeInTheDocument();
  });

  it("shows the customer relink and recording adoption only to admins", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ intelligence: intelligence({ recordings: { current: "RE1", additional: [{ recording_sid: "RE2", recording_duration_seconds: 80 }], superseded: [] } }), features: { commitments: true, admin: false } }) })));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Change linked customer" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Use this recording/ })).not.toBeInTheDocument();
    // Commitment controls stay staff-wide.
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
  });

  it("tells the parent to reload the call row after an adoption, and clears stale customer results on a too-short search (codex gh-r7)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
      if (String(url).includes("/intelligence")) return { ok: true, status: 200, json: async () => ({ intelligence: intelligence({ recordings: { current: "RE1", additional: [{ recording_sid: "RE2", recording_duration_seconds: 80 }], superseded: [] } }), features: { commitments: true, admin: true } }) };
      if (String(url).includes("/admin/customers?search=")) return { ok: true, status: 200, json: async () => ({ customers: [{ id: "cust-9", first_name: "Pat", last_name: "Fixture", phone: "+19415550111" }] }) };
      return { ok: true, status: 200, json: async () => ({ success: true, adopted: "RE2" }) };
    }));
    const onCallChanged = vi.fn();
    render(<CallIntelligencePanel callId={CALL_ID} onCallChanged={onCallChanged} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    // A correction that changes the call row reloads the parent's row too.
    fireEvent.click(screen.getByRole("button", { name: /Use this recording/ }));
    await waitFor(() => expect(onCallChanged).toHaveBeenCalledTimes(1));
    // Search: results appear for a real query and vanish when it is cleared.
    fireEvent.click(screen.getByRole("button", { name: "Change linked customer" }));
    const input = screen.getByLabelText("Search customers by name or phone");
    fireEvent.change(input, { target: { value: "Pat" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Pat Fixture/ })).toBeInTheDocument());
    fireEvent.change(input, { target: { value: "P" } });
    await waitFor(() => expect(screen.queryByRole("button", { name: /Pat Fixture/ })).not.toBeInTheDocument());
  });

  it("reloads an open panel when the parent's row moves on (refreshKey), never on first render (codex gh-r9 P1)", async () => {
    const { rerender } = render(<CallIntelligencePanel callId={CALL_ID} refreshKey="processed|1|T0" />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    const loads = () => calls.filter((c) => c.url.includes("/intelligence")).length;
    expect(loads()).toBe(1);
    rerender(<CallIntelligencePanel callId={CALL_ID} refreshKey="processed|2|T1" />);
    await waitFor(() => expect(loads()).toBe(2));
    // The same key again is not a reload.
    rerender(<CallIntelligencePanel callId={CALL_ID} refreshKey="processed|2|T1" />);
    await new Promise((r) => setTimeout(r, 10));
    expect(loads()).toBe(2);
  });

  it("loads again when a closed panel is opened after the parent's row moved on", async () => {
    const { rerender } = render(<CallIntelligencePanel callId={CALL_ID} refreshKey="processed|1|T0" />);
    const toggle = screen.getByRole("button", { name: /call intelligence/i });
    fireEvent.click(toggle);
    await screen.findByText("Complete");
    fireEvent.click(toggle);
    rerender(<CallIntelligencePanel callId={CALL_ID} refreshKey="processed|2|T1" />);
    expect(calls).toHaveLength(1);
    fireEvent.click(toggle);
    await waitFor(() => expect(calls).toHaveLength(2));
  });

  it("drops an answer that started before the row moved on, when the panel was closed meanwhile", async () => {
    let finish;
    const answer = fetch.getMockImplementation();
    fetch.mockImplementationOnce((url, options) => new Promise((resolve) => { finish = async () => resolve(await answer(url, options)); }));
    const { rerender } = render(<CallIntelligencePanel callId={CALL_ID} refreshKey="processed|1|T0" />);
    const toggle = screen.getByRole("button", { name: /call intelligence/i });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    rerender(<CallIntelligencePanel callId={CALL_ID} refreshKey="processed|2|T1" />);
    await act(async () => finish());
    const before = calls.length;
    fireEvent.click(toggle);
    await waitFor(() => expect(calls).toHaveLength(before + 1));
  });

  it("shows the call as it is now when an adoption is refused because another pass runs", async () => {
    const onCallChanged = vi.fn();
    const running = "The recording was adopted but another pass is still working this call.";
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => {
      if (String(url).includes("/adopt-recording")) return { ok: false, status: 409, clone: () => ({ json: async () => ({ error: running }) }) };
      if (String(url).includes("/intelligence")) calls.push({ url: String(url), method: "GET" });
      if (String(url).includes("/intelligence")) return { ok: true, status: 200, json: async () => ({ intelligence: intelligence({ recordings: { current: "RE1", additional: [{ recording_sid: "RE2", reason: "additional_recording" }], superseded: [] } }), features: { commitments: true, admin: true } }) };
      return answer(url, options);
    });
    render(<CallIntelligencePanel callId={CALL_ID} defaultOpen onCallChanged={onCallChanged} />);
    fireEvent.click(await screen.findByRole("button", { name: /Use this recording/ }));
    expect(await screen.findByText(running)).toBeInTheDocument();
    await waitFor(() => expect(onCallChanged).toHaveBeenCalledTimes(1));
    expect(calls.filter((c) => c.url.includes("/intelligence"))).toHaveLength(2);
  });

  it("says when a recording was adopted but its pass still waits", async () => {
    const queued = "The recording was adopted and queued; the next sweep will process it.";
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => {
      if (String(url).includes("/adopt-recording")) return { ok: true, status: 200, json: async () => ({ success: false, queued: true, error: queued }) };
      if (String(url).includes("/intelligence")) return { ok: true, status: 200, json: async () => ({ intelligence: intelligence({ recordings: { current: "RE1", additional: [{ recording_sid: "RE2", recording_duration_seconds: 30 }], superseded: [] } }), features: { commitments: true, admin: true } }) };
      return answer(url, options);
    });
    render(<CallIntelligencePanel callId={CALL_ID} defaultOpen />);
    fireEvent.click(await screen.findByRole("button", { name: /Use this recording/ }));
    expect(await screen.findByText(queued)).toBeInTheDocument();
  });

  it("does not save a promise with no words", async () => {
    render(<CallIntelligencePanel callId={CALL_ID} defaultOpen />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0]);
    fireEvent.change(screen.getByLabelText("Edit description"), { target: { value: "  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByLabelText("Edit description")).toBeInvalid();
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("drops a customer-search response that a newer query has superseded (codex gh-r8 P2)", async () => {
    let releaseFirst;
    const first = new Promise((r) => { releaseFirst = r; });
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/intelligence")) return { ok: true, status: 200, json: async () => ({ intelligence: intelligence(), features: { commitments: true, admin: true } }) };
      if (String(url).includes("search=Old")) { await first; return { ok: true, status: 200, json: async () => ({ customers: [{ id: "cust-old", first_name: "Old", last_name: "Result" }] }) }; }
      if (String(url).includes("search=New")) return { ok: true, status: 200, json: async () => ({ customers: [{ id: "cust-new", first_name: "New", last_name: "Result" }] }) };
      return { ok: true, status: 200, json: async () => ({}) };
    }));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Change linked customer" }));
    const input = screen.getByLabelText("Search customers by name or phone");
    fireEvent.change(input, { target: { value: "Old" } });
    fireEvent.change(input, { target: { value: "New" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /New Result/ })).toBeInTheDocument());
    // The slow first response arrives last and is dropped.
    releaseFirst();
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByRole("button", { name: /Old Result/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /New Result/ })).toBeInTheDocument();
  });

  it("hides every write control when the response carries no explicit commitments flag (fails closed on version skew)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ intelligence: intelligence(), features: {} }) })));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
  });

  it("hides every write control when the gate is off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ intelligence: intelligence(), features: { commitments: false } }) })));
    render(<CallIntelligencePanel callId={CALL_ID} />);
    fireEvent.click(screen.getByRole("button", { name: /call intelligence/i }));
    await waitFor(() => expect(screen.getByText("Complete")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
    // Rows still render read-only.
    expect(screen.getAllByText("Send the caller an estimate", { selector: "div" }).length).toBeGreaterThan(0);
  });

  it("colours an overdue open commitment as an alert and a kept one as strong", () => {
    expect(commitmentStatusTone({ status: "open", due_at: "2000-01-01T00:00:00Z" })).toBe("alert");
    expect(commitmentStatusTone({ status: "open", due_at: null })).toBe("neutral");
    expect(commitmentStatusTone({ status: "open", due_at: "2000-01-01T00:00:00Z", effective_due_at: "2999-01-01T00:00:00Z" })).toBe("neutral");
    expect(commitmentStatusTone({ status: "fulfilled" })).toBe("strong");
  });
});
