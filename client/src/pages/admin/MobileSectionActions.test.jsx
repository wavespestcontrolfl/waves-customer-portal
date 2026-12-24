// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { BrowserRouter, MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TimeTrackingPage from "./TimeTrackingPage";
import NewsletterPage from "./NewsletterPage";
import AccountingPage from "./AccountingPage";

vi.mock("../../components/staffDocuments/Library", () => ({ default: () => null }));
vi.mock("../../hooks/useRenderedTabBeacon", () => ({ default: () => {} }));

beforeEach(() => {
  vi.stubGlobal("innerWidth", 390);
  localStorage.setItem("waves_admin_token", "synthetic-token");
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "fixture", role: "admin" }));
  vi.stubGlobal("fetch", vi.fn(async (url) => Response.json({
    available: String(url).endsWith("/staff-documents/availability"),
    documents: [], technicians: [], entries: [], allTechs: [], subscribers: [], sends: [], counts: {},
  })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState({}, "", "/");
});

it.each([
  ["team", /Add technician/],
  ["entries", /Add missed shift/i],
  ["documents", /^Upload$/],
  // Subscribers has two up there, Add and Import; Add is the one looked for.
  ["subscribers", /^Add$/],
])("places one mobile action before the %s navigation", async (tab, name) => {
  const newsletter = tab === "subscribers";
  render(<MemoryRouter initialEntries={["/?tab=" + tab]}>
    {newsletter ? <NewsletterPage /> : <TimeTrackingPage />}
  </MemoryRouter>);
  const nav = screen.getByRole("navigation", { name: newsletter ? "Newsletter section" : "Staff section" });
  const button = await screen.findByRole("button", { name });
  expect(button.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  if (tab === "documents") {
    fireEvent.click(button);
    expect(await screen.findByRole("textbox", { name: "Title" })).toBeVisible();
    // The open form has its own Upload; behind it the page offers one.
    const form = screen.getByRole("dialog");
    expect(screen.getAllByRole("button", { name }).filter((b) => !form.contains(b))).toHaveLength(1);
    fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "archived" } });
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
});

it("keeps the roster creation action hidden for technicians", async () => {
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "fixture", role: "technician" }));
  render(<MemoryRouter initialEntries={["/?tab=team"]}><TimeTrackingPage /></MemoryRouter>);
  expect(await screen.findByText(/No technicians found/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /Add technician/ })).toBeNull();
});

it("keeps one upload action for an empty library on a phone and on a desktop", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ available: false, documents: [], technicians: [] })));
  render(<MemoryRouter initialEntries={["/?tab=documents"]}><TimeTrackingPage /></MemoryRouter>);
  expect(await screen.findByText("No documents yet")).toBeVisible();
  expect(screen.getAllByRole("button", { name: /^Upload$/ })).toHaveLength(1);
  vi.stubGlobal("innerWidth", 1280);
  fireEvent(window, new Event("resize"));
  expect(await screen.findByRole("button", { name: "Upload" })).toBeVisible();
  expect(screen.getAllByRole("button", { name: /^Upload$/ })).toHaveLength(1);
});

it("moves only the active ledger action above the tabs on phones", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    enabled: true, accounts: [], entries: [], vendors: [], periods: [],
  })));
  window.history.replaceState({}, "", "/admin/accounting?tab=coa");
  render(<BrowserRouter><AccountingPage /></BrowserRouter>);
  const nav = await screen.findByRole("navigation", { name: "Ledger sections" });
  for (const [tab, name] of [
    ["Accounts", /New account/],
    ["Journal", /New entry/],
    ["Close", /Add vendor/],
  ]) {
    fireEvent.click(screen.getByRole("button", { name: tab }));
    const button = await screen.findByRole("button", { name });
    expect(button.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /New account|New entry|Add vendor/ })).toHaveLength(1);
  }
  vi.stubGlobal("innerWidth", 1280);
  fireEvent(window, new Event("resize"));
  const inline = await screen.findByRole("button", { name: /Add vendor/ });
  expect(nav.compareDocumentPosition(inline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("clears both journal dates without clearing the mobile search", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: true, accounts: [], entries: [] })));
  window.history.replaceState({}, "", "/admin/accounting?tab=journal");
  render(<BrowserRouter><AccountingPage /></BrowserRouter>);
  const search = await screen.findByRole("searchbox", { name: "Search journal entries" });
  expect(search).not.toHaveAttribute("placeholder");
  fireEvent.change(search, { target: { value: "fixture" } });
  const toggle = screen.getByRole("button", { name: /^Filters/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  fireEvent.change(screen.getByLabelText("Journal from date"), { target: { value: "2026-01-01" } });
  fireEvent.change(screen.getByLabelText("Journal to date"), { target: { value: "2026-01-31" } });
  expect(toggle).toHaveTextContent("2");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(search).toHaveValue("fixture");
  const url = fetch.mock.calls.map(([path]) => path).filter(path => path.includes("journal-entries")).at(-1);
  const params = new URL(url, window.location.origin).searchParams;
  expect(params.get("search")).toBe("fixture");
  expect(params.has("from") || params.has("to")).toBe(false);
});
