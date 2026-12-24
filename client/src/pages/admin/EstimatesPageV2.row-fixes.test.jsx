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
vi.mock("./WinLossSlicesCard", () => ({ default: () => null }));
vi.mock("./SourcePerformanceCard", () => ({ default: () => null }));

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
    <MemoryRouter initialEntries={[`/admin/pipeline?tab=estimates${query}`]}>
      <EstimatesPageV2 />
    </MemoryRouter>,
  );
}
const rowOf = (container, id) => container.querySelector(`[data-estimate-id="${id}"]`);
const rowShown = (container, id) => waitFor(() => expect(rowOf(container, id)).not.toBeNull());
async function openMenu(container, id) {
  fireEvent.click(within(rowOf(container, id)).getByRole("button", { name: /^Actions for / }));
  return screen.findByRole("dialog", { name: "Actions" });
}
const listReads = () => globalThis.fetch.mock.calls.filter(([url]) => String(url).includes("sentOnly=1")).length;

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
        if (parsed.searchParams.get("archived") === "only") return response({ estimates: archivedRows });
        if (parsed.searchParams.get("status") === "draft") return response({ estimates: draftRows });
        if (parsed.searchParams.get("sentOnly") === "1") return response({ estimates: listRows, truncated: false });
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

it("(mobile) Follow up shows on waiting quotes under Awaiting, opened or not, not only under All", async () => {
  listRows = [
    quote("aw-1", "Waiting Customer"),
    quote("fu-1", "Opened Customer", { status: "viewed", viewedAt: ago(DAY) }),
  ];
  const { container } = renderPage(390);
  await rowShown(container, "aw-1");
  fireEvent.click(screen.getByText("Awaiting (2)"));
  await rowShown(container, "aw-1");
  expect(within(rowOf(container, "aw-1")).getByRole("button", { name: "Follow up" })).toBeInTheDocument();
  expect(within(rowOf(container, "fu-1")).getByRole("button", { name: "Follow up" })).toBeInTheDocument();
});

