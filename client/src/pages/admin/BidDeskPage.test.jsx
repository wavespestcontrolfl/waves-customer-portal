import { within } from '@testing-library/react';
// @vitest-environment jsdom
import React from "react";
import { IDBFactory } from "fake-indexeddb";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch }));

import BidDeskPage from "./BidDeskPage";

const reply = (body, { ok = true, status = 200 } = {}) => Promise.resolve({ ok, status, json: async () => body });

const bid = (over = {}) => ({
  id: "b1", source: "buildingconnected", status: "new", historical: false, project_title: "Sample Ridge Residences",
  gc_or_agency: "Fixture Build Co", buyer_name: "Pat Sample", buyer_email: "pat.sample@fixture-gc.example", location: "100 Fixture Way",
  due_at: "2026-10-21T03:59:00.000Z", due_source_line: "Bid Due: October 20, 2026", due_confirmed: false, needs_date_confirmation: false,
  job_walk_at: null, decision_note: null, days_left: 19, email_count: 1, first_subject: "Invite", updated_at: "2026-10-02T12:00:00.000Z", ...over,
});
const LIST = [
  bid(),
  bid({ id: "b2", project_title: null, gc_or_agency: null, buyer_name: null, buyer_email: null, first_subject: "RFP: Grounds pest control", first_from_name: "Sample HOA", source: "email_subject", due_at: null, due_source_line: null, days_left: null }),
  bid({ id: "b3", status: "no_bid", project_title: "Decided Plaza" }),
  bid({ id: "b4", historical: true, project_title: "Earlier Mall" }),
];

function route(handlers) {
  adminFetch.mockImplementation((path, options = {}) => {
    const key = `${options.method || "GET"} ${path}`;
    const handler = handlers[key];
    if (!handler) return reply({ error: `unexpected ${key}` }, { ok: false, status: 500 });
    return handler(options);
  });
}
const VERIFIED_USER = { id: "bid-desk-admin", role: "admin" };
const renderPage = (url = "/") => render(
  <MemoryRouter initialEntries={[url]}>
    <Routes>
      <Route element={<Outlet context={{ user: VERIFIED_USER }} />}>
        <Route path="*" element={<BidDeskPage />} />
      </Route>
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  adminFetch.mockReset();
  localStorage.clear();
  vi.stubGlobal("indexedDB", new IDBFactory());
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("lists open bids with the date, an Unconfirmed chip and the line it was read from", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }) });
  renderPage();
  expect(await screen.findByText("Sample Ridge Residences")).toBeInTheDocument();
  expect(screen.getByText("RFP: Grounds pest control")).toBeInTheDocument(); // no template title: the email's own subject
  expect(screen.getByText("Sample HOA")).toBeInTheDocument();
  expect(screen.queryByText("Decided Plaza")).toBeNull();
  expect(screen.getAllByText("Unconfirmed").length).toBeGreaterThan(0);
  expect(screen.getAllByTitle("Read from: Bid Due: October 20, 2026").length).toBeGreaterThan(0);
  expect(screen.getByText("Not set")).toBeInTheDocument();
  expect(screen.getAllByText("19 days").length).toBeGreaterThan(0);
  expect(screen.getByText("Earlier")).toBeInTheDocument();
});

it("keeps legacy status and earlier-mail filters with tableControls=0", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }) });
  renderPage("/?tableControls=0");
  await screen.findByText("Sample Ridge Residences");
  fireEvent.click(screen.getByRole("button", { name: "Hide earlier mail" }));
  expect(screen.queryByText("Earlier Mall")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Decided" }));
  expect(screen.getByText("Decided Plaza")).toBeInTheDocument();
  expect(screen.queryByText("Sample Ridge Residences")).toBeNull();
});

it("enables shared controls by default and preserves them while opening a bid", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }) });
  const legacy = renderPage("/?tableControls=0");
  await screen.findByText("Sample Ridge Residences");
  expect(screen.queryByRole("searchbox", { name: "Bid Desk search" })).toBeNull();
  expect(screen.queryByLabelText("Bid Desk rows per page")).toBeNull();
  legacy.unmount();

  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: bid(), emails: [] }),
  });
  renderPage("/?savedViews=1");
  expect(await screen.findByRole("searchbox", { name: "Bid Desk search" })).toBeInTheDocument();
  expect(screen.getByLabelText("Status")).toHaveValue("open");
  expect(screen.getByLabelText("Earlier mail")).toHaveValue("show");
  expect(screen.getByLabelText("Sort")).toHaveValue("workflow");
  expect(screen.getByLabelText("Bid Desk rows per page")).toHaveValue("100");

  fireEvent.change(screen.getByRole("searchbox", { name: "Bid Desk search" }), { target: { value: "Sample Ridge" } });
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
  fireEvent.change(screen.getByLabelText("Earlier mail"), { target: { value: "hide" } });
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "due" } });
  fireEvent.change(screen.getByLabelText("Bid Desk rows per page"), { target: { value: "25" } });

  fireEvent.click(screen.getByRole("button", { name: "Open Sample Ridge Residences" }));
  expect(await screen.findByLabelText("Due date (Eastern time)")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByLabelText("Due date (Eastern time)")).toBeNull());
  expect(screen.getByRole("searchbox", { name: "Bid Desk search" })).toHaveValue("Sample Ridge");
  expect(screen.getByLabelText("Status")).toHaveValue("all");
  expect(screen.getByLabelText("Earlier mail")).toHaveValue("hide");
  expect(screen.getByLabelText("Sort")).toHaveValue("due");
  expect(screen.getByLabelText("Bid Desk rows per page")).toHaveValue("25");
});

