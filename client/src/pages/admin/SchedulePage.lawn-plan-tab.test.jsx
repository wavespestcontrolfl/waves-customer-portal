// @vitest-environment jsdom
//
// A stop's one screen: a lawn visit reads its plan's warnings and nitrogen onto it, and the "Use" ticks on the primary
// lawn plan's "if needed" products reach the job card, the Tank search and the plan as one list. While a tick is re-read
// the screen shows no amount from the old selection. Without a job card the older tabs, Plan among them, still show.
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { ProtocolPanel } from "./SchedulePage";

vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

const service = { id: "visit-plan-a", customerId: "customer-plan-a", serviceType: "Lawn Care", customerName: "Fixture account", lawnType: "St. Augustine", lawnSqft: 10000 };
const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });
const STEP_IDS = ["rec", "fus", "nis"];

let blocked = false;
let serverIgnores = [];
let hold = null;
let jobCardOff = false;
let jobCardDown = false;
let jobCardEmpty = false;
let protocolOn = false;
let governedOn = false;
let holdCard = null;
let planDown = false;
let planExtra = {};
let dosed = false;
const openTank = () => fireEvent.click(screen.getByRole("button", { name: "Tank" }));
const closeTank = () => fireEvent.click(within(screen.getByRole("dialog", { name: "Tank" })).getByRole("button", { name: "Close" }));
const idsOf = (url) => (new URL(url, "http://x").searchParams.get("selectedConditionalProductIds") || "").split(",").filter(Boolean);

// The server's resolved selection for a read: the ids asked for, less any it refuses; a bermuda step is all or none.
const selectedFor = (url) => {
  const asked = idsOf(url).filter((id) => !serverIgnores.includes(id));
  return asked.some((id) => STEP_IDS.includes(id)) ? [...new Set([...asked, ...STEP_IDS])] : asked;
};
const planFor = (url) => {
  const on = selectedFor(url);
  const line = (id, name, extra = {}) => ({ raw: name, conditional: true, matched: true, selected: on.includes(id), product: { id, name }, ...extra });
  return {
    status: "approved",
    propertyGate: { trackName: "Fixture track", month: "Jul", visit: 7, blocks: on.includes("opt") ? [{ code: "nitrogen_blackout", message: "Blackout after the tick." }] : [] },
    protocol: { objective: "Fixture objective", base: [], conditional: [line("opt", "Fixture optional"), ...STEP_IDS.map((id) => line(id, `Fixture ${id}`, { bermudaStep: true }))] },
    mixCalculator: { carrierGalPer1000: 2, items: [] },
    closeout: { requiredPhotos: ["Before"] },
  };
};
const cardFor = (url) => {
  const on = selectedFor(url);
  const optionCard = (id, name, extra = {}) => ({ id, name, role: "conditional", planOption: true, conditional: !on.includes(id), verdict: "ok", planned: on.includes(id) ? { amount: 4, unit: "fl oz" } : null, line: `${name} line`, ...extra });
  return {
    enabled: true, serviceId: service.id, strip: { name: "Fixture account", program: "Lawn Care" }, addons: [],
    ...(protocolOn ? { protocol: { enabled: true, addons: [], procedure: { name: "Published fixture protocol", source: "Published protocol · version 3",
      title: "September visit", objective: "Record current conditions.", visitNotes: [], steps: ["Inspect the marked area."], conditional: [], notes: [] } } } : {}),
    planBlocks: blocked ? [{ code: "nitrogen_blackout", message: "Fixture blackout." }] : [],
    sprayCheck: { window: "not_today" }, tank: { calibrated: true, rigs: [] },
    mixingOrder: [{ step: 1, productId: "base", productName: "Fixture potassium", instruction: "Add the potassium first." }],
    bermudaMixingOrder: [{ step: 1, productId: null, productName: "Water", instruction: "Half fill the backpack." }, { step: 2, productId: "rec", productName: "Fixture rec", instruction: "Add rec." }],
    mixRequired: [{ text: "Keep 25 ft from ponds, lakes and canals; skip that strip.", products: ["Fixture potassium"] }],
    bermudaRequired: [{ text: "Test patch first: spray a 3 x 3 ft patch and watch it for 3 to 4 weeks before the full spot.", products: ["Fixture rec", "Fixture fus"] }],
    products: [
      optionCard("opt", "Fixture optional", { order: { quantity: 2, unit: "gal", packSize: "1 gal" } }),
      // An approved substitution: the engine matches the tick by the original product id.
      { ...optionCard("sub", "Fixture substitute", { selectionId: "orig" }), conditional: !on.includes("orig"), planned: on.includes("orig") ? { amount: 5, unit: "fl oz" } : null },
      { id: "base", name: "Fixture base", role: "base", conditional: false, verdict: "ok", planned: { amount: 2, unit: "fl oz" }, line: "Fixture base line" },
      // A conditional line of a tree and shrub add-on: the server applies the ticks to the lawn plan only.
      { id: "tree", name: "Fixture tree add-on", role: "conditional", conditional: true, verdict: "ok", planned: null, line: "Tree line",
        ...(governedOn ? { governed: { sold: "Fixture bed treatment", rate: "0.5 oz per 1,000 sq ft", area: "500 sq ft", limit: "2 per year" } } : {}) },
      ...STEP_IDS.map((id) => optionCard(id, `Fixture ${id}`, { bermudaStep: true })),
      // A product with its own dose turns the cards into one-line rows.
      ...(dosed ? [optionCard("cert", "Certainty Turf Herbicide", { precautions: "Wear gloves.", labelUrl: "https://example.com/label", onHand: 0, order: { quantity: 1, unit: "oz", packSize: "1.25 oz" },
        labelFacts: ["Wind up to 10 mph", "EPA 1-2"], yearUse: { text: "1 of 2 used this year", alert: null, details: ["At least 28 days between treatments"] },
        lawnDose: { dry: false, sqft: null, waterGal: null, rate: { ratePer1000: 0.028, unit: "oz", galPer1000: 2 }, reason: "Weeds", required: [], notes: [], skip: null } })] : []),
    ],
  };
};

