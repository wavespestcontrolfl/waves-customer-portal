import { describe, expect, it } from "vitest";
import { referralSlides } from "./referral-slides";

const FEED = {
  unit: "month", unfinished: true,
  buckets: [{ start: "2026-11-01", end: "2026-11-30", referrals: 4 }, { start: "2026-12-01", end: "2026-12-26", referrals: 9 }],
  steps: { opened: 8, referred: 13, customers: 7 },
  promoters: [{ id: 1, name: "Sample A", customers: 4 }, { id: 2, name: "Sample B", customers: 2 }],
};
const slides = (feed) => referralSlides({ value: { ...FEED, ...feed } });

describe("referralSlides", () => {
  it("counts the referrals made over time", () => {
    expect(slides()[0].say).toBe("9 referrals in December, the most of these 2 months");
    expect(slides()[0].line.map((p) => [p.name, p.value])).toEqual([["Nov", "4 referrals"], ["Dec so far", "9 referrals"]]);
  });

  it("takes the customers as a share of the referrals, never of the link opens", () => {
    expect(slides()[1].say).toBe("54% of referrals become customers");
    expect(slides({ steps: { opened: 8, referred: 13, customers: 6 } })[1].say).toBe("46% of referrals become customers");
    expect(slides({ steps: { opened: 8, referred: 40, customers: 21 } })[1].say).toBe("Half of referrals become customers");
    expect(slides()[1].rows.map((r) => r.value)).toEqual(["8", "13", "7 (54%)"]);
    expect(slides({ steps: { opened: 5, referred: 0, customers: 0 } })[1]).toMatchObject({ say: "No referrals yet", rows: [{ value: "5" }, { value: "0" }, { value: "0" }] });
    expect(slides({ steps: { opened: 0, referred: 0, customers: 0 } })[1].rows).toBeUndefined();
  });

  it("names a promoter only when one is ahead", () => {
    expect(slides()[2].say).toBe("Sample A sent the most customers");
    expect(slides({ promoters: FEED.promoters.map((p) => ({ ...p, customers: 2 })) })[2].say).toBe("No one promoter is ahead");
    expect(slides({ promoters: [] })[2].say).toBe("No referral has become a customer yet");
  });

  it("says so when it cannot be read", () => {
    expect(referralSlides({ error: new Error("x") }).map((s) => s.state)).toEqual(Array(3).fill("unavailable"));
  });
});
