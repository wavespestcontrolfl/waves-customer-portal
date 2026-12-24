// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DocumentsHeader from "./DocumentsHeader";
import { registerLeaveGuard } from "../../lib/navigation-guard";

function Address() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

function open(role) {
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "fixture", role }));
  render(<MemoryRouter initialEntries={["/admin/projects"]}><DocumentsHeader section="forms" /><Address /></MemoryRouter>);
}

const sections = () => screen.getAllByRole("button").map((button) => button.textContent);

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it.each([
  ["Lawn", "/admin/lawn-assessments?tab=field"],
  ["Prospects", "/admin/lawn-assessments?tab=funnel"],
  ["Contracts", "/admin/contracts"],
])("opens %s at its own address", (name, address) => {
  open("admin");
  fireEvent.click(screen.getByRole("button", { name }));
  expect(screen.getByRole("status")).toHaveTextContent(address);
});

it.each(["technician", "csr"])("shows a %s only Forms and Lawn", (role) => {
  open(role);
  expect(sections()).toEqual(["Forms", "Lawn"]);
});

it("stays on the page when the person keeps their unsaved edits", () => {
  const guard = vi.fn(() => false);
  const unregister = registerLeaveGuard(guard);
  try {
    open("admin");
    fireEvent.click(screen.getByRole("button", { name: "Lawn" }));
    expect(guard).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent("/admin/projects");
  } finally { unregister(); }
});
