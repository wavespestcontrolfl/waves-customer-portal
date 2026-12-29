// @vitest-environment jsdom
// Powderpost beetles on the estimate form (owner 2026-12-28): what is asked for each item, and the owner's review of heat prices.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";
import { openQuestion, selectedServices, serviceByKey } from "../../lib/estimateServiceCatalog";
import { priceRows } from "../../lib/estimatePriceRows";

configure({ asyncUtilTimeout: 15000 });
vi.setConfig({ testTimeout: 30000 });
vi.mock("../../components/admin/EstimateSendDialog", () => ({ useEstimateSend: () => vi.fn() }));

const reply = (body) => ({ ok: true, status: 200, json: async () => body, clone() { return this; }, text: async () => JSON.stringify(body) });
let calculated;
beforeEach(() => {
  localStorage.setItem("waves_admin_token", "qa-token");
  calculated = [];
  vi.stubGlobal("fetch", vi.fn((url, init) => {
    if (String(url).endsWith("/calculate-estimate")) {
      calculated.push(JSON.parse(init.body));
      return Promise.resolve(reply({
        recurring: { tier: "Bronze", grandTotal: 0, annualAfterDiscount: 0, services: [] },
        oneTime: { total: 449, items: [] }, results: {}, totals: { year2mo: 0, year1: 449 },
        beetleFurnitureAdvice: "Recommend replacing it. Offer an inspection of the other wood.",
        bedBugMethodPrices: { CHEMICAL: 449, HEAT: 1150, HYBRID: null },
      }));
    }
    return Promise.resolve(reply(String(url).includes("/discounts") ? [] : {}));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const field = (name) => document.getElementById(`estimate-${name}`);
const type = (name, value) => fireEvent.change(field(name), { target: { value } });
const review = () => screen.queryByRole("checkbox", { name: /Owner reviewed this heat price/ });
const open = (props = {}) => {
  render(<MemoryRouter><EstimateToolViewV2 initialAddress="400 Example Court, Venice, FL 34285" {...props} /></MemoryRouter>);
  fireEvent.click(screen.getByRole("checkbox", { name: "Powderpost Beetle Treatment Service" }));
};

describe("the beetle fields", () => {
  it.each([
    ["bare_floor", ["beetleAreaSqFt"]],
    ["open_walls", ["beetleWallLinearFt", "beetleWallHeightFt"]],
    ["finished_trim", ["beetleAreaSqFt"]],
    ["finished_floor", ["beetleFloorBase"]],
    ["furniture", ["beetleReplacementCost", "beetleSubcontractCost"]],
    ["concealed", []],
  ])("%s asks only what its price needs", (item, shown) => {
    open();
    type("beetleItem", item);
    const all = ["beetleFloorBase", "beetleAreaSqFt", "beetleWallLinearFt", "beetleWallHeightFt", "beetleReplacementCost", "beetleSubcontractCost"];
    expect(all.filter((name) => field(name))).toEqual(all.filter((name) => shown.includes(name)));
  });

  it("clears the owner's review when the job changes, and sends it to the server", async () => {
    open();
    type("beetleItem", "finished_floor");
    expect(review()).toBeNull();
    type("beetleFloorBase", "raised");
    type("beetleAreaSqFt", "100");
    fireEvent.click(review());
    expect(review()).toBeChecked();
    type("beetleAreaSqFt", "600");
    expect(review()).not.toBeChecked();
    fireEvent.change(field("homeSqFt") || screen.getAllByLabelText("Home Sq Ft")[0], { target: { value: "1400" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Generate Estimate" })[0]);
    await waitFor(() => expect(calculated).toHaveLength(1));
    expect(calculated[0].selectedServices).toEqual(["POWDERPOST_BEETLE"]);
    expect(calculated[0].options).toMatchObject({ beetleItem: "finished_floor", beetleFloorBase: "raised", beetleAreaSqFt: "600", beetlePriceReviewed: false });
  });

  it("gives a technician the same questions, without the vendor cost or the owner's review", () => {
    open({ walkupScope: { intakeId: "11111111-2222-4333-8444-555555555555" } });
    type("beetleItem", "finished_trim");
    expect(field("beetleAreaSqFt")).toBeInTheDocument();
    expect(review()).toBeNull();
    type("beetleItem", "furniture");
    expect(field("beetleReplacementCost")).toBeInTheDocument();
    expect(field("beetleSubcontractCost")).toBeNull();
  });
});

it("shows the replace advice on furniture only, and sends the replacement cost", async () => {
  open();
  type("beetleItem", "furniture");
  type("beetleReplacementCost", "500");
  fireEvent.change(field("homeSqFt") || screen.getAllByLabelText("Home Sq Ft")[0], { target: { value: "1400" } });
  fireEvent.click(screen.getAllByRole("button", { name: "Generate Estimate" })[0]);
  expect(await screen.findByText(/^Recommend replacing it/)).toBeInTheDocument();
  expect(calculated[0].options).toMatchObject({ beetleReplacementCost: "500" });
  type("beetleItem", "finished_trim");
  expect(screen.queryByText(/^Recommend replacing it/)).toBeNull();
});

it("shows the three bed bug prices side by side after pricing", async () => {
  open();
  fireEvent.click(screen.getByRole("checkbox", { name: "Bed Bug Treatment Service" }));
  fireEvent.change(field("homeSqFt") || screen.getAllByLabelText("Home Sq Ft")[0], { target: { value: "1400" } });
  fireEvent.click(screen.getAllByRole("button", { name: "Generate Estimate" })[0]);
  expect(await screen.findByText("Chemical $449 · Heat $1,150 · Hybrid by quote")).toBeInTheDocument();
});

it("a new address drops the room size, the owner's review and the heated area", () => {
  open();
  type("beetleItem", "finished_trim");
  type("beetleAreaSqFt", "180");
  fireEvent.click(review());
  expect(review()).toBeChecked();
  fireEvent.change(screen.getByRole("textbox", { name: "Service address" }), { target: { value: "77 Sample Road, Venice, FL 34285" } });
  expect(field("beetleItem")).toHaveValue("");
  type("beetleItem", "finished_trim");
  expect(field("beetleAreaSqFt")).toHaveValue(null);
  expect(review()).not.toBeChecked();
});

it("the quick estimate keeps a beetle job and a separate Bora-Care job apart", () => {
  const rows = (form, items) => Object.fromEntries(priceRows({ oneTime: { items }, recurring: {}, results: {} }, selectedServices({ svcBeetle: true, ...form })).rows
    .map((row) => [row.service.key, row.price]));
  const boraCare = { service: "bora_care", price: 255 };
  expect(rows({ beetleItem: "finished_trim", svcBoracare: true }, [{ service: "powderpost_beetle", price: 1295 }, boraCare]))
    .toEqual({ svcBeetle: 1295, svcBoracare: 255 });
  expect(rows({ beetleItem: "bare_floor" }, [{ service: "bora_care", price: 355 }])).toEqual({ svcBeetle: 355 });
});

it("the quick estimate asks the same questions in order", () => {
  const next = (form) => openQuestion(serviceByKey("svcBeetle"), form, new Set())?.field ?? null;
  expect(next({})).toBe("beetleItem");
  expect(next({ beetleItem: "finished_floor" })).toBe("beetleFloorBase");
  expect(next({ beetleItem: "finished_floor", beetleFloorBase: "raised" })).toBe("beetleAreaSqFt");
  expect(next({ beetleItem: "finished_floor", beetleFloorBase: "slab" })).toBeNull();
  expect(next({ beetleItem: "open_walls" })).toBe("beetleWallLinearFt");
  expect(next({ beetleItem: "concealed" })).toBeNull();
});
