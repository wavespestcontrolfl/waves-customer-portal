// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { AdminPortalShellContext } from "../../components/tech/fieldPortal";
import { ProductWarningsProvider } from "../../components/ProductWarnings";
import { ProtocolPanel } from "./SchedulePage";

const service = {
  id: "visit-fixture-a", customerId: "customer-fixture-a",
  serviceType: "Lawn Care", customerName: "Fixture account",
  lawnType: "St. Augustine", lawnSqft: 10000,
};
const reply = (body, status = 200) => Promise.resolve({
  ok: status < 400, status, json: async () => body,
});
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture(url, label = "Current") {
  const path = new URL(url, "http://localhost").pathname;
  // The job card is gate-off here (GATE_JOB_CARD unset): the legacy tabs render.
  if (path.includes("/protocols/job-card/")) return { enabled: false };
  if (path.endsWith("/turf-profile")) return { profile: { track_key: "A_St_Aug_Sun", lawn_sqft: 10000 } };
  if (path.endsWith("/programs")) return { track: { name: `${label} lawn program`, notes: [], visits: [] } };
  if (path.endsWith("/lawn-mix")) return {
    month: "Jul", visit: { visit: 7 }, areaSqft: 10000,
    equipment: { systemName: "Fixture calibrated rig", carrierGalPer1000: 2 },
    items: [{ raw: "Fixture selected product", product: { name: `${label} mix product` }, jobMix: { amount: 2.9, amountUnit: "oz" }, fullTankMix: { amount: 5.8, amountUnit: "oz" } }],
  };
  // The Plan tab's lawn plan read (GET /admin/treatment-plans/:id), unused by these cases.
  if (path.includes("/treatment-plans/")) return { plan: { propertyGate: {}, protocol: { base: [], conditional: [] } } };
  if (path.endsWith("/home-note")) return { note: null, editable: true, customerId: service.customerId };
  if (path.endsWith("/visit-notes")) return { lines: [], contact: null, offers: [] };
  if (path.includes("/admin/access-codes/visits/")) return { accessCodes: [] };
  throw new Error(`Unexpected request: ${path}`);
}

