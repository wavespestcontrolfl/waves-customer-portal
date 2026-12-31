// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "./SettingsPage";
import { trackAdminPageView } from "../../lib/adminUsage";
import { KPI_METRIC_LABELS } from "./dashboard/kpi-targets";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

vi.mock("../../hooks/useIsMobile", () => ({ default: () => false }));
vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));

const visitTimeline = {
  enabled: true,
  showOnCustomerReports: true,
  showTechnicianEnRoute: true,
  showTechnicianOnSite: true,
  showCustomerContact: true,
  showReportGenerated: false,
  showDuration: true,
  minimumDurationMinutes: 5,
  showTimingNoteWhenDurationUnavailable: true,
  showDataSourceNote: true,
  dataSourceNote: "Synthetic timeline source note.",
};

const serviceCoverage = {
  enabled: true,
  showOnCustomerReports: true,
  showSummaryCounts: true,
  showMap: true,
  showList: true,
  showAddress: true,
  showServiceDate: true,
  defaultTitle: "Service Coverage",
  titleByServiceLine: { pest: "Pest service coverage" },
  introByServiceLine: { default: "Synthetic coverage intro.", pest: "Synthetic pest coverage intro." },
  disclaimerText: "Synthetic coverage disclaimer.",
  defaultLayout: "split",
  mapPrecisionMode: "exact",
  showInaccessibleReasonsToCustomer: true,
  showTechnicianNotesToCustomer: false,
  statusLabels: { completed: "Completed", inspected: "Inspected", checked: "Checked" },
};

const integrationCatalog = {
  integrations: [{
    id: "synthetic-provider",
    name: "Synthetic provider",
    category: "Messaging & Reviews",
    description: "Synthetic integration fixture.",
    health: { status: "connected", label: "Connected", reason: "Synthetic credentials are ready.", lastCheckedAt: new Date().toISOString() },
    gates: [{ key: "syntheticGate", label: "Synthetic gate", enabled: true }],
    env: [{ key: "SYNTHETIC_TOKEN", present: true, required: true }],
  }],
};

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function fixtureFor(url, options = {}) {
  const path = String(url).replace(/^\/api/, "");
  if (path === "/health") return { status: "ok", environment: "synthetic", timestamp: "2026-09-11T12:00:00.000Z", gates: { cronJobs: true, syntheticGate: true } };
  if (path === "/admin/auth/me") return { id: "synthetic-admin", name: "Synthetic operator", email: "operator@example.invalid", role: "admin" };
  if (path === "/admin/settings/visit-timeline") return { config: visitTimeline, defaults: visitTimeline };
  if (path === "/admin/settings/visit-timeline/reset") return { config: visitTimeline };
  if (path === "/admin/settings/service-coverage") return { config: serviceCoverage, defaults: serviceCoverage };
  if (path === "/admin/settings/service-coverage/reset") return { config: serviceCoverage };
  if (path === "/admin/revenue/costs") return { revenue: 0, ebitda: 0, marginPct: null, month: "2026-12", running: true, months: ["2026-12"], lines: [], leftOut: [], software: [{ month: "2026-12", amount: 0 }] };
  if (path === "/admin/revenue/settings") return { settings: { ovh_office_payroll: "1200", overhead_entered_at: "2026-09-01T15:00:00.000Z" } };
  if (path === "/admin/kpi-targets") return { targets: [] };
  if (path === "/admin/cost-cards") return { enabled: false };
  if (path === "/admin/communications/link-library") {
    return options.method === "POST"
      ? { ok: true }
      : { links: [{ id: "manual-1", key: "manual-1", name: "Synthetic link", url: "https://example.invalid/help", source: "manual", category: "website" }], lastSyncedAt: null };
  }
  if (path === "/admin/communications/link-library/sync") return { fetched: 1, added: 0, updated: 1, removed: 0 };
  if (path.startsWith("/admin/communications/link-library/")) return { ok: true };
  if (path === "/admin/schedule/blackout-dates") {
    return {
      blackouts: [{ id: "day-1", date: "2026-12-25", reason: "Holiday" }],
      weeklyDaysOff: [0],
      holidays: [
        { key: "thanksgiving", name: "Thanksgiving", date: "2026-11-26", observed: false, observedDate: null, closed: false },
        { key: "independence_day", name: "4th of July", date: "2027-07-04", observed: false, observedDate: "2027-07-05", closed: false },
        { key: "christmas", name: "Christmas", date: "2027-12-24", observed: true, observedDate: null, closed: false },
      ],
    };
  }
  if (path === "/admin/schedule/blackout-dates/weekly") return { weeklyDaysOff: [0, 6] };
  if (path === "/admin/schedule/blackout-dates/holidays") return { success: true, closedHolidays: JSON.parse(options.body).closed };
  if (path.startsWith("/admin/schedule/blackout-dates/")) return { ok: true };
  if (path === "/admin/schedule/departure-time") {
    return options.method === "PUT"
      ? { success: true, departureTime: JSON.parse(options.body).departureTime, inUse: false }
      : { departureTime: "07:30", saved: false, inUse: false, earliest: "06:00", latest: "08:00", stepMinutes: 15 };
  }
  if (path === "/admin/gbp/locations") return { locations: [{ id: "bradenton", name: "Bradenton", hasCredentials: true }] };
  if (path === "/admin/settings/linkedin/status") return { configured: true, connected: true, orgVerified: true, hasRefreshToken: true };
  if (path === "/admin/integrations/health") return integrationCatalog;
  if (path === "/admin/token-health/check") return { ok: true };
  if (path.startsWith("/admin/usage/summary?")) return {
    windowDays: 30,
    totals: { views: 12, activeDays: 4 },
    users: [{ name: "Synthetic operator", views: 12 }],
    pages: [{ pageKey: "dispatch", views: 12, activeDays: 4, lastUsed: new Date().toISOString(), sources: { sidebar: 12 }, tabs: [] }],
  };
  throw new Error(`Unexpected synthetic request: ${options.method || "GET"} ${path}`);
}

