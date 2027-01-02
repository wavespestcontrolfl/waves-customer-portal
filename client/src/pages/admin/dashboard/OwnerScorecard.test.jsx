// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import OwnerScorecard from "./OwnerScorecard";
import { buildOwnerScorecard, heroChange, lifetimeValuePair } from "./owner-scorecard";

const month = (n, fields) => ({ month: `2026-${String(n).padStart(2, "0")}-01`, ...fields });
const capAlloc = { headline: { blendedLtv: 1417, blendedCac: 166, blendedLtvCac: 8.5 }, channels: [] };
const feeds = {
  recurringPlansBridge: {
    summary: { monthly: 12340, customers: 142 },
    kept: { pct: 88.4 },
    months: [
      month(10, { monthly: 11000, added: { count: 6 }, lost: { count: 2 } }),
      month(11, { monthly: 11800, added: { count: 4 }, lost: { count: 5 } }),
      month(12, { monthly: 12340, added: { count: 7 }, lost: { count: 3 } }),
    ],
  },
  buyerView: {
    recurring: { share: 61, monthsCounted: 12 },
    grossMargin: { bookPct: 47, bookMonthsCounted: 5 },
    ownerProfit: {
      marginPct: 14, monthsCounted: 12, ownerPay: { officeMonths: 12, fieldMonths: 12, months: 12, missingMonths: 0 },
    },
    series: [
      month(11, { recurringSharePct: 58, grossMarginPct: 44, ownerProfitPct: null }),
      month(12, { recurringSharePct: 61, grossMarginPct: 47, ownerProfitPct: 14 }),
    ],
  },
  capAlloc,
  opsMetrics: {
    errors: {},
    revenuePerRouteDay: { last12Months: { revenuePerRouteDay: 812 }, last90Days: { revenuePerRouteDay: 905 } },
    routeFill: { scheduledStops: 180, routeDaysAvailable: 20, stopsPerFullDay: 12, fillRatio: 0.75, activeTechnicians: 1 },
  },
};
// One ops metric failed inside a loaded feed: the server returns it null with an entry in `errors`.
const routeFillFailed = { ...feeds.opsMetrics, routeFill: null, errors: { routeFill: "routeFill could not be read" } };
afterEach(cleanup);

const byId = (items) => Object.fromEntries(items.map((item) => [item.id, item]));
const ownerProfitSub = (ownerPay, monthsCounted) => byId(buildOwnerScorecard({
  ...feeds, buyerView: { ...feeds.buyerView, ownerProfit: { ...feeds.buyerView.ownerProfit, monthsCounted, ownerPay } },
}).rows).ownerProfit.sub;

describe("buildOwnerScorecard", () => {
  it("makes recurring revenue the big number with its change over the chart", () => {
    const { hero } = buildOwnerScorecard(feeds);
    expect(hero).toMatchObject({ value: "$12,340", sub: "142 plan customers" });
    expect(hero.series.map((p) => p.value)).toEqual([11000, 11800, 12340]);
    expect(heroChange(hero)).toEqual({ text: "up 12% since Oct ’26", tone: "good" });
  });

  it("keeps each row to a number and a few words", () => {
    const { rows, failed } = buildOwnerScorecard(feeds);
    const row = byId(rows);
    expect(Object.keys(row)).toEqual(["routeFill", "netCustomers", "retention", "planHousehold", "recurringShare", "grossMargin", "ownerProfit", "routeDay"]);
    expect(row.routeFill).toMatchObject({ value: "180 of 240", sub: "next 4 weeks, 75% full" });
    expect(row.netCustomers).toMatchObject({ value: "+4", sub: "this month" });
    expect(row.netCustomers.series.map((p) => p.value)).toEqual([4, -1, 4]);
    expect(row.retention).toMatchObject({ label: "Plan revenue kept", value: "88.4%", sub: "last 12 months" });
    const one = { ...feeds, recurringPlansBridge: { ...feeds.recurringPlansBridge, kept: { pct: 100, customers: 1 } } };
    expect(byId(buildOwnerScorecard(one).rows).retention.state).toBe("none"); // one plan a year old says nothing
    expect(row.planHousehold).toMatchObject({ value: "$1,043", sub: "a year" });
    expect(row.recurringShare).toMatchObject({ value: "61%", sub: "of revenue · industry 74%" });
    expect(row.grossMargin.sub).toBe("5 of 12 months");
    expect(row.ownerProfit).toMatchObject({ value: "14%", sub: "of revenue" });
    expect(row.routeDay).toMatchObject({ value: "$812", sub: "last 12 months" });
    expect(failed).toBe(false);
  });

  it("says under the profit when counted months leave out the owner's pay", () => {
    // 12 counted months with office pay but no field pay: the profit is overstated in all 12 (Codex on #10148).
    expect(ownerProfitSub({ officeMonths: 12, fieldMonths: 0, months: 12, missingMonths: 12 }, 12))
      .toBe("owner pay missing in 12 of 12 months");
    expect(ownerProfitSub({ officeMonths: 1, fieldMonths: 2, months: 12, missingMonths: 1 }, 2))
      .toBe("owner pay missing in 1 of 2 months");
    expect(ownerProfitSub({ officeMonths: 9, fieldMonths: 9, months: 12, missingMonths: 0 }, 9)).toBe("9 of 12 months");
  });

  it("tells a feed on its way, a failed feed and a feed without the number apart, never a zero", () => {
    const loading = buildOwnerScorecard({});
    expect(loading.hero).toMatchObject({ value: "—", sub: "Loading", series: null });
    expect(loading.failed).toBe(false);

    const down = buildOwnerScorecard({}, { recurringPlansBridge: new Error("x"), capAlloc: new Error("x") });
    expect(down.hero).toMatchObject({ value: "—", sub: "Unavailable" });
    expect(down.pair.state).toBe("unavailable");
    expect(down.failed).toBe(true);

    const noHistory = { recurring: { share: null }, grossMargin: { bookPct: null }, ownerProfit: { marginPct: null } };
    const empty = buildOwnerScorecard({ ...feeds, buyerView: noHistory });
    expect(byId(empty.rows).grossMargin).toMatchObject({ value: "—", sub: "No data yet" });
    expect(byId(empty.rows).ownerProfit).toMatchObject({ value: "—", sub: "No data yet" });
    expect(empty.failed).toBe(false);
  });

  it("marks one failed metric of a loaded feed unavailable and keeps the others", () => {
    const card = buildOwnerScorecard({ ...feeds, opsMetrics: routeFillFailed });
    expect(byId(card.rows).routeFill).toMatchObject({ value: "—", sub: "Unavailable" });
    expect(byId(card.rows).routeDay.value).toBe("$812");
    expect(card.failed).toBe(true);
  });
});

