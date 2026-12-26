import { describe, expect, it } from "vitest";
import { bankingSlides } from "./banking-slides";

const bucket = (start, end, into, out) => ({ start, end, in: into, out });
const FEED = {
  unit: "month", unfinished: true, buckets: [bucket("2026-11-01", "2026-11-30", 38900.4, 28800), bucket("2026-12-01", "2026-12-25", 29700, 22900)],
  categories: [
    { name: "Payroll", total: 20000 }, { name: "Supplies", total: 10000 }, { name: "Vehicle Expenses", total: 6000 }, { name: "Insurance", total: 5000 },
    { name: "Software & Technology", total: 4000 }, { name: "Contract Labor", total: 3000 }, { name: "Office Expenses", total: 700 }, { name: null, total: 300 },
  ],
  stripeFees: 1000,
};
const slidesOf = (feed) => Object.fromEntries(bankingSlides({ value: { ...FEED, ...feed } }).map((slide) => [slide.name, slide]));
const lines = (slide) => slide.rows.map((r) => [r.label, r.value]);

describe("bankingSlides", () => {
  it("says how much more came in than went out, and both for a tapped month", () => {
    const { "In and out": slide } = slidesOf();
    expect([slide.say, slide.unfinished, slide.legend.map(([words]) => words)]).toEqual(["$16,900 more came in than went out", true, ["In", "Out"]]);
    expect(slide.line.map((p) => [p.name, p.value])).toEqual([["Nov", "$38,900 in, $28,800 out"], ["Dec so far", "$29,700 in, $22,900 out"]]);
    expect(slidesOf({ buckets: [bucket("2026-12-01", "2026-12-07", 100, 350)] })["In and out"].say).toBe("$250 more went out than came in");
    expect(slidesOf({ buckets: [bucket("2026-12-01", "2026-12-07", 0, 0)] })["In and out"].say).toBe("No money in or out yet");
  });

  it("lists the biggest categories, Stripe fees on their own line, and the rest last, adding up to everything spent", () => {
    const { Spending: slide } = slidesOf();
    expect(slide.say).toBe("Payroll takes 40% of what you spend");
    expect(lines(slide)).toEqual([
      ["Payroll", "$20,000 (40%)"], ["Supplies", "$10,000 (20%)"], ["Vehicle Expenses", "$6,000 (12%)"], ["Insurance", "$5,000 (10%)"], ["Software & Technology", "$4,000 (8%)"],
      ["Contract Labor", "$3,000 (6%)"], ["Stripe fees", "$1,000 (2%)"], ["No category yet", "$300 (1%)"], ["Everything else", "$700 (1%)"],
    ]);
  });

  it("does not name a top category when more of the spending has none", () => {
    const { Spending: slide } = slidesOf({ categories: [{ name: null, total: 700 }, { name: "Supplies", total: 200 }], stripeFees: 100 });
    expect(slide.say).toBe("70% of spending has no category yet");
    expect(slidesOf({ categories: [], stripeFees: 0 }).Spending).toMatchObject({ say: "Nothing spent yet" });
    expect(slidesOf({ categories: [{ name: "Supplies", total: 90 }], stripeFees: 10 }).Spending.say).toBe("Supplies take 90% of what you spend");
  });

  it("says so when it is not read yet, or cannot be", () => {
    expect(bankingSlides({}).map((s) => s.state)).toEqual(["loading", "loading"]);
    expect(bankingSlides({ error: new Error("x") }).map((s) => s.state)).toEqual(["unavailable", "unavailable"]);
  });
});
