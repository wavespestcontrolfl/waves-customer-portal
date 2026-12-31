// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../components/schedule/RainOutSheet", () => ({ default: ({ service, initialReason, onClose, onDone }) => (
  <div role="dialog" aria-label="Move visit">{service.id} {initialReason}
    <button onClick={() => onDone({ movedCount: 1 })}>Moved</button>
    <button onClick={() => onDone({ movedCount: 1, needsAttention: true })}>Moved, no text</button>
    <button onClick={onClose}>Close move</button></div>) }));
const lock = vi.hoisted(() => ({ navigationBusy: false, setNavigationBusy: () => {} }));
vi.mock("../../components/tech/TechNavigationLock", async (original) => ({ ...(await original()), useTechNavigationLock: () => lock }));
import FieldNotices, { AlertCards } from "./FieldNotices";

const answers = {};
const VISIT = { id: "visit-9", date: "2026-12-22", status: "confirmed", customerName: "Jordan Example" };
const Where = () => { const l = useLocation(); return <output>{l.pathname + l.search}</output>; };
const moved = vi.fn();
const toDo = (count) => screen.findByRole("button", { name: `${count} to do` });
const openToDo = async (count) => fireEvent.click(await toDo(count));
const row = (name) => within(screen.getByText(name).closest("li"));
const WEEK = (weekStart, reviewToken) => ({ pending: true, weekStart, reviewToken, weekly: { week_start: weekStart, status: "pending", total_shift_minutes: 2400 } });
const LATE_VISIT = { id: "visit-7", status: "on_site", scheduledDate: "2026-12-20", windowStart: "09:00:00", customerName: "Riley Example", serviceType: "Pest" };
const show = (props, at = "/admin/dispatch", Cards = FieldNotices) => render(
  <MemoryRouter initialEntries={[at]}><Routes>
    <Route element={<><Outlet context={{ user: { id: "tech-1", name: "Taylor Sample", role: "technician" } }} /><Where /></>}>
      <Route path="/admin/dispatch" element={<Cards onVisitMoved={moved} {...props} />} /><Route path="*" element={null} />
    </Route>
  </Routes></MemoryRouter>,
);

beforeEach(() => {
  moved.mockClear();
  for (const key of Object.keys(answers)) delete answers[key];
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const key = Object.keys(answers).find((k) => String(url).includes(k));
    return new Response(JSON.stringify(key ? answers[key] : {}), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => { lock.navigationBusy = false; cleanup(); vi.unstubAllGlobals(); });

it("shows a text to the technician's line at once, and one line for what waits, a row each", async () => {
  answers["/tech/notifications"] = { notifications: [{ id: "n1", type: "tech_line_sms", message: "Text", created_at: new Date().toISOString(),
    payload: { headline: "Text on your line", customer_name: "Avery Example", body: "Gate is open", from: "+15555550100" } }] };
  answers["/tech/truck-check"] = { truck: { id: "t1", name: "Truck 2" }, kit: [], due: true, photosDue: true, lastCheck: null };
  answers["/staff-documents/availability"] = { available: true };
  answers["/staff-documents/onboarding"] = { enabled: true, documents: [{ document_id: "d1", version_id: "v1", title: "Handbook" }, { document_id: "d2", version_id: "v2", title: "Vehicle agreement" }] };
  answers["/timetracking/pending-signoff"] = WEEK("2026-12-14", "t1");
  answers["/admin/schedule?date="] = { services: [], unfinishedPriorVisits: [LATE_VISIT] };
  show();
  expect(await screen.findByText("Gate is open")).toBeInTheDocument();
  const line = await toDo(6);
  expect(line).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Handbook")).toBeNull();
  fireEvent.click(line);
  expect(line).toHaveAttribute("aria-expanded", "true");
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "Riley ExampleNot closed out, Dec 20Close", "TimecardWeek of Dec 14Sign", "HandbookSign", "Vehicle agreementSign", "Truck checkCheck", "Truck photosTake"]);
  expect(screen.getByRole("link", { name: "Take truck photos" })).toHaveAttribute("href", "/admin/dispatch?tab=truck&check=photos");
  expect(screen.getByRole("link", { name: "Sign Handbook" })).toHaveAttribute("href", "/admin/timetracking?tab=documents&document=d1&version=v1");
  expect(screen.getByRole("link", { name: "Check truck" })).toHaveAttribute("href", "/admin/dispatch?tab=truck&check=1");
  fireEvent.click(line);
  expect(screen.queryByText("Handbook")).toBeNull();
  expect(screen.getByText("Gate is open")).toBeInTheDocument();
});

