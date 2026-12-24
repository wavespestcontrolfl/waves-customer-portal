// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { labelled } from "../../../components/dashboard/RoundedColumns";
import KeyNumbers from "./KeyNumbers";
import { buildMoneyCards } from "./money-cards";

afterEach(cleanup);
const days = (month, totals) => totals.map((total, i) => ({ date: `2026-${month}-${String(i + 1).padStart(2, "0")}`, total }));
const plan = (month, monthly, added, lost, inProgress = false) => ({
  month: `2026-${month}-01`, inProgress, monthly, net: added - lost, added: { count: 6, monthly: added }, lost: { count: 4, monthly: lost },
});
const values = {
  compare: {
    period: { series: days("12", [100, 100, 100, 100, 100, 100, 100, 50, 25]), totals: { revenue: 775 } },
    against: { series: days("11", [50, 50, 50, 50, 50, 50, 50, 10, 0]), totals: { revenue: 360 } },
  },
  revenueByMonth: { months: [{ month: "2026-09-01", total: 0 }, { month: "2026-10-01", total: 5000 }, { month: "2026-11-01", total: 9000 }, { month: "2026-12-01", total: 775 }] },
  revenueByService: { months: [
    { month: "2026-10-01", services: {}, unpriced: 0 }, { month: "2026-11-01", services: { "Pest Control": 600, "Lawn Care": 900, Rodent: 50, "One-Time": 25 }, unpriced: 3 },
    { month: "2026-12-01", services: { "Pest Control": 750, "Lawn Care": 250, Mosquito: 0 }, unpriced: 1 },
  ] },
  // November to December moved by less than December's own adds and losses, as the real feed can.
  recurringPlansBridge: { months: [plan("11", 12126, 250, 124), plan("12", 11979, 200, 347, true)] },
  cashForecast: {
    opening: { bank_usd: 9000, card_owed_usd: 100, partial: false, card_partial: false }, lowest: { booked: { week_start: "2027-01-03", usd: -500 } },
    week_ends: [{ week_start: "2026-12-27", booked: 4000, expected: 4200 }, { week_start: "2027-01-03", booked: -500, expected: null }],
  },
  aging: { aging: { current: 300, days_30: 150, days_60: 40, days_90: 0, over_90: 60 }, total_outstanding: 550 },
};
const slides = (feeds, errors) => Object.fromEntries(buildMoneyCards(feeds, errors).map((card) => [card.id, Object.fromEntries(card.slides.map((s) => [s.name, s]))]));

