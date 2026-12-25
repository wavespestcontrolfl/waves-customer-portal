// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const documents = vi.hoisted(() => ({ available: true }));
vi.mock("../../hooks/useStaffDocumentsAvailable", () => ({ default: () => documents.available }));
vi.mock("../../components/staffDocuments/Library", () => ({ default: () => <div>Staff document list</div> }));
vi.mock("../../components/tech/TechSnapId", () => ({
  default: () => <button type="button">Identify</button>,
  snapFetch: vi.fn(async (path) => (path === "/tech/answers"
    ? { kinds: [{ kind: "access_notes", label: "Access notes" }, { kind: "promises", label: "Customer promises" }] }
    : { title: "Access notes", lines: ["Side gate on the left."] })),
}));
vi.mock("../../components/tech/TechMixCalcDrawer", () => ({ default: ({ open }) => (open ? <div>Mix panel</div> : null) }));

import FieldResourcesPanel from "./FieldResourcesPanel";

const show = () => render(
  <MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "t1", role: "technician" } }} />}>
    <Route index element={<FieldResourcesPanel />} />
  </Route></Routes></MemoryRouter>,
);
afterEach(() => { cleanup(); documents.available = true; });

describe("Schedule > Resources", () => {
  it("holds Mix, photo ID, the field links and staff documents", () => {
    show();
    // Emergency numbers are in Quick Links, as in the office's Messages.
    expect(screen.queryByRole("button", { name: /^(SOS|Emergency)$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Mix" }));
    expect(screen.getByText("Mix panel")).toBeVisible();
    expect(screen.getByRole("button", { name: "Identify" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Lawn Diagnostic" })).toHaveAttribute("href", "/admin/today/lawn-diagnostic");
    // It is the Check button of the Truck tab.
    expect(screen.queryByRole("link", { name: "Truck check" })).toBeNull();
    expect(screen.getByText("Staff document list")).toBeVisible();
  });

  it("opens a quick answer about the stop, without the commands only Today can run", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Access notes" }));
    expect(await screen.findByText("Side gate on the left.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close answer" }));
    expect(screen.getByRole("button", { name: "Customer promises" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Close stop" })).toBeNull();
  });

  it("leaves staff documents out while that feature is off", () => {
    documents.available = false;
    show();
    expect(screen.queryByText("Staff document list")).toBeNull();
  });
});
