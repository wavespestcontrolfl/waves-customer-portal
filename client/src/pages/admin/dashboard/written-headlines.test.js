import { describe, expect, it } from "vitest";
import { buildMoneyCards } from "./money-cards";
import { withWritten } from "./written-headlines";

const months = [{ month: "2026-10-01", total: 5000 }, { month: "2026-11-01", total: 9000 }];
const chartHeadlines = { headlines: {
  "revenue.Year": { say: "November brought in the most, $9,000", feed: "revenueByMonth", basis: { months: JSON.stringify(months) } },
  "services.Month": { say: "Work is up", feed: "revenueByService", basis: { months: "null" } },
} };
const yearOf = (feeds) => withWritten(buildMoneyCards(feeds), feeds).find((card) => card.id === "revenue").slides.find((slide) => slide.name === "Year").say;

describe("withWritten", () => {
  it("uses the morning's headline while the chart shows the numbers it was written from", () => {
    expect(yearOf({ revenueByMonth: { months }, chartHeadlines })).toBe("November brought in the most, $9,000");
  });
  it("goes back to the fixed rule as soon as a number moves", () => {
    expect(yearOf({ revenueByMonth: { months: [months[0], { ...months[1], total: 9001 }] }, chartHeadlines })).toBe("November was your best month");
  });
  it("goes back to the fixed rule when nothing was written", () => {
    expect(yearOf({ revenueByMonth: { months } })).toBe("November was your best month");
  });
  it("leaves a chart with nothing to draw as it is", () => {
    const [services] = withWritten(buildMoneyCards({ chartHeadlines }), { chartHeadlines }).filter((card) => card.id === "services");
    expect(services.slides[0].say).not.toBe("Work is up");
  });
});
