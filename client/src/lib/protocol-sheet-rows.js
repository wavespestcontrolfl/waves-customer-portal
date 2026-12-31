// client/src/lib/protocol-sheet-rows.js
//
// The visits whose visit card's products go on the pest lines (owner 2026-12-26): cockroach, flea, bed bug, fire ant, and bee and
// wasp. The strengths are the card's own (server/config/protocols.json). What the card leaves to the technician is there, off
// until it is tapped.
import { applyPropertySizedSpecialtyRows, houseMixKey } from './fast-complete-dosage';
import { inOneUnit } from './pest-sheet-rows';
import { cardRateRow } from './protocol-completion-defaults';
import { isRoachCard, roachRows } from './roach-sheet-rows';
import { atMixedRate } from './spray-gallons';

const PEST_LINE_PROGRAMS = ['cockroach', 'flea', 'bed_bug', 'bee_wasp'];
// Cards of the general pest program with lines of their own. A tick visit keeps its own look (owner 2026-12-27).
const PEST_LINE_REASONS = ['fire_ant_service'];
const MOST_PLANNED_GALLONS = 8;

// `optional`: what a follow-up may use, only where something live is found.
export const CARDS = {
  flea_service: { strengths: [[/\bantapex\b/i, 10], [/\btekko\b/i, 0.66]], sharedTank: true, sqFtPerGallon: 1000 },
  flea_followup: { strengths: [[/\bonslaught\b/i, 0.5]], optional: true },
  bed_bug_treatment: { strengths: [[/\bcrossfire\b/i, 13]] },
  bed_bug_followup: { strengths: [[/\bcrossfire\b/i, 13]], optional: true },
};
const cardOf = (response) => CARDS[response?.matchedVisit?.reason] || null;

/** Whether a visit's products show on the pest lines. */
export const onPestLines = (card) => PEST_LINE_PROGRAMS.includes(card?.programKey)
  || PEST_LINE_REASONS.includes(card?.matchedVisit?.reason ?? card?.visitReason);
const isWaspCard = (card) => card?.programKey === 'bee_wasp';
/** Whether the sheet lists products for this card, planned ones or not. */
export const listsProducts = (card) => isRoachCard(card) || isWaspCard(card) || Boolean(cardOf(card)?.optional);

// The gallons that cover the home's floors, to the quarter and down so the tank stays within the label; null when its size is not known.
function floorGallons(card, homeSqft) {
  const gallons = Math.floor((Number(homeSqft) / card.sqFtPerGallon) * 4) / 4;
  return gallons > 0 ? Math.min(gallons, MOST_PLANNED_GALLONS) : null;
}
/** The gallons a first flea treatment plans for a home, the same on its card as on the Complete sheet. */
export const fleaGallons = (homeSqft) => floorGallons(CARDS.flea_service, homeSqft);

// The server sends a blank rate when no one strength holds: another booked card mixes the product differently, or its registration
// or catalog rate does not match the card (server/utils/protocol-label-rate.js).
function rateWithheld(response, productId) {
  const blank = (list, rate) => (list || []).some((item) => String(item?.id) === String(productId) && rate(item) === '');
  return blank(response.cardRates, (item) => item.cardStartRate) || blank(response.products, (item) => item.labelUseRate && item.defaultRate);
}

// No rate goes on the record until the technician picks the gallons: never the catalog's in its place.
const NO_RATE = { rateInput: '', rateMethod: null };

function cardRow(row, response, plannedGallons) {
  const card = cardOf(response);
  const strength = card.strengths.find(([name]) => name.test(row.name))?.[1];
  if (!strength) return row;
  // The technician enters its amount.
  if (row.mixRate === '' || rateWithheld(response, row.productId)) return { ...row, ...NO_RATE, mixRate: '' };
  return {
    ...row, methodInput: 'spot_treatment', mixRate: String(strength), rateInput: row.rateInput ?? String(strength), amountUnit: row.dimension === 'weight' ? 'g' : 'fl_oz',
    ...(card.sharedTank && { sharedTank: true }),
    ...(plannedGallons && { plannedGallons, totalAmount: String(Math.floor(plannedGallons * strength * 100 + 1e-9) / 100) }),
  };
}

function fireAntRows(rows, response, home) {
  const sized = home.propertySizedAutofill
    ? applyPropertySizedSpecialtyRows(rows, { programKey: response.programKey, visitReason: 'fire_ant_service', ...home }) : rows;
  const lawn = Number(home.dosageHints?.lawnSqft);
  const size = lawn > 0 ? ` · ${lawn.toLocaleString('en-US')} sq ft${home.dosageHints.lawnSqftEstimated ? ' (estimate)' : ''}` : '';
  return sized.map((row) => ({ ...row, amountUnit: 'lb', rateNote: `2 lb per 1,000 sq ft${size}` }));
}

// What the nest takes is the technician's to say, and a honey bee referral takes nothing: every product the card names is there, off,
// at the card's own strength for a nest.
// Crosscheck and its surfactant are one tank here too: a tap on it, or on its gallons, brings both. With its strength withheld it has no gallons.
const inNestTank = (name, startRate) => houseMixKey(name) === 'surfactant' || (houseMixKey(name) === 'crosscheck' && Number(startRate) > 0);
const waspRow = (row, startRate) => ({ ...inOneUnit(row), ...NO_RATE, methodInput: 'spot_treatment', atNest: true, tapGallons: inNestTank(row.name, startRate), ...(startRate != null && { mixRate: String(startRate) }) });
const waspRows = (response, products, makeRow, visitId) => atMixedRate((response.pickerProducts || [])
  .map((item) => products.find((product) => String(product.id) === String(item?.id))).filter(Boolean)
  .map((product) => ({ ...waspRow(makeRow(product), cardRateRow(response, product).startRate), active: false })), visitId);

function ownLines({ rows, card, products, makeRow, home, visitId }) {
  if (isWaspCard(card)) return waspRows(card, products, makeRow, visitId);
  return card.programKey === 'pest' && card.matchedVisit?.reason === 'fire_ant_service' ? fireAntRows(rows, card, home) : null;
}

/** The sheet's rows. `rows`: the card's products. `home`: what sizes the spray. */
export function protocolRows({ rows, card: response, products, makeRow, home, blankStart, visitId = null }) {
  if (isRoachCard(response)) return roachRows({ rows, card: response, products, makeRow, home, blankStart, visitId });
  const own = ownLines({ rows, card: response, products, makeRow, home, visitId });
  if (own) return own;
  const card = cardOf(response);
  if (!card) return rows;
  const homeSqft = card.sqFtPerGallon ? Number(home?.dosageHints?.homeSqft) : 0;
  const sized = homeSqft > 0 && { sizeText: `Home ${homeSqft.toLocaleString('en-US')} sq ft` };
  if (!card.optional) return atMixedRate(rows.map((row) => ({ ...cardRow(row, response, sized ? floorGallons(card, homeSqft) : null), ...sized })), visitId);
  return atMixedRate(card.strengths.map(([name]) => products.find((product) => name.test(String(product?.name || '')))).filter(Boolean)
    .map((product) => ({ ...cardRow(makeRow(product), response, null), active: false })), visitId);
}
