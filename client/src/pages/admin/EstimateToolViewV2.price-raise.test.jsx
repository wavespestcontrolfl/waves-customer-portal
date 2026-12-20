// @vitest-environment jsdom
// Upward-only estimate price raises (GATE_ESTIMATE_PRICE_RAISE) on EstimateToolViewV2.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { createRoot } from "react-dom/client";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";
import LinePriceOverridesCard from "../../components/admin/LinePriceOverridesCard";

vi.setConfig({ testTimeout: 30000 });
vi.mock("../../components/admin/EstimateSendDialog", () => ({ useEstimateSend: () => vi.fn() }));

const ADDRESS = "500 Example Court, Venice, FL 34285";

const RAISE_RESULT = {
  priceRaiseAvailable: true,
  recurring: {
    serviceCount: 1, tier: "Bronze", waveGuardTier: "Bronze", discount: 0, savings: 0,
    annualBeforeDiscount: 500, grandTotal: 41.67, monthlyTotal: 41.67, annualTotal: 500, annualAfterDiscount: 500,
    services: [{
      service: "pest_control", name: "Pest Control", mo: 41.67, monthly: 41.67,
      perTreatment: 125, visitsPerYear: 4, priceRaisable: true, priceRaiseUnit: "per_application",
    }],
  },
  oneTime: {
    total: 250, otSubtotal: 250, tmInstall: 0, membershipFee: 0, specItems: [],
    items: [{
      service: "one_time_pest", name: "One-Time Pest", price: 250,
      priceOverridable: true, priceRaisable: true, priceRaiseUnit: "one_time",
    }],
  },
  results: {},
  totals: { year1: 750, year2: 500, year2mo: 41.67 },
};

function jsonResponse(body, status = 200) {
  return {
    ok: status < 400, status, json: async () => body,
    clone() { return this; }, text: async () => JSON.stringify(body),
  };
}

let fetchMock;
beforeEach(() => {
  localStorage.setItem("waves_admin_token", "qa-token");
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.spyOn(window, "alert").mockImplementation(() => {});
  fetchMock = vi.fn((url) => {
    const path = String(url);
    if (path.endsWith("/edit-source")) {
      return Promise.resolve(jsonResponse({
        id: "qa-raise-estimate", status: "draft", editable: true, editVersion: "v1",
        customerName: "QA Contact", address: ADDRESS,
        priceRaiseAvailable: true,
        result: RAISE_RESULT,
        inputs: { svcPest: true, svcOtPest: true, homeSqFt: "2200", lotSqFt: "10000", stories: "1" },
        engineRequest: { profile: {}, selectedServices: ["PEST", "OT_PEST"], options: {} },
      }));
    }
    if (path.endsWith("/calculate-estimate")) {
      return Promise.resolve(jsonResponse(structuredClone(RAISE_RESULT)));
    }
    if (path.includes("/discounts")) return Promise.resolve(jsonResponse([]));
    return Promise.resolve(jsonResponse({}));
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const calculateBodies = () => fetchMock.mock.calls
  .filter(([url]) => String(url).endsWith("/calculate-estimate"))
  .map(([, init]) => JSON.parse(init.body));

describe("EstimateToolViewV2 Raise Price card (GATE_ESTIMATE_PRICE_RAISE)", () => {
  it("stays open when it is opened the moment it appears", async () => {
    // Outside act(), so the click lands after the first paint and before React runs the first effects.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    const host = document.body.appendChild(document.createElement("div"));
    const painted = new Promise((resolve) => { new MutationObserver(resolve).observe(host, { childList: true }); });
    const root = createRoot(host);
    root.render(<LinePriceOverridesCard estimate={RAISE_RESULT} appliedOverrides={{}} generating={false} onApply={() => {}} />);
    await painted;
    host.querySelector("button").click();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(document.getElementById("estimate-line-override-pest_control")).toBeInTheDocument();
    root.unmount();
    host.remove();
  });

  it("opens Raise Price across recurring + one-time lines, blocks lower prices, and sends upward { raiseAmount, reason }", async () => {
    render(<MemoryRouter><EstimateToolViewV2 editEstimateId="qa-raise-estimate" /></MemoryRouter>);
    const openBtn = await screen.findByRole("button", { name: "Raise a line price" });
    fireEvent.click(openBtn);

    const pestInput = document.getElementById("estimate-line-override-pest_control");
    const otpInput = document.getElementById("estimate-line-override-one_time_pest");
    expect(pestInput).toBeInTheDocument();
    expect(otpInput).toBeInTheDocument();
    // Lower or equal price is refused in place with Discounts guidance (4B).
    fireEvent.change(pestInput, { target: { value: "110" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Must be higher than $125.00. Use Discounts to lower a price.");

    // Higher price shows live +$20.00 / app delta and quick internal reason presets.
    fireEvent.change(pestInput, { target: { value: "145" } });
    expect(screen.getByText(/\+\$20\.00 \/ app/)).toBeInTheDocument();

    // Missing internal reason blocks Apply cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Apply raises & regenerate" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/Enter an internal reason for Pest Control/);
    expect(calculateBodies()).toHaveLength(0);

    // Selecting a quick preset fills internal reason and Apply sends { raiseAmount: 20, reason }.
    fireEvent.click(screen.getByRole("button", { name: "Heavy pressure / extra labor" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply raises & regenerate" }));
    await waitFor(() => expect(calculateBodies()).toHaveLength(1));
    expect(calculateBodies()[0].options.linePriceOverrides).toEqual({
      pest_control: { raiseAmount: 20, reason: "Heavy pressure / extra labor" },
    });
  });
});