it("shows saved views only for the explicit opt-in with enhanced controls active", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }) });
  const defaultView = renderPage();
  await screen.findByText("Sample Ridge Residences");
  expect(screen.queryByRole("button", { name: "Bid Desk saved views" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
  defaultView.unmount();

  const remountedDefault = renderPage();
  await screen.findByText("Sample Ridge Residences");
  expect(screen.getByLabelText("Status")).toHaveValue("open");
  remountedDefault.unmount();

  const legacyView = renderPage("/?savedViews=1&tableControls=0");
  await screen.findByText("Sample Ridge Residences");
  expect(screen.queryByRole("button", { name: "Bid Desk saved views" })).toBeNull();
  legacyView.unmount();

  renderPage("/?savedViews=1");
  await screen.findByText("Sample Ridge Residences");
  expect(screen.getByRole("button", { name: "Bid Desk saved views" })).toBeInTheDocument();
});

it("searches the known loaded bid text and applies the preview filters", async () => {
  const searchable = bid({
    id: "searchable", project_title: "Harbor Library", gc_or_agency: "Coastal Builders", source: "sam_gov",
    solicitation_number: "SOL-7788", location: "Sarasota Civic Campus",
  });
  route({ "GET /admin/bid-desk/": () => reply({ bids: [searchable, ...LIST] }) });
  renderPage("/?tableControls=1");
  const search = await screen.findByRole("searchbox", { name: "Bid Desk search" });
  for (const query of ["harbor library", "coastal builders", "pat sample", "sam.gov", "sol-7788", "sarasota civic"]) {
    fireEvent.change(search, { target: { value: query } });
    expect(screen.getByText("Harbor Library")).toBeInTheDocument();
  }

  fireEvent.change(search, { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("Earlier mail"), { target: { value: "hide" } });
  expect(screen.queryByText("Earlier Mall")).toBeNull();
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "decided" } });
  expect(screen.getByText("Decided Plaza")).toBeInTheDocument();
  expect(screen.queryByText("Sample Ridge Residences")).toBeNull();
});

it("sorts the loaded bids while keeping unknown due dates last", async () => {
  const sortable = [
    bid({ id: "z", project_title: "Zulu Project", gc_or_agency: "Able Buyer", due_at: null }),
    bid({ id: "a", project_title: "Alpha Project", gc_or_agency: "Zulu Buyer", due_at: "2026-12-20T12:00:00.000Z" }),
    bid({ id: "b", project_title: "Beta Project", gc_or_agency: "Middle Buyer", due_at: "2026-11-10T12:00:00.000Z" }),
  ];
  route({ "GET /admin/bid-desk/": () => reply({ bids: sortable }) });
  renderPage("/?tableControls=1");
  await screen.findByText("Zulu Project");
  const rowOrder = () => screen.getAllByRole("button", { name: /^Open / }).map((button) => button.textContent);
  expect(rowOrder()).toEqual(["Zulu Project", "Alpha Project", "Beta Project"]);

  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "due" } });
  expect(rowOrder()).toEqual(["Beta Project", "Alpha Project", "Zulu Project"]);
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "project" } });
  expect(rowOrder()).toEqual(["Alpha Project", "Beta Project", "Zulu Project"]);
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "buyer" } });
  expect(rowOrder()).toEqual(["Zulu Project", "Beta Project", "Alpha Project"]);
});

it("resets paging when search or page size changes", async () => {
  const many = Array.from({ length: 101 }, (_, index) => bid({
    id: `p${index + 1}`,
    project_title: `Project ${String(index + 1).padStart(3, "0")}`,
  }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: many }) });
  renderPage("/?tableControls=1");
  await screen.findByText("Project 001");
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
  expect(screen.getByText("Project 101")).toBeInTheDocument();

  fireEvent.change(screen.getByRole("searchbox", { name: "Bid Desk search" }), { target: { value: "Project 101" } });
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  expect(screen.getByText("Project 101")).toBeInTheDocument();

  fireEvent.change(screen.getByRole("searchbox", { name: "Bid Desk search" }), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "project" } });
  expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
  expect(screen.getByText("Project 001")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
  expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  fireEvent.change(screen.getByLabelText("Bid Desk rows per page"), { target: { value: "500" } });
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  expect(screen.getByText("Project 001")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
  expect(screen.getByLabelText("Status")).toHaveValue("open");
  expect(screen.getByLabelText("Sort")).toHaveValue("project");
  expect(screen.getByLabelText("Bid Desk rows per page")).toHaveValue("500");
});