function mount(tab) {
  return render(
    <MemoryRouter initialEntries={[`/admin/settings?tab=${tab}`]}>
      <SettingsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "synthetic-token" });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => response(fixtureFor(url, options))));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings new UI foundation", () => {
  it.each([
    ["general", "Signed in as"],
    ["integrations", "Synthetic provider"],
    ["gates", "Switches"],
    ["link-library", "Link library"],
    ["service-reports", "Service coverage"],
    ["blackout-days", "Blackout days"],
    ["kpi-targets", "Targets"],
    ["operating-costs", "Your own office time"],
    ["system", "System info"],
    ["usage", "Portal usage"],
  ])("renders the complete %s leaf on the comfortable shared surface", async (tab, expectedText) => {
    const view = mount(tab);
    expect(await screen.findByText(expectedText, { exact: true })).toBeInTheDocument();
    expect(view.container.querySelector('[data-ui-density="comfortable"]')).toBeInTheDocument();
  });

  it("keeps Operating Costs owner-only: a technician gets no Costs tab and no company-financials read", async () => {
    // GET/PUT /admin/revenue/settings are closed to a technician by the staff
    // allow-list; the admin still reads them (see the next test).
    const adminFixture = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => (
      String(url).replace(/^\/api/, "") === "/admin/auth/me"
        ? response({ id: "synthetic-tech", name: "Synthetic technician", email: "tech@example.invalid", role: "technician" })
        : adminFixture(url, options)
    ));
    mount("operating-costs");
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith("/admin/auth/me"))).toBe(true));
    await screen.findByRole("button", { name: /General/ });
    expect(screen.queryByRole("button", { name: /Financials|Costs/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Your own office time", { exact: true })).not.toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => String(url).includes("/admin/revenue/settings"))).toBe(false);
    // The deep link resolves to General, not an empty content area (codex #5683 r1).
    expect(await screen.findByText("Signed in as")).toBeInTheDocument();
  });

  it("saves the owner's own office time with the same PUT, blank clears it", async () => {
    mount("operating-costs");
    fireEvent.change(await screen.findByLabelText("Your office hours (per month)"), { target: { value: "12.5" } });
    fireEvent.change(screen.getByLabelText("Your office hourly rate ($)"), { target: { value: "40" } });
    expect(screen.getByText("$500")).toBeInTheDocument(); // the allowance counted, 12.5 x 40
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved.");
    const call = fetch.mock.calls.find(([url, options]) => url === "/api/admin/revenue/settings" && options?.method === "PUT");
    expect(JSON.parse(call[1].body)).toEqual({ ownerOfficeHoursPerMonth: 12.5, ownerOfficeHourlyRate: 40 });
  });

  it("says each owner hourly rate is a placeholder, naming the figure in the box, and says nothing while the box is empty", async () => {
    mount("operating-costs");
    const rate = await screen.findByLabelText("Your office hourly rate ($)");
    expect(screen.queryByText(/is a placeholder, not a final rate/)).not.toBeInTheDocument();
    fireEvent.change(rate, { target: { value: "31.5" } });
    fireEvent.change(screen.getByLabelText("Your field hourly wage ($)"), { target: { value: "28" } });
    expect(screen.getByText(/\$31.5 an hour is a placeholder, not a final rate/)).toBeInTheDocument();
    expect(screen.getByText(/\$28 an hour is a placeholder, not a final rate/)).toBeInTheDocument();
    expect(screen.queryByText(/\$25 an hour/)).not.toBeInTheDocument();
  });

  it("saves the owner's field hourly wage in the same PUT, and the preview rounds like the snapshot (hundredths of an hour x cents, once)", async () => {
    mount("operating-costs");
    fireEvent.change(await screen.findByLabelText("Your office hours (per month)"), { target: { value: "2.5" } });
    fireEvent.change(screen.getByLabelText("Your office hourly rate ($)"), { target: { value: "21.29" } });
    // 2.5 x 21.29 = 53.225 in whole cents; a float product reads 53.22499... and shows $53.22.
    expect(screen.getByText("$53.23")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Your field hourly wage ($)"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved.");
    const call = fetch.mock.calls.find(([url, options]) => url === "/api/admin/revenue/settings" && options?.method === "PUT");
    expect(JSON.parse(call[1].body)).toEqual({ ownerOfficeHoursPerMonth: 2.5, ownerOfficeHourlyRate: 21.29, ownerFieldHourlyRate: 25 });
  });

  it("refuses owner office time the server would refuse: extra decimals and values past the columns, no PUT sent", async () => {
    mount("operating-costs");
    const hours = await screen.findByLabelText("Your office hours (per month)");
    expect(hours).toHaveAttribute("max", "9999.99");
    expect(hours).toHaveAttribute("step", "0.01");
    expect(screen.getByLabelText("Your office hourly rate ($)")).toHaveAttribute("max", "999999.99");
    expect(screen.getByLabelText("Your field hourly wage ($)")).toHaveAttribute("max", "999999.99");
    const puts = () => fetch.mock.calls.filter(([url, options]) => url === "/api/admin/revenue/settings" && options?.method === "PUT");
    for (const [label, value] of [["Your office hours (per month)", "12.345"], ["Your office hours (per month)", "10000"], ["Your office hourly rate ($)", "1000000"], ["Your field hourly wage ($)", "25.005"]]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText((text) => text.startsWith(`"${label}" must be from 0 to`))).toBeInTheDocument();
      expect(puts()).toHaveLength(0);
      fireEvent.change(screen.getByLabelText(label), { target: { value: "" } }); // blank clears the figure, not an error
    }
  });

  it("preserves schedule mutation payloads and refreshes blackout data", async () => {
    mount("blackout-days");
    await screen.findByText("Holiday");
    fireEvent.click(screen.getByRole("button", { name: "Sat open weekly" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) =>
      url === "/api/admin/schedule/blackout-dates/weekly"
      && options?.method === "PUT"
      && options.body === JSON.stringify({ daysOff: [0, 6] }))).toBe(true));

    fireEvent.change(screen.getByLabelText("Blackout date"), { target: { value: "2026-12-31" } });
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "Office closed" } });
    fireEvent.click(screen.getByRole("button", { name: "Block day" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) =>
      url === "/api/admin/schedule/blackout-dates"
      && options?.method === "POST"
      && options.body === JSON.stringify({ date: "2026-12-31", reason: "Office closed" }))).toBe(true));
  });

  it("edits a blocked day in the form, and Cancel goes back to a new one", async () => {
    mount("blackout-days");
    await screen.findByText("Holiday");
    const editDay = () => fireEvent.click(screen.getByRole("button", { name: /^Edit Fri, Dec 25/ }));
    editDay();
    expect(screen.getByLabelText("Blackout date")).toHaveValue("2026-12-25");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Blackout date")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Block day" })).toBeInTheDocument();
    editDay();
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "Christmas" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) =>
      url === "/api/admin/schedule/blackout-dates/day-1"
      && options?.method === "PUT"
      && options.body === JSON.stringify({ date: "2026-12-25", reason: "Christmas" }))).toBe(true));
  });

  it("saves the van departure time from the Day start tab", async () => {
    mount("day-start");
    const select = await screen.findByLabelText("Van leaves at");
    await waitFor(() => expect(select).toHaveValue("07:30"));
    expect(select.querySelectorAll("option")).toHaveLength(9);
    expect(screen.getByText(/Not in use yet/)).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(select, { target: { value: "07:00" } });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await screen.findByText("Saved.");
    const call = fetch.mock.calls.find(([url, options]) =>
      url === "/api/admin/schedule/departure-time" && options?.method === "PUT");
    expect(JSON.parse(call[1].body)).toEqual({ departureTime: "07:00" });
  });

  it("shows the server's refusal when the departure time does not save", async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => (
      String(url) === "/api/admin/schedule/departure-time" && options.method === "PUT"
        ? response({ error: "departureTime must be a time from 06:00 to 08:00 in 15-minute steps" }, 400)
        : base(url, options)
    ));
    mount("day-start");
    const select = await screen.findByLabelText("Van leaves at");
    await waitFor(() => expect(select).toHaveValue("07:30"));
    fireEvent.change(select, { target: { value: "06:45" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("15-minute steps");
    expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
  });

  it("lists the holidays open by default and saves a holiday closure", async () => {
    mount("blackout-days");
    await screen.findByText("Thanksgiving");
    expect(screen.getByText(/observed Mon, Jul 5, 2027/)).toBeInTheDocument();
    expect(screen.getByText(/Fri, Dec 24, 2027 \(observed\)/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "4th of July closed" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "Thanksgiving closed" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url, options]) =>
      url === "/api/admin/schedule/blackout-dates/holidays"
      && options?.method === "PUT"
      && options.body === JSON.stringify({ closed: ["thanksgiving"] }))).toBe(true));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Thanksgiving closed" })).toBeChecked());
    // Saved at once, so PageSwipe must not count it as a form's unsaved switch.
    expect(screen.getByRole("switch", { name: "Thanksgiving closed" }).closest(".ui-switch-row")).toBeNull();
    expect(screen.getByRole("switch", { name: "4th of July closed" })).not.toBeChecked();
  });

  it("keeps service-report toggles and the visit-timeline save contracts", async () => {
    mount("service-reports");
    await screen.findByText("Service coverage", { exact: true });
    fireEvent.click(screen.getByRole("switch", { name: "Show map" }));
    const saveButtons = screen.getAllByRole("button", { name: "Save" });
    fireEvent.click(saveButtons[1]);
    await screen.findByText("Service coverage settings saved.");
    const coverageCall = fetch.mock.calls.find(([url, options]) =>
      url === "/api/admin/settings/service-coverage" && options?.method === "PUT");
    expect(JSON.parse(coverageCall[1].body).config.showMap).toBe(false);

    fireEvent.click(screen.getByRole("switch", { name: "Time on site" }));
    fireEvent.click(saveButtons[0]);
    await screen.findByText("Visit timeline settings saved.");
    const timelineCall = fetch.mock.calls.find(([url, options]) =>
      url === "/api/admin/settings/visit-timeline" && options?.method === "PUT");
    expect(JSON.parse(timelineCall[1].body).config.showDuration).toBe(false);
  });

  it("keeps portal-usage window and owner scope query changes", async () => {
    mount("usage");
    expect((await screen.findAllByText("Dispatch", { exact: true })).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    fireEvent.click(screen.getByRole("button", { name: "Everyone" }));
    await waitFor(() => expect(fetch.mock.calls.some(([url]) =>
      url === "/api/admin/usage/summary?days=7&scope=all")).toBe(true));
  });
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// Route chosen paths to a handler; a handler that returns undefined falls
// back to the shared fixture.
function override(handlers) {
  const base = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => {
    const path = String(url).replace(/^\/api/, "");
    const handled = handlers[path] ? await handlers[path](options) : undefined;
    return handled === undefined ? base(url, options) : handled;
  });
}

