// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PestPressureSettingsPage from "./PestPressureSettingsPage";

const config = {
  enabled: true,
  showOnCustomerReport: true,
  showHowCalculated: true,
  showComponentBreakdownToCustomer: false,
  missingDataBehavior: "recalculate_available_components",
  minimumDataRequired: { requireOneOf: ["technicianRating"] },
  allowManualOverride: true,
  allowTechnicianClientRatingEntry: true,
  enabledServiceLines: ["pest", "mosquito"],
  requireRecurringFrequency: true,
  weights: { client: 25, technician: 30, reService: 20, recurring: 15, risk: 10 },
  labels: [
    { key: "very_low", name: "Very Low", min: 0, max: 0.9, description: "Little to no pest activity." },
    { key: "low", name: "Low", min: 1, max: 1.9, description: "Minor activity." },
    { key: "moderate", name: "Moderate", min: 2, max: 2.9, description: "Noticeable activity." },
    { key: "elevated", name: "Elevated", min: 3, max: 3.9, description: "Recurring activity." },
    { key: "high", name: "High", min: 4, max: 5, description: "Heavy activity." },
  ],
  trendThresholds: { improvingAtOrBelow: -0.5, stableBand: 0.4, increasingFrom: 0.5, significantIncreaseFrom: 1 },
  serviceFrequencyWindows: { monthly: 30, bimonthly: 60, quarterly: 90, semiannual: 180, fallbackDays: 90 },
  clientQuestionText: { monthly: "Monthly prompt", bimonthly: "Bi-monthly prompt", quarterly: "Quarterly prompt", custom: "Custom prompt" },
  customerExplanationText: "Synthetic customer explanation.",
  calculationVersion: "1.0",
};

const scores = [
  { id: "score-1", service_record_id: "service-1", customer_id: "customer-1", customer_name: "Synthetic customer",
    service_date: "2026-09-10", service_line: "pest", calculated_score: 2.4, displayed_score: 2.4,
    label_name: "Moderate", trend: "stable", is_overridden: false },
  { id: "score-2", service_record_id: "service-2", customer_id: "customer-2", customer_name: "Override customer",
    service_date: "2026-09-09", service_line: "mosquito", calculated_score: 3.2, displayed_score: 4,
    label_name: "High", trend: "increasing", is_overridden: true, override_reason: "Synthetic override" },
];

const events = [{ id: "audit-1", action: "pest_pressure.override", actor_type: "admin", actor_id: "fixture-admin",
  created_at: "2026-09-11T12:00:00.000Z", metadata: { displayedScore: 4, reason: "Synthetic override" } }];

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function route(url, options = {}) {
  const path = String(url).replace(/^\/api/, "");
  if (path === "/admin/pest-pressure/config") {
    return options.method === "PUT" ? { config: JSON.parse(options.body), changedFields: ["showComponentBreakdownToCustomer"] } : { config, defaults: config };
  }
  if (path === "/admin/pest-pressure/scores/recent?limit=25") return { scores };
  if (path === "/admin/pest-pressure/audit?limit=25") return { events };
  if (path === "/admin/pest-pressure/preview") return { result: { score: 2.6, label: { name: "Moderate" }, dataCompleteness: "complete",
    trend: "increasing", trendDelta: 0.5, summary: "Synthetic preview summary.", componentScores: {}, componentWeights: {}, missingComponents: [], calculationVersion: "1.0" } };
  if (path === "/admin/pest-pressure/scores/service-1/recalculate") return { ok: true };
  if (path === "/admin/pest-pressure/scores/service-1/override") return { ok: true };
  if (path === "/admin/pest-pressure/scores/service-2/override") return { ok: true };
  throw new Error(`Unexpected synthetic request: ${options.method || "GET"} ${path}`);
}

