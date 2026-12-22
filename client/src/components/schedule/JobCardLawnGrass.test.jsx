// @vitest-environment jsdom
// The job card's grass type and lawn size box (owner 2026-12-21): what each state says, and exactly what a save sends.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import JobCardLawnGrass from "./JobCardLawnGrass";

const D = { action: {}, card: "#fff", text: "#111", red: "#c00", muted: "#555", heading: "#111", border: "#ddd", inputBorder: "#aaa", input: "#fff", teal: "#065a8c" };
const OFFICE = { profile: null, irrigation_home_changed_at: "2026-11-02T15:00:00.000Z" };
const TECH = { ...OFFICE, lawnSqftReadOnly: true };
const MISSING = { state: "missing", title: "No grass type or lawn size on file", covers: [], grassType: null, grassLabel: null, lawnSqft: null };
const CONFIRM = { state: "confirm", title: null, covers: [], grassType: "st_augustine", grassLabel: "St. Augustine", lawnSqft: 4200 };
const SAVED = { ...CONFIRM, state: "saved", grassType: "zoysia", grassLabel: "Zoysia" };
const BAHIA = { state: "no_program", title: "No lawn program for Bahia", covers: [], grassType: "bahia", grassLabel: "Bahia", lawnSqft: 4200 };

function setup(lawnGrass, { turf = OFFICE, request = vi.fn(async (url, { body }) => ({ profile: JSON.parse(body) })) } = {}) {
  const onSaved = vi.fn();
  const box = (reading) => <JobCardLawnGrass lawnGrass={reading} customerId="cust-1" turf={turf} request={request} onSaved={onSaved} D={D} />;
  const view = render(box(lawnGrass));
  return { request, onSaved, reread: (reading) => view.rerender(box(reading)), sent: () => JSON.parse(request.mock.calls.at(-1)[1].body) };
}
const button = (name) => screen.getByRole("button", { name });
const tap = (name) => fireEvent.click(button(name));
const typeSize = (value) => fireEvent.change(screen.getByLabelText("Lawn size (sq ft)"), { target: { value } });

afterEach(cleanup);

