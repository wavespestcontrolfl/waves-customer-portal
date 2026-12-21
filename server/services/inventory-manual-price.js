const { gateEnvValue } = require('../config/feature-gates');
const { calcLandedCost } = require('./product-costing');

function manualCostsEnabled(source) {
  return source === 'manual' && gateEnvValue('GATE_INVENTORY_MANUAL_PRICE_COSTS');
}

// Match PostgreSQL numeric at the point of entry. Format the decimal string
// directly so e.g. 100.00495 rounds to 100.0050 before binary arithmetic.
const fourPlaces = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 4 });
const twoPlaces = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 2 });
function decimal(value, format, limit) {
  if (value == null) return value; // omitted fields inherit, null clears
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  const input = String(value).trim();
  if (!input) return null;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input)) return NaN;
  const amount = Number(format.format(input));
  return amount < limit ? amount : NaN;
}

const manualPrice = (price) => decimal(price, fourPlaces, 100000000);

function manualDelivery(body, previous) {
  // Defaults only fill omitted fields. Explicit zeros and clears win. Check
  // the locked offer too, since older entries can contain negative charges.
  const { shippingCost = previous?.shipping_cost, taxRate = previous?.tax_rate } = body;
  const ship = decimal(shippingCost, twoPlaces, 1000000);
  const tax = decimal(taxRate, fourPlaces, 10);
  if (Number.isNaN(ship) || Number.isNaN(tax)) return null;
  // The form sends '' for an omitted pack. Only an explicit null clears it.
  const quantity = previous && body.quantity !== null && !String(body.quantity ?? '').trim() ? previous.quantity : body.quantity;
  return { shippingCost: ship, taxRate: tax, quantity: quantity ?? null };
}

// Remove division noise before rounding the scaled catalog container.
function catalogAmount(best, total) {
  if (!manualCostsEnabled(best.row.source_type)) return Math.round(total * 100) / 100;
  return Number(twoPlaces.format(total.toPrecision(15)));
}

// Inputs from the columns or manual form have at most four places each.
// Keep the product of two fixed-point numbers exact through the half cent.
const scaled = (amount) => BigInt(Math.round((Number(amount) || 0) * 10000));
function manualTotal(price, shipping, taxRate) {
  const total = (scaled(price) + scaled(shipping)) * (10000n + scaled(taxRate));
  // A sub-cent price is still a cost. Scale it before rounding to cents.
  if (total > 0n && total < 1000000n) return Number(total) / 100000000;
  return Number((total + 500000n) / 1000000n) / 100;
}

function vendorTotal(row, price, parts) {
  const calculate = manualCostsEnabled(row.source_type) ? manualTotal : calcLandedCost;
  return calculate(price, parts.ship, parts.tax);
}

module.exports = { manualCostsEnabled, manualPrice, manualDelivery, manualTotal, vendorTotal, catalogAmount };