function mount() {
  return render(<MemoryRouter initialEntries={["/admin/settings/pest-pressure"]}><PestPressureSettingsPage /></MemoryRouter>);
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => response(route(url, options))));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Pest Pressure settings new UI foundation", () => {
  it("renders the complete configuration, score table and audit log on shared primitives", async () => {
    const view = mount();
    expect(await screen.findByRole("table", { name: "Recent Pest Pressure scores" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Pest pressure", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("Score formula")).toBeInTheDocument();
    expect(screen.getByText("Client rating prompt text")).toBeInTheDocument();
    expect(screen.getByText("Synthetic customer")).toBeInTheDocument();
    expect(screen.getByText("pest_pressure.override")).toBeInTheDocument();
    expect(view.container.querySelector('[data-ui-density="comfortable"]')).toBeInTheDocument();
    expect(view.container.querySelector("[style]:not(.ui-select)")).not.toBeInTheDocument();
  });

  it("preserves configuration and preview payloads", async () => {
    mount();
    await screen.findByText("Synthetic customer");
    fireEvent.click(screen.getByRole("switch", { name: "Show component breakdown to customers" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved. 1 field updated.");
    const saveCall = fetch.mock.calls.find(([url, options]) => url === "/api/admin/pest-pressure/config" && options?.method === "PUT");
    expect(JSON.parse(saveCall[1].body).showComponentBreakdownToCustomer).toBe(true);

    fireEvent.change(screen.getByLabelText("Client rating"), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: "Run preview" }));
    expect(await screen.findByText("Synthetic preview summary.")).toBeInTheDocument();
    const previewCall = fetch.mock.calls.find(([url, options]) => url === "/api/admin/pest-pressure/preview" && options?.method === "POST");
    expect(JSON.parse(previewCall[1].body).inputs.clientRating).toBe(4);
  });

  it("preserves recalculate and audited override actions", async () => {
    mount();
    await screen.findByText("Synthetic customer");
    fireEvent.click(screen.getAllByRole("button", { name: "Recalc" })[0]);
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) =>
      url === "/api/admin/pest-pressure/scores/service-1/recalculate" && options?.method === "POST"
      && options.body === JSON.stringify({ clearOverride: false }))).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: "Override" }));
    expect(screen.getByRole("dialog", { name: "Override Pest Pressure score" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("New displayed score (0–5)"), { target: { value: "3.7" } });
    fireEvent.change(screen.getByLabelText(/Reason \(required, audited\)/), { target: { value: "Corrected from technician notes" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) =>
      url === "/api/admin/pest-pressure/scores/service-1/override" && options?.method === "PUT"
      && options.body === JSON.stringify({ displayedScore: 3.7, reason: "Corrected from technician notes" }))).toBe(true));
  });

  it("keeps the overridden score until the operator agrees to restore the calculated value", async () => {
    mount();
    const remove = await screen.findByRole("button", { name: "Remove override" });
    const deletes = () => fetch.mock.calls.filter(([, options]) => options?.method === "DELETE");
    fireEvent.click(remove);
    expect(screen.getByRole("dialog")).toHaveTextContent("calculated score (3.2)");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deletes()).toHaveLength(0);
    fireEvent.click(remove);
    fireEvent.click(screen.getByRole("button", { name: "Restore score" }));
    await waitFor(() => expect(deletes()).toHaveLength(1));
    expect(deletes()[0][0]).toBe("/api/admin/pest-pressure/scores/service-2/override");
  });

  it("shows load failures through shared feedback", async () => {
    fetch.mockImplementationOnce(async () => response({ error: "Synthetic config unavailable" }, 503));
    mount();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load settings. Synthetic config unavailable");
  });
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