function fixture(url) {
  const path = new URL(url, "http://localhost").pathname;
  if (path.endsWith("/intelligence-bar/quick-actions")) return { actions: [] };
  if (path.endsWith("/job-card/products")) return { products: [{ id: "alpha", name: "Fixture alpha", category: "x" }] };
  if (path.endsWith("/job-card/mix")) return { enabled: true, amount: 1.5, unit: "oz", gallons: 110, sprayCheck: { verdict: "ok" }, rotationWarnings: [], tank: { calibrated: true } };
  if (path.includes("/protocols/job-card/")) return jobCardOff ? { enabled: false } : cardFor(url);
  if (path.includes("/treatment-plans/")) { const plan = planFor(url); return { plan: { ...plan, ...planExtra, propertyGate: { ...plan.propertyGate, ...planExtra.propertyGate } } }; }
  if (path.endsWith("/home-note")) return { note: null, editable: true, customerId: service.customerId };
  if (path.endsWith("/turf-profile")) return { profile: { track_key: "A_St_Aug_Sun", lawn_sqft: 10000 } };
  if (path.endsWith("/photos/relevant")) return { photos: [] };
  if (path.endsWith("/seasonal-index")) return { pests: [] };
  if (path.endsWith("/scripts")) return { scripts: [] };
  if (path.endsWith("/equipment")) return { checklists: [] };
  if (path.endsWith("/programs")) return { track: { name: "Fixture program", notes: [], visits: [] } };
  if (path.endsWith("/lawn-mix")) return { month: "Jul", visit: { visit: 7 }, areaSqft: 10000, equipment: { systemName: "Fixture rig", carrierGalPer1000: 2 }, items: [{ raw: "Legacy line", selected: true, product: { name: "Legacy mix product" }, jobMix: { amount: 7, amountUnit: "fl oz" }, fullTankMix: { amount: 14, amountUnit: "fl oz" } }] };
  throw new Error(`Unexpected request: ${path}`);
}
const asked = (match) => fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes(match));
const lastCardIds = () => idsOf(asked("/job-card/").at(-1)).sort();

