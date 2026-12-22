// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { etDateString } from "../../../lib/timezone";
import KeyNumbers from "./KeyNumbers";
import { buildKeyNumbers, buildToday } from "./key-numbers";

vi.mock("./KeyNumberChart", () => ({ default: ({ view }) => <div data-testid="chart">{view.name}: {view.data.length}</div> }));
afterEach(cleanup);

const month = (n, added, lost, total) => ({
  month: `2026-${n}-01`, inProgress: n === 12, monthly: total, net: added - lost, added: { count: 6, monthly: added }, lost: { count: 4, monthly: lost },
});
const profit = { fieldPay: 2500, officePay: 1000, jobs: 2000, office: 800, other: 2300, profit: 1400 };
const values = {
  recurringPlansBridge: {
    months: [month(10, 300, 100, 12000), month(11, 250, 124, 12126), month(12, 200, 347, 11979)],
    kept: { pct: 88.4, monthly: 11200, keptMonthly: 9901, byJoinMonth: [{ month: "2026-08-01", joined: 9, kept: 8, pct: 88.9 }], reasonsLeft: [{ label: "Price", customers: 1 }] },
  },
  opsMetrics: { errors: {}, routeDays: {
    perRouteDay: 428, stopsPerRouteDay: 3.6, days: [{ date: "2026-12-21", revenue: 856, routeDays: 2, stops: 7, perRouteDay: 428 }], today: { date: etDateString(), perRouteDay: 936 },
  } },
  capAlloc: { headline: { blendedCac: 63, blendedPlanCustomers: 48 }, channels: [
    { source: "Google Ads", planCustomers: 9, costPerPlanCustomer: 112, closeRate: 21, allInSpend: 1008 },
    { source: "Facebook ads", planCustomers: 0, costPerPlanCustomer: null, closeRate: 0, allInSpend: 300 },
  ] },
  buyerView: { series: [{ month: "2026-10-01", ownerProfitPct: 15, ownerPayCounted: true }, { month: "2026-11-01", revenue: 10000, ownerProfitPct: 14, ownerPayCounted: true, spend: profit }] },
  today: { date: etDateString(), completed: 8, total: 10 },
  staleVisits: { visits: [], total: 75 },
  aging: { total_overdue: 5255 },
  alerts: { alerts: [{ id: "leads_awaiting_contact", count: 2 }], failures: [] },
};
const byId = (feeds, errors) => Object.fromEntries(buildKeyNumbers(feeds, errors).map((item) => [item.id, item]));
const show = (props) => render(<MemoryRouter><KeyNumbers values={values} errors={{}} {...props} /></MemoryRouter>);