it.each([
  ["desktop", 1440],
  ["mobile", 390],
])("(%s) Copy estimate link copies a live quote's link and says so", async (_label, width) => {
  const writeText = vi.fn().mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  listRows = [quote("live-1", "Live Customer")];
  const { container } = renderPage(width);
  await rowShown(container, "live-1");
  fireEvent.click(within(await openMenu(container, "live-1")).getByRole("button", { name: "Copy" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/estimate/token-live-1`));
  expect(await screen.findByText("Estimate link copied.")).toBeInTheDocument();
});

it.each([
  ["desktop", 1440, () => screen.getByRole("button", { name: "Archived", pressed: false })],
  ["mobile", 390, () => screen.getByText("Archived", { exact: true })],
])("(%s) an archived quote offers no link to copy and no send; an archived draft can still be deleted", async (_label, width, archivedChoice) => {
  listRows = [quote("live-1", "Live Customer")];
  archivedRows = [
    quote("arch-sent", "Archived Sent", { archivedAt: ago(DAY) }),
    quote("arch-draft", "Archived Draft", { status: "draft", sentAt: null, archivedAt: ago(DAY) }),
  ];
  const { container } = renderPage(width);
  await rowShown(container, "live-1");
  fireEvent.click(archivedChoice());
  // The server refuses to send an archived quote, but deletes a never-sent draft archived or not.
  for (const [id, deletable] of [["arch-sent", false], ["arch-draft", true]]) {
    await rowShown(container, id);
    const row = within(rowOf(container, id));
    expect(row.queryByRole("button", { name: / estimate to / })).not.toBeInTheDocument();
    expect(row.queryByRole("button", { name: /^(Send|Resend|Retry sending)$/ })).not.toBeInTheDocument();
    const menu = await openMenu(container, id);
    expect(within(menu).queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("button", { name: /^(Send|Resend|Retry sending) estimate$/ })).not.toBeInTheDocument();
    expect(Boolean(within(menu).queryByRole("button", { name: "Delete draft" }))).toBe(deletable);
    fireEvent.click(within(menu).getByRole("button", { name: "Close actions menu" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Actions" })).not.toBeInTheDocument());
  }
});

it("(mobile) the chips count only the rows on screen: Archived until its rows load, the open lists while they show", async () => {
  listRows = [quote("aw-1", "Waiting Customer")];
  archivedRows = [
    quote("arch-1", "Archived Sent", { archivedAt: ago(DAY) }),
    quote("arch-2", "Archived Draft", { status: "draft", sentAt: null, archivedAt: ago(DAY) }),
  ];
  const { container } = renderPage(390);
  await rowShown(container, "aw-1");
  expect(screen.getByText("Awaiting (1)")).toBeInTheDocument();
  expect(screen.queryByText(/^Archived \(/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("Archived", { exact: true }));
  await rowShown(container, "arch-1");
  expect(screen.getByText("Archived (2)")).toBeInTheDocument();
  expect(screen.getByText("Awaiting", { exact: true })).toBeInTheDocument();
  expect(screen.queryByText(/^Awaiting \(/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "All" }));
  await rowShown(container, "aw-1");
  expect(screen.getByText("All (1)")).toBeInTheDocument();
  expect(screen.queryByText(/^Archived \(/)).not.toBeInTheDocument();
});

it("(mobile) a draft the assistant wrote offers AI draft review in its menu", async () => {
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

it.each([
  ["desktop", 1440],
  ["mobile", 390],
])("(%s) a quote that is being sent reads Sending, not Draft", async (_label, width) => {
  listRows = [quote("snd-1", "Sending Customer", { status: "sending", sentAt: null })];
  const { container } = renderPage(width);
  await rowShown(container, "snd-1");
  expect(within(rowOf(container, "snd-1")).getByText("Sending")).toBeInTheDocument();
  expect(within(rowOf(container, "snd-1")).queryByText("Draft")).not.toBeInTheDocument();
});

it.each([
  ["desktop", 1440],
  ["mobile", 390],
])("(%s) turning invoice mode on asks first, then the list asks the server again and Send booking link leaves", async (_label, width) => {
  listRows = [quote("inv-1", "Invoice Customer", {
    status: "viewed",
    viewedAt: ago(DAY),
    billByInvoice: false,
    bookingLinkEligible: true,
  })];
  const { container } = renderPage(width);
  await rowShown(container, "inv-1");
  const menu = await openMenu(container, "inv-1");
  expect(within(menu).getByRole("button", { name: "Send booking link" })).toBeInTheDocument();
  fireEvent.click(within(menu).getByRole("button", { name: "Invoice mode: Off" }));
  const reads = listReads();
  fireEvent.click(await screen.findByRole("button", { name: "Turn on invoice mode" }));
  await waitFor(() => expect(requests).toContainEqual({
    method: "PATCH",
    path: "/api/admin/estimates/inv-1",
    body: { billByInvoice: true },
  }));
  await waitFor(() => expect(listReads()).toBeGreaterThan(reads));
  const after = await openMenu(container, "inv-1");
  await waitFor(() => expect(within(after).getByRole("button", { name: "Invoice mode: On" })).toBeInTheDocument());
  expect(within(after).queryByRole("button", { name: "Send booking link" })).not.toBeInTheDocument();
});

it("(desktop) Archive asks in the in-app confirm: Cancel archives nothing, and a refused archive says why", async () => {
  listRows = [quote("arc-1", "Archive Customer", { status: "viewed", viewedAt: ago(DAY) })];
  const { container } = renderPage(1440);
  await rowShown(container, "arc-1");
  fireEvent.click(within(await openMenu(container, "arc-1")).getByRole("button", { name: "Archive" }));
  const ask = await screen.findByRole("dialog", { name: "Confirmation" });
  expect(ask).toHaveTextContent("Archive this viewed estimate? It stays accessible under the Archived filter.");
  fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirmation" })).not.toBeInTheDocument());
  expect(requests.filter((r) => r.path.endsWith("/archive"))).toEqual([]);

  failArchive = true;
  fireEvent.click(within(await openMenu(container, "arc-1")).getByRole("button", { name: "Archive" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "Confirmation" })).getByRole("button", { name: "Archive" }));
  expect(await screen.findByText("Archive failed: Archive refused")).toBeInTheDocument();
  expect(requests.filter((r) => r.path.endsWith("/archive"))).toHaveLength(1);
});

const menuLabels = (menu) =>
  within(menu).getAllByRole("button").map((b) => b.textContent.trim()).filter(Boolean);

it.each([
  ["a viewed quote", { status: "viewed", viewedAt: ago(DAY), bookingLinkEligible: true, pestOutlineAvailable: true }],
  ["an accepted quote", { status: "accepted", acceptedAt: ago(DAY), bookingLinkEligible: true }],
  ["a failed send", { status: "send_failed" }],
  ["a commercial proposal", { isCommercialProposal: true }],
  ["an open plan-start quote", { source: "plan_start" }],
])("the phone menu offers every action in the desktop menu for %s", async (_label, extra) => {
  listRows = [quote("par-1", "Parity Customer", extra)];
  const desktop = renderPage(1440);
  await rowShown(desktop.container, "par-1");
  const desktopRow = within(rowOf(desktop.container, "par-1"));
  const canSchedule = desktopRow.queryByRole("button", { name: "Schedule" }) !== null;
  const wanted = menuLabels(await openMenu(desktop.container, "par-1"));
  expect(wanted).toContain(extra.status === "accepted" ? "View accepted estimate" : "Commercial proposal");
  cleanup();

  const phone = renderPage(390);
  await rowShown(phone.container, "par-1");
  const offered = menuLabels(await openMenu(phone.container, "par-1"));
  expect(offered).toEqual(expect.arrayContaining(wanted));
  expect(offered.includes("Schedule")).toBe(canSchedule);
  expect(offered.includes("Flag as urgent")).toBe(extra.status !== "accepted");
});

it("(mobile) Flag as urgent saves and shows the Urgent badge; a refused save says why and shows none", async () => {
  listRows = [quote("urg-1", "Urgent Customer")];
  const { container } = renderPage(390);
  await rowShown(container, "urg-1");
  const serve = globalThis.fetch.getMockImplementation();
  globalThis.fetch.mockImplementation(async (url, init = {}) =>
    (init.method === "PATCH" ? response({ error: "Save refused" }, false) : serve(url, init)));
  fireEvent.click(within(await openMenu(container, "urg-1")).getByRole("button", { name: "Flag as urgent" }));
  expect(await screen.findByText(/Failed to update priority/)).toBeInTheDocument();
  expect(within(rowOf(container, "urg-1")).queryByText("Urgent")).not.toBeInTheDocument();

  globalThis.fetch.mockImplementation(serve);
  fireEvent.click(within(await openMenu(container, "urg-1")).getByRole("button", { name: "Flag as urgent" }));
  expect(await within(rowOf(container, "urg-1")).findByText("Urgent")).toBeInTheDocument();
  expect(requests).toContainEqual({ method: "PATCH", path: "/api/admin/estimates/urg-1", body: { isPriority: true } });
});

it("(mobile) Schedule opens a new appointment on the quote, also for a lead with no customer record", async () => {
  listRows = [quote("sch-1", "Lead Van Person", { customerId: null })];
  const { container } = renderPage(390);
  await rowShown(container, "sch-1");
  fireEvent.click(within(await openMenu(container, "sch-1")).getByRole("button", { name: "Schedule" }));
  expect(await screen.findByRole("dialog", { name: "New appointment" })).toHaveTextContent("sch-1 Lead/Van Person");
});

it("(mobile) Mark lost opens the lost-reason dialog and changes nothing by itself", async () => {
  listRows = [quote("lost-1", "Lost Customer")];
  const { container } = renderPage(390);
  await rowShown(container, "lost-1");
  fireEvent.click(within(await openMenu(container, "lost-1")).getByRole("button", { name: "Lost" }));
  expect(await screen.findByRole("dialog", { name: /lost/i })).toHaveTextContent("Lost Customer");
  expect(requests).toEqual([]);
});

it.each([
  ["desktop", 1440, "Follow Up"],
  ["mobile", 390, "Follow up"],
])("(%s) Follow up leaves once staff followed up, and returns when the customer opens the quote again", async (_label, width, name) => {
  const opened = { status: "viewed", viewedAt: ago(DAY), lastViewedAt: ago(DAY) };
  listRows = [
    quote("texted", "Texted Customer", { ...opened, lastStaffFollowUpAt: ago(DAY / 2) }),
    quote("called", "Called Customer", { lastCalledAt: ago(DAY) }),
    quote("nudged", "Nudged Customer", { ...opened, lastFollowUpAt: ago(DAY / 2) }),
    quote("reopened", "Reopened Customer", { ...opened, lastViewedAt: ago(DAY / 4), lastStaffFollowUpAt: ago(DAY / 2) }),
  ];
  const { container } = renderPage(width);
  await rowShown(container, "texted");
  const shows = (id) => Boolean(within(rowOf(container, id)).queryByRole("button", { name }));
  expect(["texted", "called", "nudged", "reopened"].map(shows)).toEqual([false, false, true, true]);
  // The quotes are still waiting for an answer.
  expect(screen.getByText("Awaiting (4)")).toBeInTheDocument();
});

it.each([
  ["desktop", 1440],
  ["mobile", 390],
])("(%s) an accepted quote leaves All once its own visit is booked, stays under Won, and search still finds it", async (_label, width) => {
  listRows = [
    quote("booked", "Booked Customer", { status: "accepted", acceptedAt: ago(DAY), visitBooked: true }),
    quote("unbooked", "Unbooked Customer", { status: "accepted", acceptedAt: ago(DAY), visitBooked: false, needsScheduling: true }),
  ];
  const { container } = renderPage(width);
  await rowShown(container, "unbooked");
  expect(rowOf(container, "booked")).toBeNull();
  fireEvent.click(screen.getByText("Won (2)"));
  await rowShown(container, "booked");
  fireEvent.click(screen.getByText("All (1)"));
  await waitFor(() => expect(rowOf(container, "booked")).toBeNull());
  fireEvent.change(screen.getAllByRole("searchbox")[0], { target: { value: "Booked Customer" } });
  await rowShown(container, "booked");
});

it("(desktop) a link to a booked quote opens it under Won", async () => {
  listRows = [quote("booked", "Booked Customer", { status: "accepted", acceptedAt: ago(DAY), visitBooked: true })];
  const { container } = renderPage(1440, "&estimateId=booked");
  await rowShown(container, "booked");
});
