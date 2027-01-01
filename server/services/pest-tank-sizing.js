// The home's size and the sprayer's band output, read by the close-out's own loader so the Job tab and the close-out agree, and the
// Taurus yearly count.
const db = require('../models/db');
const logger = require('./logger');
const { loadCloseoutDosageHints } = require('./closeout-dosage-hints');
const { taurusYearlyCount } = require('./taurus-yearly-count');

const SIZE_FIELDS = ['homeSqft', 'firstFloorSqft', 'firstFloorSource', 'linearFtPerimeter', 'linearFtSource', 'linearFtWithCage', 'feetUnknown', 'pestBand'];

/** Spread onto the visit card. Nothing on another service; an unknown size or count is null and the page says so. */
async function pestSizingForCard(facts, dbh = db, options = {}) {
  if (options.skip || facts.serviceLine !== 'pest') return {};
  try {
    const visit = await dbh('scheduled_services').where({ id: facts.serviceId }).first();
    if (!visit) return {};
    const [hints, taurusYearly] = await Promise.all([loadCloseoutDosageHints(dbh, visit), taurusYearlyCount(visit, { knex: dbh })]);
    return { pestSizing: { ...Object.fromEntries(SIZE_FIELDS.map((field) => [field, hints?.[field] ?? null])), taurusYearly } };
  } catch (err) {
    logger.warn(`[pest-tank-sizing] unavailable for ${facts.serviceId}: ${err?.code || err?.name || 'Error'}`);
    return {};
  }
}

// A row that only the work order's own product may fill (a new-construction pretreat) keeps that product.
const swapsToNavigator = (row) => row.product === 'Taurus SC' && row.generic === 'Navigator SC' && !/only when the work order names/.test(row.where);
const inNavigatorsName = (text) => text && JSON.parse(JSON.stringify(text).replaceAll('Taurus SC', 'Navigator SC'));

/** A protocol visit as it reads once Navigator is in stock: Navigator in place of Taurus, as the close-out opens (owner 2027-01-01). */
function withNavigatorInStock(visit, catalog) {
  const navigator = catalog.find((product) => product.name === 'Navigator SC' && Number(product.inventory_on_hand) > 0);
  if (!navigator || !visit?.mixRates?.some(swapsToNavigator)) return visit;
  const named = Object.fromEntries(['primary', 'secondary', 'lineMeta'].filter((key) => visit[key]).map((key) => [key, inNavigatorsName(visit[key])]));
  const mixRates = visit.mixRates.map((row) => (swapsToNavigator(row) ? { ...row, product: navigator.name, generic: undefined, epa: navigator.epa_reg_number } : row));
  return { ...visit, ...named, mixRates };
}

module.exports = { pestSizingForCard, withNavigatorInStock };
