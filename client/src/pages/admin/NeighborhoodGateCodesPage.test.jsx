// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { rawAdminFetch } = vi.hoisted(() => ({ rawAdminFetch: vi.fn() }));
vi.mock("../../lib/adminFetch", () => ({ adminFetch: rawAdminFetch }));
// The pop-up for one neighborhood asks the same server through the helper that answers the body.
vi.mock("../../utils/admin-fetch", () => ({
  adminFetch: async (...args) => {
    const res = await rawAdminFetch(...args);
    if (!res.ok) throw Object.assign(new Error("refused"), { status: res.status });
    return res.json();
  },
}));

import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import GateCodesTab from "./NeighborhoodGateCodesPage";

// The page is a Schedule tab: the Schedule page hands it the header to draw.
const NeighborhoodGateCodesPage = () => (
  <GateCodesTab renderHubHeader={(gateCodes) => <AdminCommandHeader title="Schedule" {...gateCodes} />} />
);

function response(body, { ok = true, status = 200 } = {}) {
  return Promise.resolve({ ok, status, json: async () => body });
}

const entry = (over = {}) => ({
  id: "e1", gateLabel: "Main gate", accessType: "keypad", code: "#4821", instructions: null,
  status: "active", source: "office", lastConfirmedAt: "2026-09-01T16:00:00.000Z", stale: false, conflict: false, ...over,
});
const ONE_ID = "5d1e0b64-8f4f-4c61-9f0e-2f6a7d1c3b11";
const OTHER_ID = "7c0f3c52-1b7e-4b2d-8f10-3a9b6f1c2d44";
const ALL = {
  total: 2,
  neighborhoods: [
    { id: ONE_ID, name: "Synthetic Oaks", county: "Manatee", propertyCount: 3, hasConflict: false, entries: [entry()] },
    {
      id: OTHER_ID, name: "Sample Pines", county: "Sarasota", propertyCount: 1, hasConflict: true,
      entries: [
        entry({ id: "e2", code: "1111", status: "needs_confirm", lastConfirmedAt: null, conflict: true }),
        entry({ id: "e3", gateLabel: "Back gate", accessType: "guard", code: null, instructions: "Stop at the booth", stale: true, lastConfirmedAt: "2025-01-05T16:00:00.000Z" }),
      ],
    },
  ],
};
const NEEDS = { total: 1, neighborhoods: [ALL.neighborhoods[1]] };

function renderPage(url = "/") {
  return render(<MemoryRouter initialEntries={[url]}><NeighborhoodGateCodesPage /></MemoryRouter>);
}

