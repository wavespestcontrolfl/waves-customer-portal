import { expect, it } from "vitest";
import { assertWholeCents } from "./servicePrices";

it.each([
  [{ base_price: 99 }],
  [{ base_price: "99.00", price_range_min: 19.99, price_range_max: 0.1 + 0.2 }],
  [{ base_price: "", price_range_min: null }],
  [{ name: "Ant Trail", default_duration_minutes: 22.5 }],
])("sends %j", (fields) => {
  expect(() => assertWholeCents(fields)).not.toThrow();
});

// The database would keep 0.004 as $0.00, and 99.999 as $100.00.
it.each([
  [{ base_price: 0.004 }],
  [{ price_range_min: "99.999" }],
  [{ base_price: 99, price_range_max: 150.005 }],
])("refuses %j, a price finer than a cent", (fields) => {
  expect(() => assertWholeCents(fields)).toThrow("Prices are in dollars and whole cents");
});
