import { describe, expect, it } from "vitest";
import { consultationHeadline, discountsHeadline, newsletterHeadline } from "./salesHeadlines";

describe("sales headlines follow the numbers", () => {
  it("puts a consultation problem before the result", () => {
    const base = { booked: 42, won: 19, open: 8, noShow: 7, topReason: { label: "Price", count: 4, total: 8 } };
    expect(consultationHeadline(base)).toEqual({ figure: 19, line: "of 42 booked became customers, 8 still open" });
    expect(consultationHeadline({ ...base, noShow: 14 })).toEqual({ figure: 14, line: "of 42 booked did not show", bad: true });
    expect(consultationHeadline({ ...base, topReason: { label: "Price", count: 6, total: 8 } })).toEqual({ figure: 6, line: "of 8 lost sales: Price", bad: true });
    expect(consultationHeadline({ ...base, booked: 8, noShow: 4, won: 2, open: 0 })).toEqual({ figure: 2, line: "of 8 booked became customers" });
  });

  it("calls a newsletter best or lowest only when it beats every other send", () => {
    expect(newsletterHeadline([0.38, 0.41, 0.36, 0.48])).toEqual({ figure: "48%", line: "opened the latest newsletter, the best of 4 sends" });
    expect(newsletterHeadline([0.38, 0.41, 0.36, 0.3]).line).toBe("opened the latest newsletter, the lowest of 4 sends");
    expect(newsletterHeadline([0.38, 0.41, 0.36, 0.41]).line).toBe("opened the latest newsletter");
  });

  it("sizes the top discount against the total", () => {
    const rows = (a, b) => [{ name: "Silver", given: a }, { name: "Senior", given: b }];
    expect(discountsHeadline({ rows: rows(4260, 1525), total: 7850 })).toEqual({ figure: "$7,850", line: "given, over half on Silver" });
    expect(discountsHeadline({ rows: rows(400, 350), total: 1000 }).line).toBe("given, most on Silver");
    expect(discountsHeadline({ rows: [], total: 0 })).toEqual({ figure: "$0", line: "given so far" });
  });
});
