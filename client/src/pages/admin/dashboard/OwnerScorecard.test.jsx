// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import OwnerScorecard from "./OwnerScorecard";
import { buildOwnerScorecard, trendSentence } from "./owner-scorecard";

vi.mock("../../../components/dashboard/charts", () => ({
  TrendLine: ({ label, data }) => <div data-testid="trend">{label}: {data.map((p) => p.value).join(",")}</div>,
}));

const month = (n, fields) => ({ month: `2026-${String(n).padStart(2, "0")}`, ...fields });
const feeds = {
  recurringPlansBridge: {
    summary: { monthly: 12340, customers: 142 },
    months: [
      month(10, { monthly: 11000, added: { count: 6 }, lost: { count: 2 } }),
      month(11, { monthly: 11800, added: { count: 4 }, lost: { count: 5 } }),
      month(12, { monthly: 12340, added: { count: 7 }, lost: { count: 3 } }),
    ],
  },
  buyerView: {
    revenue: { value: 148000, growthPct: 12.5, monthsCounted: 12 },
    recurring: { share: 61, monthsCounted: 12 },
    planRevenueKept: { pct: 88 },
    grossMargin: { bookPct: 47, bookMonthsCounted: 5 },
    ownerProfit: { marginPct: 14, sde: 31000, sdeMonthsCounted: 12, monthsCounted: 12 },
    series: [
      month(11, { recurringSharePct: 58, grossMarginPct: 44, ownerProfitPct: null }),
      month(12, { recurringSharePct: 61, grossMarginPct: 47, ownerProfitPct: 14 }),
    ],
  },
  kpis: { periodLabel: "Month to Date", retention: { pct: 97.2, lost: 4 } },
  capAlloc: { headline: { blendedPaybackMonths: 7.42, blendedCac: 166, blendedConfidence: "low" } },
  opsMetrics: { revenuePerRouteDay: { last12Months: { revenuePerRouteDay: 812 }, last90Days: { revenuePerRouteDay: 905 } } },
};
const byId = (tiles) => Object.fromEntries(tiles.map((tile) => [tile.id, tile]));

describe("buildOwnerScorecard", () => {
  it("keeps each tile to a number and a few words, with the rest in the tapped detail", () => {
    const tiles = byId(buildOwnerScorecard(feeds, {}, { retention_pct: { target: 95 } }));
    expect(tiles.recurring).toMatchObject({ value: "$12,340", sub: "a month" });
    expect(tiles.recurring.detail).toBe("142 plan customers. All revenue, last 12 months: $148.0k, up 12.5% on the 12 months before.");
    expect(tiles.netCustomers).toMatchObject({ value: "+4", sub: "this month", detail: "7 new and 3 lost so far this month." });
    expect(tiles.netCustomers.series.map((p) => p.value)).toEqual([4, -1, 4]);
    expect(tiles.retention).toMatchObject({
      value: "97.2%", sub: "month to date",
      detail: "4 lost. Your target is 95%. Plan revenue kept from a year ago: 88% (price rises not counted).",
    });
    expect(tiles.recurringShare).toMatchObject({ value: "61%", sub: "of revenue" });
    expect(tiles.ownerProfit).toMatchObject({ value: "14%", sub: "of revenue", detail: "SDE over the last 12 months: $31.0k." });
    expect(tiles.payback).toMatchObject({
      value: "7.4 mo", sub: "last 90 days",
      detail: "$166 spent to win each customer. Only a few customers so far, so treat this as rough.",
    });
    expect(tiles.routeDay).toMatchObject({ value: "$812", sub: "last 12 months", detail: "$905 over the last 90 days." });
  });

  it("says when a figure rests on fewer than 12 stored months", () => {
    expect(byId(buildOwnerScorecard(feeds)).grossMargin.sub).toBe("5 of 12 months");
  });

  it("draws no trend from fewer than two stored points", () => {
    expect(byId(buildOwnerScorecard(feeds)).ownerProfit.series).toBeNull();
  });

  it("shows a dash, never a zero, for a feed that has not arrived or failed", () => {
    const tiles = byId(buildOwnerScorecard({}, { buyerView: new Error("down") }));
    expect(tiles.recurring).toMatchObject({ value: "—", sub: "Loading" });
    expect(tiles.grossMargin).toMatchObject({ value: "—", sub: "Unavailable right now" });
    expect(tiles.payback).toMatchObject({ value: "—", sub: "Loading" });
  });

  it("does not invent a payback when no paid customers were won", () => {
    const tiles = byId(buildOwnerScorecard({ ...feeds, capAlloc: { headline: { blendedPaybackMonths: null } } }));
    expect(tiles.payback).toMatchObject({ value: "—", detail: "No customers came from paid ads in the last 90 days." });
  });

  it("puts the trend in words from the first and last stored months", () => {
    expect(trendSentence(byId(buildOwnerScorecard(feeds)).recurring)).toBe("Up from $11.0k in Oct ’26.");
  });
});

describe("OwnerScorecard", () => {
  it("opens on recurring revenue and switches the trend when another number is tapped", async () => {
    render(<OwnerScorecard feeds={feeds} errors={{}} kpiTargets={{}} />);
    const tiles = within(screen.getByRole("group", { name: "Scorecard numbers" }));
    expect(tiles.getAllByRole("button")).toHaveLength(8);
    expect(tiles.getByRole("button", { name: /Recurring revenue/ })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByTestId("trend")).toHaveTextContent("Recurring revenue: 11000,11800,12340");

    fireEvent.click(tiles.getByRole("button", { name: /Recurring share/ }));
    expect(tiles.getByRole("button", { name: /Recurring share/ })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByTestId("trend")).toHaveTextContent("Recurring share: 58,61");

    fireEvent.click(tiles.getByRole("button", { name: /Marketing payback/ }));
    expect(screen.queryByTestId("trend")).toBeNull();
    expect(screen.getByText("No month-by-month history is stored for this number yet.")).toBeInTheDocument();
  });
});
