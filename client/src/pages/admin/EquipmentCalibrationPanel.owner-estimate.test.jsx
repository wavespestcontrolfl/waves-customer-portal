// @vitest-environment jsdom
// Owner 2026-11-27 ("we will use the best guess"): a sprayer number with no expiry reads "Owner estimate", shows no expiry line
// and no Verify prompt. A row with an expiry keeps both.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import EquipmentCalibrationPanel from "./EquipmentCalibrationPanel";

vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: () => {} }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function stubApi(calibration, listed = calibration ? [{ ...calibration, equipment_system_id: "sys-1" }] : []) {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = String(url);
    let body = {};
    if (path.endsWith("/admin/equipment-systems")) body = { systems: [{ id: "sys-1", name: "FlowZone Typhoon 3.0 #1", system_type: "backpack" }] };
    else if (path.endsWith("/admin/equipment-systems/sys-1")) body = { calibration };
    else if (path.endsWith("/equipment-systems/calibrations")) body = { calibrations: listed };
    else if (path.endsWith("/reconciliation")) body = { systems: [] };
    return { ok: true, json: async () => body };
  }));
}

async function openSystem() {
  render(<EquipmentCalibrationPanel />);
  fireEvent.click(await screen.findByRole("button", { name: /FlowZone Typhoon 3\.0 #1/ }));
  await screen.findByText("New calibration test");
}

it("an owner estimate with no expiry: the status label, no expiry and no verify prompt", async () => {
  stubApi({ id: "cal-1", calibration_status: "owner_estimate", carrier_gal_per_1000: "2.000", expires_at: null, calibrated_at: "2026-11-27T15:00:00Z" });
  await openSystem();
  expect(await screen.findByText("Owner estimate")).toBeInTheDocument();
  expect(screen.queryByText("Expires")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Verify" })).not.toBeInTheDocument();
});

it("an estimate with an expiry keeps the expiry line and the verify prompt", async () => {
  stubApi({ id: "cal-1", calibration_status: "estimated", carrier_gal_per_1000: "1.330", expires_at: "2026-12-07T14:00:00Z", calibrated_at: "2026-11-07T14:00:00Z" });
  await openSystem();
  expect(await screen.findByText("Expires")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Verify" })).toBeInTheDocument();
});

it("an ordinary estimate with no expiry shows no expiry line but keeps the verify prompt", async () => {
  stubApi({ id: "cal-1", calibration_status: "estimated", carrier_gal_per_1000: "1.330", expires_at: null, calibrated_at: "2026-11-07T14:00:00Z" });
  await openSystem();
  expect(await screen.findByRole("button", { name: "Verify" })).toBeInTheDocument();
  expect(screen.queryByText("Expires")).not.toBeInTheDocument();
});

// Admin audit 2026-12-19: a refused entry says which number is wrong.
it("a refused calibration shows the server's reason, not only that it is invalid", async () => {
  stubApi(null);
  const reads = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => (options.method === "POST"
    ? { ok: false, status: 400, json: async () => ({ error: "Invalid calibration", details: ["computed carrier_gal_per_1000 must be between 0.25 and 10", "pressure_psi must be a number"] }) }
    : reads(url, options)));
  await openSystem();
  fireEvent.change(await screen.findByLabelText("Square feet sprayed"), { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText("Gallons used"), { target: { value: "50" } });
  fireEvent.click(screen.getByRole("button", { name: "Save calibration" }));
  expect(await screen.findByText("Save failed: Invalid calibration: computed carrier_gal_per_1000 must be between 0.25 and 10; pressure_psi must be a number")).toBeInTheDocument();
});

it("a refusal with no details keeps its plain reason", async () => {
  stubApi(null);
  const reads = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options = {}) => (options.method === "POST"
    ? { ok: false, status: 409, json: async () => ({ error: "Another calibration was saved first" }) }
    : reads(url, options)));
  await openSystem();
  fireEvent.change(await screen.findByLabelText("Square feet sprayed"), { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText("Gallons used"), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "Save calibration" }));
  expect(await screen.findByText("Save failed: Another calibration was saved first")).toBeInTheDocument();
});

it("each sprayer says its number before it is opened, and an old test says Expired", async () => {
  stubApi({ id: "cal-1", calibration_status: "field_verified", carrier_gal_per_1000: "2.000", expires_at: "2026-01-05T14:00:00Z" });
  render(<EquipmentCalibrationPanel />);
  const row = await screen.findByRole("button", { name: /FlowZone Typhoon 3\.0 #1/ });
  await vi.waitFor(() => expect(row).toHaveTextContent("2 gal per 1,000 sq ft"));
  expect(row).toHaveTextContent("Expired");
  expect(row).not.toHaveTextContent("Field verified");
});

it("a sprayer with no number says Not calibrated, but not when the numbers could not be read", async () => {
  stubApi(null);
  render(<EquipmentCalibrationPanel />);
  expect(await screen.findByText("Not calibrated")).toBeInTheDocument();
  cleanup();
  const reads = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => (String(url).endsWith("/calibrations") ? { ok: false, status: 500, json: async () => ({ error: "Synthetic outage" }) } : reads(url, options)));
  render(<EquipmentCalibrationPanel />);
  expect(await screen.findByText("Could not load calibrations: Synthetic outage")).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: /FlowZone Typhoon 3\.0 #1/ })).toBeInTheDocument();
  expect(screen.queryByText("Not calibrated")).not.toBeInTheDocument();
});

it("a saved test sends the computed rate and shows on the sprayer's line", async () => {
  stubApi(null);
  const reads = fetch.getMockImplementation();
  const sent = [];
  fetch.mockImplementation(async (url, options = {}) => {
    if (options.method !== "POST") return reads(url, options);
    sent.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ calibration: { id: "cal-2", carrier_gal_per_1000: "1.500", calibration_status: "field_verified", expires_at: "2099-01-01T00:00:00Z" } }) };
  });
  await openSystem();
  fireEvent.change(screen.getByLabelText("Square feet sprayed"), { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText("Gallons used"), { target: { value: "1.5" } });
  fireEvent.click(screen.getByRole("button", { name: "Save calibration" }));
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  expect(sent).toEqual([{ carrier_gal_per_1000: 1.5, test_area_sqft: 1000, captured_gallons: 1.5 }]);
  expect(screen.getByRole("button", { name: /FlowZone Typhoon 3\.0 #1/ })).toHaveTextContent("1.5 gal per 1,000 sq ftField verified");
  expect(screen.queryByText(/until it is calibrated/)).not.toBeInTheDocument();
});

it("opening a sprayer shows its number even when the list of numbers could not be read", async () => {
  stubApi({ id: "cal-1", calibration_status: "field_verified", carrier_gal_per_1000: "2.000", expires_at: "2099-01-05T14:00:00Z" });
  const reads = fetch.getMockImplementation();
  fetch.mockImplementation(async (url, options) => (String(url).endsWith("/calibrations") ? { ok: false, status: 500, json: async () => ({ error: "Synthetic outage" }) } : reads(url, options)));
  await openSystem();
  expect(screen.getByRole("button", { name: /FlowZone Typhoon 3\.0 #1/ })).toHaveTextContent("2 gal per 1,000 sq ftField verified");
});

it("Verify waits while a new test is saving, so a refused save still says why", async () => {
  stubApi({ id: "cal-1", calibration_status: "estimated_not_field_verified", carrier_gal_per_1000: "2.000", expires_at: null });
  const reads = fetch.getMockImplementation();
  let refuse;
  fetch.mockImplementation((url, options = {}) => (options.method === "POST" ? new Promise(resolve => { refuse = () => resolve({ ok: false, status: 500, json: async () => ({ error: "Synthetic refusal" }) }); }) : reads(url, options)));
  await openSystem();
  fireEvent.change(screen.getByLabelText("Square feet sprayed"), { target: { value: "1000" } });
  fireEvent.change(screen.getByLabelText("Gallons used"), { target: { value: "1.5" } });
  fireEvent.click(screen.getByRole("button", { name: "Save calibration" }));
  await vi.waitFor(() => expect(refuse).toBeTypeOf("function"));
  expect(screen.getByRole("button", { name: "Verify" })).toBeDisabled();
  refuse();
  expect(await screen.findByText("Save failed: Synthetic refusal")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Verify" })).toBeEnabled();
});