describe("buildMoneyCards", () => {
  it("sets each week of this month beside the same dates last month", () => {
    const { Month } = slides(values).revenue;
    expect(Month).toMatchObject({ value: "$775", sub: "$415 ahead of the same days last month" });
    expect(Month.columns.map((c) => [c.label, c.value, c.sub])).toEqual([["1–7", "$700", "$350 last month"], ["8–9", "$75", "$10 last month"]]);
  });

  it("starts the year at the first month that had revenue", () => {
    const { Year } = slides(values).revenue;
    expect(Year).toMatchObject({ value: "$14,775", sub: "in the last 3 months. Best month: November 2026" });
    expect(Year.columns.map((c) => c.name)).toEqual(["October 2026", "November 2026", "December 2026 so far"]);
  });

  it("ranks this month's work by service, and says how many visits have no price", () => {
    const { Month } = slides(values).services;
    expect(Month).toMatchObject({ value: "$1,000", sub: "of completed work this month. Pest Control is 75%", note: "1 visit has no price yet" });
    expect(Month.rows.map((r) => [r.label, r.value])).toEqual([["Pest Control", "$750"], ["Lawn Care", "$250"]]);
  });

  it("splits each month into the year's largest service and the rest, from the first month with work", () => {
    const { Trend, Year } = slides(values).services;
    expect(Trend).toMatchObject({ value: "$750", sub: "of Pest Control work so far this month" });
    expect(Trend.columns.map((c) => [c.name, c.value, c.sub])).toEqual([
      ["November 2026", "$1,575", "Lawn Care $900, Pest Control $600, Rodent $50"], ["December 2026 so far", "$1,000", "Pest Control $750, Lawn Care $250"],
    ]);
    expect(Trend.columns[0].bars.map((b) => [b.from, b.to])).toEqual([[0, 600], [600, 1575]]);
    expect(Year).toMatchObject({ value: "$2,575", sub: "of completed work in the last 2 months. Pest Control is 52%" });
    expect(Year.rows.map((r) => r.label)).toEqual(["Pest Control", "Lawn Care", "Rodent", "One-time"]);
  });

  it("shows one empty slide while no service has revenue, still counting visits with no price", () => {
    const only = (unpriced) => slides({ ...values, revenueByService: { months: [{ month: "2026-12-01", services: { "Lawn Care": 0 }, unpriced }] } }).services;
    expect(only(0)).toEqual({ Month: expect.objectContaining({ value: "—", note: false }) });
    expect(only(4)).toEqual({ Month: expect.objectContaining({ value: "—", note: "4 visits have no price yet" }) });
  });

  it("makes the recurring revenue steps meet: start, plus added, less lost, is now", () => {
    const { Month, Changes, Total } = slides(values).recurring;
    expect(Month).toMatchObject({ value: "$11,979", sub: "a month, down $147 this month. 6 added, 4 lost" });
    const [start, added, lost, now] = Month.columns.map((c) => c.bars[0]);
    expect([start.to, added.to, lost.to]).toEqual([added.from, lost.from, now.to]);
    expect([start.to, added.to, lost.to]).toEqual([12126, 12326, 11979]);
    expect(Changes).toMatchObject({ value: "−$21", sub: "a month over 2 months. 12 added, 8 lost" });
    expect(Total).toMatchObject({ value: "−$147", sub: "a month since November 2026" });
  });

  it("names the lowest cash week, and marks a balance below zero", () => {
    const { Weeks } = slides(values).cash;
    expect(Weeks).toMatchObject({ value: "−$500", tone: "bad", sub: "the week of Jan 3, the lowest of the next 2 weeks", note: "Booked work only." });
    expect(Weeks.columns[0].sub).toBe("from booked work, $4,200 with expected work");
  });

  it("never draws cash from zero when the bank balance is unknown, and says when accounts are missing", () => {
    const cash = (opening) => slides({ ...values, cashForecast: { ...values.cashForecast, opening: { ...values.cashForecast.opening, ...opening } } }).cash.Weeks;
    expect(cash({ bank_usd: null })).toEqual({ name: "Weeks", value: "—", sub: "Bank balance unavailable" });
    expect(cash({ card_owed_usd: null, card_partial: true }).note).toBe("Booked work only. Some accounts are missing.");
  });

  it("leads what is owed with the late part, and says so when none is late", () => {
    expect(slides(values).cash.Owed).toMatchObject({ value: "$100", tone: "bad", sub: "is over 30 days late, out of $550 owed" });
    const current = { aging: { current: 300 }, total_outstanding: 300 };
    expect(slides({ ...values, aging: current }).cash.Owed).toMatchObject({ value: "$300", sub: "owed, none over 30 days late" });
  });

  it("leaves the forecast out for staff who may not see it, and tells loading from failed", () => {
    const forbidden = Object.assign(new Error("no"), { status: 403 });
    expect(Object.keys(slides({ ...values, cashForecast: null }, { cashForecast: forbidden }).cash)).toEqual(["Owed"]);
    expect(slides({}).revenue.Month).toMatchObject({ value: "—", sub: "Loading" });
    expect(slides({}, { compare: new Error("x") }).revenue.Month).toMatchObject({ value: "—", sub: "Unavailable" });
  });
});

describe("the slider cards", () => {
  it("shows one chart of a card at a time, by tab", () => {
    render(<MemoryRouter><KeyNumbers values={values} errors={{}} phone={false} /></MemoryRouter>);
    const tabs = within(screen.getByRole("tablist", { name: "Revenue charts" }));
    const slide = (name) => screen.getByRole("group", { name, hidden: true }).closest("[inert]");
    expect(slide("Revenue by month")).not.toBeNull();
    fireEvent.click(tabs.getByRole("tab", { name: "Year" }));
    expect(tabs.getByRole("tab", { name: "Year" })).toHaveAttribute("aria-selected", "true");
    expect(slide("Revenue by month")).toBeNull();
    expect(slide("Revenue this month by week, beside last month")).not.toBeNull();
  });

  it("names a column's figures when tapped, and returns to the headline", () => {
    render(<MemoryRouter><KeyNumbers values={values} errors={{}} phone /></MemoryRouter>);
    const week = screen.getByRole("button", { name: "Dec 1 to 7: $700 $350 last month" });
    fireEvent.click(week);
    expect(screen.getByText("Dec 1 to 7, $350 last month")).toBeInTheDocument();
    fireEvent.click(week);
    expect(screen.getByText("$415 ahead of the same days last month")).toBeInTheDocument();
  });

  it("labels every column of a short run, and the last, highest and first of a long one when they do not collide", () => {
    const run = (tops) => tops.map((to) => ({ bars: [{ from: 0, to }] }));
    expect(labelled(run([1, 2, 3]))).toEqual([0, 1, 2]);
    expect(labelled(run([1, 2, 3, 9, 3, 2, 1, 1, 4]))).toEqual([8, 3, 0]);
    expect(labelled(run([1, 9, 3, 3, 3, 2, 1, 1, 4]))).toEqual([8, 1]);
    expect(labelled(run([1, 2, 3, 4, 5, 6, 7, 9, 4]))).toEqual([7, 0]);
  });
});
