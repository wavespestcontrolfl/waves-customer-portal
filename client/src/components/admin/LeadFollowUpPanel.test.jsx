// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LeadFollowUpPanel from "./LeadFollowUpPanel";

const ID_HOT = "11111111-1111-4111-8111-111111111111";
const ID_DRAFT = "22222222-2222-4222-8222-222222222222";
const ID_CALLER = "33333333-3333-4333-8333-333333333333";
const ID_WINBACK = "44444444-4444-4444-8444-444444444444";

const SAMPLE_QUEUE = {
  winbackGateLive: false,
  secondLookPath: "/admin/pipeline?tab=estimates&secondLook=1",
  counts: { hotClicks: 1, staleDrafts: 1, quietCallers: 1, winback: 1, winbackTotalPool: 1, total: 4 },
  hotClicks: [
    {
      bucket: "hot_click",
      hotClickId: "hc-1",
      leadId: ID_HOT,
      name: "Pat Clicker",
      firstName: "Pat",
      lastName: "Clicker",
      phone: "+19415550100",
      email: "pat@example.invalid",
      city: "Bradenton",
      serviceLabel: "pest control",
      tech2Priority: true,
      ctaKind: "quote",
      clickedAt: "2026-11-30T14:00:00Z",
      suggestedSms: "Hi Pat, it's Waves — still need a hand with pest control?",
    },
  ],
  staleDrafts: [
    {
      bucket: "stale_draft",
      leadId: ID_DRAFT,
      estimateId: "est-draft-1",
      name: "Sam Drafter",
      phone: "+19415550101",
      city: "Sarasota",
      serviceLabel: "pest control",
      tech2Priority: true,
      priced: true,
      quotedAmount: 440,
      draftCreatedAt: "2026-11-28T14:00:00Z",
    },
  ],
  quietCallers: [
    {
      bucket: "quiet_caller",
      leadId: ID_CALLER,
      name: "Alex Caller",
      firstName: "Alex",
      lastName: "Caller",
      phone: "+19415550102",
      email: "",
      phoneOnly: true,
      city: "Venice",
      serviceLabel: "pest control",
      tech2Priority: true,
      createdAt: "2026-11-26T14:00:00Z",
      suggestedSms: "Hi Alex, it's Waves — still need a hand with pest control?",
    },
  ],
  winback: [
    {
      bucket: "winback",
      leadId: ID_WINBACK,
      name: "Jamie Quiet",
      email: "jamie@example.invalid",
      city: "Parrish",
      serviceLabel: "pest control",
      tech2Priority: true,
      createdAt: "2026-10-15T14:00:00Z",
    },
  ],
};

function mockFetchSequence(responses) {
  let idx = 0;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const item = responses[Math.min(idx++, responses.length - 1)];
    return {
      ok: item.ok !== false,
      status: item.status || 200,
      json: async () => item.body,
    };
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("LeadFollowUpPanel", () => {
  it("renders all 4 ranked buckets, preview banner when win-back gate is off, and Second-Look jump", async () => {
    mockFetchSequence([{ body: SAMPLE_QUEUE }]);
    const navigate = vi.fn();
    const onMessageLead = vi.fn();

    render(
      <LeadFollowUpPanel
        navigate={navigate}
        onMessageLead={onMessageLead}
        openEstimateSend={vi.fn()}
        onOpenLead={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId(`hot-click-row-${ID_HOT}`)).toBeInTheDocument());
    expect(screen.getByTestId(`stale-draft-row-${ID_DRAFT}`)).toBeInTheDocument();
    expect(screen.getByTestId(`quiet-caller-row-${ID_CALLER}`)).toBeInTheDocument();
    expect(screen.getByTestId(`winback-row-${ID_WINBACK}`)).toBeInTheDocument();
    expect(screen.getByText(/Preview mode — Win-Back sending switch is OFF/i)).toBeInTheDocument();
    expect(screen.getByText("Phone-only")).toBeInTheDocument();

    // Jump to Expired Quotes Second-Look
    fireEvent.click(screen.getByRole("button", { name: /Expired Quotes \(Second-Look\)/i }));
    expect(navigate).toHaveBeenCalledWith("/admin/pipeline?tab=estimates&secondLook=1");

    // 1-Tap Text passes pre-filled unsigned Waves inquiry SMS to composer
    fireEvent.click(screen.getByRole("button", { name: /1-Tap Text/i }));
    expect(onMessageLead).toHaveBeenCalledWith(
      expect.objectContaining({ id: ID_CALLER, phone: "+19415550102" }),
      "Hi Alex, it's Waves — still need a hand with pest control?",
    );
  });

  it("allows Approve-First win-back batch confirmation and send when winbackGateLive is true", async () => {
    const fetchSpy = mockFetchSequence([
      { body: { ...SAMPLE_QUEUE, winbackGateLive: true } },
      { body: { sent: 1, skipped: 0, failed: 0, results: [{ leadId: ID_WINBACK, status: "sent" }] } },
      { body: { ...SAMPLE_QUEUE, winbackGateLive: true, winback: [] } },
    ]);

    render(
      <LeadFollowUpPanel
        navigate={vi.fn()}
        onMessageLead={vi.fn()}
        openEstimateSend={vi.fn()}
        onOpenLead={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId(`winback-row-${ID_WINBACK}`)).toBeInTheDocument());
    fireEvent.click(screen.getByLabelText("Select Jamie Quiet"));
    fireEvent.click(screen.getByRole("button", { name: /Send 1 Selected Win-Back Email/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm Send/i }));

    await waitFor(() => expect(screen.getByText(/Win-Back batch complete — Sent: 1/i)).toBeInTheDocument());
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/admin/leads/followup-queue/winback/approve"),
      expect.objectContaining({ method: "POST" }),
    );
  });
});
