// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";


vi.mock("../../components/admin/AdminCommandHeader", () => ({
  default: ({ sections, activeKey, onSectionChange, ariaLabel, actions = [], beforeSections, secondarySections = [], secondaryActiveKey, onSecondaryChange, secondaryAriaLabel }) => (
    <div>
      {beforeSections}
      {secondarySections.length > 0 && (
        <nav aria-label={secondaryAriaLabel}>
          {secondarySections.map(({ key, label }) => (
            <button key={key} type="button" aria-current={secondaryActiveKey === key ? "page" : undefined} onClick={() => onSecondaryChange(key)}>{label}</button>
          ))}
        </nav>
      )}
      <nav aria-label={ariaLabel}>
        {actions.map(({ label, onClick }) => <button key={label} onClick={onClick}>{label}</button>)}
        {sections.map(({ key, label, className }) => (
          <button
            key={key}
            type="button"
            className={className}
            aria-current={activeKey === key ? "page" : undefined}
            onClick={() => onSectionChange(key)}
          >
            {label}
          </button>
        ))}
      </nav>
    </div>
  ),
}));

const mockLock = vi.hoisted(() => ({ navigationBusy: false }));
vi.mock("../../components/tech/TechNavigationLock", () => ({ useTechNavigationLock: () => mockLock }));
vi.mock("./FieldNotices", () => ({ default: ({ today, onToday }) => (
  <div>Field notices
    <span data-testid="clock-stops">{today ? today.map(({ id }) => id).join(" ") || "none" : "not read"}</span>
    <button onClick={() => onToday(null)}>Read failed</button>
    <button onClick={() => onToday([{ id: "old-copy" }], 0)}>Older read lands</button></div>) }));
vi.mock("./ReportArchivePanel", () => ({ default: () => <div>Past service reports workspace</div> }));

vi.mock("./ProgramPage", () => ({
  default: ({ renderHubHeader }) => <div>{renderHubHeader({})}<div>Program workspace</div></div>,
}));

vi.mock("./SopsPage", () => ({
  default: ({ renderHubHeader }) => <div>{renderHubHeader({})}<div>SOPs workspace</div></div>,
}));

vi.mock("./ScoreboardPage", () => ({
  default: ({ renderHubHeader }) => <div>{renderHubHeader({})}<div>Scoreboard workspace</div></div>,
}));

vi.mock("./NeighborhoodGateCodesPage", () => ({
  default: ({ renderHubHeader }) => (
    <div>
      {renderHubHeader({
        secondarySections: [{ key: "neighborhoods", label: "Neighborhoods" }],
        secondaryAriaLabel: "Gate codes view",
        actions: [{ label: "+ New gate code" }],
      })}
      <div>Gate code directory</div>
    </div>
  ),
}));

vi.mock("./TruckPage", () => ({
  default: ({ renderHubHeader, onPickedUp }) => (
    <div>
      {renderHubHeader({})}
      <div>Truck workspace</div>
      <button onClick={onPickedUp}>Picked up</button>
    </div>
  ),
}));

vi.mock("./DispatchBoardPage", () => ({
  default: ({ renderHubHeader }) => (
    <div>
      {renderHubHeader({})}
      <div>Dispatch board workspace</div>
    </div>
  ),
}));

vi.mock("./FollowUpsPage", () => ({ default: () => <div>Office follow-ups</div> }));

const followUps = vi.hoisted(() => ({ count: 0, refresh: null, asked: null }));
vi.mock("./followUps/useFollowUps", () => ({ default: (asked) => { followUps.asked = asked; return followUps; } }));

const readyOrders = vi.hoisted(() => ({ count: 0, refresh: null, asked: null }));
vi.mock("./truck/useReadyOrders", () => ({ default: (asked) => { readyOrders.asked = asked; return readyOrders; } }));

vi.mock("./DispatchPageV2", () => ({
  default: ({ onToday, onCloseoutPutAway }) => <><div>Dispatch workspace: calendar</div><button onClick={onCloseoutPutAway}>Put away</button><button onClick={() => onToday([{ id: "visit-1" }])}>Route read</button></>,
}));

vi.mock("./AutoDispatchPage", () => ({
  default: ({ embedded }) => (
    <div>{embedded ? "Embedded automation workspace" : "Automation page"}</div>
  ),
}));

const mockTrackAdminPageView = vi.fn();
vi.mock("../../lib/adminUsage", () => ({
  trackAdminPageView: (...args) => mockTrackAdminPageView(...args),
}));

import AdminDispatchPage from "./AdminDispatchPage";

beforeEach(() => {
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  mockTrackAdminPageView.mockReset();
  followUps.count = 0;
  followUps.refresh = vi.fn();
  readyOrders.count = 0;
  readyOrders.refresh = vi.fn();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.pathname}{location.search}{location.hash}</output>;
}