describe("buildKeyNumbers", () => {
  it("states each number with its plain-word basis", () => {
    const n = byId(values);
    expect(n.growth).toMatchObject({ value: "−$147", sub: "6 added, 4 lost", tone: "bad" });
    expect(n.route).toMatchObject({ value: "$428", sub: "3.6 stops a day" });
    expect(n.cost).toMatchObject({ value: "$63", sub: "48 plans won" });
    expect(n.kept).toMatchObject({ value: "88.4%", sub: "$9,901 of $11,200 a month" });
    expect(n.profit).toMatchObject({ when: "November 2026", value: "14%", sub: "$14 of every $100" });
  });

  it("leads the cost list with money that won nobody", () => {
    expect(byId(values).cost.views[0].rows).toEqual([["Facebook ads", "$300 spent, none won"], ["Google Ads", "$112"]]);
  });

  it("keeps a source that closed nobody in the close rates, and leaves out one with no leads", () => {
    const channels = [...values.capAlloc.channels, { source: "Yard sign", planCustomers: 0, costPerPlanCustomer: null, closeRate: null }];
    expect(byId({ ...values, capAlloc: { ...values.capAlloc, channels } }).cost.views[2].rows).toEqual([["Google Ads", "21%"], ["Facebook ads", "0%"]]);
  });

  it("shows where each $100 went, biggest first with profit last", () => {
    expect(byId(values).profit.views[1].rows).toEqual([
      ["Your field pay", "$25"], ["Everything else", "$23"], ["Materials and crew", "$20"], ["Your office pay", "$10"], ["Office costs", "$8"], ["Profit", "$14"],
    ]);
  });

  it("never passes off a profit that leaves out the owner's pay", () => {
    const unpaid = { ...values, buyerView: { series: [{ month: "2026-11-01", ownerProfitPct: 49, ownerPayCounted: false }] } };
    expect(byId(unpaid).profit.sub).toBe("Your pay is not counted yet");
    show({ phone: false, values: unpaid });
    expect(screen.getByRole("button", { name: /Profit after your pay/ })).toHaveTextContent("Your pay is not counted yet");
  });

  it("tells loading, failed and empty apart, never a zero", () => {
    expect(byId({}).growth).toMatchObject({ value: "—", sub: "Loading" });
    expect(byId({}, { capAlloc: new Error("x") }).cost).toMatchObject({ value: "—", sub: "Unavailable" });
    expect(byId({ ...values, opsMetrics: { errors: { routeDays: "routeDays could not be read" }, routeDays: null } }).route.sub).toBe("Unavailable");
    expect(byId({ ...values, buyerView: { series: [] } }).profit.sub).toBe("No data yet");
    expect(byId({ ...values, capAlloc: { headline: { blendedCac: null, blendedPlanCustomers: 0 }, channels: [] } }).cost).toMatchObject({ value: "—", sub: "No paid plan customers" });
  });
});

describe("buildToday", () => {
  const needs = (feeds) => buildToday(feeds).needs.map((n) => n.value);

  it("counts what waits, and shows a dash for what could not be read", () => {
    expect(needs(values)).toEqual([75, "$5,255", 2]);
    expect(needs({ ...values, alerts: { alerts: [], failures: [] } })[2]).toBe(0);
    expect(needs({ ...values, alerts: { alerts: [], failures: [{ id: "leads_awaiting_contact" }] } })[2]).toBe("—");
    expect(needs({})).toEqual(["—", "—", "—"]);
  });
});

describe("KeyNumbers", () => {
  it("shows no count from an earlier day as today's", () => {
    const old = "2026-01-05";
    const stale = { ...values, today: { ...values.today, date: old }, opsMetrics: { ...values.opsMetrics, routeDays: { ...values.opsMetrics.routeDays, today: { date: old, perRouteDay: 936 } } } };
    expect(buildToday(values)).toMatchObject({ perTech: "$936", stops: { done: 8, total: 10 } });
    expect(buildToday(stale)).toMatchObject({ perTech: "—", stops: null });
  });

  it("fills the chart with the number picked, and swaps it for a table", async () => {
    show({ phone: false });
    expect(await screen.findByTestId("chart")).toHaveTextContent("Gained and lost: 3");
    const list = screen.getByRole("list", { name: "Key numbers" });
    fireEvent.click(within(list).getByRole("button", { name: /Cost to win/ }));
    expect(await screen.findByTestId("chart")).toHaveTextContent("Cost: 2");
    fireEvent.click(screen.getByRole("tab", { name: "Close rate" }));
    fireEvent.click(screen.getByRole("button", { name: "Show table" }));
    expect(screen.getByRole("table", { name: "Cost to win a plan customer: Close rate" })).toHaveTextContent("Google Ads21%");
  });

  it("opens and closes the chart under its row on a phone", async () => {
    show({ phone: true });
    const row = screen.getByRole("button", { name: /Recurring revenue/ });
    expect(row).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(row);
    expect(screen.queryByTestId("chart")).not.toBeInTheDocument();
  });

  it("offers a retry when a number could not be read", () => {
    const onRetry = vi.fn();
    show({ values: { ...values, capAlloc: null }, errors: { capAlloc: new Error("x") }, onRetry });
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(onRetry).toHaveBeenCalled();
  });
});
