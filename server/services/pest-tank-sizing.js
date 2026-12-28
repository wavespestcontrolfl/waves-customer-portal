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

/**
 * The visit's protocol with Taurus at Low alone when this home has no room for a High application this year, or its count is not
 * known. Cut once, here, so the mix sheet, Diagnose, the spoken sheet and Waves AI never offer another strength than each other.
 */
function withinTaurusYear(procedure, { pestSizing } = {}) {
  if (!procedure?.mixRates || pestSizing?.taurusYearly?.eligibleHigh === true) return procedure;
  const lowOnly = ({ tankSteps: _steps, highNote: _note, ...row }) => ({ ...row, perGallon: { amount: row.perGallon.amount, unit: row.perGallon.unit } });
  return { ...procedure, mixRates: procedure.mixRates.map((row) => (/^taurus/i.test(row.product) && row.perGallon?.amountMax ? lowOnly(row) : row)) };
}

module.exports = { pestSizingForCard, withinTaurusYear };
