// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import PestBandTests from "./PestBandTests";

afterEach(cleanup);
const saved = { id: "t1", gal_per_1000: "2.000", nozzle_name: "Yellow fan", pressure_setting: "3", technician_name: null, tested_at: "2026-12-23T18:00:00Z" };
const backpack = (method_tests) => ({ system: { id: "sys-1", system_type: "backpack" }, method_tests });
const requestWith = (answers) => vi.fn(async (path) => answers[path] || {});
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it("saves a test by nozzle, pressure and technician, then takes it out of use", async () => {
  const request = requestWith({
    "/admin/dispatch/technicians": { technicians: [{ id: "tech-1", name: "Sample Tech" }] },
    "/admin/equipment-systems/sys-1/method-tests": { method_tests: [saved] },
  });
  render(<PestBandTests detail={backpack([])} request={request} />);
  expect(screen.getByText("Not tested yet. Pest visits use the target.")).toBeInTheDocument();
  await screen.findByRole("option", { name: "Sample Tech" });
  const save = screen.getByRole("button", { name: "Save pest band test" });
  type("Square feet sprayed", "1000"); type("Gallons used", "2");
  expect(screen.getByRole("status")).toHaveTextContent("2 gal per 1,000 sq ft");
  expect(save).toBeDisabled();
  type("Nozzle", "Yellow fan"); type("Pressure setting", "3"); type("Technician", "tech-1");
  fireEvent.click(save);
  expect(await screen.findByText(/Yellow fan · 3 · Every technician/)).toBeInTheDocument();
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ test_area_sqft: "1000", captured_gallons: "2", nozzle_name: "Yellow fan", pressure_setting: "3", technician_id: "tech-1" });
  // Remove asks first; Cancel keeps the test.
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(request).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  fireEvent.click(await screen.findByRole("button", { name: "Remove test" }));
  await waitFor(() => expect(screen.queryByText(/Yellow fan · 3/)).not.toBeInTheDocument());
  expect(request).toHaveBeenLastCalledWith("/admin/equipment-systems/method-tests/t1/retire", { method: "POST" });
});

it("a failed save keeps what was typed; a technician only reads", async () => {
  const request = vi.fn(async (path) => { if (path.endsWith("method-tests")) throw new Error("Sprayer test not saved"); return { technicians: [] }; });
  const { unmount } = render(<PestBandTests detail={backpack([])} request={request} />);
  type("Square feet sprayed", "1000"); type("Gallons used", "2"); type("Nozzle", "Yellow fan"); type("Pressure setting", "3");
  fireEvent.click(screen.getByRole("button", { name: "Save pest band test" }));
  expect(await screen.findByText("Sprayer test not saved")).toBeInTheDocument();
  expect(screen.getByLabelText("Nozzle")).toHaveValue("Yellow fan");
  unmount();
  render(<PestBandTests detail={backpack([saved])} readOnly request={request} />);
  expect(screen.getByText("2 gal per 1,000 sq ft")).toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("shows nothing for a truck tank or before a sprayer is picked", () => {
  const { container } = render(<><PestBandTests detail={null} /><PestBandTests detail={{ system: { id: "tank", system_type: "tank" }, method_tests: [] }} /></>);
  expect(container).toBeEmptyDOMElement();
});
