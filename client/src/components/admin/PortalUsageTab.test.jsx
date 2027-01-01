// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../utils/admin-fetch", () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));
vi.mock("../../hooks/useMobileTabTiming", () => ({ tabTimingSummary: vi.fn(() => []) }));
import { adminFetch } from "../../utils/admin-fetch";
import { tabTimingSummary } from "../../hooks/useMobileTabTiming";
import PortalUsageTab from "./PortalUsageTab";
import { _resetAdminReadCacheForTests } from "../../lib/adminReadCache";

afterEach(_resetAdminReadCacheForTests);

const page = (pageKey, tabs, sources) => ({ pageKey, views: 12, activeDays: 3, tabs, sources, lastUsed: new Date().toISOString() });
const usage = (pages) => ({ windowDays: 30, totals: { views: pages.length * 12, activeDays: 3 }, pages, users: [] });

beforeEach(() => {
  adminFetch.mockReset();
  tabTimingSummary.mockReturnValue([]);
});
afterEach(cleanup);

describe("Portal usage look pass (2026-12-28 audit)", () => {
  it("shows a page's top tab in words, and leaves a page with no tab blank instead of a dash", async () => {
    adminFetch.mockResolvedValue(usage([
      page("synthetic-inbox", [{ tab: "sms", views: 9 }], { sidebar: 5 }),
      page("synthetic-ads", [{ tab: "ppc-dashboard", views: 4 }], { more: 2 }),
      page("synthetic-home", [], { load: 2 }),
    ]));
    render(<PortalUsageTab canAdmin />);

    expect(await screen.findByText("SMS")).toHaveAttribute("data-label", "Top tab");
    expect(screen.getByText("PPC dashboard")).toBeInTheDocument();
    expect(screen.queryByText("sms")).not.toBeInTheDocument();
    expect(screen.queryByText("ppc-dashboard")).not.toBeInTheDocument();
    expect(screen.queryByText("—")).not.toBeInTheDocument();

    // A page with no tab: the cell is empty, carries no caption, and is left off the phone record.
    const table = screen.getByRole("table", { name: "Portal usage" });
    const cells = within(within(table).getByText("Synthetic Home").closest("tr")).getAllByRole("cell");
    expect(cells[3]).toBeEmptyDOMElement();
    expect(cells[3]).not.toHaveAttribute("data-label");
    expect(cells[3].className).toContain("max-[1100px]:!hidden");
    // The page name titles the phone record, so it has no "Page" caption.
    expect(cells[0]).not.toHaveAttribute("data-label");
  });

  it("offers the time to everyone, and whose use only to an admin", async () => {
    adminFetch.mockResolvedValue(usage([]));
    const { unmount } = render(<PortalUsageTab canAdmin />);
    await screen.findByText("No page views in the last 30 days.");
    expect(screen.getByLabelText("People")).toHaveValue("me");
    unmount();
    render(<PortalUsageTab canAdmin={false} />);
    expect(screen.getByLabelText("Time")).toHaveValue("30");
    expect(screen.queryByLabelText("People")).toBeNull();
  });

  it("says an empty period in one line", async () => {
    adminFetch.mockResolvedValue(usage([]));
    render(<PortalUsageTab canAdmin />);
    expect(await screen.findByText("No page views in the last 30 days.")).toBeInTheDocument();
    expect(screen.queryByText(/Tracking starts/)).not.toBeInTheDocument();
  });

  it("shows phone tab speed as numbers with their units and no paragraph", async () => {
    tabTimingSummary.mockReturnValue([
      { name: "Customers", count: 50, median: 305, p95: 530 },
      { name: "Messages", count: 1, median: 204, p95: null },
    ]);
    adminFetch.mockResolvedValue(usage([]));
    render(<PortalUsageTab canAdmin />);
    await screen.findByText("No page views in the last 30 days.");
    expect(screen.getByText("50 opens")).toBeInTheDocument();
    expect(screen.getByText("305 ms · 95% within 530 ms")).toBeInTheDocument();
    expect(screen.getByText("1 open")).toBeInTheDocument();
    expect(screen.getByText("204 ms")).toBeInTheDocument();
    expect(screen.queryByText(/Median time/)).not.toBeInTheDocument();
  });
});
