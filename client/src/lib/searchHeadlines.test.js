import { describe, expect, it } from "vitest";
import { changePct } from "./chartHeadlines";
import { aiAnswersTitle, clicksTitle, rankingsTitle, visitsTitle } from "./searchHeadlines";

describe("chart titles follow the numbers", () => {
  it("says up, down, steady or nothing for visits", () => {
    const say = (now, before) => visitsTitle({ now, before, days: 30 });
    expect(say(3350, 2991)).toBe("The website had 12% more visits than the 30 days before");
    expect(say(2700, 2991)).toBe("The website had 10% fewer visits than the 30 days before");
    expect(say(3000, 2991)).toBe("Website visits held steady over the last 30 days");
    expect(say(30, 10)).toBe("Website visits, last 30 days");
    expect(changePct(5, 0)).toBeNull();
  });

  it("compares Google clicks with the first week", () => {
    expect(clicksTitle({ first: 212, last: 304, since: "Oct 7" })).toBe("Weekly clicks from Google are up 43% since Oct 7");
    expect(clicksTitle({ first: 304, last: 212, since: "Oct 7" })).toBe("Weekly clicks from Google are down 30% since Oct 7");
    expect(clicksTitle({ first: 3, last: 9, since: "Oct 7" })).toBe("Weekly clicks from Google since Oct 7");
  });

  it("names what Google does with us", () => {
    expect(aiAnswersTitle({ named: 16, leftOut: 23, total: 60 })).toBe("Google’s AI leaves us out of 23 searches we track");
    expect(aiAnswersTitle({ named: 23, leftOut: 16, total: 60 })).toBe("Google’s AI names Waves in 23 of 39 answers");
    expect(aiAnswersTitle({ named: 0, leftOut: 0, total: 60 })).toBe("Google shows no AI answer for the 60 searches we track");
    expect(rankingsTitle({ firstPage: 39, total: 60, up: 18, down: 9 })).toBe("We are on Google’s first page for 39 of 60 searches");
    expect(rankingsTitle({ firstPage: 39, total: 60, up: 6, down: 9 })).toBe("More searches moved down than up on Google this week, 9 against 6");
  });
});
