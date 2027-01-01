import { describe, expect, it } from "vitest";
import { invoiceSlides } from "./invoice-slides";

const bucket = (start, end, days, paid) => ({ start, end, days, paid });
const AGING = { current: 6820, days_30: 3150, days_60: 1480, days_90: 620, over_90: 1240 };
const FEED = { unit: "month", unfinished: true, aging: AGING, buckets: [bucket("2026-10-01", "2026-10-31", 11.2, 30), bucket("2026-11-01", "2026-11-30", null, 0), bucket("2026-12-01", "2026-12-26", 6.4, 12)] };
const slidesOf = (feed) => invoiceSlides({ value: { ...FEED, ...feed } });

describe("invoiceSlides", () => {
  it("turns red only for money more than 90 days late", () => {
    const [slide] = slidesOf();
    expect([slide.tone, slide.say]).toEqual(["bad", "$1,240 is more than 90 days late"]);
    expect(slide.rows.map((r) => [r.label, r.value])).toEqual([["Not due yet", "$6,820"], ["1–30 days", "$3,150"], ["31–60 days", "$1,480"], ["61–90 days", "$620"], ["Over 90 days", "$1,240"]]);
    const late = (aging) => slidesOf({ aging: { current: 0, days_30: 0, days_60: 0, days_90: 0, over_90: 0, ...aging } })[0];
    expect(late({ days_30: 80, current: 10 })).toMatchObject({ say: "$80 is late" });
    expect(late({ days_30: 80 }).tone).toBeUndefined();
    expect(late({ current: 10 }).say).toBe("Nothing is late");
    expect(late({})).toEqual({ name: "Late", say: "Nobody owes you anything" });
  });

  it("compares the first and last month with enough invoices, and leaves out a month with none", () => {
    const [, slide] = slidesOf();
    expect([slide.say, slide.unfinished, slide.line.map((p) => [p.name, p.value])]).toEqual(["Invoices take 6 days to get paid, down from 11", true, [["Oct", "11 days, 30 paid"], ["Dec so far", "6 days, 12 paid"]]]);
    const said = (...buckets) => slidesOf({ buckets })[1].say;
    expect(said(bucket("2026-11-01", "2026-11-30", 2, 1), bucket("2026-12-01", "2026-12-26", 8, 2))).toBe("Invoices take 6 days to get paid");
    expect(said(bucket("2026-11-01", "2026-11-30", 0.2, 20), bucket("2026-12-01", "2026-12-26", 1.1, 20))).toBe("Invoices take 1 day to get paid, up from 0");
    expect(said(bucket("2026-12-01", "2026-12-26", 0.2, 20))).toBe("Invoices take under a day to get paid");
    expect(said(bucket("2026-12-01", "2026-12-26", null, 0))).toBe("No sent invoices were paid in this time");
  });

  it("says so when it is not read yet, or cannot be", () => {
    expect(invoiceSlides({}).map((s) => s.state)).toEqual(["loading", "loading"]);
    expect(invoiceSlides({ error: new Error("x") }).map((s) => s.state)).toEqual(["unavailable", "unavailable"]);
  });
});
