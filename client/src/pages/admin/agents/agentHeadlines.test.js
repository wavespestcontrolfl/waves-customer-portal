import { describe, expect, it } from "vitest";
import { change, failureWords, laneCallWords, measureWords, modelWords, noCalls, perCallWords, rankWords } from "./agentHeadlines";
import { MONTH, TODAY, WEEK, total, usageIn } from "./usage";

const DAYS = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 10, 25 + i)).toISOString().slice(0, 10));
const row = (t, over) => ({ lane: "a", model: "m1", t, calls: 10, errors: 0, tokens: 100, usd: 1, unpricedCalls: 0, ...over });
const days = (over = () => ({})) => ({ month: { window: { buckets: DAYS }, rows: DAYS.map((t, i) => row(t, over(i))) } });
const week = usageIn(days(), WEEK);
const words = (usage, measure) => measureWords(usage, measure, usage.rows, () => true);

describe("change", () => {
  it("compares whole days only: a quiet day so far today is not a drop", () => {
    const usage = usageIn(days((i) => ({ calls: i === 29 ? 0 : i >= 22 ? 20 : 10 })), WEEK);
    expect(change(usage, "calls")).toBe(100);
    expect(words(usage, "calls")).toEqual({ say: "Calls are up 100%", sub: "120 calls by day, last 7 days vs the 7 days before" });
  });

  it("is unknown for few calls, for 30 days, and for a cost with calls missing from it", () => {
    expect(change(usageIn(days(() => ({ calls: 1 })), WEEK), "calls")).toBeNull();
    expect(change(usageIn(days(), MONTH), "calls")).toBeNull();
    expect(change(usageIn(days((i) => (i === 25 ? { unpricedCalls: 2 } : {})), WEEK), "usd")).toBeNull();
  });
});

describe("the words over a chart", () => {
  it("say steady when little moved, and the name when nothing can be compared", () => {
    expect(words(week, "usd").say).toBe("Spending held steady");
    expect(words(usageIn(days(), MONTH), "tokens")).toEqual({ say: "Token use", sub: "3K tokens by day, last 30 days" });
    expect(words(usageIn(days((i) => ({ calls: 1, unpricedCalls: i === 29 ? 1 : 0 })), WEEK), "usd").sub).toBe("$7.00 by day, last 7 days, 1 call not priced");
  });

  it("say what the red line is, when there is one", () => {
    expect(words(usageIn(days(() => ({ errors: 1 })), MONTH), "calls").sub).toBe("300 calls by day, last 30 days, failed in red");
  });

  it("say which key paid, once the calls carry it", () => {
    const sub = (over) => words(usageIn(days(() => over), MONTH), "usd").sub;
    expect(sub({})).toBe("$30.00 by day, last 30 days");
    expect(sub({ creditUsd: 0.75, mainUsd: 0.25 })).toBe("$30.00 by day, last 30 days, $22.50 on free credit, $7.50 on the main key");
    expect(sub({ creditUsd: 0.5 })).toBe("$30.00 by day, last 30 days, $15.00 on free credit, $0.00 on the main key, $15.00 not marked");
  });

  it("name the biggest area or model, never one that used nothing", () => {
    const t = total(week.rows);
    expect(rankWords({ usage: week, measure: "usd", t, kind: "area", top: { name: "Calls", amount: 3.5 } }))
      .toEqual({ say: "50% of the cost goes to Calls", sub: "Cost by area, last 7 days, $7.00 total" });
    expect(rankWords({ usage: week, measure: "calls", t: total([]), kind: "model" }).say).toBe("Calls");
  });

  it("name the area that fails most only when one clearly does", () => {
    const t = { calls: 100, errors: 2 };
    expect(failureWords({ usage: week, t, rates: [{ name: "Email", rate: 4 }, { name: "Calls", rate: 1 }] }).say).toBe("Calls fail most in Email");
    expect(failureWords({ usage: week, t, rates: [{ name: "Email", rate: 2 }, { name: "Calls", rate: 2 }] }).say).toBe("2.0% of calls failed");
    expect(failureWords({ usage: week, t, rates: [{ name: "Email", rate: 0 }, { name: "Calls", rate: 0 }] }).say).toBe("2.0% of calls failed");
  });

  it("name the lane that used a model most, and say so when it is the only one or tied", () => {
    const say = (lanes) => modelWords({ usage: week, measure: "tokens", rows: week.rows, whole: 1400, lanes }).say;
    expect(say([{ name: "Drafts", amount: 2 }, { name: "Triage", amount: 1 }])).toBe("Drafts uses it most");
    expect(say([{ name: "Drafts", amount: 2 }])).toBe("Only Drafts uses it");
    expect(say([{ name: "Drafts", amount: 2 }, { name: "Triage", amount: 2 }])).toBe("Token use");
  });

  it("never call a lane the only one, or the biggest spender, over calls the chart cannot show", () => {
    const say = (over, measure, lanes) => modelWords({ usage: week, measure, rows: [row(DAYS[29], over)], whole: 100, lanes }).say;
    expect(say({}, "tokens", [{ name: "Drafts", amount: 100 }, { name: "Triage", amount: 0 }])).toBe("Drafts uses it most");
    expect(say({ unpricedCalls: 3 }, "usd", [{ name: "Drafts", amount: 1 }, { name: "Triage", amount: 0 }])).toBe("Spending");
  });

  it("lead a lane with its failures", () => {
    expect(laneCallWords(week, { calls: 96, errors: 12 }).say).toBe("12 of 96 calls failed");
    expect(laneCallWords(week, { calls: 96, errors: 0 })).toEqual({ say: "No calls failed", sub: "96 calls by day, last 7 days" });
  });

  it("compare the cost of a call only with enough calls, all of them priced", () => {
    const t = (calls, usd, unpricedCalls = 0) => ({ calls, usd, unpricedCalls });
    const say = (...args) => perCallWords(week, ...args).say;
    expect(say(t(100, 2), t(200, 2), t(900, 9))).toBe("A call costs 100% more than its area");
    expect(say(t(100, 1), t(100, 1), t(900, 18))).toBe("A call costs 50% less than all lanes");
    expect(say(t(100, 1), t(200, 2), t(900, 9))).toBe("A call costs about the same as its area");
    expect(say(t(10, 1), t(200, 2), t(900, 9))).toBe("10.0¢ a call");
    expect(say(t(100, 1), t(200, 2, 50), t(900, 9))).toBe("1.0¢ a call");
  });

  it("read naturally for a period with no calls", () => {
    expect([noCalls(TODAY), noCalls(WEEK)]).toEqual(["No calls today.", "No calls in the last 7 days."]);
  });
});
