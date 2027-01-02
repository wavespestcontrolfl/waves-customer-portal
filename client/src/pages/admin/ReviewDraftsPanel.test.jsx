// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReviewDraftsPanel from "./ReviewDraftsPanel";

const response = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Tech-voice review texts panel", () => {
  it("shows each draft with the record lines behind it, held repeats, fallbacks and payment holds", async () => {
    const fetch = vi.fn(async () => response({
      days: 14,
      truncated: true,
      holdsTruncated: true,
      drafts: [
        {
          id: 1, customerName: "Marta R", step: 0, channel: "sms", outcome: "drafted", reason: null,
          body: "It's Adam. I flagged moisture under the sink. A Google review helps: {review_url}",
          sentences: [
            { sentence: "I flagged moisture under the sink.", quotes: ["Moisture under the sink"], ask_only: false, greeting_only: false },
            { sentence: "A Google review helps: {review_url}", quotes: [], ask_only: true, greeting_only: false },
          ],
          repeat: null, technicianName: "Adam", serviceType: "Pest Control", serviceDate: "2026-10-01",
          createdAt: "2026-10-02T15:00:00Z", sentAt: "2026-10-02T15:05:00Z",
        },
        {
          id: 2, customerName: "Lee K", step: 1, channel: "sms", outcome: "held", reason: "repeat", body: "How are the ants?",
          sentences: [], repeat: { sentence: "How are the ants?", earlierQuote: "How are the ants doing", earlierStep: 0 },
          createdAt: "2026-10-02T16:00:00Z", sentAt: null,
        },
        { id: 4, customerName: "Drop D", step: 2, channel: "email", outcome: "held", reason: "payment_hold_dropped", body: null, sentences: [], repeat: null, hold: { hold: "overdue_invoice", heldSince: "2026-10-01T14:00:00Z" }, createdAt: "2026-10-04T14:00:00Z", sentAt: null },
        { id: 5, customerName: "Luis M", step: 0, channel: "sms", outcome: "held", reason: "recent_friction", body: null, sentences: [], repeat: null, createdAt: "2026-10-02T16:30:00Z", sentAt: null },
        { id: 3, customerName: "Ana P", step: 1, channel: "sms", outcome: "fallback", reason: "fact_check_unavailable", body: null, sentences: [], repeat: null, createdAt: "2026-10-02T17:00:00Z" },
      ],
      paymentHolds: [
        { sequenceId: "s-8", customerName: "Email Hold", step: 2, channel: "email", reason: "payment_hold", nextEvalAt: "2026-10-03T14:00:00Z", detail: { hold: "payment_reminder_recent" } },
        { sequenceId: "s-9", customerName: "Rosa M", step: 1, channel: "sms", reason: "payment_hold", nextEvalAt: "2026-10-03T14:00:00Z", detail: { hold: "overdue_invoice", heldSince: "2026-10-02T14:00:00Z" } },
      ],
    }));
    vi.stubGlobal("fetch", fetch);
    render(<ReviewDraftsPanel />);
    expect(await screen.findByText("Marta R")).toBeInTheDocument();
    expect(fetch.mock.calls[0][0]).toContain("/admin/review-requests/tech-voice-drafts?days=14");
    // The visit day reads as a date, not as the stored value.
    expect(screen.getByText("Text 1 · Adam · Pest Control · visit Oct 1")).toBeInTheDocument();
    expect(screen.getByText(/I flagged moisture under the sink\. A Google review helps: \[review link\]/)).toBeInTheDocument();
    expect(screen.getByText("From the record: “Moisture under the sink”")).toBeInTheDocument();
    // the draft is shown once: its sentences are not listed again under it
    expect(screen.getAllByText(/I flagged moisture under the sink/)).toHaveLength(1);
    expect(screen.queryByText(/Not in the record/)).not.toBeInTheDocument();
    expect(screen.getByText(/repeats text 1: .How are the ants doing./)).toBeInTheDocument();
    expect(screen.getByText("The fact check could not be reached")).toBeInTheDocument();
    expect(screen.getByText(/Drafted .* · sent /)).toBeInTheDocument();
    expect(screen.getAllByText(/not sent yet/)).toHaveLength(1);
    expect(screen.getByText("Held for payment")).toBeInTheDocument();
    expect(screen.getByText(/overdue bill since/)).toBeInTheDocument();
    expect(screen.getByText(/· email 3 ·/)).toBeInTheDocument();
    expect(screen.getByText(/· text 2 ·/)).toBeInTheDocument();
    // a dropped payment hold stays listed with what it saw
    expect(screen.getByText("Dropped: payment hold")).toBeInTheDocument();
    expect(screen.getByText(/The payment hold \(overdue bill\) outlasted its 3-day window/)).toBeInTheDocument();
    expect(screen.getByText("Held: recent complaint/billing")).toBeInTheDocument();
    expect(screen.getByText(/Billing dispute or complaint in the last 72 hours/)).toBeInTheDocument();
    // more texts than are listed is said so
    expect(screen.getByText(/Showing the newest 5 in this window/)).toBeInTheDocument();
    expect(screen.getByText(/Showing the newest 2 held for payment\. More are held and not listed/)).toBeInTheDocument();
    // a fallback has no draft: its time is when the fixed text was chosen, never "Drafted"
    expect(screen.getByText(/Fixed text chosen .* · not sent yet/)).toBeInTheDocument();
    expect(screen.getAllByText(/^Drafted /)).toHaveLength(2);
    // a draft wears no badge (a sent one read "Drafted"); a text that did not go out as drafted does
    expect(screen.queryAllByText("Drafted")).toHaveLength(0);
    expect(screen.getByText("Held: repeat")).toBeInTheDocument();
    expect(screen.getByText("Fixed text")).toBeInTheDocument();
  });

  it("a draft that went out as the fixed text (full link too long) says so on both cards", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({
      days: 14,
      drafts: [
        // the switch to the fixed text is recorded before the send: this one has not gone out
        { id: 6, customerName: "Lena K", step: 0, channel: "sms", outcome: "fallback", reason: "long_link", body: null, sentences: [], repeat: null, createdAt: "2026-10-02T15:02:00Z", sentAt: null },
        { id: 5, customerName: "Lena K", step: 0, channel: "sms", outcome: "drafted", reason: null, body: "A long draft {review_url}", sentences: [], repeat: null, createdAt: "2026-10-02T15:00:00Z", sentAt: null, replacedByFixedText: true },
      ],
      paymentHolds: [],
    })));
    render(<ReviewDraftsPanel />);
    expect(await screen.findByText("The draft did not fit with the full review link")).toBeInTheDocument();
    // the draft is never claimed delivered, and the fixed text only once its own request sent
    expect(screen.getByText(/not sent, replaced by the fixed text/)).toBeInTheDocument();
    expect(screen.getAllByText(/not sent yet/)).toHaveLength(1);
    expect(screen.queryByText(/· sent /)).not.toBeInTheDocument();
    expect(screen.queryByText(/No draft passed/)).not.toBeInTheDocument();
  });

  it("another window never shows the texts loaded for the last one, loading or failed", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ days: 14, drafts: [{ id: 1, customerName: "Marta R", step: 0, channel: "sms", outcome: "fallback", reason: "no_draft", body: null, sentences: [], repeat: null, createdAt: "2026-10-02T15:00:00Z" }], paymentHolds: [] }))
      .mockResolvedValueOnce(response({ error: "Server error" }, 500));
    vi.stubGlobal("fetch", fetch);
    render(<ReviewDraftsPanel />);
    expect(await screen.findByText("Marta R")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Time window"), { target: { value: "60" } });
    expect(screen.queryByText("Marta R")).not.toBeInTheDocument();
    expect(await screen.findByText("Texts could not be loaded.")).toBeInTheDocument();
    await waitFor(() => expect(fetch.mock.calls[1][0]).toContain("days=60"));
    expect(screen.queryByText("Marta R")).not.toBeInTheDocument();
  });

  it("warns of a sentence the record does not back, and never shows a stored reason", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => response({
      days: 14,
      drafts: [
        { id: 1, customerName: "Marta R", step: 0, channel: "sms", outcome: "drafted", reason: null, body: "Hi Marta. The gate was open.", sentences: [
          { sentence: "Hi Marta.", quotes: [], ask_only: false, greeting_only: true },
          { sentence: "The gate was open.", quotes: [], ask_only: false, greeting_only: false },
        ], repeat: null, createdAt: "2026-10-02T15:00:00Z" },
        { id: 2, customerName: "Ana P", step: 0, channel: "sms", outcome: "fallback", reason: "brand_new_reason", body: null, sentences: [], repeat: null, createdAt: "2026-10-02T15:00:00Z" },
      ],
      paymentHolds: [],
    })));
    const { container } = render(<ReviewDraftsPanel />);
    expect(await screen.findByText("Not in the record: “The gate was open.”")).toBeInTheDocument();
    expect(screen.queryByText(/Not in the record: “Hi Marta/)).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/brand.new.reason/);
  });

  it("a load for the last window that lands after the window changed is not shown", async () => {
    let finishOld;
    const fetch = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetch);
    render(<ReviewDraftsPanel />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("Time window"), { target: { value: "60" } });
    finishOld(response({ days: 14, drafts: [{ id: 1, customerName: "Marta R", step: 0, channel: "sms", outcome: "fallback", reason: "no_draft", body: null, sentences: [], repeat: null, createdAt: "2026-10-02T15:00:00Z" }], paymentHolds: [] }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Marta R")).not.toBeInTheDocument();
  });

  it("an empty window shows the time window alone: no title, no switch name, no Refresh", async () => {
    const fetch = vi.fn(async () => response({ days: 14, drafts: [], paymentHolds: [] }));
    vi.stubGlobal("fetch", fetch);
    const { container } = render(<ReviewDraftsPanel />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("Time window")).toHaveValue("14");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/GATE_|Nothing in this window|review texts/);
  });

  it("reads the picked window again when you come back to it, and a failed read keeps the texts with Retry", async () => {
    const draft = (customerName) => ({ id: 1, customerName, step: 0, channel: "sms", outcome: "fallback", reason: "no_draft", body: null, sentences: [], repeat: null, createdAt: "2026-10-02T15:00:00Z" });
    const fetch = vi.fn()
      .mockImplementationOnce(async () => response({ days: 14, drafts: [draft("First Read")], paymentHolds: [] }))
      .mockImplementationOnce(async () => response({ days: 30, drafts: [draft("Month Read")], paymentHolds: [] }))
      .mockImplementationOnce(async () => response({ days: 30, drafts: [draft("Later Read")], paymentHolds: [] }))
      .mockImplementationOnce(async () => response({ error: "Synthetic outage" }, 500));
    vi.stubGlobal("fetch", fetch);
    render(<ReviewDraftsPanel />);
    expect(await screen.findByText("First Read")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Time window"), { target: { value: "30" } });
    expect(await screen.findByText("Month Read")).toBeInTheDocument();
    fireEvent.focus(window);
    expect(await screen.findByText("Later Read")).toBeInTheDocument();
    expect(fetch.mock.calls[2][0]).toContain("days=30");
    fireEvent.focus(window);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByText("Later Read")).toBeInTheDocument();
  });
});
