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
import { DashboardTab } from "./staff/DashboardTab";

afterEach(() => {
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

function stubFetch(response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(response), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })),
  );
}

it("hides labor cost, revenue, jobs and utilization (and the per-tech jobs, revenue and utilization) for a technician (restricted) viewer", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({ ...BASE_RESPONSE, viewerRole: "technician" });
  render(<DashboardTab showToast={() => {}} />);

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
  // This week drops revenue.
  expect(within(await region("This week")).queryByText("Revenue")).not.toBeInTheDocument();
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
  render(<DashboardTab showToast={() => {}} />);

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
  render(<DashboardTab showToast={() => {}} />);

  expect(within(await region("Field Tech")).getByText(/^On a job: Sample Customer · /)).toBeInTheDocument();
});

it("codex round-3 P2: hides the overtime number, the chart key and the chart's overtime split for a restricted viewer", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "technician",
    weekDailies: [{ ...BASE_RESPONSE.weekDailies[0], overtime_minutes: 120 }],
  });
  render(<DashboardTab showToast={() => {}} />);

  const week = await region("This week");
  expect(within(week).queryByText("Overtime")).not.toBeInTheDocument();
  // No Regular/Overtime key either: this viewer's columns carry no overtime split.
  expect(within(week).queryByText("Regular")).not.toBeInTheDocument();
  expect(week.querySelector('[data-series="overtime"]')).toBeNull();
  expect(within(week).getByRole("img", { name: /^Paid hours by day: Mon 0\.0h, Tue 8\.0h, Wed 0\.0h/ })).toBeInTheDocument();
});

it("control: an admin viewer still sees the labor cost", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({ ...BASE_RESPONSE, viewerRole: "admin" });
  render(<DashboardTab showToast={() => {}} />);

  expect(within(await region("Today")).getByText("Labor cost")).toBeInTheDocument();
});

it("control: an admin viewer sees the overtime number, the chart key and the overtime split", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "admin",
    weekDailies: [{ ...BASE_RESPONSE.weekDailies[0], overtime_minutes: 120 }],
  });
  render(<DashboardTab showToast={() => {}} />);

  const week = await region("This week");
  expect(stat(week, "Overtime")).toBe("2.0h");
  expect(within(week).getByText("Regular")).toBeInTheDocument();
  expect(within(week).getByText("Overtime", { selector: "li" })).toBeInTheDocument();
  expect(week.querySelector('[data-series="overtime"]')).not.toBeNull();
  expect(within(week).getByRole("img", { name: /Tue 8\.0h \(2\.0h overtime\)/ })).toBeInTheDocument();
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
  const { unmount } = render(<DashboardTab showToast={() => {}} />);
  const week = await region("This week");
  expect(stat(week, "Hours")).toBe("60.0h");
  expect(stat(week, "Overtime")).toBe("0.0h");
  // One series: no chart key.
  expect(within(week).queryByText("Regular")).not.toBeInTheDocument();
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
  render(<DashboardTab showToast={() => {}} />);
  expect(stat(await region("This week"), "Overtime")).toBe("5.0h");
});

it("control: an admin viewer still sees every number (revenue, jobs and utilization included)", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  stubFetch({
    ...BASE_RESPONSE,
    viewerRole: "admin",
    todaySummaries: [{ ...BASE_RESPONSE.todaySummaries[0], job_count: 3, revenue_generated: 450, total_job_minutes: 240, utilization_pct: 62 }],
  });
  render(<DashboardTab showToast={() => {}} />);

  const today = await region("Today");
  expect(stat(today, "Jobs")).toBe("3");
  expect(stat(today, "Revenue")).toMatch(/^\$450/);
  // 240 job minutes in a 480-minute shift: below the 70% mark, in the warning colour.
  expect(stat(today, "Utilization")).toBe("50.0%");
  expect(within(today).getByText("50.0%")).toHaveClass("text-warn-fg");
  const card = await region("Field Tech");
  expect(stat(card, "Jobs")).toBe("3");
  expect(stat(card, "Utilization")).toBe("62.0%");
  expect(within(card).getByText("Off")).toBeInTheDocument();
});

it("says plainly when the dashboard could not load, with a Retry", async () => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500, headers: { "Content-Type": "application/json" } })));
  const showToast = vi.fn();
  render(<DashboardTab showToast={showToast} />);

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Could not load the dashboard.");
  expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
  expect(showToast).toHaveBeenCalledWith("Failed to load dashboard");
});
