import { describe, expect, it } from "vitest";
import { newsletterSlides } from "./newsletter-slides";

const bucket = (start, end, openRate, sends = 4) => ({ start, end, openRate, sends });
const FEED = {
  unit: "month", unfinished: true, subscribers: { active: 1284, pending: 61, unsubscribed: 118 },
  buckets: [bucket("2026-10-01", "2026-10-31", 0.38), bucket("2026-11-01", "2026-11-30", null, 0), bucket("2026-12-01", "2026-12-26", 0.462)],
};
const slides = (feed) => newsletterSlides({ value: { ...FEED, ...feed } });

describe("newsletterSlides", () => {
  it("compares the first and last month with a newsletter, and leaves out one without", () => {
    const [opens] = slides();
    expect([opens.say, opens.unfinished, opens.line.map((p) => [p.name, p.value])]).toEqual(["46% open the newsletter, up from 38%", true, [["Oct", "38% opened, 4 sent"], ["Dec so far", "46% opened, 4 sent"]]]);
    expect(slides({ buckets: FEED.buckets.slice(0, 2) })[0]).toMatchObject({ say: "38% open the newsletter", unfinished: false });
    expect(slides({ buckets: [FEED.buckets[1]] })[0]).toEqual({ name: "Opens", say: "No newsletter to judge yet" });
  });

  it("counts the active ones, and names people in no known state as other", () => {
    expect(slides()[1].say).toBe("88% of subscribers are active, 1,284 of 1,463");
    expect(slides({ subscribers: { active: 1, pending: 2 } })[1].say).toBe("1 active subscriber"); // too few for a share
    expect(slides()[1].rows.map((r) => r.label)).toEqual(["Active", "Pending", "Unsubscribed"]);
    expect(slides({ subscribers: { active: 1, waitlist: 3, bounced: 2 } })[1].rows.at(-1)).toMatchObject({ label: "Other", amount: 5 });
    expect(slides({ subscribers: {} })[1].say).toBe("No active subscribers yet");
  });

  it("says so when it cannot be read", () => {
    expect(newsletterSlides({ error: new Error("x") }).map((s) => s.state)).toEqual(["unavailable", "unavailable"]);
  });
});
