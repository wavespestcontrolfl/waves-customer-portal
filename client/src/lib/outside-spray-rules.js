// client/src/lib/outside-spray-rules.js
//
// What an outside pest spray other than the house mix opens at (owner 2026-12-24): the feet around the home, a 6 ft band and the
// label's rate, never a flat 4 fl oz. By EPA number, since names vary. A spray that is not here opens blank: check its label.
// Tekko Pro and Archer are left out on purpose: their rate and band depend on the pest, which no form has asked by then.
import { TSP_PER_FL_OZ } from './measure-units';
import { TARGET_GAL_PER_1000, amountFor, bandGallons } from './pest-tanks';

// fl oz per 1,000 sq ft: where a visit starts and the most the label allows.
const perArea = (start, most) => ({ start, most });
const DELTAMETHRIN = perArea(0.75, 1.5);
const LAMBDA_CYHALOTHRIN = perArea(0.3, 0.8);
const RULES = {
  '101563-143': DELTAMETHRIN, // Suspend Polyzone
  '101563-4': DELTAMETHRIN, // Suspend SC
  '91234-243': DELTAMETHRIN, // Adjourn
  '1021-2574': perArea(0.75, 1), // Onslaught Fastcap
  '100-1066': LAMBDA_CYHALOTHRIN, // Demand CS
  '53883-389': LAMBDA_CYHALOTHRIN, // Cyzmic CS
  '101563-363': perArea(0.24, 0.64), // Scion
  '101563-165': perArea(0.27, 0.54), // Temprid FX
  '53883-92': { perGal: 0.51, leastWater: 2 }, // Cyper TC: a 0.1% mix, in at least 2 gal per 1,000 sq ft
};
const TEMPRID_EPA = '101563-165';
const TEMPRID_NEST_PER_GAL = 0.54;
const NEST_VISIT_RE = /sting|wasp|hornet|yellow_?jacket|fire_?ant/i;

const down = (rate) => Math.floor(rate * 10000 + 1e-6) / 10000;
const epaKey = (product) => /^\s*(\d+-\d+)/.exec(String(product?.epa_reg_number ?? product?.epaRegNumber ?? ''))?.[1] || '';

/** How a spray is mixed for the band, `{ perGal, mostPerGal, galPer1000, up }`, or null when it opens blank. */
export function outsideSprayMix(product, band = null) {
  const rule = RULES[epaKey(product)];
  if (!rule) return null;
  const galPer1000 = Math.max(band?.galPer1000 || TARGET_GAL_PER_1000, rule.leastWater || 0);
  if (rule.perGal) return { perGal: rule.perGal, mostPerGal: rule.perGal, galPer1000, up: true };
  // A sprayer that puts out more water carries more product: the most per 1,000 sq ft still holds.
  const mostPerGal = down(rule.most / galPer1000);
  return { perGal: Math.min(down(rule.start / TARGET_GAL_PER_1000), mostPerGal), mostPerGal, galPer1000, up: false };
}

/** The gallons and fl oz for a home this many feet around, or null (no rule, or no size). */
export function outsideSprayFor(product, feet, band = null) {
  const mix = Number(feet) > 0 ? outsideSprayMix(product, band) : null;
  if (!mix) return null;
  const gallons = bandGallons(Number(feet), mix.galPer1000, mix.up);
  return { gallons, flOz: amountFor(mix.perGal, gallons), perGal: mix.perGal };
}

/**
 * What the full form's new row gets when it opened by the feet (or blank): the amount for the traced feet, else the feet picked on
 * the Job tab. It is its own tank. Nothing for any other product.
 */
export function outsideRowFields({ checkLabel = false, byFeet = false, rate }, product, { startRate, traced, picked, band }) {
  if (!byFeet) return checkLabel ? { checkLabel } : {};
  const sized = startRate === rate ? outsideSprayFor(product, traced || picked, band) : null;
  return { byFeet, carrierGallonsManual: true, totalAmount: sized ? sized.flOz : '', carrierGallons: sized ? sized.gallons : '' };
}

// The amount units a traced spray can fill in; any other the technician chose stays blank.
const PER_FL_OZ = { fl_oz: 1, tsp: TSP_PER_FL_OZ };

/**
 * The full form's row once the home is traced: filled only when the technician has entered neither gallons nor an amount, at the
 * rate and in the unit the row shows by then.
 */
export function tracedSprayFill(row, feet, band = null) {
  if (!row?.byFeet || Number(row.carrierGallons) > 0 || Number(row.totalAmount) > 0) return {};
  const inUnit = row.rateUnit === 'fl_oz/gal' && PER_FL_OZ[row.amountUnit];
  const sized = inUnit && Number(row.rate) > 0 ? outsideSprayFor(row, feet, band) : null;
  if (!sized) return {};
  return { carrierGallons: sized.gallons, totalAmount: Math.round(amountFor(Number(row.rate), sized.gallons) * inUnit * 1000) / 1000 };
}

/** Temprid FX on a stinging-insect or fire ant visit goes on the nest itself at its own strength, never by the feet. */
export const nestRateFor = (product, visitReason) => (
  epaKey(product) === TEMPRID_EPA && NEST_VISIT_RE.test(String(visitReason || '')) ? TEMPRID_NEST_PER_GAL : null
);
