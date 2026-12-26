import { describe, expect, it } from "vitest";
import { taxSlides } from "./tax-slides";

const part = (revenue, jobs, office, wear) => ({ revenue, jobs, office, wear, profit: revenue - jobs - office - wear, wearComplete: true });
const month = (n, figures) => ({ start: `2026-${n}-01`, end: `2026-${n}-30`, ...figures });
const slide = (value, name) => taxSlides({ value: { unit: "month", buckets: [], total: part(0, 0, 0, 0), ...value } }).find((s) => s.name === name);

describe("where each dollar goes", () => {
  it("says what is kept, on one scale", () => {
    const card = slide({ total: part(1000, 500, 270, 20) }, "Profit");
    expect(card).toMatchObject({ say: "You keep 21 cents of every dollar", whole: 1000, note: null });
    expect(card.rows.map((r) => [r.label, r.amount])).toEqual([["Money in", 1000], ["Job costs", 500], ["Running the office", 270], ["Wear on equipment", 20], ["Profit", 210]]);
  });

  it("a loss is said as a loss, in red, never as cents kept", () => {
    const card = slide({ total: part(1000, 900, 400, 0) }, "Profit");
    expect(card).toMatchObject({ say: "You lost $300", tone: "bad", whole: 1000 });
    expect(card.rows.at(-1)).toMatchObject({ label: "Loss", amount: 300 });
    expect(slide({ total: part(0, 0, 400, 0) }, "Profit")).toMatchObject({ say: "You lost $400", whole: 400 });
  });

  it("breaking even, no money at all and unfinished equipment wear each say so", () => {
    expect(slide({ total: part(500, 500, 0, 0) }, "Profit").say).toBe("You broke even");
    expect(slide({}, "Profit")).toEqual({ name: "Profit", say: "No money in or out yet" });
    expect(slide({ total: { ...part(1000, 100, 0, 0), wearComplete: false } }, "Profit").note).toMatch(/not counted yet/);
  });
});

describe("profit over time", () => {
  const months = [month("06", part(0, 0, 0, 0)), month("07", part(1000, 400, 0, 0)), month("08", part(5000, 1000, 0, 0)), month("09", part(100, 0, 0, 0))];

  it("compares the months that ended and starts with the first with money in it", () => {
    const card = slide({ unfinished: true, buckets: months }, "Profit over time");
    expect(card.say).toBe("Profit is up $3,400 since July");
    expect(card.line).toHaveLength(3);
  });

  it("a last month at a loss leads, and its point is red", () => {
    const card = slide({ buckets: [months[1], month("08", part(0, 0, 50, 0))] }, "Profit over time");
    expect(card).toMatchObject({ say: "You lost $50 in August", tone: "bad" });
    expect(card.line.at(-1)).toMatchObject({ amount: -50, value: "$50 lost", tone: "bad" });
    expect(slide({ buckets: [months[0]] }, "Profit over time").line).toBeUndefined();
  });
});
