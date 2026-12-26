// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RetentionCohortGrid } from "../../../components/dashboard/charts";

afterEach(cleanup);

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
