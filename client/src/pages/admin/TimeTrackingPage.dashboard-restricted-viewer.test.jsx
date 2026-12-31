// @vitest-environment jsdom
//
// codex round-1 P2 on PR #4673: admin-timetracking.js GET / drops job_count,
// total_job_minutes, revenue_generated and utilization_pct entirely for a
// technician (non-admin) caller, but this page's reduces defaulted each
// missing field to 0 and rendered it as a real metric ("$0 revenue",
// "0% utilization" for a coworker) instead of hiding it. The server now
// tags its response with `viewerRole`; this page hides the affected
// tiles/columns when it reads back "technician".
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { DashboardTab } from "./staff/DashboardTab";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(() => {
  _resetAdminReadCacheForTests();
  cleanup();
  vi.unstubAllGlobals();
});

const BASE_RESPONSE = {
  activeShifts: [],
  todaySummaries: [
    { technician_id: "tech-1", tech_name: "Field Tech", work_date: "2026-09-23", total_shift_minutes: 480 },
  ],
  weekDailies: [
    { technician_id: "tech-1", tech_name: "Field Tech", work_date: "2026-09-23", total_shift_minutes: 480 },
  ],
  allTechs: [{ id: "tech-1", name: "Field Tech", role: "technician" }],
  today: "2026-09-23",
  weekStart: "2026-09-22",
};

// Each tech, Today and This week is a named region; a number reads from its label.
const region = (name) => screen.findByRole("region", { name });
const stat = (scope, label) => within(scope).getByText(label, { selector: "dt" }).nextElementSibling.textContent;

const CHARTS = {
  unit: "month",
  techs: [{ id: "tech-1", name: "Field Tech", hours: 120, revenue: 12000 }],
  buckets: [{ start: "2026-08-01", end: "2026-08-31", paidHours: 100, jobHours: 62 }, { start: "2026-09-01", end: "2026-09-30", paidHours: 20, jobHours: 14.2 }],
};
const renderTab = (showToast = () => {}) => render(<MemoryRouter><DashboardTab showToast={showToast} /></MemoryRouter>);

function stubFetch(response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => new Response(JSON.stringify(String(url).includes("/charts") ? CHARTS : response), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })),
  );
}

it("hides labor cost, revenue, jobs and utilization (and the per-tech jobs, revenue and utilization) for a technician (restricted) viewer", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({ ...BASE_RESPONSE, viewerRole: "technician" });
  renderTab();

  // Today's team totals: revenue, jobs and utilization derive from fields the server never sent this
  // viewer, and labor cost implies a coworker wage.
  const today = await region("Today");
  expect(stat(today, "Hours")).toBe("8.0h");
  for (const label of ["Labor cost", "Revenue", "Jobs", "Utilization"]) {
    expect(within(today).queryByText(label)).not.toBeInTheDocument();
  }
  // The tech's card keeps only hours.
  const card = await region("Field Tech");
  expect(stat(card, "Hours")).toBe("8.0h");
  for (const label of ["Jobs", "Revenue", "Utilization"]) {
    expect(within(card).queryByText(label)).not.toBeInTheDocument();
  }
  // This week drops revenue, and the office's charts are not even asked for.
  expect(within(await region("This week")).queryByText(/revenue/)).not.toBeInTheDocument();
  expect(fetch.mock.calls.some(([url]) => String(url).includes("/charts"))).toBe(false);
});

it("codex round-3 P2: shows the current job's service_type for a restricted viewer, whose currentJob has no customer name", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "technician",
    activeShifts: [
      { id: "shift-1", technician_id: "tech-1", tech_name: "Field Tech", clock_in: new Date().toISOString(), onBreak: false, currentJob: { service_type: "Quarterly Pest Control" } },
    ],
  });
  renderTab();

  const card = await region("Field Tech");
  expect(within(card).getByText("Clocked in")).toBeInTheDocument();
  expect(within(card).getByText(/^On a job: Quarterly Pest Control · /)).toBeInTheDocument();
});

it("names the customer of the current job for an office viewer", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "admin",
    activeShifts: [
      { id: "shift-1", technician_id: "tech-1", tech_name: "Field Tech", clock_in: new Date().toISOString(), onBreak: false, currentJob: { first_name: "Sample", last_name: "Customer", service_type: "Quarterly Pest Control" } },
    ],
  });
  renderTab();

  expect(within(await region("Field Tech")).getByText(/^On a job: Sample Customer · /)).toBeInTheDocument();
});

