// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateSecondLookPanel from "./EstimateSecondLookPanel";

const ID_CURRENT_PEST = "11111111-1111-4111-8111-111111111111";
const ID_REVIEW_LAWN = "22222222-2222-4222-8222-222222222222";

const SAMPLE_CANDIDATES = [
  {
    estimateId: ID_CURRENT_PEST,
    customerName: "Taylor Homeowner",
    customerEmail: "taylor@example.invalid",
    city: "Sarasota",
    areaLabel: "Sarasota",
    serviceLines: ["pest"],
    serviceLabel: "Pest Control",
    isTech2Pest: true,
    viewed: true,
    viewCount: 3,
    sentAt: "2026-10-20T15:00:00Z",
    quotedValue: 660,
    priceStatus: "current",
    priceNote: null,
  },
  {
    estimateId: ID_REVIEW_LAWN,
    customerName: "Morgan Homeowner",
    customerEmail: "morgan@example.invalid",
    city: "Bradenton",
    areaLabel: "Bradenton",
    serviceLines: ["lawn"],
    serviceLabel: "Lawn Care",
    isTech2Pest: false,
    viewed: false,
    viewCount: 0,
    sentAt: "2026-08-10T15:00:00Z",
    quotedValue: 1800,
    priceStatus: "review_price",
    priceNote: "Quoted over 60 days ago",
    retryDelivery: true,
  },
];

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe("EstimateSecondLookPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders preview mode banner, Tech #2 badge, price-review warning, and keeps Approve & Send disabled when gateLive is false", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        success: true,
        gateLive: false,
        totalEligiblePool: 2,
        returnedCount: 2,
        candidates: SAMPLE_CANDIDATES,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<EstimateSecondLookPanel />);

    expect(
      await screen.findByText(
        "Preview mode — Second-Look switch is OFF. Zero emails can send until enabled.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Tech #2 Pest")).toBeInTheDocument();
    expect(screen.getByText("Retry delivery")).toBeInTheDocument();
    expect(screen.getByText("Check price before approving")).toBeInTheDocument();
    expect(screen.getByText("Quoted over 60 days ago")).toBeInTheDocument();
    expect(screen.getByText("Viewed (3x)")).toBeInTheDocument();
    expect(screen.getByText("Never viewed")).toBeInTheDocument();

    const pestCheckbox = screen.getByRole("checkbox", { name: "Select Taylor Homeowner" });
    const lawnCheckbox = screen.getByRole("checkbox", { name: "Select Morgan Homeowner" });
    expect(pestCheckbox).not.toBeChecked();
    expect(lawnCheckbox).not.toBeChecked();

    // Selecting current-price rows checks only the current-price row, leaving review_price unchecked
    fireEvent.click(screen.getByRole("button", { name: "Select current-price rows" }));
    expect(pestCheckbox).toBeChecked();
    expect(lawnCheckbox).not.toBeChecked();

    // Even with a row selected, Approve & Send remains disabled while gateLive is false
    const sendButton = screen.getByRole("button", { name: /Approve & Send Selected/i });
    expect(sendButton).toBeDisabled();
  });

  it("enables selection, inline confirmation, and POST approve when gateLive is true", async () => {
    let getCount = 0;
    const postBodies = [];
    const fetchMock = vi.fn(async (url, init = {}) => {
      const path = String(url);
      if (path.endsWith("/admin/estimates/second-look/approve")) {
        postBodies.push(JSON.parse(init.body));
        return jsonResponse({
          success: true,
          ok: true,
          batchKey: "batch-1",
          sent: 1,
          skipped: 0,
          failed: 0,
          results: [{ estimateId: ID_CURRENT_PEST, status: "sent" }],
        });
      }
      getCount += 1;
      return jsonResponse({
        success: true,
        gateLive: true,
        totalEligiblePool: getCount === 1 ? 2 : 1,
        returnedCount: getCount === 1 ? 2 : 1,
        candidates: getCount === 1 ? SAMPLE_CANDIDATES : [SAMPLE_CANDIDATES[1]],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<EstimateSecondLookPanel />);

    await screen.findByText("Taylor Homeowner");
    expect(screen.queryByText(/Preview mode — Second-Look switch is OFF/)).not.toBeInTheDocument();

    // Initially disabled when nothing selected
    expect(screen.getByRole("button", { name: /Approve & Send Selected/i })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Select current-price rows" }));
    const sendBtn = screen.getByRole("button", { name: /Approve & Send Selected \(1\)/i });
    expect(sendBtn).toBeEnabled();

    fireEvent.click(sendBtn);
    expect(screen.getByRole("region", { name: "Confirm Second-Look send" })).toBeInTheDocument();
    expect(screen.getByText(/Zero SMS will be sent\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm & Send" }));

    await waitFor(() => {
      expect(postBodies).toEqual([{ estimateIds: [ID_CURRENT_PEST] }]);
    });

    expect(
      await screen.findByText(/Second-Look batch complete — Sent: 1 · Skipped: 0 · Failed: 0/),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(getCount).toBe(2);
    });
  });
});
