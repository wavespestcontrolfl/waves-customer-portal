// @vitest-environment jsdom
// Communications Templates + CSR Coach: a failed load or action says so
// instead of rendering zeros, an empty queue or an unchanged switch.
// Synthetic data only; fetch is stubbed, nothing is sent anywhere.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CSRCoachTabV2, SmsTemplatesTabV2 } from "./CommunicationsTabsV2";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

beforeEach(_resetAdminReadCacheForTests);

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const pathOf = (url) => new URL(String(url), "http://localhost").pathname;

function stubFetch(handler) {
  const calls = [];
  global.fetch = vi.fn((url, options = {}) => {
    const entry = { path: pathOf(url), method: options.method || "GET", body: options.body };
    calls.push(entry);
    return Promise.resolve(handler(entry));
  });
  return calls;
}

const countCalls = (calls, path, method = "GET") =>
  calls.filter((c) => c.path === path && c.method === method).length;

beforeEach(() => {
  localStorage.setItem("waves_admin_token", "synthetic-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  vi.restoreAllMocks();
});

const open = async (name) => fireEvent.click(await screen.findByRole("button", { name: `Open ${name}` }));

const template = {
  id: 7,
  template_key: "synthetic_reminder",
  name: "Synthetic reminder",
  category: "reminders",
  body: "Hello {first_name}",
  is_active: true,
  can_delete: false,
};

describe("SMS templates load failures", () => {
  it("shows an error with retry instead of a zero count, then lists templates on retry", async () => {
    let listUp = false;
    const calls = stubFetch(({ path }) => {
      if (path === "/api/admin/sms-templates") {
        return listUp ? json({ templates: [template] }) : json({ error: "synthetic outage" }, 503);
      }
      return json({ issues: [] });
    });

    render(<SmsTemplatesTabV2 />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("SMS templates could not load");
    expect(screen.queryByText("SMS Templates")).not.toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();

    listUp = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Synthetic reminder")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(countCalls(calls, "/api/admin/sms-templates")).toBe(2);
  });

  it("keeps known templates when a retry fails again", async () => {
    let attempt = 0;
    stubFetch(({ path }) => {
      if (path === "/api/admin/sms-templates") {
        attempt += 1;
        if (attempt === 1) return json({ error: "down" }, 503);
        if (attempt === 2) return json({ templates: [template] });
        return json({ error: "down again" }, 503);
      }
      return json({ issues: [] });
    });

    render(<SmsTemplatesTabV2 />);
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Synthetic reminder");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the server error and leaves the switch alone when a toggle fails", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = stubFetch(({ path, method }) => {
      if (path === "/api/admin/sms-templates" && method === "GET") return json({ templates: [template] });
      if (path === "/api/admin/sms-templates/7" && method === "PUT") {
        return gate.then(() => json({ error: "Template is locked" }, 409));
      }
      return json({ issues: [] });
    });

    render(<SmsTemplatesTabV2 />);
    const toggle = await screen.findByRole("switch", { name: "Disable Synthetic reminder" });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
    expect(countCalls(calls, "/api/admin/sms-templates/7", "PUT")).toBe(1);

    await act(async () => { release(); });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not update Synthetic reminder: Template is locked");
    expect(toggle).toBeEnabled();
    expect(toggle).toBeChecked();
  });

  it("says issues are unavailable when the issues read fails", async () => {
    stubFetch(({ path }) => {
      if (path === "/api/admin/sms-templates") return json({ templates: [template] });
      return json({ error: "issues down" }, 500);
    });

    render(<SmsTemplatesTabV2 />);
    await screen.findByText("Synthetic reminder");
    expect(await screen.findByRole("alert")).toHaveTextContent("Text template problems could not load");
  });

  it("shows a variants error and retries when the template is opened again", async () => {
    let variantsUp = false;
    const calls = stubFetch(({ path }) => {
      if (path === "/api/admin/sms-templates") return json({ templates: [template] });
      if (path === "/api/admin/sms-templates/synthetic_reminder/variants") {
        return variantsUp
          ? json({ variants: [{ id: 1, variant_key: "b", name: "Variant B", body: "B body", status: "active", weight: 1 }] })
          : json({ error: "variants down" }, 500);
      }
      return json({ issues: [] });
    });

    render(<SmsTemplatesTabV2 />);
    await open("Synthetic reminder");
    expect(await screen.findByText(/Variants could not load: variants down/)).toBeInTheDocument();
    expect(screen.queryByText(/No active SMS variants/)).not.toBeInTheDocument();

    // Open it again: the failure was not cached as an empty list.
    variantsUp = true;
    await open("Synthetic reminder");
    expect(await screen.findByText("Variant B")).toBeInTheDocument();
    expect(screen.queryByText(/Variants could not load/)).not.toBeInTheDocument();
    expect(countCalls(calls, "/api/admin/sms-templates/synthetic_reminder/variants")).toBe(2);
  });

  it("after a failed variants load, a variant added meanwhile does not stop Try again from loading the full list", async () => {
    let variantsUp = false;
    const variantB = { id: 1, variant_key: "b", name: "Variant B", body: "B body", status: "active", weight: 1 };
    const variantC = { id: 2, variant_key: "c", name: "Variant C", body: "C body", status: "active", weight: 1 };
    const calls = stubFetch(({ path, method }) => {
      if (path === "/api/admin/sms-templates") return json({ templates: [template] });
      if (path === "/api/admin/sms-templates/synthetic_reminder/variants" && method === "POST") return json({ variant: variantC });
      if (path === "/api/admin/sms-templates/synthetic_reminder/variants") {
        return variantsUp ? json({ variants: [variantB, variantC] }) : json({ error: "variants down" }, 500);
      }
      return json({ issues: [] });
    });

    render(<SmsTemplatesTabV2 />);
    await open("Synthetic reminder");
    await screen.findByText(/Variants could not load: variants down/);

    // Add Variant succeeds while the list is still unknown.
    fireEvent.click(screen.getByRole("button", { name: "Add Variant" }));
    fireEvent.change(screen.getByPlaceholderText("variant_key"), { target: { value: "c" } });
    fireEvent.change(screen.getByPlaceholderText("Variant body"), { target: { value: "C body" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Variant" }));
    await waitFor(() => expect(countCalls(calls, "/api/admin/sms-templates/synthetic_reminder/variants", "POST")).toBe(1));
    // The partial list stays behind the error: it is not the full list.
    expect(screen.getByText(/Variants could not load/)).toBeInTheDocument();

    variantsUp = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Variant B")).toBeInTheDocument();
    expect(screen.getByText("Variant C")).toBeInTheDocument();
    expect(screen.queryByText(/Variants could not load/)).not.toBeInTheDocument();
    expect(countCalls(calls, "/api/admin/sms-templates/synthetic_reminder/variants")).toBe(2);
  });
});

const futureIso = new Date(Date.now() + 86400000).toISOString();
const pastIso = new Date(Date.now() - 86400000).toISOString();
const taskRow = (id, extra = {}) => ({
  id,
  status: "pending",
  deadline: futureIso,
  assigned_to: "Synthetic CSR",
  task_type: "call_back",
  recommended_action: `Action ${id}`,
  first_name: `First${id}`,
  last_name: `Last${id}`,
  ...extra,
});

const coachBodies = {
  "/api/admin/csr/overview": { csrStats: [], teamTotals: { calls: 4, bookingRate: 50, avgScore: 10 } },
  "/api/admin/csr/weekly-recommendation": { recommendation: "Synthetic focus" },
  "/api/admin/csr/leaderboard": { categories: [], periodLabel: "synthetic period" },
  "/api/admin/csr/lead-quality": { lossReasons: [] },
};

function coachFetch({ tasks, failing = [], put, onTasksGet } = {}) {
  const down = new Set(failing);
  return stubFetch(({ path, method, body }) => {
    if (down.has(path)) return json({ error: "synthetic outage" }, 503);
    if (path === "/api/admin/csr/follow-up-tasks" && method === "GET") {
      return onTasksGet ? onTasksGet() : json(tasks);
    }
    if (path.startsWith("/api/admin/csr/follow-up-tasks/") && method === "PUT") return put(path, body);
    return json(coachBodies[path] || {});
  });
}

describe("CSR Coach load failures", () => {
  it("shows a tasks error with retry and no zero counts or empty-queue text", async () => {
    let tasksUp = false;
    const calls = coachFetch({
      onTasksGet: () => (tasksUp ? json({ tasks: [taskRow(1)], pending: 1, overdue: 0 }) : json({ error: "x" }, 503)),
    });

    render(<CSRCoachTabV2 />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Follow-up tasks could not load");
    expect(screen.queryByText("No pending follow-up tasks")).not.toBeInTheDocument();
    expect(screen.queryByText(/Pending:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Overdue:/)).not.toBeInTheDocument();

    tasksUp = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/Action 1/)).toBeInTheDocument();
    expect(screen.getByText(/Pending:/)).toHaveTextContent("Pending: 1");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // Only the failed section is requested again.
    expect(countCalls(calls, "/api/admin/csr/follow-up-tasks")).toBe(2);
    expect(countCalls(calls, "/api/admin/csr/overview")).toBe(1);
  });

  it("shows a notice for each other failed section instead of dropping it, and keeps loaded ones", async () => {
    coachFetch({
      tasks: { tasks: [], pending: 0, overdue: 0 },
      failing: [
        "/api/admin/csr/overview",
        "/api/admin/csr/weekly-recommendation",
        "/api/admin/csr/leaderboard",
        "/api/admin/csr/lead-quality",
      ],
    });

    render(<CSRCoachTabV2 />);
    expect(await screen.findByText("No pending follow-up tasks")).toBeInTheDocument();
    const alerts = screen.getAllByRole("alert").map((a) => a.textContent);
    expect(alerts).toHaveLength(4);
    expect(alerts.join(" ")).toMatch(/Team overview could not load/);
    expect(alerts.join(" ")).toMatch(/team focus could not load/);
    expect(alerts.join(" ")).toMatch(/Lead quality could not load/);
    expect(alerts.join(" ")).toMatch(/bonus leaderboard could not load/);
    expect(screen.queryByText("Team Overview (Last 30 Days)")).not.toBeInTheDocument();
  });
});

describe("CSR Coach task list", () => {
  // The header counts every open task; the list used to stop at 10 with no way to see the rest.
  it.each([
    [12, true],
    [10, false],
  ])("lists %i follow-up tasks with a Show all button only when more than 10", async (count, hasMore) => {
    coachFetch({
      tasks: { tasks: Array.from({ length: count }, (_, i) => taskRow(i + 1)), pending: count, overdue: 0 },
    });

    render(<CSRCoachTabV2 />);
    await screen.findByText(/Action 1\b/);
    expect(screen.getAllByRole("button", { name: "Done" })).toHaveLength(Math.min(count, 10));
    if (!hasMore) {
      expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
      expect(screen.queryByText(/Showing 10 of/)).not.toBeInTheDocument();
      return;
    }
    expect(screen.getByText("Showing 10 of 12")).toBeInTheDocument();
    expect(screen.getByText(/Pending:/)).toHaveTextContent("Pending: 12");
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(screen.getAllByRole("button", { name: "Done" })).toHaveLength(12);
    expect(screen.queryByRole("button", { name: "Load" })).not.toBeInTheDocument();
  });
});

describe("CSR Coach task actions", () => {
  it("disables the task buttons during the PUT and keeps the task with the error when it fails", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = coachFetch({
      tasks: { tasks: [taskRow(1), taskRow(2)], pending: 2, overdue: 0 },
      put: () => gate.then(() => json({ error: "Task is locked" }, 409)),
    });

    render(<CSRCoachTabV2 />);
    await screen.findByText(/Action 1/);
    const [done1, done2] = screen.getAllByRole("button", { name: "Done" });
    // Done is the only task action: the old Reassign button only set
    // in_progress and never changed who the task belongs to.
    expect(screen.queryByRole("button", { name: "Reassign" })).toBeNull();

    fireEvent.click(done1);
    await waitFor(() => expect(done1).toBeDisabled());
    expect(done2).toBeEnabled();

    await act(async () => { release(); });
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not update the task: Task is locked");
    expect(done1).toBeEnabled();
    expect(screen.getByText(/Action 1/)).toBeInTheDocument();
    expect(countCalls(calls, "/api/admin/csr/follow-up-tasks")).toBe(1);
  });

  it("applies the saved task locally when the refresh fails, keeps the server's counts with a notice, and recovers on retry", async () => {
    let refreshUp = false;
    const open = [taskRow(1), taskRow(2, { deadline: pastIso })];
    const calls = coachFetch({
      onTasksGet: (() => {
        let first = true;
        return () => {
          if (first) {
            first = false;
            return json({ tasks: open, pending: 1, overdue: 1 });
          }
          return refreshUp ? json({ tasks: [open[1]], pending: 0, overdue: 1 }) : json({ error: "x" }, 503);
        };
      })(),
      // The PUT answers the bare row, without the joined customer names.
      put: (path) => json({ task: { id: 1, status: "completed", assigned_to: "Synthetic CSR" } }),
    });

    render(<CSRCoachTabV2 />);
    await screen.findByText(/Action 1/);
    expect(screen.getByText(/Pending:/)).toHaveTextContent("Pending: 1");

    fireEvent.click(screen.getAllByRole("button", { name: "Done" })[0]);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The task list could not refresh");
    expect(calls.filter((c) => c.method === "PUT")).toEqual([
      expect.objectContaining({
        path: "/api/admin/csr/follow-up-tasks/1",
        body: JSON.stringify({ status: "completed" }),
      }),
    ]);
    expect(screen.queryByText(/Action 1/)).not.toBeInTheDocument();
    expect(screen.getByText(/Action 2/)).toBeInTheDocument();
    // The counts are not worked out in the browser: they stay the server's
    // last answer, and the notice says they may be out of date.
    expect(alert).toHaveTextContent("may be out of date");
    expect(screen.getByText(/Pending:/)).toHaveTextContent("Pending: 1");
    expect(screen.getByText(/Overdue:/)).toHaveTextContent("Overdue: 1");

    refreshUp = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText(/Pending:/)).toHaveTextContent("Pending: 0");
    expect(countCalls(calls, "/api/admin/csr/follow-up-tasks")).toBe(3);
  });
});

describe("SMS template edits and failures stay on screen", () => {
  const two = [{ ...template, id: 1, name: "Template A", body: "Text A" }, { ...template, id: 2, template_key: "second", name: "Template B", body: "Text B" }];

  it("keeps unsaved text when a second template is opened, and saves each one on its own", async () => {
    const calls = stubFetch(({ path }) => {
      if (path === "/api/admin/sms-templates") return json({ templates: two });
      if (path.endsWith("/variants")) return json({ variants: [] });
      return json({ issues: [] });
    });
    render(<SmsTemplatesTabV2 />);
    await open("Template A");
    fireEvent.change(screen.getByLabelText("Template A text"), { target: { value: "Text A, typed" } });
    await open("Template B");
    expect(screen.getByLabelText("Template B text")).toHaveValue("Text B");
    expect(screen.getByText("Not saved")).toBeInTheDocument();
    await open("Template A");
    expect(screen.getByLabelText("Template A text")).toHaveValue("Text A, typed");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByText("Not saved")).not.toBeInTheDocument());
    expect(within(screen.getByRole("button", { name: "Open Template A" })).getByText("Text A, typed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(calls.filter((c) => c.method === "PUT").map((c) => [c.path, JSON.parse(c.body)])).toEqual([["/api/admin/sms-templates/1", { body: "Text A, typed" }]]);
  });

  it("saves one variant at a time, and takes no typing that the save would lose", async () => {
    let finish;
    stubFetch(({ path, method }) => {
      if (method === "PUT") return new Promise((resolve) => { finish = () => resolve(json({ variant: { id: 1, variant_key: "b", name: "Variant B", body: "B body", status: "active", weight: 1 } })); });
      if (path === "/api/admin/sms-templates") return json({ templates: [two[0]] });
      if (path.endsWith("/variants")) return json({ variants: ["b", "c"].map((key, id) => ({ id, variant_key: key, name: `Variant ${key.toUpperCase()}`, body: `${key} body`, status: "active", weight: 1 })) });
      return json({ issues: [] });
    });
    render(<SmsTemplatesTabV2 />);
    await open("Template A");
    await screen.findByText("Variant B");
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Save Variant" })[0]);
    await waitFor(() => screen.getAllByRole("button", { name: "Save Variant" }).forEach((save) => expect(save).toBeDisabled()));
    expect(screen.getByDisplayValue("b body")).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole("button", { name: "Save Variant" })).toBeEnabled());
    expect(screen.getByDisplayValue("c body")).toBeEnabled();
  });

  it("says on the page when a template or a variant could not be deleted", async () => {
    const requests = stubFetch(({ path, method }) => {
      if (method === "DELETE") return json({ error: "Still in use" }, 409);
      if (path === "/api/admin/sms-templates") return json({ templates: [{ ...two[0], can_delete: true }] });
      if (path.endsWith("/variants")) return json({ variants: [{ id: 1, variant_key: "b", name: "Variant B", body: "B body", status: "active", weight: 1 }] });
      return json({ issues: [] });
    });
    render(<SmsTemplatesTabV2 />);
    await open("Template A");
    fireEvent.click(await screen.findByRole("button", { name: "Delete Variant B" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Cancel" }));
    });
    expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Variant B" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete variant" }));
    expect(await screen.findByText("Still in use")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete Template A" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Cancel" }));
    });
    expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Delete Template A" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete template" }));
    expect(await screen.findByText("Could not delete Template A: Still in use")).toBeInTheDocument();
  });
});

