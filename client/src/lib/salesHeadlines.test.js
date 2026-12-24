import { describe, expect, it } from "vitest";
import { consultationTitle, discountsTitle, newsletterTitle } from "./salesHeadlines";

describe("chart titles follow the numbers", () => {
  it("puts a consultation problem before the result", () => {
    const base = { booked: 42, won: 19, open: 8, noShow: 7, topReason: { label: "Price", count: 4, total: 8 } };
    expect(consultationTitle(base)).toBe("19 of 42 booked consultations became customers, and 8 are still open");
    expect(consultationTitle({ ...base, noShow: 14 })).toBe("14 of 42 booked consultations were no-shows");
    expect(consultationTitle({ ...base, topReason: { label: "Price", count: 6, total: 8 } })).toBe("Price is behind 6 of the 8 sales we lost");
    expect(consultationTitle({ ...base, booked: 8, noShow: 4, won: 2, open: 0 })).toBe("2 of 8 booked consultations became customers");
  });

  it("calls a newsletter best or lowest only when it beats every other send", () => {
    expect(newsletterTitle([0.38, 0.41, 0.36, 0.48])).toBe("The latest newsletter had the best open rate in 4 sends");
    expect(newsletterTitle([0.38, 0.41, 0.36, 0.3])).toBe("The latest newsletter had the lowest open rate in 4 sends");
    expect(newsletterTitle([0.38, 0.41, 0.36, 0.41])).toBe("41% of people opened the latest newsletter");
  });

  it("sizes the top discount against the total", () => {
    const rows = (a, b) => [{ name: "Silver", given: a }, { name: "Senior", given: b }];
    expect(discountsTitle({ rows: rows(4260, 1525), total: 7850 })).toBe("Silver is over half of the $7,850 we gave away");
    expect(discountsTitle({ rows: rows(400, 350), total: 1000 })).toBe("We gave away $1,000 in discounts, most through Silver");
    expect(discountsTitle({ rows: [], total: 0 })).toBe("No discounts given yet");
  });
});
