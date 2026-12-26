import { describe, expect, it } from "vitest";
import { forecastSlides } from "./forecast-slides";

const week = (week_start, end_booked, end_expected, money_out = {}) => ({ week_start, end_booked, end_expected, end_booked_with_hire: end_booked - 500, end_expected_with_hire: end_expected - 500, money_out });
const low = (usd) => ({ usd, week_start: "2027-01-02" });
const FORECAST = {
  opening: { bank_usd: 10000, partial: false }, expected_available: true,
  weeks: [week("2026-12-26", 9000, 9500, { payroll: 600, taxes: 0, hire: 500 }), week("2027-01-02", 7000, 8000, { payroll: 0, products_fuel: 400, hire: 500 })],
  lowest: { booked: low(7000), expected: low(8000), booked_with_hire: low(6500), expected_with_hire: low(7500) },
};
const cards = (over, options = {}) => forecastSlides({ ...FORECAST, ...over }, { floorCents: null, hasHire: false, ...options });

describe("forecastSlides", () => {
  it("leads with the lowest week, against the floor when one is set", () => {
    expect(cards()[0]).toMatchObject({ say: "Cash dips to $8,000 the week of Jan 2" });
    expect(cards()[0].tone).toBeUndefined();
    expect(cards({}, { floorCents: 700000 })[0].tone).toBeUndefined();
    expect(cards({}, { floorCents: 900000 })[0]).toMatchObject({ tone: "bad", say: "Cash drops $1,000 under your floor the week of Jan 2" });
    expect(cards({ lowest: { expected: low(-250) } })[0]).toMatchObject({ tone: "bad", say: "Cash is $250 short the week of Jan 2" });
    expect(cards({ lowest: { expected: low(10400) } })[0].say).toBe("Cash stays above the $10,000 you have today");
  });

  it("draws expected work against booked only, booked alone without last year's months, and a hire on the same base", () => {
    const drawn = (slide) => [slide.legend.map(([words]) => words), slide.line[1].amount, slide.line[1].soft, slide.line[1].value];
    expect(drawn(cards()[0])).toEqual([["With new work", "Booked only"], 8000, 7000, "$8,000, $7,000 booked only"]);
    expect(drawn(cards({ expected_available: false })[0])).toEqual([["Booked only"], 7000, undefined, "$7,000"]);
    expect(drawn(cards({}, { hasHire: true })[0])).toEqual([["With new work", "With the hire"], 8000, 7500, "$8,000, $7,500 with the hire"]);
    expect(cards({}, { hasHire: true, floorCents: 780000 })[0].say).toBe("Cash drops $300 under your floor the week of Jan 2 with the hire");
  });

  it("does not draw a bank balance it could not read, and says when an account is missing", () => {
    expect(cards({ opening: { bank_usd: null } })[0]).toEqual({ name: "Cash", say: "Bank balance unavailable" });
    expect(cards({ opening: { bank_usd: 10000, partial: true } })[0].note).toBe("Some accounts are missing");
  });

  it("adds up what goes out, without the planned hire", () => {
    const slide = cards()[1];
    expect(slide.say).toBe("Payroll takes 60% of the money going out");
    expect(slide.rows.map((r) => [r.label, r.value])).toEqual([["Payroll", "$600"], ["Products and fuel", "$400"]]);
    expect(cards({ weeks: [week("2026-12-26", 1, 1, { hire: 500 })] })[1]).toEqual({ name: "Going out", say: "Nothing going out yet" });
  });
});
