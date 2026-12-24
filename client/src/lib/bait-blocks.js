// Rodent bait blocks (owner 2026-12-24: "switch into blocks"). Tomcat and Contrac are bought and stored by weight, and the
// catalog holds what one block weighs (products_catalog.unit_weight_oz), so people read, count and record blocks while
// invoices, costs and the stock itself stay in pounds. Recorded, a block is "each": the server converts it by the same weight.
const OZ_PER_UNIT = { lb: 16, pound: 16, oz: 1, ounce: 1 };
const round = (value, places) => Number(Number(value).toFixed(places));
const stockUnitOf = (product) => String(product?.inventoryUnit ?? product?.inventory_unit ?? "").trim().toLowerCase().replace(/s$/, "");

/** Blocks in one stock unit (16 for 1 oz blocks kept in lb), or null for a product not stocked as blocks by weight. */
export function blocksPerStockUnit(product) {
  const blockOz = Number(product?.unitWeightOz ?? product?.unit_weight_oz);
  const unitOz = OZ_PER_UNIT[stockUnitOf(product)];
  return blockOz > 0 && unitOz ? unitOz / blockOz : null;
}

export const blockText = (count) => `${count} ${Number(count) === 1 ? "block" : "blocks"}`;

/** A stock amount as people read it: { amount, unit }. A blank amount stays blank. */
export function shownStock(product, amount) {
  const perUnit = blocksPerStockUnit(product);
  if (!perUnit) return { amount, unit: product?.inventoryUnit || "" };
  return { amount: amount == null || amount === "" ? amount : round(Number(amount) * perUnit, 2), unit: "blocks" };
}

/** What a person typed, back in the unit the stock is kept in. */
export function storedStock(product, typed) {
  const perUnit = blocksPerStockUnit(product);
  return perUnit && typed !== "" && typed != null ? round(Number(typed) / perUnit, 4) : typed;
}
