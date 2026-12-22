// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminMobileTitleContext } from "./AdminMobileTitleContext";
import AdminCommandHeader from "./AdminCommandHeader";

afterEach(cleanup);

describe("AdminCommandHeader heading hierarchy", () => {
  it("only compacts matching phone headings", () => {
    const header = (title, headingLevel = 1) => (
      <AdminMobileTitleContext.Provider value="Inventory">
        <AdminCommandHeader title={title} headingLevel={headingLevel}
          sections={[{ key: "items", label: "Items" }]} />
      </AdminMobileTitleContext.Provider>
    );
    const { container, rerender } = render(header("Inventory"));
    expect(screen.getByRole("heading", { name: "Inventory" }).closest(".waves-repeat-heading")).toBeTruthy();
    for (const props of [["New product"], ["Inventory", 2]]) {
      rerender(header(...props));
      expect(container.querySelector(".waves-repeat-heading")).toBeNull();
    }
  });

  it("never shows description text under the title", () => {
    render(<AdminCommandHeader title="Reports" subtitle="Every report in one place." />);
    expect(screen.getByRole("heading", { name: "Reports" })).toBeInTheDocument();
    expect(screen.queryByText("Every report in one place.")).toBeNull();
  });

  it("reveals a partly visible action when the keyboard reaches either edge", () => {
    const actions = ["Edit", "View details", "Download history"].map(label => ({ label }));
    render(<AdminCommandHeader title="Office" actions={actions} />);
    const first = screen.getByRole("button", { name: "Edit" });
    const last = screen.getByRole("button", { name: "Download history" });
    const row = first.parentElement;
    Object.defineProperties(row, { clientWidth: { value: 320 }, scrollWidth: { value: 360 } });
    row.getBoundingClientRect = () => ({ left: 16, right: 336 });
    last.getBoundingClientRect = () => ({ left: 220, right: 376 });
    last.focus();
    expect(row.scrollLeft).toBe(40);
    first.getBoundingClientRect = () => ({ left: -24, right: 72 });
    first.focus();
    expect(row.scrollLeft).toBe(0);
  });

  it("shows every action as a yellow button except a quiet way out", () => {
    render(<AdminCommandHeader title="Invoices" actions={[
      { label: "Invoice list", variant: "ghost" },
      { label: "Record check", variant: "secondary" },
      { label: "Remove", variant: "danger" },
      { label: "Create invoice" },
    ]} />);
    for (const name of ["Record check", "Remove", "Create invoice"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("ui-btn-primary");
    }
    const wayOut = screen.getByRole("button", { name: "Invoice list" });
    expect(wayOut).not.toHaveClass("ui-btn-primary");
    expect(wayOut).toHaveClass("bg-transparent");
  });

  it.each([
    ["Services", "Services"],
    ["Recovery", "Billing recovery"],
    ["Social", "Social media"],
    ["Matching", "Price match"],
  ])("keeps %s accessible without an empty header row", (phoneTitle, title) => {
    const { container } = render(
      <AdminMobileTitleContext.Provider value={phoneTitle}>
        <AdminCommandHeader title={title} />
      </AdminMobileTitleContext.Provider>,
    );
    expect(screen.getByRole("heading", { level: 1, name: title })).toHaveClass("sr-only");
    expect(container.querySelector(".ui-workspace-command")).toBeNull();
  });

  it("keeps the Reports action when the phone bar supplies the title", () => {
    const onCreate = vi.fn();
    render(
      <AdminMobileTitleContext.Provider value="Reports">
        <AdminCommandHeader title="Reports" action={{ label: "New report", onClick: onCreate }} />
      </AdminMobileTitleContext.Provider>,
    );
    expect(screen.getByRole("heading", { name: "Reports" }).closest(".waves-repeat-heading")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New report" }));
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it.each([
    ["overflowSections", "More"],
    ["secondarySections", "Open"],
  ])("retains %s even without primary tabs", (prop, label) => {
    const tabs = { [prop]: [{ key: "open", label: "Open" }] };
    render(
      <AdminMobileTitleContext.Provider value="Recovery">
        <AdminCommandHeader title="Billing recovery" {...tabs} />
      </AdminMobileTitleContext.Provider>,
    );
    expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
  });

  it("shows the desktop title when there are no controls", () => {
    render(<AdminCommandHeader title="Reports" />);
    expect(screen.getByRole("heading", { name: "Reports" })).not.toHaveClass("sr-only");
  });

  it("lists permitted sections and reveals a deep link without scrolling the page", () => {
    const onChange = vi.fn();
    const onSecondary = vi.fn();
    const observers = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(sync) { observers.push(sync); }
      observe() {}
      disconnect() {}
    });
    try {
      const { unmount } = render(<AdminCommandHeader title="Staff"
        sections={[{ key: 0, label: "Overview" }, { key: 1, label: "Schedule" }]}
        overflowSections={[{ key: 2, label: "Roster" }]} activeKey={1} onSectionChange={onChange}
        secondarySections={[{ key: "a", label: "Day" }, { key: "b", label: "Week" }]}
        secondaryActiveKey="a" onSecondaryChange={onSecondary} />);
      expect(screen.queryByRole("combobox")).toBeNull();
      const navs = screen.getAllByRole("navigation");
      const width = 200;
      for (const nav of navs) {
        Object.defineProperties(nav, { scrollWidth: { value: 300 }, clientWidth: { get: () => width } });
        Object.defineProperty(nav.parentElement, "clientWidth", { get: () => width });
        nav.getBoundingClientRect = () => ({ left: 0, right: width, width });
      }
      const first = navs[0];
      screen.getByRole("button", { name: "Schedule" }).getBoundingClientRect =
        () => ({ left: 170 - first.scrollLeft, right: 265 - first.scrollLeft, width: 95 });
      act(() => observers.forEach(sync => sync()));
      expect(first.scrollLeft).toBeGreaterThanOrEqual(65);
      expect(screen.queryByRole("combobox")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Overview" }));
      expect(onChange).toHaveBeenCalledWith(0);
      fireEvent.click(screen.getByRole("button", { name: "Week" }));
      expect(onSecondary).toHaveBeenCalledWith("b");
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("scrolls both section rows to the active section and shows no section picker", () => {
    const observers = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(sync) { observers.push(sync); }
      observe() {}
      disconnect() {}
    });
    try {
      const { unmount } = render(<AdminCommandHeader title="SEO"
        sections={[{ key: "a", label: "Overview" }, { key: "b", label: "Content" }]} activeKey="b"
        secondarySections={[{ key: "x", label: "Audit" }, { key: "y", label: "Rankings" }]} secondaryActiveKey="y" />);
      const navs = screen.getAllByRole("navigation");
      for (const nav of navs) {
        Object.defineProperties(nav, { scrollWidth: { value: 300 }, clientWidth: { value: 200 } });
        Object.defineProperty(nav.parentElement, "clientWidth", { value: 200 });
        nav.getBoundingClientRect = () => ({ left: 0, right: 200, width: 200 });
      }
      const [first, second] = navs;
      screen.getByRole("button", { name: "Content" }).getBoundingClientRect =
        () => ({ left: 170 - first.scrollLeft, right: 265 - first.scrollLeft, width: 95 });
      screen.getByRole("button", { name: "Rankings" }).getBoundingClientRect =
        () => ({ left: 170 - second.scrollLeft, right: 265 - second.scrollLeft, width: 95 });
      act(() => observers.forEach(sync => sync()));
      expect(first.scrollLeft).toBeGreaterThanOrEqual(65);
      expect(second.scrollLeft).toBeGreaterThanOrEqual(65);
      expect(screen.queryByRole("combobox")).toBeNull();
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("puts the primary action first without changing handlers or readiness", () => {
    const create = vi.fn();
    const secondary = vi.fn();
    const { rerender } = render(<AdminCommandHeader title="Pipeline" actions={[
      { label: "Create estimate", variant: "secondary", onClick: secondary },
      { label: "New lead", onClick: create, disabled: true },
    ]} />);
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["New lead", "Create estimate"]);
    fireEvent.click(screen.getByRole("button", { name: "New lead" }));
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Create estimate" }));
    expect(secondary).toHaveBeenCalledOnce();
    rerender(<AdminCommandHeader title="Pipeline" action={{ label: "New lead", onClick: create }} />);
    fireEvent.click(screen.getByRole("button", { name: "New lead" }));
    expect(create).toHaveBeenCalledOnce();
  });

  it("uses the modern workspace presentation and sticky behavior by default", () => {
    const { container } = render(<AdminCommandHeader title="Services" />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Services" }),
    ).toHaveClass("text-22");
    expect(container.querySelector(".ui-workspace-command")).toBeInTheDocument();
    expect(container.querySelector(".rounded-md.border-hairline")).not.toBeInTheDocument();
    // Sticky at md+ only. Below md the header scrolls with the page: a
    // sticky header that tracked the iOS keyboard pan covered the focused
    // field on hub pages (SMS composer bug), so it must never carry a bare
    // "sticky" or a --vv-offset-top inset again.
    expect(container.firstChild).toHaveClass("ui-command-sticky", "md:sticky", "md:top-0");
    expect(container.firstChild).not.toHaveClass("sticky");
    expect(container.firstChild.className).not.toMatch(/vv-offset-top/);
    expect(container.querySelector(".border-b")).not.toBeInTheDocument();
  });

  it("supports a non-sticky second-level hub header", () => {
    const { container } = render(
      <AdminCommandHeader
        title="Protocol & Readiness"
        headingLevel={2}
        sticky={false}
      />,
    );

    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Protocol & Readiness",
      }),
    ).toHaveClass("text-16", "md:text-18");
    expect(container.firstChild).not.toHaveClass("md:sticky");
    expect(container.firstChild).not.toHaveClass("ui-command-sticky");
  });

  it("fills exactly the shell's desktop top padding above a stuck header", () => {
    // The stuck header pins below .admin-main's top padding, and scrolled
    // text showed through that strip. index.css fills it with a band while a
    // ui-command-sticky header is on the page. A smaller band leaves a strip;
    // a larger one covers the page, so it must match AdminLayoutV2's padding.
    const src = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const shell = readFileSync(resolve(src, "components/AdminLayoutV2.jsx"), "utf8");
    const css = readFileSync(resolve(src, "index.css"), "utf8");
    const padding = shell.match(/const MAIN_PADDING = \[\s*\{ top: (\d+), bottom: \d+, x: (\d+) \}/);
    expect(padding, "desktop MAIN_PADDING in AdminLayoutV2.jsx").not.toBeNull();
    const band = css.match(/@media \(min-width: 768px\) \{\s*\.admin-shell-v2 \.admin-main:has\(\.ui-command-sticky\)::before \{([^}]*)\}/);
    expect(band, "desktop band rule in index.css").not.toBeNull();
    const [, top, x] = padding;
    expect(band[1]).toContain(`top: -${top}px;`);
    expect(band[1]).toContain(`height: ${top}px;`);
    expect(band[1]).toContain(`margin: -${top}px -${x}px 0;`);
    expect(band[1]).toContain("background: var(--surface-page);");
  });

  it("uses the workspace section row by default", () => {
    const { container } = render(
      <AdminCommandHeader
        title="Schedule"
        sections={[
          { key: "calendar", label: "Calendar" },
          { key: "dispatch", label: "Auto Dispatch" },
        ]}
        activeKey="calendar"
      />,
    );

    expect(screen.getByRole("navigation", { name: "Schedule section" }))
      .toHaveClass("ui-workspace-nav");
    expect(screen.getByRole("button", { name: "Calendar" }))
      .toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Auto Dispatch" }))
      .toHaveClass("ui-workspace-nav-action");
    expect(container.querySelector(".border-b")).not.toBeInTheDocument();
  });

  it("renders hub tabs and sub-tabs as distinct workspace rows", () => {
    const { container } = render(
      <AdminCommandHeader
        title="Pricing"
        sections={[{ key: "logic", label: "Logic" }, { key: "notices", label: "Notices" }]}
        activeKey="logic"
        secondarySections={[{ key: "margins", label: "Margins" }, { key: "brackets", label: "Brackets" }]}
        secondaryActiveKey="brackets"
        secondaryAriaLabel="Pricing section"
      />,
    );

    const navs = container.querySelectorAll("nav");
    expect(navs).toHaveLength(2);
    expect(navs[1]).toHaveAttribute("aria-label", "Pricing section");
    expect(navs[1]).toHaveClass("ui-workspace-subnav");
    expect(screen.getByRole("button", { name: "Logic" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Brackets" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Margins" })).not.toHaveAttribute("aria-current");
    expect(navs[0]).toHaveClass("ui-workspace-nav");
    expect(navs[1]).toHaveClass("ui-workspace-nav");
    expect(container.querySelectorAll(".rounded-md.border-hairline")).toHaveLength(0);
  });

  it("keys page CSS on workspaceKey, so the visible title can change", () => {
    const { container } = render(
      <AdminCommandHeader title="Messages" workspaceKey="communications" sections={[{ key: "sms", label: "SMS" }]} activeKey="sms" />,
    );
    const frame = container.querySelector(".ui-workspace-command");
    expect(frame).toHaveAttribute("data-workspace-key", "communications");
    expect(frame).toHaveAttribute("data-workspace", "Messages");
    expect(screen.getByRole("heading", { name: "Messages" })).toBeInTheDocument();
  });

  it("renders overflow sections outside the scrolling nav strip so the menu is never clipped", () => {
    const onSelect = vi.fn();
    render(
      <AdminCommandHeader
        title="Communications"
        sections={[{ key: "sms", label: "SMS" }, { key: "calls", label: "Calls" }]}
        overflowSections={[{ key: "promises", label: "Promises" }, { key: "portal", label: "Portal (2)" }]}
        activeKey="portal"
        onSectionChange={onSelect}
      />,
    );

    const trigger = screen.getByRole("button", { name: "More (Portal (2))" });
    expect(trigger).toHaveAttribute("aria-current", "page");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger.closest("nav")).toBe(screen.getByRole("navigation", { name: "Communications section" }));

    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "More" });
    expect(menu.closest("nav")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Promises" }));
    expect(onSelect).toHaveBeenCalledWith("promises");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("renders main and nested section rows as text-only buttons with no picker or icons", () => {
    const DummyIcon = () => <svg data-testid="legacy-section-icon" />;
    const { container } = render(
      <AdminCommandHeader
        title="Marketing"
        sections={[
          { key: "social", label: "Social", Icon: DummyIcon },
          { key: "newsletter", label: "Newsletter", Icon: DummyIcon },
        ]}
        activeKey="social"
        secondarySections={[
          { key: "queue", label: "Queue", Icon: DummyIcon },
          { key: "history", label: "History", Icon: DummyIcon },
        ]}
        secondaryActiveKey="queue"
      />,
    );

    const navs = screen.getAllByRole("navigation");
    expect(navs).toHaveLength(2);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(container.querySelector("select")).toBeNull();

    const [mainNav, subNav] = navs;
    expect(mainNav.parentElement).toHaveClass("waves-section-row");
    expect(subNav.parentElement).toHaveClass("waves-section-row");
    expect(mainNav).toHaveClass("ui-workspace-nav");
    expect(mainNav).not.toHaveClass("ui-workspace-subnav");
    expect(subNav).toHaveClass("ui-workspace-nav", "ui-workspace-subnav");

    expect(mainNav.querySelectorAll("svg")).toHaveLength(0);
    expect(subNav.querySelectorAll("svg")).toHaveLength(0);
    expect(screen.queryByTestId("legacy-section-icon")).toBeNull();
  });
});
