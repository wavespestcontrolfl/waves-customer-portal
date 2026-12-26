import { describe, expect, it } from "vitest";
import { routeFillSlides } from "./route-fill-slides";

const POOL = { sharedPool: true, openStops: 29, bookedStops: 83, staffedCapacity: 112 };
const SPEND = { monthSpend: 2790, capDollars: 4500, byPlatform: { google_ads: 1940, google_lsa: 850, facebook: 0 } };

describe("routeFillSlides", () => {
  it("draws the open stops and the spend on the scale of what there is room for", () => {
    const [openings, spend] = routeFillSlides({ capacityPool: POOL, portfolio: SPEND });
    expect(openings).toMatchObject({ say: "29 stops are open in the next 14 days", whole: 112 });
    expect(spend).toMatchObject({ say: "Ads used 62% of this month's $4,500 cap", whole: 4500, tone: undefined });
    expect(spend.rows.map((r) => [r.label, r.value])).toEqual([["Google Ads", "$1,940"], ["Google LSA", "$850"]]);
  });

  it("says at least while a platform is late, and turns red at the cap", () => {
    expect(routeFillSlides({ portfolio: { ...SPEND, isFloor: true } })[0].say).toBe("Ads used at least 62% of this month's $4,500 cap");
    expect(routeFillSlides({ portfolio: { ...SPEND, monthSpend: 4600, tripped: true } })[0]).toMatchObject({ tone: "bad", say: "Ads used 102% of this month's $4,500 cap" });
  });

  it("never draws spend that could not be read as zero, and leaves openings out when each line has its own crews", () => {
    const slides = routeFillSlides({ capacityPool: { sharedPool: false }, portfolio: { status: "unavailable", monthSpend: null, error: "down" } });
    expect(slides).toHaveLength(1);
    expect(slides[0]).toMatchObject({ name: "Spend", state: "unavailable" });
  });
});
