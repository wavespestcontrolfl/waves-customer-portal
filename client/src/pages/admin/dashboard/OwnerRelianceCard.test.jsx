// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, test } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import OwnerRelianceCard from "./OwnerRelianceCard";

const owner = (hours = {}, share = {}) => ({
  ownerFieldHoursPerWeek: { sources: { last4Weeks: "time_clock", last12Weeks: "time_clock" }, last4Weeks: 31.5, last12Weeks: 28, ...hours },
  nonOwnerStopShare: { share: 0.25, ownerStops: 300, otherStops: 100, unassignedStops: 0, ...share },
});
const mount = (ownerReliance) => render(<OwnerRelianceCard data={{ errors: {}, ownerReliance }} />);

describe("OwnerRelianceCard", () => {
  afterEach(cleanup);

  test("shows the owner's hours in both windows and the share of stops others do", () => {
    mount(owner());
    expect(screen.getByText("31.5 h")).toBeInTheDocument();
    expect(screen.getByText("Hours from the time clock")).toBeInTheDocument();
    expect(screen.getByText(/28\.0 h per week over the last 12 weeks · from the time clock/)).toBeInTheDocument();
    expect(screen.getByText(/25% of the last 12 months.* stops done by someone other than the owner \(100 of 400\)/)).toBeInTheDocument();
  });

  test("each window names its own source, and an estimate from stops says so", () => {
    mount(owner({ sources: { last4Weeks: "stops_standard", last12Weeks: "time_clock" } }));
    expect(screen.getByText("Hours estimated from completed stops (no time-clock shifts)")).toBeInTheDocument();
    expect(screen.getByText(/over the last 12 weeks · from the time clock/)).toBeInTheDocument();
  });

  test("a failed metric is unavailable, with the server's reason when it has one, never zero or 100%", () => {
    mount(null);
    expect(screen.getByText("Unavailable. Try again shortly.")).toBeInTheDocument();
    cleanup();
    mount({ ownerFieldHoursPerWeek: null, nonOwnerStopShare: null, unavailableReason: "The owner cannot be told apart." });
    expect(screen.getByText("Unavailable. The owner cannot be told apart.")).toBeInTheDocument();
    expect(screen.queryByText(/0\.0 h|100%/)).not.toBeInTheDocument();
  });

  test("a share with no stops shows a dash, never 0%", () => {
    mount(owner({}, { share: null, ownerStops: 0, otherStops: 0 }));
    expect(screen.getByText(/^— of the last 12 months/)).toBeInTheDocument();
    expect(screen.queryByText(/0%/)).not.toBeInTheDocument();
  });

  test("no data yet shows loading", () => {
    render(<OwnerRelianceCard data={null} />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });
});
