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
  it("renders the 3 ranked buckets, shows no win-back list, and hides retired Second-Look jump", async () => {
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
    expect(screen.queryByText("Jamie Quiet")).not.toBeInTheDocument();
    expect(screen.queryByText(/Win-Back/i)).not.toBeInTheDocument();
    expect(screen.getByText("Phone-only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Second-Look/i })).not.toBeInTheDocument();

    // 1-Tap Text passes pre-filled unsigned Waves inquiry SMS to composer
    fireEvent.click(screen.getByRole("button", { name: /1-Tap Text/i }));
    expect(onMessageLead).toHaveBeenCalledWith(
      expect.objectContaining({ id: ID_CALLER, phone: "+19415550102" }),
      "Hi Alex, it's Waves — still need a hand with pest control?",
    );
  });
});
