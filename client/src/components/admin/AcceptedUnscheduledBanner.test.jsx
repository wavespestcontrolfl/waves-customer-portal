// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AcceptedUnscheduledBanner from "./AcceptedUnscheduledBanner";

afterEach(() => cleanup());

describe("AcceptedUnscheduledBanner", () => {
  it("hides when zero accepted estimates need scheduling", () => {
    const { container } = render(
      <AcceptedUnscheduledBanner
        estimates={[
          { id: "e1", status: "accepted", archivedAt: null, needsScheduling: false, onetimeTotal: 500 },
          { id: "e2", status: "sent", archivedAt: null, needsScheduling: false, onetimeTotal: 400 },
        ]}
        filter="all"
        onSelectFilter={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("shows count and waiting dollars and toggles needs_scheduling filter", () => {
    const onSelectFilter = vi.fn();
    const estimates = [
      { id: "e1", status: "accepted", archivedAt: null, needsScheduling: true, onetimeTotal: 1200 },
      { id: "e2", status: "accepted", archivedAt: null, needsScheduling: true, annualTotal: 800 },
      { id: "e3", status: "accepted", archivedAt: "2026-12-06T00:00:00Z", needsScheduling: true, onetimeTotal: 5000 },
    ];
    const { rerender } = render(
      <AcceptedUnscheduledBanner
        estimates={estimates}
        filter="all"
        onSelectFilter={onSelectFilter}
      />,
    );
    const banner = screen.getByTestId("accepted-unscheduled-banner");
    expect(banner).toHaveTextContent("2 accepted estimates need a visit scheduled · $2,000 waiting.");
    fireEvent.click(screen.getByRole("button", { name: "View unscheduled" }));
    expect(onSelectFilter).toHaveBeenCalledWith("needs_scheduling");

    rerender(
      <AcceptedUnscheduledBanner
        estimates={estimates}
        filter="needs_scheduling"
        onSelectFilter={onSelectFilter}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(onSelectFilter).toHaveBeenCalledWith("all");
  });
});
