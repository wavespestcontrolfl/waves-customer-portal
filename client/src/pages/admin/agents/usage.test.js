import { describe, expect, it } from "vitest";
import { MONTH, TODAY, WEEK, changeText, points, total, usageIn } from "./usage";
import { readSearch } from "./agentSearch";

const DAYS = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 10, 25 + i)).toISOString().slice(0, 10));
const row = (t, over) => ({ lane: "a", model: "m1", t, calls: 10, errors: 1, tokens: 100, usd: 1, unpricedCalls: 0, ...over });
const month = { window: { unit: "day", buckets: DAYS }, rows: DAYS.map((t) => row(t)) };

describe("usageIn", () => {
  it("takes the last days of the 30-day read, today included", () => {
    const week = usageIn({ month }, WEEK);
    expect(week.buckets).toEqual(DAYS.slice(-7));
    expect(total(week.rows).calls).toBe(70);
    expect(usageIn({ month }, MONTH).rows).toHaveLength(30);
    expect(usageIn({ month }, { days: 1, skip: 1 }).buckets).toEqual([DAYS[28]]);
  });

  it("reads today from the hourly read, and has nothing until that read lands", () => {
    const today = { window: { unit: "hour", buckets: ["2026-12-24T00"] }, rows: [row("2026-12-24T00")] };
    expect(usageIn({ month, today }, TODAY)).toMatchObject({ unit: "hour", buckets: ["2026-12-24T00"] });
    expect(usageIn({ month, today: null }, TODAY)).toBeNull();
  });

  it("adds up to the same total by bucket, with empty buckets at zero", () => {
    const usage = usageIn({ month: { ...month, rows: [row(DAYS[29]), row(DAYS[27], { usd: null, unpricedCalls: 10 })] } }, WEEK);
    const bars = points(usage, usage.rows);
    expect(bars).toHaveLength(7);
    expect(bars.map((p) => p.calls)).toEqual([0, 0, 0, 0, 10, 0, 10]);
    expect(total(bars)).toEqual(total(usage.rows));
    expect(total(bars)).toMatchObject({ usd: 1, unpricedCalls: 10 });
  });
});

describe("changeText", () => {
  it("compares whole days only: a quiet day so far today is not a drop", () => {
    const rows = DAYS.map((t, i) => row(t, { calls: i === 29 ? 0 : i >= 22 ? 20 : 10 }));
    expect(changeText(usageIn({ month: { ...month, rows } }, WEEK), "calls")).toBe(", up 100% on the 7 days before");
  });

  it("says nothing for small numbers, small moves, or when 30 days cannot hold both stretches", () => {
    expect(changeText(usageIn({ month: { ...month, rows: [] } }, WEEK), "calls")).toBe("");
    expect(changeText(usageIn({ month }, WEEK), "calls")).toBe("");
    expect(changeText(usageIn({ month }, MONTH), "calls")).toBe("");
  });
});

describe("readSearch", () => {
  it.each([
    ["tokens at 7 days", { period: WEEK, measure: "tokens", states: [], words: "" }],
    ["tokens 30 days", { period: MONTH, measure: "tokens", states: [], words: "" }],
    ["Opus cost last month", { period: MONTH, measure: "usd", states: [], words: "opus" }],
    ["calls used today", { period: TODAY, measure: "calls", states: [], words: "" }],
    ["cost 90 days", { period: MONTH, measure: "usd", states: [], words: "" }], // the records go back 30
    ["sms no backup", { period: null, measure: null, states: ["nobackup"], words: "sms" }],
    ["calls", { period: null, measure: null, states: [], words: "calls" }], // an area's name, not the measure
    ["gpt-5.6 luna", { period: null, measure: null, states: [], words: "gpt-5.6 luna" }],
    ["", { period: null, measure: null, states: [], words: "" }],
  ])("reads %j", (text, asked) => {
    expect(readSearch(text)).toEqual(asked);
  });
});