it("keeps a restored page through initial loading, then clamps it after the loaded set shrinks", async () => {
  const many = Array.from({ length: 101 }, (_, index) => bid({ id: `p${index + 1}`, project_title: `Project ${String(index + 1).padStart(3, "0")}` }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: many }) });
  const first = renderPage("/?savedViews=1");
  await screen.findByText("Project 001");
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
  await waitFor(() => expect(localStorage.length).toBeGreaterThan(0));
  first.unmount();

  let resolveInitialLoad;
  let listLoads = 0;
  route({
    "GET /admin/bid-desk/": () => {
      listLoads += 1;
      if (listLoads === 1) return new Promise((resolve) => { resolveInitialLoad = resolve; });
      return reply({ bids: [many[0]] });
    },
    "POST /admin/bid-desk/from-email": () => reply({ created: false, bid_id: "p1" }),
    "GET /admin/bid-desk/p1": () => reply({ bid: many[0], emails: [] }),
  });
  renderPage("/?savedViews=1");
  expect(await screen.findByText("Loading bids…")).toBeInTheDocument();
  await act(async () => {
    resolveInitialLoad({ ok: true, status: 200, json: async () => ({ bids: many }) });
  });
  expect(await screen.findByText("Page 2 of 2")).toBeInTheDocument();
  expect(screen.getByText("Project 101")).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Email link"), { target: { value: "mail-1" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(listLoads).toBe(2));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Next page" })).toBeNull());
  // The added bid opens its detail, which says Loading… until its reply lands.
  expect((await screen.findAllByText("Project 001")).length).toBeGreaterThan(0);
});

it("keeps the project action column and lets the other columns be hidden", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }) });
  renderPage("/?tableControls=1");
  await screen.findByText("Sample Ridge Residences");
  const table = screen.getByRole("table");
  expect(table).toHaveClass("min-[1101px]:min-w-[var(--bid-desk-table-min-width)]");
  expect(table.style.getPropertyValue("--bid-desk-table-min-width")).toBe("1100px");
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  expect(screen.getByLabelText("Project / action")).toBeChecked();
  expect(screen.getByLabelText("Project / action")).toBeDisabled();
  fireEvent.click(screen.getByLabelText("Buyer"));
  fireEvent.click(screen.getByLabelText("Due"));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));

  expect(screen.getByRole("columnheader", { name: "Project" })).toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "Buyer" })).toBeNull();
  expect(screen.queryByRole("columnheader", { name: "Due" })).toBeNull();
  expect(screen.getByRole("columnheader", { name: "Source" })).toBeInTheDocument();
  expect(screen.queryByText("Fixture Build Co")).toBeNull();
  expect(screen.getAllByRole("button", { name: /^Open / })).not.toHaveLength(0);
  expect(table.style.getPropertyValue("--bid-desk-table-min-width")).toBe("730px");
});

it("round-trips current table settings for the verified user", async () => {
  const many = Array.from({ length: 61 }, (_, index) => bid({
    id: `saved-${index + 1}`,
    project_title: `Saved Project ${String(index + 1).padStart(3, "0")}`,
  }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: many }) });
  const first = renderPage("/?savedViews=1");
  await screen.findByText("Saved Project 001");
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
  fireEvent.change(screen.getByLabelText("Earlier mail"), { target: { value: "hide" } });
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "project" } });
  fireEvent.change(screen.getByLabelText("Bid Desk rows per page"), { target: { value: "25" } });
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  fireEvent.click(screen.getByLabelText("Buyer"));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
  await waitFor(() => expect(localStorage.length).toBeGreaterThan(0));
  first.unmount();

  renderPage("/?savedViews=1");
  expect(await screen.findByText("Page 2 of 3")).toBeInTheDocument();
  expect(screen.getByLabelText("Status")).toHaveValue("all");
  expect(screen.getByLabelText("Earlier mail")).toHaveValue("hide");
  expect(screen.getByLabelText("Sort")).toHaveValue("project");
  expect(screen.getByLabelText("Bid Desk rows per page")).toHaveValue("25");
  expect(screen.getByRole("columnheader", { name: "Project" })).toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "Buyer" })).toBeNull();
});

it("sanitizes restored columns and always restores the required project action", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }) });
  const first = renderPage("/?savedViews=1");
  await screen.findByText("Sample Ridge Residences");
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
  await waitFor(() => expect(localStorage.length).toBe(1));
  const storageKey = localStorage.key(0);
  const record = JSON.parse(localStorage.getItem(storageKey));
  record.current.visibleColumns = ["buyer", "unknown", "buyer"];
  localStorage.setItem(storageKey, JSON.stringify(record));
  first.unmount();

  renderPage("/?savedViews=1");
  await screen.findByText("Sample Ridge Residences");
  expect(screen.getByRole("columnheader", { name: "Project" })).toBeInTheDocument();
  expect(screen.getByRole("columnheader", { name: "Buyer" })).toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "Source" })).toBeNull();
  expect(screen.getByRole("table").style.getPropertyValue("--bid-desk-table-min-width")).toBe("410px");
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  expect(screen.getByLabelText("Project / action")).toBeChecked();
  expect(screen.getByLabelText("Project / action")).toBeDisabled();
});

