// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ChurnParetoCard from "./ChurnParetoCard";
import { RetentionCohortGrid } from "../../../components/dashboard/charts";

afterEach(cleanup);

describe("ChurnParetoCard", () => {
  it("lists every reason with its lost revenue, customers and running total, and keeps the unclassified share in view", () => {
    render(<ChurnParetoCard data={{
      totals: { mrr: 500, customers: 6 },
      unclassifiedShare: 33,
      reasons: [
        { code: "moved", label: "Moved away", mrr: 300, customers: 4, mrrShare: 60, cumulativePct: 60 },
        { code: "price", label: "Price", mrr: 0, customers: 0, mrrShare: 0, cumulativePct: 60 },
        { code: "unclassified", label: "Unclassified", mrr: 200, customers: 2, mrrShare: 40, cumulativePct: 100 },
      ],
    }} />);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Moved away$3004 customers60% running total", "Unclassified$2002 customers100% running total"]);
    expect(screen.getByText("33% unclassified")).toBeInTheDocument();
  });
});

describe("RetentionCohortGrid", () => {
  const cohorts = [{ month: "2026-01", label: "Jan ’26", size: 10, baseMrr: 400, retention: [100, 90, 80, 80, 70, 70, 60], retentionMrr: [100, 95, 110, 110, 90, 90, 80] }];
  const headers = () => screen.getAllByText(/^M\d+$/).map((h) => h.textContent);
  const setWidth = (width) => vi.stubGlobal("innerWidth", width);
  afterEach(() => vi.unstubAllGlobals());

  it("shows every month on a computer and four milestone months on a phone", () => {
    setWidth(1440);
    render(<RetentionCohortGrid cohorts={cohorts} maxOffset={6} />);
    expect(headers()).toEqual(["M0", "M1", "M2", "M3", "M4", "M5", "M6"]);
    cleanup();
    setWidth(390);
    render(<RetentionCohortGrid cohorts={cohorts} maxOffset={6} />);
    expect(headers()).toEqual(["M1", "M3", "M6"]);
  });

  it("switches from customers kept to revenue kept, which can pass 100%", () => {
    setWidth(1440);
    render(<RetentionCohortGrid cohorts={cohorts} maxOffset={6} />);
    expect(screen.queryByText("110")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Net MRR" }));
    expect(screen.getAllByText("110")).toHaveLength(2);
    expect(screen.getByText("Net revenue retained. Over 100% = expansion.")).toBeInTheDocument();
  });

  it("goes back to customers kept when a refresh brings no revenue, and names each row and column", () => {
    setWidth(1440);
    const { rerender } = render(<RetentionCohortGrid cohorts={cohorts} maxOffset={6} />);
    fireEvent.click(screen.getByRole("tab", { name: "Net MRR" }));
    rerender(<RetentionCohortGrid cohorts={[{ ...cohorts[0], retentionMrr: [null, null] }]} maxOffset={6} />);
    expect(screen.queryByRole("tab", { name: "Net MRR" })).not.toBeInTheDocument();
    const row = screen.getByRole("rowheader", { name: "Jan ’26" }).closest("tr");
    expect(within(row).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["10", "100", "90", "80", "80", "70", "70", "60"]);
    expect(screen.getByRole("table", { name: "Retention by month joined" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "M6" })).toBeInTheDocument();
  });
});
