// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Customer360ProfileV2 from "./Customer360ProfileV2";

vi.mock("./StickyActionBar", () => ({ CustomerActionBar: () => null }));
vi.mock("./AuthenticatedCallAudio", () => ({ default: () => null }));
vi.mock("./CustomerRequestsPanel", () => ({ default: () => null }));
vi.mock("./CallBridgeLink", () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock("../../pages/admin/SchedulePage", () => ({
  ZoneMarkingStep: () => null,
  StationMarkingStep: () => null,
}));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

function jsonRes(body, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function customerPayload() {
  return {
    customer: {
      id: "cust-sms-1",
      firstName: "Avery",
      lastName: "Sample",
      phone: "+19415550109",
      email: "avery@example.invalid",
      address: { line1: "100 Palm Dr", city: "Bradenton", state: "FL", zip: "34205" },
      active: true,
    },
    notificationPrefs: {},
    preferences: {},
    healthScore: {},
    invoices: [],
    cards: [],
    paymentMethodConsents: [],
    contracts: [],
    photos: [],
    customerDiscounts: [],
    complianceRecords: [],
    nutrientLedger: {},
    services: [],
    payments: [],
    scheduled: [],
    upcomingScheduled: [],
    accountProperties: [],
    annualPrepayTerms: [],
  };
}

describe("Customer360ProfileV2 overlay Comms sendSms guard", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("waves_admin_token", "test-token");
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("preserves typed reply and shows an error when SMS delivery returns a suppressed sentinel instead of an accepted Twilio SID", async () => {
    let smsResponse = { sent: true, providerMessageId: "suppressed-quiet-hours", reason: "Suppressed during quiet hours" };
    vi.stubGlobal(
      "fetch",
      vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.includes("/admin/communications/sms") && options.method === "POST") {
          return jsonRes(smsResponse);
        }
        if (path.includes("/cust-sms-1/comms")) {
          return jsonRes({ items: [], hasMore: false, composerComms: [] });
        }
        if (path.endsWith("/cust-sms-1")) {
          return jsonRes(customerPayload());
        }
        return jsonRes({});
      }),
    );

    const unreadSpy = vi.fn();
    window.addEventListener("waves:sms-unread-changed", unreadSpy);
    try {
      render(
        <Customer360ProfileV2
          customerId="cust-sms-1"
          onClose={vi.fn()}
          initialTab="comms"
        />,
      );

      const input = await screen.findByPlaceholderText("Type a message…");
      fireEvent.change(input, { target: { value: "We are on our way with your gate key." } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));

      expect(await screen.findByText(/Suppressed during quiet hours/i)).toBeInTheDocument();
      expect(input).toHaveValue("We are on our way with your gate key.");
      expect(unreadSpy).not.toHaveBeenCalled();

      // Now provider accepts with a real 34-char Twilio SM SID -> clears composer and notifies unread listeners
      smsResponse = { sent: true, providerMessageId: "SM0123456789abcdef0123456789abcdef" };
      fireEvent.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => expect(input).toHaveValue(""));
      expect(unreadSpy).toHaveBeenCalled();
    } finally {
      window.removeEventListener("waves:sms-unread-changed", unreadSpy);
    }
  });
});