beforeEach(() => {
  // Exercise the real panel and its HTTP error handling; no request leaves the test.
  vi.stubGlobal("fetch", vi.fn((url) => reply(fixture(url))));
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("ProtocolPanel while the job card is read", () => {
  const card = {
    enabled: true, serviceId: service.id, serviceLine: "lawn", strip: { name: "Fixture account", program: "Lawn Care" },
    products: [], addons: [], planBlocks: [], sprayCheck: { window: "not_today" }, tank: { calibrated: false, reason: "Fixture rig unavailable" },
  };
  const open = async (visit = service) => {
    const wait = deferred();
    fetch.mockImplementation((url) => (url.includes("/protocols/job-card/") ? wait.promise : reply(fixture(url))));
    await act(async () => { render(<ProtocolPanel service={visit} onClose={() => {}} />); });
    return (body, status) => act(async () => { wait.resolve(await reply(body, status)); });
  };

  it("has Ask and Diagnose in place, locked, so nothing under them moves when the card arrives", async () => {
    const answer = await open();
    const diagnose = screen.getByRole("button", { name: "Diagnose" });
    const ask = screen.getByPlaceholderText("Ask about this stop");
    expect(diagnose).toBeDisabled();
    expect(ask).toBeDisabled();
    await answer(card);
    expect(screen.getByRole("button", { name: "Diagnose" })).toBe(diagnose);
    expect(screen.getByPlaceholderText("Ask about this stop")).toBe(ask);
    expect(diagnose).toBeEnabled();
    expect(ask).toBeEnabled();
  });

  it("has no Diagnose on a visit whose card will have none", async () => {
    await open({ ...service, serviceType: "Mosquito Control" });
    expect(screen.queryByRole("button", { name: "Diagnose" })).toBeNull();
  });

  it("takes both away when the card cannot be read", async () => {
    const answer = await open();
    await answer({ error: "x" }, 503);
    expect(screen.queryByRole("button", { name: "Diagnose" })).toBeNull();
    expect(screen.queryByPlaceholderText("Ask about this stop")).toBeNull();
  });
});

describe("ProtocolPanel mix previews", () => {
  it("uses the server-selected procedure when enabled and shows its steps in place without the annual calendar", async () => {
    vi.stubGlobal('scrollTo', vi.fn());
    fetch.mockImplementation((url) => reply(url.includes('/protocols/job-card/') ? {
      enabled: true, serviceId: service.id, strip: { name: 'Fixture account', program: 'Lawn Care' }, products: [], addons: [], planBlocks: [],
      sprayCheck: { window: 'not_today' }, tank: { calibrated: false, reason: 'Fixture rig unavailable' },
      protocol: { enabled: true, procedure: { name: 'Published fixture protocol', source: 'Published protocol · version 3', title: 'September visit', objective: 'Record current conditions.', visitNotes: [], steps: ['Inspect the marked area.'], conditional: [], notes: ['Read the source notes.'] }, addons: [] },
    } : fixture(url)));
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
    const steps = within(await screen.findByRole('region', { name: 'Steps' }));
    for (const text of ['September visit', 'Inspect the marked area.']) expect(steps.getByText(text)).toBeVisible();
    fireEvent.click(steps.getByText('Protocol notes'));
    expect(steps.getByText('Read the source notes.')).toBeInTheDocument();
    expect(screen.queryByText('Full year')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tank' })).toBeVisible();
  });

  it("shows labeled optional quantities and prefers actual quantities for selected products", async () => {
    fetch.mockImplementation((url) => {
      const body = fixture(url);
      if (url.includes("/lawn-mix")) {
        body.items = [
          { raw: "Base instruction", selected: true, product: { name: "Selected product" }, jobMix: { amount: 30, amountUnit: "fl_oz" }, fullTankMix: { amount: 60, amountUnit: "fl_oz" }, plannedMix: { amount: 999, amountUnit: "fl_oz" }, plannedFullTankMix: { amount: 1998, amountUnit: "fl_oz" } },
          { raw: "If rescue is needed", selected: false, product: { name: "Rescue product" }, jobMix: null, fullTankMix: null, plannedMix: { amount: 2.9, amountUnit: "oz" }, plannedFullTankMix: { amount: 5.8, amountUnit: "oz" } },
          { raw: "Premium option", selected: false, product: { name: "Premium product" }, jobMix: null, fullTankMix: null, plannedMix: { amount: 90, amountUnit: "fl_oz" }, plannedFullTankMix: { amount: 180, amountUnit: "fl_oz" } },
        ];
      }
      return reply(body);
    });
    render(<ProtocolPanel service={service} onClose={() => {}} />);
    const selected = within(await screen.findByRole("group", { name: "Selected product" }));
    expect(selected.getByText("30 fl oz")).toBeVisible();
    expect(selected.getByText("60 fl oz/tank")).toBeVisible();
    expect(selected.queryByText("Optional preview")).not.toBeInTheDocument();
    expect(selected.queryByText(/999|1998/)).not.toBeInTheDocument();
    const rescue = within(screen.getByRole("group", { name: "Rescue product" }));
    expect(rescue.getByText("Optional preview")).toBeVisible();
    expect(rescue.getByText("If rescue is needed")).toBeVisible();
    expect(rescue.getByText("2.9 oz")).toBeVisible();
    expect(rescue.getByText("5.8 oz/tank")).toBeVisible();
    const premium = within(screen.getByRole("group", { name: "Premium product" }));
    expect(premium.getByText("Optional preview")).toBeVisible();
    expect(premium.getByText("90 fl oz")).toBeVisible();
    expect(premium.getByText("180 fl oz/tank")).toBeVisible();
    // Previewing does not select products or submit applications.
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(fetch.mock.calls.every(([, options]) => !options.method || options.method === "GET")).toBe(true);
  });

  it.each([
    ["SKIP instruction", null],
    ["Missing calibration", { code: "missing_calibration", message: "No active calibration. Quantities withheld." }],
    ["Expired calibration", { code: "expired_calibration", message: "Calibration expired. Quantities withheld." }],
  ])("keeps %s quantities unavailable without inventing a preview", async (label, warning) => {
    fetch.mockImplementation((url) => {
      const body = fixture(url);
      if (url.includes("/lawn-mix")) {
        body.items = [{ raw: label, selected: false, product: { name: "Unavailable product" }, jobMix: null, fullTankMix: null, plannedMix: null, plannedFullTankMix: null }];
        body.warnings = warning ? [warning] : [];
      }
      return reply(body);
    });
    render(<ProtocolPanel service={service} onClose={() => {}} />);
    const row = within(await screen.findByRole("group", { name: "Unavailable product" }));
    expect(row.getByText(label)).toBeVisible();
    expect(row.getByText("—")).toBeVisible();
    expect(row.getByText("— /tank")).toBeVisible();
    expect(row.queryByText("Optional preview")).not.toBeInTheDocument();
    expect(screen.queryByText("2.9 oz")).not.toBeInTheDocument();
    if (warning) expect(screen.getByText(warning.message, { exact: false })).toBeVisible();
  });
});

describe("ProtocolPanel tree & shrub stop", () => {
  it("shows each product's rate on the Job tab and sends the open card with a question", async () => {
    const row = { product: "Snapshot 2.5TG", productId: "p-snap", where: "Planting beds", dose: "2.3, 3.45 or 4.6 lb per 1,000 sq ft, by weed" };
    fetch.mockImplementation((url) => {
      if (url.endsWith("/intelligence-bar/query")) return reply({ response: "Fixture answer" });
      if (url.includes("/protocols/match")) return reply({ program: null });
      return reply(url.includes("/protocols/job-card/") ? {
        enabled: true, serviceId: service.id, strip: { name: "Fixture account" }, visit: { month: "Dec" }, addons: [], planBlocks: [], hideTank: true,
        products: [{ id: "p-snap", name: "Snapshot 2.5TG", verdict: "ok", planned: null }], sprayCheck: { window: "not_today" },
        protocol: { enabled: true, addons: [], procedure: { name: "Fixture program", steps: [], visitNotes: [], conditional: [], notes: [], mixRates: [row] } },
      } : fixture(url));
    });
    render(<ProtocolPanel service={{ ...service, serviceType: "Tree & Shrub Care" }} onClose={() => {}} />);
    expect(await screen.findByText(row.dose)).toBeVisible();
    fireEvent.change(screen.getByLabelText("Ask Waves AI"), { target: { value: "What is the rate" } });
    fireEvent.keyDown(screen.getByLabelText("Ask Waves AI"), { key: "Enter" });
    expect(await screen.findByText("Fixture answer")).toBeVisible();
    const sent = JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith("/query"))[1].body);
    expect(sent.pageData).toMatchObject({ appointment_id: service.id, visit_protocol: { month: "Dec", products: [{ product: row.product, rates: [{ amounts: [row.dose] }] }] } });
  });
});

describe("ProtocolPanel independent request failures", () => {
  it("keeps the admin theme on the one screen", async () => {
    const procedure = {
      name: "Fixture service", steps: ["Read the visit notes."], visitNotes: [], safety: [], conditional: [], notes: [],
    };
    fetch.mockImplementation((url) => reply(url.includes("/protocols/job-card/") ? {
      enabled: true, serviceId: service.id, strip: { name: "Fixture account" }, addons: [], planBlocks: [],
      products: [{ id: "sample", name: "Fixture product", verdict: "caution", verdictLevel: "warning", verdictReason: "rain 85% at 2 pm" }],
      sprayCheck: { window: "not_today" }, hideTank: true,
      protocol: { enabled: true, procedure, addons: [] },
    } : fixture(url)));
    render(
      <AdminPortalShellContext.Provider value="admin-shell-v2">
        <ProtocolPanel service={{ ...service, serviceType: "Pest Control" }} onClose={() => {}} />
      </AdminPortalShellContext.Provider>,
    );
    expect((await screen.findByRole("region", { name: "Steps" })).closest(".admin-shell-v2")).not.toBeNull();
    expect(screen.getByRole("button", { name: /Spray check/i })).toBeVisible();
  });

  it("shows a pest stop as one screen with no tabs and skips legacy tab fetches", async () => {
    fetch.mockImplementation((url) => reply(url.includes("/protocols/job-card/") ? {
      enabled: true, serviceId: service.id, serviceLine: "pest",
      strip: { name: "Fixture account", program: "Quarterly Pest Control" },
      products: [], addons: [], planBlocks: [],
      sprayCheck: { window: "not_today" },
      tank: { calibrated: true, source: "rig", carrierGalPer1000: 2, rigs: [{ equipmentSystemId: "sys-3", name: "FlowZone Typhoon 3.0 #1", tankCapacityGal: 4 }] },
      protocol: { enabled: true, procedure: { name: "Pest Protocol", title: "Visit 1", steps: ["Sweep eaves."], visitNotes: [], conditional: [], notes: [] }, addons: [] },
    } : fixture(url)));
    await act(async () => { render(<ProtocolPanel service={{ ...service, serviceType: "Quarterly Pest Control" }} onClose={() => {}} />); });
    expect(await screen.findByText("Sweep eaves.")).toBeVisible();
    for (const removed of ["Job", "Protocol", "Overview", "Pressure", "Guide", "Scripts", "Equipment", "Plan"]) {
      expect(screen.queryByRole("button", { name: new RegExp(`^${removed}`) })).not.toBeInTheDocument();
    }
    const called = fetch.mock.calls.map(([url]) => new URL(url, "http://localhost").pathname);
    for (const dead of ["/photos/relevant", "/seasonal-index", "/scripts", "/equipment"]) {
      expect(called.some((p) => p.endsWith(dead))).toBe(false);
    }
    // Pest stops show 4 gal | 1 gal presets (no 110 gal preset).
    fireEvent.click(screen.getByRole("button", { name: "Tank" }));
    expect(screen.getByRole("button", { name: "4 gal" })).toBeVisible();
    expect(screen.getByRole("button", { name: "1 gal" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "110 gal" })).not.toBeInTheDocument();
  });

  it("offers 4 gal and 1 gal, never 110, on a tree and shrub stop", async () => {
    fetch.mockImplementation((url) => reply(url.includes("/protocols/job-card/") ? {
      enabled: true, serviceId: service.id, serviceLine: "tree_shrub", strip: { name: "Fixture account", program: "Tree & Shrub Care" },
      products: [], addons: [], planBlocks: [], sprayCheck: { window: "not_today" }, tank: { calibrated: true, source: "rig", rigs: [] },
    } : fixture(url)));
    await act(async () => { render(<ProtocolPanel service={{ ...service, serviceType: "Tree & Shrub Care" }} onClose={() => {}} />); });
    fireEvent.click(await screen.findByRole("button", { name: "Tank" }));
    expect(screen.getByRole("button", { name: "4 gal" })).toBeVisible();
    expect(screen.getByRole("button", { name: "1 gal" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "110 gal" })).not.toBeInTheDocument();
  });

  it("hides Tank and Spray check on non-spray assessments while keeping heat safety visible", async () => {
    fetch.mockImplementation((url) => reply(url.includes("/protocols/job-card/") ? {
      enabled: true, serviceId: service.id, serviceLine: "other",
      hideTank: true, hideSprayCheck: true,
      strip: { name: "Fixture account", program: "Waves Assessment" },
      products: [], addons: [], planBlocks: [],
      sprayCheck: { window: "today", heatSafety: { level: "high", text: "Heat index 104°F — take water breaks." } },
      tank: { calibrated: false, reason: "No carrier rate on file", rigs: [] },
      protocol: { enabled: true, procedure: { name: "Assessment", title: "Walkthrough", steps: ["Walk property."], visitNotes: [], conditional: [], notes: [] }, addons: [] },
    } : fixture(url)));
    await act(async () => { render(<ProtocolPanel service={{ ...service, serviceType: "Waves Assessment" }} onClose={() => {}} />); });
    expect(await screen.findByTestId("job-card-heat-safety")).toHaveTextContent("Heat index 104°F");
    expect(screen.queryByText("Spray check")).not.toBeInTheDocument();
    expect(screen.queryByText("Tank")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Search a product to mix")).not.toBeInTheDocument();
  });

  it("retains mix and calibration when the annual program fails, then restores the calendar on retry", async () => {
    let failProgram = true;
    fetch.mockImplementation((url) => url.includes("/programs") && failProgram
      ? reply({}, 503) : reply(fixture(url)));
    render(<ProtocolPanel service={service} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: Lawn protocol.");
    expect(screen.getByText("Lawn protocol unavailable")).toBeVisible();
    expect(screen.getByText("Current mix product")).toBeVisible();
    expect(screen.getByText("2.9 oz")).toBeVisible();
    expect(screen.getByText("5.8 oz/tank")).toBeVisible();
    expect(screen.getByText(/Fixture calibrated rig/)).toBeVisible();
    expect(screen.queryByText("Full year")).not.toBeInTheDocument();

    failProgram = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Full year")).toBeVisible();
    expect(screen.getByText("Current mix product")).toBeVisible();
    expect(screen.queryByText("Lawn protocol unavailable")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says once, in red and without a box, that the service protocol failed when retry removes the matched non-lawn protocol", async () => {
    let retry = false;
    fetch.mockImplementation((url) => {
      if (url.includes("/match?")) return retry ? reply({}, 503)
        : reply({ program: { name: "Fixture pest protocol", notes: [], visits: [] } });
      return reply(fixture(url));
    });
    render(<ProtocolPanel service={{ ...service, serviceType: "Pest Control" }} onClose={() => {}} />);
    expect(await screen.findByText("Fixture pest protocol")).toBeVisible();
    retry = true;
    fetch.mockImplementation((url) => url.includes("/match?") ? reply({}, 503) : reply(fixture(url)));
    // Switching visits triggers a reload where /match fails.
    cleanup();
    render(<ProtocolPanel service={{ ...service, id: "visit-fixture-b", serviceType: "Pest Control" }} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: Service protocol.");
    expect(screen.getAllByText(/Service protocol/)).toHaveLength(1);
    expect(screen.queryByText("No protocol matched this visit.")).not.toBeInTheDocument();
    expect(screen.queryByText("Fixture pest protocol")).not.toBeInTheDocument();
  });

  it("withholds failed mix quantities while retaining the program", async () => {
    fetch.mockImplementation((url) => url.includes("/lawn-mix")
      ? Promise.reject(new Error("Fixture network failure")) : reply(fixture(url)));
    render(<ProtocolPanel service={service} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: Mix quantities.");
    expect(screen.getAllByText("Current lawn program")[0]).toBeVisible();
    expect(screen.queryByText("2.9 oz")).not.toBeInTheDocument();
    expect(screen.queryByText("Fixture calibrated rig", { exact: false })).not.toBeInTheDocument();
  });

  it("reports a failed turf profile without guessing a species-specific mix", async () => {
    fetch.mockImplementation((url) => url.includes("/turf-profile")
      ? reply({}, 503) : reply(fixture(url)));
    render(<ProtocolPanel service={service} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load: Turf profile.");
    expect(screen.queryByText("Current mix product")).not.toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => url.includes("/lawn-mix?"))).toBe(false);
  });

  it("clears a previous service's guidance when the next service cannot load it", async () => {
    const view = render(<ProtocolPanel service={service} onClose={() => {}} />);
    expect(await screen.findByText("Current mix product")).toBeVisible();
    fetch.mockImplementation((url) => /\/lawn-mix/.test(url)
      ? reply({}, 503) : reply(fixture(url, "Next")));
    view.rerender(<ProtocolPanel service={{ ...service, id: "visit-fixture-b", customerId: "customer-fixture-b" }} onClose={() => {}} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Mix quantities");
    expect(screen.queryByText("Current mix product")).not.toBeInTheDocument();
    expect(screen.queryByText("2.9 oz")).not.toBeInTheDocument();
  });

  it("ignores late turf-profile responses from a previous service", async () => {
    const oldResponse = deferred();
    fetch.mockImplementation((url) => url.includes("/turf-profile")
      ? oldResponse.promise : reply(fixture(url, "Old")));
    const view = render(<ProtocolPanel service={service} onClose={() => {}} />);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes("/turf-profile"))).toBe(true));
    fetch.mockImplementation((url) => reply(fixture(url, "Next")));
    view.rerender(<ProtocolPanel service={{ ...service, id: "visit-fixture-b", customerId: "customer-fixture-b" }} onClose={() => {}} />);
    expect(await screen.findByText("Next mix product")).toBeVisible();
    const callsBeforeOldResponse = fetch.mock.calls.length;
    await act(async () => { oldResponse.resolve(await reply(fixture("/api/admin/turf-profile", "Old"))); });
    expect(fetch).toHaveBeenCalledTimes(callsBeforeOldResponse);
    expect(screen.getByText("Next mix product")).toBeVisible();
    expect(screen.queryByText("Old mix product")).not.toBeInTheDocument();
  });
});

describe("area add-on visits are generic work, whatever their name says", () => {
  const addOn = (serviceType, serviceKey, category) => ({
    id: "visit-addon-a", customerId: "customer-fixture-a", serviceType, customerName: "Fixture account",
    lawnType: "St. Augustine", lawnSqft: 10000, completionProfile: { serviceKey, category, findingsType: null },
  });
  const paths = () => fetch.mock.calls.map(([url]) => new URL(url, "http://localhost").pathname);

  it.each([
    ["Lawn Insect Spot Treatment", "area_addon_lawn_insect_spot", "lawn_care"],
    ["Yearly Lawn Insect Preventive", "area_addon_lawn_insect_preventive", "lawn_care"],
    ["One-Time Bed Weed Control", "area_addon_bed_pre_emergent", "lawn_care"],
    ["Shell, Rock & Paver Weed Control", "area_addon_hardscape_weed", "lawn_care"],
    ["Fire Ant Yard Treatment", "area_addon_fire_ant_yard", "lawn_care"],
    ["Web Sweep", "area_addon_web_sweep", "pest_control"],
  ])("%s loads neither the lawn program nor the pest program", async (serviceType, serviceKey, category) => {
    await act(async () => { render(<ProtocolPanel service={addOn(serviceType, serviceKey, category)} onClose={() => {}} />); });
    await waitFor(() => expect(paths().some((path) => path.includes("/protocols/job-card/"))).toBe(true));
    const called = paths();
    for (const lawnOrPestOnly of ["/turf-profile", "/programs", "/lawn-mix", "/protocols/match"]) {
      expect(called.filter((path) => path.endsWith(lawnOrPestOnly))).toEqual([]);
    }
  });

  it("a lawn visit with an add-on row attached still loads the lawn program (only an add-on visit is generic)", async () => {
    const host = { ...service, serviceType: "Lawn Care", completionProfile: { serviceKey: "lawn", category: "lawn_care", findingsType: null }, areaAddOnRowsAttached: true, areaAddOns: [{ key: "area_addon_fire_ant_yard" }] };
    await act(async () => { render(<ProtocolPanel service={host} onClose={() => {}} />); });
    await waitFor(() => expect(paths().some((path) => path.endsWith("/turf-profile"))).toBe(true));
    expect(paths().some((path) => path.endsWith("/programs"))).toBe(true);
  });

  it("the same lawn name on an ordinary lawn visit still loads the lawn program", async () => {
    await act(async () => { render(<ProtocolPanel service={{ ...service, serviceType: "Lawn Insect Control" }} onClose={() => {}} />); });
    await waitFor(() => expect(paths().some((path) => path.endsWith("/turf-profile"))).toBe(true));
  });
});

describe("Job card chemical area add-on", () => {
  const governed = {
    rate: "16 fl oz in 1 gal of water per 1,000 sq ft.", area: "Hard-surface and bare-ground square feet treated.",
    limit: "Label limit 32 fl oz per 1,000 sq ft in 12 months: 2 applications.",
    safety: "Hard surfaces and bare ground only. Do not walk on it until dry.", rateNote: null,
  };
  const card = (extra = {}) => ({
    enabled: true, serviceId: service.id, strip: { name: "Fixture account", program: "Shell, Rock & Paver Weed Control" }, addons: [], planBlocks: [],
    sprayCheck: { window: "not_today" }, tank: { calibrated: false, reason: "Fixture rig unavailable" },
    products: [{ id: "gov1", name: "Roundup QuikPro SC", role: "base", conditional: false, line: "Spray weeds on hard surfaces and bare ground only.", verdict: "unknown", governed: { ...governed, ...extra } }],
  });
  const show = async (body) => {
    fetch.mockImplementation((url) => reply(url.includes("/protocols/job-card/") ? body : fixture(url)));
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
  };

  it("opens the product with its rate, area basis, yearly limit and safety line", async () => {
    await show(card());
    expect(await screen.findByText("Rate: 16 fl oz in 1 gal of water per 1,000 sq ft.")).toBeVisible();
    expect(screen.getByText("Area: Hard-surface and bare-ground square feet treated.")).toBeVisible();
    expect(screen.getByText("Limit: Label limit 32 fl oz per 1,000 sq ft in 12 months: 2 applications.")).toBeVisible();
    expect(screen.getByText("Safety: Hard surfaces and bare ground only. Do not walk on it until dry.")).toBeVisible();
  });

  it("says how many applications of the product the property has had in 12 months", async () => {
    await show(card({ use: "Application 2 of 2 in 12 months; last applied 2026-08-01." }));
    expect(await screen.findByText("Application 2 of 2 in 12 months; last applied 2026-08-01.")).toBeVisible();
    expect(screen.getByText(/^Limit:/)).toBeVisible();
  });

  // A rain caution keeps the dose and says why in words, with no tag.
  it("names a rain caution and shows its reason", async () => {
    const body = card();
    body.products = [{ ...body.products[0], verdict: "caution", verdictReason: "65% chance of rain at 2 PM. No spraying during rain." }];
    await show(body);
    expect((await screen.findAllByText("65% chance of rain at 2 PM. No spraying during rain."))[0]).toBeVisible();
    expect(screen.queryByText("Caution")).not.toBeInTheDocument();
    expect(screen.queryByText("Unknown")).not.toBeInTheDocument();
  });

  // Owner 2026-11-26: a hold is a warning beside the rate, never a reason to hide it.
  it("shows the hold reason as a warning beside the rate, and no Safety line when none is stated", async () => {
    await show(card({ rateNote: "Spray check: wind over 10 mph", safety: null }));
    expect(await screen.findByText("Warning: Spray check: wind over 10 mph")).toBeVisible();
    expect(screen.getByText(/^Rate:/)).toBeVisible();
    expect(screen.queryByText(/^Safety:/)).not.toBeInTheDocument();
    expect(screen.getByText(/^Limit:/)).toBeVisible();
  });
});

// The Tank opens over the stop's screen; its product search.
async function tankSearch() {
  fireEvent.click(await screen.findByRole("button", { name: "Tank" }));
  return screen.findByLabelText("Search a product to mix");
}

describe("Job card Tank section rigs", () => {
  const rigs = [
    { equipmentSystemId: "sys-1", name: "110-Gallon Spray Tank #1", tankCapacityGal: 110 },
    { equipmentSystemId: "sys-2", name: "Tank #2", tankCapacityGal: 110 },
    { equipmentSystemId: "sys-3", name: "FlowZone Typhoon 3.0 #1", tankCapacityGal: 4 },
  ];
  const card = {
    enabled: true, serviceId: service.id, strip: { name: "Fixture account", program: "Lawn Care" }, products: [], addons: [], planBlocks: [],
    sprayCheck: { window: "not_today" }, tank: { calibrated: true, source: "rig", rigs },
  };
  const mixCalls = () => fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/job-card/mix"));

  it.each([["bahia", "Celsius WG", 1], ["bahia", "Certainty", 0], ["st_augustine", "Celsius WG", 0]])("on a %s lawn, a search for %s says it stays off Bahia beside the amount: %s", async (grassType, name, times) => {
    fetch.mockImplementation((url) => {
      const { pathname } = new URL(url, "http://localhost");
      if (pathname.endsWith("/protocols/job-card/products")) return reply({ products: [{ id: "p1", name, category: "herbicide" }] });
      if (pathname.endsWith("/protocols/job-card/mix")) return reply({ enabled: true, amount: 6.215, unit: "oz", gallons: 110, coversSqft: 55000 });
      if (pathname.includes("/protocols/job-card/")) return reply({ ...card, serviceLine: "lawn", lawnGrass: { grassType } });
      return reply(fixture(url));
    });
    await act(async () => { render(<ProductWarningsProvider value={false}><ProtocolPanel service={service} onClose={() => {}} /></ProductWarningsProvider>); });
    fireEvent.change(await tankSearch(), { target: { value: name } });
    fireEvent.click(await screen.findByRole("button", { name }));
    expect(await screen.findByText(/in 110 gal/)).toBeVisible();
    expect(screen.queryAllByText("Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.")).toHaveLength(times);
  });

  it("lists every rig's gallons as its own section and doses a full tank of the picked rig", async () => {
    fetch.mockImplementation((url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/protocols/job-card/products")) return reply({ products: [{ id: "p1", name: "Celsius WG", category: "herbicide" }] });
      if (parsed.pathname.endsWith("/protocols/job-card/mix")) {
        const sprayCheck = { verdict: "unknown", reason: "Judged on the visit day" };
        // The rig answer names the volume and rig it was computed for; the
        // section labels the dose from the answer, not its list (here the
        // rig's tank grew to 5 gal after the card loaded).
        return reply(parsed.searchParams.get("rig")
          ? { enabled: true, amount: 1.36, unit: "oz", gallons: 5, coversSqft: 3760, rig: { equipmentSystemId: "sys-3", name: "FlowZone Typhoon 3.0 #1", tankCapacityGal: 5 }, sprayCheck }
          : { enabled: true, amount: 6.215, unit: "oz", gallons: Number(parsed.searchParams.get("gallons")), coversSqft: 55000, sprayCheck });
      }
      if (parsed.pathname.includes("/protocols/job-card/")) return reply(card);
      return reply(fixture(url));
    });
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
    await tankSearch();
    expect(await screen.findByText("Rigs · full tank")).toBeVisible();
    const rows = rigs.map((r) => screen.getByText(r.name).closest("button"));
    expect(rows.map((row) => row.textContent)).toEqual(["110-Gallon Spray Tank #1110 gal", "Tank #2110 gal", "FlowZone Typhoon 3.0 #14 gal"]);

    fireEvent.change(screen.getByLabelText("Search a product to mix"), { target: { value: "cel" } });
    fireEvent.click(await screen.findByRole("button", { name: "Celsius WG" }));
    expect(await screen.findByText("in 110 gal · covers 55,000 sq ft")).toBeVisible();
    expect(mixCalls().at(-1)).toContain("gallons=110");

    fireEvent.click(rows[2]);
    expect(await screen.findByText("in 5 gal · FlowZone Typhoon 3.0 #1 · covers 3,760 sq ft")).toBeVisible();
    expect(mixCalls().at(-1)).toContain("rig=sys-3");
    expect(mixCalls().at(-1)).not.toContain("gallons=");

    // A preset takes the mix back off the rig.
    fireEvent.click(screen.getByRole("button", { name: "1 gal" }));
    expect(await screen.findByText("in 1 gal · covers 55,000 sq ft")).toBeVisible();
    expect(mixCalls().at(-1)).toContain("gallons=1");
    expect(mixCalls().at(-1)).not.toContain("rig=");
  });

  it("reads a small liquid dose off measuring spoons, never mL", async () => {
    fetch.mockImplementation((url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/protocols/job-card/products")) return reply({ products: [{ id: "p2", name: "Mainspring GNL", category: "insecticide" }] });
      if (parsed.pathname.endsWith("/protocols/job-card/mix")) {
        // Label range 4–8 fl oz / 100 gal dosed for the 4-gal FlowZone.
        return reply({ enabled: true, amount: 0.16, amountMax: 0.32, unit: "fl_oz", gallons: 4, ratePerGallon: { lo: 0.04, hi: 0.08, unit: "fl_oz" }, rateVerified: true, rig: { equipmentSystemId: "sys-3", name: "FlowZone Typhoon 3.0 #1", tankCapacityGal: 4 }, sprayCheck: { verdict: "unknown", reason: "Judged on the visit day" } });
      }
      if (parsed.pathname.includes("/protocols/job-card/")) return reply(card);
      return reply(fixture(url));
    });
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
    fireEvent.change(await tankSearch(), { target: { value: "main" } });
    fireEvent.click(await screen.findByRole("button", { name: "Mainspring GNL" }));
    expect(await screen.findByText("1 tsp – 1¾ tsp")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/\bml\b/i);
  });

  it("reads a product whose label rate is stored in mL in spoons and fl oz", async () => {
    fetch.mockImplementation((url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/protocols/job-card/products")) return reply({ products: [{ id: "p3", name: "SUPERthrive", category: "biostimulant" }] });
      if (parsed.pathname.endsWith("/protocols/job-card/mix")) {
        // Label 1.25–5 mL per gallon dosed for the 4-gal FlowZone.
        return reply({ enabled: true, amount: 5, amountMax: 20, unit: "ml", gallons: 4, ratePerGallon: { lo: 1.25, hi: 5, unit: "ml" }, rateVerified: true, rig: { equipmentSystemId: "sys-3", name: "FlowZone Typhoon 3.0 #1", tankCapacityGal: 4 }, sprayCheck: { verdict: "unknown", reason: "Judged on the visit day" } });
      }
      if (parsed.pathname.includes("/protocols/job-card/")) return reply(card);
      return reply(fixture(url));
    });
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
    fireEvent.change(await tankSearch(), { target: { value: "super" } });
    fireEvent.click(await screen.findByRole("button", { name: "SUPERthrive" }));
    expect(await screen.findByText("1¼ tsp – 4 tsp")).toBeVisible();
    expect(screen.getByText("Label rate 0.042–0.169 fl oz per gallon")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/\bml\b/i);
  });

  it("names the spray volume a card's label rate holds at, and only when the answer carries one", async () => {
    let bound = true;
    fetch.mockImplementation((url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/protocols/job-card/products")) return reply({ products: [{ id: "p4", name: "Tekko Pro IGR", category: "insecticide" }] });
      if (parsed.pathname.endsWith("/protocols/job-card/mix")) {
        // Cockroach card: 2 fl oz per gallon at 1 gal per 1,000 sq ft, for the 4 gallons asked.
        return reply({ enabled: true, amount: 8, unit: "fl_oz", gallons: 4, ratePerGallon: { lo: 2, hi: 2, unit: "fl_oz" }, rateVerified: true, sprayCheck: { verdict: "unknown", reason: "Judged on the visit day" }, ...(bound ? { sprayVolumeGalPer1000: 1, coversSqft: 4000 } : {}) });
      }
      if (parsed.pathname.includes("/protocols/job-card/")) return reply(card);
      return reply(fixture(url));
    });
    const view = await act(async () => render(<ProtocolPanel service={service} onClose={() => {}} />));
    fireEvent.change(await tankSearch(), { target: { value: "tekko" } });
    fireEvent.click(await screen.findByRole("button", { name: "Tekko Pro IGR" }));
    expect(await screen.findByText("Spray 1 gal per 1,000 sq ft. More water per area puts down more than the label amount, less water puts down less.")).toBeVisible();
    expect(screen.getByText(/covers 4,000 sq ft/)).toBeVisible();
    view.unmount();

    bound = false;
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
    fireEvent.change(await tankSearch(), { target: { value: "tekko" } });
    fireEvent.click(await screen.findByRole("button", { name: "Tekko Pro IGR" }));
    expect(await screen.findByText("Label rate 2 fl oz per gallon")).toBeVisible();
    expect(screen.queryByText(/gal per 1,000 sq ft\. More water/)).toBeNull();
  });
});

describe("Job card Tank search warnings (owner 2026-11-26: warned, never blocked)", () => {
  it("shows the amount with every check beside it as a warning", async () => {
    fetch.mockImplementation((url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/protocols/job-card/products")) return reply({ products: [{ id: "p9", name: "Celsius WG", category: "herbicide" }] });
      if (parsed.pathname.endsWith("/protocols/job-card/mix")) {
        return reply({ enabled: true, amount: 6.215, unit: "oz", gallons: 110, ratePer1000: 0.113, rateVerified: false, sprayCheck: { verdict: "hold", reason: "wind over 10 mph" }, warnings: ["Label rate not yet verified", "Spray check: wind over 10 mph"], rotationWarnings: ["Celsius WG repeats HRAC 2."], planBlocks: [] });
      }
      if (parsed.pathname.includes("/protocols/job-card/")) return reply({ enabled: true, serviceId: service.id, strip: { name: "Fixture account", program: "Lawn Care" }, products: [], addons: [], planBlocks: [], sprayCheck: { window: "not_today" }, tank: { calibrated: true, source: "rig", rigs: [] } });
      return reply(fixture(url));
    });
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
    fireEvent.change(await tankSearch(), { target: { value: "celsius" } });
    fireEvent.click(await screen.findByRole("button", { name: "Celsius WG" }));
    expect(await screen.findByText("Warning: Label rate not yet verified")).toBeVisible();
    expect(screen.getByText("Warning: Spray check: wind over 10 mph")).toBeVisible();
    expect(screen.getByText("Warning: Celsius WG repeats HRAC 2.")).toBeVisible();
    expect(screen.queryByText("No mix available")).toBeNull();
  });

  const searchAndPick = async (answer) => {
    fetch.mockImplementation((url) => {
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname.endsWith("/protocols/job-card/products")) return reply({ products: [{ id: "p4", name: "Tekko Pro IGR", category: "insecticide" }] });
      if (parsed.pathname.endsWith("/protocols/job-card/mix")) return reply({ enabled: true, rateVerified: true, sprayCheck: { verdict: "ok" }, planBlocks: [], ...answer });
      if (parsed.pathname.includes("/protocols/job-card/")) return reply({ enabled: true, serviceId: service.id, strip: { name: "Fixture account", program: "Lawn Care" }, products: [], addons: [], planBlocks: [], sprayCheck: { window: "not_today" }, tank: { calibrated: true, source: "rig", rigs: [] } });
      return reply(fixture(url));
    });
    await act(async () => { render(<ProtocolPanel service={service} onClose={() => {}} />); });
    fireEvent.change(await tankSearch(), { target: { value: "tekko" } });
    fireEvent.click(await screen.findByRole("button", { name: "Tekko Pro IGR" }));
  };

  it("names one labeled amount for each service that has its own rate", async () => {
    await searchAndPick({ amount: null, unit: "fl_oz", gallons: 2, reason: "Each service on this visit has its own amount, see below", serviceAmounts: [
      { service: "German Roach Cleanout", amount: 4, amountMax: null, unit: "fl_oz", fromCard: true, sprayVolumeGalPer1000: 1, coversSqft: 2000 },
      { service: "Flea Treatment", amount: 1.32, amountMax: null, unit: "fl_oz", fromCard: true },
    ] });
    expect(await screen.findByText(/^German Roach Cleanout:/)).toBeVisible();
    expect(screen.getByText(/^Flea Treatment:/)).toBeVisible();
  });

  it("shows the booked add-on rate's own words and its grass warning when a granular or governed product is searched", async () => {
    await searchAndPick({ amount: null, unit: "oz", reason: "Area add-on — apply the label rate on the card over the area sold; no tank amount", ratePer1000: 0.147, governedRates: [{ service: "Lawn Insect Spot Treatment", ratePer1000: 0.147, rateUnit: "oz", text: "0.147 oz per 1,000 sq ft in 4 gal of water per 1,000 sq ft." }], warnings: ["Grass on the estimate is bermuda, not St. Augustine (this rate is St. Augustine only)"] });
    expect(await screen.findByText("Warning: Grass on the estimate is bermuda, not St. Augustine (this rate is St. Augustine only)")).toBeVisible();
    expect(screen.getByText("Rate: 0.147 oz per 1,000 sq ft in 4 gal of water per 1,000 sq ft.")).toBeVisible();
  });

  it("lists each booked area add-on's rate under its service name beside a tank amount", async () => {
    await searchAndPick({ amount: 0.5, unit: "fl_oz", gallons: 1, governedRates: [{ service: "Bed Pre-Emergent Treatment", ratePer1000: 3.45, rateUnit: "lb", text: "3.45 lb per 1,000 sq ft of bed.", area: "Bed square feet treated.", limit: "Label limit 600 lb per acre in 12 months.", safety: "Certified applicator only." }] });
    expect(await screen.findByText("Bed Pre-Emergent Treatment")).toBeVisible();
    expect(screen.getByText("Rate: 3.45 lb per 1,000 sq ft of bed.")).toBeVisible();
    expect(screen.getByText("Limit: Label limit 600 lb per acre in 12 months.")).toBeVisible();
    expect(screen.getByText("Safety: Certified applicator only.")).toBeVisible();
  });

  it("keeps the picked rig's coverage and the card volume's coverage as two separate figures", async () => {
    await searchAndPick({ amount: 220, unit: "fl_oz", gallons: 110, coversSqft: 55000, labelCoversSqft: 110000, sprayVolumeGalPer1000: 1, rigSprayGalPer1000: 2, rig: { name: "Tank #1" }, warnings: ["Tank #1 sprays 2 gal per 1,000 sq ft, so this tank covers 55,000 sq ft. At the card's 1 gal per 1,000 sq ft the same tank would cover 110,000 sq ft"] });
    expect(await screen.findByText(/· covers 55,000 sq ft/)).toBeVisible();
    expect(screen.getByText(/the same tank would cover 110,000 sq ft/)).toBeVisible();
  });
});
