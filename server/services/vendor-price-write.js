// The one way a saved vendor price is replaced: the "Edit price" form (PUT /admin/inventory/:productId/pricing) and the daily
// price check (price-scan/saved-prices.js). The new price, the history row, the catalog's best price and the snapshot are
// written together under the product's price lock, so a changed price is never beside an old best price.
const logger = require('./logger');
const { calcLandedCost, convertToOz, normalizeQuantityToOz, parsePackSize } = require('./product-costing');
const { manualTotal } = require('./inventory-manual-price');

// Robust quantity → total oz: normalizeQuantityToOz handles simple "128 oz"
// forms; parsePackSize additionally handles supported multipack/fraction
// forms ("4 x 30g tubes", "2 1/2 gal") so approvals don't drop sizes the
// costing pipeline can parse (codex r3).
function quantityToOz(quantity) {
  const direct = normalizeQuantityToOz(quantity);
  if (direct && direct > 0) return direct;
  const parsed = parsePackSize(quantity);
  if (!parsed) return null;
  const oz = convertToOz(parsed.amount, parsed.unit);
  return oz && oz > 0 ? Math.round(oz * 100) / 100 : null;
}

function landedPerOz(manualCosts, sizeOz, perOz, landed, shipping, tax) {
  if (!sizeOz) return null;
  // No delivery quote: keep the sticker unit price. Rounding the pack to
  // cents first could manufacture a difference that suppresses shipping.
  if (manualCosts && shipping == null && !Number(tax)) return perOz;
  return Math.round(landed / sizeOz * 10000) / 10000;
}

// The unit prices and the delivered total of a price. `manualCosts`: inventory-manual-price.js.
function priceCosts(price, { shippingCost, taxRate, quantity }, manualCosts = false) {
  const sizeOz = quantityToOz(quantity);
  // Stated free shipping suppresses the vendor's estimated shipping rule.
  const enteredShipping = shippingCost === 0 ? 0 : shippingCost || null;
  const calculate = manualCosts ? manualTotal : calcLandedCost;
  const landed = calculate(price, shippingCost, taxRate);
  const perOz = sizeOz ? Math.round(parseFloat(price) / sizeOz * 10000) / 10000 : null;
  return {
    quantity,
    shipping_cost: enteredShipping,
    shipping_estimate: enteredShipping,
    tax_rate: manualCosts && taxRate === 0 ? 0 : taxRate || null,
    landed_cost: landed,
    unit_normalized: sizeOz ? 'oz' : null,
    price_per_oz: perOz,
    normalized_unit_price: perOz,
    landed_unit_price: landedPerOz(manualCosts, sizeOz, perOz, landed, enteredShipping, taxRate),
  };
}

// Product advisory lock FIRST (shared lock-order contract), then the row.
async function lockVendorPrice(trx, productId, vendorId) {
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(productId)]);
  return trx('vendor_pricing').where({ product_id: productId, vendor_id: vendorId }).forUpdate().first();
}

// The optional audit snapshot, on the same cost basis as the vendor row. `snapshot`: what it says beside the price's own costs.
async function recordSnapshot(tx, productId, vendorId, columns, snapshot) {
  const current = await tx('vendor_pricing').where({ product_id: productId, vendor_id: vendorId }).first() || {};
  const [saved] = await tx('price_snapshots').insert({
    product_id: productId,
    vendor_id: vendorId,
    vendor_pricing_id: current.id || null,
    quantity: columns.quantity,
    uom: current.unit || null,
    normalized_unit_price: columns.normalized_unit_price,
    normalized_unit: columns.unit_normalized,
    shipping_estimate: columns.shipping_estimate,
    landed_unit_price: columns.landed_unit_price,
    fetched_at: tx.fn.now(),
    captured_at: tx.fn.now(),
    ...snapshot,
    confidence_score: snapshot.confidence_score || 0.80,
  }).returning('id');
  const snapshotId = saved?.id || saved;
  if (current.id && snapshotId) await tx('vendor_pricing').where({ id: current.id }).update({ latest_snapshot_id: snapshotId });
}

/** Saves a price on a row locked with lockVendorPrice (`existing`; none yet: adds it). `source`: who changed it, in the history. */
async function saveVendorPrice(trx, { productId, vendorId, existing, columns, source, snapshot }) {
  const history = (row) => trx('price_history').insert({ product_id: productId, vendor_id: vendorId, price: row.price, quantity: row.quantity, source });
  if (existing) {
    await trx('vendor_pricing').where({ id: existing.id }).update({ previous_price: existing.price, ...columns });
    // A pending placeholder row (e.g. a Hermes report awaiting review) has no
    // prior price; price_history.price is NOT NULL, so skip the old-price row.
    if (existing.price != null) await history(existing);
  } else {
    await trx('vendor_pricing').insert({ product_id: productId, vendor_id: vendorId, ...columns });
    await history(columns);
  }
  await require('../routes/admin-inventory').recalcBestPrice(productId, trx);
  // Keep the snapshot and its pointer under the product lock. A savepoint
  // isolates older installs without the optional snapshot table.
  try {
    await trx.transaction((tx) => recordSnapshot(tx, productId, vendorId, columns, snapshot));
  } catch (err) {
    logger.warn('[inventory] price snapshot unavailable', { productId, vendorId, source, code: err.code });
  }
}

module.exports = { quantityToOz, priceCosts, lockVendorPrice, saveVendorPrice };
