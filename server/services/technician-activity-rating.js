/**
 * The technician's 0-5 on-site activity rating (service_records.client_pest_rating):
 * who may enter it, what each number is called, and the first-visit default
 * (owner ruling 2026-09-24: a customer's first visit on a service line starts
 * at 5). Shared by the completion form, the picker gate, the recap and the
 * AI copy prompts so they all agree.
 */

const { savepointRead } = require('../utils/savepoint-read');
const { customerHasPriorVisitOnLine, isPerformedVisitOutcome } = require('./visit-history/performed-visits');

const FIRST_VISIT_DEFAULT_RATING = 5;

// What 0..5 are called (owner ruling 2026-09-24).
const ACTIVITY_SCALE_LABELS = Object.freeze(['None', 'Very Low', 'Low', 'Moderate', 'Elevated', 'High']);
// The same names in lower case, for AI copy prompts.
const ACTIVITY_SCALE_NAMES = Object.freeze(ACTIVITY_SCALE_LABELS.map((name) => name.toLowerCase()));

const DEFAULT_SETTINGS = Object.freeze({
  entryAllowed: true,
  enabledServiceLines: Object.freeze(['pest', 'mosquito']),
});

// Whether staff may enter the rating, and for which service lines. The saved
// choice lives in the pest_pressure_configs row; there is no screen that edits
// it. A missing table, a missing row or a failed read uses the defaults above.
async function loadActivityRatingSettings(knex) {
  const row = await savepointRead(knex, (k) => k('pest_pressure_configs')
    .where({ scope: 'global' })
    .first('allow_technician_client_rating_entry', 'enabled_service_lines'))
    .catch(() => null);
  if (!row) return DEFAULT_SETTINGS;
  return {
    entryAllowed: row.allow_technician_client_rating_entry === true,
    enabledServiceLines: Array.isArray(row.enabled_service_lines)
      ? row.enabled_service_lines
      : DEFAULT_SETTINGS.enabledServiceLines,
  };
}

// An empty line list means every line.
function activityRatingAllowed({ settings = null, serviceLine = null } = {}) {
  if (settings?.entryAllowed !== true) return false;
  const lines = Array.isArray(settings.enabledServiceLines) ? settings.enabledServiceLines : [];
  return lines.length === 0 || Boolean(serviceLine && lines.includes(serviceLine));
}

// The rating a completion should record. A rating the tech chose always
// wins. Otherwise — no rating, or the picker's untouched first-visit 5
// (re-checked here: another visit may have completed since the form opened)
// — it is the first-visit 5 unless the tech explicitly cleared it, nothing
// was performed, the rating isn't allowed, or this isn't the first performed
// visit. Callers pass the settings gate.
async function firstVisitDefaultRating({
  knex,
  clientPestRating,
  clientPestRatingCleared,
  clientPestRatingPrefilled,
  visitOutcome = 'completed',
  completionAllowsRating,
  settingsAllowRating = async () => false,
  customerId = null,
  serviceLine = null,
} = {}) {
  const untouchedPrefill = clientPestRatingPrefilled === true && clientPestRating === FIRST_VISIT_DEFAULT_RATING;
  if (clientPestRating != null && !untouchedPrefill) return clientPestRating;
  if (clientPestRatingCleared === true || !isPerformedVisitOutcome(visitOutcome) || !completionAllowsRating) return null;
  if (!(await settingsAllowRating())) return null;
  if (await customerHasPriorVisitOnLine(knex, { customerId, serviceLine })) return null;
  return FIRST_VISIT_DEFAULT_RATING;
}

// Serialized re-check for a completion that is about to record the
// first-visit default: inside the completion transaction, take a
// customer/service-line advisory lock (held to commit) and re-read history,
// so two first visits completing at the same instant can't both default —
// the second waits for the first to commit and then sees its record.
async function confirmFirstVisitUnderLock(trx, { customerId, serviceLine }) {
  if (!customerId) return false;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
    'pest-first-visit',
    `${customerId}:${serviceLine || ''}`,
  ]);
  return !(await customerHasPriorVisitOnLine(trx, { customerId, serviceLine }));
}

module.exports = {
  FIRST_VISIT_DEFAULT_RATING,
  ACTIVITY_SCALE_LABELS,
  ACTIVITY_SCALE_NAMES,
  loadActivityRatingSettings,
  activityRatingAllowed,
  firstVisitDefaultRating,
  confirmFirstVisitUnderLock,
};
