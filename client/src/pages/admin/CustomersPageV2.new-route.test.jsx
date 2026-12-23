// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useIsMobile", () => ({ default: () => true }));
vi.mock("../../components/AddressAutocomplete", () => ({
  default: (props) => <input {...props} />,
}));
vi.mock("../../components/admin/Customer360ProfileV2", () => ({
  default: ({ onClose }) => (
    <div role="dialog" aria-label="Customer profile">
      <button type="button" onClick={onClose}>Close profile</button>
    </div>
  ),
}));

import CustomersPageV2 from "./CustomersPageV2";

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

describe("CustomersPageV2 new-customer route", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ customers: [], total: 0, totalPages: 1 }),
    })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["default controls", "", "/admin/customers"],
    ["an old rollback switch", "&tableControls=0", "/admin/customers"],
    ["an old saved-views link", "&savedViews=1", "/admin/customers"],
  ])("opens the mobile form with call details and returns with %s", async (_label, controlsQuery, expectedPath) => {
    render(
      <MemoryRouter initialEntries={[
        `/admin/customers/new?phone=%2B19415550123&city=Lakewood+Ranch&state=FL${controlsQuery}`,
      ]}>
        <Routes>
          <Route path="/admin/customers/new" element={<CustomersPageV2 />} />
          <Route path="/admin/customers" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("heading", { name: "New customer" }, { timeout: 5000 })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Phone number" })).toHaveValue("9415550123");
    expect(screen.getByRole("textbox", { name: "City" })).toHaveValue("Lakewood Ranch");
    expect(screen.getByRole("textbox", { name: "State" })).toHaveValue("FL");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("location").textContent).toBe(expectedPath);
  });
});
