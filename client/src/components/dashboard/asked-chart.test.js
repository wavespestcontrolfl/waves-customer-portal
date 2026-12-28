import { describe, expect, it } from "vitest";
import { chartName, chartSlides, dayOf, saysItsName } from "./asked-chart";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "./chartPrimitives";

const TODAY = "2026-12-25";
const months = (amounts, first = 7) => amounts.map((revenue, i) => ({ month: `2026-${String(first + i).padStart(2, "0")}-01T0${first + i < 11 ? 4 : 5}:00:00.000Z`, revenue }));
const chart = (rows, spec = {}) => ({
  spec: { chartType: "line", title: "Mosquito revenue by month", x: "month", y: ["revenue"], yFormat: "currency", ...spec },
  rows, fields: Object.keys(rows[0] || {}),
});
const one = (input) => chartSlides(input, TODAY)[0];
const by = (rows, spec) => chart(rows, { chartType: "bar", title: "Leads by source", x: "source", y: ["leads"], yFormat: "count", ...spec });

describe("a line over time", () => {
  it("names the highest month from the rows and dashes the month still running", () => {
    const slide = one(chart(months(["4300", "5600", "6100", "5400", "4200", "3300"])));
    expect(slide.say).toBe("Mosquito revenue peaked in September at $6,100");
    expect(slide.unfinished).toBe(true);
    expect(slide.line.map((p) => p.label).join("")).toBe("JASOND");
    expect(slide.line.at(-1)).toMatchObject({ name: "December so far", value: "$3,300", text: "$3.3k" });
  });

  it("never calls a run that is still climbing a peak, or one that never moved", () => {
    expect(one(chart(months([10, 20, 30]))).say).toBe("Mosquito revenue reached a high of $30 in September");
    expect(one(chart(months([10, 10, 10]))).say).toBe("Mosquito revenue stayed at $10");
    expect(one(chart(months([10, 30, 20, 30, 5]))).say).toBe("Mosquito revenue peaked in August and October at $30");
  });

  it("leaves out a month with no number and says so, never a zero", () => {
    const slide = one(chart(months([10, null, 30, 20])));
    expect(slide.line).toHaveLength(3);
    expect(slide.note).toBe("1 month has no number");
  });

  it("draws two measures of one kind together, and gives different kinds a tab each", () => {
    const rows = months([100, 300, 200]).map((r, i) => ({ ...r, spend: [40, null, 60][i], visits: i + 1 }));
    const [pair, ...none] = chartSlides(chart(rows, { y: ["revenue", "spend"] }), TODAY);
    expect(none).toHaveLength(0);
    expect(pair.line.map((p) => p.soft)).toEqual([40, null, 60]);
    expect(pair.legend.map(([words]) => words)).toEqual(["Revenue", "Spend"]);
    const tabs = chartSlides(chart(rows, { y: ["revenue", "visits"] }), TODAY);
    expect(tabs.map((s) => s.say)).toEqual(["Revenue peaked in August at $300", "Visits reached a high of 3 in September"]);
  });

  it("names a point by what the query grouped by, not by the gaps between points", () => {
    const sparse = [{ month: "2026-01-01", revenue: 40 }, { month: "2026-04-01", revenue: 100 }];
    const say = (spec) => one(chart(sparse, spec)).say;
    expect(say()).toBe("Mosquito revenue reached a high of $100 in April");
    const grouped = (unit) => ({ title: "Mosquito revenue", sql: `SELECT date_trunc('${unit}', service_date) AS month, SUM(revenue) AS revenue FROM t WHERE d >= date_trunc('year', CURRENT_DATE) GROUP BY 1` });
    expect(say(grouped("month"))).toBe("Mosquito revenue reached a high of $100 in April");
    expect(say(grouped("quarter"))).toBe("Mosquito revenue reached a high of $100 in Q2 2026");
    expect(say({ title: "Mosquito revenue" })).toBe("Mosquito revenue reached a high of $100 on Apr 1");
  });

  it("keeps a line a line, in time order, however its query wrote the months, quarters or years", () => {
    const drawn = (values, spec) => one(chart(values.map((month, i) => ({ month, revenue: i + 1 })), spec));
    const two = Array.from({ length: 24 }, (_, i) => `${2025 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`);
    const long = drawn(two);
    expect(long.line).toHaveLength(24);
    expect(long.say).toBe("Mosquito revenue reached a high of $24 in December 2026 so far");
    expect(drawn([2024, 2025, 2026]).say).toBe("Mosquito revenue reached a high of $3 in 2026 so far");
    expect(drawn(["2026-Q3", "2026-Q1"]).line.map((p) => p.label)).toEqual(["Q1 ’26", "Q3 ’26"]);
    const words = drawn(["Mon", "Tue", "Wed"]);
    expect(words.line.map((p) => [p.name, p.label])).toEqual([["Mon", "Mon"], ["Tue", "Tue"], ["Wed", "Wed"]]);
    expect(words.say).toBe("Mosquito revenue peaked at $3");
    expect(drawn([2024, 2025], { chartType: "bar" }).rows).toHaveLength(2);
    expect(drawn(["Mon", "Mon"]).rows).toHaveLength(2);
  });

  it("reads days and weeks", () => {
    const weeks = ["2026-12-06", "2026-12-13", "2026-12-20"].map((week, i) => ({ week, n: [5, 9, 2][i] }));
    const slide = one(chart(weeks, { x: "week", y: ["n"], yFormat: "count", title: "New customers per week" }));
    expect(slide.say).toBe("New customers peaked the week of Dec 13 at 9");
    expect(slide.unfinished).toBe(true);
    expect(dayOf("2026-12-01T00:00:00.000Z")).toBe("2026-12-01");
    expect(dayOf("2026-12-02T02:30:00.000Z")).toBe("2026-12-01");
    expect(dayOf("Bradenton")).toBeNull();
  });
});

