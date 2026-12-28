// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EstimateToolViewV2 from "./EstimateToolViewV2";

const json = (body, status = 200) => Promise.resolve({
  ok: status < 300, status, json: () => Promise.resolve(body), clone() { return this; }, text: () => Promise.resolve(JSON.stringify(body)),
});
const priced = (terms) => ({
  property: { homeSqFt: 2000, lotSqFt: 8000 },
  recurring: { tier: "Bronze", grandTotal: 20, services: [{ service: "termite_bait", name: "Termite Protection", annual: 240, visitsPerYear: 1, perTreatment: 240 }] },
  oneTime: { membershipFee: 0, otSubtotal: 0, total: 0, items: [], specItems: [] },
  totals: { year1: 240, year2: 240 },
  results: { tmBait: { system: "trelona", plan: "annual_monitoring", sta: 20, annualFee: terms ? 240 : 369, setupFee: terms ? 0 : 564, ti: terms ? 0 : 564, bmo: 20,
    ...(terms ? { termiteTermsApplied: { regularSetupFee: 564, ourAnnualFee: 369, otherYearlyPrice: 240 } } : {}) } },
});

let bodies;
let role;
beforeEach(() => {
  bodies = {};
  localStorage.setItem("waves_admin_token", "test-token");
  role = "admin";
  vi.stubGlobal("fetch", vi.fn((url, options = {}) => {
    const path = String(url);
    if (path.includes("/admin/discounts")) return json([]);
    if (path.includes("/termite-terms-accepted-count")) return json({ homes: 3 });
    if (path.includes("/calculate-estimate")) {
      bodies.calculate = JSON.parse(options.body);
      return json(priced(bodies.calculate.operatorTermiteTerms));
    }
    if (path.endsWith("/api/admin/estimates") && options.method === "POST") {
      bodies.save = JSON.parse(options.body);
      return json({ id: "est-1", token: "tok-1", editVersion: "v1", status: "draft", viewUrl: "/estimate/tok-1" }, 201);
    }
    return json({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const SETUP = "estimate-termiteStationSetup";
const THEIRS = "estimate-termiteOtherYearlyPrice";
const control = (container, id) => container.querySelector(`#${id}`);

async function openTermite() {
  localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
  const { container } = render(<MemoryRouter><EstimateToolViewV2 initialAddress="123 Main St, Bradenton, FL 34211" /></MemoryRouter>);
  const box = await waitFor(() => {
    const el = [...container.querySelectorAll('input[type="checkbox"]')].find((i) => /Termite Bait/i.test(i.closest("label")?.textContent || ""));
    if (!el) throw new Error("termite checkbox not rendered");
    return el;
  });
  fireEvent.click(box);
  await waitFor(() => expect(control(container, "estimate-termitePlan")).toBeTruthy());
  return container;
}

describe("Station setup on a yearly termite quote", () => {
  it("starts on Standard with no price box, and shows the box and the count for another company's stations", async () => {
    const container = await openTermite();
    expect(control(container, SETUP)).toHaveValue("standard");
    expect(control(container, THEIRS)).toBeNull();
    fireEvent.change(control(container, SETUP), { target: { value: "replacing" } });
    expect(control(container, THEIRS)).toBeTruthy();
    expect(await screen.findByText("Homes accepted: 3 of 5")).toBeInTheDocument();
  });

  it("is not offered on the quarterly plan", async () => {
    const container = await openTermite();
    fireEvent.change(control(container, "estimate-termitePlan"), { target: { value: "quarterly" } });
    expect(control(container, SETUP)).toBeNull();
  });

  it("prices and saves the choice, shows $0 beside the regular price, and sends nothing on Standard", async () => {
    const container = await openTermite();
    fireEvent.change(container.querySelector('input[placeholder="e.g. 2000"]') || screen.getByLabelText(/Home Sq Ft/i), { target: { value: "2000" } });
    const generate = () => fireEvent.click(screen.getByRole("button", { name: /^Generate Estimate$/i }));
    generate();
    await waitFor(() => expect(bodies.calculate).toBeTruthy());
    expect(bodies.calculate.operatorTermiteTerms).toBeUndefined();

    fireEvent.change(control(container, SETUP), { target: { value: "replacing" } });
    fireEvent.change(control(container, THEIRS), { target: { value: "240" } });
    generate();
    await waitFor(() => expect(bodies.calculate.operatorTermiteTerms).toEqual({ waiveSetup: true, otherYearlyPrice: 240 }));
    const summary = await screen.findByText("Regular $564.00");
    expect(summary.closest("details")).toBeNull();
    expect(screen.getByText("Regular $369.00")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(bodies.save?.estimateData?.operatorTermiteTerms).toEqual({ waiveSetup: true, otherYearlyPrice: 240 }));
  });

  it("goes back to Standard with no price when the quote moves to another home", async () => {
    const container = await openTermite();
    fireEvent.change(control(container, SETUP), { target: { value: "replacing" } });
    fireEvent.change(control(container, THEIRS), { target: { value: "240" } });
    fireEvent.change(screen.getByDisplayValue("123 Main St, Bradenton, FL 34211"), { target: { value: "900 Other Ave, Sarasota, FL 34232" } });
    await waitFor(() => expect(control(container, SETUP) ?? { value: "standard" }).toHaveProperty("value", "standard"));
    expect(control(container, THEIRS)).toBeNull();
  });

  it("goes back to Standard when another customer is picked", async () => {
    const container = await openTermite();
    fireEvent.change(control(container, SETUP), { target: { value: "replacing" } });
    fireEvent.change(container.querySelector("#estimate-customerName"), { target: { value: "Pat Example" } });
    await waitFor(() => expect(control(container, SETUP)).toHaveValue("standard"));
  });

  it("is not offered to a technician login", async () => {
    role = "technician";
    const container = await openTermite();
    expect(control(container, SETUP)).toBeNull();
  });
});

describe("The length line under Perimeter LF Override", () => {
  it("shows the estimated length and goes away once staff type one", async () => {
    const container = await openTermite();
    const override = control(container, "estimate-termitePerimeterLF");
    fireEvent.change(control(container, "estimate-termiteFootprintSqFt"), { target: { value: "1677" } });
    fireEvent.change(control(container, "estimate-termiteBaitComplexity"), { target: { value: "standard" } });
    expect(screen.getByText("Using about 205 ft, estimated from footprint")).toBeInTheDocument();
    expect(override).toHaveValue(null);
    fireEvent.change(override, { target: { value: "220" } });
    expect(screen.queryByText(/estimated from footprint/)).toBeNull();
  });
});