beforeEach(() => {
  rawAdminFetch.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const rows = (title) => within(screen.getByRole("region", { name: title })).getAllByRole("listitem").map((row) => row.textContent);

it("lists each neighborhood with its homes in one card, and a row opens its pop-up", async () => {
  rawAdminFetch.mockImplementation((path) => withOne(path));
  renderPage();
  const row = await screen.findByRole("button", { name: /^Synthetic Oaks/ });
  expect(rows("Neighborhoods")).toEqual(["Synthetic Oaks3 properties", "Sample Pines1 property"]);
  expect(rawAdminFetch.mock.calls[0][0]).toBe("/admin/neighborhood-access?limit=100&offset=0");
  fireEvent.click(row);
  const popUp = await screen.findByRole("dialog", { name: "Synthetic Oaks" });
  expect(await within(popUp).findByText("#4821")).toBeInTheDocument();
  fireEvent.click(within(popUp).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("the Needs confirm toggle re-queries with the filter", async () => {
  rawAdminFetch.mockImplementation((path) => response(path.includes("filter=needs_confirm") ? NEEDS : ALL));
  renderPage();
  await screen.findByText("Synthetic Oaks");
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await waitFor(() => expect(screen.queryByText("Synthetic Oaks")).not.toBeInTheDocument());
  await waitFor(() => expect(rows("Codes to confirm")).toEqual(["Sample Pines1 property"]));
  expect(rawAdminFetch.mock.calls.some(([p]) => p.includes("filter=needs_confirm"))).toBe(true);
  expect(screen.getByRole("button", { name: "Review" })).toHaveAttribute("aria-current", "page");
});

const ONE = { ...ALL.neighborhoods[0], mergedIn: [], properties: [{ id: "p1", customerId: "c1", customerName: "Pat Sample", address: "1 Synthetic Way", unconfirmed: false }] };
const withOne = (path) => response(path.includes("neighborhood=") ? { total: 1, neighborhoods: [ONE] } : ALL);
const listReads = () => rawAdminFetch.mock.calls.filter(([path, options]) => !options?.method && path.startsWith("/admin/neighborhood-access?limit="));

it("a link to one neighborhood opens it over the whole list, and Close drops the link", async () => {
  rawAdminFetch.mockImplementation(withOne);
  function Address() { return <p data-testid="address">{useLocation().search}</p>; }
  render(<MemoryRouter initialEntries={[`/?tab=gate-codes&neighborhood=${ONE_ID}`]}><Address /><NeighborhoodGateCodesPage /></MemoryRouter>);
  const popUp = await screen.findByRole("dialog", { name: "Synthetic Oaks" });
  expect(within(popUp).getByRole("link", { name: /Pat Sample/ })).toHaveAttribute("href", "/admin/customers?customerId=c1");
  // The list behind it is the usual one: every neighborhood, and every view in the header.
  expect(await screen.findByText("Sample Pines")).toBeInTheDocument();
  expect(listReads().every(([path]) => !path.includes("neighborhood="))).toBe(true);
  expect(screen.getByText("Review")).toBeInTheDocument();
  fireEvent.click(within(popUp).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByTestId("address").textContent).toBe("?tab=gate-codes");
  expect(screen.getByText("Sample Pines")).toBeInTheDocument();
});

it("a change in the pop-up reads the list behind it again", async () => {
  const waiting = { ...ONE, entries: [entry({ status: "needs_confirm" })] };
  rawAdminFetch.mockImplementation((path, options) => (options?.method ? response({ id: "e1", status: "active" })
    : response(path.includes("neighborhood=") ? { total: 1, neighborhoods: [waiting] } : ALL)));
  renderPage(`/?neighborhood=${ONE_ID}`);
  const popUp = await screen.findByRole("dialog", { name: "Synthetic Oaks" });
  await screen.findByText("Sample Pines");
  const before = listReads().length;
  fireEvent.click(within(popUp).getByRole("button", { name: "Confirm Main gate" }));
  await waitFor(() => expect(listReads()).toHaveLength(before + 1));
  expect(rawAdminFetch.mock.calls.filter(([path]) => path.endsWith("/unplaced"))).toHaveLength(2);
  expect(rawAdminFetch.mock.calls.filter(([path]) => path.endsWith("/merge-suggestions"))).toHaveLength(2);
});

it("after a merge the neighborhood that is left opens, and the list is read again", async () => {
  const left = { ...ALL.neighborhoods[1], county: "Manatee", propertyCount: 4, mergedIn: [{ mergeId: "m1", name: "Synthetic Oaks" }], properties: [] };
  rawAdminFetch.mockImplementation((path, options) => {
    if (path.endsWith("/merge")) return response(JSON.parse(options.body).dryRun ? { homes: 3, entries: 1, duplicatesRetired: 0 } : { mergeId: "m1" });
    if (path.includes("picker=1") || path.includes(`neighborhood=${OTHER_ID}`)) return response({ total: 1, neighborhoods: [left] });
    return withOne(path);
  });
  renderPage(`/?neighborhood=${ONE_ID}`);
  const popUp = await screen.findByRole("dialog", { name: "Synthetic Oaks" });
  await screen.findByText("Sample Pines");
  const before = listReads().length;
  fireEvent.click(within(popUp).getByRole("button", { name: "Edit" }));
  fireEvent.change(within(popUp).getByRole("searchbox", { name: "Merge into" }), { target: { value: "pines" } });
  fireEvent.click(await within(popUp).findByRole("button", { name: /Sample Pines/ }));
  await within(popUp).findByText(/3 homes and 1 entrance move to Sample Pines/);
  fireEvent.click(within(popUp).getByRole("button", { name: "Merge" }));
  expect(await screen.findByRole("dialog", { name: "Sample Pines" })).toHaveTextContent("also Synthetic Oaks");
  expect(listReads()).toHaveLength(before + 1);
});

it("a second link on the open page shows that neighborhood, never the one before it", async () => {
  rawAdminFetch.mockImplementation((path) => (path.includes(`neighborhood=${OTHER_ID}`) ? new Promise(() => {}) : withOne(path)));
  function GoToBell() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(`/?neighborhood=${OTHER_ID}`)}>Open bell link</button>;
  }
  render(<MemoryRouter initialEntries={[`/?neighborhood=${ONE_ID}`]}><GoToBell /><NeighborhoodGateCodesPage /></MemoryRouter>);
  expect(await screen.findByRole("dialog", { name: "Synthetic Oaks" })).toHaveTextContent("#4821");
  fireEvent.click(screen.getByText("Open bell link"));
  const popUp = await screen.findByRole("dialog", { name: "Neighborhood" });
  expect(popUp).toHaveTextContent("Loading");
  expect(popUp).not.toHaveTextContent("#4821");
});

it("a malformed ?neighborhood= is ignored: everything lists, nothing opens", async () => {
  rawAdminFetch.mockImplementation(() => response(ALL));
  renderPage("/?neighborhood=not-an-id");
  expect(await screen.findByText("Sample Pines")).toBeInTheDocument();
  expect(rawAdminFetch.mock.calls.some(([path]) => path.includes("neighborhood="))).toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
});

// ---- Found in messages (access codes section) ----

const FOUND_ROW = {
  id: "f1", customerId: "cust-1", customerName: "Pat Sample", kind: "door", code: "9876", instructions: null,
  life: "standing", scheduledServiceId: null, scheduledDate: null, status: "found", sourceType: "sms",
  sourceQuote: "Door code is 9876", sourceAt: "2026-10-03T15:00:00.000Z",
  visitChoices: [{ id: "v1", scheduled_date: "2026-10-08", service_type: "Pest control", status: "confirmed" }],
};

function foundRoutes(over = {}) {
  return (path, init = {}) => {
    if (path.startsWith("/admin/access-codes/found")) return over.found ? over.found() : response({ total: 1, items: [FOUND_ROW] });
    if (path.startsWith("/admin/access-codes/")) return response({ accessCode: { ...FOUND_ROW, status: "active" } });
    if (path.startsWith("/admin/customers/cust-1")) return response({ upcomingScheduled: [{ id: "v1", scheduled_date: "2026-10-08", service_type: "Pest control", status: "confirmed" }] });
    return response(ALL);
  };
}

it("has no Found in messages tab when the found list answers 404", async () => {
  rawAdminFetch.mockImplementation((path) => (path.startsWith("/admin/access-codes/found")
    ? response({ enabled: false }, { ok: false, status: 404 })
    : response(ALL)));
  renderPage();
  expect(await screen.findByText("Synthetic Oaks")).toBeInTheDocument();
  await waitFor(() => expect(rawAdminFetch.mock.calls.some(([p]) => p.startsWith("/admin/access-codes/found"))).toBe(true));
  expect(screen.queryByRole("button", { name: /^Found/ })).toBeNull();
});

it("lists found codes with the customer linked, the client sentence and the code; Save posts accept", async () => {
  let items = [FOUND_ROW];
  rawAdminFetch.mockImplementation((path, init) => {
    if (path.startsWith("/admin/access-codes/found")) return response({ total: items.length, items });
    if (init?.method === "POST") { items = []; return response({ accessCode: {} }); }
    return foundRoutes()(path, init);
  });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  expect(await screen.findByText("Door code is 9876")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Pat Sample" })).toHaveAttribute("href", "/admin/customers?customerId=cust-1");
  expect(screen.getByLabelText("Code")).toHaveValue("9876");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByText("No codes are waiting.")).toBeInTheDocument());
  const post = rawAdminFetch.mock.calls.find(([, init]) => init?.method === "POST");
  expect(post[0]).toBe("/admin/access-codes/f1/accept");
  // Nothing edited: the save sends no field, so the server keeps the row as filed.
  expect(JSON.parse(post[1].body)).toEqual({});
});

it("Dismiss posts dismiss, and a one-visit code offers the visits that came with the list", async () => {
  rawAdminFetch.mockImplementation(foundRoutes());
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  await screen.findByText("Door code is 9876");
  fireEvent.click(screen.getByRole("button", { name: "This visit only" }));
  expect(await screen.findByRole("option", { name: "Thu, Oct 8 · Pest control" })).toBeInTheDocument();
  // The choices come with the found list: no customer record is loaded per card.
  expect(rawAdminFetch.mock.calls.some(([p]) => String(p).startsWith("/admin/customers/"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(rawAdminFetch.mock.calls.some(([p]) => p === "/admin/access-codes/f1/dismiss")).toBe(true));
});

it("a failed first load keeps the tab with a retry", async () => {
  let calls = 0;
  rawAdminFetch.mockImplementation((path, init) => (path.startsWith("/admin/access-codes/found")
    ? (++calls === 1 ? response({ error: "Server error" }, { ok: false, status: 500 }) : response({ total: 1, items: [FOUND_ROW] }))
    : foundRoutes()(path, init)));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: /^Found/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Try again|Retry/ }));
  expect(await screen.findByText("Door code is 9876")).toBeInTheDocument();
});

it("a row the server changed starts a fresh draft, so Save never sends the old life back", async () => {
  let version = 1;
  rawAdminFetch.mockImplementation((path, init) => (path.startsWith("/admin/access-codes/found")
    ? response({ total: 1, items: [version === 1 ? FOUND_ROW : { ...FOUND_ROW, life: "visit", updatedAt: "2026-10-04T10:00:00.000Z" }] })
    : foundRoutes()(path, init)));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: /^Found/ }));
  await screen.findByText("Door code is 9876");
  version = 2;
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "This visit only" })).toHaveAttribute("aria-pressed", "true"));
});