it("saves and applies a named Bid Desk view through the shared control", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }) });
  renderPage("/?savedViews=1");
  await screen.findByText("Sample Ridge Residences");
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
  fireEvent.change(screen.getByLabelText("Earlier mail"), { target: { value: "hide" } });
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "due" } });
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  fireEvent.click(screen.getByLabelText("Buyer"));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));

  fireEvent.click(screen.getByRole("button", { name: "Bid Desk saved views" }));
  await waitFor(() => expect(screen.getByLabelText("View name")).toBeEnabled());
  fireEvent.change(screen.getByLabelText("View name"), { target: { value: "Due without buyer" } });
  fireEvent.click(screen.getByRole("button", { name: "Save current view" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Bid Desk saved views" })).toBeNull());

  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "open" } });
  fireEvent.change(screen.getByLabelText("Earlier mail"), { target: { value: "show" } });
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "workflow" } });
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  fireEvent.click(screen.getByRole("button", { name: "Show all" }));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));

  fireEvent.click(screen.getByRole("button", { name: "Bid Desk saved views" }));
  const savedView = await screen.findByRole("option", { name: "Due without buyer" });
  fireEvent.change(screen.getByLabelText("Bid Desk saved view"), { target: { value: savedView.value } });
  fireEvent.click(screen.getByRole("button", { name: "Use view" }));

  await waitFor(() => expect(screen.getByLabelText("Status")).toHaveValue("all"));
  expect(screen.getByLabelText("Earlier mail")).toHaveValue("hide");
  expect(screen.getByLabelText("Sort")).toHaveValue("due");
  expect(screen.getByRole("columnheader", { name: "Project" })).toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "Buyer" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
});

it("warns that the capped response contains only the first 500 loaded bids", async () => {
  const capped = Array.from({ length: 500 }, (_, index) => bid({ id: `c${index}`, project_title: `Capped ${index}` }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: capped }) });
  renderPage("/?tableControls=1");
  expect(await screen.findByText("Only the first 500 bids are loaded. Search and filters apply to this set.")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("1–100 of 500 loaded bids");
});

it("says so when the gate is off", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ error: "Not found" }, { ok: false, status: 404 }) });
  renderPage();
  expect(await screen.findByText("Bid Desk is not turned on yet.")).toBeInTheDocument();
  expect(screen.queryByLabelText("Email link")).toBeNull();
});

it("opens a bid from the link in its bell, shows its emails and saves a typed date as confirmed", async () => {
  const detail = { bid: bid({ needs_date_confirmation: true }), emails: [
    { email_id: "e1", kind: "invite", received_at: "2026-09-20T14:00:00.000Z", subject: "Invite", from_name: "BC", from_address: "i@x.test" },
    { email_id: "e2", kind: "addendum", received_at: "2026-09-25T14:00:00.000Z", subject: "Addendum 1", from_name: "BC", from_address: "i@x.test" },
  ] };
  const patch = vi.fn((options) => reply({ ok: true, bid: bid({ due_at: "2026-10-28T18:00:00.000Z", due_confirmed: true }) }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }), "GET /admin/bid-desk/b1": () => reply(detail), "PATCH /admin/bid-desk/b1": patch });
  renderPage("/?bid=b1");
  expect(await screen.findByText(/A later email may have changed the date/)).toBeInTheDocument();
  expect(screen.getByText("Addendum")).toBeInTheDocument();
  const open = screen.getAllByRole("link", { name: "Open email" });
  expect(open[1]).toHaveAttribute("href", "/admin/communications?id=e2#tab=email");

  fireEvent.change(screen.getByLabelText("Due date (Eastern time)"), { target: { value: "2026-10-28T14:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save date" }));
  await waitFor(() => expect(patch).toHaveBeenCalled());
  expect(patch.mock.calls[0][0].body).toEqual({ due_at: "2026-10-28T14:00", expected_updated_at: "2026-10-02T12:00:00.000Z" });
  expect(await screen.findByText("Due date saved and confirmed")).toBeInTheDocument();
});

