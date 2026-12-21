// @vitest-environment jsdom
// Owner 2026-11-27 ("we will use the best guess"): a sprayer number with no expiry reads "Owner estimate", shows no expiry line
// and no "Verify Calibration" prompt. A row with an expiry keeps both.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import EquipmentCalibrationPanel from "./EquipmentCalibrationPanel";

vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: () => {} }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function stubApi(calibration) {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = String(url);
    let body = {};
    if (path.endsWith("/admin/equipment-systems")) body = { systems: [{ id: "sys-1", name: "FlowZone Typhoon 3.0 #1", system_type: "backpack" }] };
    else if (path.endsWith("/admin/equipment-systems/sys-1")) body = { calibration };
    else if (path.endsWith("/reconciliation")) body = { systems: [] };
    return { ok: true, json: async () => body };
  }));
}

async function openSystem() {
  render(<EquipmentCalibrationPanel />);
  const select = await screen.findByLabelText("Equipment system");
  await screen.findByRole("option", { name: /FlowZone Typhoon 3\.0 #1/ });
  fireEvent.change(select, { target: { value: "sys-1" } });
}

it("an owner estimate with no expiry: the status label, no expiry and no verify prompt", async () => {
  stubApi({ id: "cal-1", calibration_status: "owner_estimate", carrier_gal_per_1000: "2.000", expires_at: null, calibrated_at: "2026-11-27T15:00:00Z" });
  await openSystem();
  expect(await screen.findByText("Owner estimate")).toBeInTheDocument();
  expect(screen.queryByText("expires:")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Verify Calibration" })).not.toBeInTheDocument();
});

it("an estimate with an expiry keeps the expiry line and the verify prompt", async () => {
  stubApi({ id: "cal-1", calibration_status: "estimated", carrier_gal_per_1000: "1.330", expires_at: "2026-12-07T14:00:00Z", calibrated_at: "2026-11-07T14:00:00Z" });
  await openSystem();
  expect(await screen.findByText("expires:")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Verify Calibration" })).toBeInTheDocument();
});

it("an ordinary estimate with no expiry shows no expiry line but keeps the verify prompt", async () => {
  stubApi({ id: "cal-1", calibration_status: "estimated", carrier_gal_per_1000: "1.330", expires_at: null, calibrated_at: "2026-11-07T14:00:00Z" });
  await openSystem();
  expect(await screen.findByRole("button", { name: "Verify Calibration" })).toBeInTheDocument();
  expect(screen.queryByText("expires:")).not.toBeInTheDocument();
});

// Admin audit 2026-12-19: a refused entry says which number is wrong.
it("a refused calibration shows the server's reason, not only that it is invalid", async () => {
  stubApi(null);
  const reads = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => (options.method === "POST"
    ? { ok: false, status: 400, json: async () => ({ error: "Invalid calibration", details: ["computed carrier_gal_per_1000 must be between 0.25 and 10", "pressure_psi must be a number"] }) }
    : reads(url, options)));
  await openSystem();
  fireEvent.change(await screen.findByLabelText("Test area (sqft)"), { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText("Captured gallons"), { target: { value: "50" } });
  fireEvent.click(screen.getByRole("button", { name: /Save Calibration/ }));
  expect(await screen.findByText("Save failed: Invalid calibration: computed carrier_gal_per_1000 must be between 0.25 and 10; pressure_psi must be a number")).toBeInTheDocument();
});

it("a refusal with no details keeps its plain reason", async () => {
  stubApi(null);
  const reads = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => (options.method === "POST"
    ? { ok: false, status: 409, json: async () => ({ error: "Another calibration was saved first" }) }
    : reads(url, options)));
  await openSystem();
  fireEvent.change(await screen.findByLabelText("Test area (sqft)"), { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText("Captured gallons"), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: /Save Calibration/ }));
  expect(await screen.findByText("Save failed: Another calibration was saved first")).toBeInTheDocument();
});
