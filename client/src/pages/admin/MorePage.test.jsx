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
vi.mock("../../lib/fieldViewRole", async (importOriginal) => ({ ...(await importOriginal()), reloadAdmin: vi.fn() }));
vi.mock("../../hooks/useFeatureFlag", () => ({
  useFeatureFlag: () => false,
  refetchFlags: vi.fn(),
}));

import MorePage from "./MorePage";
import { warmFieldViewLanding } from "../../lib/fieldView";
import { reloadAdmin } from "../../lib/fieldViewRole";
import { AdminNavigationProvider } from '../../hooks/useAdminNavigation';
import { clearEmailDrafts, holdEmail, loadEmailDrafts, setEmailSending, updateEmailDrafts } from "../../lib/emailDrafts";
import { readLastAdminRoute, saveLastAdminRoute } from "../../lib/lastAdminRoute";

function renderMore(role = "admin", navigation = true, name, extra = {}) {
  return render(
    <MemoryRouter initialEntries={["/admin/more"]}>
      <Routes>
        <Route element={<AdminNavigationProvider user={{ id: 'fixture', role, ...extra }} enabled={navigation}><Outlet context={{ user: { role, name, ...extra } }} /></AdminNavigationProvider>}>
          <Route path="/admin/more" element={<MorePage />} />
        </Route>
        <Route path="/admin/login" element={<div>Signed out</div>} />
        <Route path="/admin/email" element={<div>Email page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => { cleanup(); clearEmailDrafts(); localStorage.clear(); warmFieldViewLanding.mockClear(); reloadAdmin.mockClear(); readinessStore.value = null; });

describe("MorePage — the compact phone Menu", () => {
  it("lists Approvals for the owner's login and not for another admin", () => {
    renderMore("admin", true, "Owner", { ownerLogin: true });
    expect(screen.getByRole("link", { name: "Approvals" })).toHaveAttribute("href", "/admin/approvals");
    cleanup();
    renderMore("admin", true, "Office");
    expect(screen.queryByRole("link", { name: "Approvals" })).toBeNull();
    expect(screen.getByRole("link", { name: "Agents" })).toBeInTheDocument();
  });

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

    fireEvent.click(screen.getByRole('button', { name: 'Field', exact: true }));
    expect(screen.queryByRole('link', { name: 'Time clock and truck check', exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Documents', exact: true })).toHaveAttribute('href', '/admin/projects');

    fireEvent.click(screen.getByRole('button', { name: 'Company', exact: true }));
    expect(screen.queryByRole('link', { name: 'Contracts', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Gate codes', exact: true })).not.toBeInTheDocument();
  });

  it("shows plain group headings with no descriptions, keeps Staff in Company with tree connectors, and leaves Settings unselected on Menu", () => {
    renderMore();
    expect(screen.queryByRole("region", { name: "Quick access" })).toBeNull();
    expect(screen.getByRole("link", { name: "Settings" })).not.toHaveAttribute("aria-current");
    const groups = within(screen.getByRole("region", { name: "Workspaces" }));
    const headings = ["Money", "Field", "Growth", "Company"];
    expect(groups.getAllByRole("button").map((button) => button.textContent)).toEqual(headings);
    for (const name of headings) {
      const button = groups.getByRole("button", { name, exact: true });
      expect(button.textContent).toBe(name);
      expect(button).not.toHaveAccessibleDescription();
      expect(button).not.toHaveAttribute("aria-describedby");
    }
    const company = groups.getByRole("button", { name: "Company" });
    expect(company).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(company);
    expect(company).toHaveAttribute("aria-expanded", "true");
    expect(company.closest(".admin-nav-group-header")).toHaveClass("admin-nav-group-open");
    const companyStaff = groups.getByRole("link", { name: "Staff" });
    expect(companyStaff).toHaveAttribute("href", "/admin/timetracking");
    expect(companyStaff.closest("li")).toHaveClass("admin-nav-child-item");
    expect(companyStaff.querySelector("svg.admin-nav-child-icon")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(company);
    expect(groups.queryByRole("link", { name: "Staff" })).toBeNull();
  });

  it("does not highlight pinned Settings while Menu is current", () => {
    localStorage.setItem("waves_admin_navigation:fixture", JSON.stringify({ version: 2, pins: ["settings"] }));
    renderMore();
    const pins = within(screen.getByRole("group", { name: "Pinned pages" }));
    expect(pins.getByRole("link", { name: "Settings" })).not.toHaveAttribute("aria-current");
  });

  it("renders saved pins in order inside Pinned pages without a Quick access section or changing stored pins", () => {
    const pins = ["jobs", "invoices", "referrals"];
    localStorage.setItem("waves_admin_navigation:fixture", JSON.stringify({ version: 2, pins }));
    renderMore();
    expect(screen.queryByRole("region", { name: "Quick access" })).toBeNull();
    const pinned = within(screen.getByRole("group", { name: "Pinned pages" }));
    const links = pinned.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/admin/projects", "/admin/invoices", "/admin/referrals",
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
    expect(screen.queryByRole('button', { name: 'Sales', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Growth', exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Field', exact: true })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Company', exact: true })).toBeVisible();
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

  it.each([[true, "Signed out"], [false, "Email page"]])("signs out only after a held email is settled (sent: %s)", async (sent, page) => {
    localStorage.setItem("waves_admin_token", "fixture-token");
    let settle;
    holdEmail(loadEmailDrafts("fixture-owner"), "reply:a", () => new Promise((resolve) => { settle = resolve; }));
    renderMore();
    fireEvent.click(screen.getByRole("button", { name: "Sign Out" }));
    expect(localStorage.getItem("waves_admin_token")).toBe("fixture-token");
    settle(sent);
    expect(await screen.findByText(page)).toBeInTheDocument();
    expect(localStorage.getItem("waves_admin_token")).toBe(sent ? null : "fixture-token");
  });

  describe("Field view switch", () => {
    const fieldSwitch = () => screen.getByRole("switch", { name: "Field view" });
    const savedSwitch = () => JSON.parse(localStorage.getItem("waves_admin_navigation:fixture")).fieldView;
    const notReady = () => screen.queryByText(/Not saved on this phone for no signal yet/);
    const answer = (value) => act(() => { readinessStore.set(value); });

    it("is off by default for an admin; turning it on saves it and loads the app again", () => {
      renderMore("admin");
      expect(fieldSwitch()).toHaveAttribute("aria-checked", "false");
      answer(false);
      expect(notReady()).toBeNull();
      fireEvent.click(fieldSwitch());
      expect(savedSwitch()).toBe(true);
      expect(reloadAdmin).toHaveBeenCalledTimes(1);
    });

    it("in Field view shows a technician's menu, says so, and turns off again", () => {
      renderMore("technician", true, "Fixture Admin", { fieldView: true });
      expect(fieldSwitch()).toHaveAttribute("aria-checked", "true");
      expect(screen.getByText("Admin, in Field view")).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Agents" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Money" })).toBeNull();
      fireEvent.click(fieldSwitch());
      expect(savedSwitch()).toBe(false);
      expect(reloadAdmin).toHaveBeenCalledTimes(1);
    });

    it("a technician login has no switch", () => {
      renderMore("technician");
      expect(screen.queryByRole("switch", { name: "Field view" })).toBeNull();
    });

    it("says why the switch did not move when this phone cannot save it", () => {
      renderMore("admin");
      const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
      try { fireEvent.click(fieldSwitch()); } finally { spy.mockRestore(); }
      expect(fieldSwitch()).toHaveAttribute("aria-checked", "false");
      expect(screen.getByText("Not saved on this phone: its storage is full or blocked. Field view stays off.")).toHaveAttribute("role", "alert");
      expect(reloadAdmin).not.toHaveBeenCalled();
    });

    it("says when the phone does not hold Today for no signal, and clears the line once it does", () => {
      renderMore("technician", true, "Fixture Admin", { fieldView: true });
      expect(notReady()).toBeNull();
      answer(false);
      expect(notReady()).toHaveAttribute("role", "status");
      answer(true);
      expect(notReady()).toBeNull();
    });
  });
});
