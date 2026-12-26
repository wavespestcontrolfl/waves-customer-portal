// @vitest-environment jsdom
// The job card's treatment pick (owner 2026-12-26): when it shows, exactly what a save sends, and what a failed save says.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import JobCardLawnTreatment from "./JobCardLawnTreatment";

const D = { action: {}, card: "#fff", text: "#111", red: "#c00", heading: "#111", border: "#ddd", inputBorder: "#aaa", teal: "#065a8c" };
function setup(lawnTreatment, request = vi.fn(async () => ({}))) {
  const onSaved = vi.fn();
  const box = (reading) => <JobCardLawnTreatment lawnTreatment={reading} serviceId="visit-1" request={request} onSaved={onSaved} D={D} />;
  const view = render(box(lawnTreatment));
  return { request, onSaved, view, reread: (reading) => view.rerender(box(reading)) };
}
const button = (name) => screen.getByRole("button", { name });
const tap = (name) => fireEvent.click(button(name));

afterEach(cleanup);

describe("job card treatment pick", () => {
  it("shows nothing when the booking names its treatment", () => {
    expect(setup(undefined).view.container).toBeEmptyDOMElement();
  });

  it("asks, saves one pick, then shows it with a Change button", async () => {
    const { request, onSaved, reread } = setup({ picked: null });
    expect(screen.getByText("No treatment picked")).toBeInTheDocument();
    expect(button("Save")).toBeDisabled();
    tap("Weeds");
    tap("Fungus");
    expect(button("Weeds")).toHaveAttribute("aria-pressed", "false");
    expect(request).not.toHaveBeenCalled();
    tap("Save");
    expect(await screen.findByText("Saved. Updating the job card…")).toBeInTheDocument();
    expect(request.mock.calls).toEqual([["/admin/schedule/visit-1/lawn-treatment", { method: "PUT", body: JSON.stringify({ treatment: "fungicide" }) }]]);
    expect(onSaved).toHaveBeenCalledOnce();
    reread({ picked: "fungicide" });
    expect(screen.getByText("Treatment: Fungus")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Weeds" })).toBeNull();
    tap("Change");
    expect(button("Fungus")).toHaveAttribute("aria-pressed", "true");
    expect(button("Save")).toBeDisabled();
    tap("Insects");
    tap("Cancel");
    expect(screen.getByText("Treatment: Fungus")).toBeInTheDocument();
  });

  it("a failed save keeps the pick and says so", async () => {
    const { onSaved } = setup({ picked: null }, vi.fn(async () => { throw new Error("down"); }));
    tap("Weeds");
    tap("Save");
    expect(await screen.findByRole("alert")).toHaveTextContent("Not saved. Check your signal and try again.");
    expect(button("Weeds")).toHaveAttribute("aria-pressed", "true");
    expect(onSaved).not.toHaveBeenCalled();
  });
});
