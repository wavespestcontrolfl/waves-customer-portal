// @vitest-environment jsdom
//
// Staff read states (team/staff audit 2026-10-30): a slow answer for one day or
// week never shows under another, and a failed read is never shown as an empty
// list or as the previous week's cards.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TimeTrackingPage from "./TimeTrackingPage";
import { ApprovalsTab } from "./staff/ApprovalsTab";
import { EntriesTab } from "./staff/EntriesTab";
import { TeamTab } from "./staff/TeamTab";
import { TimesheetTab } from "./staff/TimesheetTab";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

vi.mock("../../hooks/useStaffDocumentsAvailable", () => ({ default: () => false }));
vi.mock("../../hooks/usePayrollAvailable", () => ({ default: () => false }));
vi.mock("../../hooks/useTechPayStubs", () => ({ default: () => ({ status: "off" }) }));
vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

const TECH = { id: "tech-1", name: "Field Tech", role: "technician", active: true };

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "admin-1", role: "admin" }));
});
afterEach(() => {
  _resetAdminReadCacheForTests();
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

it("sends an old scoreboard link to the scoreboard on Schedule", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({})));
  const Schedule = () => <p>{useLocation().pathname + useLocation().search}</p>;
  render(
    <MemoryRouter initialEntries={["/admin/timetracking?tab=scoreboard"]}>
      <Routes>
        <Route path="/admin/timetracking" element={<TimeTrackingPage />} />
        <Route path="/admin/dispatch" element={<Schedule />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByText("/admin/dispatch?tab=scoreboard")).toBeInTheDocument();
});

it("opens the current week on Timesheets from an old Timesheet link, with every technician listed by day", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const u = new URL(String(url), "http://localhost");
    if (u.pathname.endsWith("/pending")) {
      return json({ techs: [{ technician_id: "tech-1", tech_name: "Field Tech", status: "pending", total_shift_minutes: 480 }] });
    }
    if (u.pathname.endsWith("/daily")) {
      return json([{ technician_id: "tech-1", tech_name: "Field Tech", work_date: "2026-10-26", total_shift_minutes: 480 }]);
    }
    return json({ allTechs: [TECH, { id: "tech-2", name: "Idle Tech" }] });
  }));
  const Where = () => <output>{useLocation().search}</output>;
  render(
    <MemoryRouter initialEntries={["/admin/timetracking?tab=timesheet"]}>
      <Where /><TimeTrackingPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText("?tab=approvals&weekStart=2026-10-26")).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Approve" })).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Field Tech, Mon 2026-10-26: 8.0 hours" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Idle Tech, Mon 2026-10-26: no time" })).toBeInTheDocument();
});

describe("timesheet day entries", () => {
  const entry = (id, name) => ({
    id,
    entry_type: "job",
    status: "completed",
    duration_minutes: 60,
    customer_first_name: name,
  });

  function stubDays({ monday, tuesday }) {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/daily")) {
        return json([
          { technician_id: "tech-1", tech_name: "Field Tech", work_date: "2026-10-26", total_shift_minutes: 480, overtime_minutes: 0 },
          { technician_id: "tech-1", tech_name: "Field Tech", work_date: "2026-10-27", total_shift_minutes: 540, overtime_minutes: 0 },
        ]);
      }
      if (u.pathname.endsWith("/entries")) {
        return u.searchParams.get("startDate") === "2026-10-26" ? monday() : tuesday();
      }
      return json({ allTechs: [TECH] });
    }));
  }

  it("keeps a slow earlier day's entries out of the day now open", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    let finishMonday;
    const mondayResponse = new Promise((resolve) => { finishMonday = resolve; });
    stubDays({
      monday: () => mondayResponse,
      tuesday: () => json({ entries: [entry("e-tue", "Tuesday customer")] }),
    });
    render(<TimesheetTab weekStart="2026-10-26" showToast={() => {}} />);

    fireEvent.click(await screen.findByText("8.0"));
    expect(await screen.findByText("Entries for Mon, Oct 26")).toBeInTheDocument();
    fireEvent.click(screen.getByText("9.0"));
    expect(await screen.findByText("Tuesday customer")).toBeInTheDocument();

    await act(async () => { finishMonday(json({ entries: [entry("e-mon", "Monday customer")] })); });
    expect(screen.getByText("Entries for Tue, Oct 27")).toBeInTheDocument();
    expect(screen.getByText("Tuesday customer")).toBeInTheDocument();
    expect(screen.queryByText("Monday customer")).not.toBeInTheDocument();
  });

  it("says a day's entries could not load instead of No entries, and Retry reads them again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    let fail = true;
    stubDays({
      monday: () => (fail
        ? json({ error: "Synthetic outage" }, 503)
        : json({ entries: [entry("e-mon", "Monday customer")] })),
      tuesday: () => json({ entries: [] }),
    });
    render(<TimesheetTab weekStart="2026-10-26" showToast={() => {}} />);

    fireEvent.click(await screen.findByText("8.0"));
    expect(await screen.findByText("Could not load this day's entries.")).toBeInTheDocument();
    expect(screen.queryByText("No entries")).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Monday customer")).toBeInTheDocument();
    expect(screen.queryByText("Could not load this day's entries.")).not.toBeInTheDocument();
  });
});

