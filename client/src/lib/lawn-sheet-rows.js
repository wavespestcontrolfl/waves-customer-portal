// client/src/lib/lawn-sheet-rows.js
//
// The products on a lawn visit and a lawn re-service (owner 2026-12-26): one fixed unit each, and whole-lawn amounts that follow the
// lawn's square feet.
import { amountText, hasAmount, productUnits } from './fast-complete-products';
import { convertAmount, gallonsOf } from './lawn-weed-gallons';
import { gallonsText } from './pest-tanks';

const MIN_SQFT = 100;
export const MAX_SQFT = 500000;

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

/** The square feet typed for what one product went down on, or null. A weed patch can be small, so any size up to the largest lawn counts, and worked-out feet (`areaWorked`) past it too: they say it was too much. */
export function treatedSqftOf(row) {
  const sqft = Number(row?.treatedSqft);
  return sqft > 0 && (row.areaWorked || sqft <= MAX_SQFT) ? sqft : null;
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

// As the server's own rule (spreader-settings.json rateTolerance): a dial number is only for the rate it was printed at.
const DIAL_ROOM = 0.03 + 1e-9;

/** "Dial 9½", the push spreader's number for the pounds this row puts down; '' with none on file for that rate. */
export function dialText(row, rate) {
  const [unit, per] = String(rate?.unit || '').split('/');
  if (/gal/i.test(per || '')) return '';
  const pounds = convertAmount(rate?.rate, unit.trim().toLowerCase().replace(/\s+/g, '_'), 'lb', row.dimension);
  const near = (row.product?.dial_rates || []).find(({ lbPer1000 }) => Math.abs(lbPer1000 - pounds) / lbPer1000 <= DIAL_ROOM);
  if (!near) return '';
  return `Dial ${near.dial}${near.walkFt ? `, walk ${near.walkFt} ft apart` : ''}`;
}

/** More than any lawn takes: anything above is a typing slip. */
export const MOST_LAWN_GALLONS = 1000;

/**
 * A whole-lawn spray by the gallon: `{ each, gallons }`, what goes in each gallon (in the row's unit) and the gallons its amount comes to,
 * to the nearest quarter. Null for a granule, or with no water rate on file. `strength` is its rate per 1,000 sq ft.
 */
export function lawnTank(row, strength) {
  const [unit, per] = String(strength?.unit || '').split('/');
  const water = row.plannedCarrierGalPer1000;
  if (!(water > 0) || !unit || unit === 'lb' || /gal/i.test(per || '')) return null;
  const each = convertAmount(strength.rate / water, unit, row.amountUnit, row.dimension);
  if (!(each > 0)) return null;
  const worked = Number(row.totalAmount) / each;
  const picked = gallonsOf(row, MOST_LAWN_GALLONS);
  return { each, gallons: picked && Math.abs(picked - worked) < 0.01 * picked ? picked : Math.round(worked * 4) / 4 || null };
}

/** A line's right side: "17.9 lb", or "How much?". */
export const lawnAmountText = (row) => (hasAmount(row) ? amountText(row.totalAmount, row.amountUnit) : 'How much?');

/** The weed spots line's right side: "4 gal", or "How much?". */
export const weedAmountText = (row) => (gallonsOf(row) ? gallonsText(gallonsOf(row)) : 'How much?');

/** A spot spray's right side: "7¾ gal · 54.6 g", or "How much?". Grams to three figures; the record keeps the whole number. */
export const spotAmountText = (row, gallons = gallonsOf(row)) => [gallons && gallonsText(gallons), (hasAmount(row) || !gallons) && lawnAmountText(row.amountUnit === 'g' && hasAmount(row) ? { ...row, totalAmount: Number(Number(row.totalAmount).toPrecision(3)) } : row)].filter(Boolean).join(' · ');
