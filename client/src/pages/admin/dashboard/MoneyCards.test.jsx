// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import RoundedColumns, { labelled } from "../../../components/dashboard/RoundedColumns";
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
  recurringPlansBridge: { months: [plan("11", 12126, 250, 124), plan("12", 11979, 200, 347, true)], kept: { pct: 88.4, monthly: 11200, keptMonthly: 9901 } },
  cashForecast: {
    opening: { bank_usd: 9000, card_owed_usd: 100, partial: false, card_partial: false }, lowest: { booked: { week_start: "2027-01-03", usd: -500 } },
    week_ends: [{ week_start: "2026-12-27", booked: 4000, expected: 4200 }, { week_start: "2027-01-03", booked: -500, expected: null }],
  },
};
const slides = (feeds, errors) => Object.fromEntries(buildMoneyCards(feeds, errors).map((card) => [card.id, Object.fromEntries(card.slides.map((s) => [s.name, s]))]));

describe("buildMoneyCards", () => {
  it("sets each week of this month beside the same dates last month", () => {
    const { Month } = slides(values).revenue;
    expect(Month).toMatchObject({ say: "You are $415 ahead of last month, at $775", sub: "Revenue by week, beside the same days last month" });
    expect(Month.columns.map((c) => [c.label, c.value, c.sub])).toEqual([["1–7", "$700", "$350 last month"], ["8–9", "$75", "$10 last month"]]);
  });

  it("starts the year at the first month that had revenue", () => {
    const { Year } = slides(values).revenue;
    expect(Year).toMatchObject({ say: "November was your best month", sub: "Revenue by month, $14,775 in all" });
    expect(Year.line.map((c) => c.name)).toEqual(["October 2026", "November 2026", "December 2026 so far"]);
    expect(Year).toMatchObject({ unfinished: true });
  });

  it("ranks this month's work by service, and says how many visits have no price", () => {
    const { Month } = slides(values).services;
    expect(Month).toMatchObject({ say: "Pest Control is 75% of the work", sub: "Completed work by service, this month: $1,000", note: "1 visit has no price yet" });
    expect(Month.rows.map((r) => [r.label, r.value])).toEqual([["Pest Control", "$750"], ["Lawn Care", "$250"]]);
  });

  it("draws all work beside the year's largest service each month, from the first month with work", () => {
    const { Trend, Year } = slides(values).services;
    expect(Trend).toMatchObject({ say: "November had the most work, $1,575" });
    expect(Trend.line.map((c) => [c.name, c.value, c.sub])).toEqual([
      ["November 2026", "$1,575", "Lawn Care $900, Pest Control $600, Rodent $50"], ["December 2026 so far", "$1,000", "Pest Control $750, Lawn Care $250"],
    ]);
    expect(Trend.line.map((p) => [p.amount, p.soft])).toEqual([[1575, 600], [1000, 750]]);
    expect(Year).toMatchObject({ say: "Pest Control is 52% of the work", sub: "Completed work by service, last 2 months: $2,575" });
    expect(Year.rows.map((r) => r.label)).toEqual(["Pest Control", "Lawn Care", "Rodent", "One-time"]);
  });

  it("shows one empty slide while no service has revenue, still counting visits with no price", () => {
    const only = (unpriced) => slides({ ...values, revenueByService: { months: [{ month: "2026-12-01", services: { "Lawn Care": 0 }, unpriced }] } }).services;
    expect(only(0)).toEqual({ Month: expect.objectContaining({ say: "No data yet", state: "none" }) });
    expect(only(4)).toEqual({ Month: expect.objectContaining({ say: "No priced work yet", note: "4 visits have no price yet" }) });
  });

  it("makes the recurring revenue steps meet: start, plus added, less lost, is now", () => {
    const { Month, Changes, Total, Kept } = slides(values).recurring;
    expect(Month).toMatchObject({ say: "Down $147 this month", tone: "bad", sub: "$11,979 a month. 6 added, 4 lost" });
    const [start, added, lost, now] = Month.columns.map((c) => c.bars[0]);
    expect([start.to, added.to, lost.to]).toEqual([added.from, lost.from, now.to]);
    expect([start.to, added.to, lost.to]).toEqual([12126, 12326, 11979]);
    expect(Changes).toMatchObject({ say: "Lost plans beat added plans", tone: "bad", sub: "Plan dollars by month. 12 added, 8 lost" });
    expect(Changes.line.at(-1)).toMatchObject({ amount: 200, bad: 347 });
    expect(Total).toMatchObject({ say: "Down $147 since November 2026", tone: "bad" });
    expect(Kept).toMatchObject({ say: "You kept 88.4% of last year’s plan dollars", sub: "Of $11,200 a month in plans a year ago" });
    expect(Kept.rows.map((row) => row.value)).toEqual(["$9,901", "$1,299"]);
  });

  it("waits for five plans that are a year old before it says what was kept", () => {
    const kept = (customers) => slides({ ...values, recurringPlansBridge: { ...values.recurringPlansBridge, kept: { pct: 100, monthly: 50, keptMonthly: 50, customers } } }).recurring.Kept;
    expect(kept(1)).toMatchObject({ say: "Too early to say who stays a year", sub: "Only 1 plan is a year old. This needs 5." });
    expect(kept(4).sub).toBe("Only 4 plans are a year old. This needs 5.");
    expect(kept(1).rows).toBeUndefined();
    expect(kept(5).say).toBe("You kept 100% of last year’s plan dollars");
  });

  it("calls equal adds and losses even, and says when what was kept is missing", () => {
    const { Changes, Kept } = slides({ ...values, recurringPlansBridge: { months: [plan("12", 12000, 200, 200, true)] } }).recurring;
    expect([Changes.say, Kept.say]).toEqual(["Added and lost plans are even", "No data yet"]);
  });

  it("names the lowest cash week, and marks a balance below zero", () => {
    const { Weeks } = slides(values).cash;
    expect(Weeks).toMatchObject({ say: "Cash short the week of Jan 3", tone: "bad", sub: "Cash at the end of each week, next 2 weeks", note: "Booked work only." });
    expect(Weeks.line[0].sub).toBe("from booked work, $4,200 with expected work");
  });

  it("never draws cash from zero when the bank balance is unknown, and says when accounts are missing", () => {
    const cash = (opening) => slides({ ...values, cashForecast: { ...values.cashForecast, opening: { ...values.cashForecast.opening, ...opening } } }).cash.Weeks;
    expect(cash({ bank_usd: null })).toEqual({ name: "Weeks", say: "Bank balance unavailable" });
    expect(cash({ card_owed_usd: null, card_partial: true }).note).toBe("Booked work only. Some accounts are missing.");
  });

  it("leaves the forecast out for staff who may not see it, and tells loading from failed", () => {
    const forbidden = Object.assign(new Error("no"), { status: 403 });
    expect(slides({ ...values, cashForecast: null }, { cashForecast: forbidden }).cash).toBeUndefined();
    expect(slides({}).revenue.Month).toMatchObject({ say: "Loading" });
    expect(slides({}, { compare: new Error("x") }).revenue.Month).toMatchObject({ say: "Unavailable" });
  });
});