it("brings what waits, and Reply, back by itself once Waves answers", async () => {
  const answered = fetch.getMockImplementation();
  fetch.mockImplementation(async () => { throw new TypeError("No answer from Waves."); });
  show();
  await screen.findByText("No answer from Waves.");
  answers["/tech/truck-check"] = { truck: { id: "t1", name: "Truck 2" }, kit: [], due: true, lastCheck: null };
  answers["/staff-documents/availability"] = { available: true };
  answers["/staff-documents/onboarding"] = { enabled: true, documents: [{ document_id: "d1", version_id: "v1", title: "Handbook" }] };
  answers["/timetracking/pending-signoff"] = WEEK("2026-12-14", "t1");
  answers["/admin/schedule?date="] = { services: [], unfinishedPriorVisits: [LATE_VISIT] };
  answers["/tech/line"] = { line: { number: "+15555550111", formatted: "(555) 555-0111" } };
  answers["/tech/notifications"] = { notifications: [{ id: "n1", type: "tech_line_sms", message: "Text", created_at: new Date().toISOString(),
    payload: { headline: "Text on your line", customer_name: "Avery Example", body: "Gate is open", from: "+15555550100", reply_visit_id: "visit-9" }, visits: [VISIT] }] };
  expect(screen.queryByRole("button", { name: /to do$/ })).toBeNull();
  fetch.mockImplementation(answered);
  act(() => { window.dispatchEvent(new Event("online")); });
  expect(await toDo(4)).toBeInTheDocument();
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(await screen.findByRole("button", { name: /Reply/ })).toBeInTheDocument();
});

it("signs the timecard in a pop-up; the row leaves, or names the next week that waits", async () => {
  answers["/timetracking/pending-signoff"] = WEEK("2026-12-07", "t1");
  show();
  await openToDo(1);
  fireEvent.click(row("Timecard").getByRole("button", { name: "Sign timecard" }));
  const week = within(await screen.findByRole("dialog", { name: "Timecard" }));
  expect(week.getByText("Week of Dec 7. Review and attest these hours.")).toBeInTheDocument();
  expect(week.getByRole("button", { name: "Sign" })).toBeDisabled();
  fireEvent.change(week.getByLabelText("Type your full name (first and last) to sign"), { target: { value: " Taylor Sample " } });
  answers["/timetracking/pending-signoff"] = WEEK("2026-12-14", "t2");
  fireEvent.click(week.getByRole("button", { name: "Sign" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const [, sent] = fetch.mock.calls.find(([url]) => String(url).includes("/sign-week"));
  expect(JSON.parse(sent.body)).toEqual({ weekStart: "2026-12-07", signature: "Taylor Sample", reviewToken: "t1" });
  expect(await screen.findByText("Week of Dec 14")).toBeInTheDocument();
  fireEvent.click(row("Timecard").getByRole("button", { name: "Sign timecard" }));
  expect(await screen.findByText("Week of Dec 14. Review and attest these hours.")).toBeInTheDocument();
  expect(screen.getByLabelText("Type your full name (first and last) to sign")).toHaveValue("");
  answers["/timetracking/pending-signoff"] = { weekly: null, weekStart: null };
  fireEvent.change(screen.getByLabelText("Type your full name (first and last) to sign"), { target: { value: "Taylor Sample" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign" }));
  await waitFor(() => expect(screen.queryByText("Timecard")).toBeNull());
  expect(screen.queryByRole("button", { name: /to do$/ })).toBeNull();
});

it("has no row for a week that is signed, approved or held up by a dispute: there is nothing to sign", async () => {
  answers["/timetracking/pending-signoff"] = { ...WEEK("2026-12-14", "t1"), pending: false };
  show();
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes("pending-signoff"))).toBe(true));
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByRole("button", { name: /to do$/ })).toBeNull();
});

it("opens the visit an arrival warning is about", async () => {
  answers["/tech/notifications"] = { notifications: [{ id: "n2", type: "follow_through_tracking", message: "Window ends soon",
    created_at: new Date().toISOString(), payload: { visit_id: "visit-9", customer_name: "Jordan Example", stage: 1 }, visits: [VISIT] }] };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  expect(await screen.findByText("/admin/dispatch?tab=schedule&date=2026-12-22&appointment=visit-9")).toBeInTheDocument();
});

it("keeps the page while a reply is sending: no notice button or link leaves it", async () => {
  lock.navigationBusy = true;
  answers["/tech/notifications"] = { notifications: [{ id: "n2", type: "follow_through_tracking", message: "Window ends soon",
    created_at: new Date().toISOString(), payload: { visit_id: "visit-9", customer_name: "Jordan Example", stage: 1 }, visits: [VISIT] }] };
  answers["/tech/truck-check"] = { truck: { id: "t1", name: "Truck 2" }, kit: [], due: true, lastCheck: null };
  answers["/timetracking/pending-signoff"] = WEEK("2026-12-14", "t1");
  show();
  await openToDo(2);
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  fireEvent.click(await screen.findByRole("link", { name: "Check truck" }));
  expect(screen.getByRole("button", { name: "Sign timecard" })).toBeDisabled();
  expect(screen.getByText("/admin/dispatch")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open" })).toBeInTheDocument();
});

it("lists the technician's open visits from earlier days, the one they are at first: the name opens it, Close finishes it", async () => {
  answers["/admin/schedule?date="] = { services: [], unfinishedPriorVisits: [{ ...LATE_VISIT, id: "visit-6", status: "en_route", customerName: "Morgan Example" }, LATE_VISIT] };
  show();
  await openToDo(2);
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Riley ExampleNot closed out, Dec 20Close", "Morgan ExampleNot closed out, Dec 20Close"]);
  expect(screen.getByRole("link", { name: /^Riley Example/ })).toHaveAttribute("href", "/admin/dispatch?tab=schedule&date=2026-12-20&appointment=visit-7");
  // It leaves when it is finished, never by an X.
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "Close Riley Example" }));
  expect(await screen.findByText("/admin/dispatch?tab=schedule&date=2026-12-20&completeService=visit-7&completeSheet=1")).toBeInTheDocument();
});

