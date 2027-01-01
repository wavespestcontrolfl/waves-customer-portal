import { describe, expect, it } from "vitest";
import { changePct } from "./chartHeadlines";
import { aiAnswersHeadline, clicksHeadline, linksHeadline, rankingsHeadline, visitsHeadline } from "./searchHeadlines";

describe("search headlines follow the numbers", () => {
  it("says up, down, steady or just the count for visits", () => {
    const words = (now, before) => visitsHeadline({ now, before, days: 30 });
    expect(words(3350, 2991)).toEqual({ say: "Website visits are up 12%", sub: "3,350 in 30 days vs the 30 days before" });
    expect(words(2700, 2991).say).toBe("Website visits are down 10%");
    expect(words(3000, 2991).say).toBe("Website visits held steady");
    expect(words(30, 10)).toEqual({ say: "Website visits", sub: "Last 30 days and the 30 days before" });
    expect(changePct(5, 0)).toBeNull();
  });

  it("compares Google clicks with the first week", () => {
    const words = (first, last) => clicksHeadline({ first, last, since: "Oct 7" });
    expect(words(212, 304)).toEqual({ say: "Google clicks are up 43%", sub: "Clicks by week since Oct 7, latest 304" });
    expect(words(304, 212).say).toBe("Google clicks are down 30%");
    expect(words(300, 304).say).toBe("Google clicks held steady");
    expect(words(3, 9)).toEqual({ say: "Google clicks", sub: "Clicks by week since Oct 7, latest 9" });
  });

  it("compares links with the first count, and gives both counts when there are too few for a percent", () => {
    const words = (first, last) => linksHeadline({ first, last, since: "Oct 7" }).say;
    expect(linksHeadline({ first: 200, last: 150, since: "Oct 7" })).toEqual({ say: "Links are down 25%", sub: "Links to our site since Oct 7" });
    expect(words(200, 204)).toBe("Links held steady");
    expect(words(12, 15)).toBe("Links went from 12 to 15");
    expect(words(12, 12)).toBe("Links held at 12");
  });

  it("puts being left out before being named, and a drop before a rank", () => {
    expect(aiAnswersHeadline({ named: 16, leftOut: 23 })).toEqual({ say: "Most AI answers leave us out", sub: "AI answers in Google, 23 of the 39 we read", bad: true });
    expect(aiAnswersHeadline({ named: 23, leftOut: 16 })).toEqual({ say: "Most AI answers name Waves", sub: "AI answers in Google, 23 of the 39 we read" });
    expect(aiAnswersHeadline({ named: 8, leftOut: 8 }).say).toBe("Half of AI answers name Waves");
    expect(aiAnswersHeadline({ named: 0, leftOut: 1 })).toEqual({ say: "1 of 1 AI answers leave us out", sub: "AI answers in Google", bad: true });
    expect(aiAnswersHeadline({ named: 3, leftOut: 1 }).say).toBe("3 of 4 AI answers name Waves");
    // With no answer's sources read, how many searches show an answer is the one known fact.
    expect(aiAnswersHeadline({ named: 0, leftOut: 0, shown: 12, checked: 18 })).toEqual({ say: "12 of 18 searches show an AI answer", sub: "AI answers in Google" });
    expect(rankingsHeadline({ firstPage: 39, total: 60, up: 18, down: 9 })).toEqual({ say: "39 of 60 searches are on page one", sub: "Google rankings by search" });
    expect(rankingsHeadline({ firstPage: 39, total: 60, up: 6, down: 9 })).toEqual({ say: "More searches fell than rose", sub: "Google rankings, 9 down and 6 up this week", bad: true });
  });
});
