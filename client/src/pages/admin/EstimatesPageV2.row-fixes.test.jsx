// @vitest-environment jsdom
// Estimates list row actions: in-app confirms and notices in place of the browser's own pop-ups, link and send
// actions on live quotes only, the phone's Follow up and AI draft review, the "Sending" label, and invoice mode
// taking "Send booking link" away without a reload.
import React from "react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EstimatesPageV2 from "./EstimatesPageV2";

vi.mock("../../components/admin/customer360/CustomerSmsPanel", () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));
vi.mock("../../hooks/useFeatureFlag", () => ({ useFeatureFlag: () => false }));
vi.mock("../../components/schedule/CreateAppointmentModal", () => ({
  default: ({ defaultEstimateId, defaultCustomer }) => (
    <div role="dialog" aria-label="New appointment">{`${defaultEstimateId} ${defaultCustomer.first_name}/${defaultCustomer.last_name}`}</div>
  ),
}));

const DAY = 24 * 3600000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

function quote(id, name, extra = {}) {
  return {
    id,
    token: `token-${id}`,
    status: "sent",
    customerId: `customer-${id}`,
    customerName: name,
    customerPhone: "+19415550101",
    address: "1 Fixture Avenue",
    monthlyTotal: 40,
    createdAt: ago(3 * DAY),
    sentAt: ago(2 * DAY),
    serviceLines: [],
    ...extra,
  };
}

function response(body, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body, clone() { return this; } };
}

let listRows;
let draftRows;
let archivedRows;
let requests;
let failArchive;

function renderPage(width, query = "") {
  window.innerWidth = width;
  return render(
    <MemoryRouter initialEntries={[`/admin/pipeline${query}`]}>
      <EstimatesPageV2 />
    </MemoryRouter>,
  );
}
const rowOf = (container, id) => container.querySelector(`[data-person="customer:customer-${id}"]`)
  || container.querySelector(`[data-person="phone:9415550101"]`);
const rowShown = (container, id) => waitFor(() => expect(rowOf(container, id)).not.toBeNull());
async function openMenu(container, id) {
  const history = within(rowOf(container, id)).getByRole("button", { name: "History" });
  if (history.getAttribute("aria-expanded") === "false") fireEvent.click(history);
  fireEvent.click(await within(rowOf(container, id)).findByRole("button", { name: /^Actions for estimate / }));
  return screen.findByRole("dialog", { name: "Actions" });
}
const listReads = () => globalThis.fetch.mock.calls.filter(([url]) => String(url).includes("list=quotes")).length;

beforeEach(() => {
  listRows = [];
  draftRows = [];
  archivedRows = [];
  requests = [];
  failArchive = false;
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, init = {}) => {
      const parsed = new URL(String(url), "http://fixture.invalid");
      if (init.method) {
        requests.push({ method: init.method, path: parsed.pathname, body: init.body ? JSON.parse(init.body) : null });
      }
      if (init.method === "PATCH") {
        // As on the server: invoice mode decides whether the booking link applies.
        const id = parsed.pathname.split("/").pop();
        const body = JSON.parse(init.body);
        listRows = listRows.map((r) => (r.id === id
          ? { ...r, ...body, ...("billByInvoice" in body ? { bookingLinkEligible: !body.billByInvoice } : {}) }
          : r));
        return response({ success: true });
      }
      if (init.method === "POST" && parsed.pathname.endsWith("/archive")) {
        return failArchive ? response({ error: "Archive refused" }, false) : response({ success: true });
      }
      if (parsed.pathname === "/api/admin/estimates") {
        if (parsed.searchParams.has("selectedQuote")) return response({ estimates: listRows });
        if (parsed.searchParams.get("archived") === "only") return response({ estimates: archivedRows });
        if (parsed.searchParams.get("list") === "quotes") {
          const won = archivedRows.filter((row) => row.status === "accepted");
          return response({ estimates: [...listRows, ...draftRows, ...won], truncated: false });
        }
        return response({ estimates: [] });
      }
      return response({ resolved: 0, drafted: 0, sources: [] });
    }),
  );
});