describe("SMS templates residual C06 guards", () => {
  it("survives malformed variables JSON without crashing", async () => {
    stubFetch(({ path }) => {
      if (path === "/api/admin/sms-templates") {
        return json({
          templates: [
            { ...template, id: 10, name: "Broken vars", variables: "{not-valid-json" },
            { ...template, id: 11, name: "Valid vars", variables: '["first_name"]' },
          ],
        });
      }
      return json({ issues: [] });
    });

    render(<SmsTemplatesTabV2 />);
    expect(await screen.findByText("Broken vars")).toBeInTheDocument();
    expect(screen.getByText("Valid vars")).toBeInTheDocument();
    await open("Broken vars");
    expect(screen.queryByText("{first_name}")).not.toBeInTheDocument();
    await open("Valid vars");
    expect(screen.getByText("{first_name}")).toBeInTheDocument();
  });

  it("tracks concurrent toggles per template id without a scalar race", async () => {
    let releaseA;
    let releaseB;
    const gateA = new Promise((r) => { releaseA = r; });
    const gateB = new Promise((r) => { releaseB = r; });
    stubFetch(({ path, method }) => {
      if (path === "/api/admin/sms-templates" && method === "GET") {
        return json({
          templates: [
            { ...template, id: 1, name: "Template A", is_active: true },
            { ...template, id: 2, name: "Template B", is_active: true },
          ],
        });
      }
      if (path === "/api/admin/sms-templates/1" && method === "PUT") return gateA.then(() => json({ success: true }));
      if (path === "/api/admin/sms-templates/2" && method === "PUT") return gateB.then(() => json({ success: true }));
      return json({ issues: [] });
    });

    render(<SmsTemplatesTabV2 />);
    const toggleA = await screen.findByRole("switch", { name: "Disable Template A" });
    const toggleB = screen.getByRole("switch", { name: "Disable Template B" });

    fireEvent.click(toggleA);
    fireEvent.click(toggleB);
    await waitFor(() => {
      expect(toggleA).toBeDisabled();
      expect(toggleB).toBeDisabled();
    });

    await act(async () => { releaseA(); });
    await waitFor(() => expect(toggleA).toBeEnabled());
    // B must remain disabled while its own PUT is still in flight.
    expect(toggleB).toBeDisabled();

    await act(async () => { releaseB(); });
    await waitFor(() => expect(toggleB).toBeEnabled());
  });

  it("URL-encodes templateKey and variantKey when loading and saving variants", async () => {
    const rawUrls = [];
    global.fetch = vi.fn((url, options = {}) => {
      rawUrls.push({ url: String(url), method: options.method || "GET" });
      if (String(url).endsWith("/api/admin/sms-templates")) {
        return Promise.resolve(json({
          templates: [{ ...template, id: 20, template_key: "key/with spaces", name: "Encoded Key" }],
        }));
      }
      if (String(url).includes("/variants")) {
        if (options.method === "PUT") {
          return Promise.resolve(json({
            variant: { id: 1, variant_key: "v/1?x", name: "V1", body: "Updated", status: "active", weight: 1 },
          }));
        }
        return Promise.resolve(json({
          variants: [{ id: 1, variant_key: "v/1?x", name: "V1", body: "Body", status: "active", weight: 1 }],
        }));
      }
      return Promise.resolve(json({ issues: [] }));
    });

    render(<SmsTemplatesTabV2 />);
    await open("Encoded Key");
    await screen.findByText("V1");
    expect(rawUrls.some((c) => c.url.includes("/api/admin/sms-templates/key%2Fwith%20spaces/variants"))).toBe(true);

    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save Variant" }));
    await waitFor(() => expect(
      rawUrls.some((c) => c.method === "PUT" && c.url.includes("/api/admin/sms-templates/key%2Fwith%20spaces/variants/v%2F1%3Fx")),
    ).toBe(true));
  });
});