describe("timesheet week switch", () => {
  it("a failed week read shows the notice instead of the previous week's people, and Retry reads the week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    let failNextWeek = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/daily")) {
        if (u.searchParams.get("startDate") === "2026-11-02" && failNextWeek) {
          return json({ error: "Synthetic outage" }, 503);
        }
        return json([{ technician_id: "tech-1", tech_name: "Field Tech", work_date: u.searchParams.get("startDate"), total_shift_minutes: 480, overtime_minutes: 0 }]);
      }
      if (u.pathname.endsWith("/entries")) return json({ entries: [] });
      return json({ allTechs: [TECH] });
    }));
    const view = render(<TimesheetTab weekStart="2026-10-26" showToast={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Field Tech, Mon 2026-10-26: 8.0 hours" }));
    expect(await screen.findByText("Entries for Mon, Oct 26")).toBeInTheDocument();

    view.rerender(<TimesheetTab weekStart="2026-11-02" showToast={() => {}} />);
    expect(await screen.findByText("Could not load the timesheet for Nov 2 to Nov 8, 2026.")).toBeInTheDocument();
    expect(screen.queryByText("Field Tech")).not.toBeInTheDocument();
    expect(screen.queryByText(/^Entries for /)).not.toBeInTheDocument();

    failNextWeek = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Field Tech")).toBeInTheDocument();
    expect(screen.queryByText(/Could not load the timesheet/)).not.toBeInTheDocument();
  });
});

