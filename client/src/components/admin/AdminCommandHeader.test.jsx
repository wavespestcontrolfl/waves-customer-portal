// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AdminCommandHeader from "./AdminCommandHeader";

afterEach(cleanup);

describe("AdminCommandHeader heading hierarchy", () => {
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
    expect(container.firstChild).toHaveClass("md:sticky", "md:top-0");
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
    expect(navs[1]).toHaveClass("border-t");
    expect(screen.getByRole("button", { name: "Logic" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Brackets" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Margins" })).not.toHaveAttribute("aria-current");
    expect(navs[0]).toHaveClass("ui-workspace-nav");
    expect(navs[1]).toHaveClass("ui-workspace-nav");
    expect(container.querySelectorAll(".rounded-md.border-hairline")).toHaveLength(0);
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

});