afterEach(() => {
  cleanup();
  delete navigator.clipboard;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const searchBox = () => screen.getByRole("searchbox", { name: "Search" });
const type = (value) => fireEvent.change(searchBox(), { target: { value } });

it("Follow up shows on waiting quotes under Awaiting, opened or not, not only under All", async () => {
  listRows = [
    quote("aw-1", "Waiting Customer"),
    quote("fu-1", "Opened Customer", { status: "viewed", viewedAt: ago(DAY) }),
  ];
  const { container } = renderPage(390);
  await rowShown(container, "aw-1");
  type("awaiting");
  await rowShown(container, "aw-1");
  expect(within(rowOf(container, "aw-1")).getByRole("button", { name: "Follow up" })).toBeInTheDocument();
  expect(within(rowOf(container, "fu-1")).getByRole("button", { name: "Follow up" })).toBeInTheDocument();
});

it("Copy estimate link copies a live quote's link and says so", async () => {
  const writeText = vi.fn().mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  listRows = [quote("live-1", "Live Customer")];
  const { container } = renderPage(1440);
  await rowShown(container, "live-1");
  fireEvent.click(within(await openMenu(container, "live-1")).getByRole("button", { name: "Copy" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/estimate/token-live-1`));
  expect(await screen.findByText("Estimate link copied.")).toBeInTheDocument();
});

it("an archived quote offers no link to copy and no send; an archived draft can still be deleted", async () => {
  listRows = [quote("live-1", "Live Customer")];
  archivedRows = [
    quote("arch-sent", "Archived Sent", { archivedAt: ago(DAY) }),
    quote("arch-draft", "Archived Draft", { status: "draft", sentAt: null, archivedAt: ago(DAY) }),
  ];
  const { container } = renderPage(1440);
  await rowShown(container, "live-1");
  type("archived");
  // The server refuses to send an archived quote, but deletes a never-sent draft archived or not.
  for (const [id, deletable] of [["arch-sent", false], ["arch-draft", true]]) {
    await rowShown(container, id);
    const row = within(rowOf(container, id));
    expect(row.queryByRole("button", { name: /^(Send|Resend|Retry sending)$/ })).not.toBeInTheDocument();
    const menu = await openMenu(container, id);
    expect(within(menu).queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("button", { name: /^(Send|Resend|Retry sending) estimate$/ })).not.toBeInTheDocument();
    expect(Boolean(within(menu).queryByRole("button", { name: "Delete draft" }))).toBe(deletable);
    fireEvent.click(within(menu).getByRole("button", { name: "Close actions menu" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Actions" })).not.toBeInTheDocument());
  }
});

it("a draft the assistant wrote offers AI draft review in its menu", async () => {
  draftRows = [quote("ai-1", "Agent Draft", {
    status: "draft",
    sentAt: null,
    source: "ai_agent",
    agentDraftReview: { reasoning: "Quarterly pest fits the request.", assumptions: [], uncertainty: [] },
  })];
  const { container } = renderPage(390);
  await rowShown(container, "ai-1");
  fireEvent.click(within(await openMenu(container, "ai-1")).getByRole("button", { name: "AI draft review" }));
  expect(await screen.findByRole("dialog", { name: "AI draft review" })).toHaveTextContent("Quarterly pest fits the request.");
});

it("a quote that is being sent reads Sending, not Draft", async () => {
  listRows = [quote("snd-1", "Sending Customer", { status: "sending", sentAt: null })];
  const { container } = renderPage(1440);
  await rowShown(container, "snd-1");
  expect(within(rowOf(container, "snd-1")).getAllByText("Sending").length).toBeGreaterThan(0);
  expect(within(rowOf(container, "snd-1")).queryByText("Draft")).not.toBeInTheDocument();
});

it("turning invoice mode on asks first, then the list asks the server again and Send booking link leaves", async () => {
  listRows = [quote("inv-1", "Invoice Customer", {
    status: "viewed",
    viewedAt: ago(DAY),
    billByInvoice: false,
    bookingLinkEligible: true,
  })];
  const { container } = renderPage(1440);
  await rowShown(container, "inv-1");
  const menu = await openMenu(container, "inv-1");
  expect(within(menu).getByRole("button", { name: "Send booking link" })).toBeInTheDocument();
  fireEvent.click(within(menu).getByRole("switch", { name: "Bill by invoice, due when they accept" }));
  const reads = listReads();
  fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
  await waitFor(() => expect(requests).toContainEqual({
    method: "PATCH",
    path: "/api/admin/estimates/inv-1",
    body: { billByInvoice: true },
  }));
  await waitFor(() => expect(listReads()).toBeGreaterThan(reads));
  // The menu stays open and its slider moves once the save is in.
  const after = screen.getByRole("dialog", { name: "Actions" });
  await waitFor(() => expect(within(after).getByRole("switch", { name: "Bill by invoice, due when they accept" })).toBeChecked());
  expect(within(after).queryByRole("button", { name: "Send booking link" })).not.toBeInTheDocument();
});

it("Offer one-time option slides once it is saved; a refused save leaves it off, closes the menu and says why", async () => {
  listRows = [quote("one-1", "Option Customer", { status: "viewed", viewedAt: ago(DAY) })];
  const { container } = renderPage(1440);
  await rowShown(container, "one-1");
  const serve = globalThis.fetch.getMockImplementation();
  globalThis.fetch.mockImplementation(async (url, init = {}) =>
    (init.method === "PATCH" ? response({ error: "Save refused" }, false) : serve(url, init)));
  const option = (menu) => within(menu).getByRole("switch", { name: "Offer one-time option" });
  fireEvent.click(option(await openMenu(container, "one-1")));
  expect(await screen.findByText("Failed to update one-time option: Save refused")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Actions" })).not.toBeInTheDocument());

  globalThis.fetch.mockImplementation(serve);
  const menu = await openMenu(container, "one-1");
  expect(option(menu)).not.toBeChecked();
  fireEvent.click(option(menu));
  await waitFor(() => expect(option(menu)).toBeChecked());
  expect(menu).toBeInTheDocument();
});

it("Archive asks in the in-app confirm: Cancel archives nothing, and a refused archive says why", async () => {
  listRows = [quote("arc-1", "Archive Customer", { status: "viewed", viewedAt: ago(DAY) })];
  const { container } = renderPage(1440);
  await rowShown(container, "arc-1");
  fireEvent.click(within(await openMenu(container, "arc-1")).getByRole("button", { name: "Archive" }));
  const ask = await screen.findByRole("dialog", { name: "Confirmation" });
  expect(ask).toHaveTextContent('Archive this viewed estimate? Search "archived" to find it again.');
  fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirmation" })).not.toBeInTheDocument());
  expect(requests.filter((r) => r.path.endsWith("/archive"))).toEqual([]);

  failArchive = true;
  fireEvent.click(within(await openMenu(container, "arc-1")).getByRole("button", { name: "Archive" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Archive" }));
  expect(await screen.findByText("Archive failed: Archive refused")).toBeInTheDocument();
  expect(requests.filter((r) => r.path.endsWith("/archive"))).toHaveLength(1);
});

it("Flag as urgent saves and shows Urgent on the row; a refused save says why and shows none", async () => {
  listRows = [quote("urg-1", "Urgent Customer")];
  const { container } = renderPage(390);
  await rowShown(container, "urg-1");
  const serve = globalThis.fetch.getMockImplementation();
  globalThis.fetch.mockImplementation(async (url, init = {}) =>
    (init.method === "PATCH" ? response({ error: "Save refused" }, false) : serve(url, init)));
  fireEvent.click(within(await openMenu(container, "urg-1")).getByRole("button", { name: "Flag as urgent" }));
  expect(await screen.findByText(/Failed to update priority/)).toBeInTheDocument();
  expect(within(rowOf(container, "urg-1")).queryAllByText("Urgent")).toHaveLength(0);

  globalThis.fetch.mockImplementation(serve);
  fireEvent.click(within(await openMenu(container, "urg-1")).getByRole("button", { name: "Flag as urgent" }));
  await waitFor(() => expect(within(rowOf(container, "urg-1")).getAllByText("Urgent").length).toBeGreaterThan(0));
  expect(requests).toContainEqual({ method: "PATCH", path: "/api/admin/estimates/urg-1", body: { isPriority: true } });
});

it("Schedule opens a new appointment on the quote, also for a lead with no customer record", async () => {
  listRows = [quote("sch-1", "Lead Van Person", { customerId: null })];
  const { container } = renderPage(390);
  await rowShown(container, "sch-1");
  fireEvent.click(within(await openMenu(container, "sch-1")).getByRole("button", { name: "Schedule" }));
  expect(await screen.findByRole("dialog", { name: "New appointment" })).toHaveTextContent("sch-1 Lead/Van Person");
});

it("Mark lost opens the lost-reason dialog and changes nothing by itself", async () => {
  listRows = [quote("lost-1", "Lost Customer")];
  const { container } = renderPage(390);
  await rowShown(container, "lost-1");
  fireEvent.click(within(await openMenu(container, "lost-1")).getByRole("button", { name: "Lost" }));
  expect(await screen.findByRole("dialog", { name: /lost/i })).toHaveTextContent("Lost Customer");
  expect(requests).toEqual([]);
});

it("Follow up leaves once staff followed up, and returns when the customer opens the quote again", async () => {
  const opened = { status: "viewed", viewedAt: ago(DAY), lastViewedAt: ago(DAY) };
  listRows = [
    quote("texted", "Texted Customer", { ...opened, lastStaffFollowUpAt: ago(DAY / 2) }),
    quote("called", "Called Customer", { lastCalledAt: ago(DAY) }),
    quote("nudged", "Nudged Customer", { ...opened, lastFollowUpAt: ago(DAY / 2) }),
    quote("reopened", "Reopened Customer", { ...opened, lastViewedAt: ago(DAY / 4), lastStaffFollowUpAt: ago(DAY / 2) }),
  ];
  const { container } = renderPage(1440);
  await rowShown(container, "texted");
  const shows = (id) => Boolean(within(rowOf(container, id)).queryByRole("button", { name: "Follow up" }));
  expect(["texted", "called", "nudged", "reopened"].map(shows)).toEqual([false, false, true, true]);
  // The quotes are still waiting for an answer.
  type("awaiting");
  expect(container.querySelectorAll("[data-person]")).toHaveLength(4);
});

it("an older estimate can still be followed up from its own menu when a newer draft speaks for the row", async () => {
  const same = { customerId: "customer-out" };
  listRows = [quote("out", "Ann Customer", { ...same, status: "viewed", viewedAt: ago(DAY), lastViewedAt: ago(DAY) })];
  draftRows = [quote("new", "Ann Customer", { ...same, status: "draft", sentAt: null, createdAt: ago(DAY / 2) })];
  const { container } = renderPage(1440);
  await rowShown(container, "out");
  const row = within(rowOf(container, "out"));
  expect(row.queryByRole("button", { name: "Follow up" })).toBeNull();
  fireEvent.click(row.getByRole("button", { name: "History" }));
  const menus = await row.findAllByRole("button", { name: /^Actions for estimate / });
  expect(menus).toHaveLength(2);
  const offers = [];
  for (const menu of menus) {
    fireEvent.click(menu);
    const actions = await screen.findByRole("dialog", { name: "Actions" });
    offers.push(Boolean(within(actions).queryByRole("button", { name: "Follow up" })));
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Actions" })).toBeNull());
  }
  expect(offers.sort()).toEqual([false, true]);
});

it("an accepted quote leaves All once its own visit is booked, stays under Won, and search still finds it", async () => {
  listRows = [
    quote("booked", "Booked Customer", { status: "accepted", acceptedAt: ago(DAY), visitBooked: true }),
    quote("unbooked", "Unbooked Customer", { status: "accepted", acceptedAt: ago(DAY), visitBooked: false, needsScheduling: true }),
  ];
  const { container } = renderPage(1440);
  await rowShown(container, "unbooked");
  expect(rowOf(container, "booked")).toBeNull();
  type("won");
  await rowShown(container, "booked");
  type("");
  await waitFor(() => expect(rowOf(container, "booked")).toBeNull());
  fireEvent.change(screen.getAllByRole("searchbox")[0], { target: { value: "Booked Customer" } });
  await rowShown(container, "booked");
});

it("a link to a booked quote opens it", async () => {
  listRows = [quote("booked", "Booked Customer", { status: "accepted", acceptedAt: ago(DAY), visitBooked: true })];
  const { container } = renderPage(1440, "?tab=estimates&estimateId=booked");
  await rowShown(container, "booked");
});

it("Won and Lost on a row are the estimate's own, and a lead is won or lost with it", async () => {
  const lead = { id: "lead-1", first_name: "Lead", last_name: "Customer", status: "estimate_sent", updated_at: "2026-12-20T12:00:00Z", estimate_id: "won-1", customer_id: "customer-won-1" };
  listRows = [quote("won-1", "Lead Customer", { leadId: "lead-1", leadStatus: "estimate_sent" })];
  const serve = globalThis.fetch.getMockImplementation();
  globalThis.fetch.mockImplementation(async (url, init = {}) => (
    String(url).includes("/admin/leads?") ? response({ leads: [lead], total: 1 }) : serve(url, init)));
  renderPage(1440);
  const stage = await screen.findByRole("combobox", { name: "Stage for Lead Customer" });
  expect(stage).toHaveValue("estimate_sent");
  fireEvent.change(stage, { target: { value: "lost" } });
  fireEvent.click(await screen.findByLabelText("Too expensive"));
  fireEvent.click(screen.getByRole("button", { name: "Lost" }));
  await waitFor(() => expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["PATCH /api/admin/estimates/won-1", "POST /api/admin/leads/lead-1/lost"]));
  expect(requests[1].body).toEqual({ reason: "price", seen_status: "estimate_sent", seen_updated_at: lead.updated_at });
});

it.each(["", "?tab=estimates&selectedQuote=two-1"])("keeps the lead open when the person has another estimate out %s", async (query) => {
  const lead = { id: "lead-1", first_name: "Lead", last_name: "Customer", status: "estimate_sent", updated_at: "2026-12-20T12:00:00Z", customer_id: "c1" };
  listRows = [quote("two-1", "Lead Customer", { customerId: "c1", leadId: "lead-1" }), quote("two-2", "Lead Customer", { customerId: "c1", createdAt: ago(9 * DAY) })];
  const serve = globalThis.fetch.getMockImplementation();
  globalThis.fetch.mockImplementation(async (url, init = {}) => (
    String(url).includes("/admin/leads?") ? response({ leads: [lead], total: 1 }) : serve(url, init)));
  const { container } = renderPage(1440, query);
  await waitFor(() => expect(container.querySelector('[data-person="lead:lead-1"]')).not.toBeNull());
  fireEvent.change(await screen.findByRole("combobox", { name: "Stage for Lead Customer" }), { target: { value: "lost" } });
  fireEvent.click(await screen.findByLabelText("Too expensive"));
  const before = listReads();
  fireEvent.click(screen.getByRole("button", { name: "Lost" }));
  await waitFor(() => expect(listReads()).toBeGreaterThan(before)); // read again once everything is saved
  expect(requests.map((r) => r.path)).toEqual(["/api/admin/estimates/two-1"]);
  expect(container.querySelectorAll("[data-person]")).toHaveLength(1);
});

// The leads as the server answers: a search for a list's words finds none of them.
function serveLeads(leads) {
  const serve = globalThis.fetch.getMockImplementation();
  const reads = [];
  globalThis.fetch.mockImplementation(async (url, init = {}) => {
    if (!String(url).includes("/admin/leads?")) return serve(url, init);
    const search = new URL(String(url), "http://fixture.invalid").searchParams.get("search");
    reads.push(search);
    const found = leads().filter((lead) => !search || lead.first_name.toLowerCase().includes(search.toLowerCase()));
    return response({ leads: found, total: found.length });
  });
  return reads;
}
const leadFor = (id, name, extra = {}) => ({ id: `lead-${id}`, first_name: name, last_name: "Customer", status: "estimate_sent", updated_at: `at-${id}`, customer_id: `customer-${id}`, first_contact_at: ago(5 * DAY), ...extra });
const toCall = (id, name) => quote(id, `${name} Customer`, { viewedAt: ago(26 * 3600000), status: "viewed", customerPhone: `+1941555010${id}`, lastCallOutcome: null });

it("closes each person's own lead when two call results are saved at once, also from a link", async () => {
  listRows = [toCall("1", "Ann"), toCall("2", "Bea")];
  serveLeads(() => [leadFor("1", "Ann"), leadFor("2", "Bea")]);
  const serve = globalThis.fetch.getMockImplementation();
  let finishAnn;
  globalThis.fetch.mockImplementation(async (url, init = {}) => {
    if (!String(url).endsWith("/call-outcome")) return serve(url, init);
    if (String(url).includes("/1/")) await new Promise((done) => { finishAnn = done; });
    return response({ callOutcome: { outcome: "not_interested", at: ago(0) } });
  });
  const { container } = renderPage(1440, "?view=call_today");
  const row = (id) => container.querySelector(`[data-person="lead:lead-${id}"]`);
  await waitFor(() => { expect(row("1")).not.toBeNull(); expect(row("2")).not.toBeNull(); });
  fireEvent.click(within(row("1")).getByRole("button", { name: "Not interested" }));
  await waitFor(() => expect(finishAnn).toBeTruthy());
  fireEvent.click(within(row("2")).getByRole("button", { name: "No answer" }));
  finishAnn();
  fireEvent.click(await screen.findByLabelText("Too expensive"));
  fireEvent.click(screen.getByRole("button", { name: "Lost" }));
  await waitFor(() => expect(requests.map((r) => r.path)).toEqual(["/api/admin/estimates/1", "/api/admin/leads/lead-1/lost"]));
});

it("orders every open lead when an order is typed, and looks only for the other words", async () => {
  const reads = serveLeads(() => [leadFor("1", "Ann", { first_contact_at: ago(DAY) }), leadFor("2", "Bea", { first_contact_at: ago(9 * DAY) })]);
  const { container } = renderPage(1440);
  const shown = () => [...container.querySelectorAll("[data-person]")].map((row) => row.dataset.person);
  await waitFor(() => expect(shown()).toEqual(["lead:lead-1", "lead:lead-2"]));
  type("oldest");
  await waitFor(() => expect(shown()).toEqual(["lead:lead-2", "lead:lead-1"]));
  type("Oldest ann");
  await waitFor(() => expect(shown()).toEqual(["lead:lead-1"]));
  expect(new Set(reads)).toEqual(new Set([null, "ann"]));
});

it("a typed period keeps the leads that came in during it, with or without a name", async () => {
  const reads = serveLeads(() => [leadFor("1", "Ann", { first_contact_at: ago(2 * DAY) }), leadFor("2", "Bea", { first_contact_at: ago(20 * DAY) })]);
  const { container } = renderPage(1440);
  const shown = () => [...container.querySelectorAll("[data-person]")].map((row) => row.dataset.person);
  await waitFor(() => expect(shown()).toHaveLength(2));
  type("7 days");
  await waitFor(() => expect(shown()).toEqual(["lead:lead-1"]));
  type("Bea last 30 days");
  await waitFor(() => expect(shown()).toEqual(["lead:lead-2"]));
  type("bea 7 days");
  await waitFor(() => expect(shown()).toEqual([]));
  expect(reads.filter((search) => /day/i.test(search || ""))).toEqual([]);
});

it("a deleted lead leaves its estimate on a row of its own", async () => {
  let leads = [leadFor("1", "Ann")];
  listRows = [toCall("1", "Ann")];
  serveLeads(() => leads);
  const { container } = renderPage(1440, "?view=call_today");
  await waitFor(() => expect(container.querySelector('[data-person="lead:lead-1"]')).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete lead" }));
  leads = [];
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete lead" }));
  await rowShown(container, "1");
  expect(container.querySelector('[data-person="lead:lead-1"]')).toBeNull();
});

it("a lead with no phone is called and texted at its estimate's", async () => {
  listRows = [quote("1", "Ann Customer")];
  serveLeads(() => [leadFor("1", "Ann", { phone: null, email: "ann@example.invalid" })]);
  renderPage(1440);
  await screen.findByRole("combobox", { name: "Stage for Ann Customer" });
  expect(await screen.findByRole("button", { name: "Call" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Text" })).toBeEnabled();
});
