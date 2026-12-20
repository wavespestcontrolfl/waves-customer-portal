// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminAlertsPage from "./AdminAlertsPage";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
  isForbiddenError: (err) => err?.status === 403,
}));

const mockUseDispatchAlerts = vi.fn();
vi.mock("../../hooks/useDispatchAlerts", () => ({
  useDispatchAlerts: () => mockUseDispatchAlerts(),
}));

vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: vi.fn() }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: vi.fn() }));

const DEFAULT_DISPATCH = {
  alerts: [
    {
      id: "da-1",
      type: "visit_not_closed_out",
      severity: "warn",
      job_id: "job-1",
      customer_first_name: "Jordan",
      customer_last_name: "Sample",
      scheduled_date: "2026-12-18",
      service_type: "Quarterly Pest Control",
      created_at: new Date().toISOString(),
      unbilled_arrived_amount: 128,
      payload: { log_id: "log-1", scheduled_date: "2026-12-18", miss_confirmed: false },
    },
  ],
  total: 1,
  loading: false,
  error: null,
  retryAlerts: vi.fn(),
  resolveAlert: vi.fn(),
  clearAlerts: vi.fn().mockResolvedValue({ resolved: 0 }),
  decideNotClosedOut: vi.fn().mockResolvedValue({}),
};

function renderAlerts(initialEntry = "/admin/alerts", role = "admin") {
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "u1", role }));
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/admin/alerts" element={<AdminAlertsPage />} />
        <Route path="/admin/dispatch" element={<div data-testid="dispatch-route">Dispatch</div>} />
        <Route path="/admin/invoices" element={<div data-testid="invoices-route">Invoices</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("AdminAlertsPage", () => {
  beforeEach(() => {
    const store = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    });
    mockUseDispatchAlerts.mockReturnValue(DEFAULT_DISPATCH);
    adminFetch.mockImplementation((url) => {
      const key = String(url).split("?")[0];
      if (key === "/admin/dashboard/alerts") {
        return Promise.resolve({
          alerts: [
            { id: "ar_overdue", severity: "critical", label: "6 overdue invoices", href: "/admin/invoices", amount: 2200 },
            { id: "drafts", severity: "warn", label: "4 unsent drafts", href: "/admin/pipeline", amount: 1479 },
          ],
        });
      }
      if (key === "/admin/command-center/stale-visits") {
        return Promise.resolve({
          total: 1,
          visits: [
            {
              id: "sv-1",
              href: "/admin/dispatch?tab=schedule&date=2026-12-18",
              customer: { name: "Taylor Sample" },
              metadata: { serviceType: "Quarterly Pest", scheduledDate: "2026-12-18", status: "on_site", daysOverdue: 1 },
            },
          ],
        });
      }
      if (key === "/admin/dashboard/today-completion") {
        return Promise.resolve({ date: new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }), total: 8, completed: 7, remaining: 1 });
      }
      if (key === "/admin/notifications") {
        return Promise.resolve({
          notifications: [
            { id: "n-1", title: "Text from Casey Sample", body: "Thanks for coming by", link: "/admin/communications", created_at: new Date().toISOString(), read_at: null },
          ],
          hasMore: false,
        });
      }
      if (key.endsWith("/done") || key.endsWith("/read") || key.endsWith("/read-all")) {
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({});
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("blocks technician accounts from viewing owner Alerts", () => {
    renderAlerts("/admin/alerts", "technician");
    expect(screen.getByText("Alerts access requires an admin account.")).toBeInTheDocument();
  });

  it("renders Needs you by default with blank search filtering", async () => {
    renderAlerts();
    expect(await screen.findByText("6 overdue invoices")).toBeInTheDocument();
    expect(screen.getByText("4 unsent drafts")).toBeInTheDocument();
    expect(screen.getByText(/Taylor Sample/)).toBeInTheDocument();

    const search = screen.getByRole("searchbox", { name: "Search" });
    expect(search).not.toHaveAttribute("placeholder");
    fireEvent.change(search, { target: { value: "overdue" } });
    expect(screen.getByText("6 overdue invoices")).toBeInTheDocument();
    expect(screen.queryByText("4 unsent drafts")).not.toBeInTheDocument();
  });

  it("switches to Board tab and renders consolidated dispatch alerts", async () => {
    renderAlerts("/admin/alerts?tab=dispatch");
    expect(await screen.findByText("Board alerts")).toBeInTheDocument();
    expect(screen.getByText(/Jordan S\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open closeout" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Not a miss" })).toBeInTheDocument();
  });

  it("switches to Feed tab and marks notifications done", async () => {
    renderAlerts("/admin/alerts?tab=feed");
    expect(await screen.findByText("Text from Casey Sample")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByText("Text from Casey Sample")).not.toBeInTheDocument();
    });
    expect(adminFetch).toHaveBeenCalledWith("/admin/notifications/n-1/done", { method: "PUT" });
  });
});
