// @vitest-environment jsdom
//
// Shift close review (GATE_SHIFT_CLOSE_REVIEW) on the Approvals tab: a week
// holding a shift the system closed shows a badge, the week detail lists that
// shift with a Confirm clock-out button (POST confirm-auto-close, then reload),
// and a week with none looks exactly as it did.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalsTab } from "./staff/ApprovalsTab";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

const week = (extra) => ({
  technician_id: "tech-1",
  tech_name: "Field Tech",
  status: "pending",
  total_shift_minutes: "2520.00",
  regular_minutes: "2400.00",
  overtime_minutes: "0.00",
  job_count: 12,
  total_revenue: "3000.00",
  avg_rpmh: "50.00",
  utilization_pct: "60.00",
  review_token: "tok",
  ...extra,
});

const flagged = {
  id: "shift-1",
  entry_type: "shift",
  clock_in: "2026-10-20T11:30:00Z",
  clock_out: "2026-10-20T21:05:00Z",
  approval_status: "pending",
  auto_closed_at: "2026-10-21T03:00:00Z",
  auto_close_reviewed_at: null,
};

beforeEach(() => localStorage.setItem("waves_admin_token", "synthetic-token"));
afterEach(() => {
  _resetAdminReadCacheForTests();
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function stub({ weekly, entries, dailies = [] }) {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const u = String(url);
    calls.push([u, options]);
    if (u.includes("/confirm-auto-close")) return json({ success: true });
    if (u.includes("/week-detail")) return json({ dailies, entries });
    if (u.includes("/timetracking/daily")) return json([]);
    return json({ techs: [weekly].flat() });
  }));
  return calls;
}

