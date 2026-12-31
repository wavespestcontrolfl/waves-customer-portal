// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import CallRoutingSettingsV2 from "./CallRoutingSettingsV2";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

const ADAM_PHONE = "+19415550101";
const VIRGINIA_PHONE = "+19415550102";

const ALL_ON = {
  staff: [
    { phone: ADAM_PHONE, label: "Adam", phoneLast4: "0101", enabled: true, canToggleOff: true },
    { phone: VIRGINIA_PHONE, label: "Virginia", phoneLast4: "0102", enabled: true, canToggleOff: true },
  ],
  activeCount: 2,
  pausedCount: 0,
  updatedAt: "2026-12-15T12:00:00.000Z",
};

const VIRGINIA_PAUSED = {
  success: true,
  staff: [
    { phone: ADAM_PHONE, label: "Adam", phoneLast4: "0101", enabled: true, canToggleOff: false },
    { phone: VIRGINIA_PHONE, label: "Virginia", phoneLast4: "0102", enabled: false, canToggleOff: false },
  ],
  activeCount: 1,
  pausedCount: 1,
  updatedAt: "2026-12-15T12:01:00.000Z",
};

const BASE_ROUTING = {
  config: {
    noAnswerBackstopEnabled: true,
    ringTimeoutSec: 20,
    aiAnswersFirst: false,
    answerFirstSchedule: { enabled: false, startHourET: 18, endHourET: 8, openDays: [] },
    agentEndpoint: "",
    agentTimeoutSec: 10,
    spanishMenuEnabled: false,
    spanishVoice: "",
  },
  gateEnabled: false,
};

const BASE_STATUS = { effectiveMode: "disabled" };

function mockJsonResponse(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

describe("CallRoutingSettingsV2 — Incoming call ring card", () => {
  let fetchMock;

  beforeEach(() => {
    localStorage.setItem("waves_admin_token", "test-token");
    fetchMock = vi.fn((url, opts = {}) => {
      if (url.endsWith("/admin/settings/call-routing/staff-ring")) {
        if (opts.method === "PUT") return mockJsonResponse(VIRGINIA_PAUSED);
        return mockJsonResponse(ALL_ON);
      }
      if (url.endsWith("/admin/settings/call-routing/status")) return mockJsonResponse(BASE_STATUS);
      if (url.endsWith("/admin/settings/call-routing")) return mockJsonResponse(BASE_ROUTING);
      return mockJsonResponse({}, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it("renders server-computed ring status and toggles Virginia off right away", async () => {
    render(<CallRoutingSettingsV2 />);

    await waitFor(() => {
      expect(screen.getByTestId("staff-ring-status")).toHaveTextContent("Ringing now: Adam + Virginia");
    });

    const virginiaSwitch = screen.getByRole("switch", { name: "Ring Virginia on incoming calls" });
    const adamSwitch = screen.getByRole("switch", { name: "Ring Adam on incoming calls" });
    expect(virginiaSwitch).toHaveAttribute("aria-checked", "true");
    expect(adamSwitch).not.toBeDisabled();

    fireEvent.click(virginiaSwitch);

    await waitFor(() => {
      expect(screen.getByTestId("staff-ring-status")).toHaveTextContent("Ringing now: Adam only · Virginia paused");
    });

    const putCall = fetchMock.mock.calls.find(
      ([u, o]) => u.endsWith("/admin/settings/call-routing/staff-ring") && o?.method === "PUT"
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(putCall[1].body)).toEqual({ phone: VIRGINIA_PHONE, enabled: false });

    expect(screen.getByRole("switch", { name: "Ring Virginia on incoming calls" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("switch", { name: "Ring Adam on incoming calls" })).toBeDisabled();
  });

  it("shows server refusal inline without flipping switch state", async () => {
    fetchMock.mockImplementation((url, opts = {}) => {
      if (url.endsWith("/admin/settings/call-routing/staff-ring") && opts.method === "PUT") {
        return mockJsonResponse({ error: "At least one phone must stay on to receive incoming calls" }, 400);
      }
      if (url.endsWith("/admin/settings/call-routing/staff-ring")) return mockJsonResponse(ALL_ON);
      if (url.endsWith("/admin/settings/call-routing/status")) return mockJsonResponse(BASE_STATUS);
      return mockJsonResponse(BASE_ROUTING);
    });

    render(<CallRoutingSettingsV2 />);
    await waitFor(() => expect(screen.getByTestId("staff-ring-status")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("switch", { name: "Ring Virginia on incoming calls" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("At least one phone must stay on to receive incoming calls");
    });
    expect(screen.getByRole("switch", { name: "Ring Virginia on incoming calls" })).toHaveAttribute("aria-checked", "true");
  });

  it("renders empty state cleanly when no staff forward numbers are configured", async () => {
    fetchMock.mockImplementation((url) => {
      if (url.endsWith("/admin/settings/call-routing/staff-ring")) {
        return mockJsonResponse({ staff: [], activeCount: 0, pausedCount: 0, updatedAt: null });
      }
      if (url.endsWith("/admin/settings/call-routing/status")) return mockJsonResponse(BASE_STATUS);
      return mockJsonResponse(BASE_ROUTING);
    });

    render(<CallRoutingSettingsV2 />);
    await waitFor(() => {
      expect(screen.getByTestId("staff-ring-status")).toHaveTextContent("No staff forwarding numbers configured.");
    });
  });
});