it("shows the server's message when a save is refused", async () => {
  rawAdminFetch.mockImplementation((path, init) => (init?.method === "POST"
    ? response({ error: "That customer already has this code", code: "duplicate_active" }, { ok: false, status: 409 })
    : foundRoutes()(path, init)));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  fireEvent.click(await screen.findByRole("button", { name: "Save" }));
  expect(await screen.findByText("That customer already has this code")).toBeInTheDocument();
});

// ---- A code from a number with no customer record (owner ruling 2026-10-05) ----

const UNLINKED_ROW = {
  id: "f2", customerId: null, customerName: null, senderPhone: "+19415550188", kind: "pass", code: null,
  instructions: "View your pass: https://pass.example.com/v/abc123", life: "standing", scheduledServiceId: null, scheduledDate: null,
  status: "found", sourceType: "sms", sourceQuote: "Shared with you a Visitor Pass to visit 4455 Example Lane", sourceAt: "2026-10-03T15:00:00.000Z",
  suggestedCustomer: { id: "cust-9", name: "Pat Sample", address: "4455 Example Lane, Lakewood Ranch" },
};

function unlinkedRoutes({ linkedAfter = true } = {}) {
  let linked = false;
  return (path, init = {}) => {
    if (path.startsWith("/admin/access-codes/found")) {
      return response({ total: 1, items: [linked ? { ...UNLINKED_ROW, customerId: "cust-9", customerName: "Pat Sample", senderPhone: null, suggestedCustomer: null } : UNLINKED_ROW] });
    }
    if (path === "/admin/access-codes/f2/link" && init.method === "POST") { linked = linkedAfter; return response({ accessCode: {} }); }
    if (path.startsWith("/admin/customers?search=")) {
      return response({ customers: [{ id: "cust-7", firstName: "Lee", lastName: "Example", address: "12 Other Court", phone: "+19415550142" }] });
    }
    if (path.startsWith("/admin/customers/")) return response({ upcomingScheduled: [] });
    return response(ALL);
  };
}