function renderSchedule(entry = "/admin/dispatch") {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route
          path="/admin/dispatch"
          element={(
            <>
              <AdminDispatchPage />
              <LocationProbe />
            </>
          )}
        />
        <Route path="/admin/agents" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("AdminDispatchPage", () => {
  it("gives the time clock today's stops from the route, and keeps them when a later read fails", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=schedule");
    expect(await screen.findByTestId("clock-stops")).toHaveTextContent("not read");
    fireEvent.click(screen.getByRole("button", { name: "Read failed" }));
    expect(screen.getByTestId("clock-stops")).toHaveTextContent("none");
    fireEvent.click(await screen.findByRole("button", { name: "Route read" }));
    expect(screen.getByTestId("clock-stops")).toHaveTextContent("visit-1");
    fireEvent.click(screen.getByRole("button", { name: "Read failed" }));
    expect(screen.getByTestId("clock-stops")).toHaveTextContent("visit-1");
    // A read that began before the route changed must not put the old copy back.
    fireEvent.click(screen.getByRole("button", { name: "Older read lands" }));
    expect(screen.getByTestId("clock-stops")).toHaveTextContent("visit-1");
  });

  it.each(["tab=follow-ups", "tab=schedule&view=follow-ups", "tab=schedule&view=on-hold", "view=on-hold"])("opens the Follow-ups tab from ?%s, with nothing to create there", async (query) => {
    renderSchedule(`/admin/dispatch?${query}`);
    expect(await screen.findByText("Office follow-ups")).toBeVisible();
    expect(screen.queryByText(/Dispatch workspace/)).toBeNull();
    expect(screen.getByTestId("location-search").textContent).toBe("/admin/dispatch?tab=follow-ups");
    expect(screen.getByRole("button", { name: "Follow-ups" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: "Appointment" })).toBeNull();
  });

  it("has Follow-ups beside Schedule with how many there are, and no number for none", async () => {
    followUps.count = 7;
    renderSchedule("/admin/dispatch?tab=schedule&date=2026-12-22&appointment=visit-1&savedCloseout=visit-1");
    expect(await screen.findByText("Dispatch workspace: calendar")).toBeVisible();
    expect(screen.queryByRole("navigation", { name: "Schedule view" })).toBeNull();
    const tabs = within(screen.getByRole("navigation", { name: "Schedule section" })).getAllByRole("button").map((tab) => tab.textContent);
    expect(tabs.slice(tabs.indexOf("Board"), tabs.indexOf("Board") + 4)).toEqual(["Board", "Schedule", "Follow-ups 7", "Truck"]);
    followUps.count = 0;
    fireEvent.click(screen.getByRole("button", { name: "Follow-ups 7" }));
    expect(await screen.findByText("Office follow-ups")).toBeVisible();
    expect(screen.getByRole("button", { name: "Follow-ups" })).toHaveTextContent(/^Follow-ups$/);
    // A visit's link stays behind.
    expect(screen.getByTestId("location-search").textContent).toBe("/admin/dispatch?tab=follow-ups&date=2026-12-22");
  });

  it.each(["admin", "technician"])("says on Truck how many orders wait to be picked up, for the %s, and counts again after one is", async (role) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
    readyOrders.count = 1;
    renderSchedule("/admin/dispatch?tab=schedule");
    expect(await screen.findByText("Dispatch workspace: calendar")).toBeVisible();
    expect(readyOrders.asked).toEqual({ open: false });
    fireEvent.click(screen.getByRole("button", { name: "Truck 1" }));
    expect(await screen.findByText("Truck workspace")).toBeVisible();
    expect(readyOrders.asked).toEqual({ open: true });
    readyOrders.count = 0;
    fireEvent.click(screen.getByRole("button", { name: "Picked up" }));
    expect(readyOrders.refresh).toHaveBeenCalledTimes(1);
  });

  it("counts again when a closeout form is put away", async () => {
    renderSchedule("/admin/dispatch?tab=schedule");
    fireEvent.click(await screen.findByRole("button", { name: "Put away" }));
    expect(followUps.refresh).toHaveBeenCalledTimes(1);
  });

  it("gives a technician Follow-ups for their own visits, also from a saved link, and none of the office's lists", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    for (const query of ["tab=schedule&view=follow-ups", "tab=follow-ups"]) {
      renderSchedule(`/admin/dispatch?${query}`);
      expect(await screen.findByText("Office follow-ups")).toBeVisible();
      expect(screen.getByRole("button", { name: "Follow-ups" })).toHaveAttribute("aria-current", "page");
      expect(followUps.asked).toMatchObject({ enabled: false, own: true });
      cleanup();
    }
  });

  it("redirects legacy Automation links to Agent Ops with run, query, and hash intact", async () => {
    renderSchedule("/admin/dispatch?source=bookmark&tab=automation&run=run-123#audit");
    await waitFor(() => expect(screen.getByTestId("location-search")).toHaveTextContent(
      "/admin/agents?source=bookmark&tab=dispatch&run=run-123#audit",
    ));
  });

  it("keeps autonomous dispatch out of Schedule controls", async () => {
    renderSchedule("/admin/dispatch?tab=board");
    expect(screen.queryByRole("button", { name: "Auto-Dispatch" })).not.toBeInTheDocument();
    expect(await screen.findByText("Dispatch board workspace")).toBeInTheDocument();
  });

  it("hides the admin-only Automation tab from technician accounts", async () => {
    // Every /api/admin/auto-dispatch endpoint is requireAdmin — techs must
    // not be offered a workspace whose every request 403s.
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "tech" }));
    renderSchedule("/admin/dispatch?tab=automation");

    expect(
      screen.queryByRole("button", { name: "Auto-Dispatch" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Embedded automation workspace"),
    ).not.toBeInTheDocument();
    // The unrecognized deep-link falls back to Schedule for a technician
    // (Board is owner-only too; codex #5683 r1).
    expect(await screen.findByText(/Dispatch workspace:/)).toBeInTheDocument();
    expect(screen.queryByText("Dispatch board workspace")).not.toBeInTheDocument();
  });

  it("offers Add Appointment to an admin only (creating a visit is office-only on the server)", () => {
    renderSchedule("/admin/dispatch?tab=schedule");
    expect(screen.getByRole("button", { name: "Appointment" })).toBeInTheDocument();
    cleanup();

    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=schedule");
    expect(screen.getByRole("button", { name: "Schedule" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Appointment" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reminder" })).toBeInTheDocument();
  });

  it("keeps a technician on the scoreboard while its check runs", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    try {
      renderSchedule("/admin/dispatch?tab=scoreboard");
      expect(screen.getByRole("button", { name: "Scoreboard" })).toHaveAttribute("aria-current", "page");
      expect(await screen.findByText("Scoreboard workspace")).toBeInTheDocument();
      expect(screen.queryByText(/Dispatch workspace:/)).not.toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });

  it("exposes Board, Schedule, SOPs and Gate codes only for an admin", () => {
    renderSchedule("/admin/dispatch?tab=schedule");

    for (const label of ["Board", "Schedule", "SOPs", "Gates", "Reports"]) {
      expect(screen.getByRole("button", { name: label })).not.toHaveClass("hidden");
    }
    for (const retired of ["Scores", "Capacity", "Scorecard"]) {
      expect(screen.queryByRole("button", { name: retired })).not.toBeInTheDocument();
    }
  });

  it.each(["match", "csr", "insights", "revenue", "capacity", "scorecard"])("has no retired tab %s, and an old ?tab=%s link opens Board", async (oldTab) => {
    renderSchedule(`/admin/dispatch?tab=${oldTab}`);

    for (const label of ["Matching", "Booking", "Insights", "Scores", "Capacity", "Scorecard"]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
    expect(await screen.findByText("Dispatch board workspace")).toBeInTheDocument();
    expect(screen.queryByText(/Dispatch workspace:/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Board" })).toHaveAttribute("aria-current", "page");
  });

  it.each(["admin", "technician"])("has no Resources tab, and an old link to it opens SOPs (%s)", async (role) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
    renderSchedule("/admin/dispatch?tab=resources");
    expect(await screen.findByText("SOPs workspace")).toBeInTheDocument();
    expect(screen.getByTestId("location-search").textContent).toBe("/admin/dispatch?tab=protocols");
    expect(screen.queryByRole("button", { name: "Resources" })).not.toBeInTheDocument();
  });

  it("gives a technician Schedule, SOPs, Gates and Reports only and falls retired deep links back to Schedule", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=revenue");

    for (const label of ["Board", "Matching", "Booking", "Insights", "Scores", "Capacity", "Scorecard"]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
    for (const label of ["Schedule", "Program", "SOPs", "Gates", "Reports"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(await screen.findByText(/Dispatch workspace:/)).toBeInTheDocument();
    expect(screen.queryByText("Dispatch board workspace")).not.toBeInTheDocument();
  });
  it.each(["admin", "technician"])("opens Program for %s, and leaves its service and month behind on the way out", async (role) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
    renderSchedule("/admin/dispatch?tab=program&view=trees&month=Mar");
    expect(await screen.findByText("Program workspace")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "SOPs" }));
    expect(await screen.findByText("SOPs workspace")).toBeInTheDocument();
    expect(screen.getByTestId("location-search").textContent).toBe("/admin/dispatch?tab=protocols");
  });

  it("opens Gate codes as a Schedule tab under one header, with its views and its own action", async () => {
    renderSchedule("/admin/dispatch?tab=gate-codes&view=found");
    expect(await screen.findByText("Gate code directory")).toBeInTheDocument();
    expect(screen.getAllByRole("navigation", { name: "Schedule section" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Gates" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("navigation", { name: "Gate codes view" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ New gate code" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Appointment" })).not.toBeInTheDocument();
  });

  it.each(["admin", "technician"])("opens Truck as a Schedule tab under one header for %s, and leaves its truck behind", async (role) => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
    renderSchedule("/admin/dispatch?tab=truck&tech=t1");
    expect(await screen.findByText("Truck workspace")).toBeInTheDocument();
    expect(screen.getAllByRole("navigation", { name: "Schedule section" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Truck" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "SOPs" }));
    expect(await screen.findByText("SOPs workspace")).toBeInTheDocument();
    expect(screen.getByTestId("location-search").textContent).toBe("/admin/dispatch?tab=protocols");
  });

  it("shows a technician what waits above Schedule, and holds the section while a reply is sending", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    mockLock.navigationBusy = true;
    try {
      renderSchedule("/admin/dispatch?tab=schedule");
      expect(await screen.findByText("Field notices")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "SOPs" }));
      expect(screen.getByRole("button", { name: "Schedule" })).toHaveAttribute("aria-current", "page");
      expect(screen.getByText("Field notices")).toBeInTheDocument();
    } finally { mockLock.navigationBusy = false; }
  });

  it("opens a technician's Schedule on the stops, under their clock and notices", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    vi.stubGlobal("fetch", vi.fn(async (url) => ({
      ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }),
      json: async () => (String(url).includes("rewards-scoreboard/availability") ? { available: true } : {}),
    })));
    try {
      renderSchedule("/admin/dispatch?tab=schedule");
      expect(await screen.findByText("Field notices")).toBeInTheDocument();
      expect(await screen.findByText(/Dispatch workspace:/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Scoreboard" }));
      await waitFor(() => expect(screen.queryByText("Field notices")).toBeNull());
    } finally { vi.unstubAllGlobals(); }
  });

  it("shows the office no field notices", async () => {
    renderSchedule("/admin/dispatch?tab=schedule");
    expect(await screen.findByText(/Dispatch workspace:/)).toBeInTheDocument();
    expect(screen.queryByText("Field notices")).toBeNull();
  });

  it("opens Gates for a technician (owner 2026-12-27)", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=gate-codes");
    expect(await screen.findByText("Gate code directory")).toBeInTheDocument();
  });

  it("opens the past service reports for a technician", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=reports");
    expect(await screen.findByText("Past service reports workspace")).toBeVisible();
    expect(screen.queryByText(/Dispatch workspace:/)).not.toBeInTheDocument();
  });
  it("renders SOPs outside DispatchPageV2 with no search bar above the Schedule tabs", async () => {
    renderSchedule("/admin/dispatch?tab=protocols");
    expect(await screen.findByText("SOPs workspace")).toBeInTheDocument();
    expect(screen.queryByText(/Dispatch workspace:/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Appointment" })).not.toBeInTheDocument();
    const scheduleTabs = screen.getByRole("navigation", { name: "Schedule section" });
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(scheduleTabs).toBeInTheDocument();
  });
});

