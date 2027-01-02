import { expect, it } from "vitest";
import { businessSlides } from "./business-slides";

const month = (n, stops, hours, year = 2027) => ({ start: `${year}-${n}-01`, end: `${year}-${n}-28`, stops, hours });
const slide = (feed, name) => businessSlides({ value: { unit: "month", office: [], owner: { owner: 0, other: 0 }, buckets: [], ...feed } }).find((s) => s.name === name);
const saved = (n, perStop, ownerTime = true) => ({ month: `2026-${n}-01`, stops: 80, perStop, ownerTime });

it("compares the months saved, and says which hold the owner's own time", () => {
  const card = slide({ office: [saved("09", null), saved("10", 15.2, false), saved("11", 11)] }, "Office cost");
  expect(card).toMatchObject({ say: "Each stop takes $11 of office costs", note: "Your own office time is counted in some of these months only." });
  expect(card.line).toHaveLength(2);
  // Up or down only when both months count the owner's time, or neither does.
  for (const own of [true, false]) {
    expect(slide({ office: [saved("10", 15.2, own), saved("11", 11, own)] }, "Office cost").say).toBe("Each stop takes $11 of office costs, down from $15");
  }
  expect(slide({}, "Office cost")).toBeUndefined();
});

it("splits the stops, and never guesses when the owner cannot be told apart", () => {
  expect(slide({ owner: { owner: 12, other: 88 } }, "Without you")).toMatchObject({ say: "88% of stops are done without you", whole: 100 });
  expect(slide({ owner: { reason: "no phone" } }, "Without you")).toBeUndefined();
  expect(slide({}, "Without you")).toBeUndefined();
});

it("compares months with enough stops, and leaves out those with no hours", () => {
  const buckets = [month("01", 0, 0), month("02", 30, 20), month("03", 36, 20), month("04", 3, 1)];
  const card = slide({ buckets }, "Stops an hour");
  expect(card.say).toBe("Routes fit 1.8 stops an hour, up from 1.5");
  expect(card.line).toHaveLength(3);
  expect(slide({ buckets: [month("04", 3, 1)] }, "Stops an hour").say).toBe("Routes fit 3.0 stops an hour");
});

it("never compares a month still running, or one from before the minutes of a visit changed", () => {
  const running = slide({ unfinished: true, buckets: [month("02", 30, 20), month("03", 36, 20), month("04", 50, 20)] }, "Stops an hour");
  expect(running).toMatchObject({ say: "Routes fit 1.8 stops an hour, up from 1.5", unfinished: true });
  const old = [month("10", 90, 60, 2026), month("11", 80, 60, 2026)];
  const before = slide({ buckets: old }, "Stops an hour"); // an average of them all, and no line
  expect(before.say).toBe("Routes fit 1.4 stops an hour");
  expect(before.line).toBeUndefined();
  expect(before.rows[0].value).toBe("1.4");
  const mixed = slide({ unfinished: true, buckets: [...old, month("01", 36, 20)] }, "Stops an hour");
  expect(mixed.say).toBe("Routes fit 1.8 stops an hour"); // the new minutes alone, once there are any
  expect(mixed).toMatchObject({ note: "36 stops in 20h", rows: [{ value: "1.8" }] });
});

it("waits with three cards, and leaves a failed read to the tab's own red line", () => {
  expect(businessSlides({}).map((s) => s.say)).toEqual(["Loading", "Loading", "Loading"]);
  expect(businessSlides({ error: new Error("down") })).toEqual([]);
});
