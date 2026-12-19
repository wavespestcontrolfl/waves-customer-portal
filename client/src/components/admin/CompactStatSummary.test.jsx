// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CompactStatSummary, CompactStatItem, CompactStatDisclosure } from "./CompactStatSummary";

afterEach(cleanup);

describe("CompactStatSummary", () => {
  it("renders compact UiSurface with labels, values, unknown markers, and single-node JSX subtext", () => {
    const { container } = render(
      <CompactStatSummary
        columns={3}
        items={[
          { label: "Pending", value: null, sub: "Processing", tone: "muted" },
          { label: "Total Reviews", value: 142, sub: <span>4.9 stars</span> },
          { label: "Annual Revenue", value: "$1,234,567.89" },
        ]}
      />,
    );

    const surface = container.querySelector('[data-ui-density="compact"]');
    expect(surface).toBeInTheDocument();
    expect(screen.getByText("Pending")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
    expect(screen.getByText("Processing")).toBeInTheDocument();
    expect(screen.getAllByText("4.9 stars")).toHaveLength(1);
    expect(screen.getByText("$1,234,567.89")).toHaveClass("break-words", "u-nums");
  });

  it("applies semantic alert and warning tokens and omits falsy conditional items", () => {
    render(
      <CompactStatSummary
        columns={2}
        items={[
          { label: "Overdue Maintenance", value: 3, alert: true },
          { label: "Warnings", value: 2, tone: "warn", sub: "1 expiring soon" },
          false,
          null,
        ]}
      />,
    );

    expect(screen.getByText("3")).toHaveClass("text-alert-fg");
    expect(screen.getByText("2")).toHaveClass("text-warn-fg");
    expect(screen.getByText("1 expiring soon")).toHaveClass("text-warn-fg");
    expect(screen.queryByText("false")).not.toBeInTheDocument();
  });

  it("supports children mode with CompactStatItem", () => {
    render(
      <CompactStatSummary columns={2}>
        <CompactStatItem label="AR overdue" value="$420.00" alert />
        <CompactStatItem label="Current" value="$0.00" />
      </CompactStatSummary>,
    );

    expect(screen.getByText("AR overdue")).toBeInTheDocument();
    expect(screen.getByText("$420.00")).toHaveClass("text-alert-fg");
    expect(screen.getByText("Current")).toBeInTheDocument();
  });

  it("returns null when given no visible items", () => {
    const { container } = render(<CompactStatSummary items={[false, null]} />);
    expect(container.firstChild).toBeNull();
  });
});

describe("CompactStatDisclosure", () => {
  it.each([
    "Year-to-date totals",
    "Review totals",
    "Application totals",
  ])("renders native details/summary disclosure for %s and toggles open", (summaryLabel) => {
    const { container } = render(
      <CompactStatDisclosure
        label={summaryLabel}
        items={[
          { label: "Metric A", value: "12", sub: "miles" },
          false,
          { label: "Metric B", value: "94%", tone: "success" },
        ]}
      />,
    );

    const details = container.querySelector("details");
    const summary = screen.getByText(summaryLabel);
    expect(details).toBeInTheDocument();
    expect(details.open).toBe(false);
    expect(summary.tagName).toBe("SUMMARY");

    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(screen.getByText("Metric A")).toBeInTheDocument();
    expect(screen.getByText("miles")).toBeInTheDocument();
    expect(screen.getByText("94%")).toHaveClass("text-green-700");
  });

  it("returns null when all disclosure items are falsy", () => {
    const { container } = render(
      <CompactStatDisclosure label="Year-to-date totals" items={[false, null]} />,
    );
    expect(container.firstChild).toBeNull();
  });
});