describe("lifetimeValuePair", () => {
  it("pairs LTV with the cost to win one", () => {
    expect(lifetimeValuePair(capAlloc)).toMatchObject({ state: "ready", ltv: "$1,417", cac: "$166" });
  });

  it("tells no paid customers, a feed without a headline, loading and a failed feed apart", () => {
    expect(lifetimeValuePair({ headline: { ...capAlloc.headline, blendedLtv: null, blendedCac: null } }).state).toBe("none");
    expect(lifetimeValuePair({ channels: [] }).state).toBe("none");
    expect(lifetimeValuePair(null).state).toBe("loading");
    expect(lifetimeValuePair(null, new Error("x")).state).toBe("unavailable");
  });
});

describe("OwnerScorecard", () => {
  it("shows the big number, the pair and eight rows as plain numbers, with nothing to open", () => {
    render(<OwnerScorecard feeds={feeds} />);
    const hero = screen.getByText("Recurring revenue is up 12% since Oct ’26").closest("figure");
    expect(hero).toHaveTextContent("$12,340 a month · 142 plan customers");
    const line = within(hero).getByRole("group", { name: "Recurring revenue a month" });
    expect(within(line).getAllByRole("button").map((point) => point.getAttribute("aria-label"))).toEqual(["Oct ’26: $11.0k", "Nov ’26: $11.8k", "Dec ’26: $12.3k"]);
    const pair = screen.getByText(/\$1,417/, { selector: "strong" }).closest("figure");
    expect(pair).toHaveTextContent("Last 90 days");
    expect(within(pair).getAllByRole("listitem").map((row) => row.textContent)).toEqual(["LTV, first year$1,417", "Cost to win one$166"]);
    const items = [...document.querySelectorAll(".money-stat")];
    expect(items).toHaveLength(8);
    expect(within(items[0]).getByText("180 of 240")).toBeInTheDocument();
    expect(within(items[0]).getByText("next 4 weeks, 75% full")).toBeInTheDocument();
    // Owner 2026-12-21, "make it clean": no tap-to-open panels and no explanation sentences.
    expect(document.querySelector("details, [aria-expanded]")).toBeNull();
    expect(screen.queryByText(/brings back|what it means/i)).toBeNull();
  });

  it("leaves out numbers with no data, and says a failure once", () => {
    const noHistory = { recurring: { share: null }, grossMargin: { bookPct: null }, ownerProfit: { marginPct: null } };
    render(<OwnerScorecard feeds={{ ...feeds, buyerView: noHistory, opsMetrics: routeFillFailed, capAlloc: { channels: [] } }} />);
    for (const gone of ["Gross margin", "Recurring share", "Profit after owner pay", "LTV", "No data yet", "Unavailable"]) expect(screen.queryByText(gone)).not.toBeInTheDocument();
    expect(screen.getByText("Stops booked").closest(".money-stat")).toHaveTextContent(/^Stops booked—$/);
    expect(screen.getByText("Some scorecard numbers could not be loaded.")).toBeInTheDocument();
  });

  it("offers a retry when a scorecard feed failed", () => {
    const onRetry = vi.fn();
    render(<OwnerScorecard feeds={{ ...feeds, capAlloc: null }} errors={{ capAlloc: new Error("x") }} onRetry={onRetry} />);
    expect(screen.getByText("Some scorecard numbers could not be loaded.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("offers a retry when one metric inside a loaded feed failed", () => {
    const onRetry = vi.fn();
    render(<OwnerScorecard feeds={{ ...feeds, opsMetrics: routeFillFailed }} onRetry={onRetry} />);
    expect(screen.getByText("Some scorecard numbers could not be loaded.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
