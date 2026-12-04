// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallLogTabV2 from "./CallLogTabV2";
import TechHomePage from "../tech/TechHomePage";
import { CustomerSmsProvider } from "../../components/admin/customer360/CustomerSmsPanel";
import * as customerMessageHrefMod from "../../components/schedule/customerMessageHref";

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock("../../hooks/useIsMobile", () => ({ default: () => viewport.mobile }));
vi.mock("socket.io-client", () => ({ io: () => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() }) }));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => false,
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));
vi.mock("../../components/admin/AuthenticatedCallAudio", () => ({ default: () => null }));
vi.mock("../../components/tech/TechIntelligenceBar", () => ({ default: () => null }));
vi.mock("../../components/tech/TechNoticeFeed", () => ({ default: () => null }));
vi.mock("../../components/tech/TechTimeTrackingCard", () => ({ default: () => null }));
vi.mock("../../components/tech/TechServicePhotosModal", () => ({ default: () => null }));
vi.mock("../../components/tech/TechTreatmentZoneModal", () => ({ default: () => null }));
vi.mock("../../components/tech/FieldLeadModal", () => ({ default: () => null }));
vi.mock("../../components/ServiceRecapModal", () => ({ default: () => null }));
vi.mock("../../components/tech/CreateProjectModal", () => ({ default: () => null, wdoFeeSeedFromVisit: () => null }));
vi.mock("./ProjectsPage", () => ({ ProjectDetail: () => null }));
vi.mock("./SchedulePage", () => ({ ProtocolPanel: () => null }));
vi.mock("../tech/VisitBriefPanel", () => ({
  default: ({ stop, onProject }) => (
    <div>
      <button type="button" onClick={() => onProject(stop.primary)}>
        Complete {stop.primary.customerName}
      </button>
    </div>
  ),
}));
vi.mock("../../components/tech/FastCompleteSheet", () => ({
  default: ({ service, onClose, onViewDetails }) => (
    <div data-testid="fast-complete-sheet">
      <span>Fast complete {service.customerName}</span>
      <button type="button" onClick={() => onClose?.()}>Close fast</button>
      {onViewDetails && <button type="button" onClick={onViewDetails}>Details</button>}
    </div>
  ),
}));
vi.mock("../../components/admin/PushSettingsV2", () => ({ default: () => null }));
vi.mock("../../components/schedule/MobileAppointmentDetailSheet", () => ({
  default: ({ service, adminActions, onClose, onMessage }) => (
    <div role="dialog" aria-label="Appointment details">
      <div>{service.customerName}</div>
      <button type="button" onClick={() => onClose?.()}>Close details</button>
      {customerMessageHrefMod.customerMessageHref(service, { requireCustomerId: !adminActions }) && (
        <button type="button" onClick={() => { onClose?.(); onMessage?.(service); }}>Message</button>
      )}
    </div>
  ),
}));
vi.mock("../tech/TechFieldHome", () => ({
  default: ({ stops, onOpen, visit }) => (
    <div>
      {stops.map((stop) => (
        <button key={stop.key} type="button" onClick={() => onOpen(stop)}>
          Open {stop.primary.customerName}
        </button>
      ))}
      {visit}
    </div>
  ),
}));
vi.mock("../tech/TechFieldVisit", () => ({
  default: ({ children }) => <div>{children}</div>,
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

describe("Phase 3 PR 2: Call Log text-back, Technician home Message, and helper cleanup", () => {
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

  it("removes navigateToCustomerMessages now that TechHomePage opens the sheet in place", () => {
    expect("navigateToCustomerMessages" in customerMessageHrefMod).toBe(false);
  });

  it("Call Log Text back opens CustomerSmsPanel in place with fromNumber + customerId, never reloads the page, and never shows AI-guessed caller names", async () => {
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
        created_at: new Date().toISOString(),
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

    const textBackButtons = await screen.findAllByRole("button", { name: "Text back" });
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
    fireEvent.click(within(dialog).getByRole("button", { name: "Send text" }));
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
    const historyButtons = screen.getAllByRole("button", { name: "Text back" });
    fireEvent.click(historyButtons[historyButtons.length - 1]);
    const unlinkedDialog = await screen.findByRole("dialog", { name: "Messages with Customer" });
    expect(within(unlinkedDialog).queryByText(/GuessedName/)).not.toBeInTheDocument();
    expect(within(unlinkedDialog).getByRole("link", { name: "Open full conversation" })).toHaveAttribute(
      "href",
      "/admin/communications?phone=%2B19415550166&fromNumber=%2B19412975749&action=sms#tab=sms",
    );
    expect(assignSpy).not.toHaveBeenCalled();
  });

  it("TechHomePage technician Message opens the sheet with quick replies, loads /log?customerId= without phone=, and never marks read", async () => {
    // Spoofed localStorage admin role must be ignored when server-verified role is technician.
    localStorage.setItem("waves_admin_user", JSON.stringify({ id: "tech-1", role: "admin" }));
    const stopWithCustomer = {
      id: "svc-tech-1",
      technicianId: "tech-1",
      customerId: "cust-tech-1",
      customerName: "Avery Sample",
      customerFirstName: "Avery",
      customerPhone: "+19415550177",
      address: "500 Oak St, Bradenton",
      serviceType: "General Pest Control",
      scheduledDate: "2026-12-04",
      status: "confirmed",
      windowStart: "09:00:00",
      windowEnd: "10:00:00",
      fastCompleteReportEnabled: true,
      completionProfile: { serviceKey: "pest_general_quarterly", category: "pest_control" },
    };
    const stopWithoutCustomer = {
      ...stopWithCustomer,
      id: "svc-tech-2",
      customerId: "",
      customerName: "Phone Only",
      customerFirstName: null,
      customerPhone: "+19415550188",
    };
    const fetchUrls = [];
    vi.stubGlobal("fetch", vi.fn((url) => {
      const s = String(url);
      fetchUrls.push(s);
      if (s.includes("/admin/schedule?")) return jsonResponse({ services: [stopWithCustomer, stopWithoutCustomer] });
      if (s.includes("/tech/line")) return jsonResponse({ line: null });
      if (s.includes("/admin/communications/log?customerId=cust-tech-1")) {
        return jsonResponse({
          messages: [{ id: "m-th-1", direction: "inbound", body: "Side gate unlocked", isRead: false, status: "received", createdAt: "2026-12-04T13:00:00Z" }],
        });
      }
      return jsonResponse({ success: true });
    }));

    render(
      <MemoryRouter initialEntries={["/admin/today"]}>
        <LocationProbe />
        <CustomerSmsProvider isAdmin={false} markReadOnOpen={false} userId="tech-1">
          <Routes>
            <Route
              path="/admin/today"
              element={<Outlet context={{ staffProfile: { id: "tech-1", name: "Tech One", role: "technician" }, techRole: "technician" }} />}
            >
              <Route index element={<TechHomePage />} />
            </Route>
            <Route path="/admin/communications" element={<div>Communications route</div>} />
          </Routes>
        </CustomerSmsProvider>
      </MemoryRouter>,
    );

    // Stop without customerId hides Message for technician.
    fireEvent.click(await screen.findByRole("button", { name: "Open Phone Only" }));
    fireEvent.click(await screen.findByRole("button", { name: "Complete Phone Only" }));
    fireEvent.click(await screen.findByRole("button", { name: "Details" }));
    const noCustDialog = await screen.findByRole("dialog", { name: "Appointment details" });
    expect(within(noCustDialog).queryByRole("button", { name: "Message" })).not.toBeInTheDocument();
    fireEvent.click(within(noCustDialog).getByRole("button", { name: "Close details" }));
    fireEvent.click(screen.getByRole("button", { name: "Close fast" }));

    // Stop with customerId opens the sheet in place with quick replies.
    fireEvent.click(screen.getByRole("button", { name: "Open Avery Sample" }));
    fireEvent.click(await screen.findByRole("button", { name: "Complete Avery Sample" }));
    fireEvent.click(await screen.findByRole("button", { name: "Details" }));
    const detailDialog = await screen.findByRole("dialog", { name: "Appointment details" });
    fireEvent.click(within(detailDialog).getByRole("button", { name: "Message" }));

    const smsDialog = await screen.findByRole("dialog", { name: "Messages with Avery Sample" });
    expect(smsDialog).toHaveAttribute("data-layout", "sheet");
    expect(screen.queryByTestId("fast-complete-sheet")).not.toBeInTheDocument();
    expect(within(smsDialog).getByText("Side gate unlocked")).toBeInTheDocument();
    expect(within(smsDialog).getByText("9:00–10:00 AM · 500 Oak St, Bradenton")).toBeInTheDocument();

    // Quick replies shown and fill without sending.
    const behindChip = within(smsDialog).getByRole("button", { name: "Running behind" });
    fireEvent.click(behindChip);
    expect(within(smsDialog).getByLabelText("Message to Avery Sample")).toHaveValue(
      "Hi Avery, it's Waves. We're running about 15 minutes behind. Sorry for the wait!",
    );

    expect(screen.getByTestId("location").textContent).toMatch(/^\/admin\/today/);
    expect(screen.queryByText("Communications route")).not.toBeInTheDocument();
    expect(assignSpy).not.toHaveBeenCalled();
    expect(fetchUrls.some((u) => u.includes("/admin/communications/log?customerId=cust-tech-1"))).toBe(true);
    expect(fetchUrls.some((u) => u.includes("phone="))).toBe(false);
    expect(fetchUrls.some((u) => u.includes("/comms"))).toBe(false);
    expect(fetchUrls.some((u) => u.includes("/admin/communications/messages/read"))).toBe(false);
    expect(fetchUrls.some((u) => u.includes("/admin/communications/sms"))).toBe(false);
  });

  it("TechHomePage admin login loads /admin/customers/:id/comms and marks unread texts read", async () => {
    const stop = {
      id: "svc-admin-1",
      technicianId: "admin-1",
      customerId: "cust-admin-1",
      customerName: "Blake Sample",
      customerFirstName: "Blake",
      customerPhone: "+19415550179",
      address: "700 Bay St, Sarasota",
      serviceType: "General Pest Control",
      scheduledDate: "2026-12-04",
      status: "confirmed",
      windowStart: "10:00:00",
      windowEnd: "11:00:00",
      fastCompleteReportEnabled: true,
      completionProfile: { serviceKey: "pest_general_quarterly", category: "pest_control" },
    };
    const fetchUrls = [];
    vi.stubGlobal("fetch", vi.fn((url) => {
      const s = String(url);
      fetchUrls.push(s);
      if (s.includes("/admin/schedule?")) return jsonResponse({ services: [stop] });
      if (s.includes("/tech/line")) return jsonResponse({ line: null });
      if (s.includes("/admin/customers/cust-admin-1/comms")) {
        return jsonResponse({
          comms: [{ id: "m-adm-1", channel: "sms", direction: "inbound", body: "Admin thread msg", isRead: false, createdAt: "2026-12-04T13:00:00Z" }],
        });
      }
      return jsonResponse({ success: true });
    }));

    render(
      <MemoryRouter initialEntries={["/admin/today"]}>
        <CustomerSmsProvider isAdmin markReadOnOpen userId="admin-1">
          <Routes>
            <Route
              path="/admin/today"
              element={<Outlet context={{ staffProfile: { id: "admin-1", name: "Admin", role: "admin" }, techRole: "admin" }} />}
            >
              <Route index element={<TechHomePage />} />
            </Route>
          </Routes>
        </CustomerSmsProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Open Blake Sample" }));
    fireEvent.click(await screen.findByRole("button", { name: "Complete Blake Sample" }));
    fireEvent.click(await screen.findByRole("button", { name: "Details" }));
    const detailDialog = await screen.findByRole("dialog", { name: "Appointment details" });
    fireEvent.click(within(detailDialog).getByRole("button", { name: "Message" }));

    expect(await screen.findByText("Admin thread msg")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Running behind" })).toBeInTheDocument();
    expect(fetchUrls.some((u) => u.includes("/admin/customers/cust-admin-1/comms"))).toBe(true);
    await waitFor(() => expect(fetchUrls.some((u) => u.includes("/admin/communications/messages/read"))).toBe(true));
  });
});
