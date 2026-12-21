// @vitest-environment jsdom
import React, { useState } from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdminMobileActionSlot,
  MobileActionScope,
  MobileCreateAction,
  SectionCreateButton,
} from "./AdminMobileActionSlot";

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock("../../hooks/useIsMobile", () => ({ default: () => viewport.mobile }));

afterEach(() => {
  viewport.mobile = true;
  cleanup();
});

describe("AdminMobileActionSlot", () => {
  it("portals MobileCreateAction above tabs on phones, strips leading +, and suppresses hideOnMobile duplicates", () => {
    const onCreate = vi.fn();
    render(
      <MobileActionScope>
        <nav aria-label="Contracts section">
          <button type="button">Templates</button>
          <button type="button">Requests</button>
        </nav>
        <MobileCreateAction onClick={onCreate}>+ New Contract</MobileCreateAction>
        <MobileCreateAction hideOnMobile onClick={onCreate}>Duplicate Create</MobileCreateAction>
      </MobileActionScope>,
    );

    const nav = screen.getByRole("navigation", { name: "Contracts section" });
    const create = screen.getByRole("button", { name: "New Contract" });
    expect(create).toHaveClass("ui-btn-primary", "w-full");
    expect(create.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Duplicate Create" })).toBeNull();

    fireEvent.click(create);
    expect(onCreate).toHaveBeenCalledOnce();
  });

  it("keeps MobileCreateAction inline after tabs on desktop and honors disabled on mobile", () => {
    viewport.mobile = false;
    const onCreate = vi.fn();
    const { rerender } = render(
      <MobileActionScope>
        <nav aria-label="Contracts section">
          <button type="button">Templates</button>
        </nav>
        <MobileCreateAction onClick={onCreate} disabled>+ New Contract</MobileCreateAction>
      </MobileActionScope>,
    );

    const nav = screen.getByRole("navigation", { name: "Contracts section" });
    const inline = screen.getByRole("button", { name: "+ New Contract" });
    expect(nav.compareDocumentPosition(inline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(inline).toBeDisabled();

    viewport.mobile = true;
    rerender(
      <MobileActionScope>
        <nav aria-label="Contracts section">
          <button type="button">Templates</button>
        </nav>
        <MobileCreateAction onClick={onCreate} disabled>+ New Contract</MobileCreateAction>
      </MobileActionScope>,
    );
    const mobileButton = screen.getByRole("button", { name: "New Contract" });
    expect(mobileButton).toBeDisabled();
    fireEvent.click(mobileButton);
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("portals SectionCreateButton into an explicit slot before tabs on phones and renders inline on desktop", () => {
    const onCreate = vi.fn();
    function Host() {
      const [slot, setSlot] = useState(null);
      return (
        <>
          <AdminMobileActionSlot slotRef={setSlot} />
          <nav aria-label="Newsletter section">
            <button type="button">Subscribers</button>
          </nav>
          <SectionCreateButton target={slot} onClick={onCreate}>Add Subscriber</SectionCreateButton>
        </>
      );
    }

    const { unmount } = render(<Host />);
    const nav = screen.getByRole("navigation", { name: "Newsletter section" });
    const mobileCreate = screen.getByRole("button", { name: "Add Subscriber" });
    expect(mobileCreate.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(mobileCreate);
    expect(onCreate).toHaveBeenCalledOnce();
    unmount();

    viewport.mobile = false;
    render(<Host />);
    const desktopNav = screen.getByRole("navigation", { name: "Newsletter section" });
    const desktopCreate = screen.getByRole("button", { name: "Add Subscriber" });
    expect(desktopNav.compareDocumentPosition(desktopCreate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
