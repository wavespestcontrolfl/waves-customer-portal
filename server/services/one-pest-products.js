'use strict';

// The products a visit sold for one pest offers on its cards: the ones whose own label names that pest (owner 2026-12-31, "Yes, all
// one-pest visits"). Its visit card's products show as well, and every other product stays in the search.
const { labelTreats } = require('../config/product-label-facts');

const PEST_OF_PROGRAM = { cockroach: 'german_roach', flea: 'flea', bed_bug: 'bed_bug', bee_wasp: 'wasp' };
// A card that treats another pest than its program's. In a vehicle only the card's own products: a label's home directions do not cover it.
const PEST_OF_CARD = {
  american_roach_exterior: 'outdoor_roach', vehicle_roach: 'vehicle', vehicle_roach_addon: 'vehicle',
  ant_service: 'ant', reservice_ants: 'ant', fire_ant_service: 'fire_ant', reservice_spiders: 'spider',
};
const pestOf = ({ programKey, reason }) => PEST_OF_CARD[reason] || PEST_OF_PROGRAM[programKey] || null;

/**
 * The ids of the products to offer, or null where nothing is held back: a general pest visit, one with a general pest add-on, or one
 * whose add-ons could not be read (`addons` null). `card` and each add-on: `{ programKey, reason }`.
 */
function ratedProductIds({ card, addons, catalogRows }) {
  const pest = pestOf(card);
  if (!pest || !addons) return null;
  const extra = addons.filter((addon) => pestOf(addon) || ['pest', 'specialty_pest'].includes(addon.programKey)).map(pestOf);
  if (extra.includes(null)) return null;
  const pests = new Set([pest, ...extra]);
  return catalogRows.filter((row) => labelTreats(row.epa_reg_number).some((named) => pests.has(named))).map((row) => row.id);
}

module.exports = { ratedProductIds };
