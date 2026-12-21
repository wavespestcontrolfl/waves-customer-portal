// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import OwnerScorecard from "./OwnerScorecard";
import { buildOwnerScorecard, heroChange, lifetimeValuePair, trendSentence } from "./owner-scorecard";

vi.mock("../../../components/dashboard/charts", () => ({
  TrendLine: ({ label, data }) => <div data-testid="trend">{label}: {data.map((p) => p.value).join(",")}</div>,
}));

const month = (n, fields) => ({ month: `2026-${String(n).padStart(2, "0")}-01`, ...fields });
const capAlloc = {
  headline: {
    blendedLtv: 1417, blendedCac: 166, blendedLtvCac: 8.5, blendedPaybackMonths: 1.4,
    blendedConfidence: "low", blendedCustomers: 3,
    topOpportunity: { source: "Google Ads" }, biggestLeak: { source: "Door hangers" },
  },
  channels: [
    { source: "Google Ads", sourceKey: "google_ads", customers: 3, lifetimeValue: 4170, cac: 310, ltvCac: 4.5 },
    { source: "Door hangers", sourceKey: "door_hangers", customers: 2, lifetimeValue: 1960, cac: 420, ltvCac: 2.3 },
    { source: "Yard signs", sourceKey: "yard_signs", customers: 0, lifetimeValue: 0, cac: null, ltvCac: 0 },
    { source: "Referrals", sourceKey: "referrals", customers: 4, lifetimeValue: 6880, cac: 0, ltvCac: null },
  ],
};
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
  capAlloc,
  opsMetrics: {
    revenuePerRouteDay: { last12Months: { revenuePerRouteDay: 812 }, last90Days: { revenuePerRouteDay: 905 } },
    routeFill: { scheduledStops: 180, routeDaysAvailable: 20, stopsPerFullDay: 12, fillRatio: 0.75, activeTechnicians: 1 },
  },
};
afterEach(cleanup);

const byId = (items) => Object.fromEntries(items.map((item) => [item.id, item]));

describe("buildOwnerScorecard", () => {
  it("makes recurring revenue the big number with its change over the chart", () => {
    const { hero } = buildOwnerScorecard(feeds);
    expect(hero).toMatchObject({ value: "$12,340", sub: "142 plan customers" });
    expect(hero.series.map((p) => p.value)).toEqual([11000, 11800, 12340]);
    expect(hero.detail).toBe("All revenue, last 12 months: $148.0k, up 12.5% on the 12 months before.");
    expect(heroChange(hero)).toEqual({ text: "up 12% since Oct ’26", tone: "good" });
  });

  it("keeps each row to a number and a few words, with the rest shown once tapped", () => {
    const rows = byId(buildOwnerScorecard(feeds, {}, { retention_pct: { target: 95 } }).rows);
    expect(Object.keys(rows)).toEqual(["routeFill", "netCustomers", "retention", "recurringShare", "grossMargin", "ownerProfit", "routeDay"]);
    expect(rows.routeFill).toMatchObject({ value: "180 of 240", sub: "next 4 weeks, 75% full", detail: "60 open stops to fill, at 12 stops a route day for 1 technician." });
    expect(rows.netCustomers).toMatchObject({ value: "+4", sub: "this month", detail: "7 new and 3 lost so far this month." });
    expect(rows.netCustomers.series.map((p) => p.value)).toEqual([4, -1, 4]);
    expect(rows.retention).toMatchObject({
      value: "97.2%", sub: "month to date",
      detail: "4 lost. Your target is 95%. Plan revenue kept from a year ago: 88% (price rises not counted).",
    });
    expect(rows.recurringShare).toMatchObject({ value: "61%", sub: "of revenue" });
    expect(rows.grossMargin.sub).toBe("5 of 12 months");
    expect(rows.ownerProfit).toMatchObject({ value: "14%", detail: "SDE over the last 12 months: $31.0k." });
    expect(rows.routeDay).toMatchObject({ value: "$812", sub: "last 12 months", detail: "$905 over the last 90 days." });
  });

  it("says how many months cost the owner's own time when some months leave it out", () => {
    const ownerProfit = { ...feeds.buyerView.ownerProfit, monthsCounted: 2, ownerPay: { officeMonths: 1, fieldMonths: 2, months: 12 } };
    const { rows } = buildOwnerScorecard({ ...feeds, buyerView: { ...feeds.buyerView, ownerProfit } });
    expect(byId(rows).ownerProfit).toMatchObject({
      sub: "2 of 12 months",
      detail: "Your own pay is costed in 2 of 12 months, your office time in 1. SDE over the last 12 months: $31.0k.",
    });
    const fullYear = { ...feeds.buyerView.ownerProfit, ownerPay: { officeMonths: 12, fieldMonths: 12, months: 12 } };
    expect(byId(buildOwnerScorecard({ ...feeds, buyerView: { ...feeds.buyerView, ownerProfit: fullYear } }).rows).ownerProfit.detail)
      .toBe("SDE over the last 12 months: $31.0k.");
  });

  it("shows a dash and says why for a feed that has not arrived, never a zero", () => {
    const { hero, pair, rows } = buildOwnerScorecard({}, { recurringPlansBridge: new Error("x"), capAlloc: new Error("x") });
    expect(hero).toMatchObject({ value: "—", sub: "Unavailable right now", series: null });
    expect(pair.state).toBe("unavailable");
    expect(byId(rows).grossMargin).toMatchObject({ value: "—", sub: "Loading" });
  });

  it("describes a trend by its first and last stored points", () => {
    const { rows } = buildOwnerScorecard(feeds);
    expect(trendSentence(byId(rows).recurringShare)).toBe("Up from 58% in Nov ’26.");
    expect(trendSentence(byId(rows).retention)).toBeNull();
  });
});

