// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminPageBoundary, RoutesErrorBoundary } from "../App";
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

let pageMounts = 0;
function Inbox() {
  React.useEffect(() => { pageMounts += 1; }, []);
  // A phone list returns to its own place as it is drawn.
  React.useLayoutEffect(() => document.getElementById("admin-main").scrollTo({ top: 300 }), []);
  return <div>Inbox content</div>;
}
function Broken() { throw new Error("Fixture page error"); }

// The app's own boundaries: the frame stays mounted, each pathname is a new page.
function Pages() {
  return (
    <RoutesErrorBoundary>
      <Routes>
        <Route path="/admin/login" element={<div>Staff login</div>} />
        <Route path="/admin" element={<AdminLayoutV2 pageBoundary={AdminPageBoundary} />}>
          <Route path="pipeline" element={<div>Quotes content</div>} />
          <Route path="more" element={<div>Menu content</div>} />
          <Route path="communications" element={<Inbox />} />
          <Route path="customers" element={<Broken />} />
          <Route path="dispatch" element={<div>Schedule content</div>} />
        </Route>
      </Routes>
    </RoutesErrorBoundary>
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
let refuse;
function deferChecks() {
  adminFetch.mockImplementation((url) => url === "/admin/auth/me"
    ? new Promise((resolve, reject) => { verify = resolve; refuse = (status) => reject(Object.assign(new Error("refused"), { status })); })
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
    pageMounts = 0;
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
  ])("opens the next page at once for %s and checks the login behind it", async (_, profile, fieldView, expected) => {
    localStorage.setItem("waves_admin_navigation:one", JSON.stringify({ version: 2, fieldView }));
    await switchTabs(profile);
    expect(screen.getByText("Inbox content")).toBeVisible();
    expect(screen.queryByText("Menu content")).toBeNull();
    expect(screen.queryByText(/Verifying staff access/)).toBeNull();
    expect(labels()).toEqual(expected);
    expect(within(bar()).getAllByRole("link")).toHaveLength(5);
    expect(bar().querySelector('[aria-current="page"]')).toHaveTextContent("Messages");
    expect(bar()).toHaveTextContent("99+");
    expect(checks()).toBe(2);
    await act(async () => verify({ ...profile }));
    expect(labels()).toEqual(expected);
    expect(counts()).toBe(1);
    expect(pageMounts).toBe(1);
  });

  it("keeps the same menu bar and mounts each page fresh", async () => {
    await switchTabs(admin);
    const sameBar = bar();
    fireEvent.click(within(bar()).getByRole("link", { name: "Quotes" }));
    expect(screen.getByText("Quotes content")).toBeVisible();
    fireEvent.click(within(bar()).getByRole("link", { name: /Messages/ }));
    expect(bar()).toBe(sameBar);
    expect(pageMounts).toBe(2);
  });

  it("ignores a late answer to an earlier page's check", async () => {
    mount();
    await act(async () => verify(admin));
    fireEvent.click(within(bar()).getByRole("link", { name: "Quotes" }));
    const finishQuotes = verify;
    fireEvent.click(within(bar()).getByRole("link", { name: /Messages/ }));
    expect(checks()).toBe(3);
    await act(async () => verify(admin));
    await act(async () => finishQuotes(tech));
    expect(labels()).toEqual(office);
    expect(screen.getByText("Inbox content")).toBeVisible();
  });

  it("signs out a login that was switched off", async () => {
    await switchTabs(admin);
    await act(async () => refuse(401));
    expect(await screen.findByText("Staff login")).toBeVisible();
    expect(localStorage.getItem("waves_admin_token")).toBeNull();
  });

  it("applies a changed role to the menu and closes an owner-only page", async () => {
    mount();
    await act(async () => verify(admin));
    fireEvent.click(within(bar()).getByRole("link", { name: "Quotes" }));
    await act(async () => verify({ ...admin, role: "technician" }));
    expect(labels()).toEqual(technician);
    expect(screen.queryByText("Quotes content")).toBeNull();
    expect(screen.getByText("Schedule content")).toBeVisible();
  });

  it.each([undefined, 429, 502])("keeps the page open when the check gets no verdict (%s)", async (status) => {
    await switchTabs(admin);
    await act(async () => refuse(status));
    expect(screen.getByText("Inbox content")).toBeVisible();
    expect(labels()).toEqual(office);
  });

  it("closes the page when the server refuses the login's access", async () => {
    await switchTabs(admin);
    await act(async () => refuse(403));
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to verify staff access");
    expect(screen.queryByText("Inbox content")).toBeNull();
  });

  it("starts a new page at the top before its list returns to its own place", async () => {
    await switchTabs(admin);
    expect(screen.getByText("Inbox content")).toBeVisible();
    const tops = HTMLElement.prototype.scrollTo.mock.calls.map(([to]) => to.top);
    expect(tops.slice(-2)).toEqual([0, 300]);
  });

  it("a failed first check runs again on the next page", async () => {
    mount();
    await act(async () => refuse(502));
    expect(screen.getByRole("alert")).toHaveTextContent("Unable to verify staff access");
    fireEvent.click(within(bar()).getByRole("link", { name: /Messages/ }));
    expect(screen.getByRole("status")).toHaveTextContent("Verifying staff access");
    await act(async () => verify(admin));
    expect(screen.getByText("Inbox content")).toBeVisible();
  });

  it("shows a crashed page inside the frame, and the menu leaves it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    window.history.replaceState(null, "", "/admin/customers");
    mount();
    await act(async () => verify(admin));
    fireEvent.click(within(bar()).getByRole("link", { name: "Customers" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Fixture page error");
    fireEvent.click(within(bar()).getByRole("link", { name: /Messages/ }));
    expect(screen.getByText("Inbox content")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    window.history.replaceState(null, "", "/");
  });

  it("closes the open bell panel on a page move", async () => {
    mount();
    await act(async () => verify(admin));
    const bell = screen.getByRole("button", { name: /Notifications/ });
    await act(async () => { fireEvent.click(bell); });
    expect(bell).toHaveAttribute("aria-expanded", "true");
    await act(async () => { fireEvent.click(within(bar()).getByRole("link", { name: /Messages/ })); });
    expect(screen.getByRole("button", { name: /Notifications/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("does not start the bell or guess a role from the stored profile on first load", () => {
    localStorage.setItem("waves_admin_user", JSON.stringify(admin));
    mount();
    expect(counts()).toBe(0);
    expect(bar()).not.toHaveTextContent(/Quotes|Today/);
    expect(screen.getByRole("status")).toHaveTextContent("Verifying staff access");
  });

  it("closes the page at once when a different login takes over in another tab", async () => {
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
