// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPortal } from "react-dom";

vi.mock("../../components/admin/AdminCommandHeader", () => ({
  default: ({ sections, activeKey, onSectionChange, ariaLabel, actions = [], beforeSections }) => (
    <div>
      {beforeSections}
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

vi.mock("../../components/protocols/ProtocolGlancePanel", () => ({
  default: ({ barSlot }) => (
    <div>
      {barSlot ? createPortal(<div data-testid="protocol-ib-bar">Protocol Intelligence Bar</div>, barSlot) : null}
      <div>Shared protocol library workspace</div>
    </div>
  ),
}));

vi.mock("./DispatchBoardPage", () => ({
  default: () => <div>Dispatch board workspace</div>,
}));

vi.mock("./DispatchPageV2", () => ({
  ScheduleFollowUps: () => <div>Office follow-ups</div>,
  default: ({ activeTab }) => <div>Dispatch workspace: {activeTab}</div>,
}));

vi.mock("./AutoDispatchPage", () => ({
  default: ({ embedded }) => (
    <div>{embedded ? "Embedded automation workspace" : "Automation page"}</div>
  ),
}));

vi.mock("../../components/dispatch/DayScorecardPanel", () => ({
  default: () => <div>Scorecard workspace</div>,
}));

const mockTrackAdminPageView = vi.fn();
vi.mock("../../lib/adminUsage", () => ({
  trackAdminPageView: (...args) => mockTrackAdminPageView(...args),
}));

const mockAdminFetch = vi.fn();
vi.mock("../../lib/adminFetch", () => ({
  adminFetch: (...args) => mockAdminFetch(...args),
}));

import AdminDispatchPage from "./AdminDispatchPage";

beforeEach(() => {
  // The Automation tab is admin-only (requireAdmin API); default the suite
  // to an admin session so the full tab strip renders.
  localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
  // GATE_ROUTE_SCORECARD off by default — matches this page's behavior
  // before the scorecard existed for every test that doesn't say otherwise.
  mockAdminFetch.mockReset();
  mockTrackAdminPageView.mockReset();
  mockAdminFetch.mockResolvedValue({ ok: true, json: async () => ({ enabled: false }) });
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
  it.each(["follow-ups", "on-hold"])("opens %s separately from the calendar for admins", async (view) => {
    renderSchedule(`/admin/dispatch?tab=schedule&view=${view}`);
    expect(await screen.findByText("Office follow-ups")).toBeVisible();
    expect(screen.queryByText(/Dispatch workspace/)).toBeNull();
  });

  it("keeps the office lists unmounted for technicians following a saved link", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=schedule&view=follow-ups");
    expect(await screen.findByText("Dispatch workspace: board")).toBeVisible();
    expect(screen.queryByText("Office follow-ups")).toBeNull();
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
    expect(screen.getByRole("button", { name: "Add Appointment" })).toBeInTheDocument();
    cleanup();

    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=schedule");
    expect(screen.getByRole("button", { name: "Schedule" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Appointment" })).not.toBeInTheDocument();
  });

  it("exposes every Schedule section in the mobile tab strip", () => {
    renderSchedule("/admin/dispatch?tab=schedule");

    for (const label of ["Board", "Schedule", "Protocols"]) {
      expect(screen.getByRole("button", { name: label })).not.toHaveClass("hidden");
    }
    const scores = screen.getByRole("button", { name: "Scores" });
    expect(scores).not.toHaveClass("hidden");
    fireEvent.click(scores);
    expect(scores).toHaveAttribute("aria-current", "page");
  });

  it.each(["match", "csr", "insights"])("has no Matching, Booking or Insights tab, and an old ?tab=%s link opens Board", async (oldTab) => {
    // Matching and Booking showed fixed example slots and rules that never
    // ran (schedule audit S2/S3, hidden 2026-10-31); Insights showed a fixed
    // drive share and miscounted rates (hidden 2026-11-02).
    renderSchedule(`/admin/dispatch?tab=${oldTab}`);

    for (const label of ["Matching", "Booking", "Insights"]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
    expect(await screen.findByText("Dispatch board workspace")).toBeInTheDocument();
    expect(screen.queryByText(/Dispatch workspace:/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Board" })).toHaveAttribute("aria-current", "page");
  });

  it("gives a technician Schedule and Protocols only (Scores ranks jobs by revenue: owner only)", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=csr");

    // Board is a requireAdmin route too (codex #5683 r1).
    for (const label of ["Board", "Matching", "Booking", "Insights"]) {
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    }
    for (const label of ["Schedule", "Protocols"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "Scores" })).not.toBeInTheDocument();
    // A deep link to a hidden tab falls back to Schedule for a technician.
    expect(await screen.findByText(/Dispatch workspace:/)).toBeInTheDocument();
    expect(screen.queryByText("Dispatch board workspace")).not.toBeInTheDocument();
  });

  it("an admin still gets the Scores tab", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "admin" }));
    renderSchedule("/admin/dispatch?tab=board");
    expect(screen.getByRole("button", { name: "Scores" })).toBeInTheDocument();
  });

  it("a technician's ?tab=revenue deep link falls back to Schedule", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "technician" }));
    renderSchedule("/admin/dispatch?tab=revenue");
    expect(await screen.findByText(/Dispatch workspace:/)).toBeInTheDocument();
  });

  it("keeps the Scorecard tab off the strip while GATE_ROUTE_SCORECARD is off", async () => {
    renderSchedule("/admin/dispatch?tab=board");
    await waitFor(() => expect(mockAdminFetch).toHaveBeenCalledWith("/admin/route-scorecard/status"));
    expect(screen.queryByRole("button", { name: "Scorecard" })).not.toBeInTheDocument();
  });

  it("adds the Scorecard tab once the gate's own status endpoint reports it enabled", async () => {
    mockAdminFetch.mockResolvedValue({ ok: true, json: async () => ({ enabled: true }) });
    renderSchedule("/admin/dispatch?tab=board");
    const button = await screen.findByRole("button", { name: "Scorecard" });
    fireEvent.click(button);
    expect(await screen.findByText("Scorecard workspace")).toBeInTheDocument();
  });

  // Codex P2 (round 7): a direct ?tab=scorecard load used to resolve to
  // Board while /status was in flight — rendering the wrong workspace and
  // firing an authoritative Board beacon before switching to Scorecard.
  it("holds a direct scorecard deep link unresolved until the gate status settles", async () => {
    let resolveStatus;
    mockAdminFetch.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));
    renderSchedule("/admin/dispatch?tab=scorecard");
    expect(screen.getByText("Loading schedule…")).toBeInTheDocument();
    expect(screen.queryByText("Dispatch board workspace")).not.toBeInTheDocument();
    expect(mockTrackAdminPageView).not.toHaveBeenCalled();

    resolveStatus({ ok: true, json: async () => ({ enabled: true }) });
    expect(await screen.findByText("Scorecard workspace")).toBeInTheDocument();
    expect(mockTrackAdminPageView).toHaveBeenCalledTimes(1);
    expect(mockTrackAdminPageView).toHaveBeenCalledWith(expect.objectContaining({ search: "?tab=scorecard", authoritative: true }));
  });

  it("falls a scorecard deep link back to Board only once the status says the gate is off (or fails)", async () => {
    let resolveStatus;
    mockAdminFetch.mockReturnValue(new Promise((resolve) => { resolveStatus = resolve; }));
    renderSchedule("/admin/dispatch?tab=scorecard");
    expect(screen.queryByText("Dispatch board workspace")).not.toBeInTheDocument();
    resolveStatus({ ok: false });
    expect(await screen.findByText("Dispatch board workspace")).toBeInTheDocument();
    expect(mockTrackAdminPageView).toHaveBeenCalledTimes(1);
    expect(mockTrackAdminPageView).toHaveBeenCalledWith(expect.objectContaining({ search: "?tab=board" }));
  });

  it("never requests the gate status for a technician account", async () => {
    localStorage.setItem("waves_admin_user", JSON.stringify({ role: "tech" }));
    renderSchedule("/admin/dispatch?tab=board");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockAdminFetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Scorecard" })).not.toBeInTheDocument();
  });

  it("renders Protocols outside DispatchPageV2 with the Protocol Intelligence Bar positioned before Schedule tabs", async () => {
    renderSchedule("/admin/dispatch?tab=protocols");
    expect(await screen.findByText("Shared protocol library workspace")).toBeInTheDocument();
    expect(screen.queryByText(/Dispatch workspace:/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Appointment" })).not.toBeInTheDocument();

    const bar = await screen.findByTestId("protocol-ib-bar");
    const scheduleTabs = screen.getByRole("navigation", { name: "Schedule section" });
    expect(bar.compareDocumentPosition(scheduleTabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
