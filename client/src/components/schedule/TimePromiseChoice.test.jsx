// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import TimePromiseChoice, {
  RescheduleSlotPreview,
  CreateTimePromiseSection,
  moveTimePromiseBlocked,
  rescheduleTimePromiseBlocked,
} from "./TimePromiseChoice";

vi.mock("../../lib/adminAuth", () => ({
  getAdminAuthToken: vi.fn(() => "tok"),
  loadStaffOfflinePass: vi.fn(() => ({ saveTimePromiseGuardEnabled: true })),
}));

vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
}));

import { adminFetch } from "../../utils/admin-fetch";

describe("TimePromiseChoice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders all 3 explicit move options and does not fetch preview when 'none' is selected", () => {
    const onChoice = vi.fn();
    render(
      <TimePromiseChoice
        mode="series_move"
        choice="none"
        onChoice={onChoice}
        slot={{ date: "2026-12-20", start: "13:00", originalDate: "2026-12-10", reminder24hOn: true }}
        previewContext={{ serviceId: "svc-1", firstName: "Alex", serviceType: "Quarterly Pest Control" }}
      />
    );

    expect(screen.getByText(/Don’t text — I already told them/i)).toBeTruthy();
    expect(screen.getByText(/Text the agreed time & lock it/i)).toBeTruthy();
    expect(screen.getByText(/Text the day only/i)).toBeTruthy();
    expect(screen.queryByTestId("time-promise-preview")).toBeNull();
    expect(adminFetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(/Text the agreed time & lock it/i));
    expect(onChoice).toHaveBeenCalledWith("agreed_time");
  });

  it("fetches and renders the exact server-rendered SMS preview when agreed_time is selected", async () => {
    adminFetch.mockResolvedValue({
      enabled: true,
      mode: "agreed_time",
      dayOnly: false,
      locksTime: true,
      body: "Hi Alex, your next Waves visit is now Sunday, Dec 20, 1:00 PM - 3:00 PM.\n\nFuture visits will follow this new schedule, and we'll text a reminder before each visit.",
    });

    render(
      <TimePromiseChoice
        mode="series_move"
        choice="agreed_time"
        onChoice={vi.fn()}
        slot={{ date: "2026-12-20", start: "13:00", originalDate: "2026-12-10", reminder24hOn: true }}
        previewContext={{ serviceId: "svc-1", firstName: "Alex", serviceType: "Quarterly Pest Control" }}
      />
    );

    await waitFor(() => {
      expect(adminFetch).toHaveBeenCalledWith(
        "/admin/schedule/sms-preview",
        expect.objectContaining({ method: "POST" }),
      );
      expect(screen.getByTestId("time-promise-preview").textContent).toContain("Sunday, Dec 20, 1:00 PM - 3:00 PM");
    });
  });

  it("renders 2 options in create mode and surfaces disabled-template notice", async () => {
    adminFetch.mockResolvedValue({ enabled: true, body: null, disabled: true });
    render(
      <TimePromiseChoice
        mode="create"
        choice="day_only"
        onChoice={vi.fn()}
        slot={{ date: "2026-12-22", start: "09:00", reminder24hOn: true }}
        previewContext={{ firstName: "Alex", serviceType: "Quarterly Pest Control" }}
      />
    );
    expect(screen.getByText(/Agreed time — include it & lock it/i)).toBeTruthy();
    expect(screen.getByText(/Day only — flexible window/i)).toBeTruthy();
    expect(screen.queryByText(/Don’t text/i)).toBeNull();
    await waitFor(() => {
      expect(screen.getByTestId("time-promise-preview").textContent).toContain("template is disabled");
    });
  });

  it("binds RescheduleSlotPreview to each option's exact date and window", async () => {
    adminFetch.mockImplementation(async (_url, opts) => {
      const body = JSON.parse(opts.body);
      return { enabled: true, body: `Preview for ${body.date} ${body.windowStart}` };
    });
    const service = {
      id: "svc-1", customerId: "cust-1", customerName: "Alex Sample",
      serviceType: "Quarterly Pest Control", scheduledDate: "2026-12-10",
      reminder24hOn: true, saveTimePromiseGuard: true,
    };
    render(
      <>
        <RescheduleSlotPreview service={service} notificationType="sms" customerAskedTime={false} date="2026-12-20" start="09:00" idPrefix="opt-0" />
        <RescheduleSlotPreview service={service} notificationType="sms" customerAskedTime={false} date="2026-12-24" start="13:00" idPrefix="opt-1" />
        <RescheduleSlotPreview service={service} notificationType="none" customerAskedTime={false} date="2026-12-24" start="13:00" idPrefix="opt-none" />
      </>
    );

    expect(screen.queryByTestId("opt-none-preview")).toBeNull();
    await waitFor(() => {
      expect(screen.getByTestId("opt-0-preview").textContent).toContain("Preview for 2026-12-20 09:00");
      expect(screen.getByTestId("opt-1-preview").textContent).toContain("Preview for 2026-12-24 13:00");
    });
  });

  it("exposes independent time lock when Don't text is selected, requires explicit choice when unpicked, and suppresses preview when sendSms is false", async () => {
    const onLockChange = vi.fn();
    render(
      <TimePromiseChoice
        mode="move"
        choice="none"
        onChoice={vi.fn()}
        lockChecked={false}
        onLockChange={onLockChange}
        requireSelection
      />
    );
    fireEvent.click(screen.getByLabelText(/Lock this arrival window from auto-dispatch/i));
    expect(onLockChange).toHaveBeenCalledWith(true);

    expect(moveTimePromiseBlocked({ service: { saveTimePromiseGuard: true }, moveNotifyOffered: true, picked: false })).toBe(true);
    expect(moveTimePromiseBlocked({ service: { saveTimePromiseGuard: true }, moveNotifyOffered: true, picked: true })).toBe(false);
    expect(rescheduleTimePromiseBlocked({ service: { saveTimePromiseGuard: false }, picked: false })).toBe(false);

    cleanup();
    render(
      <CreateTimePromiseSection
        checked={false}
        onChange={vi.fn()}
        sendSms={false}
        picked={false}
        slot={{ date: "2026-12-22", start: "09:00", reminder24hOn: true }}
        customer={{ first_name: "Alex" }}
        services={[{ name: "Quarterly Pest Control" }]}
      />
    );
    expect(screen.getByTestId("new-appt-time-promise-sms-off").textContent).toContain("Confirmation SMS is off");
    expect(screen.queryByTestId("new-appt-time-promise-preview")).toBeNull();
    expect(adminFetch).not.toHaveBeenCalled();

    cleanup();
    adminFetch.mockResolvedValue({ enabled: true, body: "Booked Pest Control & Mosquito" });
    render(
      <CreateTimePromiseSection
        checked={false}
        onChange={vi.fn()}
        sendSms
        picked
        slot={{ date: "2026-12-22", start: "09:00", reminder24hOn: true }}
        customer={{ first_name: "Alex" }}
        services={[{ name: "Pest Control" }, { name: "Mosquito" }]}
      />
    );
    await waitFor(() => {
      const call = adminFetch.mock.calls.find(([url]) => url === "/admin/schedule/sms-preview");
      expect(call).toBeTruthy();
      expect(JSON.parse(call[1].body).serviceType).toBe("Pest Control & Mosquito");
    });
  });
});
