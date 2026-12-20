// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PricingHubPage from "./PricingHubPage";

vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));

let pricingConfig; // what the server holds
const startingConfig = [{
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
  if (path === "/admin/pricing-config") return { configs: pricingConfig };
  if (path === "/admin/rate-review/batches") return { enabled: false };
  if (path === "/admin/pricing-config/global_labor_rate" && options.method === "PUT") return { success: true };
  throw new Error(`Unexpected synthetic request: ${options.method || "GET"} ${path}`);
}

beforeEach(() => {
  pricingConfig = startingConfig;
  vi.stubGlobal("localStorage", { getItem: (key) => key === "waves_admin_token" ? "synthetic-token" : key === "waves_admin_user" ? JSON.stringify({ role: "admin" }) : null });
  vi.stubGlobal("fetch", vi.fn(async (url, options = {}) => response(fixtureFor(url, options))));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function BrowserBack() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>Browser back</button>;
}
const renderPricing = (search) => render(<MemoryRouter initialEntries={[`/admin/pricing-logic${search}`]}><PricingHubPage /><BrowserBack /></MemoryRouter>);

describe("Pricing admin new UI foundation", () => {
  it("renders the margin calculator on shared primitives and preserves margin payloads", async () => {
    const view = renderPricing("?section=margins");
    expect(await screen.findByRole("table", { name: "Service margins" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Pricing", level: 1 })).toBeInTheDocument();
    expect(view.container.querySelector('[data-ui-density="comfortable"]')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Lot SqFt"), { target: { value: "12500" } });
    fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
    await waitFor(() => {
      const calls = fetch.mock.calls.filter(([url, options]) => url === "/api/admin/pricing-config/margin-check" && options?.method === "POST");
      expect(JSON.parse(calls.at(-1)[1].body)).toEqual({ lotSqFt: 12500, homeSqFt: 2000, lawnSqFt: 5000, bedArea: 1500, waveguardTier: "gold" });
    });
  });

  it("keeps nested pricing-config saves on the original config key", async () => {
    renderPricing("");
    fireEvent.click(await screen.findByText("Loaded labor rate"));
    fireEvent.click(screen.getAllByTitle("Click to edit")[0]);
    fireEvent.change(screen.getByRole("spinbutton", { name: "" }), { target: { value: "42" } });
    fireEvent.blur(screen.getByRole("spinbutton", { name: "" }));
    await waitFor(() => {
      const call = fetch.mock.calls.find(([url, options]) => url === "/api/admin/pricing-config/global_labor_rate" && options?.method === "PUT");
      expect(JSON.parse(call[1].body)).toEqual({ data: { value: 42, enabled: true }, expected: { value: 35, enabled: true } });
    });
  });

  const tap = (name) => fireEvent.click(screen.getByRole("button", { name }));
  const marginRequests = () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/margin-check"));
  const marginTable = () => screen.findByRole("table", { name: "Service margins" });
  const openSetting = async () => fireEvent.click(await screen.findByText("Loaded labor rate"));
  function typePrice(value) {
    fireEvent.click(screen.getAllByTitle("Click to edit")[0]);
    fireEvent.change(screen.getByRole("spinbutton", { name: "" }), { target: { value } });
  }
  // Every save waits until the test answers it, in order.
  function holdSaves() {
    const held = [];
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => (options.method === "PUT" ? new Promise((resolve) => { held.push({ body: JSON.parse(options.body), land: (...reply) => act(async () => resolve(response(...reply))) }); }) : answer(url, options)));
    return held;
  }

  it("Margins waits for a price that is still being saved, so it never shows the old price", async () => {
    const held = holdSaves();
    renderPricing("");
    await openSetting();
    typePrice("42"); // still in the box: the tap on the tab saves it
    tap("Margins");
    await waitFor(() => expect(held).toHaveLength(1));
    expect(held[0].body.data).toEqual({ value: 42, enabled: true });
    expect(screen.getByRole("button", { name: "Margins" })).toHaveAttribute("aria-current", "page");
    expect(marginRequests()).toEqual([]);
    expect(screen.getByLabelText("Lot SqFt")).toBeDisabled(); // the numbers must match the boxes
    await held[0].land({ success: true });
    expect(await marginTable()).toBeVisible();
    expect(screen.getByLabelText("Lot SqFt")).toBeEnabled();
  });

  it("closes an open proposal when the browser's Back button leaves Prices", async () => {
    const answer = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => (String(url).includes("/pricing-proposals")
      ? response({ proposals: [{ id: 7, config_key: "global_labor_rate", current_value: 35, proposed_value: 36, status: "pending" }] })
      : answer(url, options)));
    renderPricing("?area=margins");
    await marginTable();
    tap("Prices");
    fireEvent.click(await screen.findByRole("button", { name: "Proposals" }));
    fireEvent.click(await screen.findByText("global_labor_rate"));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Browser back"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("Margins waits just the same when it opens with the browser's Back button", async () => {
    const held = holdSaves();
    renderPricing("?area=margins");
    await marginTable();
    tap("Prices");
    await openSetting();
    typePrice("42");
    fireEvent.blur(screen.getByRole("spinbutton", { name: "" }));
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(screen.getByText("Browser back"));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Margins" })).toHaveAttribute("aria-current", "page");
    expect(marginRequests()).toHaveLength(1);
    await held[0].land({ success: true });
    expect(await marginTable()).toBeVisible();
    expect(marginRequests()).toHaveLength(2);
  });

  it.each(["Margins", "Notices"])("a price save that fails shows on the %s tab too", async (tab) => {
    const held = holdSaves();
    renderPricing("");
    await openSetting();
    typePrice("42");
    tap(tab);
    await waitFor(() => expect(held).toHaveLength(1));
    await held[0].land({ error: "Synthetic refusal" }, 500);
    expect(await screen.findByText("Save failed: Loaded labor rate. Synthetic refusal")).toBeVisible();
    expect(screen.getByRole("button", { name: tab })).toHaveAttribute("aria-current", "page");
  });

  it("reads the prices again each time the tab opens, so an edit builds on what is stored now", async () => {
    const held = holdSaves();
    renderPricing("");
    await openSetting();
    tap("Margins");
    await marginTable();
    pricingConfig = [{ ...startingConfig[0], data: { value: 39, enabled: true } }]; // approved elsewhere meanwhile
    tap("Prices");
    expect(await screen.findByText("39")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("switch")).toBeEnabled());
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(held).toHaveLength(1));
    expect(held[0].body).toEqual({ data: { value: 39, enabled: false }, expected: { value: 39, enabled: true } });
  });

  it("closes a price box that the browser's Back button left open, and saves nothing", async () => {
    const held = holdSaves();
    renderPricing("?area=margins");
    await marginTable();
    tap("Prices");
    await openSetting();
    typePrice("42");
    fireEvent.click(screen.getByText("Browser back"));
    await marginTable();
    tap("Prices");
    await waitFor(() => expect(screen.getAllByTitle("Click to edit")[0]).toBeEnabled());
    expect(screen.queryByRole("spinbutton", { name: "" })).not.toBeInTheDocument();
    expect(held).toEqual([]);
  });

  it("an unsaved text edit is still there after a look at Margins", async () => {
    renderPricing("");
    fireEvent.click(await screen.findByText("Loaded labor rate"));
    fireEvent.click(screen.getByRole("button", { name: "Raw JSON" }));
    fireEvent.change(screen.getByLabelText("Configuration JSON"), { target: { value: '{ "value": 44' } });
    fireEvent.click(screen.getByRole("button", { name: "Margins" }));
    expect(await screen.findByRole("table", { name: "Service margins" })).toBeVisible();
    expect(screen.getByLabelText("Configuration JSON")).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Prices" }));
    expect(screen.getByLabelText("Configuration JSON")).toBeVisible();
    expect(screen.getByLabelText("Configuration JSON")).toHaveValue('{ "value": 44');
  });

  it("opens Prices for an old Job timing link and no longer runs the job timing sync", async () => {
    renderPricing("?section=calibration");
    expect(await screen.findByText("Loaded labor rate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Prices" })).toHaveAttribute("aria-current", "page");
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("pest-calibration"))).toEqual([]);
  });
});
