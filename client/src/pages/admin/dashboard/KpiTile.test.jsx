// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHART_ALERT, CHART_BAR } from "../../../components/dashboard/chartPrimitives";
import { KpiStrip, TileCharts } from "./KpiTile";
import { cashCharts, growthCharts, profitCharts, retentionCharts, todayCharts } from "./tile-charts";

// February 20, 2027: the same day last month is January 20.
beforeEach(() => vi.useFakeTimers({ now: new Date("2027-02-20T15:00:00Z"), toFake: ["Date"] }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

const NOW = "This month";
const leads = { name: "Leads booked", title: "17 of 38 leads are booked", rows: [] };
const service = { completionRate: 90, completed: 45, scheduled: 50, callbackRate: 2, callbacks: 1, totalJobs: 50 };
const today = (fields, shared = {}) => todayCharts({ periodLabel: NOW, service: { ...service, ...fields } }, shared, leads);
const financial = { revPerJob: 130, jobsDone: 40, rpmh: 125, utilization: 74, stopsPerHour: 1.8, laborHours: 22, activeTechs: 2 };
const momentum = { mrr: { net: 100, new: 155, churned: 55 }, customers: { net: 1, new: 2, lost: 1 } };
const retention = (fields, shared = {}, reports = { total: {}, reserviceWithin14Days: { pest: { visits: 40, reserviced: 1 }, lawn: { visits: 0, reserviced: 0 } } }) =>
  retentionCharts({ periodLabel: NOW, momentum, retention: { pct: 97, lost: 2, of: 60 }, ...fields }, reports, shared);
const billing = { collectionRate: 82, issuedCount: 30, collectedCount: 25, collected: 8200, billed: 10000, autopayPct: 63, autopayCount: 90, customerBase: 143, autopayScope: "recurring_plans" };
const ar = { days: 12, open: 2660, overdueCount: 5 };
const cash = (fields, shared = {}) => cashCharts({ periodLabel: NOW, billing: { ...billing, ...fields }, ar }, shared);

const show = (groups, figures = []) => render(<TileCharts groups={groups} figures={figures} />);
const card = (words) => screen.getByText(words).closest("figure");
const isRed = (words) => screen.getByText(words).classList.contains("text-alert-fg");
const rows = (words) => within(card(words)).getAllByRole("listitem").map((row) => row.textContent);
const inSwipe = (words) => Boolean(screen.getByText(words).closest("[role=group][tabindex]"));

describe("the goal in a card", () => {
  it("is the one saved by the owner, and a miss beyond its band is red in the words and the bar", () => {
    const words = "90% of jobs are done, under your 99% goal";
    show(today({}, { targets: { completion_rate: { target: 99, lowerIsBetter: false, amberBandPct: 5 } } }));
    expect(isRed(words)).toBe(true);
    expect(card(words).innerHTML).toContain(CHART_ALERT);
    expect(rows(words)).toEqual(["This month90%", "Goal99%"]);
  });

  it("is the built-in one while no goal is saved, with nothing red when it is met", () => {
    const words = "90% of jobs are done, above your 85% goal";
    show(today({}));
    expect(isRed(words)).toBe(false);
    expect(card(words).innerHTML).not.toContain(CHART_ALERT);
    expect(card(words).innerHTML).toContain(CHART_BAR);
  });

  it("stays calm for a near miss, and says right at when it is equal", () => {
    show(today({ completionRate: 80 }));
    expect(isRed("80% of jobs are done, under your 85% goal")).toBe(false);
    cleanup();
    show(today({ completionRate: 85 }));
    expect(isRed("85% of jobs are done, right at your 85% goal")).toBe(false);
  });

  it("turns red only past the band, on the exact number", () => {
    for (const [pct, red] of [[76.5, false], [76.4, true]]) {
      show(today({ completionRate: pct }));
      expect(isRed(`${pct}% of jobs are done, under your 85% goal`)).toBe(red);
      cleanup();
    }
  });

  it("is a miss when the number is above it, where lower is better", () => {
    show(today({ callbackRate: 9, callbacks: 5 }));
    expect(isRed("9% of jobs were callbacks, above your 5.9% goal")).toBe(true);
  });

  it("is honored for plan revenue, customers, workday, revenue per job, stops an hour and autopay too", () => {
    const high = (metric, target) => ({ targets: { [metric]: { target, lowerIsBetter: false, amberBandPct: 10 } } });
    const miss = (groups, words) => { show(groups); expect(isRed(words), words).toBe(true); cleanup(); };
    miss(retention({}, high("net_mrr", 500)), "Plans bring in $100 more a month");
    miss(retention({}, high("net_customers", 5)), "You gained 1 customer");
    const profit = (shared) => profitCharts({ periodLabel: NOW, financial }, shared);
    miss(profit(high("tech_utilization", 90)), "Techs spend 74% of the workday on jobs");
    miss(profit(high("revenue_per_job", 200)), "Each job brings in $130");
    miss(profit(high("stops_per_hour", 3)), "Techs finish 1.8 stops an hour");
    miss(cash({}, high("recurring_autopay_pct", 90)), "63% of plans are on autopay");
  });
});

describe("a figure with nothing to set it against", () => {
  const profit = (shared = {}) => profitCharts({ periodLabel: NOW, financial }, shared);

  it("is a number box, never one full bar", () => {
    show(profit());
    expect(screen.queryByText("Each job brings in $130")).not.toBeInTheDocument();
    expect(screen.getByText("Revenue per job").closest(".money-stat")).toHaveTextContent(/^Revenue per job\$13040 jobs$/);
    expect(screen.getByText("Stops an hour").closest(".money-stat")).toHaveTextContent("1.8");
  });

  it("is a card with two bars as soon as there is a goal", () => {
    show(profit({ targets: { revenue_per_job: { target: 100, lowerIsBetter: false, amberBandPct: 10 } } }));
    expect(rows("Each job brings in $130")).toEqual(["Now$130", "Goal$100"]);
    expect(screen.queryByText("Revenue per job")).not.toBeInTheDocument();
  });
});

describe("few to count", () => {
  it("says so and gives no verdict, no goal and no comparison, however far off the number is", () => {
    const history = { completion_rate: [{ date: "2027-01-20", value: 88 }] };
    show(today({ completionRate: 25, completed: 1, scheduled: 4 }, { history }));
    expect(isRed("25% of jobs are done")).toBe(false);
    expect(rows("25% of jobs are done")).toEqual(["This month25%"]);
    expect(card("25% of jobs are done")).toHaveTextContent("1 of 4 jobs · too few to judge");
    expect(card("25% of jobs are done").innerHTML).not.toContain(CHART_ALERT);
  });

  it("holds for re-services too: a red needs five visits", () => {
    const pest = (visits) => ({ total: {}, reserviceWithin14Days: { pest: { visits, reserviced: 1 }, lawn: { visits: 0, reserviced: 0 } } });
    show(retention({}, {}, pest(4)));
    expect(isRed("1 of 4 visits needed another within 14 days, 25%")).toBe(false);
    cleanup();
    show(retention({}, {}, pest(5)));
    expect(isRed("1 of 5 visits needed another within 14 days, 20%")).toBe(true);
  });
});

describe("a loss", () => {
  it("is red with no goal saved: plans lost and customers lost", () => {
    show(retention({ momentum: { mrr: { net: -120, new: 30, churned: 150 }, customers: { net: -1, new: 0, lost: 1 } } }));
    expect(isRed("Plans bring in $120 less a month")).toBe(true);
    expect(isRed("You lost 1 customer more than you gained")).toBe(true);
  });

  it("is not claimed when as many came as went", () => {
    show(retention({ momentum: { mrr: { net: 0, new: 0, churned: 0 }, customers: { net: 0, new: 2, lost: 2 } } }));
    expect(isRed("Plan revenue is level")).toBe(false);
    expect(rows("Plan revenue is level")).toEqual(["New$0", "Lost$0"]); // a zero has no sign
    expect(rows("You lost as many customers as you gained")).toEqual(["New+2", "Lost−2"]);
    expect(isRed("You lost as many customers as you gained")).toBe(false);
  });
});

describe("the swipe row", () => {
  it("never hides a missed goal, a loss or a number that could not be read", () => {
    show(today({ completionRate: 50 }));
    expect(inSwipe("50% of jobs are done, under your 85% goal")).toBe(false);
    expect(inSwipe("2% of jobs were callbacks, under your 5.9% goal")).toBe(true);
    cleanup();
    show(retention({ momentum: { mrr: { net: -5, new: 0, churned: 5 }, customers: null } }));
    expect(inSwipe("Plans bring in $5 less a month")).toBe(false);
    expect(inSwipe("Net customers")).toBe(false);
    expect(inSwipe("97% of plan customers stayed, above your 85% goal")).toBe(true);
  });

  it("is reached with the keyboard, and has a name", () => {
    show(today({}));
    expect(screen.getByRole("group", { name: "Jobs and leads" })).toHaveAttribute("tabindex", "0");
  });
});

describe("a number that could not be read", () => {
  it("keeps its card with a dash, and never reads as zero", () => {
    const dash = (groups, name) => { show(groups); expect(card(name), name).toHaveTextContent(new RegExp(`^${name}—$`)); cleanup(); };
    dash(growthCharts({ periodLabel: NOW, sales: { error: "x", leads: 0, booked: 0 } }, {}), "Leads booked");
    dash(growthCharts({ periodLabel: NOW, sales: { conversion: 20, leads: 10, booked: 2, inboundCalls: null } }, {}), "Calls booked");
    dash(retention({ momentum: null }), "Net plan revenue");
    dash(retention({ retention: { pct: null, lost: null, of: null } }), "Plan customers kept");
    dash(retention({}, {}, null), "Re-services within 14 days");
    dash(cash({ collectionFailed: true, collectionRate: null, issuedCount: 0 }), "Collection rate");
    dash(cash({ autopayPct: null, customerBase: null }), "On autopay");
    dash(cashCharts({ periodLabel: NOW, billing, ar: { days: null, open: null, overdueCount: null } }, {}), "Average days unpaid");
    show(profitCharts({ periodLabel: NOW, financial: { ...financial, utilization: null, activeTechs: null } }, {}));
    expect(card("Workday spent on jobs")).toHaveTextContent(/22h logged—$/);
  });

  it("leaves out a card that was read and has nothing to count", () => {
    show(cash({ issuedCount: 0, collectionRate: null, customerBase: 0, autopayPct: null }));
    expect(screen.queryByText("Collection rate")).not.toBeInTheDocument();
    expect(screen.queryByText("On autopay")).not.toBeInTheDocument();
  });

  it("says a failed load as a failed load, never as an empty period", () => {
    render(<KpiStrip section="x" error ready={false}>cards</KpiStrip>);
    expect(screen.getByText("Failed to load KPIs for this period")).toBeInTheDocument();
    cleanup();
    render(<KpiStrip section="x" ready={false}>cards</KpiStrip>);
    expect(screen.getByText("No KPI data for this period")).toBeInTheDocument();
  });
});
