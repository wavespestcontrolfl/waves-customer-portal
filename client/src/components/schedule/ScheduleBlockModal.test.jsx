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

  it("closes once the block is saved, with a 15m default alert", async () => {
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
      .mockResolvedValueOnce({ ok: true, json: async () => ({ block: created }) });

    const onChanged = vi.fn();
    const onClose = vi.fn();

    render(
      <ScheduleBlockModal
        open
        onClose={onClose}
        onChanged={onChanged}
        defaultDate="2026-12-15"
        technicians={STAFF}
      />,
    );

    await waitFor(() => expect(screen.queryByText("Loading blocks...")).toBeNull());

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "CareerSource OJT call" } });
    fireEvent.change(screen.getByLabelText("Notes", { exact: false }), { target: { value: "Room 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Block" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    // The page keeps this window mounted: the next block starts empty.
    expect(screen.getByLabelText("Title").value).toBe("");
    expect(screen.getByLabelText("Notes", { exact: false }).value).toBe("");
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(JSON.parse(global.fetch.mock.calls.at(-1)[1].body)).toMatchObject({ title: "CareerSource OJT call", reminder_minutes_before: 15 });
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

    await waitFor(() => expect(screen.queryByText("Loading blocks...")).toBeNull());

    const dialog = screen.getByRole("dialog", { name: "Block time" });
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

  const STOP = { id: "svc-1", technicianId: STAFF[1].id, status: "confirmed", windowStart: "09:00", windowEnd: "10:00:00" };
  const visit = (windowStart, windowEnd, more) => ({ ...STOP, id: windowStart, windowStart, windowEnd, ...more });
  it.each([
    ["when the stop ends", STOP, [], "10:00", "10:30"],
    ["after its length when no end is saved", { ...STOP, windowEnd: null, estimatedDuration: 75 }, [], "10:15", "10:45"],
    ["after a longer service at the same stop, and the visits right behind it", STOP,
      [visit("10:30", "11:30"), visit("09:00", "10:30"), visit("11:30", "12:00", { technicianId: STAFF[0].id }), visit("11:30", "12:00", { status: "completed" })], "11:30", "12:00"],
    ["after a visit nobody has yet", STOP, [visit("10:15", "11:00", { technicianId: null })], "11:00", "11:30"],
    ["at the open hour that was tapped", { openHour: "15:00", technicianId: STAFF[1].id }, [], "15:00", "15:30"],
    ["at the end of the day", { ...STOP, windowEnd: "23:45" }, [], "23:45", "23:59"],
  ])("opened from a stop, it starts %s, with that stop's technician", async (_, stop, others, start, end) => {
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ blocks: [], staff: STAFF }) });
    render(
      <ScheduleBlockModal open onClose={() => {}} defaultDate="2026-12-15" technicians={STAFF} stop={stop} visits={[stop, ...others]} />,
    );
    await waitFor(() => expect(screen.queryByText("Loading blocks...")).toBeNull());
    const typed = ["Who", "Date", "Start (ET)", "End (ET)"].map((label) => screen.getByLabelText(label).value);
    expect(typed).toEqual([STAFF[1].id, "2026-12-15", start, end]);
  });

  it("from a stop nobody has, it offers the free half hour of whoever is picked, until a time is typed", async () => {
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ blocks: [], staff: STAFF }) });
    const stop = { ...STOP, technicianId: null };
    render(
      <ScheduleBlockModal open onClose={() => {}} defaultDate="2026-12-15" stop={stop} visits={[stop, visit("10:00", "11:00", { technicianId: STAFF[0].id })]} />,
    );
    const field = (label) => screen.getByLabelText(label);
    const times = () => [field("Start (ET)").value, field("End (ET)").value];
    await waitFor(() => expect(field("Who").value).toBe(STAFF[0].id));
    expect(times()).toEqual(["11:00", "11:30"]);
    fireEvent.change(field("Who"), { target: { value: STAFF[1].id } });
    expect(times()).toEqual(["10:00", "10:30"]);
    fireEvent.change(field("End (ET)"), { target: { value: "13:00" } });
    fireEvent.change(field("Who"), { target: { value: STAFF[0].id } });
    expect(times()).toEqual(["10:00", "13:00"]);
  });

  it("never starts in the past, and names someone who still works here", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-15T15:20:00Z") }); // 10:20 AM in Florida
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ blocks: [], staff: STAFF }) });
    render(<ScheduleBlockModal open onClose={() => {}} defaultDate="2026-12-15" technicians={STAFF} stop={{ ...STOP, technicianId: "left" }} />);
    await waitFor(() => expect(screen.queryByText("Loading blocks...")).toBeNull());
    expect(screen.getByLabelText("Start (ET)").value).toBe("10:30");
    await waitFor(() => expect(screen.getByLabelText("Who").value).toBe(STAFF[0].id));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Meeting" } });
    global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ block: { id: "b1", title: "Meeting" } }) });
    fireEvent.click(screen.getByRole("button", { name: "Block" }));
    await waitFor(() => expect(JSON.parse(global.fetch.mock.calls.at(-1)[1].body).technician_id).toBe(STAFF[0].id));
    vi.useRealTimers();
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

    await waitFor(() => expect(screen.queryByText("Loading blocks...")).toBeNull());
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Meeting" } });
    fireEvent.click(screen.getByRole("button", { name: "Block" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/already has 1 scheduled visit/);
  });

  describe("a saved block", () => {
    const BLOCK = {
      id: "66666666-6666-4666-8666-666666666666", technician_id: STAFF[1].id, technician_name: "Matt Belanger", title: "Dentist", notes: "Bring card",
      date: "2026-12-22", start_time: "10:00:00", end_time: "11:00:00", block_type: "blocked", reminder_minutes_before: null, reminder_sent_at: null,
    };
    const sent = (method) => global.fetch.mock.calls.filter(([, options]) => options?.method === method);
    const openIt = async () => {
      global.fetch.mockImplementation(async (url, options) => ({ ok: true, json: async () => (options?.method ? {} : { blocks: [BLOCK], staff: STAFF }) }));
      const onClose = vi.fn();
      render(<ScheduleBlockModal open onClose={onClose} defaultDate="2026-12-21" technicians={STAFF} />);
      await screen.findByText("Dentist");
      return onClose;
    };

    it("Edit fills the form with it, and Save sends it back", async () => {
      const onClose = await openIt();
      fireEvent.click(screen.getByRole("button", { name: "Edit Dentist" }));
      expect([screen.getByLabelText("Who").value, screen.getByLabelText("Date").value, screen.getByLabelText("Alert").value]).toEqual([STAFF[1].id, "2026-12-22", ""]);
      fireEvent.change(screen.getByLabelText("End (ET)"), { target: { value: "11:30" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      const [[url, options]] = sent("PUT");
      expect(url).toBe(`/api/admin/schedule/blocks/${BLOCK.id}`);
      expect(JSON.parse(options.body)).toEqual({ technician_id: STAFF[1].id, title: "Dentist", date: "2026-12-22", start_time: "10:00", end_time: "11:30", reminder_minutes_before: null, notes: "Bring card" });
    });

    it("Cancel goes back to a new block", async () => {
      await openIt();
      fireEvent.click(screen.getByRole("button", { name: "Edit Dentist" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect([screen.getByLabelText("Title").value, screen.getByLabelText("Date").value]).toEqual(["", "2026-12-21"]);
      expect(screen.getByRole("button", { name: "Block" })).toBeTruthy();
    });

    it("the bin asks first", async () => {
      await openIt();
      fireEvent.click(screen.getByRole("button", { name: "Delete Dentist" }));
      expect(await screen.findByText("Delete “Dentist”?")).toBeTruthy();
      expect(sent("DELETE")).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(sent("DELETE")).toHaveLength(1));
      await waitFor(() => expect(screen.queryByText("Dentist")).toBeNull());
    });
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
    expect(screen.getByText(/^Mon, Dec 21 · 8:00 AM/)).toBeTruthy();
    expect(screen.getByText("Reminder only · Callback alert 15m before")).toBeTruthy();
    expect(screen.queryByText("No alert")).toBeNull();
    expect(screen.getByText("Booked lead callback · (941) 555-0100 · Auto-rings at 8:00 AM")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete Callback: Pat Sample" }));
    // The callback itself is changed on its lead.
    expect(screen.queryByRole("button", { name: "Edit Callback: Pat Sample" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(screen.queryByText("Callback: Pat Sample")).toBeNull();
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
