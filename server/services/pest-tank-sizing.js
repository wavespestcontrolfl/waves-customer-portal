// The home's size, read by the close-out's own loader so the Job tab and the close-out agree, and the Taurus yearly count.
const db = require('../models/db');
const logger = require('./logger');
const { loadCloseoutDosageHints } = require('./closeout-dosage-hints');
const { taurusYearlyCount } = require('./taurus-yearly-count');

/** Spread onto the visit card. Nothing on another service; an unknown size or count is null and the page says so. */
async function pestSizingForCard(facts, dbh = db, { skip = false } = {}) {
  if (skip || facts.serviceLine !== 'pest') return {};
  try {
    const visit = await dbh('scheduled_services').where({ id: facts.serviceId }).first();
    if (!visit) return {};
    const [hints, taurusYearly] = await Promise.all([loadCloseoutDosageHints(dbh, visit), taurusYearlyCount(visit, { knex: dbh })]);
    const { homeSqft = null, firstFloorSqft = null, linearFtPerimeter = null } = hints || {};
    return { pestSizing: { homeSqft, firstFloorSqft, linearFtPerimeter, taurusYearly } };
  } catch (err) {
    logger.warn(`[pest-tank-sizing] unavailable for ${facts.serviceId}: ${err?.code || err?.name || 'Error'}`);
    return {};
  }
}

module.exports = { pestSizingForCard };
