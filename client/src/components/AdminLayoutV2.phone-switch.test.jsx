// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminLayoutV2 from "./AdminLayoutV2";
import { adminFetch } from "../utils/admin-fetch";
import { forgetFieldView } from "../lib/fieldViewRole";

vi.mock("../hooks/useIsMobile", () => ({ default: () => true }));
vi.mock("../hooks/useFeatureFlag", () => ({
  refetchFlags: vi.fn(() => Promise.resolve()),
  useFeatureFlag: () => false,
}));
vi.mock("../utils/admin-fetch", async (load) => ({ ...(await load()), adminFetch: vi.fn() }));
vi.mock("./admin/GlobalCommandPalette", () => ({ default: React.forwardRef(() => null) }));

// App's page error boundary remounts all routes with each new pathname.
function Pages() {
  const { pathname } = useLocation();
  return (
    <Routes key={pathname}>
      <Route element={<AdminLayoutV2 />}>
        <Route path="/admin/pipeline" element={<div>Quotes content</div>} />
        <Route path="/admin/more" element={<div>Menu content</div>} />
        <Route path="/admin/communications" element={<div>Inbox content</div>} />
      </Route>
    </Routes>
  );
}

const admin = { id: "one", role: "admin" };
const tech = { id: "two", role: "technician" };
const office = ["Schedule", "Messages", "Quotes", "Customers", "Menu"];
const technician = ["Schedule", "Messages", "Customers", "Inventory", "Menu"];
const bar = () => screen.getByRole("navigation", { name: "Primary" });
const labels = () => Array.from(bar().querySelectorAll(".admin-mobile-tab"), (tab) => tab.lastElementChild.firstChild.textContent);
const request = vi.fn(async () => ({ ok: true, json: async () => ({ count: 7 }) }));
const counts = () => request.mock.calls.filter(([url]) => String(url).endsWith("/admin/notifications/unread-count")).length;
const checks = () => adminFetch.mock.calls.filter(([url]) => url === "/admin/auth/me").length;
const mount = () => render(<MemoryRouter initialEntries={["/admin/more"]}><Pages /></MemoryRouter>);

let verify;
function deferChecks() {
  adminFetch.mockImplementation((url) => url === "/admin/auth/me"
    ? new Promise((resolve) => { verify = resolve; })
    : Promise.resolve({ conversations: 108 }));
}

async function switchTabs(profile) {
  mount();
  await act(async () => verify(profile));
  await screen.findByText("Menu content");
  fireEvent.click(within(bar()).getByRole("link", { name: /Messages/ }));
}

describe("Phone navigation during staff checks", () => {
  beforeEach(() => {
    const store = new Map([["waves_admin_token", "test-1"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
      clear: () => store.clear(),
    });
    vi.stubGlobal("fetch", request);
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
    deferChecks();
  });

  afterEach(() => {
    forgetFieldView();
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["office", admin, false, office],
    ["Field view", admin, true, technician],
    ["technician", tech, false, technician],
  ])("keeps %s positions and the new highlight without enabling unverified destinations or showing counts", async (_, profile, fieldView, expected) => {
    localStorage.setItem("waves_admin_navigation:one", JSON.stringify({ version: 2, fieldView }));
    await switchTabs(profile);
    expect(labels()).toEqual(expected);
    expect(bar().querySelector('[aria-current="page"]')).toHaveTextContent("Messages");
    expect(within(bar()).queryByRole("link", { name: /Quotes|Today|Inventory/ })).toBeNull();
    expect(bar()).not.toHaveTextContent("99+");
    expect(screen.getByRole("status")).toHaveTextContent("Verifying staff access");
    expect(screen.queryByText("Inbox content")).toBeNull();
    expect(screen.queryByText("Menu content")).toBeNull();
    expect(screen.queryByRole("button", { name: /Notifications/ })).toBeNull();
    expect(checks()).toBe(2);
    expect(counts()).toBe(1);
    await act(async () => verify(profile));
    await screen.findByText("Inbox content");
    expect(labels()).toEqual(expected);
    expect(within(bar()).getAllByRole("link")).toHaveLength(5);
    expect(bar()).toHaveTextContent("99+");
    expect(counts()).toBe(2);
  });

  it("highlights Quotes on tap and keeps the last selection if another tab opens before verification", async () => {
    mount();
    await act(async () => verify(admin));
    await screen.findByText("Menu content");
    fireEvent.click(within(bar()).getByRole("link", { name: "Quotes" }));
    const quotes = bar().querySelector('[aria-current="page"]');
    expect(quotes).toHaveTextContent("Quotes");
    expect(quotes).not.toHaveAttribute("href");
    expect(screen.queryByText("Quotes content")).toBeNull();
    const finishQuotes = verify;
    fireEvent.click(within(bar()).getByRole("link", { name: /Messages/ }));
    expect(labels()).toEqual(office);
    expect(bar().querySelector('[aria-current="page"]')).toHaveTextContent("Messages");
    expect(checks()).toBe(3);
    await act(async () => verify(admin));
    await screen.findByText("Inbox content");
    await act(async () => finishQuotes(tech));
    expect(labels()).toEqual(office);
    expect(screen.getByText("Inbox content")).toBeVisible();
    expect(counts()).toBe(2);
  });

  it("does not start the bell or guess a role from the stored profile on first load", () => {
    localStorage.setItem("waves_admin_user", JSON.stringify(admin));
    mount();
    expect(counts()).toBe(0);
    expect(bar()).not.toHaveTextContent(/Quotes|Today/);
    expect(screen.getByRole("status")).toHaveTextContent("Verifying staff access");
  });

  it("drops the office layout on a failed check", async () => {
    await switchTabs(admin);
    await act(async () => verify(null));
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to verify staff access");
    expect(bar()).not.toHaveTextContent("Quotes");
    expect(counts()).toBe(1);
  });

  it("discards the pending layout immediately when a different login takes over", async () => {
    await switchTabs(admin);
    const resolveOld = verify;
    localStorage.setItem("waves_admin_token", "test-2");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: "waves_admin_token" })));
    await waitFor(() => expect(checks()).toBe(3));
    expect(bar()).not.toHaveTextContent("Quotes");
    await act(async () => resolveOld(admin));
    expect(screen.queryByText("Inbox content")).toBeNull();
    await act(async () => verify(tech));
    expect(labels()).toEqual(technician);
    expect(counts()).toBe(2);
  });
});
