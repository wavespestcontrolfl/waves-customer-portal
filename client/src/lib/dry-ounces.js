// Dry products measured out in ounces (owner 2026-12-24: "the arena should not be in pounds"). Arena is bought and stored by
// the pound but its rate is ounces, so staff read its stock in weight ounces. The stock itself stays in pounds or grams: a
// saved plain "oz" can mean fluid ounces. Only a weight unit converts, so the ounces shown are always weight ounces.
const OZ_PER_STOCK_UNIT = { lb: 16, g: 1 / 28.349523125 };

/** Weight ounces in one stock unit, or null for a product people read in its stock unit (granular bags rate by the pound). */
export function ouncesPerStockUnit(product) {
  const byOunce = /^oz(\/|$)/i.test(String(product?.rateUnit || "").trim());
  return (byOunce && OZ_PER_STOCK_UNIT[String(product?.inventoryUnit || "").trim().toLowerCase()]) || null;
}

/** A stock amount as people read it, or null when it reads in the stock unit. A small amount keeps two decimals. */
export function stockInOunces(product, amount) {
  const perUnit = ouncesPerStockUnit(product);
  if (!perUnit || amount == null || amount === "") return null;
  const ounces = Number(amount) * perUnit;
  return Number(ounces.toFixed(Math.abs(ounces) < 10 ? 2 : 1));
}
