/**
 * Pure ($0, 0ms) deterministic post-processing for Fast Complete visit-note dictation.
 *
 * Adds verified customer-name respelling, spoken-money warnings, and tap-to-fix
 * suggestions without altering spoken pesticide doses, mixing rates, gate codes,
 * or field observations (which fast-complete-voice-fill parses natively).
 */
const { respellRecordName } = require('./name-spelling');
const { normalizeSpokenMoney } = require('./spoken-money');
const { buildDictationSuggestions } = require('./dictation-suggestions');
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

function formatVisitNoteTranscript(heardText, { recordName = null } = {}) {
  const heard = String(heardText || '').trim();
  if (!heard) return { payload: { text: '' }, cleaned: false, nameFixes: 0, moneyCount: 0, suggestionCount: 0 };

  const { text: respelled, fixes } = respellRecordName(heard, recordName || {});
  const money = normalizeSpokenMoney(respelled);
  const hasMoney = Boolean(money.changes.length || money.ambiguous.length);
  const suggestions = buildDictationSuggestions(respelled, { recordName, includeTimes: false });
  const cleaned = respelled !== heard;

  const payload = { text: respelled };
  if (cleaned) {
    payload.cleaned = true;
    payload.rawText = heard;
  }
  if (hasMoney) payload.money = { changes: money.changes, ambiguous: money.ambiguous };
  if (suggestions.length) payload.suggestions = suggestions;

  return {
    payload,
    cleaned,
    nameFixes: fixes.length,
    moneyCount: money.changes.length + money.ambiguous.length,
    suggestionCount: suggestions.length,
  };
}

module.exports = {
  loadVisitRecordName,
  formatVisitNoteTranscript,
};
