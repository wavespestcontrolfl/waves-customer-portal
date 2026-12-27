// client/src/lib/protocol-sheet-rows.js
//
// The visits whose visit card's products go on the pest lines (owner 2026-12-26): cockroach, flea, bed bug, tick, fire ant, and bee
// and wasp. The strengths are the card's own (server/config/protocols.json). What the card leaves to the technician is there, off
// until it is tapped.
import { applyPropertySizedSpecialtyRows } from './fast-complete-dosage';
import { inOneUnit } from './pest-sheet-rows';
import { cardRateRow } from './protocol-completion-defaults';
import { isRoachCard, roachRows } from './roach-sheet-rows';

const PEST_LINE_PROGRAMS = ['cockroach', 'flea', 'bed_bug', 'bee_wasp'];
// Cards of the general pest program with lines of their own.
const PEST_LINE_REASONS = ['tick_service', 'fire_ant_service'];
const MOST_PLANNED_GALLONS = 8;

// `optional`: what a follow-up may use, only where something live is found.
const CARDS = {
  flea_service: { strengths: [[/\bantapex\b/i, 10], [/\btekko\b/i, 0.66]], sharedTank: true, sqFtPerGallon: 1000 },
  flea_followup: { strengths: [[/\bonslaught\b/i, 0.5]], optional: true },
  bed_bug_treatment: { strengths: [[/\bcrossfire\b/i, 13], [/\bantapex\b/i, 20]] },
  bed_bug_followup: { strengths: [[/\bcrossfire\b/i, 13], [/\bantapex\b/i, 20]], optional: true },
};
const cardOf = (response) => CARDS[response?.matchedVisit?.reason] || null;

/** Whether a visit's products show on the pest lines. */
export const onPestLines = (card) => PEST_LINE_PROGRAMS.includes(card?.programKey)
  || PEST_LINE_REASONS.includes(card?.matchedVisit?.reason ?? card?.visitReason);
const isWaspCard = (card) => card?.programKey === 'bee_wasp';
/** Whether the sheet lists products for this card, planned ones or not. */
export const listsProducts = (card) => isRoachCard(card) || isWaspCard(card) || Boolean(cardOf(card)?.optional);

// The half gallons that cover the home's floors; null when its size is not known.
function floorGallons(card, homeSqft) {
  const gallons = Math.round((Number(homeSqft) / card.sqFtPerGallon) * 2) / 2;
  return gallons > 0 ? Math.min(gallons, MOST_PLANNED_GALLONS) : null;
}

// The server sends a blank rate when no one strength holds: another booked card mixes the product differently, or its registration
// or catalog rate does not match the card (server/utils/protocol-label-rate.js).
function rateWithheld(response, productId) {
  const blank = (list, rate) => (list || []).some((item) => String(item?.id) === String(productId) && rate(item) === '');
  return blank(response.cardRates, (item) => item.cardStartRate) || blank(response.products, (item) => item.labelUseRate && item.defaultRate);
}

function cardRow(row, response, plannedGallons) {
  const card = cardOf(response);
  const strength = card.strengths.find(([name]) => name.test(row.name))?.[1];
  if (!strength) return row;
  // The technician enters its amount.
  if (row.mixRate === '' || rateWithheld(response, row.productId)) return { ...row, mixRate: '' };
  return {
    ...row, methodInput: 'spot_treatment', mixRate: String(strength), amountUnit: row.dimension === 'weight' ? 'g' : 'fl_oz',
    ...(card.sharedTank && { sharedTank: true }),
    ...(plannedGallons && { plannedGallons, totalAmount: String(Math.round(plannedGallons * strength * 100) / 100) }),
  };
}

// The half gallons that cover the lawn at the card's gallon for each 1,000 sq ft, rounded down so the mix never goes over its rate; a
// small lawn in tenths. Null when its size is not known.
function lawnGallons({ propertySizedAutofill, dosageHints }) {
  const gallons = propertySizedAutofill ? Number(dosageHints?.lawnSqft) / 1000 : 0;
  const step = gallons >= 1 ? 2 : 10;
  return Math.floor(gallons * step + 1e-9) / step || null;
}

// Crosscheck and Tekko Pro go in one tank, over the yard and not around the home.
function tickRows(rows, home) {
  const plannedGallons = lawnGallons(home);
  return rows.map((row) => ({
    ...row, sharedTank: true, methodInput: 'spot_treatment', amountUnit: 'fl_oz', sprayedSqft: Number(home.dosageHints?.lawnSqft) || null,
    ...(plannedGallons && Number(row.mixRate) > 0 && { plannedGallons, totalAmount: String(Math.round(plannedGallons * row.mixRate * 100) / 100) }),
  }));
}

function fireAntRows(rows, response, home) {
  const sized = home.propertySizedAutofill
    ? applyPropertySizedSpecialtyRows(rows, { programKey: response.programKey, visitReason: 'fire_ant_service', ...home }) : rows;
  const lawn = Number(home.dosageHints?.lawnSqft);
  const size = lawn > 0 ? ` · ${lawn.toLocaleString('en-US')} sq ft` : '';
  return sized.map((row) => ({ ...row, amountUnit: 'lb', rateNote: `2 lb per 1,000 sq ft${size}` }));
}

// What the nest takes is the technician's to say, and a honey bee referral takes nothing: every product the card names is there, off,
// at the card's own strength for a nest.
const DUST = /\bdust\b/i;
function waspRow(row, startRate) {
  if (DUST.test(row.name)) return { ...row, amountUnit: 'g', rateNote: '2 to 3 g per sq yd' };
  return { ...inOneUnit(row), methodInput: 'spot_treatment', sprayedSqft: null, ...(startRate != null && { mixRate: String(startRate) }) };
}
const waspRows = (response, products, makeRow) => (response.pickerProducts || [])
  .map((item) => products.find((product) => String(product.id) === String(item?.id))).filter(Boolean)
  .map((product) => ({ ...waspRow(makeRow(product), cardRateRow(response, product).startRate), active: false }));

function ownLines({ rows, card, products, makeRow, home }) {
  if (isWaspCard(card)) return waspRows(card, products, makeRow);
  const reason = card.programKey === 'pest' ? card.matchedVisit?.reason : null;
  if (reason === 'tick_service') return tickRows(rows, home);
  return reason === 'fire_ant_service' ? fireAntRows(rows, card, home) : null;
}

/** The sheet's rows. `rows`: the card's products. `home`: what sizes the spray. */
export function protocolRows({ rows, card: response, products, makeRow, home, blankStart, visitId = null }) {
  if (isRoachCard(response)) return roachRows({ rows, card: response, products, makeRow, home, blankStart, visitId });
  const own = ownLines({ rows, card: response, products, makeRow, home });
  if (own) return own;
  const card = cardOf(response);
  if (!card) return rows;
  if (!card.optional) return rows.map((row) => cardRow(row, response, card.sqFtPerGallon ? floorGallons(card, home?.dosageHints?.homeSqft) : null));
  return card.strengths.map(([name]) => products.find((product) => name.test(String(product?.name || '')))).filter(Boolean)
    .map((product) => ({ ...cardRow(makeRow(product), response, null), active: false }));
}
