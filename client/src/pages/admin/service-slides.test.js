import { expect, it } from "vitest";
import { CHART_ALERT } from "../../components/dashboard/chartPrimitives";
import { serviceSlides } from "./service-slides";

const line = (name, revenue, margin, costed = 20) => ({ line: name, revenue, visits: 20, costed, margin });
const slide = (feed, name) => serviceSlides({ value: { lines: [], more: { months: [] }, zips: [], ...feed } }).find((s) => s.name === name);

it("names the service that keeps the most, never one with too few costed visits, and leaves out one with no cost", () => {
  const lines = [line("Pest Control", 5000, 52), line("Tree & Shrub", 200, 90, 2), line("Mosquito", 3000, 64), line("Lawn Care", 2000, null), line("Termite", 100, -12)];
  const card = slide({ lines }, "Margin");
  expect(card.say).toBe("Mosquito keeps the most of each dollar");
  expect(card.rows.map((r) => [r.label, r.value])).toEqual([["Tree and shrub", "90%"], ["Mosquito", "64%"], ["Pest control", "52%"], ["Termite", "−12%"]]);
  expect(card.rows[3]).toMatchObject({ amount: 12, color: CHART_ALERT });
  expect(slide({ lines: [line("Pest Control", 5000, null)] }, "Margin")).toEqual({ name: "Margin", say: "No visits with a cost yet" });
});

it("gives the biggest service its share of the money", () => {
  expect(slide({ lines: [line("Pest Control", 5000, 52), line("Mosquito", 5000, 60)] }, "Revenue").say).toBe("Pest control brings in 50% of the money");
});

it("starts from the first month saved, and says today's share alone without one", () => {
  const today = { month: "2026-12-01", today: true, customers: 100, withMore: 34 };
  expect(slide({ more: { months: [{ month: "2026-10-01", customers: 100, withMore: 30 }, today] } }, "More than one").say).toBe("34% of customers have 2 or more services, up from 30%");
  const alone = slide({ more: { months: [today] } }, "More than one");
  expect(alone.say).toBe("34% of customers have 2 or more services");
  expect(alone.line).toMatchObject([{ name: "Today", value: "34 of 100 customers" }]);
});

it("ranks ZIPs by profit, keeps the rest last, and names none that loses money", () => {
  const zips = [{ zip: "34208", profit: 0, visits: 0 }, { zip: "Other", profit: 9000, visits: 90 }, { zip: "34202", profit: 3100, visits: 60 }, { zip: "34219", profit: -50, visits: 8 }];
  expect(slide({ zips }, "Areas")).toMatchObject({ say: "ZIP 34202 makes the most profit", rows: [{ label: "34202" }, { label: "34219", value: "−$50", amount: 50, color: CHART_ALERT }, { label: "All other ZIPs" }] });
  expect(slide({ zips: zips.slice(3) }, "Areas").say).toBe("Too few visits to name the best ZIP");
});