it("shows only the time clock when nothing waits", async () => {
  const { container } = show();
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.getAllByRole("region")).toEqual([screen.getByRole("region", { name: "Time clock" })]);
  expect(screen.queryByRole("button", { name: /to do$/ })).toBeNull();
  // Takes no room (`empty:hidden`).
  expect(container.querySelector(".tf-landing-notices")).toBeEmptyDOMElement();
});

it("follows the technician's own stops with the clock, not a teammate's", async () => {
  answers["/timetracking/status"] = { clockedIn: false, truckTracksMe: true, todaySummary: { shiftMinutes: 0 } };
  const onSite = (technicianId) => [{ id: "visit-1", status: "on_site", technicianId }];
  const { unmount } = show({ today: onSite("tech-2") });
  await screen.findByText("Off the clock");
  expect(screen.queryByRole("button", { name: "Start shift" })).toBeNull();
  unmount();
  show({ today: onSite("tech-1") });
  expect(await screen.findByRole("button", { name: "Start shift" })).toBeInTheDocument();
});

it("hands today's visits up from its own read, and says so when that read fails", async () => {
  const onToday = vi.fn();
  answers["/admin/schedule?date="] = { services: [{ id: "visit-1" }], unfinishedPriorVisits: [] };
  const { unmount } = show({ onToday });
  await waitFor(() => expect(onToday).toHaveBeenCalledWith([{ id: "visit-1" }], expect.any(Number)));
  unmount();
  onToday.mockClear();
  fetch.mockImplementation(async () => { throw new TypeError("offline"); });
  show({ onToday });
  await waitFor(() => expect(onToday).toHaveBeenCalledWith(null, expect.any(Number)));
});

