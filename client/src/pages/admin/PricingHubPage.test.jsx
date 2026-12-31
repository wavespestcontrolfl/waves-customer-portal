// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockGetAdminUser = vi.fn(() => ({ role: "admin" }));
vi.mock("../../lib/adminAuth", () => ({
  getAdminUser: (...args) => mockGetAdminUser(...args),
}));

vi.mock("../../components/admin/PricingLogicPanel", () => ({
  default: ({ open }) => <div hidden={!open}>Prices workspace</div>,
}));
// The real calculator takes its sample property from the hub.
vi.mock("./PricingLogicPage", () => ({
  MARGIN_SAMPLE: { lotSqFt: 10000 },
  MarginCalculator: ({ sample, onSampleChange }) => (
    <div>Margins workspace<input aria-label="Lot SqFt" value={sample.lotSqFt} onChange={(event) => onSampleChange({ ...sample, lotSqFt: Number(event.target.value) })} /></div>
  ),
}));
vi.mock("./RealMargins", () => ({ default: () => <div>Real margins workspace</div> }));
vi.mock("./MarginFindings", () => ({ default: () => <div>Margin findings</div> }));
vi.mock("./CustomerMargins", () => ({ default: () => <div>Customer margins workspace</div> }));
vi.mock("./PriceCheck", () => ({ default: () => <div>Price check workspace</div> }));
vi.mock("./AdminPriceChangePage", () => ({
  default: () => <div>Price notices workspace</div>,
}));
// The Rate review area is dark behind GATE_RATE_REVIEW: the hub asks the
// probe hook and shows the area only on 'on'.
const mockRateReviewGate = vi.fn(() => "off");
vi.mock("./RateReviewPage", () => ({
  default: () => <div>Rate review workspace</div>,
  useRateReviewAvailable: (enabled) => mockRateReviewGate(enabled),
}));

import PricingHubPage from "./PricingHubPage";

