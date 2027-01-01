// @vitest-environment jsdom
import React from "react";
import fs from "node:fs";
import path from "node:path";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AdminLayoutV2 from "./AdminLayoutV2";
import AdminCommandHeader from "./admin/AdminCommandHeader";
import { Button } from "./ui";
import { adminFetch } from "../utils/admin-fetch";

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("../hooks/useIsMobile", () => ({ default: () => viewport.mobile }));
vi.mock("../hooks/useFeatureFlag", () => ({
  refetchFlags: vi.fn(() => Promise.resolve()),
  useFeatureFlag: vi.fn(() => false),
}));
vi.mock("../utils/admin-fetch", () => ({ adminFetch: vi.fn() }));
vi.mock("./NotificationBell", () => ({ default: () => <div data-testid="notif-bell" /> }));
vi.mock("./admin/GlobalCommandPalette", async () => {
  const ReactModule = await import("react");
  return {
    default: ReactModule.forwardRef(function PaletteMock(_props, ref) {
      ReactModule.useImperativeHandle(ref, () => ({ open: vi.fn(), openNavigation: vi.fn() }));
      return null;
    }),
  };
});

function mountAt(initialPath, scheduleElement = <div>Schedule body</div>) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/admin" element={<AdminLayoutV2 />}>
          <Route path="schedule" element={scheduleElement} />
          <Route path="more" element={<div>More body</div>} />
          <Route path="walkup-estimate/*" element={<div>Estimates body</div>} />
          <Route path="dashboard" element={<div>Dashboard body</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("Waves Admin shell chrome & scoping", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
    const store = new Map([["waves_admin_token", "test-token"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
      clear: () => store.clear(),
    });
    adminFetch.mockResolvedValue({ id: 1, name: "Owner", role: "admin" });
  });

  afterEach(() => {
    viewport.mobile = false;
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["/admin/walkup-estimate", "/admin/walkup-estimate/intake-1"])("names the page in the phone top bar at %s", async (path) => {
    viewport.mobile = true;
    const { container } = mountAt(path);
    await screen.findByText("Estimates body");
    expect(within(container.querySelector(".admin-mobile-topbar")).getByText("Estimates")).toHaveClass("admin-mobile-title");
  });

  it("renders compact phone top bar with Waves mark, page title, actions, and Waves-styled active bottom tab", async () => {
    viewport.mobile = true;
    const { container } = mountAt("/admin/schedule");
    await screen.findByText("Schedule body");

    const topbar = container.querySelector(".admin-mobile-topbar");
    expect(topbar).toBeInTheDocument();
    const logo = within(topbar).getByAltText("Waves");
    expect(logo).toHaveAttribute("src", "/waves-logo-ui.png");
    expect(logo.style.height).toBe("38px");
    fireEvent.click(within(topbar).getByRole("button", { name: "Show my work ID" }));
    const workId = await screen.findByRole("dialog", { name: "Work ID" });
    fireEvent.click(within(workId).getByRole("button", { name: "Close" }));
    expect(within(topbar).getByText("Schedule")).toHaveClass("admin-mobile-title");
    expect(within(topbar).getByRole("button", { name: "Search pages" })).toBeInTheDocument();
    expect(within(topbar).getByRole("button", { name: "Show a code" })).toBeInTheDocument();
    expect(within(topbar).queryByRole("button", { name: "Ask Waves" })).toBeNull();
    expect(within(topbar).getByTestId("notif-bell")).toBeInTheDocument();

    const tabbar = screen.getByRole("navigation", { name: "Primary" });
    const activeTab = within(tabbar).getByRole("link", { name: "Schedule" });
    expect(activeTab).toHaveClass("admin-mobile-tab");
    expect(activeTab).toHaveAttribute("aria-current", "page");
  });

  it("pairs the phone bar title with a compacted or sr-only command header heading", async () => {
    viewport.mobile = true;
    const { container, unmount } = mountAt(
      "/admin/schedule",
      <AdminCommandHeader title="Schedule" sections={[{ key: "day", label: "Day" }]} activeKey="day" />,
    );
    const heading = await screen.findByRole("heading", { level: 1, name: "Schedule" });
    expect(within(container.querySelector(".admin-mobile-topbar")).getByText("Schedule")).toHaveClass("admin-mobile-title");
    expect(heading.closest(".waves-repeat-heading")).toBeTruthy();
    unmount();

    const emptyHeader = mountAt("/admin/schedule", <AdminCommandHeader title="Schedule" />);
    const srHeading = await screen.findByRole("heading", { level: 1, name: "Schedule" });
    expect(srHeading).toHaveClass("sr-only");
    expect(emptyHeader.container.querySelector(".ui-workspace-command")).toBeNull();
  });

  it("renders desktop airy sidebar with branded header and active workspace link", async () => {
    viewport.mobile = false;
    mountAt("/admin/dashboard");
    await screen.findByText("Dashboard body");

    const sidebar = document.getElementById("admin-sidebar");
    expect(sidebar).toHaveClass("admin-sidebar-waves");
    expect(within(sidebar).getByAltText("Waves")).toHaveAttribute("src", "/waves-logo-ui.png");
    const activeLink = within(sidebar).getByRole("link", { name: "Dashboard" });
    expect(activeLink).toHaveClass("admin-nav-item");
    expect(activeLink).toHaveAttribute("aria-current", "page");
  });

  it("marks only Button primary variant with ui-btn-primary for admin-scoped gold CTA styling", () => {
    render(
      <>
        <Button variant="primary">Save</Button>
        <Button variant="secondary">Cancel</Button>
        <Button variant="ghost">More</Button>
        <Button variant="danger">Delete</Button>
      </>,
    );
    expect(screen.getByRole("button", { name: "Save" })).toHaveClass("ui-btn-primary");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("ui-btn-secondary");
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveClass("ui-btn-primary");
    expect(screen.getByRole("button", { name: "Delete" })).not.toHaveClass("ui-btn-secondary");
    expect(screen.getByRole("button", { name: "More" })).not.toHaveClass("ui-btn-primary");
    expect(screen.getByRole("button", { name: "Delete" })).not.toHaveClass("ui-btn-primary");
  });

  it("scopes admin-waves.css strictly to .admin-shell-v2, includes dark mode, and avoids !important", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "src/styles/admin-waves.css"), "utf8");
    expect(css).not.toMatch(/!important/);
    expect(css).toMatch(/data-admin-theme="dark"/);
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const selectorLines = stripped
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("@") && !line.startsWith("--") && !line.startsWith("}") && line.includes("{"));
    for (const line of selectorLines) {
      expect(line).toContain(".admin-shell-v2");
    }
  });

  it("paints bg-surface-page as the page's own color in both themes, so a wrapper never shows as a lighter box", () => {
    const tailwind = fs.readFileSync(path.resolve(process.cwd(), "tailwind.config.js"), "utf8");
    expect(tailwind).toContain("page: 'var(--surface-page, ");
    const darkCss = fs.readFileSync(path.resolve(process.cwd(), "src/styles/admin-dark.css"), "utf8");
    expect(darkCss).not.toMatch(/bg-surface-page[,) ]/);
  });

  it("keeps Leads action buttons free of dark-zinc !bg overrides that clash with V2 gold-CTA ink", () => {
    const leadsSrc = fs.readFileSync(path.resolve(process.cwd(), "src/pages/admin/LeadsTabs.jsx"), "utf8");
    expect(leadsSrc).not.toMatch(/!bg-zinc-[67]00(?!\/)/);
  });

  it("keeps dark-mode command icons, section tabs, C360 overlay navigation, and invoice follow-ups theme-aware", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "src/styles/admin-waves.css"), "utf8");
    expect(css).toContain(".admin-shell-v2 .ui-command-icon.bg-zinc-900.text-white");
    expect(css).toContain('.admin-shell-v2 .ui-section-tab[aria-selected="true"]');
    const c360Css = fs.readFileSync(path.resolve(process.cwd(), "src/components/admin/customer360-workspace.css"), "utf8");
    expect(c360Css).toMatch(/\.c360-section-navigation\s*\{[^}]*var\(--surface-primary/);
    const invoicesSrc = fs.readFileSync(path.resolve(process.cwd(), "src/pages/admin/AdminInvoicesPage.jsx"), "utf8");
    expect(invoicesSrc).not.toContain('background: "#F8FAFC"');
  });
});
