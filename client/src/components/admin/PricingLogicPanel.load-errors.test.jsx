// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import PricingLogicPanel from "./PricingLogicPanel";

const pricingConfig = {
  config_key: "global_adjustments",
  name: "Global adjustments",
  category: "global",
  data: { slopes: [{ label: "Flat", multiplier: 1 }] },
};

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function stubStorage(role = "admin") {
  vi.stubGlobal("localStorage", {
    getItem: (key) => key === "waves_admin_token"
      ? "synthetic-token"
      : key === "waves_admin_user"
        ? JSON.stringify({ role })
        : null,
  });
}

// Routes by URL prefix; anything not listed answers an empty success so the
// tab under test is the only request that can fail.
function stubFetch(routes) {
  const fetchMock = vi.fn(async (url) => {
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (key) return typeof routes[key] === "function" ? routes[key]() : routes[key];
    if (url.startsWith("/api/admin/pricing-config/audit-log")) return response({ logs: [] });
    if (url === "/api/admin/pricing-config") return response({ configs: [] });
    throw new Error(`Unexpected request: GET ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const renderPanel = (service) => render(<MemoryRouter initialEntries={[`/admin/pricing-logic?service=${service}`]}><PricingLogicPanel /></MemoryRouter>);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PricingLogicPanel load errors", () => {
  it("shows a 500 with a retry button instead of migration advice, and Try again loads the config", async () => {
    stubStorage();
    let failing = true;
    stubFetch({
      "/api/admin/pricing-config/audit-log": response({ logs: [] }),
      "/api/admin/pricing-config": () => failing
        ? response({ error: "Synthetic database failure" }, 500)
        : response({ configs: [pricingConfig] }),
    });

    renderPanel("global");
    expect(await screen.findByText("Could not load prices: Synthetic database failure")).toBeInTheDocument();
    expect(screen.queryByText("No prices saved for this service.")).not.toBeInTheDocument();

    failing = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Global adjustments")).toBeInTheDocument();
    expect(screen.queryByText(/Could not load prices/)).not.toBeInTheDocument();
  });

  it("shows the message for a 401", async () => {
    stubStorage();
    stubFetch({
      "/api/admin/pricing-config/audit-log": response({ logs: [] }),
      "/api/admin/pricing-config": response({ error: "Session expired" }, 401),
    });

    renderPanel("global");
    expect(await screen.findByText("Could not load prices: Session expired")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("shows a lawn brackets failure instead of the migration text", async () => {
    stubStorage();
    stubFetch({ "/api/admin/pricing-config/lawn-brackets": response({ error: "Synthetic lawn failure" }, 500) });

    renderPanel("lawn");
    expect(await screen.findByText("Could not load lawn brackets: Synthetic lawn failure")).toBeInTheDocument();
    expect(screen.queryByText("No bracket data found. Run the pricing_config migration first.")).not.toBeInTheDocument();
  });

  it("shows a discount rules failure instead of the migration text", async () => {
    stubStorage();
    stubFetch({ "/api/admin/pricing-config/discount-rules": response({ error: "Synthetic rules failure" }, 500) });

    renderPanel("waveguard");
    expect(await screen.findByText("Could not load discount rules: Synthetic rules failure")).toBeInTheDocument();
    expect(screen.queryByText(/No discount rules found/)).not.toBeInTheDocument();
  });

  it("names a list that could not be read in a search, instead of saying that no price matches", async () => {
    stubStorage();
    stubFetch({
      "/api/admin/pricing-config/discount-rules": response({ rules: [] }),
      "/api/admin/pricing-config/lawn-brackets": response({ error: "Synthetic lawn failure" }, 500),
    });

    renderPanel("pest");
    expect(await screen.findByText("No prices saved for this service.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: "70" } });
    expect(screen.getByText("Could not load lawn brackets: Synthetic lawn failure")).toBeInTheDocument();
    expect(screen.queryByText("No prices match.")).not.toBeInTheDocument();
  });

  it("shows a changelog failure instead of the empty state", async () => {
    stubStorage();
    stubFetch({ "/api/admin/pricing-config/changelog": response({ error: "Synthetic changelog failure" }, 500) });

    renderPanel("history");
    await waitFor(() => expect(screen.getByText("Could not load rule changes: Synthetic changelog failure")).toBeInTheDocument());
    expect(screen.queryByText(/No rule changes/)).not.toBeInTheDocument();
  });
});