describe("the slider cards", () => {
  it("shows one chart of a card at a time, by tab", () => {
    render(<MemoryRouter><KeyNumbers values={values} errors={{}} /></MemoryRouter>);
    const tabs = within(screen.getByRole("tablist", { name: "Revenue charts" }));
    const slide = (name) => screen.getByRole("group", { name, hidden: true }).closest("[inert]");
    expect(slide("Revenue by month, $14,775 in all")).not.toBeNull();
    fireEvent.click(tabs.getByRole("tab", { name: "Year" }));
    expect(tabs.getByRole("tab", { name: "Year" })).toHaveAttribute("aria-selected", "true");
    expect(slide("Revenue by month, $14,775 in all")).toBeNull();
    expect(slide("Revenue by week, beside the same days last month")).not.toBeNull();
  });

  it("names a column's figures when tapped, and returns to the headline", () => {
    render(<MemoryRouter><KeyNumbers values={values} errors={{}} /></MemoryRouter>);
    const week = screen.getByRole("button", { name: "Dec 1 to 7: $700 $350 last month" });
    fireEvent.click(week);
    expect(screen.getByText("Dec 1 to 7, $350 last month")).toBeInTheDocument();
    fireEvent.click(week);
    expect(screen.getByText("You are $415 ahead of last month, at $775")).toBeInTheDocument();
  });

  it("says a failed read once, in the red line, and leaves its charts out", () => {
    const down = new Error("down");
    render(<MemoryRouter><KeyNumbers values={{ ...values, compare: undefined, revenueByService: undefined }} errors={{ compare: down, revenueByService: down }} /></MemoryRouter>);
    expect(screen.getByRole("alert")).toHaveTextContent("Some numbers could not be refreshed.");
    expect(screen.queryByText("Unavailable")).toBeNull();
    expect(screen.queryByText("Services")).toBeNull();
    expect(screen.getByText("November was your best month")).toBeInTheDocument();
  });

  it("names a month's figures when its point on the line is tapped", () => {
    render(<MemoryRouter><KeyNumbers values={values} errors={{}} /></MemoryRouter>);
    fireEvent.click(within(screen.getByRole("tablist", { name: "Revenue charts" })).getByRole("tab", { name: "Year" }));
    const november = screen.getByRole("button", { name: /^November 2026: \$[\d,]+ collected$/ });
    fireEvent.click(november);
    expect(screen.getByText("November 2026, collected")).toBeInTheDocument();
    fireEvent.click(november);
    expect(screen.getByText("November was your best month")).toBeInTheDocument();
  });

  it("labels every column of a short run, and the last, highest and first of a long one when they do not collide", () => {
    const run = (tops) => tops.map((to) => ({ bars: [{ from: 0, to }] }));
    expect(labelled(run([1, 2, 3]))).toEqual([0, 1, 2]);
    expect(labelled(run([1, 2, 3, 9, 3, 2, 1, 1, 4]))).toEqual([8, 3, 0]);
    expect(labelled(run([1, 9, 3, 3, 3, 2, 1, 1, 4]))).toEqual([8, 1]);
    expect(labelled(run([1, 2, 3, 4, 5, 6, 7, 9, 4]))).toEqual([7, 0]);
  });

  it("puts a week's figure over this month's bar, not over last month's taller one", () => {
    const { columns } = slides({ compare: { period: values.compare.against, against: values.compare.period } }).revenue.Month;
    const { container } = render(<RoundedColumns columns={columns} label="Revenue" onPick={() => {}} />);
    const [lastMonth, thisMonth] = container.querySelectorAll(".waves-chart-col");
    const figure = screen.getByText("$350");
    expect(parseFloat(lastMonth.style.height.split(",")[1])).toBeCloseTo(86);
    expect(thisMonth.style.height).toContain("43%");
    expect(figure.style.bottom).toBe("43%");
    expect(figure).toHaveClass("left-[76%]");
  });
});