it("keeps the deletion question actionable when a different template finishes updating", async () => {
  let finish;
  const requests = stubFetch(({ path, method }) => {
    if (method === "PUT") return new Promise((resolve) => { finish = () => resolve(json({})); });
    if (path === "/api/admin/sms-templates") return json({ templates: [
      { ...template, can_delete: true },
      { ...template, id: 8, name: "Second", template_key: "second" },
    ] });
    return json({ issues: [] });
  });
  render(<SmsTemplatesTabV2 />);
  fireEvent.click(await screen.findByRole("switch", { name: "Disable Second" }));
  await open("Synthetic reminder");
  fireEvent.click(screen.getByRole("button", { name: "Delete Synthetic reminder" }));
  await act(async () => finish());
  fireEvent.click(screen.getByRole("button", { name: "Delete template" }));
  await waitFor(() => expect(countCalls(requests, "/api/admin/sms-templates/7", "DELETE")).toBe(1));
});

describe("finding a text template", () => {
  const list = [
    { ...template, id: 1, template_key: "visit_soon", name: "Visit soon", category: "appointments", body: "See you Tuesday" },
    { ...template, id: 2, template_key: "bill_late", name: "Bill late", category: "late-payments", body: "Your balance is open" },
  ];
  const names = () => screen.queryAllByRole("button", { name: /^Open / }).map((b) => b.getAttribute("aria-label"));
  const issue = { id: 9, created_at: "2026-01-02T12:00:00Z", template_name: "Bill late", metadata: { template_key: "bill_late", event_type: "unresolved_placeholders", unresolved_placeholders: ["invoice_total"] } };
  const group = (name) => screen.getByText(name, { selector: "summary" }).closest("details");
  const load = () => stubFetch(({ path }) => {
    if (path === "/api/admin/sms-templates") return json({ templates: list });
    return json(path.endsWith("/variants") ? { variants: [] } : { issues: [issue] });
  });
  afterEach(() => { window.location.hash = ""; });

  it("searches name, category, key and wording, and opens the group of every match", async () => {
    load();
    render(<SmsTemplatesTabV2 />);
    const search = await screen.findByRole("searchbox", { name: "Search text templates" });
    expect(group("Appointments")).not.toHaveAttribute("open");
    for (const [text, found] of [["visit", "Open Visit soon"], ["late payments", "Open Bill late"], ["bill_late", "Open Bill late"], ["TUESDAY see", "Open Visit soon"]]) {
      fireEvent.change(search, { target: { value: text } });
      expect(names()).toEqual([found]);
      expect(document.querySelector("details")).toHaveAttribute("open");
    }
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(screen.getByText(/No text template matches/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(names()).toHaveLength(2);
    expect(group("Appointments")).not.toHaveAttribute("open");
  });

  it("lists groups in the order a customer meets them, with switched-off templates last", async () => {
    stubFetch(({ path }) => json(path === "/api/admin/sms-templates"
      ? { templates: [
        { ...template, id: 1, category: "billing" }, { ...template, id: 2, category: "custom" },
        { ...template, id: 3, category: "leads" }, { ...template, id: 4, category: "leads", is_active: false },
      ] } : { issues: [] }));
    render(<SmsTemplatesTabV2 />);
    await screen.findByText("Leads");
    expect([...document.querySelectorAll("summary")].map((s) => s.textContent)).toEqual(["Leads", "Billing", "Custom", "Switched off"]);
    // Switching one off leaves it where it was, so a mistaken tap can be undone.
    fireEvent.click(within(group("Billing")).getByRole("switch", { hidden: true }));
    await waitFor(() => expect(within(group("Billing")).getByRole("switch", { hidden: true })).not.toBeChecked());
    expect(screen.queryByText("Needs fixing")).not.toBeInTheDocument();
  });

  it("checks Needs fixing again after a template is switched or saved", async () => {
    let problems = [issue];
    stubFetch(({ path, method }) => {
      if (method === "PUT") { problems = []; return json({}); }
      if (path === "/api/admin/sms-templates") return json({ templates: list });
      return json(path.endsWith("/variants") ? { variants: [] } : { issues: problems });
    });
    render(<SmsTemplatesTabV2 />);
    await screen.findByText("Needs fixing");
    fireEvent.click(screen.getByRole("switch", { name: "Disable Bill late", hidden: true }));
    await waitFor(() => expect(screen.queryByText("Needs fixing")).not.toBeInTheDocument());

    problems = [issue];
    cleanup();
    render(<SmsTemplatesTabV2 />);
    await screen.findByText("Needs fixing");
    await open("Bill late");
    fireEvent.change(screen.getByLabelText("Bill late text"), { target: { value: "Your balance is due" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByText("Needs fixing")).not.toBeInTheDocument());
  });

  it("opens the template an alert link names", async () => {
    window.location.hash = "#tab=templates&key=bill_late";
    load();
    render(<SmsTemplatesTabV2 />);
    expect(await screen.findByLabelText("Bill late text")).toHaveValue("Your balance is open");
  });

  it("opens the template a recent issue names, even when a search hides it", async () => {
    load();
    render(<SmsTemplatesTabV2 />);
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "visit" } });
    expect(await screen.findByText("Could not fill in the invoice total")).toBeInTheDocument();
    fireEvent.click(within(await screen.findByRole("region", { name: "Needs fixing" })).getByRole("button"));
    expect(await screen.findByLabelText("Bill late text")).toBeInTheDocument();
    expect(names()).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByLabelText("Bill late text")).not.toBeInTheDocument();
    // Its group is open, so Back lands on its row.
    expect(group("Late payments")).toHaveAttribute("open");
  });

  it("leaves no timer behind when the page closes right after Back and a link", async () => {
    load();
    const { unmount } = render(<SmsTemplatesTabV2 />);
    const link = within(await screen.findByRole("region", { name: "Needs fixing" })).getByRole("button");
    await open("Bill late");
    const back = await screen.findByRole("button", { name: "Back" });
    vi.useFakeTimers();
    try {
      fireEvent.click(back);
      fireEvent.click(link);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      unmount();
      const find = vi.spyOn(document, "getElementById");
      vi.advanceTimersByTime(200);
      expect(find).not.toHaveBeenCalledWith("sms-template-row-bill_late");
      find.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