describe("job card grass type and lawn size", () => {
  it("nothing on file: saves both facts to the turf profile, then waits for the new card", async () => {
    const { request, onSaved, sent, reread } = setup(MISSING);
    expect(screen.getByText("No grass type or lawn size on file")).toBeInTheDocument();
    expect(screen.getByText("The lawn plan needs both before it can list products.")).toBeInTheDocument();
    expect(button("Save")).toBeDisabled();
    tap("Zoysia");
    expect(button("Zoysia")).toHaveAttribute("aria-pressed", "true");
    typeSize("4,200");
    tap("Save");
    expect(await screen.findByText("Saved. Updating the job card…")).toBeInTheDocument();
    expect(request.mock.calls[0][0]).toBe("/admin/customers/cust-1/turf-profile");
    expect(request.mock.calls[0][1].method).toBe("PUT");
    // track_key moves with the grass type (the plan reads it first), and an inactive profile is read by nothing.
    expect(sent()).toEqual({ active: true, grass_type: "zoysia", track_key: "zoysia", grass_confirmed: true, lawn_sqft: 4200, confirmed_as_of: OFFICE.irrigation_home_changed_at });
    expect(onSaved).toHaveBeenCalledOnce();
    reread(SAVED);
    expect(screen.getByText("Grass type: Zoysia")).toBeInTheDocument();
    expect(screen.getByText("Lawn size: 4,200 sq ft")).toBeInTheDocument();
  });

  it("one fact can be saved without guessing the other", async () => {
    const { sent, reread } = setup(MISSING);
    tap("Mixed");
    tap("Save");
    await screen.findByText("Saved. Updating the job card…");
    // Mixed names no program, so an older track goes.
    expect(sent()).toEqual({ active: true, grass_type: "mixed", track_key: null, grass_confirmed: true, confirmed_as_of: OFFICE.irrigation_home_changed_at });
    reread({ ...MISSING, title: "No lawn size on file", grassType: "mixed", grassLabel: "Mixed" });
    expect(screen.getByText("The lawn plan needs it for the mix amounts.")).toBeInTheDocument();
    typeSize("6100");
    tap("Save");
    await screen.findByText("Saved. Updating the job card…");
    // A new size says nothing about the grass, so it does not mark it as checked.
    expect(sent()).toEqual({ active: true, lawn_sqft: 6100, confirmed_as_of: OFFICE.irrigation_home_changed_at });
  });

  it.each(["", "0", "4200.5", "about 4000", "2000000"])("a lawn size of %j is refused, not saved", (value) => {
    const { request } = setup(SAVED);
    tap("Change");
    typeSize(value);
    tap("Save");
    expect(screen.getByRole("alert")).toHaveTextContent("Enter the lawn size as a whole number, like 4200.");
    expect(request).not.toHaveBeenCalled();
  });

  it("grass type from the estimate: Confirm saves it as checked; Change starts from it and can be cancelled", async () => {
    const { sent } = setup(CONFIRM);
    expect(screen.getByText("Grass type: St. Augustine")).toBeInTheDocument();
    expect(screen.getByText("From the estimate. Check it on site.")).toBeInTheDocument();
    tap("Change");
    expect(button("St. Augustine")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Lawn size (sq ft)")).toHaveValue("4200");
    tap("Cancel");
    tap("Confirm");
    await screen.findByText("Saved. Updating the job card…");
    expect(sent()).toEqual({ active: true, grass_type: "st_augustine", track_key: "st_augustine", grass_confirmed: true, confirmed_as_of: OFFICE.irrigation_home_changed_at });
  });

  it("Bahia says why the plan is empty, and Change is the way out", async () => {
    const { sent } = setup(BAHIA);
    expect(screen.getByText("No lawn program for Bahia")).toBeInTheDocument();
    expect(screen.getByText("Celsius and Blindside aren't labeled for Bahia. Enter the actual work.")).toBeInTheDocument();
    tap("Change");
    tap("Bermuda");
    tap("Save");
    await screen.findByText("Saved. Updating the job card…");
    expect(sent()).toMatchObject({ grass_type: "bermuda", track_key: "bermuda" });
  });

  it("a technician picks the grass only: the size prices the lawn, so the office adds it", async () => {
    const { sent, reread } = setup(MISSING, { turf: TECH });
    expect(screen.queryByLabelText("Lawn size (sq ft)")).toBeNull();
    expect(screen.getByText(/The office adds the lawn size\./)).toBeInTheDocument();
    tap("Bermuda");
    tap("Save");
    await screen.findByText("Saved. Updating the job card…");
    expect(sent()).not.toHaveProperty("lawn_sqft");
    // With only the size left there is nothing for a technician to fill in.
    reread({ ...MISSING, title: "No lawn size on file", grassType: "bermuda", grassLabel: "Bermuda" });
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("says so when the server kept the old size, and sends no home stamp it never read", async () => {
    const { sent, onSaved } = setup(MISSING, { turf: null, request: vi.fn(async () => ({ profile: { grass_type: "zoysia", lawn_sqft: null } })) });
    tap("Zoysia");
    typeSize("4200");
    tap("Save");
    expect(await screen.findByRole("alert")).toHaveTextContent("Only the office can save the lawn size.");
    expect(sent()).not.toHaveProperty("confirmed_as_of");
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("a failed save keeps what was entered and can be sent again", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(Object.assign(new Error("Customer not found"), { status: 404 }))
      .mockResolvedValue({ profile: { lawn_sqft: 4200 } });
    const { onSaved } = setup(MISSING, { request });
    tap("Zoysia");
    typeSize("4200");
    tap("Save");
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved. Check your signal and try again.");
    expect(button("Zoysia")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Lawn size (sq ft)")).toHaveValue("4200");
    tap("Save");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Not saved: Customer not found"));
    expect(onSaved).not.toHaveBeenCalled();
    tap("Save");
    await screen.findByText("Saved. Updating the job card…");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
