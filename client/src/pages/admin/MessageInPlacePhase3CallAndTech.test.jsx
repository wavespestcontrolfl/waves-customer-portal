// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallLogTabV2 from "./CallLogTabV2";
import { CustomerSmsProvider } from "../../components/admin/customer360/CustomerSmsPanel";

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock("../../hooks/useIsMobile", () => ({ default: () => viewport.mobile }));
vi.mock("socket.io-client", () => ({ io: () => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() }) }));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));
vi.mock("../../components/admin/AuthenticatedCallAudio", () => ({ default: () => null }));
function jsonResponse(body, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  }));
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname}{loc.search}{loc.hash}</div>;
}

describe("Phase 3 PR 2: Call Log text-back", () => {
  let assignSpy;

  beforeEach(() => {
    viewport.mobile = true;
    sessionStorage.clear();
    localStorage.clear();
    localStorage.setItem("waves_admin_token", "test-token");
    localStorage.setItem("waves_admin_user", JSON.stringify({ id: "admin-1", role: "admin" }));
    Element.prototype.scrollTo = vi.fn();
    assignSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    document.body.style.position = "";
  });

  it("Call Log Text opens CustomerSmsPanel in place with fromNumber + customerId, never reloads the page, and never shows AI-guessed caller names", async () => {
    const calls = [
      {
        id: "call-linked",
        direction: "inbound",
        from_phone: "+19415550155",
        to_phone: "+19412975749",
        customer_id: "cust-call-1",
        customer_phone: "+19415550155",
        first_name: "Jordan",
        last_name: "Rivera",
        answered_by: "missed",
        created_at: new Date().toISOString(),
      },
      {
        id: "call-unlinked",
        direction: "inbound",
        from_phone: "+19415550166",
        to_phone: "+19412975749",
        customer_id: null,
        customer_phone: null,
        ai_extraction: JSON.stringify({ first_name: "GuessedName", last_name: "Unverified" }),
        answered_by: "human",
        // Older than the linked call: the list puts the newest first, and two "now" times can land a millisecond apart.
        created_at: new Date(Date.now() - 60_000).toISOString(),
      },
    ];
    const fetchCalls = [];
    vi.stubGlobal("fetch", vi.fn((url, opts) => {
      const s = String(url);
      fetchCalls.push({ url: s, method: opts?.method || "GET", body: opts?.body || null });
      if (s.includes("/ai/admin/calls")) return jsonResponse({ calls });
      if (s.includes("/admin/customers/cust-call-1/comms")) {
        return jsonResponse({ comms: [{ id: "m-c1", channel: "sms", direction: "inbound", body: "Please call back", isRead: false, createdAt: "2026-12-03T15:00:00Z" }] });
      }
      if (s.includes("/admin/communications/log?phone=")) {
        return jsonResponse({ messages: [] });
      }
      if (s.includes("/admin/communications/sms")) {
        return jsonResponse({ sent: true, providerMessageId: "SMffffffffffffffffffffffffffffffff" });
      }
      return jsonResponse({ success: true });
    }));

    render(
      <MemoryRouter initialEntries={["/admin/communications#tab=calls"]}>
        <LocationProbe />
        <CustomerSmsProvider isAdmin markReadOnOpen userId="admin-1">
          <CallLogTabV2 />
        </CustomerSmsProvider>
      </MemoryRouter>,
    );

    const textBackButtons = await screen.findAllByRole("button", { name: "Text" });
    fireEvent.click(textBackButtons[0]);

    const dialog = await screen.findByRole("dialog", { name: "Messages with Jordan Rivera" });
    expect(dialog).toHaveAttribute("data-layout", "sheet");
    expect(within(dialog).getByText("Please call back")).toBeInTheDocument();
    expect(within(dialog).getByText(/Sending from/)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/admin/communications?thread=cust-call-1&fromNumber=%2B19412975749#tab=sms",
    );
    expect(assignSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/communications#tab=calls");

    // Sending carries fromNumber + customerId.
    fireEvent.change(within(dialog).getByLabelText("Message to Jordan Rivera"), { target: { value: "Hi Jordan, calling you shortly." } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    await waitFor(() => {
      const sendReq = fetchCalls.find((c) => c.url.includes("/admin/communications/sms"));
      expect(sendReq).toBeTruthy();
      expect(JSON.parse(sendReq.body)).toMatchObject({
        to: "+19415550155",
        customerId: "cust-call-1",
        fromNumber: "+19412975749",
      });
    });

    // Close and open the unlinked caller — must NOT show AI-extracted guess as fact.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close messages" }));
    const historyButtons = screen.getAllByRole("button", { name: "Text" });
    fireEvent.click(historyButtons[historyButtons.length - 1]);
    const unlinkedDialog = await screen.findByRole("dialog", { name: "Messages with Customer" });
    expect(within(unlinkedDialog).queryByText(/GuessedName/)).not.toBeInTheDocument();
    expect(within(unlinkedDialog).getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/admin/communications?phone=%2B19415550166&fromNumber=%2B19412975749&action=sms#tab=sms",
    );
    expect(assignSpy).not.toHaveBeenCalled();
  });
});
