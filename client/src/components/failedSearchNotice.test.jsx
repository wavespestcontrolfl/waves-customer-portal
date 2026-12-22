// @vitest-environment jsdom
// A search or load that fails says so; it never reads as "nothing found".
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import RecordCheckDepositModal from "./admin/RecordCheckDepositModal";
import TechProductMixTab from "./tech/TechProductMixTab";
import ServiceSearchResults from "./schedule/ServiceSearchResults";
import MobileItemDiscountPickerSheet from "./schedule/MobileItemDiscountPickerSheet";

vi.mock("../hooks/useStaffRole", () => ({ useStaffRole: () => "admin" }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.clear(); });

it("check deposit: a failed customer search shows an error, an empty one says none found, and clearing stops the spinner", async () => {
  let down = true;
  const adminFetch = vi.fn(async (path) => {
    if (path.includes("/customers/search") && down) throw new Error("down");
    return { customers: [] };
  });
  render(<RecordCheckDepositModal open onClose={() => {}} adminFetch={adminFetch} />);
  const box = screen.getByRole("searchbox", { name: "Customer" });
  fireEvent.change(box, { target: { value: "smith" } });
  expect(await screen.findByText(/Customers could not be searched/)).toBeInTheDocument();
  expect(screen.queryByText("No customers found.")).not.toBeInTheDocument();
  down = false;
  fireEvent.change(box, { target: { value: "smithe" } });
  expect(await screen.findByText("No customers found.")).toBeInTheDocument();
  fireEvent.change(box, { target: { value: "smithers" } });
  fireEvent.change(box, { target: { value: "" } });
  expect(screen.queryByText("Searching customers…")).not.toBeInTheDocument();
});

it("mix calculator: a failed inventory load says so", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  render(<TechProductMixTab />);
  expect(await screen.findByText(/Inventory could not be loaded/)).toBeInTheDocument();
});

it("add discount: a failed load of saved discounts says so", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  render(<MobileItemDiscountPickerSheet desktopVisible onClose={() => {}} />);
  expect(await screen.findByText(/Saved discounts could not be loaded/)).toBeInTheDocument();
});

it("service search: a failed search (null) differs from no matches", () => {
  const { rerender } = render(<ServiceSearchResults query="ant" results={null} loading={false} onSelect={() => {}} />);
  expect(screen.getByRole("alert")).toHaveTextContent("Services could not be loaded");
  rerender(<ServiceSearchResults query="ant" results={[]} loading={false} onSelect={() => {}} />);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText(/No services match/)).toBeInTheDocument();
});
