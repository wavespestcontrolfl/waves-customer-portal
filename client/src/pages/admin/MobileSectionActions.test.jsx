// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TimeTrackingPage from "./TimeTrackingPage";
import NewsletterPage from "./NewsletterPage";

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
});

it.each([
  ["team", /Add Technician/],
  ["entries", /Add missed shift/i],
  ["documents", /Upload Document/],
  ["subscribers", /Add Subscriber/],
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
    expect(await screen.findByPlaceholderText("Document title")).toBeVisible();
    expect(screen.getAllByRole("button", { name })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Show archived" }));
    expect(screen.queryByRole("button", { name })).toBeNull();
  }
});

it("keeps the roster creation action hidden for technicians", async () => {
  localStorage.setItem("waves_admin_user", JSON.stringify({ id: "fixture", role: "technician" }));
  render(<MemoryRouter initialEntries={["/?tab=team"]}><TimeTrackingPage /></MemoryRouter>);
  expect(await screen.findByText("Technicians")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Add Technician/ })).toBeNull();
});
