// @vitest-environment jsdom
// The WDO assistant bar: what it looks up, and what reaches the report only on a tap.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

import WdoIntelligenceBar from "./WdoIntelligenceBar";

const reply = (data, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => data });
const button = (name) => screen.getByRole("button", { name });
const bar = (props) => render(<WdoIntelligenceBar customerId="c1" propertyAddress="1 Example Way" {...props} />);

beforeEach(() => { adminFetch.mockReset(); vi.stubGlobal("React", React); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("analyzes with the chosen photo, fills blank fields, and replaces typed ones only on a tap", async () => {
  const onApplySuggestions = vi.fn(); const onEvidencePhotoSelected = vi.fn();
  const suggestedFindings = { inspection_scope: "Interior and attic" };
  adminFetch.mockResolvedValue(reply({ suggestedFindings, reviewNotes: ["Check the garage."] }));
  bar({ onApplySuggestions, onEvidencePhotoSelected });
  const photo = new File(["x"], "sticker.jpg", { type: "image/jpeg" });
  fireEvent.change(screen.getByLabelText("Choose prior treatment photo"), { target: { files: [photo] } });
  expect(onEvidencePhotoSelected).toHaveBeenCalledWith(photo);
  fireEvent.click(button("Analyze"));
  expect(await screen.findByText("Check the garage.")).toBeInTheDocument();
  const [path, { body }] = adminFetch.mock.calls[0];
  expect(path).toBe("/admin/projects/wdo-intelligence");
  expect(body.get("previous_treatment_photo")).toBe(photo);
  expect(onApplySuggestions.mock.calls).toEqual([[suggestedFindings, { overwrite: false }]]);
  fireEvent.click(button("Replace fields"));
  expect(onApplySuggestions).toHaveBeenLastCalledWith(suggestedFindings, { overwrite: true });
});

it("shows a found treatment history with its caution, and copies it only on a tap", async () => {
  const onApplyHistory = vi.fn();
  const history = { previousTreatment: "yes", treatmentNotes: "Tent in 2019", confidence: "high", sources: ["https://permits.example.invalid/1"] };
  adminFetch.mockResolvedValue(reply({ history }));
  bar({ onApplyHistory });
  fireEvent.click(button("Treatment history"));
  expect(await screen.findByText(/Auto-pulled — verify on site before filing\./)).toHaveTextContent("Confidence: high · source · Auto-pulled");
  expect(screen.getByText("YES")).toBeInTheDocument();
  expect(onApplyHistory).not.toHaveBeenCalled();
  fireEvent.click(button("Apply to Section 4"));
  expect(onApplyHistory).toHaveBeenCalledWith(history);
  expect(button("Refresh history")).toBeInTheDocument();
});

it("says why a lookup failed, and asks for a property first", async () => {
  adminFetch.mockResolvedValue(reply({ error: "County site is down" }, false));
  const view = bar();
  fireEvent.click(button("Treatment history"));
  expect(await screen.findByRole("alert")).toHaveTextContent("County site is down");
  view.rerender(<WdoIntelligenceBar />);
  fireEvent.click(button("Analyze"));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Pick a customer or enter the property address first."));
  expect(adminFetch).toHaveBeenCalledTimes(1);
});
