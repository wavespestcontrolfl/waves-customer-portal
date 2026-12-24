/**
 * Pure ($0, 0ms) deterministic post-processing for Fast Complete visit-note dictation.
 *
 * Applies verified customer-name respelling (greeting / full-name positions only)
 * and the "non-repellent" mishearing fix, with rawText undo support, without running SMS money or suggestion heuristics
 * that could collide with pesticide doses, mixing rates, or field observations.
 */
const { respellRecordName } = require('./name-spelling');
const { isTechnicianRequest, technicianCurrentVisitFilter } = require('../services/technician-visit-scope');

async function loadVisitRecordName(serviceId, knex, req = null) {
  if (!serviceId || typeof knex !== 'function') return null;
  try {
    let query = knex('scheduled_services')
      .join('customers as c', 'c.id', 'scheduled_services.customer_id')
      .where('scheduled_services.id', String(serviceId));
    if (req && isTechnicianRequest(req)) {
      query = technicianCurrentVisitFilter(req, query);
    }
    const row = await query.first('c.first_name', 'c.last_name');
    if (!row) return null;
    return { firstName: row.first_name || '', lastName: row.last_name || '' };
  } catch {
    return null;
  }
}

// The transcriber writes "non-repellent" as "now repellent" (or "navi repellent"), which names the opposite
// kind of product. Word hints did not stop it in 11 replays (2026-12-22). Only spaces may sit between the
// two words: "applied now, repellent outside" is two thoughts.
const MISHEARD_NON_REPELLENT_RE = /\b(n)(?:ow|avi) +(repell[ea]nts?)\b/gi;

function fixNonRepellent(text) {
  return text.replace(MISHEARD_NON_REPELLENT_RE, (_match, n, word) => `${n}on-${word.toLowerCase().replace('ant', 'ent')}`);
}

function formatVisitNoteTranscript(heardText, { recordName = null } = {}) {
  const heard = String(heardText || '').trim();
  if (!heard) return { payload: { text: '' }, cleaned: false, nameFixes: 0 };

  const { text: respelled, fixes } = respellRecordName(fixNonRepellent(heard), recordName || {});
  const cleaned = respelled !== heard;

  const payload = { text: respelled };
  if (cleaned) {
    payload.cleaned = true;
    payload.rawText = heard;
  }

  return {
    payload,
    cleaned,
    nameFixes: fixes.length,
  };
}

module.exports = {
  loadVisitRecordName,
  formatVisitNoteTranscript,
};
