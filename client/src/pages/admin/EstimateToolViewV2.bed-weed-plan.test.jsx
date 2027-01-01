// @vitest-environment jsdom
// Bed Weed Control, the plan (GATE_BED_WEEDS), on the staff estimator: offered only while the server lists the one-time bed job
// (one switch sells both), priced from the bed size on the form, and never sent without one.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";

vi.setConfig({ testTimeout: 30000 });
vi.mock("../../components/admin/EstimateSendDialog", () => ({ useEstimateSend: () => vi.fn() }));

const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const ITEM = { key: "bed_pre_emergent", name: "One-Time Bed Weed Control", areaLabel: "Bed area", tiers: [1000, 2000, 3500] };
const RESULT = {
  recurring: { tier: "Bronze", grandTotal: 44.5, annualAfterDiscount: 534, services: [{ service: "bed_weed_control", name: "Bed Weed Control", mo: 44.5, annual: 534 }] },
  oneTime: { total: 0, items: [] }, results: {}, totals: { year2mo: 44.5, year1: 534 },
};
let fetchMock;
let items;
beforeEach(() => {
  items = [ITEM];
  localStorage.setItem("waves_admin_token", "qa-token");
  vi.spyOn(window, "confirm").mockReturnValue(true);
  fetchMock = vi.fn(async (url) => {
    const path = String(url);
    if (path.includes("/admin/pricing-config/lawn_pricing_v2")) return jsonResponse({ featureAvailable: true, areaAddOns: { enabled: items.length > 0, items } });
    if (path.endsWith("/estimator/property-lookup")) return jsonResponse({ enriched: { homeSqFt: 2000, lotSqFt: 9000, stories: 1 }, errors: [] });
    if (path.endsWith("/calculate-estimate")) return jsonResponse(structuredClone(RESULT));
    return jsonResponse(path.includes("/discounts") ? [] : {});
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

const calls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/calculate-estimate")).map(([, init]) => JSON.parse(init.body));
const open = () => render(<MemoryRouter><EstimateToolViewV2 initialAddress="500 Example Court, Venice, FL 34285" /></MemoryRouter>);
const plan = { name: "Bed Weed Control" };
const generate = () => fireEvent.click(screen.getByRole("button", { name: /^(Generate Estimate|Regenerate)$/ }));

it("is not offered while the switch is off", async () => {
  items = [];
  open();
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("lawn_pricing_v2"))).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.queryByRole("switch", plan)).not.toBeInTheDocument();
});

it("asks for the bed size, then sends the plan with it", async () => {
  open();
  fireEvent.click(await screen.findByRole("switch", plan));
  generate();
  expect(await screen.findByText("Enter the bed area for Bed Weed Control.")).toBeInTheDocument();
  expect(calls()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /^(OK|Got it|Close)$/ }));
  fireEvent.change(screen.getByLabelText("Bed Area (sq ft)"), { target: { value: "1800" } });
  generate();
  await waitFor(() => expect(calls()).toHaveLength(1));
  expect(calls()[0].selectedServices).toEqual(["BED_WEED_CONTROL"]);
  expect(calls()[0].options.bedWeedAreaSqFt).toBe(1800);
});