it("a code from an unknown number shows the sender and a one-tap link to the suggested customer, with no Save until linked", async () => {
  rawAdminFetch.mockImplementation(unlinkedRoutes());
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  expect(await screen.findByText(/From \(941\) 555-0188, a number with no customer record/)).toBeInTheDocument();
  expect(screen.getByText("No customer yet")).toBeInTheDocument();
  expect(screen.getByText("4455 Example Lane, Lakewood Ranch")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Link to Pat Sample" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument());
  const post = rawAdminFetch.mock.calls.find(([, init]) => init?.method === "POST");
  expect(post[0]).toBe("/admin/access-codes/f2/link");
  expect(JSON.parse(post[1].body)).toEqual({ customerId: "cust-9" });
  // Linked: it is an ordinary found row now, under the customer's name.
  expect(screen.getByRole("link", { name: "Pat Sample" })).toHaveAttribute("href", "/admin/customers?customerId=cust-9");
  expect(screen.queryByText(/a number with no customer record/)).toBeNull();
});

it("a code from an email address with no customer shows the address, and the row says Email", async () => {
  rawAdminFetch.mockImplementation((path, init) => (path.startsWith("/admin/access-codes/found")
    ? response({ total: 1, items: [{ ...UNLINKED_ROW, senderPhone: null, senderEmail: "stranger@example.invalid", sourceType: "email", code: "#4821", kind: "neighborhood_gate", instructions: null,
      sourceQuote: "the gate code is #4821", suggestedCustomer: null }] })
    : unlinkedRoutes()(path, init)));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  expect(await screen.findByText(/From stranger@example.invalid, an address with no customer record/)).toBeInTheDocument();
  expect(screen.queryByText(/a number with no customer record/)).toBeNull();
  expect(screen.getByText(/^Email, /)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

it("with no suggestion the office finds a customer and links the one it picks", async () => {
  rawAdminFetch.mockImplementation((path, init) => (path.startsWith("/admin/access-codes/found")
    ? response({ total: 1, items: [{ ...UNLINKED_ROW, suggestedCustomer: null }] })
    : unlinkedRoutes()(path, init)));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  expect(screen.queryByRole("button", { name: /^Link to / })).toBeNull();
  fireEvent.change(await screen.findByLabelText("Find a customer"), { target: { value: "Example" } });
  const pick = await screen.findByRole("button", { name: "Lee Example · 12 Other Court · +19415550142" });
  expect(rawAdminFetch.mock.calls.some(([p]) => p === "/admin/customers?search=Example&limit=8&sort=name")).toBe(true);
  fireEvent.click(pick);
  await waitFor(() => expect(rawAdminFetch.mock.calls.some(([p, init]) => p === "/admin/access-codes/f2/link" && init?.method === "POST")).toBe(true));
  const post = rawAdminFetch.mock.calls.find(([p]) => p === "/admin/access-codes/f2/link");
  expect(JSON.parse(post[1].body)).toEqual({ customerId: "cust-7" });
});

it("an unlinked code can be dismissed, and a refused link shows the server's message", async () => {
  rawAdminFetch.mockImplementation((path, init) => (path === "/admin/access-codes/f2/link"
    ? response({ error: "That code already belongs to a customer", code: "not_unlinked" }, { ok: false, status: 409 })
    : unlinkedRoutes()(path, init)));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  fireEvent.click(await screen.findByRole("button", { name: "Link to Pat Sample" }));
  expect(await screen.findByText("That code already belongs to a customer")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(rawAdminFetch.mock.calls.some(([p]) => p === "/admin/access-codes/f2/dismiss")).toBe(true));
});

it("a new search term clears the old results at once and no result can be picked while a search runs", async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  rawAdminFetch.mockImplementation((path, init) => {
    if (path.startsWith("/admin/access-codes/found")) return response({ total: 1, items: [{ ...UNLINKED_ROW, suggestedCustomer: null }] });
    if (path === "/admin/customers?search=Example&limit=8&sort=name") {
      return response({ customers: [{ id: "cust-7", firstName: "Lee", lastName: "Example", address: "12 Other Court", phone: "+19415550142" }] });
    }
    if (path === "/admin/customers?search=Examples&limit=8&sort=name") return pending.then(() => response({ customers: [] }));
    return unlinkedRoutes()(path, init);
  });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  const box = await screen.findByLabelText("Find a customer");
  fireEvent.change(box, { target: { value: "Example" } });
  expect(await screen.findByRole("button", { name: /Lee Example/ })).toBeEnabled();
  fireEvent.change(box, { target: { value: "Examples" } });
  expect(screen.queryByRole("button", { name: /Lee Example/ })).toBeNull();
  release();
  await waitFor(() => expect(screen.queryByText("Searching…")).toBeNull());
  expect(screen.queryByRole("button", { name: /Lee Example/ })).toBeNull();
});

const SEARCH_EXAMPLE = "/admin/customers?search=Example&limit=8&sort=name";
const LEE = { id: "cust-7", firstName: "Lee", lastName: "Example", address: "12 Other Court", phone: "+19415550142" };
const noSuggestion = (route) => (path, init) => (path.startsWith("/admin/access-codes/found")
  ? response({ total: 1, items: [{ ...UNLINKED_ROW, suggestedCustomer: null }] })
  : route(path, init));

it("a failed customer search says so with Try again, which reruns the same term", async () => {
  let fail = true;
  rawAdminFetch.mockImplementation(noSuggestion((path, init) => {
    if (path === SEARCH_EXAMPLE) return fail ? response({}, { ok: false, status: 503 }) : response({ customers: [LEE] });
    return unlinkedRoutes()(path, init);
  }));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  fireEvent.change(await screen.findByLabelText("Find a customer"), { target: { value: "Example" } });
  // A failure never reads as "no one matched".
  expect(await screen.findByText("Could not search customers")).toBeInTheDocument();
  expect(screen.queryByText("No customer matches.")).toBeNull();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("button", { name: /Lee Example/ })).toBeEnabled();
  expect(screen.queryByText("Could not search customers")).toBeNull();
  expect(rawAdminFetch.mock.calls.filter(([p]) => p === SEARCH_EXAMPLE)).toHaveLength(2);
});

it("a search that finds no one says No customer matches, with no error", async () => {
  rawAdminFetch.mockImplementation(noSuggestion((path, init) => (path === "/admin/customers?search=Nobody&limit=8&sort=name"
    ? response({ customers: [] })
    : unlinkedRoutes()(path, init))));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  fireEvent.change(await screen.findByLabelText("Find a customer"), { target: { value: "Nobody" } });
  expect(await screen.findByText("No customer matches.")).toBeInTheDocument();
  expect(screen.queryByText("Could not search customers")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("a failure that answers after the term changed never shows over the new term's results", async () => {
  let failOld;
  const old = new Promise((resolve) => { failOld = resolve; });
  rawAdminFetch.mockImplementation(noSuggestion((path, init) => {
    if (path === "/admin/customers?search=Exam&limit=8&sort=name") return old.then(() => response({}, { ok: false, status: 503 }));
    if (path === SEARCH_EXAMPLE) return response({ customers: [LEE] });
    return unlinkedRoutes()(path, init);
  }));
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Found (1)" }));
  const box = await screen.findByLabelText("Find a customer");
  fireEvent.change(box, { target: { value: "Exam" } });
  await waitFor(() => expect(rawAdminFetch.mock.calls.some(([p]) => p === "/admin/customers?search=Exam&limit=8&sort=name")).toBe(true));
  fireEvent.change(box, { target: { value: "Example" } });
  expect(await screen.findByRole("button", { name: /Lee Example/ })).toBeEnabled();
  failOld();
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  expect(screen.queryByText("Could not search customers")).toBeNull();
  expect(screen.getByRole("button", { name: /Lee Example/ })).toBeEnabled();
});

// ---- The found-codes bell links here with ?view=found ----

it("a bell link (?view=found) opens Found in messages without a click", async () => {
  rawAdminFetch.mockImplementation(foundRoutes());
  renderPage("/?view=found");
  expect(await screen.findByText("Door code is 9876")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Found (1)" })).toHaveAttribute("aria-current", "page");
  expect(screen.queryByText("Synthetic Oaks")).toBeNull();
});

it("a bell link when the found list answers 404 shows the neighborhoods", async () => {
  rawAdminFetch.mockImplementation((path) => (path.startsWith("/admin/access-codes/found")
    ? response({ enabled: false }, { ok: false, status: 404 })
    : response(ALL)));
  renderPage("/?view=found");
  expect(await screen.findByText("Synthetic Oaks")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^Found/ })).toBeNull();
});

it("a bell link on a page already open switches to Found in messages with a fresh read, and works again", async () => {
  rawAdminFetch.mockImplementation(foundRoutes());
  function GoToBell() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate("/?view=found")}>Open found bell</button>;
  }
  render(<MemoryRouter initialEntries={["/"]}><GoToBell /><NeighborhoodGateCodesPage /></MemoryRouter>);
  expect(await screen.findByText("Synthetic Oaks")).toBeInTheDocument();
  const foundReads = () => rawAdminFetch.mock.calls.filter(([p]) => p.startsWith("/admin/access-codes/found")).length;
  await waitFor(() => expect(foundReads()).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: "Open found bell" }));
  expect(await screen.findByText("Door code is 9876")).toBeInTheDocument();
  await waitFor(() => expect(foundReads()).toBe(2));
  // Back to the neighborhoods, then the bell again: the marker was dropped, so it opens again.
  fireEvent.click(screen.getByRole("button", { name: "Neighborhoods" }));
  expect(await screen.findByText("Synthetic Oaks")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Open found bell" }));
  expect(await screen.findByText("Door code is 9876")).toBeInTheDocument();
  await waitFor(() => expect(foundReads()).toBe(3));
});

// Neighborhood merge (owner 2026-10-25).
const MERGE_LIST = {
  total: 1,
  neighborhoods: [{ ...ALL.neighborhoods[0], mergedIn: [] }],
};
const PICKS = {
  total: 3,
  neighborhoods: [
    { id: "n1", name: "Synthetic Oaks", county: "Manatee", propertyCount: 3, entries: [] },
    { id: "n4", name: "Synthetic Oaks Estates", county: "Manatee", propertyCount: 5, entries: [] },
    { id: "n5", name: "Synthetic Oaks South", county: "Sarasota", propertyCount: 2, entries: [] },
  ],
};

const SUGGESTED = {
  suggestions: [{
    source: { id: "n7", name: "Synthetic Oaks Lwr", county: "Manatee", propertyCount: 2, liveEntries: 0 },
    target: { id: "n1", name: "Synthetic Oaks", county: "Manatee", propertyCount: 3, liveEntries: 1 },
  }],
};

it("Possible duplicates lists a pair; Review merge runs the dry run on that pair, then merges", async () => {
  rawAdminFetch.mockImplementation((path, options) => {
    if (path.endsWith("/merge-suggestions")) return response(SUGGESTED);
    if (options?.method === "POST" && path.endsWith("/merge")) {
      const { dryRun } = JSON.parse(options.body);
      return response({ mergeId: dryRun ? null : "m8", homes: 2, entries: 0, duplicatesRetired: 0, relabeled: 0, dryRun: !!dryRun });
    }
    return response(MERGE_LIST);
  });
  renderPage();
  await screen.findByRole("region", { name: "Neighborhoods" });
  expect(screen.queryByText(/^Possible duplicates/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  expect(await screen.findByText("Possible duplicates (1)")).toBeInTheDocument();
  expect(screen.getByText("Synthetic Oaks Lwr · 2 properties → Synthetic Oaks · 3 properties")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Review merge" }));
  expect(await screen.findByText(
    'Moves 2 homes and 0 gate entries into Synthetic Oaks. "Synthetic Oaks Lwr" becomes another name for it. Undo merge puts it back.',
  )).toBeInTheDocument();
  const dry = rawAdminFetch.mock.calls.find(([p, o]) => p.endsWith("/merge") && JSON.parse(o.body).dryRun);
  expect(dry[0]).toBe("/admin/neighborhood-access/n7/merge");
  expect(JSON.parse(dry[1].body)).toEqual({ into: "n1", dryRun: true });
  fireEvent.click(screen.getByRole("button", { name: "Merge" }));
  expect(await screen.findByText("Merged Synthetic Oaks Lwr into Synthetic Oaks")).toBeInTheDocument();
});

it("the bell about two neighborhoods that may be one place opens Review, where they are", async () => {
  rawAdminFetch.mockImplementation((path) => response(path.endsWith("/merge-suggestions") ? SUGGESTED : MERGE_LIST));
  renderPage("/?tab=gate-codes&view=review");
  expect(await screen.findByText("Possible duplicates (1)")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Review" })).toHaveAttribute("aria-current", "page");
});

it("a search hides Possible duplicates so its matches sit right under the bar; clearing it brings them back", async () => {
  const miramar = { id: "n9", name: "Miramar", county: "Manatee", propertyCount: 0, hasConflict: false, entries: [] };
  rawAdminFetch.mockImplementation((path) => {
    if (path.endsWith("/merge-suggestions")) return response(SUGGESTED);
    return response(path.includes("q=Miram") ? { total: 1, neighborhoods: [miramar] } : MERGE_LIST);
  });
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await screen.findByText("Possible duplicates (1)");
  const box = screen.getByRole("searchbox", { name: "Search people, addresses or neighborhoods" });
  fireEvent.change(box, { target: { value: "Miram" } });
  expect(screen.queryByText("Possible duplicates (1)")).toBeNull();
  expect(await screen.findByText("Miramar")).toBeInTheDocument();
  fireEvent.change(box, { target: { value: "" } });
  expect(await screen.findByText("Possible duplicates (1)")).toBeInTheDocument();
});

it("Not the same posts the pair, and the list reloads without it", async () => {
  let dismissed = false;
  rawAdminFetch.mockImplementation((path, options) => {
    if (path.endsWith("/merge-suggestions/dismiss")) { dismissed = true; return response({ dismissed: true }); }
    if (path.endsWith("/merge-suggestions")) return response(dismissed ? { suggestions: [] } : SUGGESTED);
    return response(MERGE_LIST);
  });
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await screen.findByText("Possible duplicates (1)");
  fireEvent.click(screen.getByRole("button", { name: "Not the same" }));
  expect(await screen.findByText("Marked Synthetic Oaks Lwr and Synthetic Oaks as not the same")).toBeInTheDocument();
  const post = rawAdminFetch.mock.calls.find(([p]) => p.endsWith("/merge-suggestions/dismiss"));
  expect(JSON.parse(post[1].body)).toEqual({ sourceId: "n7", targetId: "n1" });
  await waitFor(() => expect(screen.queryByText("Possible duplicates (1)")).toBeNull());
});

// Homes not placed + Add as unconfirmed (owner 2026-10-26).
const UNPLACED_LIST = ALL;
const UNPLACED = {
  homes: [
    { propertyId: "p1", customerId: "c1", customerName: "Sample Owner", address: "100 Synthetic Way, Lakewood Ranch", zip: "34211", savedCode: true,
      countyLot: { zip: "34201", county: "Manatee", community: "Heron Pointe at Sample Place" } },
    { propertyId: "p2", customerId: "c2", customerName: "Other Owner", address: "200 Synthetic Way, Lakewood Ranch", zip: "34211", savedCode: true, countyLot: null },
  ],
};

it("Homes not placed lists each home with why; Link asks first, then links it to the county's community", async () => {
  rawAdminFetch.mockImplementation((path, options) => {
    if (path.endsWith("/unplaced")) return response(UNPLACED);
    if (options?.method === "PUT") return response({ id: "p1" });
    return response(UNPLACED_LIST);
  });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Unplaced (2)" }));
  expect(screen.getByText(
    "ZIP 34211 here, 34201 on the county's lot; the county puts it in Heron Pointe at Sample Place. Its saved gate code reaches only this customer's stops.",
  )).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Other Owner" })).toHaveAttribute("href", "/admin/customers?customerId=c2");
  expect(screen.getAllByRole("button", { name: /^Link to / })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Link to Heron Pointe at Sample Place" }));
  expect(screen.getByRole("dialog", { name: "Confirmation" })).toHaveTextContent("Link 100 Synthetic Way, Lakewood Ranch to Heron Pointe at Sample Place? That neighborhood's gate codes will show at this home.");
  fireEvent.click(screen.getByRole("button", { name: "Link home" }));
  expect(await screen.findByText("Linked 100 Synthetic Way, Lakewood Ranch to Heron Pointe at Sample Place")).toBeInTheDocument();
  const put = rawAdminFetch.mock.calls.find(([, o]) => o?.method === "PUT");
  expect(put[0]).toBe("/admin/neighborhood-access/properties/p1/neighborhood");
  expect(JSON.parse(put[1].body)).toEqual({ create: { name: "Heron Pointe at Sample Place", county: "Manatee" } });
});

it("Homes not placed lets staff manually pick a neighborhood for any uncertain home without auto-linking", async () => {
  rawAdminFetch.mockImplementation((path, options) => {
    if (path.endsWith("/unplaced")) return response(UNPLACED);
    if (path.includes("picker=1")) return response(PICKS);
    if (options?.method === "PUT") return response({ id: "p2" });
    return response(UNPLACED_LIST);
  });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Unplaced (2)" }));
  // Nothing auto-links on load.
  expect(rawAdminFetch.mock.calls.some(([, o]) => o?.method === "PUT")).toBe(false);
  fireEvent.click(screen.getAllByRole("button", { name: "Pick neighborhood" })[1]);
  fireEvent.change(screen.getByLabelText("Search neighborhoods"), { target: { value: "oaks" } });
  fireEvent.click(await screen.findByRole("button", { name: "Synthetic Oaks Estates · Manatee · 5 properties" }));
  expect(screen.getByRole("dialog", { name: "Confirmation" })).toHaveTextContent("Link 200 Synthetic Way, Lakewood Ranch to Synthetic Oaks Estates? That neighborhood's gate codes will show at this home.");
  fireEvent.click(screen.getByRole("button", { name: "Link home" }));
  expect(await screen.findByText("Linked 200 Synthetic Way, Lakewood Ranch to Synthetic Oaks Estates")).toBeInTheDocument();
  const put = rawAdminFetch.mock.calls.find(([, o]) => o?.method === "PUT");
  expect(put[0]).toBe("/admin/neighborhood-access/properties/p2/neighborhood");
  expect(JSON.parse(put[1].body)).toEqual({ neighborhoodId: "n4" });
});

it("uses a single clean search box with no placeholder or Shared access clutter", async () => {
  rawAdminFetch.mockImplementation(() => response(ALL));
  renderPage();
  await screen.findByText("Synthetic Oaks");
  expect(screen.queryByText(/Shared access for each neighborhood/i)).toBeNull();
  expect(screen.queryByText("Search people, addresses or neighborhoods")).toBeNull();
  const box = screen.getByRole("searchbox", { name: "Search people, addresses or neighborhoods" });
  expect(box).not.toHaveAttribute("placeholder");
  fireEvent.change(box, { target: { value: "4455 Example" } });
  await waitFor(() => expect(rawAdminFetch.mock.calls.some(([p]) => p.includes("q=4455+Example") || p.includes("q=4455%20Example"))).toBe(true));
});

it("neighborhood picker clears stale results on term change, clear, loading, or error", async () => {
  let releaseSecond;
  const second = new Promise((resolve) => { releaseSecond = resolve; });
  rawAdminFetch.mockImplementation((path) => {
    if (path.endsWith("/unplaced")) return response(UNPLACED);
    if (path.includes("picker=1") && path.includes("q=oaks")) return response(PICKS);
    if (path.includes("picker=1") && path.includes("q=fail")) return response({ error: "Search down" }, { ok: false, status: 503 });
    if (path.includes("picker=1") && path.includes("q=slow")) return second.then(() => response(PICKS));
    return response(UNPLACED_LIST);
  });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Unplaced (2)" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Pick neighborhood" })[1]);
  expect(screen.getByText("Search neighborhoods")).toBeInTheDocument();
  const pickerInput = screen.getByLabelText("Search neighborhoods");
  fireEvent.change(pickerInput, { target: { value: "oaks" } });
  expect(await screen.findByRole("button", { name: "Synthetic Oaks Estates · Manatee · 5 properties" })).toBeEnabled();
  // Changing the term clears previous results immediately while loading.
  fireEvent.change(pickerInput, { target: { value: "slow" } });
  expect(screen.queryByRole("button", { name: /Synthetic Oaks Estates/ })).toBeNull();
  // Clearing the term cancels the in-flight search so late results never appear.
  fireEvent.change(pickerInput, { target: { value: "" } });
  releaseSecond();
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  expect(screen.queryByRole("button", { name: /Synthetic Oaks Estates/ })).toBeNull();
  // On error, no results appear.
  fireEvent.change(pickerInput, { target: { value: "fail" } });
  expect(await screen.findByText("Search down")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Synthetic Oaks Estates/ })).toBeNull();
});

// The two help lists when a read fails, and refused actions from their rows.
const BOTH_LISTS = ALL;
const UNAVAILABLE = () => response({}, { ok: false, status: 503 });
const panelOf = (heading) => screen.getByText(heading).parentElement;
// A list row: the nearest bordered box around one of its buttons.
const rowOf = (button) => button.closest(".ui-card") || button.parentElement.closest(".rounded-sm");

it("a help list whose first read fails says it could not load, with Try again, never reading as empty", async () => {
  let failing = true;
  rawAdminFetch.mockImplementation((path) => {
    if (path.endsWith("/merge-suggestions")) return failing ? UNAVAILABLE() : response(SUGGESTED);
    if (path.endsWith("/unplaced")) return failing ? UNAVAILABLE() : response(UNPLACED);
    return response(BOTH_LISTS);
  });
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await screen.findByText("Synthetic Oaks");
  await waitFor(() => expect(within(panelOf("Possible duplicates")).getByText("Could not load this list.")).toBeInTheDocument());
  failing = false;
  fireEvent.click(within(panelOf("Possible duplicates")).getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Possible duplicates (1)")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Unplaced" }));
  expect(await screen.findByText("Could not load this list.")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("button", { name: "Unplaced (2)" })).toBeInTheDocument();
  expect(screen.queryByText("Could not load this list.")).toBeNull();
});