it.each(["admin", "technician"])("swipes from SOPs to Gates (%s)", async (role) => {
  vi.stubGlobal("innerWidth", 390);
  localStorage.setItem("waves_admin_user", JSON.stringify({ role }));
  renderSchedule("/admin/dispatch?tab=protocols");
  const page = await screen.findByText("SOPs workspace");
  fireEvent.touchStart(page, { touches: [{ clientX: 300, clientY: 300 }] });
  fireEvent.touchMove(page, { touches: [{ clientX: 100, clientY: 300 }], cancelable: true });
  fireEvent.touchEnd(page, { touches: [] });
  expect(await screen.findByText("Gate code directory")).toBeInTheDocument();
  vi.unstubAllGlobals();
});

it("leaves pending visit actions behind on a tab change and retains the date and source", async () => {
  renderSchedule("/admin/dispatch?tab=schedule&date=2026-09-30&source=desk&customer=a&book=1&chooseTime=1&windowStart=10&propertyId=p&techId=t&appointment=z&moveVisit=z&completeService=z&completeSheet=1");
  fireEvent.click(await screen.findByRole("button", { name: "Board" }));
  expect(await screen.findByText("Dispatch board workspace")).toBeInTheDocument();
  expect(screen.getByTestId("location-search").textContent).toBe("/admin/dispatch?tab=board&date=2026-09-30&source=desk");
});