describe("lifetimeValuePair", () => {
  it("pairs LTV with the cost to win one and says how many times it comes back", () => {
    const pair = lifetimeValuePair(capAlloc);
    expect(pair).toMatchObject({ state: "ready", ltv: "$1,417", cac: "$166" });
    expect(pair.sentence).toBe("Each paid customer brings back about 9 times what it cost to win them.");
    expect(pair.detail).toBe(
      "Paid ads earn back their cost in 1.4 months. Only 3 paid customers so far, so treat this as rough. "
      + "Best return: Google Ads. Weakest: Door hangers.",
    );
  });

  it("lists sources in the server's ranked order, marks free ones, and skips sources with no customers", () => {
    expect(lifetimeValuePair(capAlloc).sources.map(({ key, ...row }) => row)).toEqual([
      { source: "Google Ads", value: "$1,390", cost: "$310", ret: "4.5x" },
      { source: "Door hangers", value: "$980", cost: "$420", ret: "2.3x" },
      { source: "Referrals", value: "$1,720", cost: "Free", ret: "—" },
    ]);
  });

  it("says so when no paid customer came in, and tells loading apart from a failed feed", () => {
    expect(lifetimeValuePair({ headline: { ...capAlloc.headline, blendedLtv: null, blendedCac: null } }).state).toBe("none");
    expect(lifetimeValuePair(null).state).toBe("loading");
    expect(lifetimeValuePair(null, new Error("x")).state).toBe("unavailable");
  });

  it("words a losing return plainly", () => {
    const pair = lifetimeValuePair({ headline: { ...capAlloc.headline, blendedLtvCac: 0.6 } });
    expect(pair.sentence).toBe("Each paid customer brings back only 0.6 times what it cost to win them.");
  });
});

describe("OwnerScorecard", () => {
  it("shows the big number, the pair and seven rows, and opens one row at a time", () => {
    render(<OwnerScorecard feeds={feeds} />);
    expect(screen.getByText("$12,340")).toBeInTheDocument();
    expect(screen.getByText("up 12% since Oct ’26")).toBeInTheDocument();
    expect(screen.getByText("Each paid customer brings back about 9 times what it cost to win them.")).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "More scorecard numbers" });
    expect(within(list).getAllByRole("button")).toHaveLength(7);
    const fill = within(list).getByRole("button", { name: /Stops booked/ });
    expect(within(fill).getByText("180 of 240")).toBeInTheDocument();
    expect(within(fill).getByText("next 4 weeks, 75% full")).toBeInTheDocument();
    fireEvent.click(fill);
    expect(screen.getByText("60 open stops to fill, at 12 stops a route day for 1 technician.")).toBeInTheDocument();

    const margin = within(list).getByRole("button", { name: /Gross margin/ });
    fireEvent.click(margin);
    expect(margin).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/after chemicals, supplies and field wages/)).toBeInTheDocument();
    expect(screen.getByText("Up from 44% in Nov ’26.")).toBeInTheDocument();

    fireEvent.click(within(list).getByRole("button", { name: /Revenue per route day/ }));
    expect(margin).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("No monthly history yet.")).toBeInTheDocument();
  });

  it("opens the pair to show where customers come from", () => {
    render(<OwnerScorecard feeds={feeds} />);
    fireEvent.click(screen.getByRole("button", { name: /LTV/ }));
    const table = screen.getByRole("table", { name: "Where it comes from" });
    expect(within(table).getAllByRole("row")).toHaveLength(4);
    expect(within(table).getByRole("rowheader", { name: "Google Ads" })).toBeInTheDocument();
  });

  it("offers a retry when a scorecard feed failed", () => {
    const onRetry = vi.fn();
    render(<OwnerScorecard feeds={{ ...feeds, capAlloc: null }} errors={{ capAlloc: new Error("x") }} onRetry={onRetry} />);
    expect(screen.getByText("Some scorecard numbers could not be loaded.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