it("confirms a date as read and saves a decision with a note", async () => {
  const detail = { bid: bid(), emails: [] };
  const patch = vi.fn()
    .mockImplementationOnce(() => reply({ ok: true, bid: bid({ due_confirmed: true }) }))
    .mockImplementationOnce(() => reply({ ok: true, bid: bid({ due_confirmed: true, status: "no_bid", decision_note: "Out of area" }) }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }), "GET /admin/bid-desk/b1": () => reply(detail), "PATCH /admin/bid-desk/b1": patch });
  renderPage("/?bid=b1");
  fireEvent.click(await screen.findByRole("button", { name: "Confirm date" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  expect(patch.mock.calls[0][0].body).toEqual({ confirm_due: true, expected_updated_at: detail.bid.updated_at });
  fireEvent.change(screen.getByLabelText("Decision"), { target: { value: "no_bid" } });
  fireEvent.change(screen.getByLabelText("Note"), { target: { value: "Out of area" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch.mock.calls[1][0].body).toEqual({ status: "no_bid", decision_note: "Out of area", expected_updated_at: detail.bid.updated_at });
});

it("saving a decision keeps a due date the operator typed but has not saved", async () => {
  const patch = vi.fn(() => reply({ ok: true, bid: bid({ status: "bid" }) }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }), "GET /admin/bid-desk/b1": () => reply({ bid: bid(), emails: [] }), "PATCH /admin/bid-desk/b1": patch });
  renderPage("/?bid=b1");
  const due = await screen.findByLabelText("Due date (Eastern time)");
  fireEvent.change(due, { target: { value: "2026-10-30T09:00" } });
  fireEvent.change(screen.getByLabelText("Decision"), { target: { value: "bid" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByLabelText("Due date (Eastern time)")).toHaveValue("2026-10-30T09:00"));
});

it("a date typed before a decision save is saved against the version it was typed on", async () => {
  const patch = vi.fn()
    .mockImplementationOnce(() => reply({ ok: true, bid: bid({ status: "bid", updated_at: "2026-10-02T13:00:00.000Z" }) }))
    .mockImplementationOnce(() => reply({ error: "The due date changed since you opened this bid. Reload and check it again." }, { status: 409 }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }), "GET /admin/bid-desk/b1": () => reply({ bid: bid(), emails: [] }), "PATCH /admin/bid-desk/b1": patch });
  renderPage("/?bid=b1");
  fireEvent.change(await screen.findByLabelText("Due date (Eastern time)"), { target: { value: "2026-10-30T09:00" } });
  fireEvent.change(screen.getByLabelText("Decision"), { target: { value: "bid" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Save date" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch.mock.calls[1][0].body).toEqual({ due_at: "2026-10-30T09:00", expected_updated_at: "2026-10-02T12:00:00.000Z" });
});

it("an untouched date field shows the saved date after a decision save", async () => {
  const patch = vi.fn(() => reply({ ok: true, bid: bid({ status: "bid", due_at: "2026-10-28T18:00:00.000Z" }) }));
  route({ "GET /admin/bid-desk/": () => reply({ bids: LIST }), "GET /admin/bid-desk/b1": () => reply({ bid: bid(), emails: [] }), "PATCH /admin/bid-desk/b1": patch });
  renderPage("/?bid=b1");
  await screen.findByLabelText("Due date (Eastern time)");
  fireEvent.change(screen.getByLabelText("Decision"), { target: { value: "bid" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  await waitFor(() => expect(screen.getByLabelText("Due date (Eastern time)")).toHaveValue("2026-10-28T14:00"));
});

it.each([
  ["its id", " 11111111-2222-4333-8444-555555555555 "],
  ["its link", "https://portal.example.test/admin/communications?id=11111111-2222-4333-8444-555555555555#tab=email"],
])("marks an email as a bid by %s and opens the bid", async (_name, pasted) => {
  const post = vi.fn(() => reply({ ok: true, bid_id: "b9", created: true }, { status: 201 }));
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "POST /admin/bid-desk/from-email": post,
    "GET /admin/bid-desk/b9": () => reply({ bid: bid({ id: "b9", project_title: "Marked Plaza" }), emails: [] }),
  });
  renderPage();
  await screen.findByText("Sample Ridge Residences");
  fireEvent.change(screen.getByLabelText("Email link"), { target: { value: pasted } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(post).toHaveBeenCalled());
  expect(post.mock.calls[0][0].body).toEqual({ email_id: "11111111-2222-4333-8444-555555555555" });
  expect(await screen.findByText("Marked Plaza")).toBeInTheDocument();
});

it("quotes the line a due date was read from only while the date needs a check", async () => {
  for (const [over, shown] of [[{}, true], [{ due_confirmed: true }, false], [{ due_confirmed: true, needs_date_confirmation: true }, true]]) {
    const row = bid(over);
    route({ "GET /admin/bid-desk/": () => reply({ bids: [row] }), "GET /admin/bid-desk/b1": () => reply({ bid: row, emails: [] }) });
    renderPage("/?bid=b1");
    await screen.findByText("Due:");
    expect(screen.queryAllByText("Read from the email:")).toHaveLength(shown ? 1 : 0);
    cleanup();
  }
});

it("a SAM.gov bid shows its source, solicitation and notice link, and no email list", async () => {
  const samBid = bid({
    id: "s1", source: "sam_gov", project_title: "Pest Control Services, Sample Cemetery", gc_or_agency: "Sample Agency",
    buyer_name: null, buyer_email: null, solicitation_number: "SOL-0001", external_url: "https://sam.gov/opp/abc/view",
    due_source_line: "SAM.gov response deadline: 2026-11-05T14:00:00-05:00",
  });
  route({ "GET /admin/bid-desk/": () => reply({ bids: [samBid] }), "GET /admin/bid-desk/s1": () => reply({ bid: samBid, emails: [] }) });
  renderPage("/?bid=s1");
  expect(await screen.findByText("Solicitation:")).toBeInTheDocument();
  expect(screen.getByText("SOL-0001")).toBeInTheDocument();
  expect(screen.getByText("Read from SAM.gov:")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open the notice on SAM.gov" })).toHaveAttribute("href", "https://sam.gov/opp/abc/view");
  expect(screen.queryByText("Emails on this bid")).toBeNull();
});

it("a flagged SAM.gov bid says the source line names what changed, not that a new deadline was posted", async () => {
  const samBid = bid({ id: "s3", source: "sam_gov", needs_date_confirmation: true, due_source_line: "SAM.gov no longer lists this notice as active" });
  route({ "GET /admin/bid-desk/": () => reply({ bids: [samBid] }), "GET /admin/bid-desk/s3": () => reply({ bid: samBid, emails: [] }) });
  renderPage("/?bid=s3");
  expect(await screen.findByText(/SAM\.gov changed this notice: the line above says what changed/)).toBeInTheDocument();
  expect(screen.getByText(/SAM\.gov no longer lists this notice as active/)).toBeInTheDocument();
});

it("a notice link off sam.gov is not shown", async () => {
  const samBid = bid({ id: "s2", source: "sam_gov", external_url: "https://evil.example/opp" });
  route({ "GET /admin/bid-desk/": () => reply({ bids: [samBid] }), "GET /admin/bid-desk/s2": () => reply({ bid: samBid, emails: [] }) });
  renderPage("/?bid=s2");
  expect(await screen.findByText("Read from SAM.gov:")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Open the notice on SAM.gov" })).toBeNull();
});

it("keeps a closed SAM.gov notice banner visible even after needs_date_confirmation is cleared", async () => {
  const closedBid = bid({
    id: "s4", source: "sam_gov", source_active: false, needs_date_confirmation: false,
    due_source_line: "SAM.gov response deadline: 2026-11-05T14:00:00-05:00",
  });
  route({ "GET /admin/bid-desk/": () => reply({ bids: [closedBid] }), "GET /admin/bid-desk/s4": () => reply({ bid: closedBid, emails: [] }) });
  renderPage("/?bid=s4");
  expect(await screen.findByText(/SAM\.gov no longer lists this notice as active\. Check the notice on SAM\.gov and decide the bid\./)).toBeInTheDocument();
});

it("reloads the bid after a 409 conflict on Save decision, refreshes untouched fields, and sends only edited fields", async () => {
  let reads = 0;
  const latest = bid({ status: "no_bid", updated_at: "2026-10-02T14:00:00.000Z" });
  const patch = vi.fn()
    .mockImplementationOnce(() => reply({ error: "This bid changed since you opened it. Reload and check it again." }, { ok: false, status: 409 }))
    .mockImplementationOnce(() => reply({ ok: true, bid: { ...latest, decision_note: "Checked scope" } }));
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: reads++ === 0 ? bid() : latest, emails: [] }),
    "PATCH /admin/bid-desk/b1": patch,
  });
  renderPage("/?bid=b1");
  fireEvent.change(await screen.findByLabelText("Note"), { target: { value: "Checked scope" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(await screen.findByText(/Not saved: This bid changed since you opened it/)).toBeInTheDocument();
  await waitFor(() => expect(reads).toBe(2));
  // Another operator changed Decision to No bid while this operator edited Note: Decision refreshes, Note stays.
  expect(screen.getByLabelText("Decision")).toHaveValue("no_bid");
  expect(screen.getByLabelText("Note")).toHaveValue("Checked scope");
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch.mock.calls[1][0].body).toEqual({ decision_note: "Checked scope", expected_updated_at: "2026-10-02T14:00:00.000Z" });
});

it("shows both server and draft values when a 409 conflict changes the same decision field", async () => {
  let reads = 0;
  const latest = bid({ status: "bid", updated_at: "2026-10-02T15:00:00.000Z" });
  const patch = vi.fn(() => reply({ error: "This bid changed since you opened it. Reload and check it again." }, { ok: false, status: 409 }));
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: reads++ === 0 ? bid() : latest, emails: [] }),
    "PATCH /admin/bid-desk/b1": patch,
  });
  renderPage("/?bid=b1");
  fireEvent.change(await screen.findByLabelText("Decision"), { target: { value: "no_bid" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision" }));
  expect(await screen.findByText(/Decision is now "Bid" on the server \(your draft: "No bid"\)/)).toBeInTheDocument();
  expect(screen.getByLabelText("Decision")).toHaveValue("no_bid");
});

it("keeps a typed due date after a 409 save conflict and shows the stored server deadline", async () => {
  let reads = 0;
  const latest = bid({ due_at: "2026-10-25T16:00:00.000Z", updated_at: "2026-10-02T16:00:00.000Z" });
  const patch = vi.fn()
    .mockImplementationOnce(() => reply({ error: "The due date changed since you opened this bid. Reload and check it again." }, { ok: false, status: 409 }))
    .mockImplementationOnce(() => reply({ ok: true, bid: { ...latest, due_at: "2026-10-30T13:00:00.000Z", due_confirmed: true } }));
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: reads++ === 0 ? bid() : latest, emails: [] }),
    "PATCH /admin/bid-desk/b1": patch,
  });
  renderPage("/?bid=b1");
  fireEvent.change(await screen.findByLabelText("Due date (Eastern time)"), { target: { value: "2026-10-30T09:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save date" }));
  expect(await screen.findByText(/Stored due date is now.*your typed date is kept below/i)).toBeInTheDocument();
  expect(screen.getByLabelText("Due date (Eastern time)")).toHaveValue("2026-10-30T09:00");

  fireEvent.click(screen.getByRole("button", { name: "Save date" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
  expect(patch.mock.calls[1][0].body).toEqual({ due_at: "2026-10-30T09:00", expected_updated_at: "2026-10-02T16:00:00.000Z" });
});

it("keeps a typed due date when Confirm date as read conflicts with a 409 reload", async () => {
  let reads = 0;
  const latest = bid({ due_at: "2026-10-25T16:00:00.000Z", updated_at: "2026-10-02T17:00:00.000Z" });
  const patch = vi.fn(() => reply({ error: "The due date changed since you opened this bid. Reload and check it again." }, { ok: false, status: 409 }));
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: reads++ === 0 ? bid() : latest, emails: [] }),
    "PATCH /admin/bid-desk/b1": patch,
  });
  renderPage("/?bid=b1");
  fireEvent.change(await screen.findByLabelText("Due date (Eastern time)"), { target: { value: "2026-10-31T11:30" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm date" }));
  expect(await screen.findByText(/Stored due date is now.*your typed date is kept below/i)).toBeInTheDocument();
  expect(screen.getByLabelText("Due date (Eastern time)")).toHaveValue("2026-10-31T11:30");
});

it("prompts before closing a bid whose note is unsaved, and gives the list back", async () => {
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: bid(), emails: [] }),
  });
  renderPage("/?bid=b1");
  fireEvent.change(await screen.findByLabelText("Note"), { target: { value: "Unsaved bid note" } });
  // The bid has the screen to itself: no list, no paste box.
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByLabelText("Email link")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Cancel" }));
  expect(screen.getByLabelText("Note")).toHaveValue("Unsaved bid note");

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Discard changes" }));
  expect(await screen.findByRole("table")).toBeInTheDocument();
  expect(screen.queryByLabelText("Note")).toBeNull();
});