describe("automatic clock-outs on the approvals tab", () => {
  it("shows a badge and lists the shift, and Confirm posts then reloads the detail", async () => {
    const calls = stub({ weekly: week({ auto_close_pending: 1 }), entries: [flagged] });
    render(<ApprovalsTab showToast={() => {}} />);
    await waitFor(() => expect(screen.getByText("Field Tech")).toBeInTheDocument());
    expect(screen.getByText("1 automatic clock-out to review")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(await screen.findByText("Automatic clock-outs to review")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm clock-out" }));

    await waitFor(() => expect(calls.some(([u]) => u.includes("/entries/shift-1/confirm-auto-close"))).toBe(true));
    const [, options] = calls.find(([u]) => u.includes("/confirm-auto-close"));
    expect(options.method).toBe("POST");
    await waitFor(() => expect(calls.filter(([u]) => u.includes("/week-detail")).length).toBeGreaterThan(1));
  });

  it("does not reopen technician A when Confirm finishes after switching to technician B", async () => {
    let finishConfirm;
    const detailTechs = [];
    const techs = [
      week({ technician_id: "tech-a", tech_name: "Tech Alpha", auto_close_pending: 1 }),
      week({ technician_id: "tech-b", tech_name: "Tech Beta", auto_close_pending: 0 }),
    ];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/daily")) return json([]);
      if (u.pathname.includes("/confirm-auto-close")) {
        return new Promise((resolve) => { finishConfirm = resolve; });
      }
      if (u.pathname.includes("/week-detail")) {
        const tid = u.searchParams.get("technicianId");
        detailTechs.push(tid);
        return json({ dailies: [], entries: tid === "tech-a" ? [flagged] : [] });
      }
      return json({ techs });
    }));

    render(<ApprovalsTab showToast={() => {}} />);
    await screen.findByText("Tech Alpha");
    fireEvent.click(screen.getAllByRole("button", { name: "Details" })[0]);
    expect(await screen.findByRole("button", { name: "Confirm clock-out" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm clock-out" }));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    await waitFor(() => expect(detailTechs).toEqual(["tech-a", "tech-b"]));

    await act(async () => { finishConfirm(json({ success: true })); });
    expect(detailTechs).toEqual(["tech-a", "tech-b"]);
    expect(screen.queryByRole("button", { name: "Confirm clock-out" })).not.toBeInTheDocument();
  });

  it("shows nothing extra for a week with no automatic clock-out, or one already reviewed", async () => {
    stub({
      weekly: week({}),
      entries: [{ ...flagged, auto_close_reviewed_at: "2026-10-22T14:00:00Z" }],
    });
    render(<ApprovalsTab showToast={() => {}} />);
    await waitFor(() => expect(screen.getByText("Field Tech")).toBeInTheDocument());
    expect(screen.queryByText(/automatic clock-out/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Hide" })).toBeInTheDocument());
    expect(screen.queryByText("Automatic clock-outs to review")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm clock-out" })).not.toBeInTheDocument();
  });
});

describe("the week detail", () => {
  const disputed = {
    id: "admin-1", entry_type: "admin_time", clock_in: "2026-10-21T12:00:00Z", clock_out: "2026-10-21T13:30:00Z",
    duration_minutes: 90, approval_status: "disputed", approval_notes: "Synthetic note: wrong start time",
  };
  const plain = {
    id: "shift-2", entry_type: "shift", clock_in: "2026-10-22T11:00:00Z", clock_out: "2026-10-23T05:00:00Z",
    duration_minutes: 1080, approval_status: "pending",
  };
  const dailies = [{
    id: "d-1", work_date: "2026-10-20T00:00:00.000Z", total_shift_minutes: 575, overtime_minutes: 35,
    job_count: 4, revenue_generated: "800.00", status: "pending",
  }];
  const open = async (status) => {
    stub({ weekly: week({ status, auto_close_pending: 1 }), entries: [flagged, disputed, plain], dailies });
    render(<ApprovalsTab showToast={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Details" }));
    return screen.findByRole("table", { name: "Entries" });
  };

  it("shows each day as a phone card named by its date, and each entry with its own short buttons", async () => {
    const entries = await open("pending");
    const days = screen.getByRole("table", { name: "Daily breakdown" });
    expect(days.parentElement).toHaveClass("ui-records-table");
    const cells = within(days).getAllByRole("cell");
    expect(cells.map((cell) => cell.getAttribute("data-label"))).toEqual([null, "Shift", "Jobs", "Overtime", "Revenue", "Status"]);
    expect(cells[0]).toHaveTextContent("Tue, Oct 20");

    expect(within(entries).getAllByRole("row")).toHaveLength(4);
    expect(within(entries).getByRole("button", { name: "Confirm clock-out" })).toBeInTheDocument();
    const dispute = within(entries).getByRole("button", { name: "Dispute shift, Tue, Oct 20, 7:30 AM to 5:05 PM" });
    expect(dispute).toHaveTextContent(/^Dispute$/);
    expect(within(entries).getByRole("button", { name: "Dispute shift, Thu, Oct 22, 7:00 AM to Fri, Oct 23, 1:00 AM" })).toBeInTheDocument();
    expect(within(entries).getByText("Synthetic note: wrong start time")).toBeInTheDocument();
    expect(within(entries).queryByRole("button", { name: /^Dispute admin time/ })).not.toBeInTheDocument();
  });

  it("says when a signed week approved itself", async () => {
    stub({ weekly: week({ status: "approved", approval_notes: "Approved automatically" }), entries: [], dailies: [] });
    render(<ApprovalsTab showToast={() => {}} />);
    expect(await screen.findByText("Approved automatically")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeInTheDocument();
  });

  it("lists only the entries still to act on once the week is approved, with no Dispute button", async () => {
    const entries = await open("approved");
    expect(within(entries).getAllByRole("row")).toHaveLength(3);
    expect(within(entries).getByRole("button", { name: "Confirm clock-out" })).toBeInTheDocument();
    expect(within(entries).getByText("Synthetic note: wrong start time")).toBeInTheDocument();
    expect(within(entries).queryByRole("button", { name: /^Dispute/ })).not.toBeInTheDocument();
  });
});

describe("bulk approval selection", () => {
  it("names each week's switch after its technician", async () => {
    stub({ weekly: week({}), entries: [] });
    render(<ApprovalsTab showToast={() => {}} />);
    const box = await screen.findByRole("switch", { name: "Select Field Tech for bulk approval" });
    fireEvent.click(box);
    expect(screen.getByRole("button", { name: "Approve 1 selected" })).toBeInTheDocument();
  });

  it("keeps the week actions short and on one swipe row", async () => {
    stub({ weekly: week({}), entries: [] });
    render(<ApprovalsTab showToast={() => {}} />);
    const row = (await screen.findByRole("button", { name: "Last week" })).parentElement;
    expect(row).toHaveClass("u-scroll-strip");
    expect(within(row).getAllByRole("button").map((b) => b.textContent)).toEqual(["Last week", "This week", "Export"]);
  });

  it("downloads the shown week's payroll CSV, and says why when it fails", async () => {
    let fail = false;
    const exports = [];
    const showToast = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/timesheets/export")) {
        exports.push(u.searchParams.get("weekStart"));
        return fail ? json({ error: "Week is locked" }, 409) : new Response("Tech,Hours");
      }
      return json(u.pathname.endsWith("/daily") ? [] : { techs: [week({})] });
    }));
    const saved = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click() { saved.push(this.download); });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));

    render(<ApprovalsTab showToast={showToast} />);
    const button = await screen.findByRole("button", { name: "Export" });
    fireEvent.click(button);
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved).toEqual([`payroll_week_${exports[0]}.csv`]);

    fail = true;
    fireEvent.click(button);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith("Export failed: Week is locked"));
    expect(saved).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("shows each tech's sign-off until the week is approved", async () => {
    stub({
      weekly: [
        week({ technician_id: "tech-a", tech_name: "Tech Alpha", tech_signed_at: "2026-10-26T12:00:00Z", tech_signature: "Sample Signer" }),
        week({ technician_id: "tech-b", tech_name: "Tech Beta" }),
        week({ technician_id: "tech-c", tech_name: "Tech Gamma", status: "approved", tech_signed_at: "2026-10-26T12:00:00Z" }),
      ],
      entries: [],
    });
    render(<ApprovalsTab showToast={() => {}} />);
    expect(await screen.findByText("Tech signed")).toHaveAttribute("title", "Signed by Sample Signer");
    expect(screen.getAllByText("Tech signed")).toHaveLength(1);
    expect(screen.getAllByText("Awaiting tech sign-off")).toHaveLength(1);
    expect(screen.getAllByRole("switch")).toHaveLength(2);
  });
});
