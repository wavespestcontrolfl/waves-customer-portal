import { expect, it } from "vitest";
import { categoryLabel, cleanName, serviceSummary } from "./catalogLabels";

it.each([
  [{ billing_type: "recurring", frequency: "quarterly", pricing_type: "variable", base_price: "117.00", default_duration_minutes: 45 }, "Recurring · Quarterly · $117 · variable · 45 min"],
  [{ billing_type: "one_time", pricing_type: "variable", base_price: null }, "One-Time · Variable"],
  [{ billing_type: "one_time", pricing_type: "fixed", base_price: "250.00", default_duration_minutes: 0 }, "One-Time · $250"],
  [{ billing_type: "free", pricing_type: "fixed", base_price: null, default_duration_minutes: 30 }, "Free · — · 30 min"],
  [{ billing_type: "recurring", frequency: "every_6_weeks", pricing_type: "quoted", base_price: "65" }, "Recurring · Every 6 wk · $65"],
])("says %j in one line", (service, line) => {
  expect(serviceSummary(service)).toBe(line);
});

// The list finds a service by the price it shows, so a price with cents is not rounded to the dollar.
it("shows the cents of a price that has them", () => {
  expect(serviceSummary({ billing_type: "one_time", pricing_type: "fixed", base_price: "1234.50" })).toBe("One-Time · $1234.50");
});

// A base price on a variable service is a starting point, never the whole answer.
it("keeps saying a priced variable service is variable", () => {
  expect(serviceSummary({ billing_type: "one_time", pricing_type: "variable", base_price: "99" })).toContain("$99 · variable");
});

it("leaves WaveGuard to the badge and names an unknown category by its key", () => {
  expect(cleanName({ name: "Quarterly Pest Control WaveGuard" })).toBe("Quarterly Pest Control");
  expect(categoryLabel("tree_shrub")).toBe("Tree & Shrub");
  expect(categoryLabel("legacy_bundle")).toBe("legacy_bundle");
});
