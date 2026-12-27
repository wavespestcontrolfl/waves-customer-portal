// client/src/lib/protocol-sheet-rows.js
//
// The visits whose visit card's products go on the pest lines (owner 2026-12-26): cockroach, flea and bed bug. The strengths are the
// card's own (server/config/protocols.json). What the card leaves to the technician is there, off until it is tapped.
import { isRoachCard, roachRows } from './roach-sheet-rows';

const PEST_LINE_PROGRAMS = ['cockroach', 'flea', 'bed_bug'];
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
export const onPestLines = (card) => PEST_LINE_PROGRAMS.includes(card?.programKey);
/** Whether the sheet lists products for this card, planned ones or not. */
export const listsProducts = (card) => isRoachCard(card) || Boolean(cardOf(card)?.optional);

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

/** The sheet's rows. `rows`: the card's products. `home`: what sizes the spray. */
export function protocolRows({ rows, card: response, products, makeRow, home, blankStart, visitId = null }) {
  if (isRoachCard(response)) return roachRows({ rows, card: response, products, makeRow, home, blankStart, visitId });
  const card = cardOf(response);
  if (!card) return rows;
  if (!card.optional) return rows.map((row) => cardRow(row, response, card.sqFtPerGallon ? floorGallons(card, home?.dosageHints?.homeSqft) : null));
  return card.strengths.map(([name]) => products.find((product) => name.test(String(product?.name || '')))).filter(Boolean)
    .map((product) => ({ ...cardRow(makeRow(product), response, null), active: false }));
}