it("keeps a way back to the list while a bid loads and when it cannot be loaded", async () => {
  let answer;
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/gone": () => new Promise((resolve) => { answer = resolve; }),
  });
  renderPage("/?bid=gone");
  expect(await screen.findByText("Loading…")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  await act(async () => { answer({ ok: false, status: 404, json: async () => ({ error: "Bid not found" }) }); });
  expect(await screen.findByText(/Bid not found/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(await screen.findByRole("table")).toBeInTheDocument();
  expect(screen.queryByText(/Bid not found/)).toBeNull();
});

it("names each bid's trade in the table and finds a bid by it", async () => {
  route({ "GET /admin/bid-desk/": () => reply({ bids: [bid({ trades: ["termite", "pest"] }), bid({ id: "b7", project_title: "Mowed Plaza", trades: ["other"] }), bid({ id: "b8", project_title: "Vague Plaza", trades: [] })] }) });
  renderPage();
  const table = within(await screen.findByRole("table"));
  expect(table.getByRole("columnheader", { name: "Trade" })).toBeInTheDocument();
  for (const label of ["Termite, Pest", "Not our trade", "Trade unclear"]) expect(table.getByRole("cell", { name: label })).toBeInTheDocument();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "termite" } });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Open Mowed Plaza" })).toBeNull());
  expect(screen.getByRole("button", { name: "Open Sample Ridge Residences" })).toBeInTheDocument();
});

