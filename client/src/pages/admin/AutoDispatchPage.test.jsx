// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
import { adminFetch } from "../../utils/admin-fetch";
import AutoDispatchPage from "./AutoDispatchPage";

const config = { mode: "apply", applyAllowed: true, lockWindowDays: 14, lookaheadDays: 90, maxChangesPerRun: 100, routeTiersEnabled: true };
const run = { id: "run-1", mode: "apply", status: "running", started_at: "2026-09-05T08:10:00Z", total_evaluated: 1, total_changed: 1, total_recommended: 0, total_skipped: 0, total_failed: 0, config_snapshot: config };
const decision = { id: "decision-1", scheduled_service_id: "visit-1", current_visit_id: "visit-1", current_scheduled_date: "2026-09-24", customer_id: "customer-1", customer_first_name: "Sample", customer_last_name: "Customer", service_type: "Pest control", action: "changed", reason_description: "Original decision", old_scheduled_date: "2026-09-20", new_scheduled_date: "2026-09-21", auto_dispatch_locked: false, auto_dispatch_excluded: false };
let detail;
let automation;
function Probe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output data-testid="url">{location.search}</output><button onClick={() => navigate("?tab=dispatch&run=run-2")}>Other run</button></>;
}
function mount(entry = "/admin/agents?tab=dispatch&run=run-1&source=alert") {
  return render(<MemoryRouter initialEntries={[entry]}><AutoDispatchPage /><Probe /></MemoryRouter>);
}
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
beforeEach(() => {
  detail = { run: { ...run }, logs: [{ ...decision }] };
  automation = { scheduledEnabled: true, config };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path) => {
    if (path.includes("runs?")) return { runs: [detail.run], automation };
    return structuredClone(detail);
  });
});
afterEach(cleanup);