describe("approvals week switch", () => {
  const week = (name, token) => ({
    technician_id: "tech-1",
    tech_name: name,
    status: "pending",
    total_shift_minutes: 1800,
    regular_minutes: 1800,
    overtime_minutes: 0,
    review_token: token,
  });

  it("shows no card or bulk action from the previous week after a failed switch, and Retry reads the new week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    const toast = vi.fn();
    let failNextWeek = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/daily")) return json([]);
      if (u.searchParams.get("weekStart") === "2026-10-19") {
        return json({ techs: [week("Previous week technician", "previous-week-token")] });
      }
      return failNextWeek
        ? json({ error: "Synthetic week outage" }, 503)
        : json({ techs: [week("This week technician", "this-week-token")] });
    }));
    render(<ApprovalsTab showToast={toast} />);

    expect(await screen.findByText("Previous week technician")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Approve 1 selected" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    expect(await screen.findByText(/Could not load timesheets/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining("Load failed"));
    expect(screen.getByText("Oct 26 to Nov 1, 2026")).toBeInTheDocument();
    expect(screen.queryByText("Previous week technician")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Select all pending" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /selected/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    expect(screen.queryByText(/No timesheets for/)).not.toBeInTheDocument();
    expect(screen.getByText("Could not load timesheets for Oct 26 to Nov 1, 2026.")).toBeInTheDocument();

    failNextWeek = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("This week technician")).toBeInTheDocument();
    expect(screen.queryByText(/Could not load timesheets/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /selected/ })).not.toBeInTheDocument();
  });

  it("closes the previous week's open detail when the week changes, even if its read lands late", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    let finishOldDetail;
    const oldDetail = new Promise((resolve) => { finishOldDetail = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/daily")) return json([]);
      if (u.pathname.endsWith("/week-detail")) {
        return u.searchParams.get("weekStart") === "2026-10-19"
          ? oldDetail
          : json({ dailies: [], entries: [] });
      }
      return json({ techs: [week("Field Tech", `token-${u.searchParams.get("weekStart")}`)] });
    }));
    render(<ApprovalsTab showToast={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "Details" }));
    expect(screen.getByText("Loading detail…")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    await waitFor(() => expect(screen.getByText("Oct 26 to Nov 1, 2026")).toBeInTheDocument());
    expect(await screen.findByRole("button", { name: "Details" })).toBeInTheDocument();

    await act(async () => {
      finishOldDetail(json({
        dailies: [{ id: "d-old", work_date: "2026-10-19", total_shift_minutes: 480, overtime_minutes: 0 }],
        entries: [],
      }));
    });
    expect(screen.queryByRole("table", { name: "Daily breakdown" })).not.toBeInTheDocument();
    expect(screen.queryByText("Mon, Oct 19")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Details" })).toBeInTheDocument();
  });

  it("does not reopen technician A or cancel technician B's detail when approving A finishes after switching to B", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    let finishApprove;
    const detailCalls = [];
    const techs = [
      { ...week("Tech Alpha", "tok-a"), technician_id: "tech-a" },
      { ...week("Tech Beta", "tok-b"), technician_id: "tech-b" },
    ];
    vi.stubGlobal("fetch", vi.fn(async (url, opts) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/daily")) return json([]);
      if (u.pathname.endsWith("/approve") && opts?.method === "POST") {
        return new Promise((resolve) => { finishApprove = resolve; });
      }
      if (u.pathname.endsWith("/week-detail")) {
        const tid = u.searchParams.get("technicianId");
        detailCalls.push(tid);
        return json({
          dailies: [{ id: `d-${tid}`, work_date: tid === "tech-a" ? "2026-10-19" : "2026-10-20", total_shift_minutes: 480, overtime_minutes: 0 }],
          entries: [],
        });
      }
      return json({ techs });
    }));
    render(<ApprovalsTab showToast={() => {}} />);

    await screen.findByText("Tech Alpha");
    const detailButtons = screen.getAllByRole("button", { name: "Details" });
    fireEvent.click(detailButtons[0]);
    expect(await screen.findByText("Mon, Oct 19")).toBeInTheDocument();

    // Start approving Tech Alpha, then expand Tech Beta before approval resolves.
    fireEvent.click(screen.getAllByRole("button", { name: "Approve" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(await within(await screen.findByRole("table", { name: "Daily breakdown" })).findByText("Tue, Oct 20")).toBeInTheDocument();
    expect(detailCalls).toEqual(["tech-a", "tech-b"]);

    await act(async () => {
      finishApprove(json({ ok: true }));
    });
    // Tech Beta stays open and Tech Alpha's detail is NOT re-fetched.
    expect(within(screen.getByRole("table", { name: "Daily breakdown" })).getByText("Tue, Oct 20")).toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Daily breakdown" })).queryByText("Mon, Oct 19")).not.toBeInTheDocument();
    expect(detailCalls).toEqual(["tech-a", "tech-b"]);
  });

  // The "timesheets wait" bell links to ?tab=approvals&weekStart=<Monday>: that week opens, however old.
  function stubPending() {
    const asked = [];
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/daily")) return json([]);
      if (u.pathname.endsWith("/pending")) {
        asked.push(u.searchParams.get("weekStart"));
        return json({ techs: [week("Field Tech", `token-${u.searchParams.get("weekStart")}`)] });
      }
      return json({ technicians: [TECH], allTechs: [] });
    }));
    return asked;
  }
  const openLink = (query) => render(
    <MemoryRouter initialEntries={[`/admin/timetracking?tab=approvals${query}`]}>
      <TimeTrackingPage />
    </MemoryRouter>,
  );

  it("a bell link for an older Monday opens that week, not last week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    const asked = stubPending();
    openLink("&weekStart=2026-10-05");

    expect(await screen.findByText("Oct 5 to Oct 11, 2026")).toBeInTheDocument();
    expect(await screen.findByText("Field Tech")).toBeInTheDocument();
    expect(asked).toEqual(["2026-10-05"]);
  });

  it.each([["not a Monday", "2026-10-06"], ["not a real date", "2026-02-30"], ["not a date", "soon"]])(
    "a bell link with a weekStart that is %s falls back to last week",
    async (_label, value) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
      const asked = stubPending();
      openLink(`&weekStart=${value}`);

      expect(await screen.findByText("Oct 19 to Oct 25, 2026")).toBeInTheDocument();
      expect(asked).toEqual(["2026-10-19"]);
    },
  );

  it("a bell clicked while the page is open moves it to that week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-28T15:00:00Z"));
    const asked = stubPending();
    const { rerender } = render(<ApprovalsTab showToast={() => {}} weekStartParam={null} />);
    expect(await screen.findByText("Oct 19 to Oct 25, 2026")).toBeInTheDocument();

    rerender(<ApprovalsTab showToast={() => {}} weekStartParam="2026-10-05" />);
    expect(await screen.findByText("Oct 5 to Oct 11, 2026")).toBeInTheDocument();
    await waitFor(() => expect(asked).toContain("2026-10-05"));
  });
});

