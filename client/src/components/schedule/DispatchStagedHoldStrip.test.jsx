// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import DispatchStagedHoldStrip, {
  confirmEnRouteWithOpenOnSiteStop,
  parseCompleteServiceDeepLink,
  shouldMarkCompletionStatusDone,
  useCompleteServiceDeepLink,
} from "./DispatchStagedHoldStrip";
import ForgottenMoneyStrip from "../../pages/admin/ForgottenMoneyStrip";
import RouteFocus from "./RouteFocus";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("Schedule closeout, drive-off, and chemical review hold guards", () => {
  it("confirmEnRouteWithOpenOnSiteStop blocks drive-off when cancelled and ignores same-premise or other-tech stops", async () => {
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
    expect(await confirmEnRouteWithOpenOnSiteStop(stops, stops[1], cancelConfirm)).toBe(false);
    expect(cancelConfirm).toHaveBeenCalledTimes(1);
    expect(cancelConfirm.mock.calls[0][0]).toContain("Open Home (Pest Control) is still marked On site");

    const sameHomeConfirm = vi.fn(() => false);
    expect(await confirmEnRouteWithOpenOnSiteStop(stops, stops[2], sameHomeConfirm)).toBe(true);
    expect(sameHomeConfirm).not.toHaveBeenCalled();

    const otherTechConfirm = vi.fn(() => false);
    expect(await confirmEnRouteWithOpenOnSiteStop(stops, stops[3], otherTechConfirm)).toBe(true);
    expect(otherTechConfirm).not.toHaveBeenCalled();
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
        layout={{
          focus: {
            kind: "multi_active",
            stops,
            onSiteCount: 1,
            enRouteCount: 1,
            doneCount: 0,
            totalCount: 2,
            leftCount: 2,
          },
        }}
        date="2026-12-19"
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

  it("hydrates flat Schedule service rows with activeStagedHold into the background Held closeouts strip", async () => {
    const request = vi.fn(async () => ({}));
    const sendAfter = new Date(Date.now() + 45_000).toISOString();
    render(
      <DispatchStagedHoldStrip
        services={[
          {
            id: "svc-held-1",
            status: "on_site",
            customerName: "Elena Held",
            serviceType: "Pest Control",
            activeStagedHold: { id: "stage-99", status: "pending", sendAfter },
          },
        ]}
        operatorId="op-schedule-1"
        request={request}
        onOpenService={vi.fn()}
        onCommitted={vi.fn()}
      />,
    );

    const strip = await screen.findByRole("region", { name: "Held closeouts" });
    expect(strip).toHaveTextContent(/Pest Control/i);
  });
});