it("on a phone lists the name, the trade, the buyer and the due date, and names a date that needs work", async () => {
  vi.stubGlobal("innerWidth", 390);
  route({
    "GET /admin/bid-desk/": () => reply({ bids: [...LIST, bid({ id: "b5", project_title: "Going Plaza", status: "bid", due_confirmed: true }), bid({ id: "b6", project_title: "Moved Plaza", needs_date_confirmation: true, due_confirmed: true })] }),
    "GET /admin/bid-desk/b5": () => reply({ bid: bid({ id: "b5", project_title: "Going Plaza", status: "bid" }), emails: [] }),
  });
  renderPage();
  const row = async (name) => within(await screen.findByRole("button", { name: `Open ${name}` }));
  const first = await row("Sample Ridge Residences");
  expect(first.getByText("Trade unclear · Fixture Build Co")).toBeInTheDocument();
  expect(first.getByText("Tue, Oct 20, 2026 · 19 days")).toBeInTheDocument();
  expect(first.getByText("Unconfirmed")).toBeInTheDocument();
  expect(first.getByText("New")).toBeInTheDocument();
  expect((await row("RFP: Grounds pest control")).getByText("No due date")).toBeInTheDocument();
  expect((await row("Moved Plaza")).getByText("Date may have changed")).toBeInTheDocument();
  // A confirmed date on a bid we are making needs no tag.
  const going = await row("Going Plaza");
  expect(going.queryByText("Unconfirmed")).toBeNull();
  expect(going.queryByText("Bid")).toBeNull();
  expect(screen.queryByRole("table")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open Going Plaza" }));
  expect(await screen.findByLabelText("Due date (Eastern time)")).toBeInTheDocument();
});

it.each([["bid", "2026-10-21T03:59:00.000Z", false], ["bid", null, true], ["new", "2026-10-21T03:59:00.000Z", true]])("a %s bid with an unconfirmed due date of %s: the no-reminders line shows is %s", async (status, due_at, shown) => {
  route({
    "GET /admin/bid-desk/": () => reply({ bids: [bid({ status, due_at })] }),
    "GET /admin/bid-desk/b1": () => reply({ bid: bid({ status, due_at }), emails: [] }),
  });
  renderPage("/?bid=b1");
  await screen.findByLabelText("Due date (Eastern time)");
  expect(Boolean(screen.queryByText("No reminders until the due date is confirmed."))).toBe(shown);
});

it("prompts before closing a bid when submission confirmation has unsaved edits", async () => {
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: bid(), emails: [], checklist: [], checklist_progress: { checked: 0, required: 0, total: 0 }, checklist_missing: 0, estimate: null, documents: [] }),
  });

  renderPage("/?bid=b1");
  const receipt = await screen.findByLabelText("Confirmation number or receipt");
  fireEvent.change(receipt, { target: { value: "CONF-9988" } });

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Cancel" }));
  expect(screen.getByLabelText("Confirmation number or receipt")).toHaveValue("CONF-9988");

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(screen.queryByLabelText("Confirmation number or receipt")).toBeNull());
});