describe("a comparison", () => {
  it("names the leader only when there is one, with enough behind it", () => {
    expect(one(by([{ source: "Google", leads: 41 }, { source: null, leads: 12 }]))).toMatchObject({
      say: "Google leads with 41", rows: [{ label: "Google", value: "41" }, { label: "Not recorded", value: "12" }],
    });
    expect(one(by([{ source: "a_b", leads: 20 }, { source: "Yelp", leads: 20 }])).say).toBe("A b and Yelp tie at 20");
    expect(one(by([{ source: "Google", leads: 2 }, { source: "Yelp", leads: 1 }])).say).toBe("Leads by source");
    expect(one({ ...by([{ source: "Google", leads: 41 }, { source: "Yelp", leads: 12 }]), more: true }).say).toBe("Leads by source");
  });

  it("colors the leader strong and the rest soft; all soft when nobody leads, as the other pages do", () => {
    const colors = (leads) => one(by(leads.map((n, i) => ({ source: `S${i}`, leads: n })))).rows.map((r) => r.color);
    expect(colors([41, 12, 5])).toEqual([CHART_BAR, CHART_BAR_SOFT, CHART_BAR_SOFT]);
    expect(colors([20, 20, 5])).toEqual([CHART_BAR, CHART_BAR, CHART_BAR_SOFT]);
    expect(colors([2, 1])).toEqual([CHART_BAR_SOFT, CHART_BAR_SOFT]);
  });

  it("draws a loss in red, never as the leader", () => {
    const slide = one(by([{ source: "A", leads: 100 }, { source: "B", leads: -80 }]));
    expect(slide.say).toBe("A leads with 100");
    expect(slide.rows.map((r) => [r.amount, r.color])).toEqual([[100, CHART_BAR], [80, CHART_ALERT]]);
  });

  it("keeps a missing number a dash and shows the top 12 of a long list", () => {
    expect(one(by([{ source: "A", leads: 30 }, { source: "B", leads: null }])).rows[1]).toMatchObject({ value: "—", amount: 0 });
    const long = one(by(Array.from({ length: 20 }, (_, i) => ({ source: `S${i}`, leads: i }))));
    expect(long.rows[0].label).toBe("S19");
    expect(long).toMatchObject({ say: "S19 leads with 19", note: "Top 12 of 20" });
    expect(long.rows).toHaveLength(12);
  });
});