it("a help list whose refresh fails after a write keeps its rows and says they may be out of date", async () => {
  let failing = false;
  rawAdminFetch.mockImplementation((path, options) => {
    if (path.endsWith("/merge-suggestions")) return failing ? UNAVAILABLE() : response(SUGGESTED);
    if (path.endsWith("/unplaced")) return failing ? UNAVAILABLE() : response(UNPLACED);
    if (options?.method === "POST") { failing = true; return response({ dismissed: true }); }
    return response(BOTH_LISTS);
  });
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  expect(await screen.findByText("Possible duplicates (1)")).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Unplaced (2)" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Not the same" }));
  // The write worked and says so; each list it could not read again stays, marked.
  expect(await screen.findByText("Marked Synthetic Oaks Lwr and Synthetic Oaks as not the same")).toBeInTheDocument();
  expect(within(panelOf("Possible duplicates (1)")).getByText("Could not refresh this list. It may be out of date.")).toBeInTheDocument();
  expect(screen.getByText("Synthetic Oaks Lwr · 2 properties → Synthetic Oaks · 3 properties")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Unplaced (2)" }));
  expect(screen.getByText("Could not refresh this list. It may be out of date.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Link to Heron Pointe at Sample Place" })).toBeInTheDocument();
});

it("a refused home link shows the server's message in that home's row, and a retry that works removes the home", async () => {
  let refuse = true;
  let linked = false;
  rawAdminFetch.mockImplementation((path, options) => {
    if (path.endsWith("/merge-suggestions")) return response(SUGGESTED);
    if (path.endsWith("/unplaced")) return response(linked ? { homes: [UNPLACED.homes[1]] } : UNPLACED);
    if (options?.method === "PUT") {
      if (refuse) return response({ error: "That neighborhood is switched off" }, { ok: false, status: 409 });
      linked = true;
      return response({ id: "p1" });
    }
    return response(BOTH_LISTS);
  });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Unplaced (2)" }));
  const link = await screen.findByRole("button", { name: "Link to Heron Pointe at Sample Place" });
  fireEvent.click(link);
  fireEvent.click(screen.getByRole("button", { name: "Link home" }));
  // Beside the button that failed, once: not under the directory filters.
  expect(await within(rowOf(link)).findByRole("alert")).toHaveTextContent("That neighborhood is switched off");
  expect(screen.getAllByText("That neighborhood is switched off")).toHaveLength(1);
  refuse = false;
  fireEvent.click(link);
  fireEvent.click(screen.getByRole("button", { name: "Link home" }));
  expect(await screen.findByText("Linked 100 Synthetic Way, Lakewood Ranch to Heron Pointe at Sample Place")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Unplaced (1)" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Link to Heron Pointe at Sample Place" })).toBeNull();
  expect(screen.queryByText("That neighborhood is switched off")).toBeNull();
});