it("renders packet readiness and linked proposal margin from the bid detail response", async () => {
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({
      bid: bid(),
      emails: [],
      readiness: {
        status: "blocked",
        kit_coverage: { ready: 1, total: 4, percent: 25, unavailable: false, items: [] },
        pricing: { linked: true, estimate_id: "e1", valid_through: "2026-12-01", revenue_total: 8000, cost_total: 5800, gross_margin_pct: 27.5, costing_complete: true },
        blockers: [{ code: "kit_item_not_ready", message: "FDACS business license copy is Missing in Bid Kit" }],
        warnings: [{ code: "thin_margin", message: "Estimated gross margin is 27.5% (below 35% target floor) — review pricing before submitting." }],
        per_bid_actions: [],
      },
    }),
  });
  renderPage("/?bid=b1");
  expect(await screen.findByText("Packet readiness")).toBeInTheDocument();
  expect(screen.getByText("Blocked")).toBeInTheDocument();
  expect(screen.getByText(/1 of 4 required papers ready/)).toBeInTheDocument();
  expect(screen.getByText("27.5% gross margin (thin)")).toBeInTheDocument();
});

it("updates packet readiness after a bid save returns refreshed readiness", async () => {
  const initialReadiness = {
    status: "action_needed",
    kit_coverage: { ready: 4, total: 4, percent: 100, unavailable: false, items: [] },
    pricing: { linked: false },
    blockers: [],
    warnings: [{ code: "due_date_unconfirmed", message: "Confirm the bid due date so 14/7/2-day reminders and expiry checks lock in." }],
    per_bid_actions: [],
  };
  const updatedReadiness = {
    status: "ready",
    kit_coverage: { ready: 4, total: 4, percent: 100, unavailable: false, items: [] },
    pricing: { linked: false },
    blockers: [],
    warnings: [],
    per_bid_actions: [],
  };
  route({
    "GET /admin/bid-desk/": () => reply({ bids: LIST }),
    "GET /admin/bid-desk/b1": () => reply({ bid: bid(), emails: [], readiness: initialReadiness }),
    "PATCH /admin/bid-desk/b1": () => reply({ ok: true, bid: bid({ due_confirmed: true }), readiness: updatedReadiness }),
  });
  renderPage("/?bid=b1");
  expect(await screen.findByText("Action needed")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Confirm date" }));
  expect(await screen.findByText("Ready to submit")).toBeInTheDocument();
});

it("uses MobileListFilters beside search on phones and preserves query, sort and loaded-bids limit on clear", async () => {
  vi.stubGlobal("innerWidth", 390);
  const fiveHundred = Array.from({ length: 500 }, (_, i) =>
    bid({
      id: `cap-${i}`,
      project_title: i === 0 ? "Sample Ridge Residences" : `Loaded Bid ${i}`,
      status: i === 1 ? "no_bid" : "new",
      historical: i === 2,
    }),
  );
  route({ "GET /admin/bid-desk/": () => reply({ bids: fiveHundred }) });
  renderPage();

  const search = await screen.findByRole("searchbox", { name: "Bid Desk search" });
  const toggle = screen.getByRole("button", { name: "Filters" });
  expect(search.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText("Only the first 500 bids are loaded. Search and filters apply to this set.")).toBeInTheDocument();

  fireEvent.change(search, { target: { value: "Sample" } });
  fireEvent.click(toggle);
  expect(screen.getByLabelText("Status")).toHaveValue("open");
  expect(screen.getByLabelText("Earlier mail")).toHaveValue("show");
  expect(screen.getByLabelText("Sort")).toHaveValue("workflow");

  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "all" } });
  fireEvent.change(screen.getByLabelText("Earlier mail"), { target: { value: "hide" } });
  fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "project" } });
  expect(screen.getByRole("button", { name: /^Filters/ })).toHaveTextContent("2");

  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(search).toHaveValue("Sample");
  expect(screen.getByLabelText("Status")).toHaveValue("open");
  expect(screen.getByLabelText("Earlier mail")).toHaveValue("show");
  expect(screen.getByLabelText("Sort")).toHaveValue("project");
  expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
});
