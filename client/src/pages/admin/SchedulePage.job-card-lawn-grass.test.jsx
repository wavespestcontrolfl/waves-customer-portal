// @vitest-environment jsdom
// The Job tab's grass and size box and company stock tags in the real drawer (owner 2026-12-21).
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProtocolPanel } from "./SchedulePage";

vi.mock("../../hooks/useFeatureFlag", () => ({ useFeatureFlagReady: () => ({ enabled: false, ready: true }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const visit = { id: "visit-1", customerId: "cust-1", serviceType: "One-Time Lawn Care Service", customerName: "Fixture account" };
const MISSING = { state: "missing", title: "No lawn size on file", covers: ["missing_lawn_area"], grassType: null, grassLabel: null, lawnSqft: null };
const SAVED = { state: "saved", title: null, covers: [], grassType: "zoysia", grassLabel: "Zoysia", lawnSqft: 4200 };
const BLACKOUT = { code: "nitrogen_blackout", message: "Fixture blackout." };
const product = (id, name, stock) => ({ id, name, role: "base", conditional: false, verdict: "ok", planned: null, line: `${name} line`, short: false, onHand: 128, onHandUnit: "fl_oz", lowStock: false, ...stock });
const card = (change) => ({ enabled: true, serviceId: visit.id, strip: { name: "Fixture account" }, addons: [], planBlocks: [], sprayCheck: { window: "not_today" }, tank: { calibrated: true, rigs: [] }, products: [], ...change });

// A product's closed row: the button that opens it.
const row = (id) => document.getElementById(`job-card-product-${id}`);

// One visit whose card and turf profile follow what was saved.
// `network`: `dropsAfterSave` loses the signal as the save lands, and `down` says whether it is lost.
function openDrawer(first, afterSave = first, { network = {}, ...props } = {}) {
  const calls = [];
  let saved = false;
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname.replace(/^\/api/, "");
    calls.push(`${options.method || "GET"} ${path}`);
    if (network.down) throw new TypeError("Failed to fetch");
    const answer = (body) => ({ ok: true, status: 200, json: async () => body });
    if (path.endsWith("/turf-profile")) {
      if (options.method === "PUT") { saved = true; network.down = network.dropsAfterSave; return answer({ profile: JSON.parse(options.body) }); }
      return answer({ profile: null, irrigation_home_changed_at: null });
    }
    if (path === "/admin/protocols/job-card/visit-1") return answer(saved ? afterSave : first);
    return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
  }));
  render(<MemoryRouter><ProtocolPanel service={{ ...visit, ...props.service }} onClose={() => {}} onLawnSaved={props.onLawnSaved} /></MemoryRouter>);
  return calls;
}

describe("the Job tab's grass type and lawn size", () => {
  it("a save re-reads the card and the turf profile, and tells the schedule to read its bar again", async () => {
    const onLawnSaved = vi.fn();
    const calls = openDrawer(
      card({ lawnGrass: MISSING, planBlocks: [{ code: "missing_lawn_area", message: "No lawn size is on file." }, BLACKOUT] }),
      card({ lawnGrass: SAVED, planBlocks: [BLACKOUT], products: [product("p1", "Fixture herbicide")] }),
      { onLawnSaved },
    );
    const box = await screen.findByRole("region", { name: "Grass type and lawn size" });
    // The box says the missing facts in plain words; every other plan warning still shows.
    expect(screen.queryByText("Customer has no active turf profile.")).toBeNull();
    expect(screen.getByText("Fixture blackout.")).toBeInTheDocument();
    fireEvent.click(within(box).getByRole("button", { name: "Zoysia" }));
    fireEvent.change(within(box).getByLabelText("Lawn size (sq ft)"), { target: { value: "4200" } });
    const reads = (path) => calls.filter((call) => call === path).length;
    const before = reads("GET /admin/customers/cust-1/turf-profile");
    fireEvent.click(within(box).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Zoysia · 4,200 sq ft")).toBeInTheDocument();
    expect(row("p1")).toBeInTheDocument();
    expect(calls).toContain("PUT /admin/customers/cust-1/turf-profile");
    expect(reads("GET /admin/protocols/job-card/visit-1")).toBe(2);
    await waitFor(() => expect(reads("GET /admin/customers/cust-1/turf-profile")).toBe(before + 1));
    expect(onLawnSaved).toHaveBeenCalledOnce();
  });

  it("signal lost right after a save: Retry loading brings the card back", async () => {
    const network = { dropsAfterSave: true };
    openDrawer(card({ lawnGrass: MISSING }), card({ lawnGrass: SAVED }), { network });
    const box = await screen.findByRole("region", { name: "Grass type and lawn size" });
    fireEvent.click(within(box).getByRole("button", { name: "Zoysia" }));
    fireEvent.click(within(box).getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Job card unavailable right now/)).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry" });
    network.down = false;
    fireEvent.click(retry);
    expect(await screen.findByText("Zoysia · 4,200 sq ft")).toBeInTheDocument();
    expect(screen.queryByText(/Job card unavailable right now/)).toBeNull();
  });

  it("a visit whose card carries no reading (another address, another service) has no box and keeps every warning", async () => {
    openDrawer(card({ planBlocks: [{ code: "alternate_address", message: "Visit is at a non-primary address" }] }));
    expect(await screen.findByText("Visit is at a non-primary address")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Grass type and lawn size" })).toBeNull();
  });
});

describe("company stock on a product row", () => {
  const rows = [
    product("out", "Fixture out", { onHand: 0, lowStock: true, short: true, tankNeed: { amount: 2.5, unit: "fl_oz", gallons: 4 } }),
    product("short", "Fixture short", { onHand: 1, lowStock: true, short: true, tankNeed: { amount: 2.5, unit: "fl_oz", gallons: 4 } }),
    product("hand", "Fixture hand", { onHand: 1, lowStock: true, short: true, tankNeed: { amount: 1.3, unit: "fl_oz", gallons: 1 } }),
    product("planned", "Fixture planned", { onHand: 20, short: true, planned: { amount: 48, unit: "fl oz" }, demand: { amount: 48, unit: "fl oz" } }),
    product("low", "Fixture low", { lowStock: true }),
    product("fine", "Fixture fine"),
    product("uncounted", "Fixture uncounted", { onHand: null }),
  ];

  // The whole card: the stock and Order sit beside the row's own button.
  const whole = (id) => row(id).parentElement.parentElement;

  it("says the stock once in words, no amount: red when out, short or low, with Order beside it before it is opened", async () => {
    openDrawer(card({ products: rows }), undefined, { service: { serviceType: "Quarterly Pest Control" } });
    await waitFor(() => expect(row("out")).toBeInTheDocument());
    const red = { color: "var(--waves-ring-alert, #c8312f)" };
    expect(within(whole("out")).getByText("Out of stock").getAttribute("style")).toContain(red.color);
    expect(within(whole("short")).getByText("Low stock").getAttribute("style")).toContain(red.color);
    expect(within(whole("planned")).getByText("Low stock").getAttribute("style")).toContain(red.color);
    expect(within(whole("low")).getByText("Low stock").getAttribute("style")).toContain(red.color);
    expect(within(whole("fine")).getByText("In stock").getAttribute("style")).not.toContain(red.color);
    for (const id of ["out", "short", "planned", "low"]) expect(within(whole(id)).getByRole("button", { name: "Order" })).toBeInTheDocument();
    for (const id of ["fine", "uncounted"]) expect(within(whole(id)).queryByRole("button", { name: "Order" })).toBeNull();
    expect(whole("low").textContent).not.toContain("128");
    expect(whole("uncounted").textContent).not.toContain("stock");
  });

  it("opened, a short row says what is needed, one full tank or the plan's amount, and never repeats the stock", async () => {
    openDrawer(card({ products: rows }), undefined, { service: { serviceType: "Quarterly Pest Control" } });
    await waitFor(() => expect(row("out")).toBeInTheDocument());
    fireEvent.click(row("short"));
    expect(screen.getByText("1 fl oz left. One 4-gallon tank needs 2.5 fl oz.")).toBeInTheDocument();
    fireEvent.click(row("hand"));
    expect(screen.getByText("1 fl oz left. One 1-gallon tank needs 1.3 fl oz.")).toBeInTheDocument();
    fireEvent.click(row("planned"));
    expect(screen.getByText("20 fl oz left. This visit needs 48 fl oz.")).toBeInTheDocument();
    fireEvent.click(row("fine"));
    expect(screen.queryByText(/On hand/)).toBeNull();
    // Open, a product that is in stock, or not counted, has Order too.
    expect(within(whole("fine")).getByRole("button", { name: "Order" })).toBeInTheDocument();
    fireEvent.click(row("uncounted"));
    expect(within(whole("uncounted")).getByRole("button", { name: "Order" })).toBeInTheDocument();
  });
});
