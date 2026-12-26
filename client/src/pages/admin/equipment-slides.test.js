import { expect, it } from "vitest";
import { equipmentSlides } from "./equipment-slides";

const month = (n, repairs) => ({ start: `2026-${n}-01`, end: `2026-${n}-30`, repairs });
const feed = { unit: "month", unfinished: true, buckets: [month("09", 0), month("10", 180), month("11", 640), month("12", 20)], items: [], down: [] };
const slide = (value, name) => equipmentSlides({ value }).find((s) => s.name === name);

it("compares the months that ended, from the first repair written down", () => {
  const card = slide(feed, "Repairs");
  expect(card.say).toBe("Repairs cost $640 in November, up from $180");
  expect(card.line).toHaveLength(3);
  expect(slide({ ...feed, buckets: [month("09", 0)] }, "Repairs")).toEqual({ name: "Repairs", say: "No repairs written down" });
});

it("gives each item's cost a month, and names one only when it costs the most", () => {
  const items = [{ id: "a", name: "Truck 2", cost: 851 }, { id: "b", name: "Mower", cost: 100 }];
  expect(slide({ ...feed, items }, "Cost")).toMatchObject({ say: "Truck 2 costs the most to keep running", rows: [{ value: "$214 a month" }, { value: "$25 a month" }] });
  expect(slide({ ...feed, items: items.map((i) => ({ ...i, cost: 100 })) }, "Cost").say).toBe("No one item costs the most to run");
});

it("says how long an item was down and whether it still is", () => {
  const down = [{ id: "a", name: "Spray rig A", hours: 31, still_down: true }, { id: "b", name: "Truck 1", hours: 1.25 }];
  expect(slide({ ...feed, down }, "Down time")).toMatchObject({ say: "Spray rig A was down the longest", rows: [{ value: "31 hours, still down" }, { value: "1.3 hours" }] });
  expect(slide(feed, "Down time").say).toBe("Nothing was down");
});