it("codex round-3 P2: shows a restricted viewer their own hours by day and no overtime", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "technician",
    weekDailies: [{ ...BASE_RESPONSE.weekDailies[0], overtime_minutes: 120 }],
  });
  renderTab();

  const week = await region("This week");
  expect(within(week).getByText("You worked 8 hours this week")).toBeInTheDocument();
  expect(within(week).queryByText(/overtime/)).not.toBeInTheDocument();
  expect(within(week).getByRole("button", { name: /8 hours/ })).toBeInTheDocument();
});

it("control: an admin viewer still sees the labor cost", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({ ...BASE_RESPONSE, viewerRole: "admin" });
  renderTab();

  expect(within(await region("Today")).getByText("Labor cost")).toBeInTheDocument();
});

it("control: an admin viewer sees the week's revenue and overtime, and the two charts of the office", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "admin",
    weekDailies: [{ ...BASE_RESPONSE.weekDailies[0], overtime_minutes: 120 }],
  });
  renderTab();

  const week = await region("This week");
  expect(within(week).getByText("The team worked 8 hours this week")).toBeInTheDocument();
  expect(within(week).getByText(/revenue, 2 hours of overtime$/)).toBeInTheDocument();
  expect(await screen.findByText("Each paid hour brings in $100")).toBeInTheDocument();
  expect(screen.getByText("71% of paid time is on jobs, up from 62%")).toBeInTheDocument();
});

it("team overtime is each technician's own overtime, never one 40-hour line across the team", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  const day = (techId, date, minutes, ot) => ({
    technician_id: techId,
    tech_name: techId,
    work_date: date,
    total_shift_minutes: minutes,
    overtime_minutes: ot,
    unpaid_meal_minutes: 0,
  });
  // Two technicians at 30 h each: 60 h for the team, no one past 40 h.
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "admin",
    weekDailies: ["tech-1", "tech-2"].flatMap((id) =>
      ["2026-09-22", "2026-09-23", "2026-09-24"].map((date) => day(id, date, 600, 0))),
  });
  const { unmount } = renderTab();
  const week = await region("This week");
  expect(within(week).getByText("The team worked 60 hours this week")).toBeInTheDocument();
  expect(within(week).getByText(/, 0 hours of overtime$/)).toBeInTheDocument();
  unmount();

  // One technician at 45 h: the 5 h the server put on the last day is the OT.
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "admin",
    weekDailies: [
      day("tech-1", "2026-09-22", 900, 0),
      day("tech-1", "2026-09-23", 900, 0),
      day("tech-1", "2026-09-24", 900, 300),
    ],
  });
  renderTab();
  expect(within(await region("This week")).getByText(/, 5 hours of overtime$/)).toBeInTheDocument();
});

it("control: an admin viewer still sees every number (revenue, jobs and utilization included)", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "admin",
    todaySummaries: [{ ...BASE_RESPONSE.todaySummaries[0], job_count: 3, revenue_generated: 450, total_job_minutes: 240 }],
  });
  renderTab();

  const today = await region("Today");
  expect(stat(today, "Jobs")).toBe("3");
  expect(stat(today, "Revenue")).toMatch(/^\$450/);
  // 240 job minutes in a 480-minute shift: below the 70% mark, in the warning colour.
  expect(stat(today, "Utilization")).toBe("50.0%");
  expect(within(today).getByText("50.0%")).toHaveClass("text-warn-fg");
  const card = await region("Field Tech");
  expect(stat(card, "Jobs")).toBe("3");
  expect(stat(card, "Utilization")).toBe("50.0%");
  expect(within(card).getByText("Off")).toBeInTheDocument();
});

it("keeps the office's charts in a week nobody has clocked in yet", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({ ...BASE_RESPONSE, viewerRole: "admin", todaySummaries: [], weekDailies: [] });
  renderTab();
  expect(await screen.findByText("No one has clocked in this week.")).toBeInTheDocument();
  expect(await screen.findByText("Each paid hour brings in $100")).toBeInTheDocument();
});

it("says plainly when the dashboard could not load, with a Retry", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500, headers: { "Content-Type": "application/json" } })));
  const showToast = vi.fn();
  renderTab(showToast);

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Could not load the dashboard.");
  expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
  // Said once, on the page, with no second message over it.
  expect(showToast).not.toHaveBeenCalled();
});
