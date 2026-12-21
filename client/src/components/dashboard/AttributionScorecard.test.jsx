/** @vitest-environment jsdom */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttributionScorecard } from "./charts";

describe("Marketing attribution", () => {
  afterEach(cleanup);

  const calls = { total_inbound_calls: 10, sources: [
    { name: "Website line", sourceType: "website", channel: "organic", calls: 8, uniqueCallers: 6 },
    { name: "Unmapped — 555", sourceType: "unmapped", calls: 2, uniqueCallers: 2 },
  ] };
  const leads = { total_leads: 30, total_booked: 6, overall_conversion_pct: 20, total_revenue: 1200, sources: [
    { name: "Website line", sourceType: "website", channel: "organic", leads: 25, booked: 6, revenue: 1200, cost: 0, roi: 9999 },
    { name: "Unattributed", sourceType: "unattributed", leads: 5, booked: 0 },
  ] };
  const channels = { channels: [{ channel: "web", leads: 24, pctOfTotal: 80 }, { channel: "phone", leads: 6, pctOfTotal: 20 }] };

  it("shows calls and leads side by side, never leads as a share of calls", () => {
    render(<AttributionScorecard callsBySource={calls} leadsBySource={leads} channelMix={channels} />);
    const tile = (label) => screen.getByText(label).parentElement.textContent;
    expect(tile("Calls")).toBe("Calls10");
    expect(tile("Leads")).toBe("Leads30");
    expect(tile("Booked")).toBe("Booked620% of leads");
    expect(tile("Won revenue")).toBe("Won revenue$1.2k");
    expect(screen.queryByText(/300%/)).not.toBeInTheDocument();
  });

  it("opens the Leads list only for a source the list can filter", () => {
    const onDrillSource = vi.fn();
    render(<AttributionScorecard callsBySource={calls} leadsBySource={leads} onDrillSource={onDrillSource} />);
    fireEvent.click(screen.getByRole("button", { name: "View Website line leads" }));
    expect(onDrillSource).toHaveBeenCalledWith("Website line");
    expect(screen.getByText("Unattributed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Unattributed/ })).not.toBeInTheDocument();
  });

  it("shows every source with a dash for what it does not have, and sorts by the tapped column", () => {
    render(<AttributionScorecard callsBySource={calls} leadsBySource={leads} />);
    fireEvent.click(screen.getByRole("button", { name: "Show all 3 sources" }));
    const row = (name) => screen.getByText(name).closest("tr");
    const cells = (name) => within(row(name)).getAllByRole("cell").slice(1).map((cell) => cell.textContent);
    expect(cells("Website line")).toEqual(["8", "6", "25", "6", "24%", "$1.2k", "∞"]);
    expect(cells("Unmapped — 555")).toEqual(["2", "2", "—", "—", "—", "—", "—"]);
    expect(cells("Unattributed")).toEqual(["—", "—", "5", "0", "0%", "—", "—"]);
    fireEvent.click(screen.getByRole("button", { name: "Calls" }));
    expect(screen.getByRole("columnheader", { name: /Calls/ })).toHaveAttribute("aria-sort", "descending");
    expect(screen.getAllByRole("row").slice(1).map((r) => r.firstChild.textContent)).toEqual([
      "Website lineorganic", "Unmapped — 555unmapped", "Unattributed",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Show top sources" }));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sorts revenue without a cost above every finite return, keeps the sort, and marks a low booking share", () => {
    const sources = [
      { name: "Paid search", sourceType: "ppc", leads: 10, booked: 1, revenue: 200, cost: 1, roi: 19900 },
      { name: "Free listing", sourceType: "gbp", leads: 5, booked: 2, revenue: 100, cost: 0, roi: 9999 },
      { name: "Other listing", sourceType: "gbp", leads: 4, booked: 0, revenue: 50, cost: 0, roi: 9999 },
    ];
    render(<AttributionScorecard callsBySource={{ sources: [] }} leadsBySource={{ sources }} />);
    const names = () => screen.getAllByRole("row").slice(1).map((r) => r.firstChild.textContent);
    fireEvent.click(screen.getByRole("button", { name: "Show all 3 sources" }));
    fireEvent.click(screen.getByRole("button", { name: "ROI" }));
    expect(names()).toEqual(["Free listing", "Other listing", "Paid search"]);
    expect(screen.getByText("10%")).toHaveClass("text-alert-fg");
    expect(screen.getByText("40%")).not.toHaveClass("text-alert-fg");
    expect(screen.getByText("0%")).not.toHaveClass("text-alert-fg"); // four leads are too few to judge
    fireEvent.click(screen.getByRole("button", { name: "Show top sources" }));
    fireEvent.click(screen.getByRole("button", { name: "Show all 3 sources" }));
    expect(names()).toEqual(["Free listing", "Other listing", "Paid search"]);
  });

  it("ranks the sources from the Sort by list, which a phone uses because the column headings are hidden there", () => {
    const sources = [
      { name: "Paid search", sourceType: "ppc", leads: 10, booked: 1, revenue: 200, cost: 1, roi: 19900 },
      { name: "Free listing", sourceType: "gbp", leads: 5, booked: 2, revenue: 100, cost: 0, roi: 9999 },
      { name: "Other listing", sourceType: "gbp", leads: 4, booked: 0, revenue: 50, cost: 0, roi: 9999 },
    ];
    render(<AttributionScorecard callsBySource={{ sources: [] }} leadsBySource={{ sources }} />);
    const names = () => screen.getAllByRole("row").slice(1).map((r) => r.firstChild.textContent);
    fireEvent.click(screen.getByRole("button", { name: "Show all 3 sources" }));
    const sortBy = screen.getByRole("combobox", { name: "Sort by" });
    expect(sortBy).toHaveValue("leads");
    fireEvent.change(sortBy, { target: { value: "booked" } });
    expect(names()).toEqual(["Free listing", "Paid search", "Other listing"]);
    expect(screen.getByRole("columnheader", { name: "Booked ↓" })).toHaveAttribute("aria-sort", "descending");
    fireEvent.change(sortBy, { target: { value: "name" } });
    expect(names()).toEqual(["Free listing", "Other listing", "Paid search"]);
  });
});