describe("Pest Pressure score actions and refreshes", () => {
  it("runs one row action at a time, across rows", async () => {
    const recalc = deferred();
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => (
      String(url) === "/api/admin/pest-pressure/scores/service-1/recalculate"
        ? recalc.promise.then(() => response({ ok: true }))
        : base(url, options)
    ));
    mount();
    await screen.findByText("Override customer");
    const [firstRecalc, secondRecalc] = screen.getAllByRole("button", { name: "Recalc" });
    fireEvent.click(firstRecalc);
    // Row 2 waits too: a second action used to clear row 1's busy state
    // and race its refresh.
    expect(secondRecalc).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove override" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Override" })).toBeDisabled();
    recalc.resolve();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Recalc" })[1]).not.toBeDisabled());
    expect(screen.getByRole("button", { name: "Remove override" })).not.toBeDisabled();
  });

  it("an older score refresh never lands over a newer one", async () => {
    // StrictMode (as in main.jsx) runs the mount effect twice, so two
    // refreshes are in flight at once. Hold the first; answer the second
    // with newer scores; then let the first, older reply arrive.
    const older = deferred();
    let reads = 0;
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => {
      if (String(url) !== "/api/admin/pest-pressure/scores/recent?limit=25") return base(url, options);
      reads += 1;
      if (reads === 1) return older.promise.then(() => response({ scores }));
      return response({ scores: [{ ...scores[0], customer_name: "Rescored customer", displayed_score: 3.1 }, scores[1]] });
    });
    render(
      <React.StrictMode>
        <MemoryRouter initialEntries={["/admin/settings/pest-pressure"]}><PestPressureSettingsPage /></MemoryRouter>
      </React.StrictMode>,
    );
    expect(await screen.findByText("Rescored customer")).toBeInTheDocument();
    expect(reads).toBe(2);
    older.resolve();
    await older.promise;
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText("Rescored customer")).toBeInTheDocument();
    expect(screen.queryByText("Synthetic customer")).not.toBeInTheDocument();
  });

  it("validates negative weights, blank frequency windows, overlapping trend thresholds, and formats server errors cleanly", async () => {
    mount();
    const saveBtn = await screen.findByRole("button", { name: /^Save$/ });
    expect(saveBtn).not.toBeDisabled();

    // Negative weight + compensating positive weight totals 100%, must still be rejected.
    fireEvent.change(screen.getByLabelText("Client-reported activity"), { target: { value: "-10" } });
    fireEvent.change(screen.getByLabelText("Technician-observed activity"), { target: { value: "65" } });
    expect(screen.getByText("Component weights cannot be negative.")).toBeInTheDocument();
    expect(saveBtn).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Client-reported activity"), { target: { value: "25" } });
    fireEvent.change(screen.getByLabelText("Technician-observed activity"), { target: { value: "30" } });
    expect(saveBtn).not.toBeDisabled();

    // Overlapping stableBand vs increasingFrom must be rejected.
    fireEvent.change(screen.getByLabelText("Stable band (± from zero)"), { target: { value: "0.5" } });
    expect(screen.getByText(/Trend thresholds must not overlap/)).toBeInTheDocument();
    expect(saveBtn).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Stable band (± from zero)"), { target: { value: "0.4" } });
    expect(saveBtn).not.toBeDisabled();

    // Blank frequency window must be rejected.
    const monthlyInputs = screen.getAllByLabelText("Monthly");
    fireEvent.change(monthlyInputs[0], { target: { value: "" } });
    expect(screen.getByText(/Every service frequency window must be a positive number of days/)).toBeInTheDocument();
    expect(saveBtn).toBeDisabled();
    fireEvent.change(monthlyInputs[0], { target: { value: "35" } });
    expect(saveBtn).not.toBeDisabled();

    // Server error array formats cleanly (no raw JSON.stringify or "invalid_input").
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => (
      String(url) === "/api/admin/pest-pressure/config" && options?.method === "PUT"
        ? response({ error: "invalid_input", errors: [{ field: "weights", message: "Must total 100" }] }, 400)
        : base(url, options)
    ));
    fireEvent.click(saveBtn);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("weights: Must total 100");
    expect(alert.textContent).not.toContain("[{");
    expect(alert.textContent).not.toContain("invalid_input");

    // overrides_disabled maps cleanly to a human-readable message instead of raw code.
    fetch.mockImplementation(async (url, options = {}) => (
      String(url) === "/api/admin/pest-pressure/config" && options?.method === "PUT"
        ? response({ error: "overrides_disabled" }, 403)
        : base(url, options)
    ));
    fireEvent.click(saveBtn);
    const disabledAlert = await screen.findByRole("alert");
    expect(disabledAlert).toHaveTextContent("Manual score overrides are disabled in General settings.");
    expect(disabledAlert.textContent).not.toContain("overrides_disabled");
  });

  it("refuses a blank override score on the client without calling PUT", async () => {
    mount();
    const overrideButtons = await screen.findAllByRole("button", { name: "Override" });
    fireEvent.click(overrideButtons[0]);
    const scoreInput = await screen.findByLabelText("New displayed score (0–5)");
    fireEvent.change(scoreInput, { target: { value: "" } });
    fireEvent.change(screen.getByPlaceholderText(/Why are you overriding this score/), { target: { value: "Blank check" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Score must be a number between 0 and 5.")).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url, opts]) => String(url).includes("/override") && opts?.method === "PUT")).toHaveLength(0);
  });

  it("clears token and redirects with ?next= on 401", async () => {
    const removeItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => "expired-pp", removeItem, length: 0, key: () => null });
    const loc = { pathname: "/admin/settings/pest-pressure", search: "", hash: "", href: "" };
    vi.stubGlobal("location", loc);
    fetch.mockImplementation(async () => response({ error: "Expired" }, 401));
    mount();
    await waitFor(() => expect(removeItem).toHaveBeenCalledWith("waves_admin_token"));
    expect(loc.href).toBe(`/admin/login?next=${encodeURIComponent("/admin/settings/pest-pressure")}`);
  });
});
