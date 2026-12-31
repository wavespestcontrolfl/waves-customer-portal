// A repeat call and the open lead it belongs to, when only the last name was heard differently.
const { applyOpenLeadPredicate } = require('./lead-statuses');
const { buildTriageItem } = require('./call-routing-gates');
const { lockTriageCall, syncCallReviewStatus } = require('../utils/triage-locks');
const { primaryServiceInterest } = require('../utils/lead-service-interest');
const { properCase } = require('../utils/name-case');
const { safeErrorToken } = require('../utils/sentry-scrub');
const { concreteServiceText } = require('../utils/workable-lead-signal');
const { normalizeNamePart, sameSpokenFirstName, spokenFirstNameVariants } = require('../utils/name-match');

const CARD = 'last_name_heard_differently';

function surnameHeardDifferently(extracted, lead) {
  const [first, leadFirst] = [extracted.first_name, lead.first_name].map(normalizeNamePart);
  const [last, leadLast] = [extracted.last_name, lead.last_name].map(normalizeNamePart);
  return Boolean(first && leadFirst && last && leadLast && last !== leadLast && sameSpokenFirstName(first, leadFirst));
}
// The lead keeps the surname it has; the office confirms which one is right. Judged on the locked row this call reused.
const surnameConfirmReasons = (extracted, lockedLead, via) => (
  ['phone', 'same_call_stamp'].includes(via) && lockedLead && surnameHeardDifferently(extracted, lockedLead) ? [CARD] : []);

// The open lead a repeat call belongs to when the transcript heard another surname ("Dell", then "Tell"), or null.
// Owner 2026-12-30: same phone, first name and service is one lead. First names keep the fixed list (no sound-alikes).
// Two open leads for that first name on the phone are two people until someone says otherwise. The lookup asks this,
// and the write asks it again under the row lock.
async function repeatCallLeadId(database, { phone, firstName, lastName, services }) {
  if (!phone || !firstName || !lastName || !services?.length) return null;
  const variants = spokenFirstNameVariants(normalizeNamePart(firstName));
  const open = await applyOpenLeadPredicate(database('leads').where({ phone }).whereNull('deleted_at'))
    .whereRaw("LOWER(REGEXP_REPLACE(first_name, '[^a-zA-Z0-9]', '', 'g')) = ANY(?::text[])", [variants])
    .limit(2).select('id', 'first_name', 'last_name', 'service_interest');
  // "other" or "unknown" names no service, so two of them are not the same one.
  const primary = (label) => concreteServiceText(primaryServiceInterest(label)).toLowerCase();
  const fits = open.length === 1 && surnameHeardDifferently({ first_name: firstName, last_name: lastName }, open[0])
    && services.map(primary).filter(Boolean).includes(primary(open[0].service_interest));
  return fits ? open[0].id : null;
}
// The lookup's last step: a lead that matched without the surname exception always wins. `query` keeps the caller's own
// eligibility rules on the row.
async function orRepeatCallLead(compatible, query, database, call) {
  if (compatible) return compatible;
  const id = await repeatCallLeadId(database, call);
  return id ? query.clone().where({ id }).first() : null;
}
// The labels a call like this one can leave on its lead: the lead writer's own, and what the recurring rule turns it
// into when the booking pass backfills service_interest.
function repeatCallServices(extracted, service, recurringDefault) {
  if (!service) return [];
  const program = recurringDefault({ ...extracted, matched_service: service, specific_service_name: service });
  return [...new Set([service, program.matched_service, program.specific_service_name].filter(Boolean))];
}

const sameSurname = (a, b) => Boolean(normalizeNamePart(a)) && normalizeNamePart(a) === normalizeNamePart(b);

// Card work for one call, under its triage lock and only while this pass still holds the call. A failure fails the pass
// into the capped retry, which finds this lead again by the call's stamp.
async function withCallCards(conn, { callLogId, procToken }, work) {
  try {
    return await conn.transaction(async (trx) => {
      await lockTriageCall(trx, callLogId);
      const held = await trx('call_log').where({ id: callLogId, processing_token: procToken }).forUpdate().first('id');
      return held ? work(trx, trx('triage_items').where({ call_log_id: callLogId, reason_code: CARD })) : [];
    });
  } catch (err) {
    // Fixed text only: a database error can carry the names it was given.
    const failed = new Error(`surname card not saved: ${safeErrorToken(err?.code) || safeErrorToken(err?.name) || 'error'}`);
    failed.abortProcessing = true;
    throw failed;
  }
}

// Closes the call's open card. One someone is working on is never touched.
async function closeOpenCard(trx, callLogId, cards) {
  const closed = await cards.where({ status: 'open' }).update({
    status: 'resolved', resolution_source: 'auto', resolution_note: 'Superseded — the last name heard now needs no check.',
    resolved_at: new Date(), updated_at: new Date(),
  });
  if (closed) await syncCallReviewStatus(trx, callLogId);
  return [];
}

// The Needs Review card for that surname: one per call. A reprocess that hears another surname refreshes an open card;
// one that hears the lead's own surname, or the same two surnames a person already settled for this lead, closes it.
// Returns the reasons that keep the call open for review.
async function fileSurnameCard(conn, { reasons, written, lead, callLogId, extracted, extraction, procToken }) {
  if (!written || !(reasons.length || sameSurname(extracted.last_name, lead?.last_name))) return [];
  return withCallCards(conn, { callLogId, procToken }, async (trx, cards) => {
    const settled = await cards.clone().where({ resolution_source: 'human' }).whereIn('status', ['resolved', 'dismissed']).select('payload');
    if (!reasons.length || settled.some(({ payload }) => String(payload?.lead_id) === String(lead.id)
      && sameSurname(payload.heard_last_name, extracted.last_name) && sameSurname(payload.lead_last_name, lead.last_name))) {
      return closeOpenCard(trx, callLogId, cards);
    }
    await trx('triage_items').insert(buildTriageItem({
      callLogId, flag: CARD, severity: 'advisory',
      extraction: extraction || { meta: { call_summary: extracted.call_summary || null } },
      extraPayload: { lead_id: lead.id, heard_last_name: properCase(extracted.last_name), lead_last_name: lead.last_name },
    })).onConflict(trx.raw('(call_log_id, reason_code) WHERE status IN (\'open\', \'in_progress\')'))
      .merge(['payload', 'summary', 'updated_at']).where('triage_items.status', 'open');
    return reasons;
  });
}

// A reprocess that moved the call off the lead an earlier pass joined: that lead's card no longer describes this call.
async function closeFormerLeadSurnameCard(conn, { callLogId, formerLeadId, leadId, procToken }) {
  if (!formerLeadId || String(formerLeadId) === String(leadId)) return;
  await withCallCards(conn, { callLogId, procToken }, (trx, cards) => (
    closeOpenCard(trx, callLogId, cards.whereRaw("payload->>'lead_id' = ?", [String(formerLeadId)]))));
}

module.exports = {
  surnameConfirmReasons, repeatCallLeadId, orRepeatCallLead, repeatCallServices, fileSurnameCard, closeFormerLeadSurnameCard,
};
