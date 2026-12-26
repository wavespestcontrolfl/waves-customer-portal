import { describe, expect, it } from "vitest";
import { blogSlides } from "./blog-slides";

const FEED = {
  unit: "month", unfinished: true,
  buckets: [{ start: "2026-11-01", end: "2026-11-30", clicks: 1200 }, { start: "2026-12-01", end: "2026-12-26", clicks: 800 }],
  after: { posts: 41, improved: 18, neutral: 12, regressed: 4 },
  posts: [{ url: "a", title: "Sample post A", clicks: 500 }, { url: "b", title: "Sample post B", clicks: 140 }],
};
const slides = (feed) => blogSlides({ value: { ...FEED, ...feed } });

describe("blogSlides", () => {
  it("adds up the clicks and names the best month", () => {
    expect(slides()[0].say).toBe("November brought the most clicks, 1,200 of 2,000");
  });

  // The stored verdict weighs position and clicks together: a page can earn "improved" on clicks while its position fell.
  it("puts every post in one of the four rows, and never says one moved up on Google", () => {
    expect(slides()[1].say).toBe("18 of 41 posts improved");
    expect(slides()[1].rows.map((r) => [r.label, r.amount])).toEqual([["Improved", 18], ["No change", 12], ["Worse", 4], ["Not enough data", 7]]);
    expect(slides({ after: { posts: 0 } })[1]).toEqual({ name: "After publishing", say: "No posts measured yet" });
  });

  it("gives the top post as a share of all the clicks", () => {
    expect(slides()[2].say).toBe("The top post brings 25% of clicks");
    expect(slides({ posts: [] })[2].say).toBe("No clicks from Google yet");
  });

  it("says so when it cannot be read", () => {
    expect(blogSlides({ error: new Error("x") }).map((s) => s.state)).toEqual(Array(3).fill("unavailable"));
  });
});
