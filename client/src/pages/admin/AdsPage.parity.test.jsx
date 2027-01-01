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
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";
import AdsPage from "./AdsPage";

beforeEach(_resetAdminReadCacheForTests);

vi.mock("../../lib/adminUsage", () => ({ trackAdminPageView: vi.fn() }));
vi.mock("./PPCDashboardPage", () => ({
  default: ({ onOpenCallBridge }) => (
    <div>
      <div>Existing PPC dashboard</div>
      <button type="button" onClick={onOpenCallBridge}>Open call matching</button>
    </div>
  ),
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
      if (url.endsWith("/admin/ads/gap-rule")) {
        return { ok: false, status: 404, json: async () => ({ error: "gap_rule_off" }) };
      }
      if (url.endsWith("/admin/ads/negatives")) {
        return { ok: false, status: 404, json: async () => ({ error: "not_found" }) };
      }
      const data = url.includes("/call-bridge?")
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("deep-links the 4 PPC tabs and call-bridge sub-view while preserving query and hash through browser history", async () => {
  render(
    <MemoryRouter initialEntries={["/admin/ppc?source=audit#evidence"]}>
      <AdsPage />
      <RouterState />
    </MemoryRouter>,
  );
  await screen.findByText("Existing PPC dashboard");

  fireEvent.click(screen.getByRole("button", { name: "Open call matching" }));
  expect(screen.getByTestId("location")).toHaveTextContent(
    "?source=audit&tab=call-bridge#evidence",
  );
  expect(await screen.findByText("Call matching")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Dashboard" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  fireEvent.click(screen.getByRole("button", { name: "Routes" }));
  expect(screen.getByTestId("location")).toHaveTextContent(
    "?source=audit&tab=route-fill#evidence",
  );
  fireEvent.click(screen.getByRole("button", { name: "Browser Back" }));
  await waitFor(() =>
    expect(screen.getByText("Call matching")).toBeInTheDocument(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();
});

it("renders the dashboard for an invalid PPC tab or legacy ?tab=overview bookmark", async () => {
  const first = render(
    <MemoryRouter initialEntries={["/admin/ppc?tab=unknown"]}>
      <AdsPage />
    </MemoryRouter>,
  );
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Dashboard" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  first.unmount();

  render(
    <MemoryRouter initialEntries={["/admin/ppc?tab=overview"]}>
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
  expect(screen.getByRole("button", { name: "Routes" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

it("renders exactly 4 top PPC tabs and loads each workflow read-only without starting an action", async () => {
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
  const nav = screen.getByRole("navigation", { name: "PPC section" });
  const navLabels = [...nav.querySelectorAll("button")].map((b) => b.textContent.trim());
  expect(navLabels).toEqual(["Dashboard", "Routes", "Advisor", "Services"]);
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();

  for (const [label, endpoint] of [
    ["Routes", "/admin/ads/route-fill"],
    ["Advisor", "/admin/ads/advisor"],
    ["Services", "/admin/ads/service-lines?period=30d"],
  ]) {
    fireEvent.click(screen.getByRole("button", { name: label, exact: true }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([url]) => url.endsWith(endpoint))).toBe(true),
    );
    await waitFor(() =>
      expect(screen.queryByText(/^Loading /)).not.toBeInTheDocument(),
    );
  }
  expect(screen.getByText("Funnel & sources (30 days)")).toBeInTheDocument();
  expect(
    fetch.mock.calls.some(([url]) => url.endsWith("/admin/ads/advisor/history")),
  ).toBe(true);
  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => url.endsWith("/admin/ads/gap-rule"))).toBe(true),
  );
  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => url.endsWith("/admin/ads/negatives"))).toBe(true),
  );
  expect(
    fetch.mock.calls.every(
      ([url, options]) => !url.includes("/seo") && (!options?.method || options.method === "GET"),
    ),
  ).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Dashboard", exact: true }));
  expect(await screen.findByText("Existing PPC dashboard")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open call matching" }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => url.endsWith("/admin/ads/call-bridge?period=30d"))).toBe(true),
  );
});
