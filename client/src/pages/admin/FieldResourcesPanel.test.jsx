// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const documents = vi.hoisted(() => ({ available: true }));
vi.mock("../../hooks/useStaffDocumentsAvailable", () => ({ default: () => documents.available }));
vi.mock("../../components/staffDocuments/Library", () => ({ default: () => <div>Staff document list</div> }));
vi.mock("../../components/tech/TechSnapId", () => ({ default: () => <button type="button">Identify</button> }));
vi.mock("../../components/tech/TechEmergencySosDrawer", () => ({ default: ({ open }) => (open ? <div>SOS panel</div> : null) }));
vi.mock("../../components/tech/TechMixCalcDrawer", () => ({ default: ({ open }) => (open ? <div>Mix panel</div> : null) }));

import FieldResourcesPanel from "./FieldResourcesPanel";

const show = () => render(
  <MemoryRouter><Routes><Route element={<Outlet context={{ user: { id: "t1", role: "technician" } }} />}>
    <Route index element={<FieldResourcesPanel />} />
  </Route></Routes></MemoryRouter>,
);
afterEach(() => { cleanup(); documents.available = true; });

describe("Schedule > Resources", () => {
  it("holds SOS, Mix, photo ID, the field links and staff documents", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "SOS" }));
    expect(screen.getByText("SOS panel")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Mix" }));
    expect(screen.getByText("Mix panel")).toBeVisible();
    expect(screen.queryByText("SOS panel")).toBeNull();
    expect(screen.getByRole("button", { name: "Identify" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Time clock and truck check" })).toHaveAttribute("href", "/admin/today");
    expect(screen.getByText("Staff document list")).toBeVisible();
  });

  it("leaves staff documents out while that feature is off", () => {
    documents.available = false;
    show();
    expect(screen.queryByText("Staff document list")).toBeNull();
  });
});
