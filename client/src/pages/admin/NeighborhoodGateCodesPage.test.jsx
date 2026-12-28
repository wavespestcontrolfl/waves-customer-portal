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

const Address = () => <p data-testid="address">{useLocation().search}</p>;
// What a tapped bell does on a page that is open.
function Bell() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate("/?view=found")}>Bell</button>;
}

function renderPage(url = "/") {
  return render(<MemoryRouter initialEntries={[url]}><Address /><Bell /><NeighborhoodGateCodesPage /></MemoryRouter>);
}

beforeEach(() => {
  rawAdminFetch.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const listReads = () => rawAdminFetch.mock.calls.filter(([path, options]) => !options?.method && path.startsWith("/admin/neighborhood-access?limit="));
const rows = (title) => within(screen.getByRole("region", { name: title })).getAllByRole("listitem").map((row) => row.textContent);

it("lists each neighborhood with its homes in one card, and a row opens its pop-up", async () => {
  rawAdminFetch.mockImplementation((path) => withOne(path));
  renderPage();
  const row = await screen.findByRole("button", { name: /^Synthetic Oaks/ });
  expect(rows("Neighborhoods")).toEqual(["Synthetic Oaks3 properties", "Sample Pines1 property"]);
  expect(listReads().map(([path]) => path)).toEqual(["/admin/neighborhood-access?limit=200&offset=0"]);
  fireEvent.click(row);
  const popUp = await screen.findByRole("dialog", { name: "Synthetic Oaks" });
  expect(await within(popUp).findByText("#4821")).toBeInTheDocument();
  fireEvent.click(within(popUp).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

const ONE = { ...ALL.neighborhoods[0], mergedIn: [], properties: [{ id: "p1", customerId: "c1", customerName: "Pat Sample", address: "1 Synthetic Way", unconfirmed: false }] };
const withOne = (path) => response(path.includes("neighborhood=") ? { total: 1, neighborhoods: [ONE] } : ALL);

it("a link to one neighborhood opens it over the whole list, and Close drops the link", async () => {
  rawAdminFetch.mockImplementation(withOne);
  renderPage(`/?tab=gate-codes&neighborhood=${ONE_ID}`);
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
});

it("a code under Review opens its neighborhood over it, and what changes there is read again under Review", async () => {
  let waits = true;
  const pines = () => ({ ...ALL.neighborhoods[1], entries: [entry({ id: "e2", gateLabel: "North gate", status: waits ? "needs_confirm" : "active" })] });
  rawAdminFetch.mockImplementation((path, options) => {
    if (options?.method) { waits = false; return response({ id: "e2", status: "active" }); }
    if (path.endsWith("/merge-suggestions")) return response({ suggestions: [] });
    if (path.includes("neighborhood=")) return response({ total: 1, neighborhoods: [{ ...pines(), mergedIn: [], properties: [] }] });
    if (path.includes("filter=needs_confirm")) return response({ total: 1, neighborhoods: waits ? [pines()] : [] });
    return response(ALL);
  });
  renderPage("/?tab=gate-codes&view=review");
  fireEvent.click(await screen.findByRole("link", { name: /^Sample Pines/ }));
  const popUp = await screen.findByRole("dialog", { name: "Sample Pines" });
  fireEvent.click(await within(popUp).findByRole("button", { name: "Confirm North gate" }));
  expect(await screen.findByText("Nothing to review.")).toBeInTheDocument();
  fireEvent.click(within(popUp).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("button", { name: "Review" })).toHaveAttribute("aria-current", "page");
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

// ---- The views are in the address, so a bell can link to one ----

const VIEW_NAMES = ["Neighborhoods", "Review", "Missing", "Entrances"];
const shownView = () => VIEW_NAMES.filter((name) => screen.getByRole("button", { name }).getAttribute("aria-current") === "page");

it.each([
  ["", "Neighborhoods"], ["review", "Review"], ["missing", "Missing"], ["entrances", "Entrances"], ["anything", "Neighborhoods"],
  // What bells and older links call them.
  ["found", "Review"], ["unplaced", "Review"], ["needs_confirm", "Review"], ["missing_codes", "Missing"], ["gates", "Entrances"],
])("the address says which view shows (%s)", async (asked, shown) => {
  rawAdminFetch.mockImplementation((path) => response(path.startsWith("/admin/community-gates") ? { communities: [] } : ALL));
  renderPage(`/?view=${asked}`);
  await waitFor(() => expect(rawAdminFetch).toHaveBeenCalled());
  expect(shownView()).toEqual([shown]);
});

it("a view that is tapped goes into the address, and Neighborhoods takes it out", async () => {
  rawAdminFetch.mockImplementation(() => response(ALL));
  renderPage("/?tab=gate-codes&view=found");
  fireEvent.click(screen.getByRole("button", { name: "Missing" }));
  expect(screen.getByTestId("address").textContent).toBe("?tab=gate-codes&view=missing");
  fireEvent.click(screen.getByRole("button", { name: "Neighborhoods" }));
  expect(screen.getByTestId("address").textContent).toBe("?tab=gate-codes");
});

it("under Entrances the plus button picks the neighborhood, then asks for one on the map; Scan stands beside it only there", async () => {
  let scanned = false;
  rawAdminFetch.mockImplementation((path) => {
    if (path.endsWith("/mine")) { scanned = true; return response({ gatesInserted: 1, gatesUpdated: 0 }); }
    return response(path.startsWith("/admin/community-gates") ? { communities: scanned ? [{ id: ONE_ID, name: "Synthetic Oaks", gates: [{ id: "g1", label: "Found gate", accessKind: "keypad", status: "observed", entryOk: true, exitOk: true, lat: 27.4, lng: -82.4 }] }] : [] } : ALL);
  });
  renderPage();
  await screen.findByRole("region", { name: "Neighborhoods" });
  expect(screen.queryByRole("button", { name: "Scan" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Entrances" }));
  // No entrance anywhere: once it has loaded the view says nothing. The button above is the way in.
  await waitFor(() => expect(screen.queryByText("Loading")).toBeNull());
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("button", { name: "New entrance" })).toHaveTextContent(/^Entrance$/);
  fireEvent.click(screen.getByRole("button", { name: "New entrance" }));
  fireEvent.change(within(screen.getByRole("dialog", { name: "New entrance" })).getByRole("searchbox", { name: "Neighborhood" }), { target: { value: "oaks" } });
  fireEvent.click(await screen.findByRole("button", { name: /^Synthetic Oaks/ }));
  const popUp = within(await screen.findByRole("dialog", { name: "New entrance" }));
  expect(popUp.getByLabelText("Map point")).toHaveValue("");
  expect(popUp.getByText("Synthetic Oaks")).toBeInTheDocument();
  fireEvent.click(popUp.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Scan" }));
  expect(await screen.findByText("1 new entrance.")).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Verify Found gate" })).toBeInTheDocument();
});

it("with no neighborhood on file the whole list says nothing about codes; Missing says that none lacks one", async () => {
  rawAdminFetch.mockImplementation(() => response({ total: 0, neighborhoods: [], homes: [] }));
  renderPage();
  await waitFor(() => expect(listReads()).toHaveLength(1));
  await waitFor(() => expect(screen.queryByText("Loading")).toBeNull());
  expect(screen.queryByText("No neighborhood is missing a code.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Missing" }));
  expect(await screen.findByText("No neighborhood is missing a code.")).toBeInTheDocument();
});

it("a bell's link on a page that is open reads its lists again, each time; opening a neighborhood does not", async () => {
  const pines = { ...ALL.neighborhoods[1], mergedIn: [], properties: [] };
  rawAdminFetch.mockImplementation((path) => response(path.includes("neighborhood=") ? { total: 1, neighborhoods: [pines] } : ALL));
  renderPage();
  await screen.findByRole("region", { name: "Neighborhoods" });
  const reads = () => rawAdminFetch.mock.calls.filter(([path]) => path.startsWith("/admin/access-codes/found")).length;
  expect(reads()).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Bell" }));
  await screen.findByRole("region", { name: "Codes to confirm" });
  const first = reads();
  fireEvent.click(screen.getByRole("button", { name: "Bell" }));
  await waitFor(() => expect(reads()).toBe(first + 1));
  fireEvent.click(screen.getAllByRole("link", { name: /^Sample Pines/ })[0]);
  await screen.findByRole("dialog", { name: "Sample Pines" });
  expect(reads()).toBe(first + 1);
});

// Neighborhood merge (owner 2026-10-25).
const MERGE_LIST = {
  total: 1,
  neighborhoods: [{ ...ALL.neighborhoods[0], mergedIn: [] }],
};
const SUGGESTED = {
  suggestions: [{
    source: { id: "n7", name: "Synthetic Oaks Lwr", county: "Manatee", propertyCount: 2, liveEntries: 0 },
    target: { id: "n1", name: "Synthetic Oaks", county: "Manatee", propertyCount: 3, liveEntries: 1 },
  }],
};

it("the bell about two neighborhoods that may be one place opens Review, where they are", async () => {
  rawAdminFetch.mockImplementation((path) => response(path.endsWith("/merge-suggestions") ? SUGGESTED : MERGE_LIST));
  renderPage("/?tab=gate-codes&view=review");
  expect(await screen.findByRole("button", { name: "Review Synthetic Oaks Lwr and Synthetic Oaks" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Review" })).toHaveAttribute("aria-current", "page");
});

it("uses a single clean search box with no placeholder or Shared access clutter", async () => {
  rawAdminFetch.mockImplementation(() => response(ALL));
  renderPage();
  await screen.findByText("Synthetic Oaks");
  expect(screen.queryByText(/Shared access for each neighborhood/i)).toBeNull();
  expect(screen.queryByText("Search people, addresses or neighborhoods")).toBeNull();
  const box = screen.getByRole("searchbox", { name: "Search people, addresses or neighborhoods" });
  expect(box).toHaveAttribute("placeholder", "Search");
  fireEvent.change(box, { target: { value: "4455 Example" } });
  await waitFor(() => expect(rawAdminFetch.mock.calls.some(([p]) => p.includes("q=4455+Example") || p.includes("q=4455%20Example"))).toBe(true));
  // The search finds a home that is in no neighborhood yet, also from here.
  expect(rawAdminFetch.mock.calls.filter(([p]) => p.endsWith("/unplaced"))).toHaveLength(1);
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
  fireEvent.click(screen.getByRole("button", { name: "New entrance" }));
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

it("Missing lists the ones without a code, keeps the search, and Add opens the boxes of a first entrance", async () => {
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
    return response(ALL);
  });
  renderPage();
  await screen.findByRole("region", { name: "Neighborhoods" });
  const askedLast = () => rawAdminFetch.mock.calls.map(([path]) => path).filter((path) => path.includes("filter=")).at(-1);
  fireEvent.click(screen.getByRole("button", { name: "Missing" }));
  await waitFor(() => expect(rows("No code")).toEqual(["Missing Palms2 propertiesAdd"]));
  expect(screen.getByRole("button", { name: "Missing" })).toHaveAttribute("aria-current", "page");
  expect(askedLast()).toBe("/admin/neighborhood-access?filter=missing_codes&limit=200&offset=0");

  const box = screen.getByRole("searchbox", { name: "Search people, addresses or neighborhoods" });
  fireEvent.change(box, { target: { value: "empty" } });
  // With no home yet, the row says only its name.
  await waitFor(() => expect(rows("No code")).toEqual(["Empty PalmsAdd"]));
  expect(askedLast()).toBe("/admin/neighborhood-access?q=empty&filter=missing_codes&limit=200&offset=0");
  fireEvent.click(screen.getByRole("button", { name: "Add to Empty Palms" }));
  const popUp = await screen.findByRole("dialog", { name: "Empty Palms" });
  expect(await within(popUp).findByRole("region", { name: "New entrance" })).toBeInTheDocument();
  fireEvent.click(within(popUp).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.change(box, { target: { value: "none" } });
  expect(await screen.findByText("Nothing matches.")).toBeInTheDocument();
});

it("shows a technician only the neighborhoods on their route, with no office views or New", async () => {
  rawAdminFetch.mockImplementation(() => response({ total: 1, neighborhoods: [{ id: ONE_ID, name: "Synthetic Oaks", county: "Manatee", mergedIn: [], entries: [entry()] }] }));
  render(<MemoryRouter initialEntries={["/?view=review"]}><GateCodesTab isAdmin={false} renderHubHeader={(own) => <AdminCommandHeader title="Schedule" {...own} />} /></MemoryRouter>);
  expect(await screen.findByRole("button", { name: /^Synthetic Oaks/ })).toBeInTheDocument();
  expect(rows("Neighborhoods")).toEqual(["Synthetic OaksManatee County"]);
  expect(screen.queryByRole("button", { name: /New|Review|Missing|Entrances/ })).toBeNull();
  fireEvent.change(screen.getByRole("searchbox", { name: "Search neighborhoods" }), { target: { value: "oaks" } });
  await waitFor(() => expect(rawAdminFetch.mock.calls.at(-1)[0]).toBe("/admin/neighborhood-access/mine?q=oaks&limit=200&offset=0"));
  expect(rawAdminFetch.mock.calls.every(([path]) => path.startsWith("/admin/neighborhood-access/mine?"))).toBe(true);
});

it("gives a technician the 48 px control size on the page and in the pop-up; the office keeps its own", async () => {
  const size = (control) => control.closest("[data-ui-density]").dataset.uiDensity;
  rawAdminFetch.mockImplementation(() => response({ total: 1, neighborhoods: [{ id: ONE_ID, name: "Synthetic Oaks", county: "Manatee", mergedIn: [], entries: [entry()] }] }));
  const { unmount } = render(<MemoryRouter><GateCodesTab isAdmin={false} renderHubHeader={(own) => <AdminCommandHeader title="Schedule" {...own} />} /></MemoryRouter>);
  expect(size(screen.getByRole("searchbox", { name: "Search neighborhoods" }))).toBe("touch");
  fireEvent.click(await screen.findByRole("button", { name: /^Synthetic Oaks/ }));
  expect(size(await screen.findByRole("button", { name: "Edit" }))).toBe("touch");
  unmount();
  rawAdminFetch.mockImplementation(withOne);
  renderPage();
  expect(size(screen.getByRole("searchbox", { name: "Search people, addresses or neighborhoods" }))).toBe("comfortable");
  fireEvent.click(await screen.findByRole("button", { name: /^Synthetic Oaks/ }));
  expect(size(await screen.findByRole("button", { name: "Edit" }))).toBe("comfortable");
});