it("a refused Not the same shows the server's message in that pair's row", async () => {
  rawAdminFetch.mockImplementation((path) => {
    if (path.endsWith("/merge-suggestions/dismiss")) return response({ error: "Neighborhood not found" }, { ok: false, status: 404 });
    if (path.endsWith("/merge-suggestions")) return response(SUGGESTED);
    return response(MERGE_LIST);
  });
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await screen.findByText("Possible duplicates (1)");
  const notSame = screen.getByRole("button", { name: "Not the same" });
  fireEvent.click(notSame);
  expect(await within(rowOf(notSame)).findByRole("alert")).toHaveTextContent("Neighborhood not found");
  expect(screen.getAllByText("Neighborhood not found")).toHaveLength(1);
});

it("New asks for the neighborhood, then opens it on the boxes of a new entrance", async () => {
  const EMPTY = { id: OTHER_ID, name: "Empty Palms", county: "Manatee", propertyCount: 0, mergedIn: [], entries: [], properties: [] };
  let held = EMPTY;
  rawAdminFetch.mockImplementation((path, options) => {
    if (options?.method === "POST") { held = { ...EMPTY, entries: [entry({ code: "#5511" })] }; return response({ id: "e-new", status: "active" }, { status: 201 }); }
    if (path.includes("picker=1") || path.includes("neighborhood=")) return response({ total: 1, neighborhoods: [held] });
    return response(path.startsWith("/admin/neighborhood-access?") ? ALL : { homes: [], suggestions: [] });
  });
  renderPage();
  await screen.findByRole("button", { name: /^Synthetic Oaks/ });
  const before = listReads().length;
  fireEvent.click(screen.getByRole("button", { name: "New" }));
  fireEvent.change(within(screen.getByRole("dialog", { name: "New entrance" })).getByRole("searchbox", { name: "Neighborhood" }), { target: { value: "palms" } });
  // One without homes says only its county.
  const found = await screen.findByRole("button", { name: /^Empty Palms/ });
  expect(found.textContent).toBe("Empty PalmsManatee");
  fireEvent.click(found);
  const popUp = await screen.findByRole("dialog", { name: "Empty Palms" });
  const boxes = await within(popUp).findByRole("region", { name: "New entrance" });
  expect(within(boxes).getByLabelText("Name")).toHaveValue("Main gate");
  fireEvent.change(within(boxes).getByLabelText("Code"), { target: { value: "#5511" } });
  fireEvent.click(within(popUp).getByRole("button", { name: "Save" }));
  expect(await within(popUp).findByText("#5511")).toBeInTheDocument();
  const post = rawAdminFetch.mock.calls.find(([, o]) => o?.method === "POST");
  expect(post[0]).toBe(`/admin/neighborhood-access/${OTHER_ID}/entries`);
  expect(JSON.parse(post[1].body)).toEqual({ gate_label: "Main gate", access_type: "keypad", gate_location: null, code: "#5511" });
  expect(listReads()).toHaveLength(before + 1);
  // Opened again from its row, it no longer starts on the boxes.
  fireEvent.click(within(popUp).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: /^Sample Pines/ }));
  expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
});

