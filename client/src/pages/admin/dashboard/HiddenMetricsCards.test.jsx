// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import OpsScoreboardCard, { hasOps } from "./OpsScoreboardCard";

afterEach(cleanup);

describe("OpsScoreboardCard", () => {
  it("renders voicemail alert, drive/stop, bookings, route adherence, and picker conversion", () => {
    render(
      <OpsScoreboardCard
        data={{
          window: { from: "2026-11-20", to: "2026-11-26" },
          aiCallShare: { aiHandled: 10, transferred: 2, humanAnswered: 3, voicemail: 5, share: 0.67 },
          driveMinutesPerStop: { share: 11.4, timedStops: 42, completedStops: 45, vanDrivingMiles: 312.6 },
          bookingsWithoutStaff: { share: 0.4, ai: 3, customerSelfServe: 1, staff: 6, aiPendingReview: 2 },
          aiRouteDays: { share: 0.75, daysFollowed: 6, denominator: 8 },
          customerPickerConversion: { numerator: 5, denominator: 10, share: 0.5 },
        }}
      />,
    );
    const voicemail = screen.getByText("25% of calls went to voicemail");
    expect(voicemail.className).toContain("text-alert-fg");
    expect(voicemail.closest("figure")).toHaveTextContent("10 AI · 3 staff · 2 transferred");
    expect(voicemail.closest("figure")).toHaveTextContent("Voicemail 5");
    expect(screen.getByText("11.4 min")).toBeInTheDocument();
    expect(screen.getByText(/313 van miles/)).toBeInTheDocument();
    expect(screen.getByText("40% of bookings came in without staff")).toBeInTheDocument();
    expect(screen.getByText(/2 pending/)).toBeInTheDocument();
    expect(screen.getByText("75%")).toBeInTheDocument();
    expect(screen.getByText(/50%/)).toBeInTheDocument();
  });

  it("counts the time picker as something to show, also when it could not be read", () => {
    const quiet = { aiCallShare: {}, driveMinutesPerStop: {}, bookingsWithoutStaff: {}, aiRouteDays: {} };
    expect(hasOps(quiet)).toBe(false);
    expect(hasOps({ ...quiet, customerPickerConversion: { numerator: 0, denominator: 4, share: 0 } })).toBe(true);
    expect(hasOps({ ...quiet, customerPickerConversion: { error: "unavailable" } })).toBe(true);
    // Van miles and bookings waiting for review count without a share of their own.
    expect(hasOps({ ...quiet, driveMinutesPerStop: { share: null, vanDrivingMiles: 40 } })).toBe(true);
    expect(hasOps({ ...quiet, bookingsWithoutStaff: { share: null, aiPendingReview: 2 } })).toBe(true);
  });

  it("handles degraded sub-metrics without crashing", () => {
    render(
      <OpsScoreboardCard
        data={{
          window: { from: "2026-11-20", to: "2026-11-26" },
          aiCallShare: { error: "unavailable" },
          driveMinutesPerStop: { error: "unavailable" },
          bookingsWithoutStaff: { error: "unavailable" },
          aiRouteDays: { error: "unavailable" },
        }}
      />,
    );
    expect(screen.getAllByText("—")).toHaveLength(4);
    expect(screen.getAllByText("Some weekly numbers could not be loaded.")).toHaveLength(1);
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();
  });
});
