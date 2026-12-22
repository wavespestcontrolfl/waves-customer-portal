/** @vitest-environment jsdom */
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CapitalAllocationCard } from "./charts";

// The Growth tab's "Lead sources" card (dashboard plan step 3): rows arrive ranked
// from server/services/capital-allocation.js.
const row = (over) => ({
  sourceKey: over.source.toLowerCase().replace(/\W+/g, "_"),
  adSpend: 0, allInSpend: 0, customers: 6, leads: 0, closeRate: null,
  costPerPlanCustomer: null, partialCost: true, confidence: "ok", profitAfterCost: 0,
  ...over,
});
const channels = [
  row({ source: "Google Business", allInSpend: 1200, leads: 120, closeRate: 12.5, costPerPlanCustomer: 80, profitAfterCost: 9600 }),
  row({ source: "AI Assistant", leads: 10, closeRate: 10, profitAfterCost: 400, customers: 3, confidence: "low" }),
  row({ source: "Google Ads", adSpend: 180, allInSpend: 180, leads: 5, closeRate: 20, costPerPlanCustomer: 180, partialCost: false, customers: 2, confidence: "low", profitAfterCost: 250 }),
  row({ source: "Google LSA", adSpend: 300, allInSpend: 300, leads: 3, closeRate: 0, partialCost: false, customers: 1, confidence: "low", profitAfterCost: -40 }),
  row({ source: "Van Wrap", allInSpend: 150, customers: 0, confidence: "low", profitAfterCost: -150 }),
];
// Read as a person does: a non-breaking space is a space.
const rowText = (name) => screen.getByText(name).closest("li").textContent.replace(/\u00a0/g, " ");

describe("Lead sources card", () => {
  afterEach(cleanup);

  it("keeps the server's rank and shows each source's three numbers", () => {
    render(<CapitalAllocationCard data={{ channels }} />);
    expect(screen.getByText("First-year profit after cost")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").map((li) => channels.find((c) => li.textContent.startsWith(c.source))?.source))
      .toEqual(["Google Business", "AI Assistant", "Google Ads", "Google LSA", "Van Wrap"]);
    expect(rowText("Google Business")).toContain("$9,600At least $80 per new plan customer · 12.5% close · 120 leads");
  });

  it("reads a recorded-only cost as a floor and flags a small paid sample", () => {
    render(<CapitalAllocationCard data={{ channels }} />);
    expect(rowText("Google Ads")).toContain("$180 per new plan customer");
    expect(rowText("Google Ads")).not.toContain("At least");
    expect(rowText("Google Ads")).toContain("Low sample · n=2");
    // No cost at all says so in words; a free source or one with no customer has no sample to judge.
    expect(rowText("AI Assistant")).not.toMatch(/At least|Low sample/);
    expect(rowText("Van Wrap")).not.toContain("Low sample");
  });

  it("names a missing cost instead of showing $0", () => {
    render(<CapitalAllocationCard data={{ channels }} />);
    expect(rowText("AI Assistant")).toContain("No cost recorded · 10% close · 10 leads");
    expect(rowText("Google LSA")).toContain("−$40$300 spent, no plan customer · 0% close · 3 leads");
    expect(rowText("Van Wrap")).toContain("−$150At least $150 spent, no plan customer · No leads");
  });

  it("says when there are no leads at all", () => {
    render(<CapitalAllocationCard data={{ channels: [] }} />);
    expect(screen.getByText("No leads in the last 90 days")).toBeInTheDocument();
  });
});
