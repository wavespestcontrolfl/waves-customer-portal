// @vitest-environment jsdom
import React from "react";
import { createPortal } from "react-dom";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

vi.mock("./DocumentTemplatesPage", () => ({
  default: ({ mobileActionTarget }) => (
    <div>
      Templates workspace
      {mobileActionTarget && createPortal(<button type="button">New Contract</button>, mobileActionTarget)}
    </div>
  ),
}));
vi.mock("./DocumentRequestsPage", () => ({
  default: () => <div>Requests workspace</div>,
}));

import ContractsPage from "./ContractsPage";

afterEach(cleanup);

async function renderHub(entry = "/admin/contracts") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/admin/contracts" element={<ContractsPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText(/workspace/);
}

describe("ContractsPage", () => {
  it("renders a slim Templates/Requests switcher with no category filter bar", async () => {
    await renderHub();

    expect(screen.getByRole("heading", { level: 1, name: "Documents" })).toBeInTheDocument();
    const templatesTab = screen.getByRole("button", { name: "Templates" });
    const requestsTab = screen.getByRole("button", { name: "Requests" });
    expect(templatesTab).toHaveAttribute("aria-current", "page");
    expect(templatesTab).toHaveClass("ui-workspace-nav-action");
    expect(templatesTab).not.toHaveClass("ui-btn-primary");
    expect(requestsTab).not.toHaveAttribute("aria-current");
    expect(screen.queryByRole("navigation", { name: "Template category" })).not.toBeInTheDocument();
    expect(screen.getByText("Templates workspace")).toBeInTheDocument();
  });

  it("puts the phone create action above both section rows", async () => {
    await renderHub();

    const names = screen.getAllByRole("button").map((button) => button.textContent);
    expect(names).toEqual(["New Contract", "Forms", "Lawn", "Prospects", "Contracts", "Templates", "Requests"]);
  });

  it("switches tabs cleanly between Templates and Requests", async () => {
    await renderHub();

    fireEvent.click(screen.getByRole("button", { name: "Requests" }));
    await screen.findByText("Requests workspace");
    expect(screen.getByRole("button", { name: "Requests" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Templates" })).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("heading", { level: 1, name: "Documents" })).toBeInTheDocument();
  });
});