it("opens a requested run and links the named appointment to its CURRENT date", async () => {
  mount();
  expect(await screen.findByText("Original decision")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Sample Customer" })).toHaveAttribute("href", "/admin/customers?customerId=customer-1");
  expect(screen.getByRole("link", { name: /Open appointment/ })).toHaveAttribute("href", "/admin/dispatch?tab=schedule&date=2026-09-24&appointment=visit-1");
  fireEvent.click(screen.getByText("Current policy"));
  expect(screen.getAllByText(/evaluates visits from 7 days out/)[0]).toBeVisible();
});

it("words the policy by the guard mode in force", async () => {
  automation = { scheduledEnabled: true, config: { ...config, routeTiersEnabled: false, flexTierEnabled: true, guardMode: "flex", flexFreezeHours: 25, flexWideRadiusDays: 7, dayOnlyPromise: true } };
  mount();
  await screen.findByText("Original decision");
  const flex = screen.getAllByText(/^Flexible rule: checks plan visits from tomorrow\. A visit is frozen 25 hours before it, once its 24-hour reminder is sent, or once the customer was told its day or time\. A move to another day lands at least 5 days out, within 5 days of the visit's date\. A visit that repeats every 8 weeks or less often \(bimonthly, quarterly, longer\) may move up to 7 days, when the nearest other visit of its series is 56 days away or more\.$/);
  expect(flex.length).toBeGreaterThan(0);
  expect(screen.queryByText(/more than 14 days out/)).not.toBeInTheDocument();
  cleanup();
  // A run saved with the 2-month band (owner 2026-11-24: "make it 6 for bi monthly").
  automation = { scheduledEnabled: true, config: { ...config, routeTiersEnabled: false, flexTierEnabled: true, guardMode: "flex", flexFreezeHours: 25, flexWideRadiusDays: 7, flexBimonthlyRadiusDays: 6, dayOnlyPromise: true } };
  detail = { run: { ...run, config_snapshot: automation.config }, logs: [{ ...decision }] };
  mount();
  await screen.findByText("Original decision");
  expect(screen.getAllByText(/A bimonthly visit may move up to 6 days, and a visit that repeats every 12 weeks or less often \(quarterly, longer\) up to 7 days, when the nearest other visit of its series is 56 days away or more\.$/).length).toBeGreaterThan(0);
  cleanup();
  // A run saved with each plan's own range (owner 2026-12-31).
  automation = { scheduledEnabled: true, config: { ...config, routeTiersEnabled: false, flexTierEnabled: true, guardMode: "flex", flexFreezeHours: 25, flexMoveDaysByPlan: { 28: 8, 42: 7, 56: 11, 84: 14 } } };
  detail = { run: { ...run, config_snapshot: automation.config }, logs: [{ ...decision }] };
  mount();
  await screen.findByText("Original decision");
  expect(screen.getAllByText(/lands at least 5 days out\. A monthly visit may move up to 8 days, a 6-week lawn visit 7, a bimonthly visit 11, and a quarterly or longer visit 14\. Any other visit may move up to 5\. Visits of one plan keep a set gap between them\.$/).length).toBeGreaterThan(0);
  cleanup();
  automation = { scheduledEnabled: true, config: { ...config, routeTiersEnabled: false, guardMode: "legacy" } };
  detail = { run: { ...run, config_snapshot: automation.config }, logs: [{ ...decision }] };
  mount();
  await screen.findByText("Original decision");
  expect(screen.getAllByText("Evaluates visits more than 14 days out.").length).toBeGreaterThan(0);
  expect(screen.queryByText(/Flexible rule/)).not.toBeInTheDocument();
});

it("states each flex run's own recorded rule: no day-only freeze when that gate was off, and no 7-day line on an older run", async () => {
  automation = { scheduledEnabled: true, config: { ...config, routeTiersEnabled: false, flexTierEnabled: true, guardMode: "flex", flexFreezeHours: 25, flexWideRadiusDays: 7, dayOnlyPromise: false } };
  const older = { ...config, routeTiersEnabled: false, flexTierEnabled: true, guardMode: "flex" };
  detail = { run: { ...run, config_snapshot: older }, logs: [{ ...decision }] };
  mount();
  await screen.findByText("Original decision");
  expect(screen.getAllByText(/once the customer was told its time\. A move/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/its day or time/)).not.toBeInTheDocument();
  expect(screen.getAllByText(/^Flexible rule: checks plan visits from tomorrow\. A visit is frozen close to its date, or once its reminder is sent\. A move to another day lands at least 5 days out, within 5 days of the visit's date\.$/).length).toBeGreaterThan(0);
});

it("refreshes selected decisions as well as the list when the page regains focus", async () => {
  mount();
  await screen.findByText("Original decision");
  await screen.findByRole("button", { name: /running.*Apply/ });
  detail = { run: { ...run, status: "completed" }, logs: [{ ...decision, reason_description: "Final decision" }] };
  fireEvent(window, new Event("focus"));
  expect(await screen.findByText("Final decision")).toBeInTheDocument();
  expect(screen.queryByText("Original decision")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
});

it("shows a retryable detail error instead of claiming there are no decisions", async () => {
  adminFetch.mockImplementation(async (path) => {
    if (path.includes("runs?")) return { runs: [run], automation };
    throw new Error("Decision service unavailable");
  });
  mount();
  expect(await screen.findByRole("alert")).toHaveTextContent("Decision service unavailable");
  expect(screen.queryByText(/No decision rows/)).not.toBeInTheDocument();
  adminFetch.mockImplementation(async (path) => path.includes("runs?") ? { runs: [run], automation } : detail);
  fireEvent.click(screen.getByRole("button", { name: "Retry decisions" }));
  expect(await screen.findByText("Original decision")).toBeInTheDocument();
});

it("shows the fatal run error even if no decision rows exist", async () => {
  detail = { run: { ...run, status: "failed", error_message: "Capability read failed" }, logs: [] };
  mount();
  expect(await screen.findByRole("alert")).toHaveTextContent("Capability read failed");
  expect(screen.getByText(/No decision rows were recorded/)).toBeInTheDocument();
});

it("selects a failed manual run and surfaces its unsuccessful outcome", async () => {
  const get = adminFetch.getMockImplementation();
  adminFetch.mockImplementation(async (path, options) => options?.method === "POST"
    ? { ok: false, status: "failed", runId: "run-failed" } : get(path));
  mount();
  await screen.findByText("Original decision");
  fireEvent.click(screen.getByRole("button", { name: "Run dry-run" }));
  await waitFor(() => expect(screen.getByTestId("url")).toHaveTextContent("run=run-failed"));
  expect(screen.getByTestId("url")).toHaveTextContent("source=alert");
  expect(screen.getByRole("alert")).toHaveTextContent("Dry-run failed");
  expect(adminFetch).toHaveBeenCalledWith("/admin/auto-dispatch/run", { method: "POST", body: '{"mode":"dry_run"}' });
});

it("ignores a late detail response from the previously selected run", async () => {
  const slow = deferred();
  const get = adminFetch.getMockImplementation();
  adminFetch.mockImplementation((path) => path.endsWith("/run-1") ? slow.promise : get(path));
  mount();
  detail = { run: { ...run, id: "run-2" }, logs: [{ ...decision, reason_description: "Second run decision" }] };
  fireEvent.click(screen.getByRole("button", { name: "Other run" }));
  await screen.findByText("Second run decision");
  await act(async () => slow.resolve({ run, logs: [decision] }));
  expect(screen.queryByText("Original decision")).not.toBeInTheDocument();
});

it("updates visit protection through the existing endpoint and reloads authoritative state", async () => {
  const get = adminFetch.getMockImplementation();
  adminFetch.mockImplementation(async (path, options) => {
    if (options?.method === "PATCH") {
      detail.logs[0].auto_dispatch_locked = true;
      return { ok: true };
    }
    return get(path);
  });
  mount();
  await screen.findByText("Original decision");
  fireEvent.click(screen.getByText("Decision details and visit controls"));
  fireEvent.click(screen.getByRole("switch", { name: "Lock this visit from automation" }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith("/admin/auto-dispatch/services/visit-1/lock", { method: "PATCH", body: '{"locked":true}' }));
  await screen.findByText("Original decision");
  fireEvent.click(screen.getByText("Decision details and visit controls"));
  expect(screen.getByRole("switch", { name: "Lock this visit from automation" })).toBeChecked();
});

it("does not let a stale poll overwrite a visit protection update", async () => {
  const stale = deferred();
  let detailReads = 0;
  adminFetch.mockImplementation(async (path, options) => {
    if (path.includes("runs?")) return { runs: [detail.run], automation };
    if (options?.method === "PATCH") {
      detail.logs[0].auto_dispatch_locked = true;
      return { ok: true };
    }
    detailReads += 1;
    if (detailReads === 2) return stale.promise;
    return structuredClone(detail);
  });
  mount();
  await screen.findByText("Original decision");
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(detailReads).toBe(2));
  fireEvent.click(screen.getByText("Decision details and visit controls"));
  fireEvent.click(screen.getByRole("switch", { name: "Lock this visit from automation" }));
  await waitFor(() => expect(screen.getByRole("switch", { name: "Lock this visit from automation" })).toBeChecked());
  await act(async () => stale.resolve({ run, logs: [{ ...decision, auto_dispatch_locked: false }] }));
  expect(screen.getByRole("switch", { name: "Lock this visit from automation" })).toBeChecked();
});

it("refreshes the currently selected run when a protection update from the prior run resolves", async () => {
  const patch = deferred();
  const secondRun = { ...run, id: "run-2", status: "completed" };
  const secondDetail = {
    run: secondRun,
    logs: [{ ...decision, id: "decision-2", reason_description: "Second run decision" }],
  };
  let firstRunReads = 0;
  let secondRunReads = 0;
  adminFetch.mockImplementation((path, options) => {
    if (options?.method === "PATCH") return patch.promise;
    if (path.includes("runs?")) return Promise.resolve({ runs: [run, secondRun], automation });
    if (path.endsWith("/run-2")) {
      secondRunReads += 1;
      return Promise.resolve(structuredClone(secondDetail));
    }
    firstRunReads += 1;
    return Promise.resolve(structuredClone(detail));
  });

  mount();
  await screen.findByText("Original decision");
  fireEvent.click(screen.getByText("Decision details and visit controls"));
  fireEvent.click(screen.getByRole("switch", { name: "Lock this visit from automation" }));
  await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
    "/admin/auto-dispatch/services/visit-1/lock",
    { method: "PATCH", body: '{"locked":true}' },
  ));

  fireEvent.click(screen.getByRole("button", { name: "Other run" }));
  expect(await screen.findByText("Second run decision")).toBeInTheDocument();

  await act(async () => patch.resolve({ ok: true }));
  await waitFor(() => expect(secondRunReads).toBeGreaterThanOrEqual(2));
  expect(screen.getByText("Second run decision")).toBeInTheDocument();
  expect(screen.queryByText("Original decision")).not.toBeInTheDocument();
  expect(firstRunReads).toBe(1);
});

it("does not infer current operation from an old apply run when status cannot load", async () => {
  automation = null;
  mount();
  expect(await screen.findByText("Current operating status unavailable.")).toBeInTheDocument();
});


it("keeps the runs panel stable while a background refresh is pending", async () => {
  mount();
  await screen.findByText("Original decision");
  const slow = deferred();
  const get = adminFetch.getMockImplementation();
  adminFetch.mockImplementation((path) => path.includes("runs?") ? slow.promise : get(path));
  fireEvent(window, new Event("focus"));
  expect(screen.queryByText("Loading runs…")).not.toBeInTheDocument();
  expect(screen.getByText("Original decision")).toBeInTheDocument();
  await act(async () => slow.resolve({ runs: [{ ...run, status: "completed" }], automation }));
  expect(screen.queryByText("Loading runs…")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /completed.*Apply/ })).toBeInTheDocument();
});

it("shows what a no-slot search saw: its window and each searched day's open starts (audit 2026-10-22, finding 6)", async () => {
  detail = { run, logs: [{
    ...decision, action: "no_change", reason_code: "NO_VALID_SLOT", reason_description: "No valid candidate slot found",
    constraints_checked: { search: { date_from: "2026-11-03", date_to: "2026-11-06", open_starts_by_date: { "2026-11-03": 0, "2026-11-04": 2 } } },
  }] };
  mount();
  await screen.findByText("No valid candidate slot found");
  fireEvent.click(screen.getByText("Decision details and visit controls"));
  expect(screen.getByText("Days searched")).toBeInTheDocument();
  expect(screen.getByText("Tue, Nov 3 – Fri, Nov 6")).toBeInTheDocument();
  expect(screen.getByText("Tue, Nov 3: 0 · Wed, Nov 4: 2")).toBeInTheDocument();
});

it("a search with no open working day in its window says so", async () => {
  detail = { run, logs: [{
    ...decision, action: "no_change", reason_code: "NO_VALID_SLOT", reason_description: "No valid candidate slot found",
    constraints_checked: { search: { date_from: "2026-11-26", date_to: "2026-11-26", open_starts_by_date: {} } },
  }] };
  mount();
  await screen.findByText("No valid candidate slot found");
  fireEvent.click(screen.getByText("Decision details and visit controls"));
  expect(screen.getByText("No open working day in the window")).toBeInTheDocument();
});

it("opens with five runs plus the linked one, and shows the rest on request", async () => {
  const runs = Array.from({ length: 9 }, (_, i) => ({ ...run, id: `run-${9 - i}`, status: "completed" }));
  adminFetch.mockImplementation(async (path) => path.includes("runs?") ? { runs, automation } : structuredClone(detail));
  mount();
  await screen.findByText("Original decision");
  expect(await screen.findAllByRole("button", { name: /evaluated/ })).toHaveLength(6);
  expect(screen.getByRole("button", { name: /evaluated/, pressed: true })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show all 9 runs" }));
  expect(screen.getAllByRole("button", { name: /evaluated/ })).toHaveLength(9);
});

it("searches the loaded decisions without a request, and a hidden row keeps its failed save", async () => {
  detail.logs.push({ ...decision, id: "decision-2", current_visit_id: "visit-2", customer_first_name: "Other", reason_description: "Second decision" });
  const get = adminFetch.getMockImplementation();
  adminFetch.mockImplementation(async (path, options) => {
    if (options?.method === "PATCH") throw new Error("Lock not saved");
    return get(path);
  });
  mount();
  await screen.findByText("Second decision");
  fireEvent.click(screen.getAllByText("Decision details and visit controls")[1]);
  fireEvent.click(screen.getAllByRole("switch", { name: "Exclude this visit until re-included" }).at(-1));
  expect(await screen.findByText("Lock not saved")).toBeVisible();
  expect(adminFetch).toHaveBeenCalledWith("/admin/auto-dispatch/services/visit-2/exclusion", { method: "PATCH", body: '{"excluded":true}' });
  const requests = adminFetch.mock.calls.length;

  const search = screen.getByRole("searchbox", { name: "Search decisions" });
  fireEvent.change(search, { target: { value: "sample pest" } });
  expect(screen.getByText("Original decision")).toBeVisible();
  expect(screen.getByText("Second decision")).not.toBeVisible();
  fireEvent.change(search, { target: { value: "zzz" } });
  expect(screen.getByText("No decisions match your search.")).toBeVisible();
  fireEvent.change(search, { target: { value: "" } });
  expect(screen.getByText("Lock not saved")).toBeVisible();
  expect(adminFetch.mock.calls).toHaveLength(requests);
});
