// client/src/lib/lawn-reservice-entry.js
//
// The lawn re-service sheet's products by any one of three numbers (owner 2026-12-30), with the lawn sheet's own rules
// (lawn-spray-entry.js). Here each product is its own tank, and only a weed mix is shared (`tankId`).
import { treatedSqftOf } from './lawn-sheet-rows';
import { gallonsTook, sqftBox, stampEntries, withEntries, withGallonsArea } from './lawn-spray-entry';
import { MAX_GALLONS, convertAmount, gallonsDose, gallonsOf, perGallonOf } from './lawn-weed-gallons';
import { measureUnit } from './fast-complete-products';
import { areaRateOf } from './spray-gallons';

const tankIdOf = (row) => (row.method === 'spot_treatment' && row.weedGroup) || `own:${row.productId}`;
const withTank = (row) => ({ ...row, tankId: row.method === 'granular_broadcast' ? null : tankIdOf(row) });

/** The rows after a change, each one that was entered marked with what and when. */
export const stamped = (before, after) => stampEntries(before.map(withTank), after.map(withTank));

/** What turns a row's amount into gallons and square feet, in its own unit; null with no rate on file. `rate`: its `{ rate, rateUnit }`. */
export function strengthOf(row, rate) {
  const own = (amount, unit) => convertAmount(amount, unit, row.amountUnit, row.dimension);
  const each = row.byGallons && perGallonOf(row);
  if (each) return { perGallon: own(each.amount, each.unit) };
  const listed = !row.byGallons && areaRateOf(rate);
  const unit = listed?.rate > 0 && measureUnit(listed.base, row.dimension);
  const per1000 = unit && own(listed.rate, unit);
  return per1000 ? { per1000 } : null;
}

// A row's amount at the size its tank was entered at, or nothing when that does not say.
function doseOf(row, strength) {
  if (row.byGallons) {
    const dose = gallonsDose({ ...row, patchGallons: gallonsTook(row, gallonsOf(row, MAX_GALLONS)) });
    return dose ? { totalAmount: dose.amount, amountUnit: dose.unit } : {};
  }
  const amount = strength && treatedSqftOf(row) ? Math.round(strength.per1000 * treatedSqftOf(row)) / 1000 : 0;
  return amount > 0 ? { totalAmount: amount } : {};
}

function atEntry(row, was, strength) {
  if (!row.tankEntry || row.tankEntry === 'mix' || row.typedAmount) return row;
  // No rate on file: the square feet say nothing of the amount it had.
  if (!strength) return { ...row, totalAmount: was.totalAmount, amountUnit: was.amountUnit };
  return { ...row, fromLast: false, ...doseOf(row, strength) };
}

// Every product of a mix went down in the same water: the most any of them has on file, as on the lawn sheet (inSharedWater).
const inOneWater = (rows) => rows.map((row) => {
  const water = row.weedGroup ? Math.max(0, ...rows.filter((other) => other.weedGroup === row.weedGroup && other.waterKnown).map((other) => other.plannedCarrierGalPer1000)) : 0;
  return water ? { ...row, waterKnown: true, plannedCarrierGalPer1000: water } : row;
});

/** The rows as the sheet shows, checks and sends them: what was entered for each tank, and the rest worked out from it. */
export function workedRows(stored, rateOf) {
  const rows = inOneWater(stored);
  const strengths = new Map(rows.map((row) => [row.productId, strengthOf(row, rateOf(row))]));
  const entered = withEntries(rows.map(withTank), (row) => strengths.get(row.productId));
  return withGallonsArea(entered.map((row, at) => atEntry(row, rows[at], strengths.get(row.productId))));
}

// No water on file: its square feet say nothing of its gallons, and stand beside them.
export const isAreaApart = (row) => !!row.byGallons && !row.waterKnown;

/** The square feet a row goes by: the ones entered or worked out, else (nothing entered) the ones it started at. */
export function areaOf(row) {
  const apart = isAreaApart(row);
  const stands = !row.tankEntry || (apart && !row.areaFrom);
  return (!apart && treatedSqftOf(row)) || (stands && Number(row.area) > 0 ? Number(row.area) : null);
}

/** What a row's square feet box shows. */
export const sqftBoxOf = (row, lawnSqft) => (isAreaApart(row)
  ? { value: String((!row.tankEntry || !row.areaFrom) && row.area ? row.area : ''), about: '', over: lawnSqft > 0 && areaOf(row) > lawnSqft }
  : sqftBox(row, row.area, lawnSqft));
