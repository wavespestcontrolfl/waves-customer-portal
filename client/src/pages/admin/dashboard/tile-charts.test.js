import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cashCharts, growthCharts, profitCharts, todayCharts } from "./tile-charts";

beforeEach(() => vi.useFakeTimers({ now: new Date("2027-03-20T15:00:00Z"), toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());
const on = (day) => vi.setSystemTime(new Date(`${day}T15:00:00Z`));

const NOW = "This month";
const stored = (metric, ...points) => ({ history: { [metric]: points.map(([date, value]) => ({ date, value })) } });
const slide = (groups, name) => groups.flatMap((group) => group.slides).find((s) => s.name === name);
const financial = { revPerJob: 130, jobsDone: 40, rpmh: 125, utilization: 74, stopsPerHour: 1.8, laborHours: 22, activeTechs: 2 };
const perJob = (shared, fields) => slide(profitCharts({ periodLabel: NOW, financial: { ...financial, ...fields } }, shared), "Revenue per job");
const billing = { collectionRate: 82, issuedCount: 30, collectedCount: 25, collected: 8200, billed: 10000, autopayPct: 63, autopayCount: 90, customerBase: 143, autopayScope: "recurring_plans" };
const cash = (name, shared = {}, { ar, ...fields } = {}) =>
  slide(cashCharts({ periodLabel: NOW, billing: { ...billing, ...fields }, ar: { days: 12, open: 2660, overdueCount: 5, ...ar } }, shared), name);
const jobs = (shared, fields) => slide(todayCharts({ periodLabel: NOW, service: { completionRate: 90, completed: 45, scheduled: 50, callbackRate: 2, callbacks: 1, totalJobs: 50, ...fields } }, shared, null), "Jobs completed");
const values = (card) => card.rows.map((row) => `${row.label} ${row.value}`);

describe("the month before", () => {
  it("is the same day, never a nearby one", () => {
    expect(values(jobs(stored("completion_rate", ["2027-02-20", 82])))).toEqual(["This month 90%", "Same day last month 82%", "Goal 85%"]);
    expect(values(jobs(stored("completion_rate", ["2027-02-19", 82], ["2027-02-21", 83])))).toEqual(["This month 90%", "Goal 85%"]);
  });

  it("is left out when that month had no such day", () => {
    on("2027-03-31");
    expect(values(jobs(stored("completion_rate", ["2027-02-28", 82], ["2027-03-03", 83])))).toEqual(["This month 90%", "Goal 85%"]);
  });

  it("is left out with no history, as on every period but this month", () => {
    expect(values(jobs({ history: null }))).toEqual(["This month 90%", "Goal 85%"]);
  });

  // The formula changed: the stored number counted something else (see COMPARABLE_FROM).
  it.each([
    ["completion_rate", "2027-01-27", "2027-01-28", (shared) => jobs(shared)],
    ["lead_conversion", "2027-01-23", "2027-01-24", (shared) => slide(growthCharts({ periodLabel: NOW, sales: { conversion: 20, leads: 10, booked: 2, inboundCalls: 3, bookedFromCalls: 1 } }, shared), "Leads booked")],
    ["ar_days", "2027-01-19", "2027-01-20", (shared) => cash("Average days unpaid", shared)],
    ["revenue_per_labor_hour", "2027-02-01", "2027-02-02", (shared) => slide(profitCharts({ periodLabel: NOW, financial }, shared), "Revenue per man-hour")],
  ])("is left out while %s was stored under the old formula, and is back after", (metric, old, comparable, draw) => {
    const at = (today) => {
      on(today);
      const [year, month, day] = today.split("-").map(Number);
      const before = new Date(Date.UTC(year, month - 2, day)).toISOString().slice(0, 10);
      return draw(stored(metric, [before, 15])).rows.map((row) => row.key);
    };
    expect(at(old)).not.toContain("before");
    expect(at(comparable)).toContain("before");
  });
});

describe("a number month by month", () => {
  it("is a line of the same day each month, and says from what it went", () => {
    const card = perJob(stored("revenue_per_job", ["2027-01-20", 110], ["2027-02-20", 120]));
    expect(card.title).toBe("Each job brings in $130, up from $120 a month ago");
    expect(card.line.map((point) => [point.name, point.value])).toEqual([["Jan 20", 110], ["Feb 20", 120], ["Today", 130]]);
    expect(card.sub).toBe("same day each month · 40 jobs");
  });

  it("leaves a gap for a month with no figure, and then claims nothing", () => {
    const card = perJob(stored("revenue_per_job", ["2027-01-20", 110]));
    expect(card.title).toBe("Each job brings in $130");
    expect(card.line.map((point) => point.value)).toEqual([110, null, 130]);
    expect(card.line[1]).toMatchObject({ label: "Feb", text: "no figure" });
  });

  it("is one bar while nothing earlier can be compared", () => {
    on("2027-01-20");
    const card = perJob(stored("revenue_per_job", ["2026-11-20", 90], ["2026-12-20", 100]));
    expect(card.title).toBe("Each job brings in $130");
    expect(card.line).toBeUndefined();
    expect(values(card)).toEqual(["Revenue per job $130"]);
  });

  it("says no change when both read the same, and keeps a zero apart from nothing read", () => {
    expect(perJob(stored("revenue_per_job", ["2027-02-20", 130.2])).title).toBe("Each job brings in $130");
    expect(perJob({}, { revPerJob: 0 }).title).toBe("Each job brings in $0");
    expect(perJob({}, { revPerJob: null })).toBeUndefined();
  });
});

describe("billing numbers", () => {
  it("says what part of the billed money is in, against the goal and the same day last month", () => {
    const card = cash("Collection rate", stored("collection_rate", ["2027-02-20", 76]));
    expect(card.title).toBe("82% of billed money is in, above your 70% goal");
    expect(values(card)).toEqual(["This month 82%", "Same day last month 76%", "Goal 70%"]);
    expect(card.sub).toBe("Collection rate · $8.2k of $10.0k · 25 of 30 invoices paid");
    expect(cash("Collection rate", {}, { collectionRate: 40 }).bad).toBe(true);
    expect(cash("Collection rate", {}, { collectionRate: 0, collectedCount: 0, collected: 0 })).toMatchObject({ title: "0% of billed money is in, under your 70% goal", bad: true });
  });

  it("gives no verdict on fewer than five invoices", () => {
    const card = cash("Collection rate", stored("collection_rate", ["2027-02-20", 76]), { collectionRate: 20, issuedCount: 4, collectedCount: 1 });
    expect(card).toMatchObject({ title: "20% of billed money is in", bad: false });
    expect(values(card)).toEqual(["This month 20%"]);
    expect(card.sub).toMatch(/too few to judge$/);
  });

  it("says a day late as a miss, one day as one day, and none as zero days", () => {
    const unpaid = (days) => cash("Average days unpaid", {}, { ar: { days } });
    expect(unpaid(45)).toMatchObject({ title: "Unpaid invoices are 45 days old on average, above your 30-day goal", bad: true });
    expect(unpaid(30)).toMatchObject({ title: "Unpaid invoices are 30 days old on average, right at your 30-day goal", bad: false });
    expect(unpaid(1).title).toBe("Unpaid invoices are 1 day old on average, under your 30-day goal");
    expect(unpaid(0)).toMatchObject({ title: "Unpaid invoices are 0 days old on average, under your 30-day goal", bad: false });
    expect(unpaid(null)).toMatchObject({ title: "Average days unpaid", unread: true });
    expect(unpaid(12).sub).toBe("$2.7k open · 5 overdue");
  });

  it("says how many plans are on autopay and from what it went, on a scale of the whole", () => {
    const card = cash("On autopay", stored("recurring_autopay_pct", ["2027-02-20", 58]));
    expect(card).toMatchObject({ title: "63% of plans are on autopay, up from 58% a month ago", whole: 100, sub: "90 of 143 recurring plans" });
    expect(cash("On autopay").title).toBe("63% of plans are on autopay");
    expect(cash("On autopay", {}, { autopayPct: 0, autopayCount: 0 }).title).toBe("0% of plans are on autopay");
  });
});

describe("callbacks", () => {
  const sub = (fields) => slide(todayCharts({ periodLabel: NOW, service: { completionRate: 90, completed: 45, scheduled: 50, callbackRate: 2, totalJobs: 50, ...fields } }, {}, null), "Callback rate").sub;
  it("says what one cost beside the count, and what has no cost on file", () => {
    expect(sub({ callbacks: 4, callbackCost: 58.25, callbacksCosted: 3 })).toBe("4 callbacks · $19 each · industry 3%, $57 each · 1 not costed");
    expect(sub({ callbacks: 1, callbackCost: 0, callbacksCosted: 0 })).toBe("1 callback · industry 3%, $57 each · cost not recorded");
    expect(sub({ callbacks: 0 })).toBe("0 callbacks · industry 3%, $57 each");
  });
});
