/**
 * Cancel notice for New Appointment.
 *
 * 2026-10-30: a new lead agreed a visit on a 12:52 AM call that did not book (a "time unclear" card asking the office to
 * book it). At 7:08 AM she called back and canceled. Nothing was booked yet, so nothing was removed; the cancel filed a
 * cancellation_request card under the same "time unclear" label, and the 12:52 card stayed open. At 11:22 the office
 * booked her from New Appointment, which showed nothing about the cancel.
 *
 * latestCancelCall (GET /admin/schedule/cancel-call-notice) answers the customer's latest real conversation in the last
 * 14 days when that call's newest cancel card still stands, so the form can show "Canceled on a call" before the office
 * saves. A warning only: the booking route never reads it, and it never texts, emails, changes a visit or closes a card.
 * Closing the stale booking cards automatically was tried and dropped (#7152 Codex r1-r2): which address, which
 * services and whose authority a cancel covers is the office's call, so the cards stay for a person.
 */

const db = require('../models/db');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { parseExtraction, isRealConversation } = require('./call-held-visits');

const CANCEL_REASON = 'cancellation_request';
const NOTICE_WINDOW_DAYS = 14;
const NOTICE_SCAN_LIMIT = 20;
// A dismissed cancel card was thrown out (a rejected transcript, or a person who judged it not a cancel).
const COUNTED_CANCEL_CARD_STATUSES = ['open', 'in_progress', 'resolved'];
const DAY_MS = 86400 * 1000;

const realConversation = (call) => isRealConversation(call, parseExtraction(call.ai_extraction_enriched) || {});

/**
 * The customer's latest real conversation in the last 14 days, when the newest cancel card on that call was not
 * dismissed; else null. Voicemails and spam are skipped, even ones marked processed. A later real conversation
 * (inbound or outbound) hides it: the cancel is no longer the customer's latest word.
 * `phone` also reads the calls with that number: a caller may be linked to no customer (call-contact-since.js).
 * @returns {Promise<null|{callId:string, at:string, summary:string|null}>}
 */
async function latestCancelCall(customerId, { now = new Date(), phone = null } = {}) {
  // An id typed in capitals is the same id to the database, so it has to be to the comparison below.
  return (await latestCancelCalls([{ customerId: customerId && String(customerId).toLowerCase(), phone }], { now }))[0];
}

// The same answer for each of `people` ([{ customerId, phone }]), in their order, read together.
async function latestCancelCalls(people, { now = new Date() } = {}) {
  const customerIds = [...new Set(people.map((person) => person.customerId).filter(Boolean))];
  const phones = [...new Set(people.map((person) => person.phone).filter(Boolean))];
  if (!customerIds.length && !phones.length) return people.map(() => null);
  const calls = await db('call_log')
    .where({ processing_status: 'processed' })
    .where((q) => {
      if (customerIds.length) q.whereIn('customer_id', customerIds);
      if (phones.length) q.orWhereIn('from_phone', phones).orWhereIn('to_phone', phones);
    })
    .where('created_at', '>=', new Date(now.getTime() - NOTICE_WINDOW_DAYS * DAY_MS))
    .modify((qb) => whereNotSandboxCall(qb))
    .orderBy('created_at', 'desc')
    .select('id', 'customer_id', 'from_phone', 'to_phone', 'created_at', 'processing_status', 'answered_by');
  const recentOf = ({ customerId, phone }) => calls
    .filter((call) => (customerId && call.customer_id === customerId) || (phone && [call.from_phone, call.to_phone].includes(phone)))
    .slice(0, NOTICE_SCAN_LIMIT);
  const recent = people.map(recentOf);
  const cardByCall = await newestCancelCards([...new Set(recent.flat().map((call) => call.id))]);
  const counted = (call) => COUNTED_CANCEL_CARD_STATUSES.includes(cardByCall.get(call.id)?.status);
  // The long part of a call is read only for people with a cancel card that stands: nobody else can have a notice.
  const standing = recent.map((theirs) => (theirs.some(counted) ? theirs : []));
  const extractionById = await extractionsOf(standing.flat().map((call) => call.id));
  return standing.map((theirs) => {
    const latest = theirs.find((call) => realConversation({ ...call, ai_extraction_enriched: extractionById.get(call.id) }));
    if (!latest || !counted(latest)) return null;
    return { callId: latest.id, at: new Date(latest.created_at).toISOString(), summary: cardByCall.get(latest.id).summary || null };
  });
}

// Call id -> its newest cancel card, which decides (a reprocess can file a second one; a dismissal of the newer one wins).
async function newestCancelCards(callIds) {
  const cards = callIds.length ? await db('triage_items')
    .whereIn('call_log_id', callIds)
    .where({ reason_code: CANCEL_REASON })
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .select('call_log_id', 'summary', 'status') : [];
  return new Map(cards.map((card) => [card.call_log_id, card]));
}

async function extractionsOf(callIds) {
  const rows = callIds.length ? await db('call_log').whereIn('id', [...new Set(callIds)]).select('id', 'ai_extraction_enriched') : [];
  return new Map(rows.map((row) => [row.id, row.ai_extraction_enriched]));
}

module.exports = { latestCancelCall, latestCancelCalls };
