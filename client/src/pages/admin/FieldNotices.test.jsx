// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../components/schedule/RainOutSheet", () => ({ default: ({ service, initialReason, onClose, onDone }) => (
  <div role="dialog" aria-label="Move visit">{service.id} {initialReason}
    <button onClick={() => onDone({ movedCount: 1 })}>Moved</button>
    <button onClick={() => onDone({ movedCount: 1, notTexted: true })}>Moved, no text</button>
    <button onClick={onClose}>Close move</button></div>) }));
const lock = vi.hoisted(() => ({ navigationBusy: false, setNavigationBusy: () => {} }));
vi.mock("../../components/tech/TechNavigationLock", async (original) => ({ ...(await original()), useTechNavigationLock: () => lock }));
import FieldNotices, { AlertCards } from "./FieldNotices";

const answers = {};
const VISIT = { id: "visit-9", date: "2026-12-22", status: "confirmed", customerName: "Jordan Example" };
const Where = () => { const l = useLocation(); return <output>{l.pathname + l.search}</output>; };
const moved = vi.fn();
const openNotices = async () => fireEvent.click(await screen.findByRole("button", { name: /^Later \d+/ }));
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

it("shows a text to the technician's line, a due truck check, a document to sign and last week's hours", async () => {
  answers["/tech/notifications"] = { notifications: [{ id: "n1", type: "tech_line_sms", message: "Text", created_at: new Date().toISOString(),
    payload: { headline: "Text on your line", customer_name: "Avery Example", body: "Gate is open", from: "+15555550100" } }] };
  answers["/tech/truck-check"] = { truck: { id: "t1", name: "Truck 2" }, kit: [], due: true, lastCheck: null };
  answers["/staff-documents/availability"] = { available: true };
  answers["/staff-documents/onboarding"] = { enabled: true, documents: [{ document_id: "d1", version_id: "v1", title: "Handbook" }] };
  answers["/timetracking/pending-signoff"] = { pending: true, weekStart: "2026-12-14", weekly: { week_start: "2026-12-14", total_shift_minutes: 2400 } };
  show();
  expect(await screen.findByText("Gate is open")).toBeInTheDocument();
  expect(await screen.findByRole("link", { name: "Check" })).toHaveAttribute("href", "/admin/today/truck-check");
  expect(await screen.findByRole("link", { name: "Open" })).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Sign" })).toBeInTheDocument();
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
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Open" }));
  fireEvent.click(await screen.findByRole("link", { name: "Check" }));
  expect(screen.getByText("/admin/dispatch")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open" })).toBeInTheDocument();
});

it("lists the technician's open visits from earlier days, each with a way to finish it", async () => {
  answers["/admin/schedule?date="] = { services: [], unfinishedPriorVisits: [{ id: "visit-7", status: "on_site",
    scheduledDate: "2026-12-20", windowStart: "09:00:00", customerName: "Riley Example", serviceType: "Pest" }] };
  show();
  await openNotices();
  expect(await screen.findByText("Unfinished visit")).toBeInTheDocument();
  expect(screen.getByText("Marked on site · 9:00 AM")).toBeInTheDocument();
  expect(screen.getByText("Sun, Dec 20")).toBeInTheDocument();
  // It leaves when it is finished, never by an X.
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Finish" }));
  expect(await screen.findByText("/admin/dispatch?tab=schedule&date=2026-12-20&completeService=visit-7&completeSheet=1")).toBeInTheDocument();
});

it("shows only the time clock when nothing waits", async () => {
  const { container } = show();
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 50));
  const line = container.querySelector(".tf-landing-notices");
  expect(line.children).toHaveLength(1);
  expect(line.firstElementChild).toBe(screen.getByRole("region", { name: "Time clock" }));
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

it("shows a customer's text at once, above one line that folds what can wait and counts the unfinished visits in it", async () => {
  const now = new Date().toISOString();
  answers["/tech/notifications"] = { notifications: [
    { id: "n2", type: "tech_line_sms", message: "Text", created_at: now, payload: { headline: "Text on your line", customer_name: "Jordan Example", body: "Gate is open", from: "+15555550100" } },
    { id: "n3", type: "tech_clock_notice", message: "Your shift was closed at 5 PM", created_at: now, payload: { headline: "Shift closed" } }] };
  answers["/admin/schedule?date="] = { services: [], unfinishedPriorVisits: [{ id: "visit-7", status: "on_site",
    scheduledDate: "2026-12-20", windowStart: "09:00:00", customerName: "Riley Example", serviceType: "Pest" }] };
  show();
  const line = await screen.findByRole("button", { name: "Later 2" });
  expect(line).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText("Gate is open").compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(screen.queryByText("Your shift was closed at 5 PM")).toBeNull();
  expect(screen.queryByText("Riley Example")).toBeNull();
  fireEvent.click(line);
  expect(line.compareDocumentPosition(screen.getByText("Your shift was closed at 5 PM"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(screen.getByText("Riley Example")).toBeInTheDocument();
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
  expect(screen.queryByRole("button", { name: /^Later/ })).toBeNull();
});

it("shows this month's score and reviews in one line that opens the scoreboard", async () => {
  answers["/tech/rewards-scoreboard"] = { scoreboard: { monthLabel: "Dec 2026", monthly: { score: 86 }, reviews: { countedCount: 2 } } };
  show({ hasScoreboard: true });
  // The line is there before its numbers, so the route under it does not move.
  expect(screen.getByRole("link", { name: "Scoreboard" })).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("link", { name: "Dec score 86 2 reviews" }));
  expect(await screen.findByText("/admin/dispatch?tab=scoreboard")).toBeInTheDocument();
});

it("still opens the scoreboard while the month has no score, or when it does not load", async () => {
  answers["/tech/rewards-scoreboard"] = { scoreboard: { monthLabel: "Dec 2026", monthly: { score: null }, reviews: { countedCount: 1 } } };
  show({ hasScoreboard: true });
  expect(await screen.findByRole("link", { name: "Scoreboard 1 review" })).toHaveAttribute("href", "/admin/dispatch?tab=scoreboard");
  cleanup();
  fetch.mockImplementation(async () => new Response("{}", { status: 500, headers: { "Content-Type": "application/json" } }));
  show({ hasScoreboard: true });
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).includes("rewards-scoreboard"))).toHaveLength(2));
  expect(screen.getByRole("link", { name: "Scoreboard" })).toBeInTheDocument();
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
