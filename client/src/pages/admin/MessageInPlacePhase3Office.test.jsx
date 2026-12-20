// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminLayoutV2 from "../../components/AdminLayoutV2";
import Customer360ProfileV2 from "../../components/admin/Customer360ProfileV2";
import CustomerEstimatesPanel from "./CustomerEstimatesPanel";
import ReviewVelocityEngine from "./ReviewVelocityEngine";
import { CustomerSmsProvider } from "../../components/admin/customer360/CustomerSmsPanel";

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("../../hooks/useIsMobile", () => ({ default: () => viewport.mobile }));
vi.mock("../../hooks/useFeatureFlag", () => ({
  refetchFlags: vi.fn(() => Promise.resolve()),
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));
vi.mock("../../components/NotificationBell", () => ({ default: () => null }));
vi.mock("../../components/admin/GlobalCommandPalette", async () => {
  const ReactModule = await import("react");
  return {
    default: ReactModule.forwardRef(function PaletteMock(_props, ref) {
      ReactModule.useImperativeHandle(ref, () => ({ open: vi.fn(), openNavigation: vi.fn() }));
      return null;
    }),
  };
});
vi.mock("../../components/admin/AuthenticatedCallAudio", () => ({ default: () => null }));
vi.mock("../../components/admin/CustomerRequestsPanel", () => ({ default: () => null }));
vi.mock("../../components/admin/CallBridgeLink", () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock("./SchedulePage", () => ({
  ZoneMarkingStep: () => null,
  StationMarkingStep: () => null,
}));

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

describe("Phase 3 PR 1: in-place SMS from office screens & AdminLayoutV2", () => {
  let assignSpy;

  beforeEach(() => {
    viewport.mobile = false;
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
    document.body.style.overflow = "";
  });

  it("AdminLayoutV2 passes server-verified role to CustomerSmsProvider (ignores spoofed admin localStorage for technician)", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ id: "tech-9", role: "admin" }));
    const fetchUrls = [];
    vi.stubGlobal("fetch", vi.fn((url) => {
      const s = String(url);
      fetchUrls.push(s);
      if (s.includes("/admin/auth/me")) {
        return jsonResponse({ id: "tech-9", name: "Tech Nine", role: "technician" });
      }
      if (s.endsWith("/admin/customers/cust-1")) {
        return jsonResponse({
          customer: { id: "cust-1", firstName: "Jordan", lastName: "Lee", phone: "+19415550111", active: true },
          notificationPrefs: {},
          preferences: {},
          healthScore: {},
          invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
          customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [],
          payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
        });
      }
      if (s.includes("/admin/communications/log?customerId=cust-1")) {
        return jsonResponse({
          messages: [{ id: "m-1", direction: "inbound", body: "Gate open", isRead: false, status: "received", createdAt: "2026-12-03T15:00:00Z" }],
        });
      }
      return jsonResponse({ comms: [], messages: [], unreadCount: 0, alerts: [] });
    }));

    render(
      <MemoryRouter initialEntries={["/admin/customers"]}>
        <LocationProbe />
        <Routes>
          <Route element={<AdminLayoutV2 />}>
            <Route path="/admin/customers" element={<Customer360ProfileV2 customerId="cust-1" onClose={vi.fn()} />} />
            <Route path="/admin/communications" element={<div>Communications route</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /^Message/ }));

    const smsDialog = await screen.findByRole("dialog", { name: "Conversation with Jordan Lee" });
    expect(await within(smsDialog).findByText("Gate open")).toBeInTheDocument();
    // The composer marks texts read as it opens, so the checks below wait for it.
    await within(smsDialog).findByRole("textbox", { name: "Text message" });
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/customers");
    expect(assignSpy).not.toHaveBeenCalled();
    expect(fetchUrls.some((u) => u.includes("/admin/communications/log?customerId=cust-1"))).toBe(true);
    expect(fetchUrls.some((u) => u.includes("/admin/customers/cust-1/comms"))).toBe(false);
    // The thread is read by customer, never by phone. (The composer's own "which line do we send from" lookup takes both.)
    expect(fetchUrls.filter((u) => u.includes("/admin/communications/log?phone="))).toEqual([]);
    expect(fetchUrls.some((u) => u.includes("/admin/communications/messages/read"))).toBe(false);
  });

  it("Customer 360 Message opens its window above the profile, allows typing, and Escape closes only that window", async () => {
    const onCloseProfile = vi.fn();
    vi.stubGlobal("fetch", vi.fn((url) => {
      const s = String(url);
      if (s.endsWith("/admin/customers/cust-360")) {
        return jsonResponse({
          customer: { id: "cust-360", firstName: "Morgan", lastName: "Vale", phone: "+19415550122", active: true },
          notificationPrefs: {},
          preferences: {},
          healthScore: {},
          invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
          customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [],
          payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
        });
      }
      if (s.includes("/admin/customers/cust-360/comms")) {
        const comms = [{ id: "m-360", channel: "sms", direction: "inbound", body: "Hello from 360", isRead: false, createdAt: "2026-12-03T15:00:00Z" }];
        return jsonResponse({ comms, composerComms: comms });
      }
      return jsonResponse({ success: true, comms: [], timeline: [], commitments: [] });
    }));

    render(
      <MemoryRouter initialEntries={["/admin/customers?customerId=cust-360"]}>
        <LocationProbe />
        <CustomerSmsProvider isAdmin markReadOnOpen userId="admin-1">
          <Customer360ProfileV2 customerId="cust-360" onClose={onCloseProfile} />
        </CustomerSmsProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /^Message/ }));

    const smsDialog = await screen.findByRole("dialog", { name: "Conversation with Morgan Vale" });
    expect(await within(smsDialog).findByText("Hello from 360")).toBeInTheDocument();

    const box = await within(smsDialog).findByRole("textbox", { name: "Text message" });
    box.focus();
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: "See you tomorrow" } });
    expect(box).toHaveValue("See you tomorrow");

    // Escape closes ONLY the message window, not Customer 360 behind it.
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Conversation with Morgan Vale" })).not.toBeInTheDocument();
    expect(onCloseProfile).not.toHaveBeenCalled();
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/customers?customerId=cust-360");
    expect(assignSpy).not.toHaveBeenCalled();
  });

  it("CustomerEstimatesPanel SMS and Open thread buttons open CustomerSmsPanel in place and hide when no phone", async () => {
    const fetchMock = vi.fn((url) => {
      const s = String(url);
      if (s.includes("/estimates-summary")) {
        return jsonResponse({
          customer: { first_name: "Casey", last_name: "Quinn", phone: "+19415550133" },
          estimates: [],
          stats: {},
          lastContact: { channel: "sms", direction: "inbound", at: "2026-12-03T15:00:00Z", preview: "Got it" },
        });
      }
      if (s.includes("/admin/customers/cust-est/comms?limit=100")) {
        return jsonResponse({
          comms: [{ id: "m-e1", channel: "sms", direction: "inbound", body: "Estimate thread msg", isRead: true, createdAt: "2026-12-03T15:00:00Z" }],
        });
      }
      return jsonResponse({ comms: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onClosePanel = vi.fn();
    const { unmount } = render(
      <MemoryRouter initialEntries={["/admin/estimates"]}>
        <LocationProbe />
        <CustomerSmsProvider isAdmin markReadOnOpen userId="admin-1">
          <CustomerEstimatesPanel customerId="cust-est" onClose={onClosePanel} />
        </CustomerSmsProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "SMS" }));
    const smsDialog = await screen.findByRole("dialog", { name: "Messages with Casey Quinn" });
    expect(await within(smsDialog).findByText("Estimate thread msg")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/estimates");
    expect(assignSpy).not.toHaveBeenCalled();

    fireEvent.keyDown(smsDialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Messages with Casey Quinn" })).not.toBeInTheDocument();
    expect(onClosePanel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Open thread/ }));
    expect(await screen.findByRole("dialog", { name: "Messages with Casey Quinn" })).toBeInTheDocument();
    unmount();

    // No phone -> both buttons hidden.
    vi.stubGlobal("fetch", vi.fn((url) => {
      if (String(url).includes("/estimates-summary")) {
        return jsonResponse({
          customer: { first_name: "NoPhone", last_name: "Test", phone: "" },
          estimates: [],
          stats: {},
          lastContact: { channel: "sms", direction: "inbound", at: "2026-12-03T15:00:00Z" },
        });
      }
      return jsonResponse({ comms: [] });
    }));
    render(
      <MemoryRouter initialEntries={["/admin/estimates"]}>
        <CustomerSmsProvider isAdmin markReadOnOpen userId="admin-1">
          <CustomerEstimatesPanel customerId="cust-nophone" onClose={vi.fn()} />
        </CustomerSmsProvider>
      </MemoryRouter>,
    );
    await screen.findByText(/NoPhone Test/);
    expect(screen.queryByRole("button", { name: "SMS" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open thread/ })).not.toBeInTheDocument();
  });

  it("ReviewVelocityEngine row SMS button opens CustomerSmsPanel in place and hides when no phone", async () => {
    vi.stubGlobal("fetch", vi.fn((url) => {
      const s = String(url);
      if (s.includes("/admin/reviews/outreach-candidates")) {
        return jsonResponse({
          customers: [
            { id: "cust-rev-1", firstName: "Taylor", lastName: "Brooks", name: "Taylor Brooks", phone: "+19415550144", sentiment: "happy", sendable: true, cadenceable: true },
            { id: "cust-rev-2", firstName: "Silent", lastName: "User", name: "Silent User", phone: "", sentiment: "happy", sendable: false, cadenceable: false },
          ],
          reviewSequencesEnabled: false,
        });
      }
      if (s.includes("/admin/customers/cust-rev-1/comms")) {
        return jsonResponse({
          comms: [{ id: "m-r1", channel: "sms", direction: "inbound", body: "Loved the service!", isRead: false, createdAt: "2026-12-03T15:00:00Z" }],
        });
      }
      return jsonResponse({ activity: [], stats: {}, metrics: {}, sequencesEnabled: false, success: true });
    }));

    render(
      <MemoryRouter initialEntries={["/admin/reviews"]}>
        <LocationProbe />
        <CustomerSmsProvider isAdmin markReadOnOpen userId="admin-1">
          <ReviewVelocityEngine />
        </CustomerSmsProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Pipeline/i }));
    await screen.findByText("Taylor Brooks");
    const smsButtons = screen.getAllByRole("button", { name: "SMS" });
    expect(smsButtons).toHaveLength(1);

    fireEvent.click(smsButtons[0]);
    const smsDialog = await screen.findByRole("dialog", { name: "Messages with Taylor Brooks" });
    expect(await within(smsDialog).findByText("Loved the service!")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/reviews");
    expect(assignSpy).not.toHaveBeenCalled();
  });
});