const technician = () => response({ id: "synthetic-tech", name: "Synthetic technician", email: "tech@example.invalid", role: "technician" });
const requestedPaths = () => fetch.mock.calls.map(([url]) => String(url).replace(/^\/api/, ""));
// Let pending fetch replies and the renders they cause settle.
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe("Settings audit fixes", () => {
  it("links System info to Tool Health for admins", async () => {
    mount("system");
    expect(await screen.findByRole("link", { name: "Tool health" })).toHaveAttribute("href", "/admin/tool-health");
  });

  it.each([
    "integrations",
    "gates",
    "link-library",
    "service-reports",
    "blackout-days",
    "day-start",
    "kpi-targets",
    "operating-costs",
    "system",
  ])("a technician deep link to %s shows General and requests no owner endpoint", async (tab) => {
    override({ "/admin/auth/me": technician });
    mount(tab);
    expect(await screen.findByText("Signed in as")).toBeInTheDocument();
    await settle();
    expect(screen.queryByRole("link", { name: "Tool health" })).not.toBeInTheDocument();
    expect(requestedPaths().filter((p) => p !== "/health" && p !== "/admin/auth/me")).toEqual([]);
  });

  it("a failed profile read hides owner settings, says so, and retries", async () => {
    let fail = true;
    override({ "/admin/auth/me": () => (fail ? response({ error: "Profile unavailable" }, 500) : undefined) });
    mount("kpi-targets");
    expect(await screen.findByText("Could not load your account, so owner settings are hidden.")).toBeInTheDocument();
    expect(screen.getByText("Signed in as")).toBeInTheDocument();
    await settle();
    expect(requestedPaths().some((p) => p.startsWith("/admin/kpi-targets"))).toBe(false);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    // The owner's deep link opens once the profile loads.
    expect(await screen.findByText("Targets", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(/Could not load your account/)).not.toBeInTheDocument();
  });

  describe("in a browser outside Eastern time", () => {
    // A bare toLocale*String() renders in UTC here; ET-pinned calls keep
    // America/New_York. 02:30Z on Oct 1 is still Sep 30 in Eastern.
    let spies = [];
    beforeEach(() => {
      spies = ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"].map((method) => {
        const original = Date.prototype[method];
        return vi.spyOn(Date.prototype, method).mockImplementation(function utcBrowser(locales, options) {
          return original.call(this, locales, { timeZone: "UTC", ...(options || {}) });
        });
      });
    });
    afterEach(() => spies.forEach((spy) => spy.mockRestore()));

    it("System shows the server time in Eastern", async () => {
      override({ "/health": () => response({ status: "ok", environment: "synthetic", timestamp: "2026-10-01T02:30:00.000Z" }) });
      mount("system");
      expect(await screen.findByText(/^9\/30\/2026, 10:30:00\sPM$/)).toBeInTheDocument();
    });

    it("LinkedIn shows refresh copy and the token expiry day in Eastern inside its detail sheet", async () => {
      vi.stubGlobal("scrollTo", vi.fn());
      override({
        "/admin/settings/linkedin/status": () => response({
          configured: true, connected: true, orgVerified: true, hasRefreshToken: true, tokenExpiresAt: "2026-12-01T03:00:00.000Z",
        }),
      });
      mount("integrations");
      expect(await screen.findByText("Sign-in renews itself")).toBeInTheDocument();
      fireEvent.click(screen.getByText("LinkedIn"));
      expect(await screen.findByText(/expires 11\/30\/2026/)).toBeInTheDocument();
    });

  });

  it("a failed Google or LinkedIn read says so with a retry, never 'Not configured'", async () => {
    vi.stubGlobal("scrollTo", vi.fn());
    let fail = true;
    override({
      "/admin/gbp/locations": () => (fail ? response({ error: "GBP read failed" }, 500) : undefined),
      "/admin/settings/linkedin/status": () => (fail ? response({ error: "LinkedIn read failed" }, 500) : undefined),
    });
    mount("integrations");
    expect(await screen.findByText("Could not load the Google Business Profile locations. GBP read failed")).toBeInTheDocument();
    expect(screen.getByText("Could not load the LinkedIn connection status. LinkedIn read failed")).toBeInTheDocument();
    expect(screen.queryByText(/Not configured/)).not.toBeInTheDocument();
    fail = false;
    screen.getAllByRole("button", { name: "Retry" }).forEach((button) => fireEvent.click(button));
    await waitFor(() => expect(screen.queryByText(/GBP read failed/)).not.toBeInTheDocument());
    fireEvent.click(screen.getByText("Google Business Profile"));
    expect(await screen.findByText("Bradenton")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByText("LinkedIn"));
    expect(await screen.findByText("Waves Pest Control")).toBeInTheDocument();
  });

  it("a refused service-report save shows as an error, whatever its wording", async () => {
    override({
      "/admin/settings/service-coverage": (options) => (options.method === "PUT" ? response({ error: "Admin access required" }, 403) : undefined),
      "/admin/settings/visit-timeline": (options) => (options.method === "PUT" ? response({}, 422) : undefined),
    });
    mount("service-reports");
    await screen.findByText("Service coverage", { exact: true });
    const [timelineSave, coverageSave] = screen.getAllByRole("button", { name: "Save" });
    fireEvent.click(coverageSave);
    expect((await screen.findByText("Admin access required")).closest('[role="alert"]')).not.toBeNull();
    fireEvent.click(timelineSave);
    expect((await screen.findByText("The server turned this down and gave no reason (422).")).closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByText(/settings saved\./)).not.toBeInTheDocument();
  });

  it("a failed service-report load shows the error with a retry, and Visit Timeline stays usable", async () => {
    let fail = true;
    override({ "/admin/settings/service-coverage": () => (fail ? response({ error: "Coverage read failed" }, 500) : undefined) });
    mount("service-reports");
    const message = await screen.findByText("Could not load service coverage settings. Coverage read failed");
    expect(message.closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByText("Loading service coverage settings...")).not.toBeInTheDocument();
    // Visit Timeline has its own read: the Service Coverage failure does not hide it.
    fireEvent.change(await screen.findByDisplayValue("Synthetic timeline source note."), { target: { value: "Typed before the retry." } });
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Service coverage", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText(/Could not load service coverage settings/)).not.toBeInTheDocument();
    // The Visit Timeline card stayed mounted: one read, and the typed note is still there.
    expect(screen.getByDisplayValue("Typed before the retry.")).toBeInTheDocument();
    expect(requestedPaths().filter((p) => p === "/admin/settings/visit-timeline")).toHaveLength(1);
  });

  it("a failed Visit Timeline read, or a reply with no settings, says so and Try again loads it", async () => {
    const replies = [response({ error: "Timeline read failed" }, 503), response({})];
    override({
      "/admin/settings/visit-timeline": (options) => (options.method ? undefined : replies.shift()),
      "/admin/settings/visit-timeline/reset": () => response({}),
    });
    mount("service-reports");
    const failed = await screen.findByText("Could not load visit timeline settings. Timeline read failed");
    expect(failed.closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByText("Loading visit timeline settings...")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Could not load visit timeline settings. The reply had no settings.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByDisplayValue("Synthetic timeline source note.")).toBeInTheDocument();
    expect(screen.queryByText(/Could not load visit timeline settings/)).not.toBeInTheDocument();
    // A restore whose reply has no settings is an error, and the form stays.
    fireEvent.click(screen.getAllByRole("button", { name: "Restore defaults" })[0]);
    const confirmButtons = await screen.findAllByRole("button", { name: "Restore defaults" });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    expect((await screen.findByText("The reply had no settings.")).closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByDisplayValue("Synthetic timeline source note.")).toBeInTheDocument();
  });

  it("locks the service-coverage controls while its save runs", async () => {
    const put = deferred();
    override({
      "/admin/settings/service-coverage": (options) => (options.method === "PUT"
        ? put.promise.then(() => response({ config: serviceCoverage }))
        : undefined),
    });
    mount("service-reports");
    await screen.findByText("Service coverage", { exact: true });
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[1]);
    expect(screen.getByRole("switch", { name: "Show map" })).toBeDisabled();
    put.resolve();
    await screen.findByText("Service coverage settings saved.");
    expect(screen.getByRole("switch", { name: "Show map" })).not.toBeDisabled();
  });

  it("keeps an operating-cost figure typed while a save runs", async () => {
    const put = deferred();
    override({
      "/admin/revenue/settings": (options) => (options.method === "PUT"
        ? put.promise.then(() => response({ settings: { owner_office_hours_per_month: "1750", overhead_entered_at: "2026-10-30T15:00:00.000Z" } }))
        : undefined),
    });
    mount("operating-costs");
    fireEvent.change(await screen.findByLabelText("Your office hours (per month)"), { target: { value: "1750" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.change(screen.getByLabelText("Your office hourly rate ($)"), { target: { value: "900" } });
    put.resolve();
    await screen.findByText("Saved.");
    expect(screen.getByLabelText("Your office hourly rate ($)")).toHaveValue(900);
    expect(screen.getAllByText("Unsaved")).toHaveLength(1);
    const call = fetch.mock.calls.find(([url, options]) => url === "/api/admin/revenue/settings" && options?.method === "PUT");
    expect(JSON.parse(call[1].body)).toEqual({ ownerOfficeHoursPerMonth: 1750 });
  });

  it("keeps a KPI target typed while a save runs", async () => {
    const put = deferred();
    override({
      "/admin/kpi-targets": (options) => (options.method === "PUT" ? put.promise.then(() => response({ updated: 1 })) : undefined),
    });
    const [first, second] = Object.values(KPI_METRIC_LABELS);
    mount("kpi-targets");
    fireEvent.change(await screen.findByLabelText(`${first} target`), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.change(screen.getByLabelText(`${second} target`), { target: { value: "7" } });
    put.resolve();
    await screen.findByText(/Saved 1 target\./);
    expect(screen.getByLabelText(`${second} target`)).toHaveValue(7);
    expect(screen.getAllByText("Unsaved")).toHaveLength(1);
  });

  it.each([
    ["operating-costs", "/admin/revenue/settings", "Your own office time"],
    ["kpi-targets", "/admin/kpi-targets", "Targets"],
  ])("a failed %s read shows the error with Try again, and the retry loads the form", async (tab, path, title) => {
    let fail = true;
    override({ [path]: (options) => (fail && !options.method ? response({ error: "Read failed" }, 503) : undefined) });
    mount(tab);
    expect((await screen.findByText(/Read failed$/)).closest('[role="alert"]')).not.toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(title, { exact: true })).toBeInTheDocument();
    // The failed read leaves no stale error above the loaded form.
    expect(screen.queryByText(/Read failed$/)).not.toBeInTheDocument();
  });

  it("offers no blackout controls until the days off have loaded", async () => {
    let fail = true;
    override({
      "/admin/schedule/blackout-dates": (options) => (fail && !options.method ? response({ error: "Schedule read failed" }, 500) : undefined),
    });
    mount("blackout-days");
    expect(await screen.findByText("Could not load blackout days. Schedule read failed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /weekly$/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/No blackout days set/)).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Sat open weekly" })).toBeEnabled();
    expect(requestedPaths().includes("/admin/schedule/blackout-dates/weekly")).toBe(false);
  });

  it("a blocked day stays listed when the reload after it fails", async () => {
    let reads = 0;
    override({
      "/admin/schedule/blackout-dates": (options) => {
        if (options.method === "POST") {
          return response({ success: true, blackout: { id: "day-2", date: "2026-12-31", reason: "Office closed" } });
        }
        reads += 1;
        return reads === 1 ? undefined : response({ error: "Schedule read failed" }, 500);
      },
    });
    mount("blackout-days");
    await screen.findByText("Holiday");
    fireEvent.change(screen.getByLabelText("Blackout date"), { target: { value: "2026-12-31" } });
    fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "Office closed" } });
    fireEvent.click(screen.getByRole("button", { name: "Block day" }));
    expect(await screen.findByText("Could not refresh blackout days. Schedule read failed")).toBeInTheDocument();
    expect(screen.getByText("Office closed")).toBeInTheDocument();
    expect(screen.getByText("Holiday")).toBeInTheDocument();
  });

  it("a failed Link Library read shows its error, not \"0 links\"", async () => {
    override({
      "/admin/communications/link-library": (options) => (options.method ? undefined : response({ error: "Links read failed" }, 500)),
    });
    mount("link-library");
    expect(await screen.findByText(/Links read failed$/)).toBeInTheDocument();
    expect(screen.queryByText(/0 links/)).not.toBeInTheDocument();
  });

  it("an Unblock that lands while the list reloads stays unblocked", async () => {
    let stored = [{ id: "day-1", date: "2026-12-25", reason: "Holiday" }];
    let held = null;
    let reads = 0;
    override({
      "/admin/schedule/blackout-dates": (options) => {
        if (options.method === "POST") {
          stored = [...stored, { id: "day-2", date: "2026-12-31", reason: "Office closed" }];
          return response({ success: true, blackout: stored[stored.length - 1] });
        }
        reads += 1;
        const body = { blackouts: stored, weeklyDaysOff: [0], holidays: [] };
        if (reads !== 2) return response(body);
        held = deferred(); // the reload after Block day, read before the Unblock
        return held.promise.then(() => response(body));
      },
      "/admin/schedule/blackout-dates/day-1": () => {
        stored = stored.filter((b) => b.id !== "day-1");
        return response({ success: true });
      },
    });
    mount("blackout-days");
    await screen.findByText("Holiday");
    fireEvent.change(screen.getByLabelText("Blackout date"), { target: { value: "2026-12-31" } });
    fireEvent.click(screen.getByRole("button", { name: "Block day" }));
    await waitFor(() => expect(held).not.toBeNull());
    // The new Dec 31 row is already listed from the POST reply.
    fireEvent.click(screen.getByRole("button", { name: "Unblock Fri, Dec 25, 2026" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unblock day" }));
    expect(await screen.findByText("Office closed")).toBeInTheDocument();
    held.resolve();
    await settle();
    expect(screen.queryByText("Holiday")).not.toBeInTheDocument();
    expect(screen.getByText("Office closed")).toBeInTheDocument();
  });

  it("a weekly day saved while the list reloads is not undone by the older read", async () => {
    let weekly = [0];
    let held = null;
    let reads = 0;
    override({
      "/admin/schedule/blackout-dates": (options) => {
        if (options.method === "POST") return response({ success: true, blackout: { id: "day-2", date: "2026-12-31", reason: null } });
        reads += 1;
        const body = { blackouts: [{ id: "day-1", date: "2026-12-25", reason: "Holiday" }], weeklyDaysOff: weekly, holidays: [] };
        if (reads !== 2) return response(body);
        held = deferred();
        return held.promise.then(() => response(body));
      },
      "/admin/schedule/blackout-dates/weekly": (options) => {
        weekly = JSON.parse(options.body).daysOff;
        return response({ weeklyDaysOff: weekly });
      },
    });
    mount("blackout-days");
    await screen.findByText("Holiday");
    fireEvent.change(screen.getByLabelText("Blackout date"), { target: { value: "2026-12-31" } });
    fireEvent.click(screen.getByRole("button", { name: "Block day" }));
    await waitFor(() => expect(held).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Sat open weekly" }));
    expect(await screen.findByRole("button", { name: "Sat closed weekly" })).toBeInTheDocument();
    held.resolve();
    await settle();
    expect(screen.getByRole("button", { name: "Sat closed weekly" })).toBeInTheDocument();
  });

  it("a double-clicked Unblock sends one DELETE and shows no false error", async () => {
    const del = deferred();
    let deletes = 0;
    override({
      "/admin/schedule/blackout-dates/day-1": () => {
        deletes += 1;
        // A second DELETE of the same day is a 404 on the real route.
        return deletes === 1 ? del.promise.then(() => response({ success: true })) : response({ error: "Not found" }, 404);
      },
    });
    mount("blackout-days");
    await screen.findByText("Holiday");
    const unblock = screen.getByRole("button", { name: "Unblock Fri, Dec 25, 2026" });
    fireEvent.click(unblock);
    fireEvent.click(unblock); // a second question replaces the first: one pop-up
    fireEvent.click(await screen.findByRole("button", { name: "Unblock day" }));
    await waitFor(() => expect(deletes).toBe(1));
    fireEvent.click(unblock); // the rows wait while the DELETE is out
    del.resolve();
    await waitFor(() => expect(screen.queryByText("Holiday")).not.toBeInTheDocument());
    await settle();
    expect(deletes).toBe(1);
    expect(screen.queryByText("Not found")).not.toBeInTheDocument();
  });

  it.each([
    ["Google Business Profile", "/admin/settings/google/auth-url?location=bradenton"],
    ["LinkedIn", "/admin/settings/linkedin/auth-url"],
  ])("a failed %s connect shows its error in the detail sheet, not a browser alert", async (cardName, path) => {
    vi.stubGlobal("scrollTo", vi.fn());
    const alertSpy = vi.fn();
    vi.stubGlobal("alert", alertSpy);
    override({ [path]: () => response({ error: "Auth service unavailable" }, 500) });
    mount("integrations");
    fireEvent.click(await screen.findByText(cardName));
    const button = await screen.findByRole("button", { name: "Reconnect" });
    fireEvent.click(button);
    expect((await screen.findByText("Connect failed: Auth service unavailable")).closest('[role="alert"]')).not.toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("a link removed while an older reload is out stays removed", async () => {
    const manual = (id, name) => ({ id, key: id, name, url: `https://example.invalid/${id}`, source: "manual", category: "website" });
    let links = [manual("manual-1", "First link"), manual("manual-2", "Second link")];
    let held = null;
    let reads = 0;
    override({
      "/admin/communications/link-library": (options) => {
        if (options.method) return undefined;
        reads += 1;
        const body = { links, lastSyncedAt: null };
        if (reads !== 2) return response(body);
        held = deferred(); // the reload after the first remove
        return held.promise.then(() => response(body));
      },
      "/admin/communications/link-library/manual-1": () => {
        links = links.filter((l) => l.id !== "manual-1");
        return response({ ok: true });
      },
      "/admin/communications/link-library/manual-2": () => {
        links = links.filter((l) => l.id !== "manual-2");
        return response({ ok: true });
      },
    });
    mount("link-library");
    await screen.findByText("Second link");
    // Remove asks first: the way out sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Remove First link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await settle();
    expect(fetch.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Remove First link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove link" }));
    await waitFor(() => expect(held).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Remove Second link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove link" }));
    await waitFor(() => expect(screen.queryByText("Second link")).not.toBeInTheDocument());
    held.resolve();
    await settle();
    expect(screen.queryByText("Second link")).not.toBeInTheDocument();
  });
});

// Settings → Features flip switches (owner 2026-11-06, GATE_SETTINGS_GATE_FLIP):
// a switch only on a flippable row and only when the server says the viewer
// may flip; turning a gate on needs its name typed before Confirm unlocks, and
// Confirm sends exactly the card the preview recorded.
describe("Feature gates flip switch", () => {
  // A switch that was never set is found by search.
  async function mountAndSearch() {
    mount("gates");
    fireEvent.change(await screen.findByLabelText("Search switches"), { target: { value: "synth" } });
  }
  const gates = [
    { name: "GATE_SYNTH_FLIP", set: false, value: null, readByCode: true, description: "Synthetic gate.", inverted: false, readsOn: false, flippable: true, notFlippableReason: null },
    // A strict gate holding "on" reads as off, and the switch says so (codex #7732).
    { name: "GATE_SYNTH_STRICT", set: true, value: "on", readByCode: true, description: "Strict gate.", inverted: false, readsOn: false, flippable: true, notFlippableReason: null },
    { name: "GATE_SYNTH_MODE", set: true, value: "shadow", readByCode: true, description: "Synthetic mode gate.", inverted: false, readsOn: false, flippable: false, notFlippableReason: "Takes a mode, timestamp or list, not just on/off. Set it in Railway." },
  ];
  function stubGates(flipAvailable, commitResponse = response({ success: true, gate: "GATE_SYNTH_FLIP", value: "true", redeployNotice: "Restarting." })) {
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/settings/gates") return response({ gates, flipAvailable });
      if (path === "/admin/settings/gates/GATE_SYNTH_FLIP/preview") return response({
        gate: "GATE_SYNTH_FLIP", description: "Synthetic gate.", currentValue: "unset", newValue: "true",
        redeployNotice: "The portal restarts briefly.", customerFacing: false, prerequisites: [], requireTypedName: true, pendingActionId: "pa-1",
      });
      if (path === "/admin/settings/gates/GATE_SYNTH_FLIP/commit") return commitResponse;
      return response(fixtureFor(url, options));
    });
  }

  it("says that a change restarts the portal, with no code path in it", async () => {
    for (const [flip, how] of [
      [true, "Every change restarts the portal."],
      [false, "Change a switch in Railway. Every change restarts the portal."],
    ]) {
      stubGates(flip);
      mount("gates");
      expect(await screen.findByText(how)).toBeInTheDocument();
      expect(screen.queryByText(/gates-and-env/)).not.toBeInTheDocument();
      cleanup();
    }
  });

  it("shows the summary on the row, the full note under Details and in the confirm dialog", async () => {
    const full = "owner 2026-11-04: Shows the week card. Read at call time via weekCardLive(). Kill = unset.";
    const mock = (path) => (path === "/admin/settings/gates"
      ? { flipAvailable: true, gates: [
        { ...gates[0], description: full, summary: "Shows the week card." },
        { ...gates[1], summary: gates[1].description },
      ] }
      : { gate: "GATE_SYNTH_FLIP", description: full, currentValue: "unset", newValue: "true", redeployNotice: "Restarts.", prerequisites: [], requireTypedName: true, pendingActionId: "pa-1" });
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => {
      const path = String(url).replace(/^\/api/, "");
      return path.startsWith("/admin/settings/gates") ? response(mock(path)) : base(url, options);
    });
    await mountAndSearch();
    expect(await screen.findByText("Shows the week card.")).toBeVisible();
    expect(screen.getByText(full)).not.toBeVisible();
    expect(screen.getByText("Synth flip")).toBeVisible();
    expect(screen.getByText("GATE_SYNTH_FLIP")).not.toBeVisible();
    fireEvent.click(screen.getByLabelText("Details for Synth flip"));
    expect(screen.getByText(full)).toBeVisible();
    expect(screen.getByText("GATE_SYNTH_FLIP")).toBeVisible();
    fireEvent.click(screen.getByRole("switch", { name: "Turn on Synth flip" }));
    expect(await screen.findByText("Restarts.")).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByText(full)).toBeVisible();
  });

  it("uses the name written for staff on the row, the switch and the confirm card", async () => {
    stubGates(true);
    gates[0].label = "Week card";
    try {
      await mountAndSearch();
      fireEvent.change(screen.getByLabelText("Search switches"), { target: { value: "week card" } });
      expect(screen.getByText("Week card")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("switch", { name: "Turn on Week card" }));
      expect(await screen.findByRole("heading", { name: "Turn on Week card" })).toBeInTheDocument();
    } finally {
      delete gates[0].label;
    }
  });

  it("says when an unset gate is on by default", async () => {
    override({ "/admin/settings/gates": () => response({ flipAvailable: false, gates: [
      { ...gates[0], name: "GATE_SYNTH_DEFAULT_ON", readsOn: true },
      gates[0],
    ] }) });
    await mountAndSearch();
    expect(await screen.findByText("Not set, on by default")).toBeInTheDocument();
    expect(screen.getByText("Not set", { exact: true })).toBeInTheDocument();
  });

  it("shows no switches unless the server allows flipping", async () => {
    stubGates(false);
    await mountAndSearch();
    expect(await screen.findByText("Synth flip")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByText(/Takes a mode/)).not.toBeInTheDocument();
  });

  it("turns a gate on only after its name is typed, with the previewed ticket", async () => {
    stubGates(true);
    await mountAndSearch();
    expect(await screen.findByText(/Takes a mode, timestamp or list/)).toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(2);
    expect(screen.getByRole("switch", { name: "Turn on Synth strict" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("switch", { name: "Turn on Synth flip" }));
    expect(await screen.findByText("The portal restarts briefly.")).toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Turn on" });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "GATE_SYNTH_FLIP" } });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);
    expect(await screen.findByText(/GATE_SYNTH_FLIP is now true/)).toBeInTheDocument();
    const commit = fetch.mock.calls.find(([url]) => String(url).endsWith("/GATE_SYNTH_FLIP/commit"));
    expect(JSON.parse(commit[1].body)).toEqual({ pendingActionId: "pa-1", confirmName: "GATE_SYNTH_FLIP" });
    // The server still reports the old value until the redeploy is live: the
    // switch shows what was written, so the next click turns it back off
    // instead of re-requesting "on" (codex #7732).
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(await screen.findByRole("switch", { name: "Turn off Synth flip" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(/Set to true\. It takes effect when Railway finishes restarting/)).toBeInTheDocument();
  });

  // A failed commit may have used up the one-use card on the server, so the
  // dialog must not offer Confirm again on that card (codex #7732).
  it("ends the card after a failed commit instead of offering Confirm again", async () => {
    stubGates(true, response({ error: "The variable changed since the preview.", code: "target_changed" }, 409));
    await mountAndSearch();
    fireEvent.click(await screen.findByRole("switch", { name: "Turn on Synth flip" }));
    expect(await screen.findByText("The portal restarts briefly.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "GATE_SYNTH_FLIP" } });
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(await screen.findByText(/use the switch again to start over/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn on" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("requires explicit blackout override switch + reason when an ET blackout window is active", async () => {
    fetch.mockImplementation(async (url, options = {}) => {
      const path = String(url).replace(/^\/api/, "");
      if (path === "/admin/settings/gates") return response({ gates, flipAvailable: true });
      if (path === "/admin/settings/gates/GATE_SYNTH_FLIP/preview") return response({
        gate: "GATE_SYNTH_FLIP", description: "Synthetic gate.", currentValue: "unset", newValue: "true",
        redeployNotice: "The portal restarts briefly.", customerFacing: false, prerequisites: [], requireTypedName: false,
        pendingActionId: "pa-blk",
        blackoutWindow: { active: true, key: "night_dispatch", label: "3:50–4:20 AM ET daily" },
      });
      if (path === "/admin/settings/gates/GATE_SYNTH_FLIP/commit") {
        return response({ success: true, gate: "GATE_SYNTH_FLIP", value: "true", redeployNotice: "Restarting." });
      }
      return response(fixtureFor(url, options));
    });
    await mountAndSearch();
    fireEvent.click(await screen.findByRole("switch", { name: "Turn on Synth flip" }));
    expect(await screen.findByText(/Production restart blackout window active \(3:50–4:20 AM ET daily\)/)).toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Turn on" });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: /Override blackout window/ }));
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Override reason/), { target: { value: "Emergency rollback" } });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);
    expect(await screen.findByText(/GATE_SYNTH_FLIP is now true/)).toBeInTheDocument();
    const commit = fetch.mock.calls.find(([url]) => String(url).endsWith("/GATE_SYNTH_FLIP/commit"));
    expect(JSON.parse(commit[1].body)).toEqual({
      pendingActionId: "pa-blk",
      confirmName: "",
      overrideBlackout: true,
      overrideReason: "Emergency rollback",
    });
  });
});

describe("Settings hardening (Track 3)", () => {
  it("hides Change password for Google-only hires", async () => {
    const adminFixture = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => (
      String(url).replace(/^\/api/, "") === "/admin/auth/me"
        ? response({
          id: "g-hire", name: "Google Hire", email: "hire@example.invalid", role: "technician",
          hasPassword: false, googleOnly: true, twoStep: { enabled: false },
        })
        : adminFixture(url, options)
    ));
    mount("general");
    expect(await screen.findByRole("link", { name: "Two-step: Off" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Change password/ })).not.toBeInTheDocument();
  });

  it("blocks tab switch when Operating Costs has unsaved changes and user cancels confirmation", async () => {
    mount("operating-costs");
    fireEvent.change(await screen.findByLabelText("Your office hours (per month)"), { target: { value: "1999" } });
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Your own office time", { exact: true })).toBeInTheDocument();
    expect(screen.getByLabelText("Your office hours (per month)")).toHaveValue(1999);
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Signed in as")).toBeInTheDocument();
  });

  it("shows GBP OAuth error banner and strips OAuth query params via history.replaceState", async () => {
    const replaceSpy = vi.spyOn(window.history, "replaceState");
    window.history.pushState({}, "", "/admin/settings?tab=integrations&gbpOAuth=error&linkedinOAuth=success");
    try {
      mount("integrations");
      expect(await screen.findByText(/Google Business Profile connection didn't complete/)).toBeInTheDocument();
      expect(screen.getByText(/LinkedIn connected\./)).toBeInTheDocument();
      expect(replaceSpy).toHaveBeenCalled();
      expect(window.location.search).toBe("?tab=integrations");
    } finally {
      replaceSpy.mockRestore();
      window.history.pushState({}, "", "/");
    }
  });

  it("clears token and redirects to /admin/login preserving ?next= on 401", async () => {
    const removeItem = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => "expired-token", removeItem, length: 0, key: () => null });
    const prevHref = window.location.href;
    const loc = { pathname: "/admin/settings", search: "?tab=gates", hash: "", href: prevHref };
    vi.stubGlobal("location", loc);
    fetch.mockImplementation(async (url, options = {}) => (
      String(url).replace(/^\/api/, "") === "/admin/auth/me"
        ? response({ error: "Expired" }, 401)
        : response(fixtureFor(url, options))
    ));
    mount("gates");
    await waitFor(() => expect(removeItem).toHaveBeenCalledWith("waves_admin_token"));
    expect(loc.href).toBe(`/admin/login?next=${encodeURIComponent("/admin/settings?tab=gates")}`);
  });

  it("omits dead Reports controls and honors Show address / Show service date in the preview", async () => {
    mount("service-reports");
    await screen.findByText("Service coverage", { exact: true });
    expect(screen.queryByLabelText("Default layout")).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /Show technician notes/ })).not.toBeInTheDocument();
    const precision = screen.getByLabelText("Map");
    expect([...precision.options].map((o) => o.value)).toEqual(["exact", "hidden"]);

    expect(screen.getByText("742 Sample Palm Way, Bradenton, FL 34202")).toBeInTheDocument();
    expect(screen.getByText("Sunday, May 17, 2026")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Show address" }));
    expect(screen.queryByText("742 Sample Palm Way, Bradenton, FL 34202")).not.toBeInTheDocument();
    expect(screen.getByText("Sunday, May 17, 2026")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Show service date" }));
    expect(screen.queryByText("Sunday, May 17, 2026")).not.toBeInTheDocument();
  });
});

describe("Settings audit polish (PR C)", () => {
  it("shows the switches that are set, and search finds the rest by plain name, stored name or description", async () => {
    override({
      "/admin/settings/gates": () => response({
        flipAvailable: false,
        gates: [
          { name: "GATE_ALPHA_SMS", set: true, value: "true", readsOn: true, readByCode: true, description: "Alpha billing flow" },
          { name: "GATE_BETA_MAIL", set: false, value: null, readsOn: false, readByCode: true, description: "Seasonal postcards" },
        ],
      }),
    });
    mount("gates");
    expect(await screen.findByText("Alpha text")).toBeInTheDocument();
    expect(screen.queryByText("Beta mail")).not.toBeInTheDocument();
    expect(screen.getByText("1 on. Search finds the 1 not set.")).toBeInTheDocument();
    expect(screen.getByText("On")).toBeInTheDocument();

    const search = screen.getByLabelText("Search switches");
    for (const words of ["postcards", "beta mail", "GATE_BETA_MAIL"]) {
      fireEvent.change(search, { target: { value: words } });
      expect(screen.queryByText("Alpha text")).not.toBeInTheDocument();
      expect(screen.getByText("Beta mail")).toBeInTheDocument();
      expect(screen.getByText("1 of 2 switches")).toBeInTheDocument();
    }

    fireEvent.change(search, { target: { value: "nonexistent-xyz" } });
    expect(screen.getByText(/No switches match/)).toBeInTheDocument();
  });

  it("retries Day start on failed load and warns on unsaved tab switch", async () => {
    let reads = 0;
    override({
      "/admin/schedule/departure-time": (options) => {
        if (options.method === "PUT") return response({ success: true, departureTime: "07:00", inUse: true });
        reads += 1;
        return reads === 1
          ? response({ error: "Day start read failed" }, 500)
          : response({ departureTime: "07:30", saved: true, inUse: true });
      },
    });
    mount("day-start");
    expect(await screen.findByText(/Could not load Day start settings\. Day start read failed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const select = await screen.findByLabelText("Van leaves at");
    expect(select).toHaveValue("07:30");
    // A time that is in use says nothing more; only "Not in use yet" is worth a line.
    expect(screen.queryByText(/in use/i)).not.toBeInTheDocument();

    fireEvent.change(select, { target: { value: "07:00" } });
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Van leaves at")).toHaveValue("07:00");
  });

  it("asks confirmation before restoring defaults on both report cards", async () => {
    const resetCalls = [];
    override({
      "/admin/settings/visit-timeline/reset": () => {
        resetCalls.push("visit-timeline");
        return response({ config: visitTimeline });
      },
      "/admin/settings/service-coverage/reset": () => {
        resetCalls.push("service-coverage");
        return response({ config: serviceCoverage });
      },
    });
    mount("service-reports");
    await screen.findByText("Service coverage", { exact: true });

    // Cancel Visit Timeline restore -> no POST sent
    fireEvent.click(screen.getAllByRole("button", { name: "Restore defaults" })[0]);
    expect(await screen.findByText(/Restore visit timeline settings to their defaults/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(resetCalls).toEqual([]);

    // Confirm Service Coverage restore -> POST sent
    fireEvent.click(screen.getAllByRole("button", { name: "Restore defaults" })[1]);
    expect(await screen.findByText(/Restore service coverage settings to their defaults/)).toBeInTheDocument();
    const confirmBtns = screen.getAllByRole("button", { name: "Restore defaults" });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);
    await screen.findByText("Service coverage settings restored to defaults.");
    expect(resetCalls).toEqual(["service-coverage"]);
  });

  it("shows expiring_soon on IntegrationsHubTab", async () => {
    override({
      "/admin/integrations/health": () => response({
        generatedAt: "2026-12-21T00:00:00.000Z",
        integrations: [
          {
            id: "sendgrid",
            category: "Messaging",
            name: "SendGrid",
            description: "Email",
            env: [],
            gates: [],
            health: { status: "expiring_soon", label: "Expiring soon", reason: "Expires soon.", children: [] },
          },
        ],
      }),
      "/admin/kb/tokens/status": () => response({
        tokens: [
          { id: 1, platform: "beehiiv", env_var_name: "BEEHIIV_API_KEY", status: "not_configured" },
          { id: 2, platform: "gbp_lwr", env_var_name: "GBP_LWR", status: "expiring-soon" },
        ],
      }),
    });
    mount("integrations");
    expect(await screen.findByText("SendGrid")).toBeInTheDocument();
    expect(await screen.findByText("Expires soon.")).toBeInTheDocument();
    expect(screen.getAllByText("Expiring soon").length).toBeGreaterThanOrEqual(1);
  });
});

describe("Settings function fixes (2026-12-28 audit)", () => {
  // Mounts the page with a probe, so a test can read the address the router holds.
  function mountAt(path) {
    let location;
    const Probe = () => { location = useLocation(); return null; };
    render(<MemoryRouter initialEntries={[path]}><SettingsPage /><Probe /></MemoryRouter>);
    return () => location.search;
  }
  const recordedLeaves = () => trackAdminPageView.mock.calls.map(([view]) => view.search);

  it("a tab tap puts the leaf in the address, records it once, and that address opens the leaf again", async () => {
    const search = mountAt("/admin/settings");
    await screen.findByText("Signed in as");
    trackAdminPageView.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Scheduling" }));
    expect(await screen.findByText("Weekly days off")).toBeInTheDocument();
    expect(search()).toBe("?tab=blackout-days");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByLabelText("Van leaves at")).toBeInTheDocument();
    expect(search()).toBe("?tab=day-start");
    expect(recordedLeaves()).toEqual(["?tab=blackout-days", "?tab=day-start"]);
    // A reload, a shared link and a reopened phone tab all start from that address.
    cleanup();
    _resetAdminReadCacheForTests();
    mount("day-start");
    expect(await screen.findByLabelText("Van leaves at")).toBeInTheDocument();
  });

  it("Account carries no ?tab=, and leaving a leaf drops that leaf's own words from the address", async () => {
    const search = mountAt("/admin/settings?passwordChanged=1");
    expect(await screen.findByText("Password updated. Older staff sessions have been signed out.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Links" }));
    expect(await screen.findByText("Link library")).toBeInTheDocument();
    expect(search()).toBe("?tab=link-library");
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(await screen.findByText("Signed in as")).toBeInTheDocument();
    expect(search()).toBe("");
    expect(screen.queryByText(/Password updated/)).not.toBeInTheDocument();
  });

  it("a category tap writes a fresh address, without the sign-in return words the hub already read", async () => {
    const search = mountAt("/admin/settings?tab=integrations&gbpOAuth=success&location=bradenton");
    await screen.findByText("Synthetic provider");
    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));
    await waitFor(() => expect(search()).toBe("?tab=integrations&category=messaging"));
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    await waitFor(() => expect(search()).toBe("?tab=integrations"));
  });

  it("a refused leave keeps the leaf, its address and the unsaved change", async () => {
    const search = mountAt("/admin/settings?tab=service-reports");
    fireEvent.click(await screen.findByRole("switch", { name: "Technician en route" }));
    trackAdminPageView.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Scheduling" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(search()).toBe("?tab=service-reports");
    expect(screen.getByRole("switch", { name: "Technician en route" })).not.toBeChecked();
    expect(recordedLeaves()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Scheduling" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Weekly days off")).toBeInTheDocument();
    expect(search()).toBe("?tab=blackout-days");
  });

  it("a typed draft link asks before the tab is left", async () => {
    const search = mountAt("/admin/settings?tab=link-library");
    fireEvent.change(await screen.findByLabelText(/Link name/), { target: { value: "Draft link" } });
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(await screen.findByText("You have unsaved changes. Leave without saving?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(search()).toBe("?tab=link-library");
    expect(screen.getByLabelText(/Link name/)).toHaveValue("Draft link");
  });

  it("the minimum reliable duration can be retyped, and an empty box is never saved", async () => {
    const puts = [];
    override({
      "/admin/settings/visit-timeline": (options) => {
        if (options.method !== "PUT") return undefined;
        puts.push(JSON.parse(options.body).config);
        return response({ config: puts[puts.length - 1] });
      },
    });
    mount("service-reports");
    const box = await screen.findByLabelText("Shortest time to show (minutes)");
    expect(box).toHaveValue(5);
    fireEvent.change(box, { target: { value: "" } });
    expect(box).toHaveValue(null);
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter the minimum reliable duration in minutes.");
    expect(puts).toHaveLength(0);
    fireEvent.change(box, { target: { value: "8" } });
    expect(box).toHaveValue(8);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[0]);
    expect(await screen.findByText("Visit timeline settings saved.")).toBeInTheDocument();
    expect(puts).toHaveLength(1);
    expect(puts[0].minimumDurationMinutes).toBe(8);
    // An edit after a save takes the "saved" line away: it must not sit over unsaved changes.
    fireEvent.change(box, { target: { value: "9" } });
    expect(screen.queryByText("Visit timeline settings saved.")).not.toBeInTheDocument();
  });

  it("Restore shows its spinner on Restore, and Save only waits", async () => {
    const held = deferred();
    override({ "/admin/settings/visit-timeline/reset": () => held.promise.then(() => response({ config: visitTimeline })) });
    mount("service-reports");
    await screen.findByLabelText("Shortest time to show (minutes)");
    fireEvent.click(screen.getAllByRole("button", { name: "Restore defaults" })[0]);
    const asked = await screen.findAllByRole("button", { name: "Restore defaults" });
    fireEvent.click(asked[asked.length - 1]);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Restore defaults" })[0]).toHaveAttribute("aria-busy", "true"));
    const save = screen.getAllByRole("button", { name: "Save" })[0];
    expect(save).toBeDisabled();
    expect(save).not.toHaveAttribute("aria-busy", "true");
    held.resolve();
    expect(await screen.findByText("Visit timeline settings restored to defaults.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Save" })[0]).toBeEnabled();
  });

  it("a failed system status read says so once with Retry, and a database that is down still shows", async () => {
    let reads = 0;
    override({
      "/health": () => {
        reads += 1;
        if (reads === 1) throw new TypeError("Failed to fetch");
        return response({ status: "degraded", environment: "synthetic", database: "unavailable", timestamp: "2026-09-11T12:00:00.000Z" }, 503);
      },
    });
    mount("system");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load system status.");
    expect(screen.queryByText("Environment")).not.toBeInTheDocument();
    expect(screen.queryByText("\u2014")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    // The server's words read as words, and what is wrong is red.
    expect(await screen.findByText("Degraded")).toHaveClass("text-alert-fg");
    expect(screen.getByText("Unavailable")).toHaveClass("text-alert-fg");
    expect(screen.getByText("Synthetic")).not.toHaveClass("text-alert-fg");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("Unblock asks first, and Cancel leaves the day blocked", async () => {
    let deletes = 0;
    override({ "/admin/schedule/blackout-dates/day-1": () => { deletes += 1; return response({ success: true }); } });
    mount("blackout-days");
    await screen.findByText("Holiday");
    fireEvent.click(screen.getByRole("button", { name: "Unblock Fri, Dec 25, 2026" }));
    expect(await screen.findByText("Unblock Fri, Dec 25, 2026?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    expect(deletes).toBe(0);
    expect(screen.getByText("Holiday")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Unblock Fri, Dec 25, 2026" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unblock day" }));
    await waitFor(() => expect(screen.queryByText("Holiday")).not.toBeInTheDocument());
    expect(deletes).toBe(1);
  });

  it("a failed usage read has a Retry that reads again", async () => {
    let reads = 0;
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => {
      if (!String(url).includes("/admin/usage/summary?")) return base(url, options);
      reads += 1;
      return reads === 1 ? response({ error: "Usage read failed" }, 500) : base(url, options);
    });
    mount("usage");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load usage data.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/12 page views across 4 active days/)).toBeInTheDocument();
    expect(reads).toBe(2);
  });
});

describe("Settings look pass (2026-12-28 audit)", () => {
  it("a failed switch read says so once in red, and Retry reads again", async () => {
    let reads = 0;
    override({
      "/admin/settings/gates": () => {
        reads += 1;
        return reads === 1
          ? response({ error: "Switch read failed" }, 500)
          : response({ flipAvailable: false, gates: [{ name: "GATE_ALPHA_SMS", set: true, value: "true", readsOn: true, readByCode: true, description: "Alpha billing flow" }] });
      },
    });
    mount("gates");
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load switches. Switch read failed");
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Alpha text")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("a healthy system reads OK in plain ink, with Tool health in the card's header", async () => {
    mount("system");
    expect(await screen.findByText("OK")).not.toHaveClass("text-alert-fg");
    const header = screen.getByText("System info").parentElement;
    expect(within(header).getByRole("link", { name: "Tool health" })).toHaveAttribute("href", "/admin/tool-health");
  });

  it("a failed weekly save says so under the weekday chips, and a failed holiday save in that holiday's row", async () => {
    override({
      "/admin/schedule/blackout-dates/weekly": () => response({ error: "Weekly save failed" }, 500),
      "/admin/schedule/blackout-dates/holidays": () => response({ error: "Holiday save failed" }, 500),
    });
    mount("blackout-days");
    await screen.findByText("Holiday");
    const after = (first, second) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

    fireEvent.click(screen.getByRole("button", { name: "Sat open weekly" }));
    const weekly = await screen.findByText("Weekly save failed");
    // The chip went back, and the line sits between the chips and the holidays.
    expect(screen.getByRole("button", { name: "Sat open weekly" })).toBeEnabled();
    expect(after(screen.getByRole("button", { name: "Sat open weekly" }), weekly)).toBe(true);
    expect(after(weekly, screen.getByText("Holidays"))).toBe(true);

    fireEvent.click(screen.getByRole("switch", { name: "Christmas closed" }));
    const holiday = await screen.findByText("Holiday save failed");
    expect(screen.queryByText("Weekly save failed")).not.toBeInTheDocument();
    const row = holiday.closest('[role="alert"]').parentElement;
    expect(within(row).getByRole("switch", { name: "Christmas closed" })).toBeEnabled();
    expect(within(row).getByRole("switch", { name: "Christmas closed" })).not.toBeChecked();
    expect(within(row).queryByText("Thanksgiving")).not.toBeInTheDocument();
  });

  it("blocking a day comes first on the tab, and its error stays under the form", async () => {
    override({ "/admin/schedule/blackout-dates": (options) => (options.method === "POST" ? response({ error: "Day save failed" }, 500) : undefined) });
    mount("blackout-days");
    await screen.findByText("Holiday");
    const after = (first, second) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(screen.getByRole("button", { name: "Block day" }), screen.getByText("Weekly days off"))).toBe(true);
    expect(after(screen.getByText("Weekly days off"), screen.getByText("Holidays"))).toBe(true);
    fireEvent.change(screen.getByLabelText("Blackout date"), { target: { value: "2026-12-31" } });
    fireEvent.click(screen.getByRole("button", { name: "Block day" }));
    const failed = await screen.findByText("Day save failed");
    expect(after(screen.getByRole("button", { name: "Block day" }), failed)).toBe(true);
    expect(after(failed, screen.getByText("Weekly days off"))).toBe(true);
  });

  it("a target's name carries no dash", async () => {
    mount("kpi-targets");
    expect(await screen.findByLabelText("Autopay coverage of recurring plans (%) target")).toBeInTheDocument();
    for (const label of Object.values(KPI_METRIC_LABELS)) expect(label).not.toMatch(/[\u2014\u2013]| - /);
  });

  it("a blank target is refused by name, and a target nobody changed shows no filler words", async () => {
    const [metric, label] = Object.entries(KPI_METRIC_LABELS)[0];
    const sent = [];
    override({ "/admin/kpi-targets": (options) => { if (options.method === "PUT") sent.push(options.body); return undefined; } });
    mount("kpi-targets");
    const box = await screen.findByLabelText(`${label} target`);
    expect(screen.queryByText("seeded")).not.toBeInTheDocument();
    expect(screen.queryByText("no target set")).not.toBeInTheDocument();
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(`Enter a target for ${label}.`);
    expect(sent).toEqual([]);
    expect(metric).toBeTruthy();
  });

  it("a new link's notice names it, and the add form asks for nothing in grey words", async () => {
    mount("link-library");
    const name = await screen.findByLabelText(/Link name/);
    expect(name.closest("form").querySelectorAll("[placeholder]")).toHaveLength(0);
    fireEvent.change(name, { target: { value: "Termite video" } });
    fireEvent.change(screen.getByLabelText(/Link URL/), { target: { value: "https://example.invalid/termite" } });
    fireEvent.click(screen.getByRole("button", { name: "Add link" }));
    expect(await screen.findByText("Termite video added.")).toBeInTheDocument();
  });

  it("a library with no saved links shows no 'no match' line, and a search with no matches still says so", async () => {
    override({ "/admin/communications/link-library": (options) => (options.method ? undefined : response({ links: [], lastSyncedAt: null })) });
    mount("link-library");
    expect(await screen.findByText("0 links")).toBeInTheDocument();
    expect(screen.queryByText(/No links match/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search links"), { target: { value: "termite" } });
    expect(screen.getByText(/No links match/)).toBeInTheDocument();
  });
});
