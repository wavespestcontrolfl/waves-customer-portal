// client/src/lib/lawn-sheet-rows.js
//
// The products on a lawn visit and a lawn re-service (owner 2026-12-26): one fixed unit each, and whole-lawn amounts that follow the
// lawn's square feet.
import { amountText, hasAmount, productUnits } from './fast-complete-products';
import { convertAmount, gallonsOf } from './lawn-weed-gallons';
import { gallonsText } from './pest-tanks';

const MIN_SQFT = 100;
const MAX_SQFT = 500000;

const rounded = (amount, unit) => {
  const places = unit === 'fl_oz' || unit === 'gal' || unit === 'oz' ? 1000 : 100;
  return Math.round(amount * places) / places;
};

/** The lawn size the technician typed for this visit, or null while it is empty or out of range. */
function typedLawnSqft(text) {
  const sqft = Number(text);
  return sqft >= MIN_SQFT && sqft <= MAX_SQFT ? sqft : null;
}

/** A typed size out of range is not used, and the sheet says which one is. */
export function lawnSizeWarnings(text, wholeLawn) {
  if (!text || typedLawnSqft(text)) return [];
  return [`Lawn size must be ${MIN_SQFT} to ${MAX_SQFT.toLocaleString('en-US')} sq ft. ${wholeLawn ? `${wholeLawn.toLocaleString('en-US')} sq ft is used.` : 'None is used.'}`];
}

/** This visit's lawn size: the one typed, else the property's. */
export const visitLawnSqft = (text, wholeLawn) => typedLawnSqft(text) || wholeLawn;

/** A planned row at the size typed for this visit: its area, and the plan's amount at the plan's rate. An amount the technician typed stands. */
export function atLawnSize(row, sqft, wholeLawn) {
  const from = wholeLawn || row.plannedSqft;
  if (!sqft || !from || sqft === from || !(row.fromPlan || row.plannedSqft)) return row;
  return {
    ...row,
    ...(row.fromPlan && { totalAmount: rounded((Number(row.totalAmount) * sqft) / from, row.amountUnit) }),
    plannedSqft: row.plannedSqft ? Math.round((row.plannedSqft * sqft) / from) : null,
  };
}

/** The row in the one unit its product is used in: ounces for Celsius, grams for Certainty, pounds for a granule, fluid ounces for a spray. For the screen only. */
export function inUsageUnit(row) {
  const { unit } = productUnits(row.product || {}, { method: row.method });
  if (!unit || unit === row.amountUnit) return row;
  const each = convertAmount(1, row.amountUnit, unit, row.dimension);
  if (each == null) return row;
  return { ...row, amountUnit: unit, totalAmount: hasAmount(row) ? rounded(row.totalAmount * each, unit) : row.totalAmount };
}

/** A product whose amount is worked out for it, by the plan or from the lawn's size. */
export const isWorkedOut = (row) => Boolean(row.fromPlan || (row.derivedNote && !row.added));

/** The rate an entered amount comes to over its area; null when either is missing. */
export const rateWorkedOut = (row, area) => (hasAmount(row) && area ? { rate: Number(((row.totalAmount * 1000) / area).toFixed(3)), unit: `${row.amountUnit}/1000` } : null);

/** "3.125 lb per 1,000 sq ft", in the row's one unit; '' when no rate is known. */
export function lawnRateText(row, rate) {
  if (!rate) return '';
  const [unit, per] = String(rate.unit).split('/');
  const base = unit.trim().toLowerCase().replace(/\s+/g, '_');
  const each = convertAmount(rate.rate, base, row.amountUnit, row.dimension);
  const said = each == null || each === rate.rate ? `${rate.rate} ${base.replace(/_/g, ' ')}` : amountText(Number(each.toFixed(3)), row.amountUnit);
  return `${said} per ${/gal/i.test(per || '') ? 'gallon' : '1,000 sq ft'}`;
}

/** A line's right side: "17.9 lb", or "How much?". */
export const lawnAmountText = (row) => (hasAmount(row) ? amountText(row.totalAmount, row.amountUnit) : 'How much?');

/** The weed spots line's right side: "4 gal", or "How much?". */
export const weedAmountText = (row) => (gallonsOf(row) ? gallonsText(gallonsOf(row)) : 'How much?');
