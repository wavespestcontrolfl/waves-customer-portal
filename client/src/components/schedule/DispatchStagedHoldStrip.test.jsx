// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DispatchStagedHoldStrip, {
  confirmEnRoute,
  enRouteQuestion,
  findOtherOpenOnSiteStop,
  parseCompleteServiceDeepLink,
  shouldMarkCompletionStatusDone,
  useCompleteServiceDeepLink,
  useScheduleHolds,
} from "./DispatchStagedHoldStrip";
import ForgottenMoneyStrip from "../../pages/admin/ForgottenMoneyStrip";
import RouteFocus from "./RouteFocus";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Schedule closeout, drive-off, and chemical review hold guards", () => {
  it("confirmEnRoute blocks drive-off when cancelled and ignores same-premise or other-tech stops", async () => {
    const stops = [
      {
        id: "stop-1",
        status: "on_site",
        technicianId: "tech-1",
        customerName: "Open Home",
        serviceTypeDisplay: "Pest Control",
        address: "100 First St, Bradenton",
      },
      {
        id: "stop-2",
        status: "confirmed",
        technicianId: "tech-1",
        customerName: "Next Home",
        serviceTypeDisplay: "Lawn Care",
        address: "200 Second Ave, Bradenton",
      },
      {
        id: "stop-same-home",
        status: "confirmed",
        technicianId: "tech-1",
        customerName: "Open Home",
        serviceTypeDisplay: "Mosquito",
        address: "100 First St, Bradenton",
      },
      {
        id: "stop-other-tech",
        status: "confirmed",
        technicianId: "tech-2",
        customerName: "Other Route",
        address: "300 Third Blvd, Sarasota",
      },
    ];

    const cancelConfirm = vi.fn(async () => false);
    expect(await confirmEnRoute(stops, stops[1], cancelConfirm)).toBe(false);
    expect(cancelConfirm).toHaveBeenCalledTimes(1);
    expect(cancelConfirm.mock.calls[0][0]).toContain("Open Home (Pest Control) is still marked On site");

    const sameHomeConfirm = vi.fn(() => false);
    expect(await confirmEnRoute(stops, stops[2], sameHomeConfirm)).toBe(true);
    expect(sameHomeConfirm).not.toHaveBeenCalled();

    const otherTechConfirm = vi.fn(() => false);
    expect(await confirmEnRoute(stops, stops[3], otherTechConfirm)).toBe(true);
    expect(otherTechConfirm).not.toHaveBeenCalled();
  });

  describe("asks before a stop goes en route out of turn", () => {
    const stop = (id, windowStart, extra = {}) => ({
      id, windowStart, status: "confirmed", technicianId: "tech-1", customerName: `Home ${id}`,
      address: `${id} Sample St`, scheduledDate: "2026-12-24", ...extra,
    });
    const day = (extra = {}) => [stop("1", "08:00", extra), stop("2", "09:00"), stop("3", "10:00"), stop("4", "12:00")];

    it("asks for the fourth stop while three are open, and not for the next one", async () => {
      const stops = day();
      const confirmFn = vi.fn(async () => false);
      expect(await confirmEnRoute(stops, stops[3], confirmFn)).toBe(false);
      expect(confirmFn.mock.calls[0][0]).toContain("3 earlier stops are still open. Home 1 is first.");
      expect(confirmFn.mock.calls[0][1].title).toBe("Head to Home 4?");
      expect(await confirmEnRoute(stops, stops[0], confirmFn)).toBe(true);
      expect(confirmFn).toHaveBeenCalledTimes(1);
    });

    it("asks while another stop is en route, whichever comes first in the day", () => {
      const stops = day({ status: "completed" });
      stops[3].status = "en_route";
      expect(enRouteQuestion(stops, stops[1]).message).toContain("Home 4 is still marked En route.");
    });

    it("goes straight through once the earlier stops are finished, skipped or cancelled", () => {
      const stops = day({ status: "completed" });
      stops[1].status = "skipped";
      stops[2].status = "cancelled";
      expect(enRouteQuestion(stops, stops[3])).toBeNull();
    });

    it("ignores another technician, another day, the same home and a closeout being sent", () => {
      const target = stop("4", "12:00");
      const others = [
        stop("a", "08:00", { technicianId: "tech-2", status: "en_route" }), stop("b", "08:00", { scheduledDate: "2026-12-23" }),
        stop("c", "08:00", { address: target.address }), stop("d", "08:00", { status: "en_route", activeStagedHold: { status: "pending" } }),
      ];
      expect(enRouteQuestion([...others, target], target)).toBeNull();
    });
  });

  it("parses cross-day ?completeService deep links and preserves non-completed status during 60s staged holds", () => {
    const params = new URLSearchParams("tab=schedule&date=2026-12-18&completeService=svc-99&completeSheet=1");
    expect(parseCompleteServiceDeepLink(params)).toEqual({
      id: "svc-99",
      targetDate: "2026-12-18",
      asComplete: true,
    });
    expect(shouldMarkCompletionStatusDone({ staged: true })).toBe(false);
    expect(shouldMarkCompletionStatusDone({ status: "completed", staged: true })).toBe(true);
    expect(shouldMarkCompletionStatusDone({ ok: true })).toBe(true);
  });

  it("renders clickable active-visit chips in RouteFocus when multiple stops are active", () => {
    const onViewStop = vi.fn();
    const stops = [
      { id: "a1", status: "on_site", customerName: "Alice Active", windowStart: "09:00" },
      { id: "a2", status: "en_route", customerName: "Bob EnRoute", windowStart: "10:30" },
    ];
    render(
      <RouteFocus
        focus={{
          kind: "multi_active",
          stops,
          onSiteCount: 1,
          enRouteCount: 1,
          doneCount: 0,
          totalCount: 2,
          leftCount: 2,
        }}
        verifiedRole="admin"
        isMobile={false}
        services={stops}
        onViewStop={onViewStop}
      />,
    );
    const chip = screen.getByRole("button", { name: /Alice Active · On site/i });
    fireEvent.click(chip);
    expect(onViewStop).toHaveBeenCalledWith(stops[0]);
  });

  it("navigates in-app via React Router Link when clicking Open visit in ForgottenMoneyStrip", async () => {
    localStorage.setItem("waves_admin_token", "test-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          totalCount: 1,
          summary: { stuckOnSiteCount: 1, stuckOnSiteUsd: 135, droppedBookingsCount: 0, forgottenQuotesCount: 0 },
          stuckOnSite: [
            {
              id: "svc-stuck-1",
              customerName: "Synthetic Customer",
              serviceType: "Pest Control",
              scheduledDate: "2026-12-18",
              estimatedPrice: 135,
              link: "/admin/dispatch?tab=schedule&date=2026-12-18&completeService=svc-stuck-1",
            },
          ],
          droppedBookings: [],
          forgottenQuotes: [],
        }),
        text: async () => "{}",
        clone() { return this; },
      })),
    );

    function Probe() {
      const loc = useLocation();
      return <output data-testid="loc">{loc.pathname}{loc.search}</output>;
    }

    render(
      <MemoryRouter initialEntries={["/admin/dispatch"]}>
        <ForgottenMoneyStrip enabled />
        <Routes>
          <Route path="*" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    );

    const openLink = await screen.findByRole("link", { name: "Open visit" });
    fireEvent.click(openLink);
    expect(screen.getByTestId("loc")).toHaveTextContent(
      "/admin/dispatch?tab=schedule&date=2026-12-18&completeService=svc-stuck-1",
    );
  });

  it("opens consecutive same-date ?completeService deep links immediately without waiting for a schedule reload", async () => {
    const handleComplete = vi.fn();
    const setViewMode = vi.fn();
    const setDate = vi.fn();
    const completedVisitOwesCompletion = () => false;
    const staticData = {
      date: "2026-12-19",
      services: [
        { id: "svc-same-1", status: "on_site", customerName: "Visit One" },
        { id: "svc-same-2", status: "on_site", customerName: "Visit Two" },
      ],
    };

    function DeepLinkHarness() {
      const [searchParams, setSearchParams] = useSearchParams();
      useCompleteServiceDeepLink({
        searchParams,
        setSearchParams,
        date: "2026-12-19",
        viewMode: "day",
        setViewMode,
        setDate,
        data: staticData,
        loading: false,
        handleComplete,
        completedVisitOwesCompletion,
      });
      return (
        <div>
          <Link to="/admin/dispatch?tab=schedule&date=2026-12-19&completeService=svc-same-1">Open First</Link>
          <Link to="/admin/dispatch?tab=schedule&date=2026-12-19&completeService=svc-same-2&completeSheet=1">Open Second</Link>
          <Link to="/admin/dispatch?tab=schedule&date=2026-12-19&completeService=svc-same-2&completeSheet=1&onSiteMinutes=34">Open Left</Link>
          <Link to="/admin/dispatch?tab=schedule&date=2026-12-19&completeService=svc-same-2&completeSheet=1&onSiteMinutes=abc">Open Bad</Link>
          <output data-testid="qs">{searchParams.toString()}</output>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/admin/dispatch?tab=schedule&date=2026-12-19"]}>
        <DeepLinkHarness />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("link", { name: "Open First" }));
    await waitFor(() => expect(handleComplete).toHaveBeenCalledTimes(1));
    expect(handleComplete).toHaveBeenNthCalledWith(1, staticData.services[0], { fullForm: true });
    expect(screen.getByTestId("qs")).not.toHaveTextContent("completeService");

    fireEvent.click(screen.getByRole("link", { name: "Open Second" }));
    await waitFor(() => expect(handleComplete).toHaveBeenCalledTimes(2));
    expect(handleComplete).toHaveBeenNthCalledWith(2, staticData.services[1], { fullForm: false });

    fireEvent.click(screen.getByRole("link", { name: "Open Left" }));
    await waitFor(() => expect(handleComplete).toHaveBeenCalledTimes(3));
    expect(handleComplete).toHaveBeenNthCalledWith(3, { ...staticData.services[1], onSiteMinutes: "34" }, { fullForm: false });
    expect(screen.getByTestId("qs")).not.toHaveTextContent("onSiteMinutes");

    fireEvent.click(screen.getByRole("link", { name: "Open Bad" }));
    await waitFor(() => expect(handleComplete).toHaveBeenCalledTimes(4));
    expect(handleComplete).toHaveBeenNthCalledWith(4, staticData.services[1], { fullForm: false });
  });

  describe("a closeout in its 60 seconds", () => {
    const visit = (id, extra = {}) => ({ id, status: "on_site", customerName: "Dana Pruitt", serviceType: "Pest Control", technicianId: "op-1", billingLane: {}, ...extra });
    const stage = (extra = {}) => ({ id: "stage-9", status: "pending", sendAfter: new Date(Date.now() + 45_000).toISOString(), ...extra });
    const api = {};
    function Harness({ services, onOpenService = vi.fn(), closeSheets = vi.fn(), onRefresh = vi.fn() }) {
      api.holds = useScheduleHolds({ services, operatorId: "op-1", request: api.request, onOpenService, closeSheets, onRefresh });
      return <DispatchStagedHoldStrip {...api.holds.strip} />;
    }
    beforeEach(() => { window.sessionStorage.clear(); api.request = vi.fn(async () => ({})); });

    it("shows the finished customer with Undo, and counts the stop as done", async () => {
      const services = [visit("v1", { activeStagedHold: stage() }), visit("v2", { customerName: "Lee Grant", status: "confirmed" })];
      render(<Harness services={services} />);
      const strip = await screen.findByRole("region", { name: "Held closeouts" });
      expect(strip).toHaveTextContent(/^Dana P\. finished\. Sending in \d+sUndo$/);
      expect(screen.getByRole("button", { name: "Undo Dana P." })).toBeInTheDocument();
      expect(api.holds.day.map((row) => row.status)).toEqual(["completed", "confirmed"]);
    });

    it("leaves Undo to the technician whose closeout it is", async () => {
      render(<Harness services={[visit("v1", { technicianId: "op-2", activeStagedHold: stage() })]} />);
      expect(await screen.findByRole("region", { name: "Held closeouts" })).toHaveTextContent(/Dana P\. finished/);
      expect(screen.queryByRole("button", { name: /Undo/ })).toBeNull();
    });

    it("a send that failed puts the stop back and says so", async () => {
      const services = [visit("v1", { activeStagedHold: stage({ status: "failed", lastError: "No product amount" }) })];
      render(<Harness services={services} />);
      expect(await screen.findByRole("button", { name: /Dana P\. not sent/ })).toBeInTheDocument();
      expect(api.holds.day[0].status).toBe("on_site");
    });

    it("closes the sheet as soon as the send is held, except on a visit collected at the door", async () => {
      const closeSheets = vi.fn();
      const onRefresh = vi.fn();
      const services = [visit("v1"), visit("v2", { estimatedPrice: 90, createInvoiceOnComplete: true })];
      render(<Harness services={services} closeSheets={closeSheets} onRefresh={onRefresh} />);
      expect(api.holds.sheetFields(services[1]).driveway.onOneTapStaged).toBeUndefined();
      const { driveway } = api.holds.sheetFields(services[0]);
      expect(driveway.closeOnHold).toBe(true);
      act(() => driveway.onOneTapStaged(stage()));
      expect(closeSheets).toHaveBeenCalledTimes(1);
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(await screen.findByText(/Dana P\. finished\. Sending in/)).toBeInTheDocument();
      expect(api.holds.day[0].status).toBe("completed");
    });

    it("a send taken back on another phone opens the stop again, though the day still lists the hold", async () => {
      api.request = vi.fn(async () => ({ staged: { id: "stage-9", status: "cancelled" } }));
      const services = [visit("v1", { address: "1 Elm St", activeStagedHold: stage({ sendAfter: new Date(Date.now() - 1000).toISOString() }) })];
      render(<Harness services={services} />);
      await waitFor(() => expect(api.request).toHaveBeenCalled(), { timeout: 6000 });
      await waitFor(() => expect(api.holds.day[0].status).toBe("on_site"));
      expect(findOtherOpenOnSiteStop(api.holds.day, visit("v2", { address: "2 Oak St" }))?.id).toBe("v1");
    }, 10_000);

    it("a send that went out stays done until the day is read again", async () => {
      api.request = vi.fn(async () => ({ staged: { id: "stage-9", status: "committed" } }));
      const onRefresh = vi.fn();
      const services = [visit("v1", { activeStagedHold: stage({ sendAfter: new Date(Date.now() - 1000).toISOString() }) })];
      const { rerender } = render(<Harness services={services} onRefresh={onRefresh} />);
      await waitFor(() => expect(onRefresh).toHaveBeenCalled(), { timeout: 6000 });
      expect(api.holds.day[0].status).toBe("completed");
      rerender(<Harness services={[visit("v1")]} onRefresh={onRefresh} />);
      expect(api.holds.day[0].status).toBe("on_site");
    }, 10_000);

    it("asks about a stop whose send failed after the day was read", async () => {
      api.request = vi.fn(async () => ({ staged: { id: "stage-9", status: "failed", lastError: "No product amount" } }));
      const services = [visit("v1", { address: "1 Elm St", activeStagedHold: stage({ sendAfter: new Date(Date.now() - 1000).toISOString() }) })];
      render(<Harness services={services} />);
      await screen.findByRole("button", { name: /Dana P\. not sent/ }, { timeout: 6000 });
      expect(findOtherOpenOnSiteStop(api.holds.day, visit("v2", { address: "2 Oak St" }))?.id).toBe("v1");
    }, 10_000);

    it("does not ask about a finished stop when heading to the next one", () => {
      const next = visit("v2", { status: "confirmed", address: "2 Oak St" });
      expect(findOtherOpenOnSiteStop([visit("v1", { address: "1 Elm St" }), next], next)?.id).toBe("v1");
      expect(findOtherOpenOnSiteStop([visit("v1", { address: "1 Elm St", activeStagedHold: stage() }), next], next)).toBeNull();
    });
  });
});