// A storm warning is never folded away, so this one needs no tap to reach it.
it("opens the rain move options from a storm warning, and refreshes the schedule once the visit moved", async () => {
  answers["/tech/notifications"] = { notifications: [{ id: "n3", type: "storm_watch_alert", message: "Storm near your 2 PM",
    created_at: new Date().toISOString(), payload: { job_id: "visit-4", city: "Sampleton" }, visits: [{ ...VISIT, id: "visit-4" }] }] };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Move" }));
  expect(screen.getByRole("dialog", { name: "Move visit" })).toHaveTextContent("visit-4 weather_rain");
  fireEvent.click(screen.getByRole("button", { name: "Moved, no text" }));
  expect(screen.getByRole("dialog", { name: "Move visit" })).toBeInTheDocument();
  expect(moved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close move" }));
  expect(screen.queryByRole("dialog", { name: "Move visit" })).toBeNull();
  expect(moved).toHaveBeenCalledTimes(1);
});

it("shows a customer's text at once; what can wait is counted with the rows and opens under them", async () => {
  const now = new Date().toISOString();
  answers["/tech/notifications"] = { notifications: [
    { id: "n2", type: "tech_line_sms", message: "Text", created_at: now, payload: { headline: "Text on your line", customer_name: "Jordan Example", body: "Gate is open", from: "+15555550100" } },
    { id: "n3", type: "tech_clock_notice", message: "Your shift was closed at 5 PM", created_at: now, payload: { headline: "Shift closed" } }] };
  answers["/admin/schedule?date="] = { services: [], unfinishedPriorVisits: [LATE_VISIT] };
  show();
  const line = await toDo(2);
  expect(line).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText("Gate is open")).toBeInTheDocument();
  expect(screen.queryByText("Your shift was closed at 5 PM")).toBeNull();
  expect(screen.queryByText("Riley Example")).toBeNull();
  fireEvent.click(line);
  expect(screen.getByText("Riley Example").compareDocumentPosition(screen.getByText("Your shift was closed at 5 PM"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.click(line);
  expect(screen.queryByText("Your shift was closed at 5 PM")).toBeNull();
  expect(screen.getByText("Gate is open")).toBeInTheDocument();
  expect(fetch.mock.calls.filter(([url]) => /\/(read|dismiss)$/.test(String(url)))).toEqual([]);
});

it("never folds a leave-now or no-arrival alert away", async () => {
  answers["/tech/notifications"] = { notifications: [{ id: "n2", type: "follow_through_tracking", message: "Window ends soon",
    created_at: new Date().toISOString(), payload: { visit_id: "visit-9", customer_name: "Jordan Example", stage: 1 }, visits: [VISIT] }] };
  show();
  expect(await screen.findByText("Jordan Example")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /to do$/ })).toBeNull();
});

it("has no score line: the Scoreboard tab has the score", async () => {
  show();
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(screen.queryByRole("link", { name: /score/i })).toBeNull();
  expect(fetch.mock.calls.some(([url]) => String(url).includes("rewards-scoreboard"))).toBe(false);
});

it.each([["a technician", FieldNotices], ["an admin", AlertCards]])("opens the cards for %s who tapped a phone alert, and uses the link once", async (_who, Cards) => {
  answers["/tech/notifications"] = { notifications: [{ id: "n9", type: "tech_line_sms", message: "Text", created_at: new Date().toISOString(),
    payload: { headline: "Text on your line", customer_name: "Avery Example", body: "Gate is open", from: "+15555550100" } }] };
  const intoView = vi.fn(); Element.prototype.scrollIntoView = intoView;
  show({}, "/admin/dispatch?tab=schedule&notices=1", Cards);
  expect(await screen.findByText("Gate is open")).toBeInTheDocument();
  expect(screen.getByText("/admin/dispatch?tab=schedule")).toBeInTheDocument();
  expect(intoView).toHaveBeenCalledTimes(1);
  delete Element.prototype.scrollIntoView;
});

it("an admin's evening card lists the visits left open on earlier days, newest first, with More for a long list", async () => {
  answers["/tech/notifications"] = { notifications: [{ id: "n8", type: "tech_open_visit_nudge", message: "Open", created_at: new Date().toISOString(),
    payload: { visit_ids: ["visit-9"], carryover_ids: [1, 2, 3, 4, 5, 6, 7].map((d) => `old-${d}`) },
    visits: [VISIT, ...[1, 2, 3, 4, 5, 6, 7].map((d) => ({ ...VISIT, id: `old-${d}`, date: `2026-12-0${d}`, status: "on_site", customerName: `Riley ${d}` }))] }] };
  Element.prototype.scrollIntoView = vi.fn();
  show({}, "/admin/dispatch?tab=schedule&notices=1", AlertCards);
  expect(await screen.findByText("2 more from earlier days")).toBeInTheDocument();
  const names = () => screen.getAllByText(/^Riley \d$/).map((el) => el.textContent);
  expect(names()).toEqual(["Riley 7", "Riley 6", "Riley 5", "Riley 4", "Riley 3"]);
  fireEvent.click(screen.getByRole("button", { name: "More" }));
  expect(names()).toHaveLength(7);
  expect(screen.queryByText(/more from earlier days/)).toBeNull();
  delete Element.prototype.scrollIntoView;
});
