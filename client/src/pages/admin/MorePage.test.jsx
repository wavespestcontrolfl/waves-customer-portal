// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../hooks/useIsMobile", () => ({ default: () => true }));
const readinessStore = vi.hoisted(() => {
  const listeners = new Set();
  return {
    value: null,
    listeners,
    set(value) { this.value = value; listeners.forEach((listener) => listener()); },
  };
});
vi.mock("../../lib/fieldView", async (importOriginal) => ({
  ...(await importOriginal()),
  warmFieldViewLanding: vi.fn(async () => true),
  fieldViewReadiness: () => readinessStore.value,
  subscribeFieldViewReadiness: (listener) => {
    readinessStore.listeners.add(listener);
    return () => { readinessStore.listeners.delete(listener); };
  },
}));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => false,
  refetchFlags: vi.fn(),
}));

import MorePage from "./MorePage";
import { warmFieldViewLanding } from "../../lib/fieldView";
import { AdminNavigationProvider } from '../../hooks/useAdminNavigation';
import { clearEmailDrafts, loadEmailDrafts, setEmailSending, updateEmailDrafts } from "../../lib/emailDrafts";
import { readLastAdminRoute, saveLastAdminRoute } from "../../lib/lastAdminRoute";

function renderMore(role = "admin", navigation = true, name) {
  return render(
    <MemoryRouter initialEntries={["/admin/more"]}>
      <Routes>
        <Route element={<AdminNavigationProvider user={{ id: 'fixture', role }} enabled={navigation}><Outlet context={{ user: { role, name } }} /></AdminNavigationProvider>}>
          <Route path="/admin/more" element={<MorePage />} />
        </Route>
        <Route path="/admin/login" element={<div>Signed out</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => { cleanup(); clearEmailDrafts(); localStorage.clear(); warmFieldViewLanding.mockClear(); readinessStore.value = null; });

describe("MorePage — the compact phone Menu", () => {
  it('shows 5 business groups, Agents, and Settings with no Quick access section, raw settings leaves, or UI flags', () => {
    renderMore('admin');
    expect(screen.getByRole('heading', { level: 1, name: 'Menu' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Quick access' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Quick access' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Agents', exact: true })).toHaveAttribute('href', '/admin/agents');
    expect(screen.getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('href', '/admin/settings');

    for (const tab of ['Schedule', 'Messages', 'Quotes', 'Customers']) {
      expect(screen.queryByRole('link', { name: tab, exact: true }), tab).not.toBeInTheDocument();
    }
    for (const removed of ['UI flags', 'Health', 'Estimator', 'Feature gates', 'Operating costs', 'Blackouts', 'Pest pressure']) {
      expect(screen.queryByRole('link', { name: removed, exact: true }), removed).not.toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole('button', { name: 'Money', exact: true }));
    expect(screen.getByRole('link', { name: 'Invoices', exact: true })).toHaveAttribute('href', '/admin/invoices');
    expect(screen.getByRole('link', { name: 'Dashboard', exact: true })).toHaveAttribute('href', '/admin/dashboard');
    expect(screen.getByRole('link', { name: 'Recovery', exact: true })).toHaveAttribute('href', '/admin/billing-recovery');
    expect(screen.getAllByRole('link').filter((link) => link.getAttribute('href') === '/admin/invoices')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Field Ops', exact: true }));
    expect(screen.getByRole('link', { name: 'Today', exact: true })).toHaveAttribute('href', '/admin/today');
    expect(screen.getByRole('link', { name: 'Assessments', exact: true })).toHaveAttribute('href', '/admin/lawn-assessments?tab=field');

    fireEvent.click(screen.getByRole('button', { name: 'Sales Extras', exact: true }));
    expect(screen.getByRole('link', { name: 'Contracts', exact: true })).toHaveAttribute('href', '/admin/contracts');
    expect(screen.getByRole('link', { name: 'Gate codes', exact: true })).toHaveAttribute('href', '/admin/customers/gate-codes');
  });

  it("explains each group, keeps Recruiting in Team with tree connectors, and leaves Settings unselected on Menu", () => {
    renderMore();
    expect(screen.queryByRole("region", { name: "Quick access" })).toBeNull();
    expect(screen.getByRole("link", { name: "Settings" })).not.toHaveAttribute("aria-current");
    const groups = within(screen.getByRole("region", { name: "Workspaces" }));
    const descriptions = {
      Money: "Invoices, dashboard, taxes", "Field Ops": "Today, reports, inventory",
      "Sales Extras": "Bids, contracts, gate codes", Growth: "Reviews, ads, referrals", Team: "Staff, recruiting",
    };
    for (const [name, hint] of Object.entries(descriptions)) {
      expect(groups.getByRole("button", { name })).toHaveAccessibleDescription(hint);
    }
    const team = groups.getByRole("button", { name: "Team" });
    expect(team).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(team);
    expect(team).toHaveAttribute("aria-expanded", "true");
    expect(team.closest(".admin-nav-group-header")).toHaveClass("admin-nav-group-open");
    const teamRecruiting = groups.getByRole("link", { name: "Recruiting" });
    expect(teamRecruiting).toHaveAttribute("href", "/admin/recruiting");
    expect(teamRecruiting.closest("li")).toHaveClass("admin-nav-child-item");
    expect(teamRecruiting.querySelector("svg.admin-nav-child-icon")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(team);
    expect(groups.queryByRole("link", { name: "Recruiting" })).toBeNull();
  });

  it("does not highlight pinned Settings while Menu is current", () => {
    localStorage.setItem("waves_admin_navigation:fixture", JSON.stringify({ version: 2, pins: ["settings"] }));
    renderMore();
    const pins = within(screen.getByRole("group", { name: "Pinned pages" }));
    expect(pins.getByRole("link", { name: "Settings" })).not.toHaveAttribute("aria-current");
  });

  it("renders saved pins in order inside Pinned pages without a Quick access section or changing stored pins", () => {
    const pins = ["assessments", "invoices", "recruiting"];
    localStorage.setItem("waves_admin_navigation:fixture", JSON.stringify({ version: 2, pins }));
    renderMore();
    expect(screen.queryByRole("region", { name: "Quick access" })).toBeNull();
    const pinned = within(screen.getByRole("group", { name: "Pinned pages" }));
    const links = pinned.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/admin/lawn-assessments?tab=field", "/admin/invoices", "/admin/recruiting",
    ]);
    expect(JSON.parse(localStorage.getItem("waves_admin_navigation:fixture")).pins).toEqual(pins);
  });

  it('scopes the technician Menu to technician-only groups and Settings', () => {
    localStorage.setItem("waves_admin_navigation:fixture", JSON.stringify({ version: 2, pins: ["invoices", "recruiting"] }));
    renderMore('technician');
    expect(screen.queryByRole("region", { name: "Quick access" })).toBeNull();
    expect(screen.queryByText(/recruiting/i)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Today', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Invoices', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Dashboard', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Agents', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Money', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sales Extras', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Growth', exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Field Ops', exact: true })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Team', exact: true })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Settings', exact: true })).toHaveAttribute('href', '/admin/settings');
    expect(screen.getByRole('link', { name: 'Settings', exact: true })).not.toHaveAttribute('aria-current');
  });

  it("shows the signed-in account, since a phone has no side menu", () => {
    renderMore("technician", true, "Fixture Technician");
    expect(screen.getByText("Fixture Technician")).toBeInTheDocument();
    expect(screen.getByText("Technician")).toBeInTheDocument();
  });

  it("renders Settings, Customer Portal and Sign Out when there is no navigation context", () => {
    renderMore("admin", false);
    expect(screen.getByRole("heading", { level: 1, name: "Menu" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Settings$/ })).toHaveAttribute("href", "/admin/settings");
    expect(screen.getByRole("link", { name: "Customer Portal" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign Out" })).toBeInTheDocument();
  });

  it("posts /admin/auth/logout, clears saved last routes, and unsubscribes Web Push BEFORE clearing token", async () => {
    const { refetchFlags } = await import("../../hooks/useFeatureFlag");
    refetchFlags.mockRejectedValueOnce(new Error("offline"));
    const unsubscribe = vi.fn(async () => true);
    const prevSw = navigator.serviceWorker;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => ({
          pushManager: { getSubscription: async () => ({ endpoint: "https://push.example/mobile", unsubscribe }) },
        })),
      },
    });
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    localStorage.setItem("waves_admin_token", "mobile-jwt");
    saveLastAdminRoute("fixture", { pathname: "/admin/pipeline", search: "", hash: "" }, "admin");
    try {
      renderMore();
      fireEvent.click(screen.getByRole("button", { name: "Sign Out" }));
      expect(screen.getByText("Signed out")).toBeInTheDocument();
      expect(localStorage.getItem("waves_admin_token")).toBeNull();
      expect(readLastAdminRoute("fixture", "admin")).toBeNull();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/auth/logout",
        expect.objectContaining({
          method: "POST",
          keepalive: true,
          headers: expect.objectContaining({ Authorization: "Bearer mobile-jwt" }),
        }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/push/unsubscribe",
        expect.objectContaining({
          method: "POST",
          keepalive: true,
          headers: expect.objectContaining({ Authorization: "Bearer mobile-jwt" }),
          body: JSON.stringify({ endpoint: "https://push.example/mobile" }),
        }),
      );
      expect(unsubscribe).toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: prevSw });
      vi.unstubAllGlobals();
    }
  });

  it("clears Email recovery and pending callbacks when signing out on mobile", () => {
    localStorage.setItem("waves_admin_token", "fixture-token");
    const session = loadEmailDrafts("fixture-owner");
    updateEmailDrafts(session, (drafts) => ({ ...drafts, replies: { fixture: "Unsent mobile reply" } }));
    setEmailSending(session, "reply", true);
    renderMore();
    fireEvent.click(screen.getByRole("button", { name: "Sign Out" }));
    expect(screen.getByText("Signed out")).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBeNull();
    expect(loadEmailDrafts("fixture-owner").drafts.replies).toEqual({});
    expect(updateEmailDrafts(session, (drafts) => drafts)).toBeNull();
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(false);
  });

  describe("Field view switch", () => {
    it("shows for an admin, off by default, and swaps Today and Quotes between groups when toggled", () => {
      renderMore("admin");
      const toggle = screen.getByRole("switch", { name: "Field view" });
      expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(screen.getByText("Opens on Today. Today replaces Quotes on the bottom bar.")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Field Ops", exact: true }));
      fireEvent.click(screen.getByRole("button", { name: "Sales Extras", exact: true }));
      expect(screen.getByRole("link", { name: "Today", exact: true })).toHaveAttribute("href", "/admin/today");
      expect(screen.queryByRole("link", { name: "Quotes", exact: true })).not.toBeInTheDocument();

      fireEvent.click(toggle);
      expect(screen.getByRole("switch", { name: "Field view" })).toHaveAttribute("aria-checked", "true");
      expect(JSON.parse(localStorage.getItem("waves_admin_navigation:fixture")).fieldView).toBe(true);
      expect(screen.queryByRole("region", { name: "Quick access" })).toBeNull();
      expect(screen.queryByRole("link", { name: "Recruiting" })).toBeNull();
      expect(screen.queryByText("Staff, recruiting")).toBeNull();
      expect(screen.getByRole("link", { name: "Quotes", exact: true })).toHaveAttribute("href", "/admin/pipeline");
      expect(screen.queryByRole("link", { name: "Today", exact: true })).not.toBeInTheDocument();
      for (const link of within(screen.getByRole("region", { name: "System" })).getAllByRole("link")) {
        expect(link).not.toHaveAttribute("aria-current");
      }
      fireEvent.click(screen.getByRole("switch", { name: "Field view" }));
      expect(JSON.parse(localStorage.getItem("waves_admin_navigation:fixture")).fieldView).toBe(false);
    });

    it("says why the switch did not move when this phone cannot save it", () => {
      renderMore("admin");
      const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
      try {
        fireEvent.click(screen.getByRole("switch", { name: "Field view" }));
      } finally { spy.mockRestore(); }
      expect(screen.getByRole("switch", { name: "Field view" })).toHaveAttribute("aria-checked", "false");
      expect(screen.getByText("Not saved on this phone: its storage is full or blocked. Field view stays off.")).toHaveAttribute("role", "alert");
      expect(warmFieldViewLanding).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("switch", { name: "Field view" }));
      expect(screen.getByRole("switch", { name: "Field view" })).toHaveAttribute("aria-checked", "true");
      expect(screen.queryByText(/Not saved on this phone/)).not.toBeInTheDocument();
    });

    const rowTries = () => warmFieldViewLanding.mock.calls.filter(([options]) => options?.again === true).length;
    const answer = (value) => act(() => { readinessStore.set(value); });
    const notReady = () => screen.queryByText("Today is not ready for no signal yet. Open Today once with signal.");

    it("turning it on readies Today's code, and says nothing when that worked", async () => {
      renderMore("admin");
      await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Field view" })); });
      expect(rowTries()).toBe(1);
      answer(true);
      expect(notReady()).not.toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Field view" })); });
      expect(rowTries()).toBe(1);
    });

    it("says when Today's code is not on the phone, until the switch turns off", async () => {
      renderMore("admin");
      await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Field view" })); });
      answer(false);
      expect(notReady()).toHaveAttribute("role", "status");
      fireEvent.click(screen.getByRole("switch", { name: "Field view" }));
      expect(notReady()).not.toBeInTheDocument();
    });

    it("shows the newest try's answer: a try that runs, or one that worked, clears the line", async () => {
      renderMore("admin");
      await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Field view" })); });
      answer(false);
      expect(notReady()).toBeInTheDocument();
      answer(null);
      expect(notReady()).not.toBeInTheDocument();
      answer(false);
      answer(true);
      expect(notReady()).not.toBeInTheDocument();
    });

    it("says nothing while the switch is off, also when another tab turned it off", async () => {
      renderMore("admin");
      answer(false);
      expect(notReady()).not.toBeInTheDocument();
      await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Field view" })); });
      expect(notReady()).toBeInTheDocument();
      const key = "waves_admin_navigation:fixture";
      localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), fieldView: false }));
      act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      expect(screen.getByRole("switch", { name: "Field view" })).toHaveAttribute("aria-checked", "false");
      expect(notReady()).not.toBeInTheDocument();
    });

    it("says nothing when this page cannot tell (the dev server has no file list)", async () => {
      renderMore("admin");
      await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Field view" })); });
      expect(rowTries()).toBe(1);
      expect(notReady()).not.toBeInTheDocument();
    });
  });
});
