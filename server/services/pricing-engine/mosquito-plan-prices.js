/**
 * Mosquito plan prices per visit by LOT size (owner 2026-12-25 "new prices"), NEW quotes only, behind GATE_MOSQUITO_PLAN_PRICES.
 *
 * Monthly is the visit's cost / 0.35 on the owner's figures (20% of the lot sprayed, the rotation, $35 an hour), rounded up. Seasonal
 * is monthly plus the gap the two plans had that day. Frozen: a product, labor or Settings change never moves these prices.
 * mosquito_base_prices keeps pricing the quotes made before them (estimate stamp legacyMosquitoPlanPrices).
 */
const TABLE = Object.freeze([
  // lot sq ft, seasonal9, monthly12
  [3000, 84, 76], [5000, 85, 77], [6000, 95, 87], [8000, 96, 88], [9000, 105, 97], [10000, 106, 98], [12000, 116, 108], [15000, 127, 119],
  [18000, 137, 130], [20000, 155, 148], [21780, 163, 157], [25000, 175, 168], [30000, 199, 190], [35000, 220, 211], [43560, 262, 250],
  [65340, 358, 343], [87120, 450, 436],
]);
const COLUMN = Object.freeze({ seasonal9: 1, monthly12: 2 });

// A lot between two rows is priced on the straight line between them, so no lot size jumps; the ends hold flat.
function tablePrice(program, lotSqFt) {
  const column = COLUMN[program];
  const next = TABLE.findIndex(([lot]) => lotSqFt <= lot);
  if (next === 0) return TABLE[0][column];
  if (next < 0) return TABLE[TABLE.length - 1][column];
  const [from, to] = [TABLE[next - 1], TABLE[next]];
  return from[column] + ((lotSqFt - from[0]) / (to[0] - from[0])) * (to[column] - from[column]);
}

// `yardFactor` is trees, layout, pool and water; lot size is already in the table. A plan visit never costs more than one
// one-time visit to the same lot.
function planVisitPrice({ program, lotSqFt, yardFactor, oneTimePrice }) {
  const cents = Math.round(tablePrice(program, lotSqFt) * Math.round(yardFactor * 100));
  return Math.min(Math.round(cents / 100), oneTimePrice);
}

module.exports = { TABLE, planVisitPrice };
