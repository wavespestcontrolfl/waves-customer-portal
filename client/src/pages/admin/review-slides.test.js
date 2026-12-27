import { describe, expect, it, vi } from "vitest";
import { reviewSlides } from "./review-slides";

const bucket = (start, end, reviews) => ({ start, end, reviews });
const FEED = {
  unit: "month", unfinished: true,
  buckets: [bucket("2026-10-01", "2026-10-31", 9), bucket("2026-11-01", "2026-11-30", 14), bucket("2026-12-01", "2026-12-26", 6)],
  steps: { sent: 80, opened: 40, rated: 30, reviewed: 24 },
  offices: [{ id: "sarasota", name: "Sarasota", reviews: 8 }, { id: "bradenton", name: "Lakewood Ranch", reviews: 21 }],
  texts: [{ key: null, sent: 50, reviewed: 10 }, { key: "day0_ask_tech_voice", sent: 26, reviewed: 13 }, { key: "day3_reminder", sent: 4, reviewed: 4 }],
};
const slides = (feed, onOffice = () => {}) => reviewSlides(onOffice)({ value: { ...FEED, ...feed } });

describe("reviewSlides", () => {
  it("names the month with the most reviews, and the last month when it is the best", () => {
    expect(slides()[0].say).toBe("November brought the most new reviews, 14 of 29");
    const [early, , last] = FEED.buckets;
    expect(slides({ buckets: [early, { ...last, reviews: 12 }] })[0].say).toBe("December brought the most new reviews, 12 of 21");
    expect(slides({ buckets: [early, { ...last, reviews: 9 }] })[0].say).toBe("18 new reviews");
    expect(slides({ unit: "week", buckets: [bucket("2026-12-07", "2026-12-13", 3), bucket("2026-12-14", "2026-12-20", 1)] })[0].say).toBe("The week of Dec 7 brought the most new reviews, 3 of 4");
    expect(slides({ buckets: [{ ...early, reviews: 0 }] })[0]).toEqual({ name: "Reviews", say: "No new reviews yet" });
  });

  it("does not name a longer first week that leads only on its extra days", () => {
    const weeks = (first) => [bucket("2026-11-27", "2026-12-05", first), bucket("2026-12-06", "2026-12-12", 7), bucket("2026-12-13", "2026-12-19", 6)];
    expect(slides({ unit: "week", buckets: weeks(9) })[0].say).toBe("22 new reviews");
    expect(slides({ unit: "week", buckets: weeks(12) })[0].say).toBe("The week of Nov 27 brought the most new reviews, 12 of 25");
  });

  it("draws each text's share out of 100", () => {
    expect(slides().find((s) => s.name === "Texts").whole).toBe(100);
  });

  it("shows each step as a share of what was sent", () => {
    expect(slides()[1].say).toBe("30% of asks go to Google");
    expect(slides()[1].rows.map((r) => r.value)).toEqual(["80", "40 (50%)", "30 (38%)", "24 (30%)"]);
    expect(slides({ steps: { sent: 0, opened: 0, rated: 0, reviewed: 0 } })[1].rows).toBeUndefined();
  });

  it("puts the office with the most reviews first, and a tap opens that office", () => {
    const onOffice = vi.fn();
    const offices = slides({}, onOffice)[2];
    expect([offices.say, offices.rows.map((r) => r.label)]).toEqual(["Lakewood Ranch gets the most reviews", ["Lakewood Ranch", "Sarasota"]]);
    offices.rows[1].onPick();
    expect(onOffice).toHaveBeenCalledWith("sarasota");
    expect(slides({ offices: FEED.offices.map((o) => ({ ...o, reviews: 5 })) })[2].say).toBe("No one office is ahead");
    expect(slides({ offices: FEED.offices.map((o) => ({ ...o, reviews: 0 })) })[2].say).toBe("No new reviews yet");
  });

  it("compares every text with enough asks before it shows five", () => {
    const five = [60, 70, 80, 90, 100].map((sent, i) => ({ key: `text_${i}`, sent, reviewed: sent * (i + 1) / 10 }));
    const texts = slides({ texts: [...five, { key: "winner", sent: 50, reviewed: 50 }] })[3];
    expect(texts.say).toBe("Winner works best");
    expect(texts.rows.map((r) => r.label)).toEqual(["Winner", "Text 4", "Text 3", "Text 2", "Text 1"]);
  });

  it("names the best text only from enough asks, in readable words", () => {
    const texts = slides()[3];
    expect(texts.say).toBe("Day 0 ask from the technician works best");
    expect(texts.rows.map((r) => [r.label, r.value])).toEqual([["Day 0 ask from the technician", "50% of 26"], ["Standard", "20% of 50"], ["Day 3 reminder", "100% of 4"]]);
    expect(slides({ texts: [FEED.texts[2]] })[3].say).toBe("Too few asks to name the best text");
    expect(slides({ texts: [{ key: "a", sent: 20, reviewed: 5 }, { key: "b", sent: 20, reviewed: 5 }] })[3].say).toBe("No one text stands out");
  });

  it("says so when it is not read yet, or cannot be", () => {
    expect(reviewSlides(() => {})({}).map((s) => s.state)).toEqual(Array(4).fill("loading"));
    expect(reviewSlides(() => {})({ error: new Error("x") }).map((s) => s.state)).toEqual(Array(4).fill("unavailable"));
  });
});