describe("failed reads are not empty lists", () => {
  it("a failed first roster read says so, offers Retry, and does not invite adding a first technician", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async () => (fail
      ? json({ error: "Synthetic roster outage" }, 503)
      : json({ technicians: [TECH] }))));
    render(<TeamTab showToast={() => {}} />);

    expect(await screen.findByText("Could not load the team.")).toBeInTheDocument();
    expect(screen.queryByText(/No technicians found/)).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Field Tech")).toBeInTheDocument();
    expect(screen.queryByText("Could not load the team.")).not.toBeInTheDocument();
  });

  it("an empty roster read still shows the add-your-first invitation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ technicians: [] })));
    render(<TeamTab showToast={() => {}} />);
    expect(await screen.findByText(/No technicians found/)).toBeInTheDocument();
    expect(screen.queryByText(/Could not load/)).not.toBeInTheDocument();
  });

  it("a slow read for an earlier document filter never replaces the newer filter's list", async () => {
    let finishSop;
    const sopResponse = new Promise((resolve) => { finishSop = resolve; });
    const doc = (id, title) => ({ id, title, category: "general", file_name: `${id}.pdf`, file_size: 1024, created_at: "2026-10-28T12:00:00Z" });
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const u = new URL(String(url), "http://localhost");
      if (u.pathname.endsWith("/technicians")) return json({ technicians: [TECH] });
      const category = u.searchParams.get("category");
      if (category === "sop") return sopResponse;
      if (category === "general") return json({ documents: [doc("d-gen", "General handbook")] });
      return json({ documents: [] });
    }));
    render(
      <MemoryRouter initialEntries={["/admin/timetracking?tab=documents"]}>
        <TimeTrackingPage />
      </MemoryRouter>,
    );
    const category = await screen.findByLabelText("Category");
    fireEvent.change(category, { target: { value: "sop" } });
    fireEvent.change(category, { target: { value: "general" } });
    expect(await screen.findByText("General handbook")).toBeInTheDocument();

    await act(async () => { finishSop(json({ documents: [doc("d-sop", "Old SOP")] })); });
    expect(screen.getByText("General handbook")).toBeInTheDocument();
    expect(screen.queryByText("Old SOP")).not.toBeInTheDocument();
  });

  it("a failed document read says so instead of No documents yet, and Retry reads them again", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (String(url).includes("/technicians")) return json({ technicians: [TECH] });
      return fail
        ? json({ error: "Synthetic document outage" }, 503)
        : json({ documents: [] });
    }));
    render(
      <MemoryRouter initialEntries={["/admin/timetracking?tab=documents"]}>
        <TimeTrackingPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Could not load documents.")).toBeInTheDocument();
    expect(screen.queryByText("No documents yet")).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No documents yet")).toBeInTheDocument();
    expect(screen.queryByText("Could not load documents.")).not.toBeInTheDocument();
  });
});

it("a failed entries read says so instead of No entries found, and Retry reads them again", async () => {
  let fail = true;
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    if (!String(url).includes("/entries")) return json({ allTechs: [TECH] });
    return fail ? json({ error: "Synthetic outage" }, 503) : json({ entries: [], total: 0 });
  }));
  render(<EntriesTab showToast={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the entries.");
  expect(screen.queryByText("No entries found")).not.toBeInTheDocument();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No entries found")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("a section opens at its top, not where the one before it was scrolled to", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ entries: [], total: 0, allTechs: [], technicians: [TECH] })));
  const scrollTo = vi.fn();
  const { container } = render(
    <main id="admin-main">
      <MemoryRouter initialEntries={["/admin/timetracking?tab=team"]}><TimeTrackingPage /></MemoryRouter>
    </main>,
  );
  container.querySelector("#admin-main").scrollTo = scrollTo;
  await screen.findByText("Field Tech");
  expect(scrollTo).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Documents" }));
  await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" }));
});
