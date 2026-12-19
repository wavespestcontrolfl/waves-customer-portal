// @vitest-environment jsdom
// The call bridge is owner-only (technician allow-list, 2026-10-02): the
// customer action bar drops its Call action for a technician login.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { CustomerActionBar } from "./StickyActionBar";

afterEach(cleanup);

const customer = { id: "fixture-1", firstName: "Avery", lastName: "Sample", phone: "+15555550102" };

function renderBar(role, props = {}) {
  render(
    <MemoryRouter initialEntries={["/admin"]}>
      <Routes>
        <Route path="/admin" element={<Outlet context={{ user: { role } }} />}>
          <Route index element={<CustomerActionBar customer={customer} {...props} />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("CustomerActionBar call action", () => {
  it("is offered to an admin", () => {
    renderBar("admin");
    expect(screen.getByRole("button", { name: /Call/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Text/ })).toBeInTheDocument();
  });

  it("is not offered to a technician, who keeps Text", () => {
    renderBar("technician");
    expect(screen.queryByRole("button", { name: /Call/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Text/ })).toBeInTheDocument();
  });
});

describe("CustomerActionBar office pages", () => {
  it("offers an admin Estimate, Book and Invoice", () => {
    renderBar("admin");
    for (const name of [/Estimate/, /Book/, /Invoice/]) expect(screen.getByRole("link", { name })).toBeInTheDocument();
  });

  it("offers a technician no Estimate, Book or Invoice, which lead nowhere", () => {
    renderBar("technician");
    for (const name of [/Estimate/, /Book/, /Invoice/]) expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
  });
});

describe("CustomerActionBar Text link", () => {
  it("names the customer for a technician, so the composer can send", () => {
    renderBar("technician");
    const href = screen.getByRole("link", { name: /Text/ }).getAttribute("href");
    expect(href).toContain("customerId=fixture-1");
    expect(href).toContain("thread=fixture-1");
  });

  it("is unchanged for an admin", () => {
    renderBar("admin");
    expect(screen.getByRole("link", { name: /Text/ }).getAttribute("href")).toBe("/admin/communications?phone=%2B15555550102&action=sms");
  });
});

describe("StickyActionBar layout and native-element reset", () => {
  it("anchors standalone bar to viewport bottom with safe-area padding so content cannot peek below", () => {
    renderBar("admin", { standalone: true });
    const toolbar = screen.getByRole("toolbar", { name: "Actions" });
    expect(toolbar.style.bottom).toBe("var(--keyboard-inset, 0px)");
    expect(toolbar.style.paddingBottom).toBe("max(0px, calc(env(safe-area-inset-bottom, 0px) - var(--keyboard-inset, 0px)))");
    expect(toolbar).toHaveClass("bg-white", "border-0", "border-t", "border-solid");
  });

  it("keeps the 56px bottom offset and no extra safe-area pad when non-standalone", () => {
    renderBar("admin");
    const toolbar = screen.getByRole("toolbar", { name: "Actions" });
    expect(toolbar.style.bottom).toBe("calc(56px + env(safe-area-inset-bottom, 0px) + var(--keyboard-inset, 0px))");
    expect(toolbar.style.paddingBottom).toBe("");
  });

  it("strips browser link underlines and native button fills across all action items", () => {
    renderBar("admin", { standalone: true });
    const callBtn = screen.getByRole("button", { name: /Call/ });
    expect(callBtn).toHaveClass("no-underline", "appearance-none", "bg-transparent");
    for (const name of [/Text/, /Estimate/, /Invoice/]) {
      expect(screen.getByRole("link", { name })).toHaveClass("no-underline", "appearance-none", "bg-transparent");
    }
    const bookLink = screen.getByRole("link", { name: /Book/ });
    expect(bookLink).toHaveClass("no-underline", "appearance-none", "ui-btn-primary");
    expect(screen.getByRole("toolbar", { name: "Actions" })).toHaveClass("admin-sticky-action-bar");
  });
});
