// client/src/lib/roach-sheet-rows.js
//
// The products on a cockroach visit (owner 2026-12-26): the visit card's own, on the same lines as a pest visit. Inside, the
// non-repellent and the growth regulator share one tank. What the card leaves to the technician is there, off until it is tapped.
import { applyPropertySizedPestRows, houseMixKey } from './fast-complete-dosage';
import { blankRows } from './pest-sheet-rows';

const ANTAPEX = /\bantapex\b/i;
const ROACH_GEL = /roach gel\b/i;
/** Antapex by how bad the infestation is, in grams per gallon (owner 2026-12-26). Its label allows 10 to 30. */
export const ANTAPEX_LEVELS = [{ label: 'Low', grams: 10 }, { label: 'Moderate', grams: 20 }, { label: 'High', grams: 30 }];

export const isRoachCard = (card) => card?.programKey === 'cockroach';
const reasonOf = (card) => card.matchedVisit?.reason;

const inUnit = (row, unit) => (row.dimension === 'weight' ? { ...row, amountUnit: unit } : row);
const withLevels = (row) => ({ ...inUnit(row, 'g'), methodInput: 'spot_treatment', mixRate: String(ANTAPEX_LEVELS[0].grams), levels: ANTAPEX_LEVELS });
const cardRow = (row) => (ANTAPEX.test(row.name) ? withLevels(row) : row);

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

/** The sheet's rows. `rows`: the card's products. `home`: what sizes the outside spray. A re-service (`blankStart`) opens with nothing picked. */
export function roachRows({ rows, card, products, makeRow, home, blankStart }) {
  const inside = () => optionalRow(products, ANTAPEX, makeRow, withLevels);
  const gel = () => optionalRow(products, ROACH_GEL, makeRow, (row) => ({ ...inUnit(row, 'g'), methodInput: 'bait_placement', rateNote: '0.5 g per spot' }));
  if (reasonOf(card) === 'american_roach_exterior') return [...applyPropertySizedPestRows(rows.map(outsideRow), home), ...inside()];
  if (reasonOf(card) === 'cockroach_followup') return [...inside(), ...gel()];
  const tank = (blankStart ? blankRows(rows) : rows).map((row) => ({ ...cardRow(row), sharedTank: true }));
  return blankStart ? tank : [...tank, ...gel()];
}
