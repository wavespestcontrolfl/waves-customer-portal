// @vitest-environment jsdom
// Quote totals and the one row of lists, the same on a computer and a phone. Totals load only when opened.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimatesPageV2 from "./EstimatesPageV2";

// Its own feed, errors and Retry are tested in quotes/QuoteCharts.test.jsx.
vi.mock("./quotes/QuoteCharts", () => ({ EstimateResultsChart: ({ hidden }) => <div hidden={hidden}>Results chart</div>, LeadSpeedChart: () => null }));

vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));
vi.mock("../../hooks/useFeatureFlag", () => ({ useFeatureFlag: () => false }));
vi.mock("../../components/schedule/CreateAppointmentModal", () => ({ default: () => null }));
vi.mock("./WinLossSlicesCard", () => ({ default: () => <div>Win/loss card</div> }));
vi.mock("./SourcePerformanceCard", () => ({ default: () => <div>Source card</div> }));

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
const totals = () => within(screen.getByRole("region", { name: "Quote totals" }));
const openTotals = () => fireEvent.click(totals().getByRole("button", { name: "Quote totals" }));
const rowIds = (container) =>
  Array.from(container.querySelectorAll("[data-estimate-id]")).map((n) => n.getAttribute("data-estimate-id")).sort();
const funnel = (root) => ["Drafts", "Sent", "Won", "Lost"].map((label) => root.getByRole("button", { name: new RegExp(`^${label} `) }).textContent);
const cards = (root) => ["Pipeline value", "Avg ticket", "Offer acceptance", "MRR won"].map((label) => root.getAllByText(label)[0].parentElement.textContent);

it("shows the desktop's numbers on a phone, archived wins included", async () => {
  await renderList(1440);
  openTotals();
  await totals().findByText("Pipeline value");
  const desktop = [...cards(totals()), ...funnel(totals())];
  expect(desktop.join(" ")).toContain("$100 MRR added"); // 70 open + 30 archived
  cleanup();
  await renderList(390);
  openTotals();
  await totals().findByText("Pipeline value");
  expect([...cards(totals()), ...funnel(totals())]).toEqual(desktop);
  expect(totals().getByText("Win/loss card")).toBeInTheDocument();
  expect(totals().getByText("Source card")).toBeInTheDocument();
});

it.each([1440, 390])("shows the same eight lists at %ipx, which stay on screen while a list loads", async (width) => {
  await renderList(width);
  const row = () => within(screen.getByRole("group", { name: "Estimate list" })).getAllByRole("button");
  expect(row().map((b) => b.textContent)).toEqual([
    "All (4)", "Drafts (0)", "Call today (0)", "Awaiting (2)", "Reason (0)", "Won (2)", "Lost (1)", "Archived",
  ]);
  fireEvent.click(row()[6]);
  expect(screen.getByText("Loading estimates…")).toBeInTheDocument();
  expect(row()[6]).toHaveAttribute("aria-pressed", "true");
  await screen.findByText("Fixture lost-1");
  expect(screen.queryByText("Fixture sent-1")).toBeNull();
});

it.each([1440, 390])("the chart steps aside at %ipx while a search is typed", async (width) => {
  await renderList(width);
  const search = (value) => fireEvent.change(screen.getByRole("searchbox", { name: "Search estimates" }), { target: { value } });
  expect(screen.getByText("Results chart")).toBeVisible();
  search("won");
  expect(screen.getByText("Results chart")).not.toBeVisible();
  search("");
  expect(screen.getByText("Results chart")).toBeVisible();
});

it("(mobile) the highest amount comes first whatever day it was made", async () => {
  const { container } = await renderList(390);
  fireEvent.click(screen.getByRole("button", { name: "Sort: Newest" }));
  fireEvent.click(await screen.findByRole("button", { name: /high → low/ }));
  expect(container.querySelector("[data-estimate-id]")).toHaveAttribute("data-estimate-id", "won-1");
});

it.each([1440, 390])("loads the totals only when they are opened at %ipx", async (width) => {
  await renderList(width);
  expect(totals().getByRole("button", { name: "Quote totals" })).toHaveAttribute("aria-expanded", "false");
  expect(archivedWinReads).toBe(1); // the list's own load
  openTotals();
  await totals().findByText("Pipeline value");
  expect(archivedWinReads).toBe(2);
});

it("the Won tile, the Won chip and the Won list agree, archived wins included; All leaves them out", async () => {
  const { container } = await renderList(390);
  expect(rowIds(container)).toEqual(["lost-1", "sent-1", "sent-2", "won-1"]);
  expect(screen.getByRole("button", { name: "All (4)" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Won (2)" })).toBeInTheDocument();
  openTotals();
  await totals().findByText("Pipeline value");
  const wonTile = totals().getByRole("button", { name: /^Won / });
  expect(within(wonTile).getByText("2")).toBeInTheDocument();
  fireEvent.click(wonTile);
  await waitFor(() => expect(rowIds(container)).toEqual(["won-1", "won-old"]));
});

it("keeps the same totals while the phone list shows Archived", async () => {
  const { container } = await renderList(390);
  fireEvent.click(screen.getByRole("button", { name: /^Archived/ }));
  await waitFor(() => expect(rowIds(container)).toEqual(["won-old"]));
  openTotals();
  await totals().findByText("Pipeline value");
  expect(cards(totals())[0]).toContain("2 open");
});

it("(desktop) a tile outside the row is named, with a way back", async () => {
  const { container } = await renderList(1440);
  openTotals();
  await totals().findByText("Pipeline value");
  fireEvent.click(totals().getByRole("button", { name: /^Sent / }));
  await waitFor(() => expect(rowIds(container)).toEqual(["sent-1", "sent-2"]));
  expect(totals().getByText("Showing: Sent")).toBeInTheDocument();
  fireEvent.click(totals().getByRole("button", { name: "Show all" }));
  await waitFor(() => expect(rowIds(container)).toHaveLength(4));
});

it("a tile closes the totals, clears the date filter and lists exactly its quotes, named with a way back", async () => {
  const { container } = await renderList(390);
  fireEvent.click(screen.getAllByRole("button", { name: /^Date/ })[0]);
  fireEvent.click(await screen.findByRole("button", { name: "Today" }));
  await waitFor(() => expect(rowIds(container)).toEqual(["sent-1"]));
  openTotals();
  await totals().findByText("Pipeline value");
  fireEvent.click(totals().getByRole("button", { name: /^Sent / }));
  await waitFor(() => expect(rowIds(container)).toEqual(["sent-1", "sent-2"]));
  expect(totals().queryByText("Pipeline value")).toBeNull();
  expect(totals().getByText("Showing: Sent")).toBeInTheDocument();
  fireEvent.click(totals().getByRole("button", { name: "Show all" }));
  await waitFor(() => expect(rowIds(container)).toHaveLength(4));
  expect(totals().queryByText(/^Showing:/)).toBeNull();
});

it("a failed load says so and retries; a capped load says the totals may be low", async () => {
  await renderList(390);
  failTotals = true;
  openTotals();
  await totals().findByText("Could not load the quote totals.");
  expect(totals().queryByText("Pipeline value")).toBeNull();
  failTotals = false;
  truncated = true;
  fireEvent.click(totals().getByRole("button", { name: "Retry" }));
  await totals().findByText("Pipeline value");
  expect(totals().getByText(/these KPIs may undercount/)).toBeInTheDocument();
});
