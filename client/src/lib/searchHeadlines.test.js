import { describe, expect, it } from "vitest";
import { changePct } from "./chartHeadlines";
import { aiAnswersHeadline, clicksHeadline, rankingsHeadline, visitsHeadline } from "./searchHeadlines";

describe("search headlines follow the numbers", () => {
  it("says more, fewer, level or nothing for visits", () => {
    const say = (now, before) => visitsHeadline({ now, before, days: 30 }).line;
    expect(visitsHeadline({ now: 3350, before: 2991, days: 30 }).figure).toBe("3,350");
    expect(say(3350, 2991)).toBe("in 30 days, 12% more than the 30 days before");
    expect(say(2700, 2991)).toBe("in 30 days, 10% fewer than the 30 days before");
    expect(say(3000, 2991)).toBe("in 30 days, level with the 30 days before");
    expect(say(30, 10)).toBe("in 30 days");
    expect(changePct(5, 0)).toBeNull();
  });

  it("compares Google clicks with the first week", () => {
    const say = (first, last) => clicksHeadline({ first, last, since: "Oct 7" }).line;
    expect(say(212, 304)).toBe("in the last 7 days, up 43% since Oct 7");
    expect(say(304, 212)).toBe("in the last 7 days, down 30% since Oct 7");
    expect(say(300, 304)).toBe("in the last 7 days, level since Oct 7");
    expect(say(3, 9)).toBe("in the last 7 days");
  });

  it("puts being left out before being named, and a drop before a rank", () => {
    expect(aiAnswersHeadline({ named: 16, leftOut: 23, total: 60 })).toEqual({ figure: "23", line: "of 39 AI answers leave us out", bad: true });
    expect(aiAnswersHeadline({ named: 23, leftOut: 16, total: 60 })).toEqual({ figure: "23", line: "of 39 AI answers name Waves" });
    expect(aiAnswersHeadline({ named: 0, leftOut: 0, total: 60 })).toEqual({ figure: "60", line: "searches, none with an AI answer" });
    expect(rankingsHeadline({ firstPage: 39, total: 60, up: 18, down: 9 })).toEqual({ figure: "39", line: "of 60 searches are on the first page" });
    expect(rankingsHeadline({ firstPage: 39, total: 60, up: 6, down: 9 })).toEqual({ figure: "9", line: "searches moved down this week, 6 moved up", bad: true });
  });
});
