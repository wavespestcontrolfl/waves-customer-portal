// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminAlertsPage from "./AdminAlertsPage";
import TodaySection from "./dashboard/sections/TodaySection";
import { adminFetch } from "../../utils/admin-fetch";

vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: vi.fn(),
  isForbiddenError: (err) => err?.status === 403,
}));

const mockUseDispatchAlerts = vi.fn();
vi.mock("../../hooks/useDispatchAlerts", () => ({
  useDispatchAlerts: () => mockUseDispatchAlerts(),
}));

const mockUseVisiblePageRefresh = vi.fn();
vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: vi.fn() }));
vi.mock("../../hooks/useVisiblePageRefresh", () => ({ default: (...args) => mockUseVisiblePageRefresh(...args) }));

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

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <div data-testid="location">{`${pathname}${search}`}</div>;
}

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
            {
              id: "n-1",
              version: "0123456789abcdef0123456789abcdef",
              title: "Text from Casey Sample",
              body: "Thanks for coming by",
              link: "/admin/communications",
              created_at: new Date().toISOString(),
              read_at: null,
            },
          ],
          hasMore: false,
          next: null,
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

    fireEvent.change(search, { target: { value: "zzzz-no-match" } });
    expect(screen.getByText("No open alerts match your search.")).toBeInTheDocument();
    expect(screen.getByText("0 of 2")).toBeInTheDocument();
    expect(screen.queryByText("All clear")).not.toBeInTheDocument();
  });

  it("switches to Board tab and renders consolidated dispatch alerts", async () => {
    renderAlerts("/admin/alerts?tab=dispatch");
    expect(await screen.findByText("Board alerts")).toBeInTheDocument();
    expect(screen.getByText(/Jordan S\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open closeout" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Not a miss" })).toBeInTheDocument();
  });

  it("asks before clearing Board alerts and keeps decision cards protected", async () => {
    const clear = DEFAULT_DISPATCH.clearAlerts;
    clear.mockClear();
    renderAlerts("/admin/alerts?tab=dispatch");
    const open = await screen.findByRole("button", { name: "Clear" });
    fireEvent.click(open);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Decision cards stay open/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(clear).not.toHaveBeenCalled();
    fireEvent.click(open);
    fireEvent.click(await screen.findByRole("button", { name: "Clear alerts" }));
    await waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
  });

  it("switches to Feed tab, sends version on Done, and reloads on 409 conflict", async () => {
    renderAlerts("/admin/alerts?tab=feed");
    expect(await screen.findByText("Text from Casey Sample")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByText("Text from Casey Sample")).not.toBeInTheDocument();
    });
    expect(adminFetch).toHaveBeenCalledWith("/admin/notifications/n-1/done", {
      method: "PUT",
      body: JSON.stringify({ version: "0123456789abcdef0123456789abcdef" }),
    });

    cleanup();
    const conflict = Object.assign(new Error("changed"), { status: 409 });
    let listCalls = 0;
    adminFetch.mockImplementation((url) => {
      const key = String(url).split("?")[0];
      if (key === "/admin/notifications") {
        listCalls += 1;
        return Promise.resolve({
          notifications: [{
            id: "n-2",
            version: listCalls === 1 ? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" : "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            title: listCalls === 1 ? "Old standing alert" : "Updated standing alert",
            created_at: new Date().toISOString(),
            read_at: null,
          }],
          hasMore: false,
          next: null,
        });
      }
      if (key === "/admin/notifications/n-2/done") return Promise.reject(conflict);
      return Promise.resolve({});
    });

    renderAlerts("/admin/alerts?tab=feed");
    expect(await screen.findByText("Old standing alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Updated standing alert")).toBeInTheDocument();
    expect(screen.getByText(/reloaded the latest version/i)).toBeInTheDocument();
  });

  it("paginates Feed using server next token and before query param", async () => {
    const cursor = "0~2026-12-19T18:00:00.000Z~11111111-1111-4111-8111-111111111111";
    adminFetch.mockImplementation((url) => {
      const raw = String(url);
      if (raw.includes("before=")) {
        return Promise.resolve({
          notifications: [{
            id: "n-page2",
            version: "cccccccccccccccccccccccccccccccc",
            title: "Second page notification",
            created_at: new Date().toISOString(),
            read_at: null,
          }],
          hasMore: false,
          next: null,
        });
      }
      if (raw.startsWith("/admin/notifications")) {
        return Promise.resolve({
          notifications: [{
            id: "n-page1",
            version: "dddddddddddddddddddddddddddddddd",
            title: "First page notification",
            created_at: new Date().toISOString(),
            read_at: null,
          }],
          hasMore: true,
          next: cursor,
        });
      }
      return Promise.resolve({});
    });

    renderAlerts("/admin/alerts?tab=feed");
    expect(await screen.findByText("First page notification")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Second page notification")).toBeInTheDocument();
    const expectedParams = new URLSearchParams({ limit: "30", page: "2", before: cursor });
    expect(adminFetch).toHaveBeenCalledWith(`/admin/notifications?${expectedParams.toString()}`);
  });

  it("revalidates Feed via visible-page refresh so newly arrived alerts appear", async () => {
    let calls = 0;
    adminFetch.mockImplementation((url) => {
      if (String(url).startsWith("/admin/notifications")) {
        calls += 1;
        return Promise.resolve({
          notifications: calls === 1 ? [] : [{
            id: "n-new",
            version: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
            title: "New call missed",
            created_at: new Date().toISOString(),
            read_at: null,
          }],
          hasMore: false,
          next: null,
        });
      }
      return Promise.resolve({});
    });

    renderAlerts("/admin/alerts?tab=feed");
    expect(await screen.findByText("No open notifications.")).toBeInTheDocument();
    const feedRefreshCall = mockUseVisiblePageRefresh.mock.calls.at(-1);
    expect(typeof feedRefreshCall?.[0]).toBe("function");
    feedRefreshCall[0]();
    expect(await screen.findByText("New call missed")).toBeInTheDocument();
  });

  it("ignores silent refresh while initial load is in flight and reconciles closed rows on refresh", async () => {
    let resolveInitial;
    let calls = 0;
    adminFetch.mockImplementation((url) => {
      if (String(url).startsWith("/admin/notifications")) {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => { resolveInitial = resolve; });
        }
        return Promise.resolve({ notifications: [], hasMore: false, next: null });
      }
      return Promise.resolve({});
    });

    renderAlerts("/admin/alerts?tab=feed");
    expect(screen.getByText("Loading")).toBeInTheDocument();
    const feedRefreshCall = mockUseVisiblePageRefresh.mock.calls.at(-1);
    feedRefreshCall[0]();
    expect(calls).toBe(1);

    resolveInitial({
      notifications: [{ id: "n-closed", version: "ffffffffffffffffffffffffffffffff", title: "Closed elsewhere", created_at: new Date().toISOString(), read_at: null }],
      hasMore: false,
      next: null,
    });
    expect(await screen.findByText("Closed elsewhere")).toBeInTheDocument();

    feedRefreshCall[0]();
    expect(await screen.findByText("No open notifications.")).toBeInTheDocument();
    expect(screen.queryByText("Closed elsewhere")).not.toBeInTheDocument();
  });

  const feedRow = (over = {}) => ({
    id: "n-1", version: "0123456789abcdef0123456789abcdef", title: "Comms \u2014 reply to Casey Sample",
    created_at: new Date().toISOString(), read_at: null, link: "/admin/dispatch", metadata: {}, ...over,
  });
  const serveFeed = (page) => adminFetch.mockImplementation((url) => (
    String(url).startsWith("/admin/notifications?") ? Promise.resolve({ hasMore: false, next: null, ...page }) : Promise.resolve({ success: true })
  ));

  it("does not call a failed Feed or Board load empty", async () => {
    adminFetch.mockRejectedValue(new Error("HTTP 503"));
    renderAlerts("/admin/alerts?tab=feed");
    expect(await screen.findByText("Alerts could not be loaded.")).toBeInTheDocument();
    expect(screen.getByText("unavailable")).toBeInTheDocument();
    expect(screen.queryByText("No open notifications.")).not.toBeInTheDocument();

    cleanup();
    mockUseDispatchAlerts.mockReturnValue({ ...DEFAULT_DISPATCH, alerts: [], total: 0, error: "HTTP 503" });
    renderAlerts("/admin/alerts?tab=dispatch");
    expect(screen.getByText("Board alerts could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByText("No active board alerts.")).not.toBeInTheDocument();
  });

  it("says when a search covers only the loaded alerts", async () => {
    serveFeed({ notifications: [feedRow()], hasMore: true, next: "0~x~y" });
    renderAlerts("/admin/alerts?tab=feed");
    expect(await screen.findByText("1 loaded")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: "zzzz" } });
    expect(screen.getByText(/No loaded alerts match your search/)).toBeInTheDocument();

    cleanup();
    mockUseDispatchAlerts.mockReturnValue({ ...DEFAULT_DISPATCH, total: 73 });
    renderAlerts("/admin/alerts?tab=dispatch");
    expect(screen.getByText("1 of 73")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: "zzzz" } });
    expect(screen.getByText("No loaded board alerts match your search.")).toBeInTheDocument();
  });

  it("finds Board alerts by the words on their cards", () => {
    const alert = (id, type, payload = {}) => ({ id, type, severity: "warn", created_at: new Date().toISOString(), payload });
    mockUseDispatchAlerts.mockReturnValue({ ...DEFAULT_DISPATCH, total: 2, alerts: [
      alert("b-1", "setup_fee_office_billing", { amount: 99 }), alert("b-2", "visit_closeout_review", { detail: "Owes a review ask." }),
    ] });
    renderAlerts("/admin/alerts?tab=dispatch");
    const search = (value) => fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value } });
    for (const words of ["setup fee needs", "$99.00"]) {
      search(words);
      expect(screen.getByText("Setup fee needs billing")).toBeInTheDocument();
      expect(screen.queryByText("Closeout needs review")).toBeNull();
    }
    search("review ask");
    expect(screen.getByText("Closeout needs review")).toBeInTheDocument();
    expect(screen.queryByText("Setup fee needs billing")).toBeNull();
  });

  it("tells the header bell to re-read its count after Done, Open and Mark all read", async () => {
    const onChanged = vi.fn();
    window.addEventListener("waves:sms-unread-changed", onChanged);
    try {
      serveFeed({ notifications: [feedRow(), feedRow({ id: "n-2", title: "Second alert" })] });
      renderAlerts("/admin/alerts?tab=feed");
      fireEvent.click((await screen.findAllByRole("button", { name: "Done" }))[0]);
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("Unread")).not.toBeInTheDocument();

      cleanup();
      renderAlerts("/admin/alerts?tab=feed");
      fireEvent.click((await screen.findAllByRole("button", { name: "Open" }))[0]);
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(3));
      expect(screen.getByTestId("dispatch-route")).toBeInTheDocument();
    } finally {
      window.removeEventListener("waves:sms-unread-changed", onChanged);
    }
  });

  it("keeps a closed alert closed when a refresh sent before Done answers after it", async () => {
    let answerRefresh;
    let reads = 0;
    adminFetch.mockImplementation((url) => {
      if (!String(url).startsWith("/admin/notifications?")) return Promise.resolve({ success: true });
      reads += 1;
      const page = { notifications: [feedRow(), feedRow({ id: "n-2", title: "Second alert" })], hasMore: false, next: null };
      return reads === 2 ? new Promise((resolve) => { answerRefresh = () => resolve(page); }) : Promise.resolve(page);
    });
    renderAlerts("/admin/alerts?tab=feed");
    const done = await screen.findAllByRole("button", { name: "Done" });
    mockUseVisiblePageRefresh.mock.calls.at(-1)[0]();
    fireEvent.click(done[0]);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Done" })).toHaveLength(1));
    await act(async () => { answerRefresh(); });
    expect(screen.getAllByRole("button", { name: "Done" })).toHaveLength(1);

    // A later read that still lists it (reopened from the bell) shows it again.
    await act(async () => { await mockUseVisiblePageRefresh.mock.calls.at(-1)[0](); });
    expect(await screen.findAllByRole("button", { name: "Done" })).toHaveLength(2);
  });

  it("reads and opens Feed rows the way the bell does, and links to notification settings", async () => {
    serveFeed({ notifications: [
      feedRow({ areaChip: "Comms", customer: { id: "c1", name: "Riley Test" } }),
      feedRow({ id: "n-2", title: "Billing daily", category: "billing", link: "/admin/dispatch?tab=board", metadata: { subject: { id: "forgotten-money-daily" } } }),
    ] });
    localStorage.setItem("waves_admin_user", JSON.stringify({ id: "u1", role: "admin" }));
    render(
      <MemoryRouter initialEntries={["/admin/alerts?tab=feed"]}>
        <Routes>
          <Route path="/admin/alerts" element={<AdminAlertsPage />} />
          <Route path="/admin/dispatch" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Reply to Casey Sample")).toBeInTheDocument();
    expect(screen.getByText("Riley Test")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/admin/today/more#notifications");
    fireEvent.click(screen.getAllByRole("button", { name: "Open" })[1]);
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/dispatch?tab=schedule&view=follow-ups");
  });

  it("keeps filtering Stale visits after Oldest first paging without refetching on search", async () => {
    let staleFetches = 0;
    adminFetch.mockImplementation((url) => {
      const raw = String(url);
      const key = raw.split("?")[0];
      if (key === "/admin/dashboard/alerts") return Promise.resolve({ alerts: [] });
      if (key === "/admin/dashboard/today-completion") return Promise.resolve({ date: "2026-12-19", total: 1, completed: 0, remaining: 1 });
      if (key === "/admin/command-center/stale-visits") {
        staleFetches += 1;
        if (raw.includes("sort=oldest")) {
          return Promise.resolve({
            total: 2,
            sort: "oldest",
            visits: [
              { id: "sv-old", href: "/admin/dispatch?date=2026-12-01", customer: { name: "Morgan Older" }, metadata: { serviceType: "Rodent", scheduledDate: "2026-12-01", status: "confirmed", daysOverdue: 18 } },
              { id: "sv-new", href: "/admin/dispatch?date=2026-12-18", customer: { name: "Taylor Sample" }, metadata: { serviceType: "Quarterly", scheduledDate: "2026-12-18", status: "on_site", daysOverdue: 1 } },
            ],
          });
        }
        return Promise.resolve({
          total: 2,
          sort: "newest",
          visits: [
            { id: "sv-new", href: "/admin/dispatch?date=2026-12-18", customer: { name: "Taylor Sample" }, metadata: { serviceType: "Quarterly", scheduledDate: "2026-12-18", status: "on_site", daysOverdue: 1 } },
          ],
        });
      }
      return Promise.resolve({});
    });

    renderAlerts();
    expect(await screen.findByText(/Taylor Sample/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Oldest first" }));
    expect(await screen.findByText(/Morgan Older/)).toBeInTheDocument();
    const callsAfterSort = staleFetches;

    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), { target: { value: "Morgan" } });
    expect(screen.getByText(/Morgan Older/)).toBeInTheDocument();
    expect(screen.queryByText(/Taylor Sample/)).not.toBeInTheDocument();
    expect(staleFetches).toBe(callsAfterSort);
  });

  it("shows unavailable state and retry in Dashboard Today when stale visits fail", () => {
    const onRetry = vi.fn();
    render(
      <MemoryRouter>
        <TodaySection
          alerts={[{ id: "ar_overdue", severity: "warn", label: "2 overdue invoices", href: "/admin/invoices" }]}
          alertsLoading={false}
          staleVisits={undefined}
          errors={{ alerts: null, staleVisits: new Error("timeout"), today: null }}
          pending={{ alerts: false, staleVisits: false, today: false }}
          onRetry={onRetry}
          today={{ date: "2026-12-19", total: 5, completed: 3, remaining: 2, cancelled: 0, noShow: 0 }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("incomplete")).toBeInTheDocument();
    expect(screen.getByText("1 open alert · overdue visits unavailable")).toBeInTheDocument();
    expect(screen.queryByText(/0 overdue visits/i)).not.toBeInTheDocument();
    const staleMsg = screen.getByText("Overdue visits could not be loaded.");
    expect(staleMsg).toBeInTheDocument();
    fireEvent.click(within(staleMsg.closest('[role="alert"]') || staleMsg.parentElement).getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