beforeEach(() => {
  blocked = false;
  serverIgnores = [];
  hold = null;
  jobCardOff = false;
  jobCardDown = false;
  jobCardEmpty = false;
  protocolOn = false;
  governedOn = false;
  holdCard = null;
  planDown = false;
  planExtra = {};
  dosed = false;
  vi.stubGlobal("fetch", vi.fn((url) => {
    const u = String(url);
    // A held read of the visit's job card, with or without ticks (a Refresh re-reads it with none).
    if (holdCard && u.includes(`/protocols/job-card/${service.id}`)) return holdCard.promise.then(() => reply(fixture(u)));
    // A safety-data outage: the visit's job card read answers 503.
    if (jobCardDown && u.includes(`/protocols/job-card/${service.id}`)) return reply({ error: "Safety data unavailable" }, 503);
    if (planDown && u.includes("/treatment-plans/")) return reply({ error: "Plan unavailable" }, 503);
    if (jobCardEmpty && u.includes(`/protocols/job-card/${service.id}`)) return reply({});
    // A held read of the job card or the plan with ticks: the panel waits on it, as on a slow network.
    if (hold && /\/(protocols\/job-card|treatment-plans)\/[^/?]+\?/.test(u)) return hold.promise.then(() => reply(fixture(u)));
    return reply(fixture(u));
  }));
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const deferred = () => { let release; const promise = new Promise((done) => { release = done; }); return { promise, release }; };
const mount = async (props = {}, svc = service) => {
  await act(async () => { render(<MemoryRouter><ProtocolPanel service={svc} onClose={() => {}} {...props} /></MemoryRouter>); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Tank" })).toBeInTheDocument());
};

describe("a lawn stop's one screen", () => {
  const warn = (code, message) => ({ code, severity: "warning", message });

  it("has no tabs, is named for the customer, and reads the plan with the card; a pest stop reads no plan", async () => {
    protocolOn = true;
    planExtra = { propertyGate: { annualN: { used: 1.254, limit: 4 } } };
    await mount();
    expect(screen.getByRole("heading", { name: "Fixture account" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Service sections" })).toBeNull();
    expect(screen.getByLabelText("Use Fixture optional")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "SOP" })).toBeInTheDocument(); // the steps are one tap away
    expect(screen.queryByText("September visit")).toBeNull();
    expect(await screen.findByText("1.25 of 4 lb per 1,000")).toBeInTheDocument();
    expect(asked("/treatment-plans/")).toHaveLength(1);
    cleanup();
    await mount({}, { ...service, id: "visit-pest", serviceType: "Pest Control" });
    expect(asked("/treatment-plans/").every((u) => !u.includes("visit-pest"))).toBe(true);
    expect(screen.queryByText("Nitrogen this year")).toBeNull();
  });

  it("opens the same screen from the Plan entry points", async () => {
    await mount({ initialSection: "lawn_plan" });
    expect(await screen.findByLabelText("Use Fixture optional")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Plan" })).toBeNull();
  });

  it("opens a product from its short name, with its full name, precautions, label and Use tick, and stays open while the tick is read", async () => {
    dosed = true;
    await mount();
    const name = await screen.findByRole("button", { name: "Certainty" });
    // Out or low, the row itself has Order (owner 2026-12-26).
    expect(within(screen.getByText("Out of stock")).getByRole("button", { name: "Order" })).toBeInTheDocument();
    expect(screen.queryByText("Wear gloves.")).toBeNull();
    fireEvent.click(name);
    const sheet = within(screen.getByRole("dialog", { name: "Certainty Turf Herbicide" }));
    expect(sheet.getByText("Wear gloves.")).toBeInTheDocument();
    for (const text of ["1 of 2 used this year", "At least 28 days between treatments", "Wind up to 10 mph · EPA 1-2"]) expect(sheet.getByText(text)).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Label" })).toBeInTheDocument();
    fireEvent.click(sheet.getByLabelText("Use Certainty Turf Herbicide"));
    await waitFor(() => expect(lastCardIds()).toEqual(["cert"]));
    await waitFor(() => expect(sheet.getByLabelText("Use Certainty Turf Herbicide")).not.toBeDisabled());
    expect(sheet.getByLabelText("Use Certainty Turf Herbicide")).toBeChecked();
    fireEvent.click(sheet.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Certainty Turf Herbicide" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Service Protocol" })).toBeInTheDocument();
  });

  it("says each block and plan warning once, any code it does not know included, and leaves out stock and office records", async () => {
    blocked = true;
    planExtra = { propertyGate: { warnings: [
      warn("lawn_v13_limit_warning", "One application left this year."), warn("a_new_code", "Fixture blackout."), warn("another_new_code", "Something new to check."),
      warn("inventory_not_tracked", "No count on file."), warn("turf_profile_incomplete", "Turf profile is missing: soil test."),
    ] } };
    await mount();
    const box = (await screen.findByText("One application left this year.")).closest("[role=alert]");
    expect(box).toHaveTextContent("Something new to check.");
    expect(screen.getAllByText("Fixture blackout.")).toHaveLength(1);
    expect(screen.queryByText("No count on file.")).toBeNull();
    expect(screen.queryByText(/soil test/)).toBeNull();
  });

  it("says when the plan's warnings did not load, and Retry reads them again", async () => {
    planDown = true;
    await mount();
    const failed = (await screen.findByText("The lawn plan's warnings did not load.")).closest("[role=alert]");
    planDown = false;
    planExtra = { propertyGate: { warnings: [warn("lawn_v13_limit_warning", "One application left this year.")] } };
    fireEvent.click(within(failed).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("One application left this year.")).toBeInTheDocument();
    expect(screen.queryByText("The lawn plan's warnings did not load.")).toBeNull();
  });

  it("at another address says so, with neither the primary home's warnings nor its nitrogen", async () => {
    planExtra = { addressNotice: { code: "alternate_address", message: "This visit is at another address." }, propertyGate: { annualN: { used: 1, limit: 4 }, warnings: [warn("x", "Primary home warning.")] } };
    await mount();
    expect(await screen.findByText("This visit is at another address.")).toBeInTheDocument();
    expect(screen.queryByText("Primary home warning.")).toBeNull();
    expect(screen.queryByText("Nitrogen this year")).toBeNull();
  });

  it("while a tick is re-read shows none of the old selection's warnings or nitrogen", async () => {
    planExtra = { propertyGate: { annualN: { used: 1, limit: 4 }, warnings: [warn("x", "Old selection warning.")] } };
    await mount();
    expect(await screen.findByText("Old selection warning.")).toBeInTheDocument();
    hold = deferred();
    fireEvent.click(screen.getByLabelText("Use Fixture optional"));
    await waitFor(() => expect(screen.queryByText("Old selection warning.")).toBeNull());
    expect(screen.queryByText("Nitrogen this year")).toBeNull();
    await act(async () => { hold.release(); });
    expect(await screen.findByText("Old selection warning.")).toBeInTheDocument();
  });
});

describe("the older tabs, without a job card", () => {
  const openLawnTab = async () => {
    await act(async () => { render(<MemoryRouter><ProtocolPanel service={service} onClose={() => {}} /></MemoryRouter>); });
    fireEvent.click(await screen.findByRole("button", { name: "Lawn" }));
  };

  it("with the job card off the Lawn tab's mix shows as before", async () => {
    jobCardOff = true;
    await openLawnTab();
    expect(await screen.findByText("Legacy mix product")).toBeInTheDocument();
    expect(screen.queryByText("Amounts show on the Job tab.")).toBeNull();
  });

  it("with the job card off, a Refresh hides the Lawn tab's mix until the card answers again", async () => {
    jobCardOff = true;
    await openLawnTab();
    expect(await screen.findByText("Legacy mix product")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Plan" }));
    const refresh = await screen.findByRole("button", { name: /Refresh/ });
    holdCard = deferred();
    fireEvent.click(refresh);
    fireEvent.click(screen.getByRole("button", { name: "Lawn" }));
    expect(await screen.findByText("Amounts show once the job card loads.")).toBeInTheDocument();
    expect(screen.queryByText("Legacy mix product")).toBeNull();
    await act(async () => { holdCard.release(); });
    expect(await screen.findByText("Legacy mix product")).toBeInTheDocument();
  });

  it("an answer with no enabled flag (an empty 200) is no answer: the Lawn tab shows no mix amounts", async () => {
    jobCardEmpty = true;
    await openLawnTab();
    expect(await screen.findByText("Amounts show once the job card loads.")).toBeInTheDocument();
    expect(screen.queryByText("Legacy mix product")).toBeNull();
    expect(screen.queryByText(/7 fl oz|14 fl oz/)).toBeNull();
  });

  it("with no job card answer (a failed read), the Lawn tab shows no mix amounts and the Plan tab does not send the tech there", async () => {
    jobCardDown = true;
    await openLawnTab();
    expect(await screen.findByText("Amounts show once the job card loads.")).toBeInTheDocument();
    expect(screen.queryByText("Legacy mix product")).toBeNull();
    expect(screen.queryByText(/7 fl oz|14 fl oz/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Plan" }));
    expect(await screen.findByText("Protocol lines")).toBeInTheDocument();
    expect(screen.queryByText("The Job tab is off. Mix amounts show on the Lawn tab.")).toBeNull();
    expect(screen.queryByText("Amounts show on the Job tab.")).toBeNull();
  });

  it("with the job card off the Plan tab names the Lawn tab for mix amounts", async () => {
    jobCardOff = true;
    await act(async () => { render(<MemoryRouter><ProtocolPanel service={service} onClose={() => {}} initialSection="lawn_plan" /></MemoryRouter>); });
    expect(await screen.findByText("The Job tab is off. Mix amounts show on the Lawn tab.")).toBeInTheDocument();
    expect(screen.queryByText("Amounts show on the Job tab.")).toBeNull();
    expect(screen.queryByLabelText(/^Use /)).toBeNull();
  });
});

describe("Use ticks on the one screen", () => {
  it("only a card the server marks planOption gets a Use box; an add-on's conditional card and a planned base card get none", async () => {
    await mount();
    expect(await screen.findByLabelText("Use Fixture optional")).not.toBeChecked();
    expect(screen.getAllByText("Fixture tree add-on").length).toBeGreaterThan(0);
    expect(screen.queryByLabelText("Use Fixture tree add-on")).toBeNull();
    expect(screen.queryByLabelText("Use Fixture base")).toBeNull();
  });

  it("while a tick is re-read the plan's block box is hidden too: its messages belong to the old selection", async () => {
    blocked = true;
    await mount();
    expect(await screen.findByText("Fixture blackout.")).toBeInTheDocument();
    hold = deferred();
    fireEvent.click(await screen.findByLabelText("Use Fixture optional"));
    await screen.findAllByText("Checking the amounts…");
    expect(screen.queryByText("Fixture blackout.")).toBeNull();
    await act(async () => { hold.release(); });
    expect(await screen.findByText("Fixture blackout.")).toBeInTheDocument();
  });

  it("while a tick is re-read the protocol shows nothing from the old card", async () => {
    protocolOn = true;
    await mount();
    expect(await screen.findByRole("button", { name: "SOP" })).toBeInTheDocument();
    hold = deferred();
    fireEvent.click(await screen.findByLabelText("Use Fixture optional"));
    await screen.findAllByText("Checking the amounts…");
    expect(screen.queryByRole("button", { name: "SOP" })).toBeNull();
    await act(async () => { hold.release(); });
    expect(await screen.findByRole("button", { name: "SOP" })).toBeInTheDocument();
  });

  it("while a tick is re-read a governed add-on row shows no rate from the old card", async () => {
    governedOn = true;
    await mount();
    expect(await screen.findByText("Rate: 0.5 oz per 1,000 sq ft")).toBeInTheDocument();
    hold = deferred();
    fireEvent.click(await screen.findByLabelText("Use Fixture optional"));
    await screen.findAllByText("Checking the amounts…");
    expect(screen.queryByText("Rate: 0.5 oz per 1,000 sq ft")).toBeNull();
    await act(async () => { hold.release(); });
    expect(await screen.findByText("Rate: 0.5 oz per 1,000 sq ft")).toBeInTheDocument();
  });

  it("shows the mixing order from the job card, and each mix's required notes open under it", async () => {
    await mount();
    openTank();
    await screen.findByText("Mixing order");
    expect(screen.getByText("Bermuda backpack mix")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Mixing order"));
    expect(screen.getByText("Add the potassium first.")).toBeInTheDocument();
    expect(screen.getByText("Required for the mix")).toBeInTheDocument();
    expect(screen.getByText("Fixture potassium: Keep 25 ft from ponds, lakes and canals; skip that strip.")).toBeInTheDocument();
    expect(screen.getByText("Required for the Bermuda backpack mix")).toBeInTheDocument();
    expect(screen.getByText("Fixture rec, Fixture fus: Test patch first: spray a 3 x 3 ft patch and watch it for 3 to 4 weeks before the full spot.")).toBeInTheDocument();
  });

  it("a tick re-reads the card; until the answer lands no amount, mixing order or Tank shows and the boxes are off, then the new amounts show", async () => {
    await mount();
    expect(screen.getByText(/2 fl oz/)).toBeInTheDocument();
    hold = deferred();
    fireEvent.click(await screen.findByLabelText("Use Fixture optional"));
    expect((await screen.findAllByText("Checking the amounts…")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\b2 fl oz\b/)).toBeNull();
    openTank();
    expect(screen.queryByText("Mixing order")).toBeNull();
    expect(screen.queryByText("Required for the Bermuda backpack mix")).toBeNull();
    expect(screen.queryByLabelText("Search a product to mix")).toBeNull();
    expect(screen.getByLabelText("Use Fixture optional")).toBeDisabled();
    // The local tick shows while the read is out; the rest of the card stays.
    expect(screen.getByLabelText("Use Fixture optional")).toBeChecked();
    expect(screen.getAllByText("Fixture base").length).toBeGreaterThan(0);
    await act(async () => { hold.release(); });
    await waitFor(() => expect(screen.queryByText("Checking the amounts…")).toBeNull());
    expect(screen.getAllByText(/4 fl oz/).length).toBeGreaterThan(0);
    expect(screen.getByText("Mixing order")).toBeInTheDocument();
    expect(screen.getByLabelText("Use Fixture optional")).toBeChecked();
    expect(screen.getByLabelText("Use Fixture optional")).not.toBeDisabled();
  });

  it("a deselect hides the old amount at once; the server's answer decides what is checked when it lands", async () => {
    await mount();
    fireEvent.click(await screen.findByLabelText("Use Fixture optional"));
    await waitFor(() => expect(screen.getAllByText(/4 fl oz/).length).toBeGreaterThan(0));
    hold = deferred();
    fireEvent.click(screen.getByLabelText("Use Fixture optional"));
    await screen.findAllByText("Checking the amounts…");
    expect(screen.queryByText(/4 fl oz/)).toBeNull();
    expect(screen.getByLabelText("Use Fixture optional")).not.toBeChecked();
    await act(async () => { hold.release(); });
    await waitFor(() => expect(screen.queryByText("Checking the amounts…")).toBeNull());
    expect(screen.queryByText(/4 fl oz/)).toBeNull();
    expect(lastCardIds()).toEqual([]);
  });

  it("an id the server did not select shows unchecked when the read lands", async () => {
    serverIgnores = ["opt"];
    await mount();
    fireEvent.click(await screen.findByLabelText("Use Fixture optional"));
    await waitFor(() => expect(lastCardIds()).toEqual(["opt"]));
    await waitFor(() => expect(screen.getByLabelText("Use Fixture optional")).not.toBeDisabled());
    expect(screen.getByLabelText("Use Fixture optional")).not.toBeChecked();
  });

  it("one tick on a bermuda step product adds all three step ids, and one untick takes all three off", async () => {
    await mount();
    fireEvent.click(await screen.findByLabelText("Use Fixture fus"));
    await waitFor(() => expect(lastCardIds()).toEqual(["fus", "nis", "rec"]));
    await waitFor(() => expect(screen.getByLabelText("Use Fixture rec")).not.toBeDisabled());
    for (const id of STEP_IDS) expect(screen.getByLabelText(`Use Fixture ${id}`)).toBeChecked();
    fireEvent.click(screen.getByLabelText("Use Fixture nis"));
    await waitFor(() => expect(asked("/job-card/").at(-1)).not.toContain("selectedConditionalProductIds"));
    await waitFor(() => expect(screen.getByLabelText("Use Fixture rec")).not.toBeDisabled());
    for (const id of STEP_IDS) expect(screen.getByLabelText(`Use Fixture ${id}`)).not.toBeChecked();
  });

  it("a tick on a substituted product sends the original product id, and the box shows checked when the server selects it", async () => {
    await mount();
    fireEvent.click(await screen.findByLabelText("Use Fixture substitute"));
    await waitFor(() => expect(lastCardIds()).toEqual(["orig"]));
    await waitFor(() => expect(screen.getByLabelText("Use Fixture substitute")).not.toBeDisabled());
    expect(screen.getByLabelText("Use Fixture substitute")).toBeChecked();
    expect(screen.getAllByText("Fixture substitute").length).toBeGreaterThan(0);
  });

  it("no restock sized for the old selection: the order-list button is gone while a tick is re-read, and an open confirmation does not survive it", async () => {
    await mount();
    await screen.findByLabelText("Use Fixture optional");
    fireEvent.click(document.getElementById("job-card-product-opt"));
    fireEvent.click(await screen.findByRole("button", { name: "Order" }));
    expect(screen.getByRole("button", { name: "Tap again" })).toBeInTheDocument();
    hold = deferred();
    fireEvent.click(screen.getByLabelText("Use Fixture optional"));
    await screen.findAllByText("Checking the amounts…");
    expect(screen.queryByRole("button", { name: /^Order$|Tap again/ })).toBeNull();
    await act(async () => { hold.release(); });
    expect(await screen.findByRole("button", { name: "Order" })).not.toBeDisabled();
    expect(screen.queryByRole("button", { name: "Tap again" })).toBeNull();
  });

  it("a tick clears the Tank search's product and result, and the next search reads the same ticks", async () => {
    await mount();
    openTank();
    fireEvent.change(screen.getByLabelText("Search a product to mix"), { target: { value: "alp" } });
    fireEvent.click(await screen.findByRole("button", { name: /Fixture alpha/ }));
    expect(await screen.findByText(/1\.5 oz/)).toBeInTheDocument();
    expect(asked("/job-card/mix").at(-1)).not.toContain("selectedConditionalProductIds");
    closeTank();
    fireEvent.click(screen.getByLabelText("Use Fixture optional"));
    await waitFor(() => expect(screen.getByLabelText("Use Fixture optional")).not.toBeDisabled());
    openTank();
    expect(screen.queryByText(/1\.5 oz/)).toBeNull();
    expect(await screen.findByLabelText("Search a product to mix")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Search a product to mix"), { target: { value: "alp" } });
    fireEvent.click(await screen.findByRole("button", { name: /Fixture alpha/ }));
    await screen.findByText(/1\.5 oz/);
    expect(idsOf(asked("/job-card/mix").at(-1))).toEqual(["opt"]);
  });
});
