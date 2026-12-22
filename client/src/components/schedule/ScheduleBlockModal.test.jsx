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
    window.scrollTo = vi.fn();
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

    const onChanged = vi.fn();

    render(
      <ScheduleBlockModal
        open
        onClose={() => {}}
        onChanged={onChanged}
        defaultDate="2026-12-15"
        technicians={STAFF}
      />,
    );

    expect(await screen.findByText("No upcoming schedule blocks.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "CareerSource OJT call" } });
    fireEvent.click(screen.getByRole("button", { name: "Block Time & Set Alert" }));

    expect(await screen.findByText("CareerSource OJT call")).toBeTruthy();
    expect(screen.getByText(/Alert 15m before/)).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Remove CareerSource OJT call" }));
    await waitFor(() => {
      expect(screen.queryByText("CareerSource OJT call")).toBeNull();
    });
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it("portals into document.body via Dialog above shell chrome and closes on Escape", async () => {
    const onClose = vi.fn();
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ blocks: [] }) });

    const { container } = render(
      <div id="admin-main-mock">
        <ScheduleBlockModal
          open
          onClose={onClose}
          defaultDate="2026-12-15"
          technicians={STAFF}
        />
      </div>,
    );

    await screen.findByText("No upcoming schedule blocks.");

    const dialog = screen.getByRole("dialog", { name: "Schedule Block & Reminder" });
    // Portaled directly under document.body (outside the scroll container) so iOS WebKit
    // never traps the overlay behind the mobile top bar (z-90) or bottom tab bar (z-95).
    expect(dialog.parentElement).toBe(document.body);
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.getAttribute("data-ui-density")).toBe("touch");
    expect(dialog.style.zIndex).toBe("120");

    // Start and End time wrappers keep min-w-0 so native iOS time pickers never overflow 390px grids.
    expect(screen.getByLabelText("Start (ET)").parentElement.className).toContain("min-w-0");
    expect(screen.getByLabelText("End (ET)").parentElement.className).toContain("min-w-0");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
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

  it("labels automated lead callback reminders as reminder-only with 15m callback alert instead of No alert", async () => {
    const callbackBlock = {
      id: "44444444-4444-4444-8444-444444444444",
      technician_id: STAFF[0].id,
      technician_name: "Adam Benetti",
      title: "Callback: Pat Sample",
      notes: "Booked lead callback · (941) 555-0100 · Auto-rings at 8:00 AM",
      date: "2026-12-21",
      start_time: "08:00:00",
      end_time: "08:15:00",
      block_type: "reminder",
      source: "lead_callback",
      source_id: "55555555-5555-4555-8555-555555555555",
      reminder_minutes_before: null,
      reminder_sent_at: null,
    };

    global.fetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ blocks: [callbackBlock] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ deleted: callbackBlock }) });

    const onChanged = vi.fn();
    render(
      <ScheduleBlockModal
        open
        onClose={() => {}}
        onChanged={onChanged}
        defaultDate="2026-12-21"
        technicians={STAFF}
      />,
    );

    expect(await screen.findByText("Callback: Pat Sample")).toBeTruthy();
    expect(screen.getByText("Reminder only · Callback alert 15m before")).toBeTruthy();
    expect(screen.queryByText("No alert")).toBeNull();
    expect(screen.getByText("Booked lead callback · (941) 555-0100 · Auto-rings at 8:00 AM")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove Callback: Pat Sample" }));
    await waitFor(() => {
      expect(screen.queryByText("Callback: Pat Sample")).toBeNull();
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
