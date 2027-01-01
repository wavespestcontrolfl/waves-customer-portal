// client/src/lib/roach-sheet-rows.js
//
// The products on a cockroach visit (owner 2026-12-26): the visit card's own, on the same lines as a pest visit. Inside, the
// non-repellent and the growth regulator share one tank. What the card leaves to the technician is there, off until it is tapped.
import { applyPropertySizedPestRows, houseMixKey } from './fast-complete-dosage';
import { blankRows } from './pest-sheet-rows';
import { atMixedRate } from './spray-gallons';

const ANTAPEX = /\bantapex\b/i;
const ROACH_GEL = /\badvion evolution\b.*roach gel\b/i; // the one roach gel we use (owner 2026-12-28)
// What goes in a gallon at a low, moderate and high infestation (owner 2026-12-26). Antapex: grams, its label's 10 to 30. Gentrol
// Complete EC3: fluid ounces, its label's maintenance, clean-out and severe rates. Plain Gentrol IGR has one rate, so no levels.
export const ANTAPEX_LEVELS = [10, 20, 30];
const GENTROL_EC3 = /\bgentrol complete ec3\b/i;
const GENTROL_EC3_LEVELS = [1.3, 2.6, 5.2];

/** Whether a roach gel bait is on the visit, whatever its brand (Vendetta Plus does not say gel). */
export const hasRoachGel = (rows) => rows.some((row) => row.active && /roach gel\b|\bvendetta\b/i.test(row.name));

export const isRoachCard = (card) => card?.programKey === 'cockroach';
const reasonOf = (card) => card.matchedVisit?.reason;

const inUnit = (row, unit) => (row.dimension === 'weight' ? { ...row, amountUnit: unit } : row);
const atLevels = (row, levels) => ({ ...row, methodInput: 'spot_treatment', mixRate: String(levels[0]), levels });
const antapexRow = (row) => atLevels(inUnit(row, 'g'), ANTAPEX_LEVELS);

function tankRow(row) {
  if (ANTAPEX.test(row.name)) return antapexRow(row);
  return GENTROL_EC3.test(row.name) ? atLevels(row, GENTROL_EC3_LEVELS) : row;
}

function optionalRow(products, match, makeRow, shape) {
  const product = products.find((item) => match.test(String(item?.name || '')));
  return product ? [{ ...shape(makeRow(product)), active: false }] : [];
}

function granuleRow(row) {
  const rate = Number(row.product?.default_rate_per_1000);
  return { ...inUnit(row, 'lb'), ...(rate > 0 && { rateNote: `${rate} lb per 1,000 sq ft` }) };
}

// Crosscheck goes around the home as on a pest visit: the house strength, and the gallons for the home's feet.
const outsideRow = (row) => (houseMixKey(row.name) === 'crosscheck' ? { ...row, rateInput: null, mixRate: undefined, homeSized: true } : granuleRow(row));

/** The sheet's rows. `rows`: the card's products. `home`: what sizes the outside spray. A re-service (`blankStart`) opens with nothing picked.
 * `visitId`: each spray opens at the level its slider was left on (visit-rates.js). */
export function roachRows({ rows, card, products, makeRow, home, blankStart, visitId = null }) {
  const inside = () => atMixedRate(optionalRow(products, ANTAPEX, makeRow, antapexRow), visitId);
  const gel = () => optionalRow(products, ROACH_GEL, makeRow, (row) => ({ ...inUnit(row, 'g'), methodInput: 'bait_placement', rateNote: '0.5 g per spot' }));
  if (reasonOf(card) === 'american_roach_exterior') return [...applyPropertySizedPestRows(atMixedRate(rows.map(outsideRow), visitId), home), ...inside()];
  if (reasonOf(card) === 'cockroach_followup') return [...inside(), ...gel()];
  const tank = atMixedRate((blankStart ? blankRows(rows) : rows).map((row) => ({ ...tankRow(row), sharedTank: true })), visitId);
  return blankStart ? tank : [...tank, ...gel()];
}
