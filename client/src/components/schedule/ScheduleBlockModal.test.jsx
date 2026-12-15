// @vitest-environment jsdom
import React from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import ScheduleBlockModal from "./ScheduleBlockModal";

vi.mock("../../lib/adminAuth", () => ({
  getAdminAuthToken: () => "test-token",
}));

const STAFF = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Adam Benetti", active: true },
  { id: "22222222-2222-4222-8222-222222222222", name: "Matt Belanger", active: true },
];

describe("ScheduleBlockModal", () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  afterEach(() => {
    cleanup();
  });

  it("loads upcoming blocks, creates a block with 15m default alert, and deletes it", async () => {
    const created = {
      id: "33333333-3333-4333-8333-333333333333",
      technician_id: STAFF[0].id,
      technician_name: "Adam Benetti",
      title: "CareerSource OJT call",
      date: "2026-12-15",
      start_time: "14:00:00",
      end_time: "14:30:00",
      reminder_minutes_before: 15,
      reminder_sent_at: null,
    };

    global.fetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ blocks: [] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ block: created }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ deleted: created }) });

    render(
      <ScheduleBlockModal
        open
        onClose={() => {}}
        defaultDate="2026-12-15"
        technicians={STAFF}
      />,
    );

    expect(await screen.findByText("No upcoming schedule blocks.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "CareerSource OJT call" } });
    fireEvent.click(screen.getByRole("button", { name: "Block Time & Set Alert" }));

    expect(await screen.findByText("CareerSource OJT call")).toBeTruthy();
    expect(screen.getByText(/Alert 15m before/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove CareerSource OJT call" }));
    await waitFor(() => {
      expect(screen.queryByText("CareerSource OJT call")).toBeNull();
    });
  });

  it("displays a 409 overlap error clearly", async () => {
    global.fetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ blocks: [] }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ error: "Adam Benetti already has 1 scheduled visit during this window." }),
      });

    render(
      <ScheduleBlockModal
        open
        onClose={() => {}}
        defaultDate="2026-12-15"
        technicians={STAFF}
      />,
    );

    await screen.findByText("No upcoming schedule blocks.");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Meeting" } });
    fireEvent.click(screen.getByRole("button", { name: "Block Time & Set Alert" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/already has 1 scheduled visit/);
  });
});