describe("one number, a table, nothing", () => {
  it("keeps the format it was given when there is one number column, whatever that is called", () => {
    expect(one(by([{ city: "Venice", payments: "940.50" }, { city: "Parrish", payments: "120" }], { title: "Payments by city", x: "city", y: ["payments"], yFormat: "currency" })).say).toBe("Venice leads with $940.50");
  });

  it("says which days a number covers when its title does not, and never twice", () => {
    const visits = (title, explanation, spec) => one(chart([{ visits: 120 }], { chartType: "kpi", title, x: null, y: ["visits"], yFormat: "count", explanation, ...spec }));
    expect(visits("Completed visits", "Completed visits in the last 30 days.")).toMatchObject({ say: "Completed visits: 120", note: "Last 30 days" });
    expect(visits("Completed visits", "Completed visits this month, Oct 1 to today.").note).toBe("This month");
    expect(visits("Completed visits, last 30 days", "Completed visits in the last 30 days.").note).toBeUndefined();
    expect(visits("Active customers", "Current live customers.").note).toBeUndefined();
    const leads = Array.from({ length: 20 }, (_, i) => ({ source: `S${i}`, leads: i }));
    expect(one(by(leads, { explanation: "Leads in the past 12 months." })).note).toBe("Past 12 months · Top 12 of 20");
    expect(one(chart(months([10, 30, 20]), { title: "Mosquito revenue", explanation: "Last 12 months." })).note).toBeUndefined();
  });

  it("says the one number", () => {
    expect(one(chart([{ rate: "0.184" }], { chartType: "kpi", title: "Lead conversion, last 90 days", x: null, y: ["rate"], yFormat: "percent" })).say).toBe("Lead conversion, last 90 days: 18.4%");
    expect(one(chart([{ rate: null }], { chartType: "kpi", x: null, y: ["rate"] })).say).toBe("Nothing found");
  });

  it("lists facts, without ids, and never reads a count as dollars", () => {
    const rows = [{ id: "3f2b8c1e-0f4a-4d57-9a51-0c5b8f0f7a11", city: "Venice", visits: 12, revenue: "940.5" }];
    expect(one(chart(rows, { chartType: "table", title: "Cities", x: "city", y: ["visits", "revenue"] })).table).toEqual({ columns: ["City", "Visits", "Revenue"], rows: [["Venice", "12", "$940.50"]] });
  });

  it("says nothing was found, and survives an old or broken saved chart", () => {
    expect(one(chart([])).say).toBe("Nothing found");
    expect(one({ spec: null, rows: [{ value: 5 }], fields: ["value"] }).say).toBe("Value: 5");
    expect(one({ spec: { chartType: "line", y: "gone" }, rows: [{ a: "x", b: 12 }, { a: "y", b: 3 }], fields: ["a", "b"] }).say).toBe("B peaked at 12");
  });
});

it("knows when the headline already says what is measured", () => {
  const named = (input) => saysItsName(chartSlides(input, TODAY), input.spec.title);
  expect(named(chart(months([4300, 6100, 3300])))).toBe(true);
  expect(named(by([{ source: "Google", leads: 2 }, { source: "Yelp", leads: 1 }]))).toBe(true);
  expect(named(by([{ source: "Google", leads: 41 }, { source: "Yelp", leads: 12 }]))).toBe(false);
  expect(named(chart([]))).toBe(false);
});

it("does not take a claim from the AI's title", () => {
  for (const title of ["Revenue doubled this year", "Best month: $9,000", "Revenue is up", ""]) expect(chartName(title, "total_revenue")).toBe("Total revenue");
  expect(chartName("Active customers", "n")).toBe("Active customers");
});
