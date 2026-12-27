import { expect, it } from "vitest";
import { businessSlides } from "./business-slides";

const month = (n, stops, hours) => ({ start: `2026-${n}-01`, end: `2026-${n}-28`, stops, hours });
const slide = (feed, name) => businessSlides({ value: { unit: "month", office: [], owner: { owner: 0, other: 0 }, buckets: [], ...feed } }).find((s) => s.name === name);
const saved = (n, perStop, ownerTime = true) => ({ month: `2026-${n}-01`, stops: 80, perStop, ownerTime });

it("compares the months saved, and says which hold the owner's own time", () => {
  const card = slide({ office: [saved("09", null), saved("10", 15.2, false), saved("11", 11)] }, "Office cost");
  expect(card).toMatchObject({ say: "Each stop takes $11 of office costs, down from $15", note: "Your own office time is counted in some of these months only." });
  expect(card.line).toHaveLength(2);
  expect(slide({}, "Office cost")).toBeUndefined();
});

it("splits the stops, and never guesses when the owner cannot be told apart", () => {
  expect(slide({ owner: { owner: 12, other: 88 } }, "Without you")).toMatchObject({ say: "88% of stops are done without you", whole: 100 });
  expect(slide({ owner: { reason: "no phone" } }, "Without you")).toBeUndefined();
  expect(slide({}, "Without you")).toBeUndefined();
});

it("compares months with enough stops, and leaves out those with no hours", () => {
  const buckets = [month("08", 0, 0), month("09", 30, 20), month("10", 36, 20), month("11", 3, 1)];
  const card = slide({ buckets }, "Stops an hour");
  expect(card.say).toBe("Routes fit 1.8 stops an hour, up from 1.5");
  expect(card.line).toHaveLength(3);
  expect(slide({ buckets: [month("11", 3, 1)] }, "Stops an hour").say).toBe("Routes fit 3.0 stops an hour");
});

it("waits with three cards, and leaves a failed read to the tab's own red line", () => {
  expect(businessSlides({}).map((s) => s.say)).toEqual(["Loading", "Loading", "Loading"]);
  expect(businessSlides({ error: new Error("down") })).toEqual([]);
});
