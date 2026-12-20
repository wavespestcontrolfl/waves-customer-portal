// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PricingLogicPage from "./PricingLogicPage";

vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));

const pricingConfig = [{
  config_key: "global_labor_rate",
  name: "Loaded labor rate",
  category: "global",
  data: { value: 35, enabled: true },
}];

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => "date,customer\n" };
}

function fixtureFor(url, options = {}) {
  const path = String(url).replace(/^\/api/, "");
  if (path === "/admin/pricing-config/margin-check") return { waveguardTier: "gold", services: [{ service: "pest", annual: 1200, estimatedCost: 300, materialCostSource: "inventory_cost_per_unit", materialPerVisit: 2.5, afterDiscount: 1020, margin: 0.7 }] };
  if (path.startsWith("/admin/pricing-config/pest-calibration?")) return { summary: { count: 1, avgDelta: 2, avgAbsDelta: 2, outlierCount: 0, byPoolCageSize: [], byLotBand: [], reviewQueue: [] }, sampleHealth: {}, records: [] };
  if (path === "/admin/pricing-config") return { configs: pricingConfig };
  if (path === "/admin/pricing-config/audit-log?limit=30") return { logs: [] };
  if (path === "/admin/pricing-config/global_labor_rate" && options.method === "PUT") return { success: true };
  throw new Error(`Unexpected synthetic request: ${options.method || "GET"} ${path}`);
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: (key) => key === "waves_admin_token" ? "synthetic-token" : key === "waves_admin_user" ? JSON.stringify({ role: "admin" }) : null });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => response(fixtureFor(url, options))));
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Pricing admin new UI foundation", () => {
  it("renders the full pricing logic workspace on shared primitives and preserves margin payloads", async () => {
    const view = render(<MemoryRouter initialEntries={["/admin/pricing-logic?section=logic"]}><PricingLogicPage /></MemoryRouter>);
    expect(await screen.findByText("Loaded labor rate")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Pricing", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("table", { name: "Service margins" })).toBeInTheDocument();
    expect(screen.getByText("Missing-services pricing spec")).toBeInTheDocument();
    expect(view.container.querySelector('[data-ui-density="comfortable"]')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Lot SqFt"), { target: { value: "12500" } });
    fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
    await waitFor(() => {
      const calls = fetch.mock.calls.filter(([url, options]) => url === "/api/admin/pricing-config/margin-check" && options?.method === "POST");
      expect(JSON.parse(calls.at(-1)[1].body)).toEqual({ lotSqFt: 12500, homeSqFt: 2000, lawnSqFt: 5000, bedArea: 1500, waveguardTier: "gold" });
    });
  });

  it("keeps nested pricing-config saves on the original config key", async () => {
    render(<MemoryRouter initialEntries={["/admin/pricing-logic"]}><PricingLogicPage /></MemoryRouter>);
    fireEvent.click(await screen.findByText("Loaded labor rate"));
    const editable = screen.getAllByTitle("Click to edit")[0];
    fireEvent.click(editable);
    fireEvent.change(screen.getByRole("spinbutton", { name: "" }), { target: { value: "42" } });
    fireEvent.blur(screen.getByRole("spinbutton", { name: "" }));
    await waitFor(() => {
      const call = fetch.mock.calls.find(([url, options]) => url === "/api/admin/pricing-config/global_labor_rate" && options?.method === "PUT");
      expect(JSON.parse(call[1].body)).toEqual({ data: { value: 42, enabled: true }, expected: { value: 35, enabled: true } });
    });
  });

  it("uses Job timing and Pricing examples labels while keeping calibration and specs query keys", async () => {
    render(<MemoryRouter initialEntries={["/admin/pricing-logic?section=calibration"]}><PricingLogicPage /></MemoryRouter>);
    expect(await screen.findByText("Loaded labor rate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Job timing" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Pricing examples" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Calibration" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Services" })).not.toBeInTheDocument();
  });
});
