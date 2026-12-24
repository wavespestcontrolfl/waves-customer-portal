// @vitest-environment jsdom
// The lists typed in the search box and the rows the Open chart is given, the same on a computer and a phone.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimatesPageV2 from "./EstimatesPageV2";

// Its own feed, errors and Retry are tested in quotes/QuoteCharts.test.jsx.
vi.mock("./quotes/QuoteCharts", () => ({ 
  LeadCharts: () => null,
  EstimateCharts: ({ hidden, estimates, error, truncated, onList }) => (
    <div hidden={hidden}>
      Results chart
      <output>{error ? "failed" : JSON.stringify({ rows: estimates?.map((e) => e.id).sort(), truncated })}</output>
      <button type="button" onClick={() => onList("won")}>Open won</button>
    </div>
  ),
 }));

vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));
vi.mock("../../hooks/useFeatureFlag", () => ({ useFeatureFlag: () => false }));
vi.mock("../../components/schedule/CreateAppointmentModal", () => ({ default: () => null }));

const DAY = 86400000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const quote = (id, status, createdDaysAgo, extra = {}) => ({
  id, status, token: `token-${id}`, customerName: `Fixture ${id}`, address: "1 Fixture Avenue",
  monthlyTotal: 50, createdAt: ago(createdDaysAgo), sentAt: ago(createdDaysAgo), serviceLines: [], ...extra,
});
const OPEN_ROWS = [
  quote("sent-1", "sent", 0),
  quote("sent-2", "sent", 40),
  quote("won-1", "accepted", 5, { monthlyTotal: 70, acceptedAt: ago(4) }),
  quote("lost-1", "declined", 45, { declinedAt: ago(40) }),
];
const ARCHIVED_WIN = quote("won-old", "accepted", 200, { monthlyTotal: 30, acceptedAt: ago(190), archivedAt: ago(100) });

let archivedWinReads;
let failTotals;
let truncated;
beforeEach(() => {
  archivedWinReads = 0;
  failTotals = false;
  truncated = false;
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const { pathname, searchParams } = new URL(String(url), "http://fixture.invalid");
    let body = {};
    let ok = true;
    if (pathname === "/api/admin/estimates") {
      if (searchParams.get("selectedQuote")) {
        body = { estimates: [ARCHIVED_WIN] };
      } else if (searchParams.get("archived") === "only") {
        if (searchParams.get("status") === "accepted") {
          archivedWinReads += 1;
          ok = !failTotals;
        }
        body = ok ? { estimates: [ARCHIVED_WIN] } : { error: "down" };
      } else {
        body = { estimates: searchParams.get("sentOnly") ? OPEN_ROWS : [], truncated };
      }
    }
    return { ok, status: ok ? 200 : 500, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } };
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("a linked archived quote still opens on its own", async () => {
  const { container } = render(
    <MemoryRouter initialEntries={["/admin/pipeline?tab=estimates&selectedQuote=won-old"]}><EstimatesPageV2 /></MemoryRouter>,
  );
  await waitFor(() => expect(rowIds(container)).toEqual(["won-old"]));
  expect(archivedWinReads).toBe(0);
});

async function renderList(width) {
  window.innerWidth = width;
  const view = render(
    <MemoryRouter initialEntries={["/admin/pipeline?tab=estimates"]}><EstimatesPageV2 /></MemoryRouter>,
  );
  await screen.findByText("Fixture sent-1");
  return view;
}
const box = () => screen.getByRole("searchbox", { name: "Search estimates" });
const type = (value) => fireEvent.change(box(), { target: { value } });
const rowIds = (container) =>
  Array.from(container.querySelectorAll("[data-estimate-id]")).map((n) => n.getAttribute("data-estimate-id")).sort();
const chartRows = () => document.querySelector("output").textContent;

it.each([1440, 390])("finds a list, a period and an order by typing at %ipx, with no row of buttons", async (width) => {
  const { container } = await renderList(width);
  expect(screen.queryByRole("group", { name: "Estimate list" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^(All|Drafts|Awaiting|Won|Lost|Archived|Date|Sort)\b/ })).toBeNull();
  const inOrder = () => Array.from(container.querySelectorAll("[data-estimate-id]")).map((n) => n.getAttribute("data-estimate-id"));
  expect(screen.getByText("Results chart")).toBeVisible();
  type("lost");
  expect(screen.getByText("Results chart")).not.toBeVisible();
  expect(rowIds(container)).toEqual(["lost-1"]);
  type("awaiting");
  expect(rowIds(container)).toEqual(["sent-1", "sent-2"]);
  type("sent today");
  expect(rowIds(container)).toEqual(["sent-1"]);
  type("oldest");
  expect(inOrder()).toEqual(["lost-1", "sent-2", "won-1", "sent-1"]);
  type("highest");
  expect(inOrder()[0]).toBe("won-1");
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(inOrder()).toEqual(["sent-1", "won-1", "sent-2", "lost-1"]);
  expect(box()).toHaveValue("");
  expect(screen.getByText("Results chart")).toBeVisible();
});

it.each([1440, 390])("gives the chart the list's rows, archived wins included, and a row types its list at %ipx", async (width) => {
  const { container } = await renderList(width);
  expect(JSON.parse(chartRows())).toEqual({ rows: ["lost-1", "sent-1", "sent-2", "won-1", "won-old"], truncated: false });
  expect(archivedWinReads).toBe(1); // the chart reads nothing of its own
  fireEvent.click(screen.getByRole("button", { name: "Open won" }));
  await waitFor(() => expect(rowIds(container)).toEqual(["won-1", "won-old"]));
  expect(box()).toHaveValue("Won");
  expect(screen.getByText("Results chart")).not.toBeVisible();
});

it.each([1440, 390])("says so when the list could not be read, never zero, at %ipx", async (width) => {
  failTotals = true;
  window.innerWidth = width;
  render(<MemoryRouter initialEntries={["/admin/pipeline?tab=estimates"]}><EstimatesPageV2 /></MemoryRouter>);
  await waitFor(() => expect(chartRows()).toBe("failed"));
});
