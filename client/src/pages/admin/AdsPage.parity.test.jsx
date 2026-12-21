// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AdsPage from "./AdsPage";

vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));
vi.mock("./PPCDashboardPage", () => ({
  default: () => <div>Existing PPC dashboard</div>,
}));

function RouterState() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location">{location.search}{location.hash}</output>
      <button type="button" onClick={() => navigate(-1)}>Browser Back</button>
    </>
  );
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      // The gap-fill panel's read: 404 while GATE_ADS_GAP_RULE is off, so it renders nothing.
      if (url.endsWith("/admin/ads/gap-rule")) {
        return { ok: false, status: 404, json: async () => ({ error: "gap_rule_off" }) };
      }
      const data = url.endsWith("/campaigns")
        ? { campaigns: [] }
        : url.includes("/call-bridge?")
          ? { summary: {}, matches: [] }
          : url.includes("/service-lines?")
            ? { totalLeads: 0 }
            : url.endsWith("/advisor/history")
              ? { reports: [] }
              : url.endsWith("/advisor")
                ? { report: null }
                : url.endsWith("/route-fill")
                  ? { status: "never_ran", gates: {}, health: {}, window: null, portfolio: { status: "unavailable" }, capacityPool: null, campaigns: [], watchOnlySummary: { windowDays: 14, totalChecks: 0, wouldChangeCount: 0 }, recentBudgetChanges: [] }
                  : null;
      if (!data) throw new Error(`Unexpected fixture request: ${url}`);
      return { ok: true, json: async () => data };
    }),
  );
});

it("deep-links PPC tabs and preserves query and hash through browser history", async () => {
  render(
    <MemoryRouter initialEntries={["/admin/ppc?source=audit#evidence"]}>
      <AdsPage />
      <RouterState />
    </MemoryRouter>,
  );
  await screen.findByText("Existing PPC dashboard");

  fireEvent.click(screen.getByRole("button", { name: "Bridge" }));
  expect(screen.getByTestId("location")).toHaveTextContent(
    "?source=audit&tab=call-bridge#evidence",
  );
  fireEvent.click(screen.getByRole("button", { name: "Route Fill" }));
  expect(screen.getByTestId("location")).toHaveTextContent(
    "?source=audit&tab=route-fill#evidence",
  );
  fireEvent.click(screen.getByRole("button", { name: "Browser Back" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Bridge" })).toHaveAttribute(
      "aria-current",
      "page",
    ),
  );
});

it("renders the dashboard for an invalid PPC tab", async () => {
  render(
    <MemoryRouter initialEntries={["/admin/ppc?tab=unknown"]}>
      <AdsPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Dashboard" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

it("maps legacy ?tab=capacity bookmarks to Route Fill", async () => {
  render(
    <MemoryRouter initialEntries={["/admin/ppc?tab=capacity"]}>
      <AdsPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText("Route Fill status")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Route Fill" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("retains all six PPC workflows and their data reads without starting an action", async () => {
  const { container } = render(
    <MemoryRouter>
      <AdsPage />
    </MemoryRouter>,
  );
  expect(
    container.querySelector('[data-ui-density="comfortable"]'),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: "PPC", level: 1 }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("navigation", { name: "PPC section" }),
  ).toBeInTheDocument();
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();
  for (const [label, endpoint] of [
    ["Overview", "/admin/ads/campaigns"],
    ["Bridge", "/admin/ads/call-bridge?period=30d"],
    ["Services", "/admin/ads/service-lines?period=30d"],
    ["Advisor", "/admin/ads/advisor"],
    ["Route Fill", "/admin/ads/route-fill"],
  ]) {
    fireEvent.click(screen.getByRole("button", { name: label, exact: true }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([url]) => url.endsWith(endpoint))).toBe(
        true,
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText(/^Loading /)).not.toBeInTheDocument(),
    );
  }
  expect(
    fetch.mock.calls.some(([url]) =>
      url.endsWith("/admin/ads/advisor/history"),
    ),
  ).toBe(true);
  // Capacity also asks for the gap-fill panel's state (hidden on 404).
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(([url]) => url.endsWith("/admin/ads/gap-rule")),
    ).toBe(true),
  );
  // Advisor also asks for the blocked-words card's state (hidden on 404).
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(([url]) => url.endsWith("/admin/ads/negatives")),
    ).toBe(true),
  );
  expect(fetch.mock.calls).toHaveLength(8);
  expect(
    fetch.mock.calls.every(
      ([url, options]) =>
        !url.includes("/seo") && (!options.method || options.method === "GET"),
    ),
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: "Dashboard", exact: true }),
  );
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();
});
