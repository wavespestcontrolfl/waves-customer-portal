// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    ["explicit controls", "&tableControls=1", "/admin/customers?tableControls=1"],
    ["fallback controls", "&tableControls=0", "/admin/customers?tableControls=0"],
    ["saved views", "&savedViews=1", "/admin/customers?savedViews=1"],
    ["disabled saved views", "&savedViews=0", "/admin/customers?savedViews=0"],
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
    expect(screen.getByPlaceholderText("Phone number")).toHaveValue("9415550123");
    expect(screen.getByPlaceholderText("City")).toHaveValue("Lakewood Ranch");
    expect(screen.getByPlaceholderText("State")).toHaveValue("FL");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("location").textContent).toBe(expectedPath);
  });

  it("keeps the explicit overlay fallback selection and close state in the URL", async () => {
    fetch.mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        customers: [{
          id: "cust-1",
          firstName: "Ada",
          lastName: "Lovelace",
          phone: "9415550123",
          address: {
            line1: "123 Main Street",
            city: "Lakewood Ranch",
            state: "FL",
            zip: "34202",
          },
        }],
        total: 1,
        totalPages: 1,
      }),
    }));

    render(
      <MemoryRouter initialEntries={["/admin/customers?customer360=overlay&tableControls=1"]}>
        <Routes>
          <Route
            path="/admin/customers"
            element={(
              <>
                <CustomersPageV2 />
                <LocationProbe />
              </>
            )}
          />
        </Routes>
      </MemoryRouter>,
    );

    const profileButton = await screen.findByRole("button", {
      name: "Open Ada Lovelace customer profile",
    }, { timeout: 5000 });
    const row = profileButton.closest('[data-customer-id="cust-1"]');
    expect(row).not.toHaveAttribute("role");
    expect(row).not.toHaveAttribute("tabindex");
    expect(profileButton.querySelector("button, a")).toBeNull();
    expect(screen.getByRole("button", { name: "SMS" })).toBeInTheDocument();

    fireEvent.click(profileButton);
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/admin/customers?customer360=overlay&tableControls=1&customerId=cust-1",
      );
    }, { timeout: 5000 });

    fireEvent.click(await screen.findByRole("button", { name: "Close profile" }, { timeout: 5000 }));
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/admin/customers?customer360=overlay&tableControls=1",
      );
    }, { timeout: 5000 });
  });

  it("keeps the mobile filter dialog above the persistent navigation", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/customers"]}>
        <Routes>
          <Route path="/admin/customers" element={<CustomersPageV2 />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Filter customers" }, { timeout: 5000 }),
    );
    // The Dialog primitive owns the stacking contract: its default `layer`
    // (120) clears all shell chrome (top bar 90 / tab bar 95 / backdrop 99 /
    // sidebar 100). The page passes no `layer`, so the default must apply.
    const dialog = await screen.findByRole("dialog", {}, { timeout: 5000 });
    expect(dialog.style.zIndex).toBe("120");
  });
});