it("Load adds the next page; Missing starts over, keeps the search, and Add opens the boxes of a first entrance", async () => {
  const THIRD = { id: "3a7c1f52-1b7e-4b2d-8f10-3a9b6f1c2d55", name: "Third Grove", county: "Manatee", propertyCount: 1, entries: [entry({ id: "e4" })] };
  const MISSING_HOME = { ...THIRD, name: "Missing Palms", propertyCount: 2, entries: [] };
  const EMPTY = { ...THIRD, id: OTHER_ID, name: "Empty Palms", propertyCount: 0, entries: [], mergedIn: [], properties: [] };
  rawAdminFetch.mockImplementation((path) => {
    if (!path.startsWith("/admin/neighborhood-access?")) return response({ homes: [], suggestions: [] });
    const asked = new URLSearchParams(path.split("?")[1]);
    if (asked.get("neighborhood")) return response({ total: 1, neighborhoods: [EMPTY] });
    if (asked.get("filter") === "missing_codes") {
      if (asked.get("q") === "none") return response({ total: 0, neighborhoods: [] });
      return response({ total: 1, neighborhoods: [asked.get("q") === "empty" ? EMPTY : MISSING_HOME] });
    }
    return response({ total: 3, neighborhoods: asked.get("offset") === "2" ? [THIRD] : ALL.neighborhoods });
  });
  renderPage();
  fireEvent.click(await screen.findByRole("button", { name: "Load" }));
  await waitFor(() => expect(rows("Neighborhoods")).toEqual(["Synthetic Oaks3 properties", "Sample Pines1 property", "Third Grove1 property"]));
  expect(screen.queryByRole("button", { name: "Load" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Missing" }));
  await waitFor(() => expect(rows("No code")).toEqual(["Missing Palms2 propertiesAdd"]));
  expect(screen.getByRole("button", { name: "Missing" })).toHaveAttribute("aria-current", "page");
  expect(listReads().at(-1)[0]).toBe("/admin/neighborhood-access?limit=100&offset=0&filter=missing_codes");

  const box = screen.getByRole("searchbox", { name: "Search people, addresses or neighborhoods" });
  fireEvent.change(box, { target: { value: "empty" } });
  // With no home yet, the row says only its name.
  await waitFor(() => expect(rows("No code")).toEqual(["Empty PalmsAdd"]));
  expect(listReads().at(-1)[0]).toBe("/admin/neighborhood-access?limit=100&offset=0&q=empty&filter=missing_codes");
  fireEvent.click(screen.getByRole("button", { name: "Add to Empty Palms" }));
  const popUp = await screen.findByRole("dialog", { name: "Empty Palms" });
  expect(await within(popUp).findByRole("region", { name: "New entrance" })).toBeInTheDocument();
  fireEvent.click(within(popUp).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.change(box, { target: { value: "none" } });
  expect(await screen.findByText("No matching neighborhoods are missing codes.")).toBeInTheDocument();
});