afterEach(cleanup);
beforeEach(() => {
  mockGetAdminUser.mockReset();
  mockGetAdminUser.mockReturnValue({ role: "admin" });
  mockRateReviewGate.mockReset();
  mockRateReviewGate.mockReturnValue("off");
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

function renderHub(entry = "/admin/pricing-logic") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/admin/pricing-logic" element={<><PricingHubPage /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

const WORKSPACES = { Prices: "Prices workspace", Margins: "Margins workspace", Review: "Rate review workspace", Notices: "Price notices workspace" };

// The tab is selected AND its content is the only content to see.
function expectOnly(tab) {
  expect(screen.getByRole("button", { name: tab })).toHaveAttribute("aria-current", "page");
  for (const [name, text] of Object.entries(WORKSPACES)) {
    if (name === tab) expect(screen.getByText(text)).toBeVisible();
    else if (name !== "Prices") expect(screen.queryByText(text)).not.toBeInTheDocument();
    else if (screen.queryByText(text)) expect(screen.getByText(text)).not.toBeVisible();
  }
}

describe("PricingHubPage tabs", () => {
  it("shows one row of plain tabs and no second picker", () => {
    mockRateReviewGate.mockReturnValue("on");
    renderHub();

    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    const tabs = within(screen.getByRole("navigation", { name: "Pricing areas" })).getAllByRole("button");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Prices", "Margins", "Review", "Notices"]);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expectOnly("Prices");
  });

  it.each([
    ["a bell or menu link", "", "Prices"],
    ["a removed area", "?source=bookmark&area=strategy", "Prices"],
    ["the old Logic area", "?area=logic", "Prices"],
    ["the old Rules section", "?section=logic", "Prices"],
    ["the old Job timing section", "?section=calibration", "Prices"],
    ["the old Pricing examples section", "?section=specs", "Prices"],
    ["the old Margins section", "?section=margins", "Margins"],
    ["the old Margins section with its area", "?area=logic&section=margins", "Margins"],
    ["the estimate audit", "?service=rodent_bait&focus=margin", "Prices"],
    ["the old price-change page", "?area=notices", "Notices"],
    ["an area with a leftover section", "?area=notices&section=margins", "Notices"],
  ])("lands %s on the right tab", (_name, search, tab) => {
    renderHub(`/admin/pricing-logic${search}`);
    expectOnly(tab);
  });

  it("warns above the prices when the estimate audit flagged a service, and only there", async () => {
    const warning = "Review margin rules for rodent bait. The estimate audit flagged this service below the pricing floor.";
    renderHub("/admin/pricing-logic?service=rodent_bait&focus=margin");
    expect(screen.getByText(warning)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Margins" }));
    await screen.findByText(WORKSPACES.Margins);
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
  });

  it("switches tabs, keeps other query context and drops the old section key", async () => {
    renderHub("/admin/pricing-logic?source=alert&section=margins");

    fireEvent.click(screen.getByRole("button", { name: "Prices" }));
    expectOnly("Prices");
    expect(screen.getByTestId("location-search")).toHaveTextContent("?source=alert&area=prices");

    fireEvent.click(screen.getByRole("button", { name: "Notices" }));
    await screen.findByText(WORKSPACES.Notices);
    expectOnly("Notices");
    expect(screen.getByTestId("location-search")).toHaveTextContent("?source=alert&area=notices");
  });

  it("opens the price check from its saved link, as the monthly alert does", () => {
    renderHub("/admin/pricing-logic?area=margins&view=check");
    expect(screen.getByText("Price check workspace")).toBeInTheDocument();
    expect(screen.queryByText("Real margins workspace")).not.toBeInTheDocument();
  });

  it("opens the margins by customer from the second row, and drops the view on another tab", () => {
    renderHub("/admin/pricing-logic?area=margins");
    fireEvent.click(screen.getByRole("button", { name: "Customers" }));
    expect(screen.getByText("Customer margins workspace")).toBeInTheDocument();
    expect(screen.queryByText("Real margins workspace")).not.toBeInTheDocument();
    expect(screen.getByTestId("location-search")).toHaveTextContent("?area=margins&view=customers");
    fireEvent.click(screen.getByRole("button", { name: "Notices" }));
    expect(screen.getByTestId("location-search")).toHaveTextContent("?area=notices");
  });

  it("keeps the margin sample when a price is checked on another tab and back", async () => {
    renderHub("/admin/pricing-logic?area=margins");
    fireEvent.change(screen.getByLabelText("Lot SqFt"), { target: { value: "12500" } });

    fireEvent.click(screen.getByRole("button", { name: "Prices" }));
    fireEvent.click(screen.getByRole("button", { name: "Margins" }));

    expect(await screen.findByLabelText("Lot SqFt")).toHaveValue("12500");
  });
});

describe("PricingHubPage — Rate review area (GATE_RATE_REVIEW)", () => {
  it("does not exist while the gate is off: no tab, and the ops-email deep link falls back to Prices", () => {
    renderHub("/admin/pricing-logic?area=rate-review&batch=2027-01");

    expect(mockRateReviewGate).toHaveBeenCalledWith(true);
    expect(screen.queryByRole("button", { name: "Review" })).not.toBeInTheDocument();
    expect(screen.getByText("Prices workspace")).toBeInTheDocument();
  });

  it("appears once the probe says on, and the deep link keeps ?batch=", () => {
    mockRateReviewGate.mockReturnValue("on");
    renderHub("/admin/pricing-logic?area=rate-review&batch=2027-01");

    expectOnly("Review");
    expect(screen.getByTestId("location-search")).toHaveTextContent("?area=rate-review&batch=2027-01");
  });

  it("holds the deep link while the probe is pending instead of flashing Prices", () => {
    mockRateReviewGate.mockReturnValue("pending");
    renderHub("/admin/pricing-logic?area=rate-review");

    expect(screen.getByText("Loading pricing…").closest('[role="status"]')).toBeInTheDocument();
    expect(screen.queryByText("Prices workspace")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review" })).not.toBeInTheDocument();
  });

  it("never probes for a technician and never shows the area to one", () => {
    mockGetAdminUser.mockReturnValue({ role: "tech" });
    mockRateReviewGate.mockReturnValue("on");
    renderHub("/admin/pricing-logic?area=rate-review");

    expect(mockRateReviewGate).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("button", { name: "Review" })).not.toBeInTheDocument();
    expect(screen.getByText("Prices workspace")).toBeInTheDocument();
  });
});
