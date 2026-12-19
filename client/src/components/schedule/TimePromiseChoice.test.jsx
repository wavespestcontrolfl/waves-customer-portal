// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import TimePromiseChoice from "./TimePromiseChoice";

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

  it("renders 2 options in create mode", () => {
    adminFetch.mockResolvedValue({ enabled: true, body: "Hi Alex, booked." });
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
  });
});
