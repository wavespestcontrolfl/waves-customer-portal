const express = require('express');
const router = express.Router();
const db = require('../models/db');
const ClickGuard = require('../services/review-click-guard');
const TwilioService = require('../services/twilio');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { findKnownCallerCustomer } = require('../utils/known-caller-phone');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const { isTechnicianRequest, technicianCustomerIdsSubquery } = require('../services/technician-visit-scope');
const {
  ownRouteOnly, readsAllMessages, officeMessagesAccess, mayMessageCustomer, closedProfiles, anyStillWaiting,
} = require('../services/tech-messages');
const { technicianLinkStep, technicianTextLinkRefusal, ownRouteCustomerIds, productLabelLinks } = require('../services/tech-quick-links');
const { isTechnicianHiddenText, draftHasCardDetails } = require('../services/tech-visit-texts');
const { hidePayerHoldsFromNonAdmin } = require('../services/payer-invoice-sms');
const { hideRecruitingThreadsFromNonAdmin, isRecruitingPhone, isRecruitingMessageType } = require('../utils/recruiting-thread-scope');
const { resolveLocation } = require('../config/locations');
const { applyListSearch } = require('../services/list-search-sql');
const { readTypedSearch, wherePeriod } = require('../services/typed-search');
const logger = require('../services/logger');
const { respellRecordName } = require('../utils/name-spelling');
const MODELS = require('../config/models');
const { dispatchWithFallback } = require('../services/llm/call');
const { normalizePhone, phoneMatchDigits, phoneIdentityKey } = require('../utils/phone');
const { lockSmsPhone } = require('../utils/customer-comms-lock');
const {
  draftIdSql,
  draftReplyToMessageIdSql,
  inboundSmsReceiptProjectionSql,
  loadPriorOutboundBodies,
  canonicalSmsLegacyLinkSql,
  canonicalSmsAddressProjectionSql,
} = require('../services/sms-response-policy');
const {
  loadPendingSmsConversations, openInboxRows, waitsFor, NEEDS_REPLY_SINCE, OFFICE_NEEDS_REPLY_READ_MAX_DAYS,
} = require('../services/sms-pending-conversations');
const { loadComposerThreadSupplement } = require('../services/communications-thread-context');
const { logPage } = require('../services/inbox-preview');
const { resolveStaffTextMedia } = require('../services/sms-media');
const { alertTwilioFailure } = require('../services/twilio-failure-alerts');
const { placeBridgeCall } = require('../services/call-bridge');
const { etDateString, etParts } = require('../utils/datetime-et');
const { ARRIVAL_WINDOW_MINUTES } = require('../utils/sms-time-format');
const { buildRescheduleLink } = require('../services/reschedule-link');
const { DISPATCH_OWNED_PENDING_SOURCE_ACTIONS, isUnreviewedDispatchOwned } = require('../services/call-booking-source-actions');
const { normalizePhone: normalizeCompliancePhone, phoneHash } = require('../services/messaging/compliance-contact-checks');
const { isEnabled, homeLineLive } = require('../config/feature-gates');
const {
  SUGGEST_WORKFLOW,
  parkThreadSuggestions,
  createReplyHoldingReservation,
  settleReplyHoldingReservation,
  reopenScheduledSuggestions,
  ignoreParkedSuggestions,
  sweepStaleSuggestionsAfterReply,
  lockSuggestThread,
  suggestionAnchorIsStale,
  supersedeStaleDecision,
} = require('../services/sms-suggest-mode');
const autoSendExecutor = require('../services/sms-auto-send');
const { gratitudeClaimsPossible } = require('../services/sms-gratitude-context');
const { unansweredClaimsPossible } = require('../services/sms-unanswered-reply');
const { cancelScheduledSmsRow } = require('../services/scheduled-sms-cancel');
const { scheduleCustomerSms } = require('../services/scheduled-sms-queue');
const {
  excludeUnresolvedSendReservations,
  releaseById: releaseReservationById,
  reserveForRequest,
} = require('../services/messaging/review-ask-reservation');

// Technician texting scope (owner 2026-10-02, codex #5568 r2 P1): a technician
// reads and sends texts only with customers on their own current/recent
// route. 404 (not 403) when a named customer is out of scope — existence must
// not leak. Admins are unscoped. A technician who may use office messages
// (owner 2026-12-22, services/tech-messages.js) texts every customer and a
// number with no customer behind it.
async function technicianCustomerGuard(req, res, customerId) {
  if (!isTechnicianRequest(req)) return true;
  if (!customerId) {
    if (readsAllMessages(req)) return true;
    res.status(403).json({ error: 'Pick the customer first — technicians text customers on their own route', code: 'TECHNICIAN_SCOPE' });
    return false;
  }
  if (!(await mayMessageCustomer(req, customerId))) {
    res.status(404).json({ error: 'Customer not found' });
    return false;
  }
  return true;
}

// The same for a text, which may carry a customer's personal link only while technicians may text those.
async function technicianTextGuard(req, res, customerId, text) {
  if (!(await technicianCustomerGuard(req, res, customerId))) return false;
  const error = await technicianTextLinkRefusal(req, text);
  if (error) res.status(403).json({ error, code: 'TECHNICIAN_SCOPE' });
  return !error;
}

async function messagesForTechnician(conn, rows) {
  const shown = rows.filter((row) => !isTechnicianHiddenText(row));
  const pieces = await require('../services/tech-visit-texts').numberPieces(conn, shown.map((row) => ({
    from: row.direction === 'inbound' ? row.effective_contact_phone || row.contact_phone : null, body: row.body, at: row.created_at, sid: row.twilio_sid })));
  return shown.filter((_row, i) => !pieces[i]);
}

// A technician's search is answered from the texts they may read, so a hidden one neither matches nor counts. Newest first, a
// batch at a time, each starting after the last row read (compared in the database, which keeps finer times than a JS date).
// `pendingIds`: the texts the "needs a reply" list puts ahead of the rest.
const SEARCH_BATCH = 500;
const pendingRank = (id) => `CASE WHEN ${id} = ANY (?::uuid[]) THEN 1 ELSE 0 END`;
async function* readableMatches(matches, pendingIds = []) {
  const next = matches.orderBy('messages.created_at', 'desc').orderBy('messages.id', 'desc').limit(SEARCH_BATCH);
  let batch = await next.clone();
  while (batch.length) {
    yield await messagesForTechnician(db, batch);
    if (batch.length < SEARCH_BATCH) return;
    batch = await next.clone().whereRaw(
      `(${pendingRank('messages.id')}, messages.created_at, messages.id) < (SELECT ${pendingRank('id')}, created_at, id FROM messages WHERE id = ?)`,
      [pendingIds, pendingIds, batch.at(-1).id],
    );
  }
}

// The contacts whose texts match a search, for a whereIn: a subquery, or a technician's list.
async function matchedPeers(req, matches, { peerSql, contactPhoneSql }) {
  if (!isTechnicianRequest(req)) return { peers: matches.select(db.raw(peerSql)) };
  const peers = new Set();
  for await (const rows of readableMatches(matches.select(
    'messages.id', 'messages.body', 'messages.message_type', 'messages.metadata', 'messages.direction', 'messages.created_at', 'messages.twilio_sid',
    'conversations.contact_phone', db.raw(`${contactPhoneSql} as effective_contact_phone`), db.raw(`${peerSql} as peer`),
  ))) for (const { peer } of rows) if (peer) peers.add(peer);
  return { peers: [...peers] };
}

async function logPageRows(req, query, { searchTerm, pendingIds, limit, offset }) {
  if (!searchTerm || !isTechnicianRequest(req)) return query.orderBy('messages.created_at', 'desc').orderBy('messages.id', 'desc').limit(limit).offset(offset);
  const page = [];
  let skip = offset;
  for await (const rows of readableMatches(query, pendingIds)) {
    page.push(...rows.slice(skip, skip + limit - page.length));
    skip = Math.max(0, skip - rows.length);
    if (page.length >= limit) break;
  }
  return page;
}

router.use(adminAuthenticate, requireTechOrAdmin);

const ADMIN_PHONE_RAW = '9415993489';
const ADMIN_PHONES = [
  `+1${ADMIN_PHONE_RAW}`, `1${ADMIN_PHONE_RAW}`, ADMIN_PHONE_RAW,
  ...(process.env.ADAM_PHONE ? [process.env.ADAM_PHONE] : []),
];
const DEFAULT_SMS_LOG_LIMIT = 500;
const MAX_SMS_LOG_LIMIT = 500;
// A search word also finds texts by kind ("reminder", "review requests") and by
// direction ("inbound"). Whole words only, so a customer named Bill never pulls
// in billing texts. Each SQL receives the word as %word%.
const SMS_KIND_SEARCH_SQLS = [
  "regexp_replace(lower(btrim(?::text, '%')), 's$', '') = ANY (string_to_array(regexp_replace(COALESCE(messages.message_type, ''), 's(_|$)', '\\1', 'g'), '_'))",
  "lower(btrim(?::text, '%')) = messages.direction",
];

function notifyTwilioFailure(payload) {
  void alertTwilioFailure(payload).catch((alertErr) => {
    logger.error(`[twilio-alerts] async notification failed: ${alertErr.message}`);
  });
}

function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

// Guards raw query params destined for uuid columns — a malformed string
// makes Postgres throw a cast error instead of returning no rows.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function maskPhone(value) {
  const digits = phoneDigits(value);
  return digits ? `***${digits.slice(-4)}` : 'unknown';
}

function parsePositiveInt(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function normalizePhoneLast10(value) {
  const digits = phoneDigits(value);
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function parseJson(value, fallback = {}) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeReplyForComparison(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

// Shared by the immediate /sms and /schedule-sms routes: an Agent Review
// draft may only resolve a decision the sender actually owns — pending,
// phone-matched through its inbound sms_log or customer record, and (when a
// customer is selected) belonging to that customer.
// expectedSuggestedMessage is set only by the Intelligence Bar's card (sendSmsFromBar): the card showed that exact draft, so a
function decisionMatchesRecipientAndDraft(decision, sentPhoneLast10, trustedCustomerId, expectedSuggestedMessage) {
  const decisionPhoneMatches = sentPhoneLast10 && [
    decision?.sms_from_phone,
    decision?.sms_to_phone,
    decision?.customer_phone,
  ].some((phone) => normalizePhoneLast10(phone) === sentPhoneLast10);
  const customerMatches = !trustedCustomerId || decision?.customer_id === trustedCustomerId;
  if (!(decision?.id && customerMatches && decisionPhoneMatches)) return false;
  return !(typeof expectedSuggestedMessage === 'string' && decision.suggested_message !== expectedSuggestedMessage);
}

// card whose stored draft is anything else reads as handled elsewhere.
async function verifyAgentDecisionForSend({ agentDecisionId, to, trustedCustomerId, outgoingBody, expectedSuggestedMessage, fromNumber = null, resolveSender = null }) {
  try {
    const sentPhoneLast10 = normalizePhoneLast10(to);
    const richLead = require('../services/sms-rich-lead-drafter');
    // A scheduling or rich-lead card whose gate was rolled back is not sendable;
    // it reads as no pending decision.
    const decision = await richLead.excludeGatedRichLeadDrafts(
      require('../services/sms-suggest-mode').excludeGatedSchedulingSuggestions(
        db('agent_decisions as ad')
          .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
          .leftJoin('customers as c', 'ad.customer_id', 'c.id')
          .where({ 'ad.id': agentDecisionId, 'ad.status': 'pending_review' }),
        'ad',
      ),
      'ad',
    )
      .select(
        'ad.id',
        'ad.workflow',
        'ad.customer_id',
        'ad.sms_log_id',
        'ad.suggested_message',
        'ad.input_snapshot',
        'ad.prompt_version',
        'ad.created_at',
        's.created_at as inbound_created_at',
        's.from_phone as sms_from_phone',
        's.to_phone as sms_to_phone',
        's.message_body as inbound_message',
        'c.phone as customer_phone',
      )
      .first();
    if (!decisionMatchesRecipientAndDraft(decision, sentPhoneLast10, trustedCustomerId, expectedSuggestedMessage)) return null;
    if (decision.workflow === richLead.WORKFLOW && !(await richLead.verifyLeadDecisionForSend({ decision, to, trustedCustomerId, fromNumber, resolveSender }))) return null;

    // House rule at the send boundary: check the OUTGOING body — the text
    // that will actually reach the customer — not the stored suggestion.
    // (The former price-quote refusal here is retired — owner ruling
    // 2026-07-30, house_voice_v10: real dollar amounts from the customer's
    // BILLING facts may be texted. The operator reviewing the card is the
    // gate; the drafter's verifier checks every figure against the facts
    // block; auto-send still refuses amount-bearing drafts.)

    // STALENESS: a card is only sendable while its anchoring inbound is
    // still the newest customer message on the thread. Drafting lanes that
    // never publish (scheduling, escalation, withheld/priced drafts, LLM
    // latency, failures) leave older cards pending — this send-time check is
    // the one gate that covers every lane. Verification failure 409s with a
    // "refresh the thread" message, which is exactly right here.
    if (decision.inbound_created_at) {
      const threadLast10 = normalizePhoneLast10(decision.sms_from_phone) || sentPhoneLast10;
      const newerInbound = await db('sms_log')
        // an applicant's hiring reply on a shared phone is not "the thread moved on" (PR #4623 r31)
        .modify((qb) => require('../utils/recruiting-thread-scope').excludeRecruitingSmsLog(qb, 'message_type'))
        .where({ direction: 'inbound' })
        .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [threadLast10])
        .where('created_at', '>', decision.inbound_created_at)
        .whereNot('id', decision.sms_log_id)
        .first('id');
      if (newerInbound) {
        logger.info(`[agent-review] decision ${decision.id} is stale (newer inbound on thread) — refusing send`);
        // Retire it now, guardedly — otherwise a newer inbound whose own lane
        // produced no replacement card (withheld draft, reaction, failure)
        // leaves this card resurfacing after every "refresh" 409, forever.
        await require('../services/sms-suggest-mode').supersedeStaleDecision({ decisionId: decision.id });
        return null;
      }
    }

    // Every send-time revalidation of the decision's CONTENT lives in one
    // service (PR #5119 follow-up #6): the OPEN TIMES recheck (a
    // reviewer-edited body is matched to the persisted pairs, surviving
    // pairs are rechecked against live availability), the follow-up promise
    // (stale or edited timing), and the billing amounts (re-read now). This
    // route keeps ownership + thread staleness and orchestrates. Any block
    // refuses and retires the decision the same way a stale anchor does.
    const { agentDecisionSendBlockReason, billingFingerprintForSend } = require('../services/agent-decision-send-checks');
    // Codex round-49 P1: the billing fingerprint BEFORE the full recheck - the provider-boundary check refuses if anything changes after
    decision.billing_fingerprint = await billingFingerprintForSend({ decision, outgoingBody });
    const blockReason = await agentDecisionSendBlockReason({ decision, outgoingBody });
    if (blockReason) {
      logger.info(`[agent-review] decision ${decision.id} ${blockReason} — refusing send`);
      // A recheck that could not READ the live state (round-42 P2) refuses this attempt but
      // does NOT retire the card: nothing is known to be stale, so the reviewer can retry.
      // (a label-facts recheck that could not read the latest visit is the same case, Codex #5416 r31 P2)
      if (!require('../services/agent-decision-send-checks').blockReasonIsRecheckInfrastructure(blockReason)) {
        await require('../services/sms-suggest-mode').supersedeStaleDecision({ decisionId: decision.id });
      }
      return null;
    }
    return decision;
  } catch (verifyErr) {
    logger.warn(`[agent-review] failed to verify inbox draft decision ownership: ${verifyErr.message}`);
  }
  return null;
}

// The linked customer of a source call, when the number being dialed is one
// of their known-caller numbers. Null otherwise (unlinked source, deleted
// customer, or a number the customer is not known by).
async function customerOfSourceCall(callId, to) {
  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) return null;
  const customer = await db('customers as c')
    .whereIn('c.id', db('call_log').select('customer_id').where({ id: callId }).whereNotNull('customer_id'))
    .whereNull('c.deleted_at').first('c.*')
    .catch((e) => { logger.warn(`[admin-call] source-call customer lookup failed: ${e.message}`); return null; });
  if (!customer) return null;
  const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
  return KNOWN_CALLER_PHONE_COLS.some((column) => normalizedTo === normalizePhone(customer[column])) ? customer : null;
}

// The customer `customerId` when `to` is one of their known-caller numbers;
// null otherwise (deleted, unknown, or a number they are not known by).
async function customerKnownByNumber(customerId, to) {
  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) return null;
  const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first()
    .catch((e) => { logger.warn(`[admin-call] hinted customer lookup failed: ${e.message}`); return null; });
  if (!customer) return null;
  const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
  return KNOWN_CALLER_PHONE_COLS.some((column) => normalizedTo === normalizePhone(customer[column])) ? customer : null;
}

async function findSingleCustomerForPhone(phone) {
  return (await findSingleCustomersForPhones([phone])).get(phone) || null;
}

// The one customer behind each number, read together: Map(phone → customer). A number with no match, or with more than
// one, is left out.
async function findSingleCustomersForPhones(phones) {
  // Full-digit match on every stored format the number could plausibly be
  // ('+19415551234', '9415551234', '(941) 555-1234' all match the same
  // NANP line), via the same NANP-vs-international candidate set the
  // exact-contact search above uses (phoneMatchDigits, utils/phone.js) —
  // NOT a last-10-digit suffix match, which let an international sender
  // resolve to an unrelated US customer that merely shared its last ten
  // digits (codex #4213 P2; the wrong-customer-attach incident this rule
  // exists to prevent).
  const candidates = new Map(phones.map((phone) => [phone, phoneMatchDigits(phone)]));
  const wanted = [...new Set([...candidates.values()].flat())];
  const found = new Map();
  if (!wanted.length) return found;

  const rows = await db('customers')
    .whereNull('deleted_at')
    .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ANY (?::text[])", [wanted]);
  const byDigits = new Map();
  for (const row of rows) {
    const digits = String(row.phone).replace(/[^0-9]/g, '');
    byDigits.set(digits, [...(byDigits.get(digits) || []), row]);
  }
  for (const [phone, digits] of candidates) {
    const matches = [...new Set(digits)].flatMap((d) => byDigits.get(d) || []);
    if (matches.length === 1) found.set(phone, matches[0]);
    if (matches.length > 1) {
      logger.warn(`[admin-call] ${matches.length} customers share outbound phone ${maskPhone(phone)}; require selected customerId to link call_log`);
    }
  }
  return found;
}

function customerDisplayName(customer) {
  if (!customer) return null;
  return [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || null;
}

const { resolveMessageHouseholdIdentity } = require('../services/sms-household-link');
const { isStandaloneMessageRow, notStandaloneSmsSql } = require('../utils/call-link-override');

function collectFallbackPhoneBuckets(rows) {
  const unlinkedPhones = new Map();
  const linkedOtherPhones = new Map();
  for (const row of rows || []) {
    if (isStandaloneMessageRow(row)) continue;
    const contactPhone = row.effective_contact_phone || row.contact_phone || row.customer_phone;
    // phoneIdentityKey (utils/phone.js) — NOT normalizePhoneLast10 — so an
    // international contact never buckets under the same key as a US customer.
    const key = phoneIdentityKey(contactPhone);
    if (!key) continue;
    if (!row.customer_id && !row.first_name) {
      if (!unlinkedPhones.has(key)) unlinkedPhones.set(key, contactPhone);
    } else if (row.customer_id && key !== phoneIdentityKey(row.customer_phone)) {
      if (!linkedOtherPhones.has(key)) linkedOtherPhones.set(key, contactPhone);
    }
  }
  return { unlinkedPhones, linkedOtherPhones };
}

async function resolveSmsLogCustomerFallbacks(rows) {
  const { unlinkedPhones, linkedOtherPhones } = collectFallbackPhoneBuckets(rows);
  if (!unlinkedPhones.size && !linkedOtherPhones.size) return new Map();

  const { resolveSavedHouseholdSmsContactsBatch } = require('../services/sms-household-link');
  const resolved = new Map();
  const householdPhones = new Map();
  const customers = await findSingleCustomersForPhones([...unlinkedPhones.values()]);
  for (const [key, phone] of unlinkedPhones) {
    if (customers.has(phone)) resolved.set(key, customers.get(phone));
    else householdPhones.set(key, phone);
  }
  for (const [key, phone] of linkedOtherPhones.entries()) {
    if (!unlinkedPhones.has(key)) householdPhones.set(key, phone);
  }
  if (!householdPhones.size) return resolved;
  const hhBatch = await resolveSavedHouseholdSmsContactsBatch(db, [...householdPhones.values()]).catch(() => new Map());
  for (const [key] of householdPhones.entries()) {
    const hh = hhBatch.get(key);
    if (hh) resolved.set(key, { ...hh.customer, _householdContact: hh });
  }
  return resolved;
}

// Composer-carried prep links: the provider call AND the tagger's replay
// marker (markPrepGuidesSent) run under the manual sender's own
// per-customer `prep-send:<customer>` lock, so a manual send for the same
// customer never interleaves with this dispatch's claim → send → stamp
// (GH Codex #3856 r22 P0; the sender no longer re-keys reservations at all,
// r23 P0). The links are re-validated INSIDE the lock right before dispatch
// (`recheck`): the pre-lock bearer check can have verified a manual send's
// provisional page that failed and was released before the lock was ours
// (pre-push Codex P1 on 7f82e7564); a refusal is a not-sent result. A held lease is an operator-facing "try again",
// never a wait — reported as a not-sent result so the route's own no-send
// exit releases every claim taken before dispatch. A throw the provider
// accepted (err.providerOutcome.sent === true) still writes the marker
// before propagating; a lost marker never fails a text that already left.
async function dispatchPrepLinkSend(preps, dispatch, actorId, recheck) {
  const { runExclusive, wasLockSkipped } = require('../utils/cron-lock');
  // The bookkeeping uses the entries the in-lock recheck resolved — the
  // guide each page renders NOW — never the pre-lock ones (pre-push Codex
  // P1 on e8b68e9cc).
  let live = preps;
  const mark = async (label) => {
    try {
      await require('../services/composer-customer-links').markPrepGuidesSent(live, actorId);
    } catch (stampErr) {
      logger.warn(`[communications] prep sent marker failed ${label}: ${stampErr.message}`);
    }
  };
  const customerIds = [...new Set(preps.map((p) => p.customerId))];
  const locked = async (i) => {
    if (i < customerIds.length) {
      return runExclusive(`prep-send:${customerIds[i]}`, () => locked(i + 1), { recordHealth: false, waitForSlot: false });
    }
    const fresh = await recheck();
    if (!fresh.ok) return { sent: false, blocked: false, reason: fresh.error };
    if (fresh.preps) live = fresh.preps;
    let result;
    try {
      result = await dispatch();
    } catch (err) {
      if (require('../services/sms-auto-send').isRealProviderSend(err?.providerOutcome)) await mark('after a throw');
      throw err;
    }
    if (result?.sent && require('../services/sms-auto-send').isRealProviderSend(result)) await mark('(text already sent)');
    return result;
  };
  const outcome = await locked(0);
  if (wasLockSkipped(outcome)) {
    return { sent: false, blocked: false, reason: 'A prep guide is being sent to this customer right now — try again in a moment.' };
  }
  return outcome;
}

// POST /api/admin/communications/sms — send an SMS from admin
const { linkedVisitIdsFrom } = require('../services/street-level-hold');

async function recordVerifiedLeadSmsOutreach(leadIds, { to, cleanBody, result, performedBy }) {
  const uniqueIds = [...new Set((leadIds || []).filter(Boolean).map(String))];
  if (!uniqueIds.length) return;
  try {
    const { isRealProviderSend } = require('../services/sms-auto-send');
    if (!isRealProviderSend(result)) return;
    const { isOpenLeadRow } = require('../services/lead-statuses');
    const { recordLeadSmsOutreach } = require('../services/lead-outreach');
    for (const leadId of uniqueIds) {
      const boundLead = await db('leads').where({ id: leadId }).whereNull('deleted_at').first('id', 'phone', 'status', 'converted_at');
      if (boundLead && fullPhoneLast10(boundLead.phone) === fullPhoneLast10(to) && isOpenLeadRow(boundLead)) {
        await recordLeadSmsOutreach({ leadId, message: cleanBody, performedBy: performedBy || 'Admin' });
      } else {
        logger.debug(`[admin-communications] lead outreach skipped — leadId ${leadId} does not bind to this destination`);
      }
    }
  } catch (outreachErr) {
    logger.warn(`[admin-communications] lead outreach audit failed: ${outreachErr.message}`);
  }
}

function cronLockSkipResponse(result, busyMessage, heldMessage) {
  if (result?.reason === 'no_connection') return { status: 503, error: busyMessage };
  return { status: 409, error: heldMessage };
}

async function sendSmsHandler(req, res, next) {
  // req.ibAgentPins is set only by sendSmsFromBar (never an HTTP field); see the adapter below.
  const barPins = req.ibAgentPins || null;
  // req.officeLikeTarget is set only by sendOfficeLikeText (never an HTTP field): the liked text.
  const likeTarget = req.officeLikeTarget || null;
  let claimedDecisionId = null;
  let manualReservationId = null;
  let parkedThreadIds = [];
  let claimedReviewRequestId = null;
  let claimedReviewClaimToken = null;
  // Set only when the inline-link seam below reserved the sms_log evidence
  // itself, still under the review-send:<customer> lock. sendAndSettle()
  // reuses this id instead of reserving again outside the lock.
  let lockedReviewReservationId = null;
  let reviewEmailOutcome = null;
  let reviewSettlementAttempted = false;
  let reviewProviderStarted = false;
  // Quick Links "Both": once the text has really sent, the same ask goes out
  // by email too (ReviewService.sendInlineEmailCopy). Hoisted: the catch
  // below emails after an accepted-but-thrown send.
  let reviewRequestEmail = false;
  // Composer-carried card request links: the visit-level send claim won
  // before dispatch (claimCardRequestSends) — released on every no-send
  // exit, marked after a real provider send.
  let cardClaim = null;
  // Composer-carried project report links: the project send flow's own
  // delivery claim, taken before dispatch (claimProjectReportSends) and
  // handed back on every exit once the provider has answered — the text is
  // a re-share, never a delivery.
  let projectClaim = null;
  // Verified composer statement links — a real send is their first delivery.
  let statementLinkIds = null;
  // Verified composer prep links — a real send writes the tagger's dedupe marker.
  let prepLinkSends = null;
  // Verified moving links — a real send is the link's delivery.
  let movingLinkMoveIds = null;
  // Composer-carried contract signing links: a prepared link is ACTIVATED
  // (delivered state stamped, windowed from the send) before the provider
  // call — handed back on every no-send exit, recorded after a real send.
  let contractActivations = null;
  // codex #5196 P1: the shared consultation_link_send_attempts row's id
  // (see its own doc comment in call-booking-link-text.js) — declared here,
  // not inside the try below, so the catch block's own definite-failure
  // cleanup can see it too, the same way every other catch-visible send
  // state above does.
  let consultationAttemptId = null;
  const restoreContractLinks = async () => {
    if (!contractActivations) return;
    const activations = contractActivations;
    contractActivations = null;
    try {
      await require('./admin-contracts').restorePreparedShareLinks(activations, req, { reason: 'Send was not attempted, blocked, or failed' });
    } catch (restoreErr) {
      logger.warn(`[communications] prepared contract link restore failed (the row keeps its activated link until it expires): ${restoreErr.message}`);
    }
  };
  const releaseCardClaim = async () => {
    if (!cardClaim) return;
    const claim = cardClaim;
    cardClaim = null;
    try {
      await require('../services/composer-customer-links').releaseCardRequestSends(claim);
    } catch (releaseErr) {
      logger.warn(`[communications] card request claim release failed (the service's stale-claim lease recovers it): ${releaseErr.message}`);
    }
  };
  const releaseProjectClaim = async () => {
    if (!projectClaim) return;
    const claim = projectClaim;
    projectClaim = null;
    try {
      await require('../services/composer-customer-links').releaseProjectReportSends(claim);
    } catch (releaseErr) {
      logger.warn(`[communications] project report claim release failed (the send flow's stale-claim takeover recovers it): ${releaseErr.message}`);
    }
  };
  // AMBIGUOUS provider outcome (GH Codex #3851 r4 P1 — the card funnel's own
  // rule): an explicit uncertain result is not a definitive no-send — the
  // provider may already hold the message. Legacy providers fall back to
  // retryable/deferred classification. Bearer
  // state is kept consumed: the card claim finalizes through the service's
  // maybe-sent marker (no email twin — nothing is known to have left, and
  // the marker is what the stale lease reads), and an activated contract
  // link stays live for the customer who may hold it. A definitively-lost
  // send surfaces through the office lanes, never as a second bearer link.
  const holdBearerStateAmbiguous = async (result) => {
    const code = result?.code || 'no_code';
    if (contractActivations) {
      const ids = contractActivations.map((a) => a.id).join(', ');
      contractActivations = null;
      logger.error(`[communications] send outcome ambiguous (${code}) — prepared contract links stay activated (${ids})`);
    }
    // The project delivery claim stays too (GH Codex #3893 r12 P1): the
    // provider may still hold the text, and restoring the row's state would
    // let a resend start inside that window. The send flow's own stale-claim
    // takeover (ten minutes) recovers the row, as after a crashed send.
    if (projectClaim) {
      const claim = projectClaim;
      projectClaim = null;
      logger.error(`[communications] send outcome ambiguous (${code}) — keeping the project report delivery claim for projects ${claim.projects.map((p) => p.id).join(', ')}`);
    }
    if (cardClaim) {
      const claim = cardClaim;
      cardClaim = null;
      logger.error(`[communications] send outcome ambiguous (${code}) — keeping the card request claim for visits ${claim.cards.map((c) => c.scheduledServiceId).join(', ')}`);
      try {
        await require('../services/composer-customer-links').markCardRequestSends(claim, { emailTwin: false });
      } catch (markErr) {
        logger.warn(`[communications] card request maybe-sent marker failed (the service's lease + park recover it): ${markErr.message}`);
      }
    }
  };
  const clearManualReservation = async () => {
    if (!manualReservationId) return;
    const id = manualReservationId;
    manualReservationId = null;
    await settleReplyHoldingReservation({ reservationId: id });
  };
  const holdManualReservation = async () => {
    if (!manualReservationId) return;
    const id = manualReservationId;
    manualReservationId = null;
    await settleReplyHoldingReservation({ reservationId: id, uncertain: true });
  };
  // The claimed-link seam reserves sms_log evidence inside the review-send
  // lock (see below); an abort AFTER that reservation but before the
  // provider call must remove it, or the row sits 'sending' forever and
  // blocks the customer's real spacing window for no delivered message.
  const releaseLockedReviewReservation = async () => {
    if (!lockedReviewReservationId) return;
    const id = lockedReviewReservationId;
    lockedReviewReservationId = null;
    try {
      await releaseReservationById({ id });
    } catch (delErr) {
      logger.warn(`[communications] locked review reservation cleanup failed (${id}): ${delErr.message}`);
    }
  };
  try {
    const {
      to,
      body,
      customerId,
      messageType,
      fromNumber: requestedFromNumber,
      // The inbox row this text answers (Communications "Text back"): a
      // recruiting row keeps the reply on the recruiting rail even when the
      // shared phone is also a customer's (Codex r25 P1).
      replyToMessageId,
      mediaUrls,
      mediaAttachments,
      agentDecisionId,
      agentDraft,
      // Use Reply on the translation card (GATE_SMS_ANY_LANGUAGE_INBOX): the trial the body came from.
      translationTrialId,
      // Composer Quick Links: a pending inline review_requests row whose link
      // rides in this body — marked delivered after a real send (below).
      reviewRequestId,
      // Composer Insert Link: the contract a freshly inserted (unwritten)
      // signing link belongs to — activated before the provider call.
      contractId,
      // Consultation's lead-only fallback (no customer row yet): the
      // resolved lead id, so a real send records the SAME audit trail
      // POST /admin/leads/:id/send-sms would (pre-push Codex P1) — the
      // send itself stays on THIS route, never rerouted, so every
      // interlock below (the Agent Review claim, thread parking, the
      // auto-send check) still applies.
      leadId,
    } = req.body;
    const linkedVisitIds = linkedVisitIdsFrom(req.body.linkedVisitIds);
    const trustedLeadId = leadId && UUID_RE.test(String(leadId)) ? String(leadId) : null;
    // The lead whose outreach this send records: ONLY a lead the bearer
    // check actually validated a consultation link for (Codex #4709 r17 P2)
    // — a leadId riding a text with no consultation link records nothing.
    let outreachLeadId = null;
    let estimateOutreachLeadId = null;
    // Email review requests are disabled (owner 2026-12-21): ignore stale
    // Both-channel flags before sending so the text sends once cleanly and
    // email_leg_owed_at is never stamped.
    reviewRequestEmail = false;
    const cleanBody = typeof body === 'string' ? body.trim() : '';
    const resolvedMedia = await resolveStaffTextMedia({ mediaUrls, mediaAttachments });
    if (resolvedMedia.error) return res.status(resolvedMedia.status).json({ error: resolvedMedia.error });
    const { media, metadata: mediaMetadata } = resolvedMedia;
    if (!to || (!cleanBody && media.length === 0)) {
      return res.status(400).json({ error: 'to and body or media required' });
    }
    const { fromNumber, refusal } = await pickedSender(req, requestedFromNumber);
    if (refusal) return res.status(400).json(refusal);
    let trustedCustomerId;
    if (customerId) {
      const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id', 'phone');
      if (!customer) return res.status(404).json({ error: 'customerId not found' });
      const normalizedTo = normalizePhone(to);
      const normalizedCustomerPhone = normalizePhone(customer.phone);
      if (!normalizedTo || !normalizedCustomerPhone || normalizedTo !== normalizedCustomerPhone) {
        return res.status(400).json({ error: 'to must match the selected customer phone' });
      }
      trustedCustomerId = customer.id;
    }
    if (!(await technicianTextGuard(req, res, trustedCustomerId, { body: cleanBody, reviewRequestId, agentDecisionId, agentDraft }))) return undefined;
    // Texting an applicant from the composer stays on the recruiting rail
    // (Codex r7 P0): owner-only, typed job_owner_reply, handoff evidence on
    // the application — never a 'manual' customer text that would hand the
    // applicant's next reply to the customer pipeline. Intent comes from the
    // MESSAGE being answered, not from a linked customerId (Codex r25 P1):
    // "Text back" on a recruiting row is a recruiting reply even when the
    // shared phone is also a customer's; a validated customerId with no
    // recruiting row behind it is explicit customer context and keeps the
    // ordinary path (Codex r16 P1).
    const recruitingContext = await recruitingReplyContext(replyToMessageId, to);
    if (recruitingContext?.conflict) {
      return res.status(409).json({ error: recruitingContext.error, code: 'RECRUITING_PHONE_MISMATCH' });
    }
    if (recruitingContext || (!trustedCustomerId && await isRecruitingPhone(to, undefined, { activeOnly: true }))) {
      // Bar only: this branch SENDS (RecruitingComms.sendOwnerReply) before any draft verification, claim or pin, and it settles
      // no Agent Review decision. An Agent Review draft never goes out on an applicant thread: refused before any send or write.
      if (barPins) {
        return res.status(409).json({ error: 'This number belongs to an active job applicant. Handle it from the Communications page.', code: 'needs_communications_page' });
      }
      // The office's like is for customer texts: the applicant rail sends (now or deferred) without the
      // like's provider-boundary check. Refused before any send or write.
      if (likeTarget) {
        return res.status(409).json({ error: 'A job applicant\'s text cannot get a like. Reply from the recruiting queue.', code: 'like_applicant_thread' });
      }
      // A translation card's reply is a customer-service reply: the applicant rail sends without its
      // freshness, fact and claim checks, so it never goes out there.
      if (translationTrialId) {
        return res.status(409).json({ error: 'This suggested reply is for the customer thread and cannot go out on a job applicant thread. Clear the message box and write the reply yourself.' });
      }
      // Codex #4709 r3 P1: a consultation link never goes out on the
      // applicant rail — that path skips the gate/expiry/lead checks and the
      // lead audit. Refuse rather than divert.
      if (await require('../services/composer-customer-links').bodyCarriesConsultationLink(cleanBody)) {
        return res.status(409).json({ error: 'This number is an active job applicant — consultation links cannot go out on the applicant thread. Remove the link or text the lead from the Leads page.' });
      }
      if (req.techRole !== 'admin') return res.status(403).json({ error: 'Admin access required' });
      if (media.length > 0) return res.status(400).json({ error: 'Attachments are not supported for applicant texts' });
      const RecruitingComms = require('../services/recruiting-comms');
      // The line this reply goes out from decides which application's thread
      // it belongs to (Codex r23 P2) — the answered row's line when there is
      // one, else the composer's pick, else the applicant default.
      const replyLine = fromNumber || (recruitingContext && recruitingContext.ourEndpointId) || await RecruitingComms.outboundNumberForApplicants();
      const applicationId = (recruitingContext && recruitingContext.applicationId)
        || await RecruitingComms.openApplicationIdForPhone(to, { fromNumber: replyLine });
      if (!applicationId) return res.status(409).json({ error: 'No open application for this applicant — text them from the recruiting queue' });
      const reply = await RecruitingComms.sendOwnerReply({ applicationId, body: cleanBody, by: req.technicianId, fromNumber: replyLine });
      if (!['sent', 'uncertain', 'deferred'].includes(reply.outcome)) {
        return res.status(422).json({ error: `Applicant text ${reply.outcome}` });
      }
      return res.json({ success: true, recruiting: true, outcome: reply.outcome });
    }

    const reviewLooking = !!reviewRequestId || require('../services/review-ask-history').looksLikeReviewAsk(cleanBody);
    // Bar only: a review-ask-looking body takes the review-ask path (spacing history, its reservation, a customer found by phone), which
    // is not the plain Use Draft send. Refused before any claim or write.
    if (barPins && reviewLooking) {
      return res.status(409).json({ error: 'This draft reads as a review request. Send it from the Communications page.', code: 'needs_communications_page' });
    }
    // Bar only: the composer-only link kinds (card request, contract signing, prep guide, statement, project report, consultation,
    // Auto Pay) have claims and delivery bookkeeping that only the composer's seams carry. Read-only check, before any claim.
    if (barPins) {
      const linkBlock = await require('../services/intelligence-bar/comms-tools')
        .customerLinkSendRefusal(cleanBody, to, trustedCustomerId || null, { phase: 'proposal', recipientSelected: Boolean(trustedCustomerId) });
      if (linkBlock) return res.status(409).json({ error: linkBlock.error, code: 'needs_communications_page' });
    }
    if (reviewLooking && !reviewRequestId && !trustedCustomerId) {
      const customer = await findSingleCustomerForPhone(to);
      if (!customer || normalizePhone(customer.phone) !== normalizePhone(to)) {
        return res.status(409).json({ error: 'Select the customer receiving this review request before sending.' });
      }
      trustedCustomerId = customer.id;
    }

    // Provider coordination must publish the same From endpoint the SDK will
    // use. Resolve it before any thread-lock transaction, then freeze it into
    // both an existing caller-owned reservation and canonical delivery.
    // Coordination follows claim possibility, not the live gate: during a
    // rolling disable an older instance can still claim until the activation
    // stamp is cleared.
    const providerCoordinationEnabled = gratitudeClaimsPossible() || unansweredClaimsPossible();
    // The sender when the composer picked none. GATE_HOME_LINE: the line they
    // texted us on within 30 days, else their home line, else main
    // (services/home-line.js staffTextSender). Off: the old derivation.
    const resolveStaffSender = async (customerId) => (homeLineLive()
      ? (await require('../services/home-line').staffTextSender({ phone: to, customerId, ...(await technicianSenderOptions(req)) })).fromNumber
      : TwilioService.deriveOutboundNumber({ customerId }));
    let providerCoordinationFromNumber = null;
    let providerCoordinationCustomerId = trustedCustomerId || null;
    if (providerCoordinationEnabled) {
      try {
        providerCoordinationFromNumber = fromNumber || await resolveStaffSender(trustedCustomerId || null);
      } catch (deriveErr) {
        logger.warn(`[communications] provider sender resolution failed before dispatch: ${deriveErr.message}`);
        return res.status(503).json({
          error: 'Could not reserve this conversation for provider delivery — try again in a moment.',
          code: 'PROVIDER_HANDOFF_PREPARATION_FAILED',
          retryable: true,
        });
      }
    }
    let reservationFromNumber = providerCoordinationFromNumber
      || fromNumber
      || TWILIO_NUMBERS.getOutboundNumber();
    // Some bearer/review seams establish customer ownership only after the
    // initial phone-scoped reservation. Re-resolve the location sender after
    // that trusted adoption, outside any transaction, then correct the held
    // row under the same thread lock before provider entry.
    const refreshProviderCoordinationOwner = async () => {
      if (!providerCoordinationEnabled || !trustedCustomerId
        || providerCoordinationCustomerId === trustedCustomerId) return;
      const resolvedFromNumber = fromNumber || await resolveStaffSender(trustedCustomerId);
      if (manualReservationId) {
        const threadLast10 = normalizePhoneLast10(to);
        await db.transaction(async (trx) => {
          if (threadLast10) await lockSuggestThread(trx, threadLast10);
          const updated = await trx('sms_log')
            .where({ id: manualReservationId, direction: 'outbound', status: 'sending' })
            .update({ from_phone: resolvedFromNumber, customer_id: trustedCustomerId, updated_at: new Date() });
          if (updated === 0) throw new Error('Provider reservation was lost during customer adoption');
        });
      }
      providerCoordinationFromNumber = resolvedFromNumber;
      reservationFromNumber = resolvedFromNumber;
      providerCoordinationCustomerId = trustedCustomerId;
    };

    // A reply taken from the translation card (Use Reply) is re-checked and claimed UNDER THE THREAD LOCK
    // below, as an Agent Review draft is. It is never also an Agent Review draft.
    if (translationTrialId && agentDecisionId) return res.status(400).json({ error: 'A suggested reply cannot also be an Agent Review draft.' });
    let translationClaim = translationTrialId ? 'stale' : null;
    // Its facts are re-read first, with the Agent Review send checks and before the lock as those run: an
    // offered time that is gone, a balance that changed, a technician no longer on the way.
    // The same facts are read once more at the provider boundary (translationProviderPreSendCheck, below).
    let translationProviderPreSendCheck;
    if (translationTrialId) {
      const sendChecks = await require('../services/sms-translation').translationReplySendChecks({ trialId: translationTrialId, customerId: trustedCustomerId, outgoingBody: body });
      translationProviderPreSendCheck = sendChecks.providerPreSendCheck;
      if (sendChecks.reason) {
        logger.info(`[communications] translated reply refused at send: ${String(sendChecks.reason).slice(0, 80)}`);
        return res.status(409).json({ error: sendChecks.reason === 'body_edited'
          ? 'This suggested reply was edited, so it can no longer be checked. Clear the message box and write the reply yourself.'
          : 'The facts in this suggested reply have changed since it was written. Clear the message box and write the reply yourself.' });
      }
    }

    let verifiedAgentDecision = null;
    if (agentDecisionId && agentDraft) {
      verifiedAgentDecision = await verifyAgentDecisionForSend({ agentDecisionId, to, trustedCustomerId, outgoingBody: body, expectedSuggestedMessage: barPins?.suggestedMessage, fromNumber, resolveSender: resolveStaffSender });
      // A supplied draft id that fails verification means the card the
      // operator is acting on is stale — most often another operator just
      // handled the same suggestion. Sending anyway risks a duplicate reply.
      if (!verifiedAgentDecision) {
        return res.status(409).json({ error: 'This Agent Review draft was just handled elsewhere — refresh the thread before sending.' });
      }
    }
    const verifiedAgentDraft = normalizeReplyForComparison(verifiedAgentDecision?.suggested_message)
      ? verifiedAgentDecision.suggested_message
      : null;

    if (verifiedAgentDecision) {
      // Claim BEFORE the provider send — verification alone lets two admins
      // pass on the same pending card and both text the customer. The
      // guarded single UPDATE is the atomic claim; the loser 409s.
      // 'scheduled' = claimed-for-send: reopened below on blocked/failed/
      // exception and resolved accepted/corrected on success. The linked
      // reservation below tells recovery whether a crashed attempt is stale
      // or carries explicit provider uncertainty.
      let claimQuery = db('agent_decisions').where({ id: verifiedAgentDecision.id, status: 'pending_review' });
      // Bar only: the same atomic UPDATE also holds the card's exact draft.
      if (barPins) claimQuery = claimQuery.where('suggested_message', barPins.suggestedMessage);
      const claimed = await claimQuery
        .update({
          status: 'scheduled',
          correction_note: 'Claimed for an immediate send from the SMS inbox.',
          updated_at: new Date(),
        });
      if (!claimed) {
        return res.status(409).json({ error: 'This Agent Review draft was just handled elsewhere — refresh the thread before sending.' });
      }
      claimedDecisionId = verifiedAgentDecision.id;
    }

    // Park the thread's OTHER pending suggestions before the provider call
    // (same as the scheduled path): the post-send sweep can't protect the
    // seconds while Twilio runs, and a parallel admin could still fetch and
    // send the same card. Success resolves them as ignored; blocked/failed/
    // exception reopens them; recovery reopens an ordinary crashed attempt
    // after 30 minutes but retains an explicitly uncertain provider outcome.
    let autoSendInFlight = false;
    let staleAtClaim = false;
    // The autonomous-claim lookup AND reservation publication matter while
    // either autonomous lane is enabled, and while a gratitude claim can still
    // be made or retained after its gate is disabled (activation stamp set).
    // The recovery reservation below is also required whenever this send
    // claims or parks a suggestion.
    const autoSendInterlock = isEnabled('smsAutoSend') || gratitudeClaimsPossible() || unansweredClaimsPossible();
    try {
      const parkPhoneLast10 = normalizePhoneLast10(to);
      if (parkPhoneLast10) {
        parkedThreadIds = await db.transaction(async (trx) => {
          await lockSuggestThread(trx, parkPhoneLast10);
          if (translationTrialId) {
            // Same final gate for a translation card's reply: under the thread lock, the customer's latest
            // text must still be the one it answers, unanswered and unexpired, and one guarded UPDATE lets
            // only one sender through. Nothing is parked or reserved for a refused send.
            translationClaim = await require('../services/sms-translation').claimTranslationReplyForSend({ trialId: translationTrialId, customerId: trustedCustomerId, to, dbi: trx });
            if (translationClaim !== 'ok') return [];
          }
          if (claimedDecisionId) {
            // FINAL freshness gate, under the thread lock and AFTER the
            // claim: Twilio inbound inserts don't take this lock, so an
            // inbound committed between verification and the claim is only
            // visible here — the last point before the provider window.
            if (await suggestionAnchorIsStale({ decisionId: claimedDecisionId, dbi: trx })) {
              staleAtClaim = true;
              return [];
            }
          }
          if (autoSendInterlock) {
            // An autonomous house-voice reply (Phase E) may be mid-send to this
            // thread — it claimed under THIS same lock. Don't let a manual send
            // race its provider window; both would reach the customer. Under
            // the lock the check is atomic with the auto-send's claim: whoever
            // takes the lock first wins, the other backs off.
            if (await autoSendExecutor.hasActiveAutoSendClaim(trx, { threadLast10: parkPhoneLast10, customerId: trustedCustomerId })) {
              autoSendInFlight = true;
              return [];
            }
          }
          const parkedIds = await parkThreadSuggestions(
            { phoneLast10: parkPhoneLast10, excludeDecisionId: verifiedAgentDecision?.id }, trx
          );
          // The gate controls only the autonomous-send race check. Once this
          // path claims or parks a suggestion, recovery linkage is required
          // regardless of the gate's current value.
          if (autoSendInterlock || claimedDecisionId || parkedIds.length) {
            manualReservationId = await createReplyHoldingReservation(trx, {
              to,
              customerId: trustedCustomerId || null,
              fromNumber: reservationFromNumber,
              body: cleanBody,
              adminUserId: req.technicianId || null,
              agentDecisionId: claimedDecisionId,
              parkedDecisionIds: parkedIds,
            });
          }
          return parkedIds;
        });
      }
    } catch (parkErr) {
      // FAIL CLOSED: proceeding would leave the thread's cards actionable
      // during the provider call AND unrecorded in parkedDecisionIds, so
      // crash recovery couldn't settle them. Release the claim and make the
      // operator retry — same contract as a lost claim.
      logger.warn(`[sms-suggest] pre-send park failed — aborting send: ${parkErr.message}`);
      if (claimedDecisionId) {
        await reopenScheduledSuggestions({
          decisionIds: [claimedDecisionId],
          reason: 'Pre-send reservation failed — suggestion reopened.',
        });
      }
      return res.status(503).json({ error: 'Could not reserve this conversation for sending — try again in a moment.' });
    }

    if (translationClaim === 'claimed') return res.status(409).json({ error: 'This suggested reply was already sent or is being sent. Clear the message box and refresh the thread before replying.' });
    if (translationClaim && translationClaim !== 'ok') {
      return res.status(409).json({ error: 'This suggested reply is out of date (the customer wrote again, someone answered, or it expired). Clear the message box and refresh the thread before replying.' });
    }

    if (staleAtClaim) {
      // A newer inbound (or a colleague's reply) landed between verification
      // and our claim — retire the card rather than reopen it: its context
      // is stale and the newer message's own lane decides what happens next.
      await supersedeStaleDecision({ decisionId: claimedDecisionId, fromStatus: 'scheduled' });
      return res.status(409).json({ error: 'A newer message just arrived on this thread — refresh before sending.' });
    }

    if (autoSendInFlight) {
      // The reply never left — release the claimed card so it can be resent
      // after the autonomous reply lands.
      if (claimedDecisionId) {
        await reopenScheduledSuggestions({
          decisionIds: [claimedDecisionId],
          reason: 'An automated reply is going out to this thread — suggestion reopened.',
        });
      }
      return res.status(409).json({ error: 'An automated reply is going out to this conversation right now — refresh in a moment and resend if it is still needed.' });
    }

    // A composer-inserted review link rides this body — CLAIM the inline row
    // BEFORE the provider call. createInline deliberately hands every
    // composer the SAME pending unscheduled row (single live token), so two
    // tabs or operators can both reach here holding this id before either's
    // post-send mark lands; the conditional claim lets exactly one through
    // and rejects the loser here, so at most one ask ever texts the
    // customer. FAIL CLOSED on EVERY validation miss: a supplied
    // reviewRequestId that doesn't verify completely (real inline row, its
    // link in this body, the recipient owning it, the claim won) aborts the
    // send — the tokenized review page carries customer/service data, so a
    // mismatched recipient must never receive it, and an unverifiable state
    // must never send untracked. Only a request with NO reviewRequestId
    // sends unclaimed.
    // Shared by the review-link and Auto Pay-link pre-send seams below.
    const abortUnsent = async (status, error) => {
      await clearManualReservation();
      await releaseCardClaim();
      await releaseProjectClaim();
      await restoreContractLinks();
      // The inline review link's claim + sms_log reservation (armed together
      // above, under the review-send lock) can still be held when an
      // UNRELATED abort fires later in this handler — e.g. the manual-reply
      // reservation arm below, which has no idea a review link is riding the
      // same send. Every dedicated review-claim call site already clears
      // these two itself before calling abortUnsent (it sets
      // claimedReviewRequestId back to null first), so this is a no-op
      // there; it is the ONLY cleanup for a later abort that never touches
      // them at all (codex #4331/#4333 P1) — left standing, the synthetic
      // reservation blocks the customer's next ask for up to 72h despite no
      // provider call ever being made.
      if (claimedReviewRequestId) {
        const requestId = claimedReviewRequestId;
        const claimToken = claimedReviewClaimToken;
        claimedReviewRequestId = null;
        try {
          await require('../services/review-request').releaseInlineClaim(requestId, claimToken);
        } catch (releaseErr) {
          logger.warn(`[communications] inline review claim release failed (requestId=${requestId}): ${releaseErr.message}`);
        }
      }
      await releaseLockedReviewReservation();
      await reopenScheduledSuggestions({
        decisionIds: [claimedDecisionId, ...parkedThreadIds],
        reason: 'Send was not attempted — suggestion reopened.',
      });
      return res.status(status).json({ error });
    };
    // Composer-inserted Auto Pay setup link (or a pasted one): re-run the
    // check BEFORE the review claim below, so a refusal never strands a
    // claimed review row in 'sending' (GH Codex #3812 r4 P2). Re-run the
    // canonical levers + row liveness + ownership NOW (the insert-time check
    // is stale once a draft sits open) and reclassify the send so
    // send-customer-message's Auto Pay gate applies at delivery. FAIL CLOSED
    // on any miss (GH Codex #3812 r2 P1/P2).
    let autopayLinkTokens = null;
    try {
      const { autopayLinkSendCheck } = require('../services/composer-customer-links');
      const autopayCheck = await autopayLinkSendCheck(cleanBody, normalizePhoneLast10(to), { trustedCustomerId: trustedCustomerId || null });
      if (autopayCheck.present && !autopayCheck.ok) return abortUnsent(409, autopayCheck.error);
      if (autopayCheck.present) autopayLinkTokens = autopayCheck.tokens;
    } catch (autopayErr) {
      logger.warn(`[communications] Auto Pay link pre-send check failed — aborting send: ${autopayErr.message}`);
      return abortUnsent(503, 'Could not verify the inserted Auto Pay setup link — try again in a moment.');
    }
    // The other per-row bearers (contract signing, visit-lane card request,
    // prep guide, payer statement): liveness + recipient ownership NOW, fail
    // closed — same bar as above. A prepared contract link is then ACTIVATED
    // (GH Codex #3844 r3 P1 — delivery state stamped before the provider
    // call, as the document delivery does; rotated meanwhile refuses) and a
    // live card request CLAIMED before the provider call — the visit's
    // one-text-ever claim, exactly as the service's own SMS path takes it
    // (GH Codex #3844 r1 P1 + pre-push P1): a lost claim (another tab
    // mid-send, or a text already out) refuses here; every later exit
    // restores/releases or records/marks them.
    try {
      const { bearerLinkSendCheck, claimCardRequestSends, claimProjectReportSends } = require('../services/composer-customer-links');
      const bearerCheck = await bearerLinkSendCheck(cleanBody, normalizePhoneLast10(to), {
        trustedCustomerId: trustedCustomerId || null,
        // The seam binds by the last ten digits; a non-US E.164 destination
        // sharing them with a customer's US number is a different phone.
        usDestination: /^\+1\d{10}$/.test(String(normalizePhone(to) || '')),
        contractId: contractId && UUID_RE.test(String(contractId)) ? String(contractId) : null,
        // Codex #4709 r3 P1: a lead-only composer send binds its
        // consultation links to that exact lead.
        // Bound to the composer's lead whenever one rides along — with or
        // without customer context (Codex #4709 r9 P1).
        expectedLeadId: trustedLeadId, skipAutoSecure: isTechnicianRequest(req),
      });
      if (!bearerCheck.ok) return abortUnsent(409, bearerCheck.error);
      // The validated consultation lead (pasted link or composer insert)
      // drives the consultation attempt tracking + outreach bookkeeping;
      // validated lead-only estimate links also record lead outreach.
      outreachLeadId = bearerCheck.consultationLeadId || null;
      estimateOutreachLeadId = bearerCheck.estimateLeadId || null;
      if (bearerCheck.statements) statementLinkIds = bearerCheck.statements;
      if (bearerCheck.preps) prepLinkSends = bearerCheck.preps;
      if (bearerCheck.moves) movingLinkMoveIds = bearerCheck.moves;
      // A bearer send to a number exactly one live customer owns is that
      // customer's text (a pasted URL never passes /customer-link to adopt
      // its owner): trust the row the seam verified so the recipient's own
      // consent policy applies, never the unverified-lead one (GH Codex
      // #3844 r9 P1). The seam already refused an ambiguous number.
      if (!trustedCustomerId && bearerCheck.customerId) {
        trustedCustomerId = bearerCheck.customerId;
        await refreshProviderCoordinationOwner();
      }
      if (bearerCheck.contracts) {
        const activation = await require('./admin-contracts').activatePreparedShareLinks(bearerCheck.contracts, req);
        if (!activation.ok) return abortUnsent(409, activation.error);
        contractActivations = activation.activations;
      }
      if (bearerCheck.cards) {
        const claim = await claimCardRequestSends(bearerCheck.cards);
        if (!claim.ok) return abortUnsent(409, claim.error);
        cardClaim = claim.claim;
      }
      // The project send flow's delivery claim, held through the provider
      // handoff (GH Codex #3893 r11 P1): a resend that starts now 409s on
      // its own claim instead of texting the same report twice.
      if (bearerCheck.projectReports) {
        const claim = await claimProjectReportSends(bearerCheck.projectReports);
        if (!claim.ok) return abortUnsent(409, claim.error);
        projectClaim = claim.claim;
      }
    } catch (bearerErr) {
      logger.warn(`[communications] bearer link pre-send check failed — aborting send: ${bearerErr.message}`);
      return abortUnsent(503, 'Could not verify a customer link in this message — try again in a moment.');
    }

    if (reviewRequestId) {
      try {
        const ReviewService = require('../services/review-request');
        const rr = await db('review_requests')
          .where({ id: String(reviewRequestId) })
          .first('id', 'customer_id', 'status', 'sms_sent_at', 'triggered_by', 'token', 'service_record_id', 'created_at');
        if (!rr || rr.triggered_by !== 'auto_inline') {
          return abortUnsent(409, 'The inserted review link could not be verified — remove it from the message and re-insert.');
        }
        if (trustedCustomerId && rr.customer_id !== trustedCustomerId) {
          return abortUnsent(422, 'This review link belongs to a different customer — remove it before sending.');
        }
        const { existingShortUrlFor } = require('../services/short-url');
        const short = await existingShortUrlFor({ kind: 'review', entityType: 'review_requests', entityId: rr.id });
        // Canonical match: scheme dropped and the HOST compared case-
        // insensitively (a host-case edit of a still-live URL must not read
        // as "link gone" and 409 a valid send), but the PATH exactly — review
        // tokens and short codes are case-sensitive, so a case-mangled path
        // is a dead link and must not verify as the ask.
        const bodyCarriesLink = (frag) => {
          const bare = String(frag).replace(/^https?:\/\//i, '');
          const slash = bare.indexOf('/');
          if (slash < 0) return cleanBody.includes(bare); // bare token — exact
          const host = bare.slice(0, slash).toLowerCase();
          const path = bare.slice(slash);
          for (let at = cleanBody.indexOf(path); at >= 0; at = cleanBody.indexOf(path, at + 1)) {
            if (at >= host.length && cleanBody.slice(at - host.length, at).toLowerCase() === host) return true;
          }
          return false;
        };
        const linkInBody = [short, rr.token].filter(Boolean).some(bodyCarriesLink);
        if (!linkInBody) {
          // The client forgets the tracked entry when the operator deletes
          // the line — an id arriving without its link is an anomaly, not a
          // flow.
          return abortUnsent(409, 'The review link is no longer in the message — remove the review request and try again.');
        }
        const owner = await db('customers').where({ id: rr.customer_id }).first('id', 'phone');
        // Exact E.164 match, not a last-10-digits suffix match: the owner's
        // identity is trusted downstream (customerId, consent, lock, spacing
        // history), and an international destination can share its last ten
        // digits with a US number (Codex #4339 P2).
        const ownerPhone = owner ? normalizePhone(owner.phone) : null;
        if (!owner || !ownerPhone || ownerPhone !== normalizePhone(to)) {
          return abortUnsent(422, 'This review link belongs to a different customer — remove it before sending.');
        }
        if (!trustedCustomerId) {
          trustedCustomerId = rr.customer_id;
          await refreshProviderCoordinationOwner();
        }
        // Live consent + the ask gates + the claim, serialized under the same
        // per-customer review lock the mint runs under: a draft can sit open
        // for hours, so the MINT-time gate is stale — a cadence or one-off
        // ask may have delivered since (withdrawn unscheduled rows persist
        // and are invisible to the other gates), and the customer may have
        // switched review requests to email or off. Re-validate at the
        // delivery seam so this send can't double an ask or text an
        // email-only customer.
        const { runExclusive } = require('../utils/cron-lock');
        const seam = await runExclusive(
          `review-send:${rr.customer_id}`,
          async () => {
            const consent = await ReviewService.reviewSmsAllowedNow(rr.customer_id, { allowReviewed: true });
            if (!consent.allowed) return { consent };
            const gate = await ReviewService.checkUnscheduledAskGates(rr.customer_id, { staffComposer: true });
            if (!gate.allowed) return { gate };
            // No click guard here by owner ruling: the Quick Links link is the
            // staff "send anytime" link, so a prior tap does not suppress it. A
            // tap on THIS link is still recorded and stops the cadence (/go).
            // Both stamps the owed email leg on the claim itself, so the
            // Quick Links retry path has persisted evidence this ask asked
            // for an email (GH Codex #3856 r8 P1).
            const claimed = await ReviewService.claimInlineForSend(rr.id, { emailRequested: reviewRequestEmail === true });
            if (!claimed) return { claimed: null };
            // Reserve the sms_log evidence for the 72h spacing window
            // BEFORE releasing this lock: a scheduled/shared send racing
            // this claim must see the reservation, not just the claimed
            // row's history, or both asks can slip through (GH Codex #4331
            // P2 — the reservation used to land after the lock released).
            // codex #4333 P1 (GitHub round, "correlate lock-held
            // reservations with the review request"): this reservation now
            // carries review_request_id like every other one on this seam
            // — a process death after it commits but before sendAndSettle
            // runs otherwise leaves an orphan no later retry can find (the
            // retry only excludes the NEW reservation's own id), and the
            // orphan blocks the recovered send for a full 72h and then
            // sits hidden and counted as stale. The fresh-insert branch
            // goes through the seam's reserveForRequest for the same
            // idempotent lookup-then-insert every other caller gets — a
            // retry after a lost COMMIT acknowledgement here reuses the
            // orphan instead of creating a second one, and
            // claimInlineForSend's stale-claim recovery (review-request.js)
            // now releases it by this same id.
            const reservationMetadata = JSON.stringify({ manual_send_reservation: true, review_ask_reservation: true, review_request_id: rr.id });
            const useManualReservation = !!manualReservationId && !claimedDecisionId && parkedThreadIds.length === 0;
            let reservationId;
            try {
              if (useManualReservation) {
                const [reserved] = await db('sms_log').where({ id: manualReservationId })
                  .update({ metadata: reservationMetadata, customer_id: trustedCustomerId }).returning('id');
                reservationId = reserved?.id;
              } else {
                const seamReservation = await reserveForRequest({
                  request: { id: rr.id, customer_id: trustedCustomerId },
                  to, body: cleanBody, fromPhone: reservationFromNumber,
                  extraMetadata: { manual_send_reservation: true },
                  messageType: 'manual', adminUserId: req.technicianId || null,
                });
                reservationId = seamReservation?.id;
              }
            } catch (reserveErr) {
              // A THROWN reservation write is the same no-reservation outcome
              // as an empty returning — the claim must be handed back here,
              // inside the lock, because the outer claimErr handler only
              // knows about a claim once this seam has returned it (Codex
              // #4331 P2). Cleanup failure is logged, not rethrown: the
              // caller's 503 already tells the operator to retry.
              logger.warn(`[communications] inline review reservation write failed (requestId=${rr.id} errCode=${reserveErr?.code || reserveErr?.name || "Error"})`);
              reservationId = null;
            }
            if (!reservationId) {
              // The claim already won this lock's slot — hand it back so the
              // row isn't left claimed with no reservation to show a
              // concurrent sender.
              await ReviewService.releaseInlineClaim(rr.id, claimed);
              return { reservationFailed: true };
            }
            if (useManualReservation) manualReservationId = null;
            return { claimed, reservationId };
          },
          { recordHealth: false },
        );
        if (seam?.skipped) { const skip = cronLockSkipResponse(seam, 'System is busy right now — try sending again in a moment.', 'A review request to this customer is already being sent — try again in a moment.'); return abortUnsent(skip.status, skip.error); }
        if (seam.consent) {
          return abortUnsent(422, 'This customer can no longer receive a review request by text (preferences, already-reviewed flag, or the record was removed) — remove the review link before sending.');
        }
        if (seam.gate) {
          const { REVIEW_GATE_REASONS } = require('../services/composer-customer-links');
          return abortUnsent(409, `${REVIEW_GATE_REASONS[seam.gate.outcome] || 'Review request blocked'} — remove the review link before sending.`);
        }
        if (seam.reservationFailed) {
          return abortUnsent(503, 'Could not reserve this conversation for provider delivery — try again in a moment.');
        }
        if (!seam.claimed) {
          return abortUnsent(409, 'This review link was already sent or canceled — remove it from the message and re-insert if still needed.');
        }
        claimedReviewRequestId = rr.id;
        claimedReviewClaimToken = seam.claimed;
        lockedReviewReservationId = seam.reservationId;
        // Final pre-provider fence: the token we hold must still be the live
        // claim (a stale-claim reclaim by another send supersedes it).
        if (!(await ReviewService.inlineClaimStillHeld(rr.id, claimedReviewClaimToken))) {
          claimedReviewRequestId = null;
          await releaseLockedReviewReservation();
          return abortUnsent(409, 'This review link was just claimed by another send — remove it and re-insert if still needed.');
        }
      } catch (claimErr) {
        logger.warn(`[communications] inline review pre-send claim failed — aborting send (requestId=${reviewRequestId}): ${claimErr.message}`);
        // A claim already won before the throw (e.g. the fence re-check
        // errored) must be handed back, or the row sits 'sending' and blocks
        // retries for the whole stale window.
        if (claimedReviewRequestId) {
          try {
            await require('../services/review-request').releaseInlineClaim(claimedReviewRequestId, claimedReviewClaimToken);
          } catch (releaseErr) {
            logger.warn(`[communications] inline review claim release failed (requestId=${claimedReviewRequestId}): ${releaseErr.message}`);
          }
          claimedReviewRequestId = null;
        }
        await releaseLockedReviewReservation();
        return abortUnsent(503, 'Could not verify the inserted review link — try again in a moment.');
      }
    }

    const sendStartedAt = new Date();
    // Everything that can reject without a provider side effect has finished.
    // Arm the durable marker before entering the provider pipeline; if the DB
    // cannot record that boundary, fail closed and do not send.
    if (manualReservationId && !await settleReplyHoldingReservation({ reservationId: manualReservationId, uncertain: true })) {
      return abortUnsent(503, 'Could not reserve this conversation for provider delivery — try again in a moment.');
    }
    // Human-authored only when the operator typed the body, not when an
    // unedited AI suggestion is being sent through. The stale-month guard
    // exemption rides on this; an unchanged agent draft stays month-checked
    // (an LLM is the likely source of a hallucinated stale month). Same
    // normalized comparison used below to mark the decision as sent-as-is.
    const bodyIsUnchangedAgentDraft =
      !!verifiedAgentDraft &&
      normalizeReplyForComparison(cleanBody) === normalizeReplyForComparison(verifiedAgentDraft);
    // A composer-carried card request link makes this the visit's card
    // request text itself: the canonical purpose (its policy allows the 3
    // segments a reused legacy 64-hex token reaches; the customer id and
    // phone-matched trust it requires are already enforced by the seam), the
    // template key the funnel stamps (reporting groups it with the funnel's
    // own sends) and the operator-initiated flag the funnel's admin trigger
    // carries. Under the conversational policy's 2-segment cap the send was
    // blocked — and the claim released — where the funnel accepts it (GH
    // Codex #3844 r5 P1). The composer inserts the BASE template copy.
    const cardVisitIds = cardClaim ? cardClaim.cards.map((c) => c.scheduledServiceId) : [];
    const providerMessageType = autopayLinkTokens ? 'autopay_setup_link'
      : cardClaim ? require('../services/appointment-card-request').TEMPLATE_KEY
        : (messageType || 'manual');
    // codex #5196 P1: durable pre-provider evidence for THIS send, written
    // only when it carries a validated consultation link (outreachLeadId —
    // same condition that runs the race guard below). consultationAttemptId
    // itself is declared with the function's other catch-visible state,
    // above the try block, so onDispatchAbort, the post-send definite-
    // failure cleanup below, AND the catch block's own cleanup can all
    // delete exactly this attempt. require()'d here rather than hoisted to
    // module scope — this file's other call-booking-link-text.js reach-ins
    // (linkSentRecently below) are lazy for the same reason: tests replace
    // these exports with jest.spyOn, which a module-scope destructure
    // would capture before the spy ever lands.
    const { insertConsultationLinkAttempt, deleteConsultationLinkAttempt } = require('../services/call-booking-link-text');
    // GATE_HOME_LINE: no line picked by the composer and none resolved for a
    // provider reservation — resolve it here, after every customer adoption
    // above, instead of leaving the send layer to derive a home line that
    // ignores a live conversation on another line.
    const homeLineSender = !fromNumber && !providerCoordinationFromNumber && homeLineLive()
      ? await resolveStaffSender(trustedCustomerId || null)
      : null;
    const sendMessage = (reservationId = null) => sendCustomerMessage({
      to,
      body: cleanBody,
      channel: 'sms',
      audience: trustedCustomerId ? 'customer' : 'lead',
      purpose: cardClaim ? 'card_request' : 'conversational',
      customerId: trustedCustomerId || undefined,
      identityTrustLevel: trustedCustomerId ? 'phone_matches_customer' : 'phone_provided_unverified',
      entryPoint: 'admin_communications_manual_sms',
      ...(cardClaim ? { operatorInitiated: true } : {}),
      // LIVE ETA at the TRUE provider boundary (Codex round-41 P2): the decision's ETA
      // check ran in verifyAgentDraftDecision, before this route's many link / claim /
      // consent / policy awaits. Decision-linked sends only (a hand-typed composer text
      // has no snapshot to recheck); the predicate reads the decision's persisted snapshot.
      // BILLING FACTS (amounts / payment status / Zelle) at the same boundary (Codex round-48 P1): a payment landing during those
      // awaits must not let an approved balance / status sentence reach the customer after it became false.
      // Open-loop facts (PR #5499) ride the same boundary: a promise can close, or the
      // visit-status window lapse, during those awaits too.
      ...(verifiedAgentDecision?.id ? {
        // LABEL FACTS (Codex #5416 P1): the latest visit is re-read at the same boundary.
        providerPreSendCheck: (() => {
          const checks = require('../services/agent-decision-send-checks');
          return checks.composeProviderPreSendChecks(
            checks.etaProviderPreSendCheck({ decisionId: verifiedAgentDecision.id, getBody: () => cleanBody }),
            checks.labelFactsProviderPreSendCheck({ decisionId: verifiedAgentDecision.id, getBody: () => cleanBody }),
            checks.openLoopsDecisionProviderPreSendCheck({ decisionId: verifiedAgentDecision.id }),
            checks.followupProviderPreSendCheck({ decisionId: verifiedAgentDecision.id, getBody: () => cleanBody }),
            checks.amountsProviderPreSendCheck({ decision: verifiedAgentDecision, getBody: () => cleanBody }),
            // Bar only (undefined, and filtered out, for the composer): the customer has not texted again since the card.
            barPins ? async ({ dbi } = {}) => (await require('../services/sms-suggest-mode')
              .newestInboundIdForThread(normalizePhoneLast10(to), dbi || db)) === barPins.latestInboundId
              ? { ok: true }
              : { ok: false, code: 'preview_changed', reason: 'The customer sent a new message after the card was shown; nothing was sent.' } : undefined,
          );
        })(),
      // a translation card's reply: the same boundary checks, from the trial's stored snapshot
      } : translationProviderPreSendCheck ? { providerPreSendCheck: translationProviderPreSendCheck }
        // the office's like (POST /messages/:id/like): under the phone lock, any newer text in either
        // direction stops it; only this send's own reservation row is left out
        : likeTarget ? {
          providerPreSendCheck: async ({ dbi } = {}) => (await require('../services/sms-office-like')
            .newerThreadMessageExists(dbi || db, likeTarget, { excludeLogIds: manualReservationId ? [manualReservationId] : [] })
            ? { ok: false, code: 'like_target_changed', reason: 'A newer text is in this thread, so the like was not sent.' }
            : { ok: true }),
        } : {}),
      // codex #5018 pre-push P2: a consultation link can ride this composer
      // send (a pasted URL, or one the operator typed in) without the
      // phone-locked handoff call-booking-link-text.js's own worker holds —
      // linkSentRecently only sees committed sms_log rows and excludes
      // unresolved reservations, so a composer send racing the worker's
      // final check could reach Twilio alongside the automated one. The
      // SAME phone lock admin-leads.js's manual send already uses
      // (lockSmsPhone, matching applyInboundOptout's own key) serializes
      // the two. Applied to every composer SMS to this route, not only
      // consultation-carrying ones — it is a phone lock only, so manual
      // semantics (staff can always send, no delivered-link block) are
      // unconditionally unchanged either way, and narrowing it to just the
      // consultation-carrying sends would add conditional complexity for
      // no behavioral difference.
      //
      // codex #5018 r15 P2 follow-up: now that the lock is held, ALSO
      // re-run that lane's own linkSentRecently read on this same
      // connection — but only when this send itself carries a validated
      // consultation link (outreachLeadId, set above by bearerCheck's own
      // checkConsultationLinkSend — the SAME short/long-form resolution
      // linkSentRecently uses). An ordinary composer text with no
      // consultation link has nothing for that lane's worker to race.
      // Scoped to MANUAL_SEND_RACE_GUARD_WINDOW_MS (minutes), never the
      // 14-day dedupe window — staff may deliberately resend an older link.
      //
      // codex #5196 P1: onDispatchStart/onDispatchAbort write and clear the
      // shared consultation_link_send_attempts row at twilio.js's own REAL
      // attempt boundary — see admin-leads.js's identical hooks for what
      // gap this closes. Only when this send carries a validated
      // consultation link, same as the race guard just below.
      onDispatchStart: outreachLeadId ? (async () => {
        consultationAttemptId = await insertConsultationLinkAttempt({
          leadId: outreachLeadId, toPhone: to, source: 'admin_communications_manual_sms',
        });
      }) : undefined,
      onDispatchAbort: outreachLeadId ? (() => deleteConsultationLinkAttempt(consultationAttemptId)) : undefined,
      // codex #5196 r4 P2: fires instead of onDispatchAbort when Twilio
      // rejects the send outright, while lockSmsPhone below is still held —
      // same cleanup, same condition.
      onDispatchRejected: outreachLeadId ? (() => deleteConsultationLinkAttempt(consultationAttemptId)) : undefined,
      withSmsHandoff: (dispatch) => db.transaction(async (trx) => {
        await lockSmsPhone(trx, to);
        if (outreachLeadId) {
          const { linkSentRecently, MANUAL_SEND_RACE_GUARD_WINDOW_MS } = require('../services/call-booking-link-text');
          // codex #5196 P2: matchPhone scopes this manual-window check to
          // THIS send's own destination (`to`) — see admin-leads.js's
          // identical guard for why a lead-wide check over-refuses after a
          // phone correction.
          if (await linkSentRecently(trx, outreachLeadId, new Date(), { windowMs: MANUAL_SEND_RACE_GUARD_WINDOW_MS, matchPhone: to })) {
            return { ok: false, code: 'LINK_SENT_RECENTLY_RACE', reason: 'A booking link was just texted to this number a moment ago', retryable: false };
          }
        }
        return dispatch(trx);
      }),
      // codex #5018 structural fix (post-r7): opts INTO twilio.js's in-
      // transaction sms_log insert so linkSentRecently (the race target
      // named in the comment above) sees the evidence before the phone
      // lock releases. Safe: this handoff takes only the advisory
      // lockSmsPhone above — no row lock (customers, leads, etc.) is held
      // before the insert takes sms_log's customer_id FK KEY SHARE.
      logInHandoff: true,
      providerHandoffReservation: reservationId
        ? require('../services/messaging/provider-handoff-reservation').borrowProviderHandoffReservation({
          reservationId,
          to,
          fromNumber: reservationFromNumber,
          body: cleanBody,
          messageType: providerMessageType,
          adminUserId: req.technicianId,
        })
        : null,
      metadata: {
        // An Auto Pay setup link makes this an Auto Pay customer SMS whatever
        // the composer called it — the classifier keys on this prefix; a
        // card request link, the funnel's own template key.
        original_message_type: providerMessageType,
        ...(autopayLinkTokens ? { autopay_setup_tokens: autopayLinkTokens } : {}),
        ...(cardClaim ? { scheduled_service_id: cardVisitIds[0], trigger: 'admin', ...(cardVisitIds.length > 1 ? { scheduled_service_ids: cardVisitIds } : {}) } : {}),
        // The visits the draft's reschedule / appointment links point at: the shared send step holds
        // the text when any is a live street-level address hold (street-level-hold.js).
        ...(linkedVisitIds.length ? { linked_scheduled_service_ids: linkedVisitIds } : {}),
        adminUserId: req.technicianId,
        agentDecisionId: verifiedAgentDecision?.id || undefined,
        // Parked ids ride into the provider-created sms_log row (same as
        // the scheduled path) so a crash between Twilio's accept and the
        // post-send resolution recovers as ignored, not reopened.
        parkedDecisionIds: parkedThreadIds.length ? parkedThreadIds : undefined,
        agentDraft: verifiedAgentDraft || undefined,
        suggestedReply: verifiedAgentDraft || undefined,
        fromNumber: providerCoordinationFromNumber || fromNumber || homeLineSender || undefined,
        ...mediaMetadata,
        // Operator hand-typed (or edited) this body in the Comms composer —
        // exempt it from the stale-month guard so an intentional reference to
        // a past visit ("Adam visited back in April") isn't rejected as a
        // stale template render. NOT set for an unchanged AI draft. Scoped to
        // this human-compose route, never inferred from messageType.
        // See services/sms-guard.js.
        humanAuthored: !bodyIsUnchangedAgentDraft,
      },
    });
    const dispatch = async () => {
      const sendAndSettle = async () => {
        let result;
        let reviewReservationId = null;
        const settleReviewReservation = async (outcome) => {
          if (!reviewReservationId) return;
          // A real provider log replaces the pre-send evidence. Otherwise
          // keep the reservation: even a failed UPDATE must retain the hold.
          if (require('../services/sms-auto-send').isRealProviderSend(outcome)) {
            try {
              const logged = outcome.providerMessageId && await db('sms_log')
                .where({ twilio_sid: outcome.providerMessageId, direction: 'outbound' }).first('id');
              if (logged) await releaseReservationById({ id: reviewReservationId });
              else if (!await settleReplyHoldingReservation({
                reservationId: reviewReservationId,
                acceptedResult: outcome,
              })) throw new Error('Review reservation promotion did not land');
            } catch (stampErr) {
              logger.warn(`[communications] accepted review keeps its reservation (${reviewReservationId}): ${stampErr.message}`);
            }
          } else if (outcome?.deliveryOutcome === 'not_sent') {
            await releaseReservationById({ id: reviewReservationId });
          }
        };
        try {
          // Recheck the held inline claim at the actual provider boundary.
          if (claimedReviewRequestId && !(await require('../services/review-request')
            .inlineClaimStillHeld(claimedReviewRequestId, claimedReviewClaimToken))) {
            // The lock-held seam above may already have reserved sms_log
            // evidence for this attempt — this send is not happening, so it
            // must not keep holding the 72h window.
            await releaseLockedReviewReservation();
            return { sent: false, blocked: true, code: 'REVIEW_CLAIM_LOST', httpStatus: 409,
              reason: 'This review link was claimed by another send. Remove it and re-insert if still needed.' };
          }
          if (lockedReviewReservationId) {
            // Claimed-link path: the review-send lock above already reserved
            // this row before releasing, so the 72h window was covered the
            // whole time — reuse it rather than reserving twice.
            reviewReservationId = lockedReviewReservationId;
          } else if (reviewLooking) {
            const metadata = JSON.stringify({ manual_send_reservation: true, review_ask_reservation: true });
            if (manualReservationId && !claimedDecisionId && parkedThreadIds.length === 0) {
              const [reserved] = await db('sms_log').where({ id: manualReservationId }).update({ metadata, customer_id: trustedCustomerId }).returning('id');
              if (!reserved) throw new Error('Manual send reservation was lost before review dispatch');
              reviewReservationId = manualReservationId;
            } else {
              const [reservation] = await db('sms_log').insert({
                customer_id: trustedCustomerId, direction: 'outbound',
                from_phone: reservationFromNumber, to_phone: to,
                message_body: cleanBody, status: 'sending', message_type: 'manual',
                admin_user_id: req.technicianId || null, metadata,
              }).returning('id');
              if (!reservation) throw new Error('Could not reserve review ask before sending');
              reviewReservationId = reservation.id;
            }
            // A reservation linked to suggestions keeps its own lifecycle.
            // Review evidence is separate so either settlement can fail safely.
            if (reviewReservationId === manualReservationId) manualReservationId = null;
          }
          reviewProviderStarted = true;
          result = await sendMessage(reviewReservationId || manualReservationId);
          if (!claimedReviewRequestId) await settleReviewReservation(result);
        } catch (err) {
          if (result) err.providerOutcome = result;
          if (!reviewProviderStarted) err.providerOutcome = { sent: false, deliveryOutcome: 'not_sent' };
          if (!claimedReviewRequestId) await settleReviewReservation(err.providerOutcome);
          if (claimedReviewRequestId) {
            reviewSettlementAttempted = true;
            try {
              await settleInlineReviewAfterThrow({ err, requestId: claimedReviewRequestId,
                claimToken: claimedReviewClaimToken, emailRequested: reviewRequestEmail === true });
              await settleReviewReservation(err.providerOutcome);
            } catch (claimErr) {
              logger.warn(`[communications] inline review claim cleanup failed (requestId=${claimedReviewRequestId}): ${claimErr.message}`);
            }
          }
          throw err;
        }
        if (claimedReviewRequestId) {
          reviewSettlementAttempted = true;
          try {
            reviewEmailOutcome = await settleInlineReviewAfterSend({
              result, requestId: claimedReviewRequestId, claimToken: claimedReviewClaimToken, emailRequested: reviewRequestEmail === true,
            });
            // A URL-only provider log may not classify as an ask. Preserve
            // explicit evidence until the tracked delivery stamp succeeds.
            await settleReviewReservation(result);
          } catch (markErr) {
            logger.warn(`[communications] inline review mark-delivered failed (requestId=${claimedReviewRequestId}): ${markErr.message}`);
            // Both: the text left but its delivery stamp (or the email copy)
            // threw — say the email leg did not go out rather than reporting a
            // bare "Message sent." (GH Codex #3856 r3 P2).
            if (reviewRequestEmail === true && !reviewEmailOutcome) {
              reviewEmailOutcome = { sent: false, reason: 'email_not_attempted' };
            }
          }
        }
        return result;
      };
      return reviewLooking
        // Tracked, pasted or typed: a review link goes out when staff press Send.
        // Only an earlier review text with an unknown outcome holds it.
        ? require('../services/review-ask-dispatch').dispatchReviewAsk(trustedCustomerId, sendAndSettle,
          { excludeRequestId: claimedReviewRequestId, excludeReservationId: lockedReviewReservationId })
        : sendAndSettle();
    };
    const result = prepLinkSends
      ? await dispatchPrepLinkSend(prepLinkSends, dispatch, req.technicianId || null, () => require('../services/composer-customer-links')
        .recheckPrepLinks(cleanBody, normalizePhoneLast10(to), {
          trustedCustomerId: trustedCustomerId || null,
          usDestination: /^\+1\d{10}$/.test(String(normalizePhone(to) || '')),
        }))
      : await dispatch();
    const ambiguousProviderOutcome = autoSendExecutor.isAmbiguousProviderOutcome(result);
    const realProviderSend = autoSendExecutor.isRealProviderSend(result);
    // codex #5196: a DEFINITE failure (never real, never ambiguous) clears
    // the attempt row onDispatchStart wrote above.
    if (consultationAttemptId != null && !realProviderSend && !ambiguousProviderOutcome) {
      await deleteConsultationLinkAttempt(consultationAttemptId);
    }
    // A definitive result settles the marker. Uncertainty keeps its linked
    // decisions held until a sent row or an operator verdict reconciles them.
    if (ambiguousProviderOutcome) await holdManualReservation();
    else if (realProviderSend && manualReservationId) {
      await settleReplyHoldingReservation({ reservationId: manualReservationId, acceptedResult: result });
    } else await clearManualReservation();
    if (result.blocked || result.sent === false || ambiguousProviderOutcome) {
      if (ambiguousProviderOutcome) {
        await holdBearerStateAmbiguous(result);
      } else {
        // The reply never left — release the claims and the parked cards.
        await releaseCardClaim();
        await restoreContractLinks();
      }
      // Definitive no-send: the project delivery claim is handed back (an
      // ambiguous outcome kept it above — this is a no-op then).
      await releaseProjectClaim();
      if (claimedReviewRequestId && !reviewSettlementAttempted && !ambiguousProviderOutcome) {
        await require('../services/review-request').releaseInlineClaim(claimedReviewRequestId, claimedReviewClaimToken);
      }
      // A refusal BEFORE provider entry (dispatchReviewAsk's spacing / busy /
      // history-unavailable refusals, a prep-link recheck refusal) never ran
      // sendAndSettle, so nothing settled the reservation the claimed-link
      // seam took under the lock — hand it back, or it holds the 72-hour
      // window with no provider attempt behind it (pre-push codex P1 on
      // #4331). Once the provider was entered, sendAndSettle owns it.
      if (!reviewProviderStarted) await releaseLockedReviewReservation();
      if (!ambiguousProviderOutcome) {
        await reopenScheduledSuggestions({
          decisionIds: [claimedDecisionId, ...parkedThreadIds],
          reason: 'Send was blocked or failed — suggestion reopened.',
        });
      }
      // LINK_SENT_RECENTLY_RACE (the manual-send race guard, above) rides
      // through the ordinary withSmsHandoff → sendCustomerMessage → result
      // pipeline, which carries no httpStatus of its own (unlike the
      // early short-circuit blocks above that set one directly) — mapped
      // to 409 here, same status the pre-push review-claim-lost block uses
      // for "conflicts with something that just happened".
      const statusCode = result.code === 'LINK_SENT_RECENTLY_RACE' ? 409 : (result.httpStatus || 422);
      return res.status(statusCode).json({
        ...result,
        error: result.reason || result.code || 'SMS send blocked/failed',
      });
    }

    // A composer-inserted review link rode this body — the send that just
    // left IS the ask, so stamp the claimed inline row delivered (validation
    // — real inline row, recipient owns it, link in body — already ran at
    // the pre-send claim above; the claim is the key here). Guarded on a
    // REAL provider send (same sentinel rule as the SLA stamp below — a
    // suppressed send reports sent:true with nothing actually delivered, and
    // marking then would silently drop the ask); a suppressed send hands the
    // claim back instead. Fail-soft: bookkeeping never breaks a send that
    // already happened — a stranded 'sending' claim is reconciled by
    // claimInlineForSend on the next attempt (repaired to sent from the
    // outbound log, or released once the provider confirms nothing left).
    // Composer-carried Auto Pay links: stamp sent_at after a REAL provider
    // send, exactly as the service's own SMS path does (sent_at only —
    // updated_at is the completion lease token; a row that left 'pending'
    // meanwhile is left alone). Fail-soft: the text is already out
    // (pre-push Codex P1 on #3812).
    if (autopayLinkTokens && result?.sent) {
      try {
        const { isRealProviderSend } = require('../services/sms-auto-send');
        if (isRealProviderSend(result)) {
          await db('appointment_card_requests')
            .whereIn('token', autopayLinkTokens)
            .where({ status: 'pending' })
            .whereNull('sent_at')
            .update({ sent_at: new Date() });
        }
      } catch (stampErr) {
        logger.warn(`[communications] Auto Pay link sent_at stamp failed (text already sent): ${stampErr.message}`);
      }
    }
    // Composer-carried statement links: a REAL provider send is the
    // statement's first delivery — finalized → sent through the email
    // delivery's own writer (fail-soft: lifecycle bookkeeping, no resend
    // risk — the statement stays payable either way).
    if (statementLinkIds && result?.sent) {
      try {
        const { isRealProviderSend } = require('../services/sms-auto-send');
        if (isRealProviderSend(result)) await require('../services/composer-customer-links').markStatementsSent(statementLinkIds, { actorTechnicianId: req.technicianId || null, actorRole: req.techRole || null });
      } catch (stampErr) {
        logger.warn(`[communications] statement sent stamp failed (text already sent): ${stampErr.message}`);
      }
    }
    // Composer-carried moving links: a REAL provider send is the link's
    // delivery, which the Customer 360 Moving card shows (fail-soft
    // bookkeeping: the text already left).
    if (movingLinkMoveIds && result?.sent) {
      try {
        const { isRealProviderSend } = require('../services/sms-auto-send');
        if (isRealProviderSend(result)) await require('../services/customer-moves').markLinkSent(movingLinkMoveIds, { channel: 'sms', actorId: req.technicianId || null });
      } catch (stampErr) {
        logger.warn(`[communications] moving link sent stamp failed (text already sent) (${stampErr?.code || stampErr?.name || 'Error'})`);
      }
    }
    // Composer-carried contract signing links: a REAL provider send is the
    // delivery — record it on the contract's timeline (the row was
    // activated before the call); a suppressed send hands the prepared link
    // back. Fail-soft: bookkeeping never breaks a send that already left,
    // and a restore that misses leaves the row activated (inserts refuse
    // until the window closes — never a rotation).
    if (contractActivations) {
      const activations = contractActivations;
      contractActivations = null;
      try {
        const { isRealProviderSend } = require('../services/sms-auto-send');
        const contracts = require('./admin-contracts');
        if (isRealProviderSend(result)) await contracts.recordPreparedShareLinkSends(activations, req, result);
        else await contracts.restorePreparedShareLinks(activations, req, { reason: 'Send was suppressed (no provider delivery)' });
      } catch (bookErr) {
        logger.warn(`[communications] contract link send bookkeeping failed: ${bookErr.message}`);
      }
    }
    // Composer-carried card request links: a REAL provider send IS the
    // visit's one card-request text — mark the request row (the claim
    // stays); a suppressed send hands the claim back (same sentinel rule as
    // the review seam). The service's finalizer parks the claim and alerts
    // the office itself when the marker cannot land, so nothing here can
    // risk a second text.
    if (cardClaim) {
      const claim = cardClaim;
      cardClaim = null;
      try {
        const { isRealProviderSend } = require('../services/sms-auto-send');
        const links = require('../services/composer-customer-links');
        if (isRealProviderSend(result)) {
          if (!await links.markCardRequestSends(claim)) logger.warn('[communications] card request sent marker did not land (claim parked, office alerted)');
        } else {
          await links.releaseCardRequestSends(claim);
        }
      } catch (markErr) {
        logger.warn(`[communications] card request claim finalize failed (text already sent): ${markErr.message}`);
      }
    }
    // The text left — the project delivery claim has covered its window; the
    // row's delivery state is restored (the text is a re-share, not a delivery).
    await releaseProjectClaim();

    // A reply from the Comms composer is a first response to any open lead
    // with this phone — stamp the Speed-to-Lead clock (SLA truth only; lead
    // status/linkage untouched). Operator-approved AI drafts count too: a
    // human chose to send them. Gated on a REAL provider send —
    // sendCustomerMessage reports sent:true with a sentinel providerMessageId
    // on suppression paths (gate off, template disabled, owner-SMS kill)
    // where nothing actually left. Fail-soft — bookkeeping never breaks a send.
    try {
      const { isRealProviderSend } = require('../services/sms-auto-send');
      if (isRealProviderSend(result)) {
        const { stampFirstResponseByContact } = require('../services/lead-estimate-link');
        await stampFirstResponseByContact({
          phone: to,
          performedBy: req.technicianId ? `admin:${req.technicianId}` : 'admin',
        });
      }
    } catch (stampErr) {
      logger.warn(`[admin-communications] first-response stamp failed: ${stampErr.message}`);
    }

    // Consultation's lead-only fallback: no customer resolved, but a
    // specific lead did (leadId, verified above). The audit row + status
    // transition POST /admin/leads/:id/send-sms records for its OWN sends
    // — the SAME function, so the two routes can never drift (pre-push
    // Codex P1: this send is never rerouted there, only leadId rides
    // along). Fail-soft, same rule as the stamp above — the text already left.
    await recordVerifiedLeadSmsOutreach([outreachLeadId, estimateOutreachLeadId], {
      to, cleanBody, result, performedBy: req.technician?.name || 'Admin',
    });

    let linkedDecisionSettlementComplete = true;
    if (verifiedAgentDecision && verifiedAgentDraft) {
      const draftMatched = normalizeReplyForComparison(cleanBody) === normalizeReplyForComparison(verifiedAgentDraft);
      try {
        const settled = await db('agent_decisions')
          .where({ id: verifiedAgentDecision.id })
          .whereIn('status', ['scheduled', 'pending_review'])
          .update({
            status: draftMatched ? 'accepted' : 'corrected',
            human_verdict: draftMatched ? 'accepted' : 'corrected',
            correction_note: draftMatched
              ? 'Agent Review draft sent from SMS inbox.'
              : 'Agent Review draft edited and sent from SMS inbox.',
            reviewed_by: req.technicianId || 'Admin',
            reviewed_at: new Date(),
            updated_at: new Date(),
          });
        if (!settled) linkedDecisionSettlementComplete = false;
      } catch (reviewErr) {
        linkedDecisionSettlementComplete = false;
        logger.warn(`[agent-review] failed to mark inbox draft decision reviewed: ${reviewErr.message}`);
      }
    }

    // Suggestions parked before the provider call resolve as ignored — the
    // operator saw them and chose their own reply; their drafts return to
    // the judge pool against the reply that just went out.
    if (parkedThreadIds.length) {
      const ignored = await ignoreParkedSuggestions({ decisionIds: parkedThreadIds, reviewedBy: req.technicianId || 'Admin' });
      if (ignored !== parkedThreadIds.length) linkedDecisionSettlementComplete = false;
    }

    // Cards published BETWEEN the park commit and send completion — the
    // shared post-reply sweep (sms-suggest-mode.js), retried once.
    await sweepStaleSuggestionsAfterReply({
      phoneLast10: normalizePhoneLast10(to),
      sendStartedAt,
      excludeDecisionId: verifiedAgentDecision?.id,
      reviewedBy: req.technicianId || 'Admin',
      note: 'Staff sent their own reply from the SMS inbox.',
    });
    // Accepted evidence stays linked until every known decision has durably
    // settled. Recovery can finish any partial bookkeeping from this row.
    if (realProviderSend && linkedDecisionSettlementComplete) await clearManualReservation();
    await require('../services/sms-inbox-triage').maybeClearInboxAfterRouteSend(req, { realProviderSend, likeTarget, barPins, to, customerId, sendStartedAt, isTechnician: isTechnicianRequest(req), logger }); res.json(reviewEmailOutcome ? { ...result, reviewEmail: reviewEmailOutcome } : result);
  } catch (err) {
    const catchProviderOutcome = err?.providerOutcome;
    const ambiguousProviderOutcome = autoSendExecutor.isAmbiguousProviderOutcome(catchProviderOutcome);
    const realProviderSend = autoSendExecutor.isRealProviderSend(catchProviderOutcome);
    // codex #5196: same definite-failure cleanup as the resolved-result
    // path above, for a throw that reached (or passed through) onDispatchStart.
    if (consultationAttemptId != null && !realProviderSend && !ambiguousProviderOutcome) {
      const { deleteConsultationLinkAttempt } = require('../services/call-booking-link-text');
      await deleteConsultationLinkAttempt(consultationAttemptId);
    }
    if (ambiguousProviderOutcome) await holdManualReservation();
    else if (realProviderSend && manualReservationId) {
      await settleReplyHoldingReservation({ reservationId: manualReservationId, acceptedResult: catchProviderOutcome });
    } else await clearManualReservation();
    // Same for the inline review claim: a throw with NO confirmed provider
    // acceptance means the ask never left — hand the claim back so an
    // immediate retry isn't blocked for the 10-minute stale window. A throw
    // AFTER acceptance (err.providerOutcome.sent === true, the scheduler's
    // same convention) means the ask DID text: stamp it delivered instead so
    // it can never go out twice. Between those two, uncertainty retains the
    // evidence: only a throw raised BEFORE provider entry is definitively a
    // non-send, so that is the only case normalized to 'not_sent' here, and a
    // path that already settled the ask is left alone.
    if (claimedReviewRequestId && !reviewSettlementAttempted) {
      if (!reviewProviderStarted) err.providerOutcome = { sent: false, deliveryOutcome: 'not_sent' };
      try {
        await settleInlineReviewAfterThrow({
          err, requestId: claimedReviewRequestId, claimToken: claimedReviewClaimToken, emailRequested: reviewRequestEmail === true,
        });
      } catch (claimErr) {
        logger.warn(`[communications] inline review claim cleanup failed (requestId=${claimedReviewRequestId}): ${claimErr.message}`);
      }
    }
    // Same rule as the refused-result branch: a throw before provider entry
    // (dispatch itself failing) leaves the lock-held reservation unsettled.
    if (!reviewProviderStarted) await releaseLockedReviewReservation();
    // A throw carrying an explicit uncertain provider outcome holds the
    // bearer state exactly as the
    // resolved-result branch does (GH Codex #3851 r5 P1): the provider may
    // hold the text, so the claim and the activated link stay consumed.
    if (ambiguousProviderOutcome) {
      await holdBearerStateAmbiguous({ code: err.providerOutcome.providerErrorCode || 'PROVIDER_FAILURE' });
    }
    // The project delivery claim is handed back on a throw too — accepted,
    // or definitively not sent; an ambiguous outcome kept it above.
    await releaseProjectClaim();
    // Same convention for the card request claim: accepted → mark, else release.
    if (cardClaim) {
      if (autoSendExecutor.isRealProviderSend(err?.providerOutcome)) {
        const claim = cardClaim;
        cardClaim = null;
        try {
          await require('../services/composer-customer-links').markCardRequestSends(claim);
        } catch (markErr) {
          logger.warn(`[communications] card request claim finalize failed after a throw: ${markErr.message}`);
        }
      } else {
        await releaseCardClaim();
      }
    }
    // Same convention for the statement stamp (GH Codex #3844 r3 P1): an
    // accepted-then-thrown send DID deliver the statement.
    if (statementLinkIds && autoSendExecutor.isRealProviderSend(err?.providerOutcome)) {
      try {
        await require('../services/composer-customer-links').markStatementsSent(statementLinkIds, { actorTechnicianId: req.technicianId || null, actorRole: req.techRole || null });
      } catch (stampErr) {
        logger.warn(`[communications] statement sent stamp failed after a throw: ${stampErr.message}`);
      }
    }
    // And for the moving links: an accepted-then-thrown send DID deliver them.
    if (movingLinkMoveIds && autoSendExecutor.isRealProviderSend(err?.providerOutcome)) {
      try {
        await require('../services/customer-moves').markLinkSent(movingLinkMoveIds, { channel: 'sms', actorId: req.technicianId || null });
      } catch (stampErr) {
        logger.warn(`[communications] moving link sent stamp failed after a throw (${stampErr?.code || stampErr?.name || 'Error'})`);
      }
    }
    // And for the activated contract links: accepted → record, else hand back.
    if (contractActivations) {
      if (autoSendExecutor.isRealProviderSend(err?.providerOutcome)) {
        const activations = contractActivations;
        contractActivations = null;
        try {
          await require('./admin-contracts').recordPreparedShareLinkSends(activations, req, err.providerOutcome);
        } catch (bookErr) {
          logger.warn(`[communications] contract link send record failed after a throw: ${bookErr.message}`);
        }
      } else {
        await restoreContractLinks();
      }
    }
    // Guarded reopen: anything the send actually resolved before the throw
    // is no longer 'scheduled' and no-ops here.
    if (!ambiguousProviderOutcome && !realProviderSend && (claimedDecisionId || parkedThreadIds.length)) {
      await reopenScheduledSuggestions({
        decisionIds: [claimedDecisionId, ...parkedThreadIds],
        reason: 'Send errored — suggestion reopened.',
      });
    }
    notifyTwilioFailure({
      channel: 'sms',
      direction: 'outbound',
      phase: 'send_api',
      status: 'failed',
      errorMessage: err.message,
      from: req.body?.fromNumber,
      to: req.body?.to,
      link: '/admin/communications',
    });
    next(err);
  }
}
const { onSiteSmsMiddleware, onSiteCallMiddleware } = require('../services/onsite-contact-comms');
router.post('/sms', onSiteSmsMiddleware, sendSmsHandler);

// POST /api/admin/communications/name-check — the composer's note when a greeting uses another
// listed spelling of the customer's first name ("Hi Gina," to a record that says Gena). Read-only:
// it answers the fixes and the fixed text, and the composer changes nothing unless the user taps
// the fix. Only a count is logged, never the words.
const NAME_CHECK_MAX_TEXT = 2000;
router.post('/name-check', async (req, res, next) => {
  try {
    const { customer_id: customerId, text } = req.body || {};
    if (typeof customerId !== 'string' || !UUID_RE.test(customerId)) {
      return res.status(400).json({ error: 'customer_id must be a UUID' });
    }
    if (typeof text !== 'string' || text.length > NAME_CHECK_MAX_TEXT) {
      return res.status(400).json({ error: `text must be a string of at most ${NAME_CHECK_MAX_TEXT} characters` });
    }
    // A technician sees only customers on their own route; out of scope reads as unknown.
    if (isTechnicianRequest(req) && !(await mayMessageCustomer(req, customerId))) {
      return res.json({ fixes: [], text });
    }
    const customer = await db('customers').where({ id: customerId }).first('first_name', 'last_name');
    if (!customer) return res.json({ fixes: [], text });
    const checked = respellRecordName(text, { firstName: customer.first_name, lastName: customer.last_name });
    logger.info(`[name-check] ${checked.fixes.length} greeting name fix(es) offered`);
    return res.json({ fixes: checked.fixes, text: checked.text });
  } catch (err) {
    return next(err);
  }
});

// POST /api/admin/communications/send-prep — manual prep-guide send for a
// customer picked by name ("Send prep guide" button). Smart channel: emails
// the prep guide on the operator-chosen channel (email / sms / both — owner
// ruling 2026-09-03). All PREP_CONFIG pests are allowed — every prep.* guide.
const { isSupportedPestType, isSupportedChannel } = require('../services/prep-guide-sender');

// Operator copy for a prep send that delivered nothing, by reason.
const PREP_REFUSAL_COPY = {
  customer_not_found: () => 'That customer could not be found.',
  no_email: () => 'This customer has no email on file — choose Text instead.',
  no_phone: () => 'This customer has no phone number on file — choose Email instead.',
  no_upcoming_visit: () => 'This guide can only be texted as a link, and the customer has no upcoming visit of that type to attach it to — email it, or book the visit first.',
  // One prep page per visit: the row's page already renders another guide,
  // and re-keying it would flip every link already delivered.
  prep_page_taken: (r) => `This guide can only be texted as a link, and the customer's next visit already carries the ${r.takenBy || 'other'} prep page — email this guide instead.`,
  prep_link_failed: () => "Couldn't build the guide page link for this visit — try again.",
  prep_guide_inactive: (r) => `The ${r.label || 'prep'} guide has no active version in Email Templates — activate it before texting a prep link.`,
  prep_page_expired: () => 'The prep page link for this visit has expired — email this guide instead.',
  prep_send_pending: (r) => `The ${r.label || 'prep'} guide for this visit is already queued to send automatically — it will go out on its own.`,
  prep_send_busy: () => 'Another prep send for this customer is in progress — try again in a moment.',
  unsupported_pest_type: () => 'That prep type is not available yet.',
  unsupported_channel: () => 'Choose Email, Text, or Both.',
  // The sprinkler timer guide is a seasonal tip for recurring lawn customers, sent once.
  not_recurring_lawn: () => 'The sprinkler timer guide is for recurring lawn customers who get the Monday watering plan — this customer is not one, so it was not sent.',
  seasonal_tips_off: () => 'This customer turned off Seasonal Lawn Tips, and the sprinkler timer guide is one — it was not sent.',
  email_opted_out: () => 'This customer turned off email — choose Text to send the sprinkler timer guide link instead.',
  seasonal_tips_not_opted_in: () => 'A sprinkler timer guide text needs the customer\'s Seasonal Lawn Tips opt-in (a text is a marketing message) — this customer has not opted in, so choose Email.',
  guide_already_sent: (r) => `This customer already received the sprinkler timer guide${r.sentAt ? ` on ${new Date(r.sentAt).toLocaleDateString('en-US', { timeZone: 'America/New_York' })}` : ''} — it is sent once. The guide link is in the composer's link library if they need it again.`,
  guide_check_failed: () => "Couldn't confirm this customer's preferences or send history — try again.",
};
// Both delivered the email but not the text: why the text did not go, by the
// link's own reason (an unplanned text); anything else = the number.
const PREP_TEXT_DOWN_COPY = {
  seasonal_tips_not_opted_in: () => 'The text was not sent — a sprinkler timer guide text needs the customer\'s Seasonal Lawn Tips opt-in, and this customer has not opted in.',
  no_upcoming_visit: () => 'The text was not sent — this guide can only be texted as a link, and the customer has no upcoming visit of that type to attach it to.',
  prep_page_taken: (r) => `The text was not sent — the customer's next visit already carries the ${r.takenBy || 'other'} prep page.`,
  prep_link_failed: () => 'The text was not sent — the guide page link could not be built; try Text again later.',
  prep_guide_inactive: (r) => `The text was not sent — the ${r.label || 'prep'} guide has no active version in Email Templates.`,
  prep_page_expired: () => 'The text was not sent — the prep page link for this visit has expired.',
};
// SendGrid MAY have accepted the email (post-dispatch throw): the page claim
// is kept and "try again" would double-send the guide (GH Codex #3856 r8 P2).
// Standalone guide texts also retain uncertain provider outcomes for reconciliation.
const PREP_EMAIL_UNCERTAIN_COPY = "The prep email may or may not have gone out — check the customer's email log before sending it again.";

function manualPrepMessage(result) {
  if (!result.ok) {
    if (result.emailUncertain) return PREP_EMAIL_UNCERTAIN_COPY;
    const copy = PREP_REFUSAL_COPY[result.reason];
    return copy ? copy(result) : "Couldn't send the prep — check the customer's contact info and try again.";
  }
  const parts = [];
  if (result.emailSent) parts.push(`emailed to ${result.emailAddress}`);
  if (result.smsSent) parts.push(`texted to ${result.phone}`);
  const sent = `${result.label} prep ${parts.join(' and ')}.`;
  if (result.reason !== 'partial') return sent;
  if (result.pestType === 'sprinkler_timer') {
    const missing = result.failedChannel === 'sms' ? 'Text' : 'Email';
    return `${sent} ${missing} delivery was not confirmed. Check delivery history; this one-time guide cannot be retried with Send prep guide.`;
  }
  if (result.failedChannel === 'sms') {
    const why = PREP_TEXT_DOWN_COPY[result.smsLinkReason];
    return `${sent} ${why ? why(result) : 'The text did not go out — send it again as Text once the number is confirmed.'}`;
  }
  if (result.emailSkipReason === 'email_opted_out') return `${sent} The email was not sent — this customer turned off email.`;
  return result.emailUncertain
    ? `${sent} The email may or may not have gone out — check the customer's email log before sending it again.`
    : `${sent} The email did not go out — send it again as Email once the address is confirmed.`;
}

router.post('/send-prep', async (req, res, next) => {
  try {
    const { customerId, pestType = 'flea', channel = 'both' } = req.body || {};
    if (!customerId) return res.status(400).json({ error: 'customerId required' });
    if (!(await technicianCustomerGuard(req, res, customerId))) return undefined;
    if (!isSupportedPestType(pestType)) {
      return res.status(400).json({ error: `Unsupported prep type: ${pestType}` });
    }
    if (!isSupportedChannel(channel)) {
      return res.status(400).json({ error: 'channel must be one of email, sms, both' });
    }
    const { sendPrepToCustomer } = require('../services/prep-guide-sender');
    const result = await sendPrepToCustomer({ customerId, pestType, channel, actorId: req.technicianId || null });
    const message = manualPrepMessage(result);
    if (!result.ok) {
      const status = result.reason === 'customer_not_found' ? 404 : 400;
      return res.status(status).json({ error: message, result });
    }
    res.json({ success: true, partial: result.reason === 'partial', message, result });
  } catch (err) { next(err); }
});

// POST /api/admin/communications/send-howto — a Quick Links how-to guide
// emailed to a customer picked by name (owner 2026-11-20). Email only.
const HOW_TO_REFUSAL_COPY = {
  customer_not_found: 'That customer could not be found.',
  no_email: 'This customer has no email on file — put the steps in your message instead.',
  email_blocked: "This customer's email address is blocked or unsubscribed — the guide was not sent.",
  email_opted_out: 'This customer turned off email — put the steps in your message instead.',
  prefs_unavailable: "Couldn't confirm this customer's email preference — try again.",
  unsupported_guide: 'That guide is not available.',
};
router.post('/send-howto', async (req, res, next) => {
  try {
    const { customerId, guideKey } = req.body || {};
    if (!customerId) return res.status(400).json({ error: 'customerId required' });
    if (!(await technicianCustomerGuard(req, res, customerId))) return undefined;
    const { sendHowToGuideToCustomer, isSupportedGuide } = require('../services/how-to-guide-sender');
    if (!isSupportedGuide(guideKey)) return res.status(400).json({ error: HOW_TO_REFUSAL_COPY.unsupported_guide });
    const result = await sendHowToGuideToCustomer({ customerId, guideKey, actorId: req.technicianId || null });
    if (!result.ok) {
      const error = result.emailUncertain
        ? "The guide email may or may not have gone out — check the customer's email log before sending it again."
        : HOW_TO_REFUSAL_COPY[result.reason] || "Couldn't send the guide — check the customer's email address and try again.";
      return res.status(result.reason === 'customer_not_found' ? 404 : 400).json({ error, result });
    }
    return res.json({ success: true, message: `${result.label} guide emailed to ${result.emailAddress}.`, result });
  } catch (err) { return next(err); }
});

// POST /api/admin/communications/send-welcome — the welcome email again, from
// Quick Links (owner 2026-11-21). The welcome sender keeps its own checks: the
// email opt-out, the suppression list and the template's on/off switch.
router.post('/send-welcome', async (req, res, next) => {
  try {
    const { customerId } = req.body || {};
    if (!customerId) return res.status(400).json({ error: 'customerId required' });
    if (!(await technicianCustomerGuard(req, res, customerId))) return undefined;
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'That customer could not be found.' });
    if (!String(customer.email || '').trim()) return res.status(400).json({ error: 'This customer has no email on file.' });
    let outcome;
    try {
      ({ outcome } = await require('../services/new-recurring-welcome-sms').sendWelcomeEmail(customer, { resend: true }));
    } catch (err) {
      // Provider errors can echo the address: log the error name only.
      logger.error(`[communications] welcome email resend failed for customer ${customer.id} (${err?.name || 'Error'})`);
      return res.status(400).json({ error: "The welcome email may or may not have gone out — check the customer's email log before sending it again." });
    }
    if (outcome !== 'sent') {
      return res.status(400).json({
        error: outcome === 'skipped'
          ? 'The welcome email was not sent — this customer turned off email, or the address is blocked.'
          : "Couldn't send the welcome email — try again.",
      });
    }
    await db('customer_interactions').insert({
      customer_id: customer.id,
      interaction_type: 'email_outbound',
      admin_user_id: req.technicianId || null,
      subject: 'Welcome email sent again (manual)',
      body: `Welcome email sent again from Quick Links to ${String(customer.email).trim()}.`,
    }).catch((err) => logger.warn(`[communications] welcome resend interaction log failed for customer ${customer.id}: ${err.name}`));
    return res.json({ success: true, message: `Welcome email sent to ${String(customer.email).trim()}.` });
  } catch (err) { return next(err); }
});

// POST /api/admin/communications/send-latest-receipt — the receipt for the
// customer's newest paid invoice, emailed again from Quick Links (owner
// 2026-11-21). The send is sendInvoiceReceipt, the one writer behind the
// Invoices page "Resend receipt" button: its lock, recipient, opt-out and
// closeout rules apply unchanged. A payer-billed invoice is left out, since
// its receipt goes to the payer and not to the customer picked here.
router.post('/send-latest-receipt', requireAdmin, async (req, res, next) => {
  try {
    const { customerId } = req.body || {};
    if (!customerId) return res.status(400).json({ error: 'customerId required' });
    const invoice = await db('invoices')
      .where({ customer_id: customerId, status: 'paid' })
      .whereNull('payer_id')
      .whereNull('archived_at')
      .orderByRaw('paid_at DESC NULLS LAST, id DESC')
      .first('id', 'invoice_number');
    if (!invoice) return res.status(400).json({ error: 'This customer has no paid invoice to send a receipt for.' });
    const { sendInvoiceReceipt } = require('../services/invoice-receipt-resend');
    const { status, body, delivery } = await sendInvoiceReceipt(invoice.id, { via: 'email', actorTechnicianId: req.technicianId || null });
    if (status === 200 && body?.email?.ok) {
      return res.json({ success: true, message: `Receipt for invoice ${invoice.invoice_number} emailed.` });
    }
    const error = delivery?.email === 'unknown'
      ? `The receipt email for invoice ${invoice.invoice_number} may or may not have gone out — check the customer's email log before sending it again.`
      : `The receipt for invoice ${invoice.invoice_number} was not sent: ${body?.error || body?.email?.error || 'the email could not be delivered'}.`;
    return res.status(status === 200 ? 400 : status).json({ error });
  } catch (err) { return next(err); }
});

// GET /api/admin/communications/sender?phone=&customerId= — the line a
// staff text to this person leaves from (home-line PR 3): the line they
// texted within 30 days, else their home line, else main. GATE_HOME_LINE off
// → { fromNumber: null } and the composer keeps its own thread-line choice.
router.get('/sender', async (req, res, next) => {
  try {
    if (!homeLineLive()) return res.json({ fromNumber: null });
    const phone = typeof req.query.phone === 'string' ? req.query.phone.trim() : '';
    if (!normalizePhone(phone)) return res.status(400).json({ error: 'phone required' });
    // A thread on a non-customer line (recruiting, a tech line, a tracking
    // number) keeps that line: only an office or main line is re-pointed.
    const currentLine = typeof req.query.currentLine === 'string' ? normalizePhone(req.query.currentLine.trim()) : null;
    const customerLines = [TWILIO_NUMBERS.mainLine.number, ...Object.values(TWILIO_NUMBERS.locations).map((l) => l.number)];
    if (currentLine && !customerLines.includes(currentLine)) return res.json({ fromNumber: null });
    const rawCustomerId = typeof req.query.customerId === 'string' ? req.query.customerId.trim() : '';
    const customerId = UUID_RE.test(rawCustomerId) ? rawCustomerId : null;
    // A technician gets a line only for a customer on their own route, and
    // only for that customer's own number: the answer reveals whether a number
    // texted Waves recently and which office line it uses (codex #5683 r1 P1).
    // Anything else answers "no line" and the composer keeps its default.
    if (ownRouteOnly(req)) {
      if (!customerId || !(await mayMessageCustomer(req, customerId))) return res.json({ fromNumber: null });
      const owner = await db('customers').where({ id: customerId }).first('phone');
      // phoneIdentityKey, not a last-10 compare: an international customer
      // number keeps its full-number identity (codex #5733 r1).
      const ownKey = phoneIdentityKey(owner?.phone);
      if (!ownKey || ownKey !== phoneIdentityKey(phone)) return res.json({ fromNumber: null });
    }
    const senderOptions = await technicianSenderOptions(req);
    const { fromNumber, reason } = await require('../services/home-line').staffTextSender({ phone, customerId, ...senderOptions });
    const line = TWILIO_NUMBERS.findByNumber(fromNumber);
    // replaceableLines: the composer applies fromNumber only while its own
    // line is empty or one of these, so a recruiting / tech / tracking line
    // set after the request (or without currentLine) is never replaced.
    res.json({ fromNumber, label: senderOptions.ownLine === fromNumber ? 'Your Waves number' : line?.label || fromNumber, reason, replaceableLines: customerLines });
  } catch (err) { next(err); }
});

// A technician's new texts leave from their own line while it is theirs to answer
// (gate on, active, assignable); otherwise the office rules stand, so a reply
// never lands on a line that does not reach them yet.
async function technicianSenderOptions(req) {
  if (!isTechnicianRequest(req)) return {};
  const line = await require('../services/tech-line').lineForTechnician(req.technicianId);
  return { includeHubTracking: false, ownLine: line?.number || null };
}

// The lines a technician may text from: the main line, the office location
// lines and its own tech line (technicians.twilio_number). Another
// technician's line and the recruiting, tracking and chat lines are not
// offered: the customer's reply would land on a line the sender does not own.
function technicianAllowedFromNumber(req, fromNumber) {
  if (!fromNumber || !isTechnicianRequest(req)) return fromNumber;
  const allowed = [
    TWILIO_NUMBERS.mainLine.number,
    ...Object.values(TWILIO_NUMBERS.locations).map((l) => l.number),
    req.technician?.twilio_number,
  ].filter(Boolean).map((n) => normalizePhone(n));
  return allowed.includes(normalizePhone(fromNumber)) ? fromNumber : undefined;
}

// The number the composer picked. A technician texts from an office line or its own tech line only;
// any other pick is refused: the screen named that number, so another must not be used in silence.
// Its own line is read again here: the gate, the assignment or the technician's status may have changed since the screen opened.
async function pickedSender(req, requested) {
  if (!requested) return { fromNumber: requested };
  if (!TWILIO_NUMBERS.findByNumber(requested)) return { refusal: { error: 'fromNumber must be a Waves Twilio number' } };
  const fromNumber = technicianAllowedFromNumber(req, requested);
  const techLine = isTechnicianRequest(req) && TWILIO_NUMBERS.fieldTech.some((t) => t.number === normalizePhone(requested));
  const stillOwn = !techLine || (await technicianSenderOptions(req)).ownLine === normalizePhone(requested);
  if (fromNumber && stillOwn) return { fromNumber };
  return { refusal: { error: 'You cannot text from that number. Pick your Waves number or an office number.', code: 'SENDER_NOT_ALLOWED' } };
}

async function matchesCustomerOrCallbackTarget(db, customer, normalizedTo, relatedCommitmentId) {
  const contactColumns = relatedCommitmentId ? require('../utils/known-caller-phone').KNOWN_CALLER_PHONE_COLS : ['phone'];
  if (contactColumns.some((column) => normalizedTo === normalizePhone(customer[column]))) return true;
  if (!relatedCommitmentId) return false;
  const original = await db('call_log as cl').where({ 'cl.customer_id': customer.id })
    .whereIn('cl.id', db('call_commitments').select('call_log_id').where({ id: relatedCommitmentId, kind: 'callback', party: 'waves', status: 'open' }))
    .first('cl.direction', 'cl.from_phone', 'cl.to_phone', 'cl.metadata');
  return Boolean(original && normalizedTo === normalizePhone(require('../services/callback-cards').callbackTargetPhone(original)));
}

// POST /api/admin/communications/call — initiate an outbound call via Twilio.
// Named so the bell's Call button runs this same handler (placeCallFromAlert below).
// A technician's call rings their own cell or no phone at all, never the office's.
// `ownCell` (a number tapped in an Ask answer, owner 2026-12-24) holds an office login to the same rule: with no cell
// saved it is refused, not rung on the owner's phone. The owner's own login keeps that phone.
const ringsOwnCellOnly = (req) => isTechnicianRequest(req)
  || (req.body?.ownCell === true && !require('../services/intelligence-bar/ib-access').ibFullAccess(req));

async function resolveCallBridgePhone({ relatedCommitmentId, technicianId, adminPhone, ownCellOnly = false }) {
  if (relatedCommitmentId || ownCellOnly) {
    const staff = await db('technicians').where({ id: technicianId, employment_status: 'active' }).first('id', 'phone');
    const cell = require('../services/tech-line').usableCell(staff);
    if (!cell) return { errorStatus: 409, error: 'Your staff profile needs a cell number before calls can bridge to you' };
    return { bridgePhone: cell };
  }
  if (!technicianId) return { bridgePhone: adminPhone, own: false };
  const staff = await db('technicians')
    .where({ id: technicianId, employment_status: 'active' })
    .first('id', 'phone')
    .catch(() => null);
  const cell = staff && require('../services/tech-line').usableCell(staff);
  return { bridgePhone: cell || adminPhone, own: Boolean(cell) };
}

async function callHandler(req, res, next) {
  let attemptedFrom = req.body?.fromNumber || null;
  let attemptedTo = req.body?.to || null;
  try {
    const { to, fromNumber, customerId, customerIdHint, source: rawSource, relatedCallId, relatedCommitmentId } = req.body;
    if (relatedCommitmentId && !UUID_RE.test(String(relatedCommitmentId))) {
      return res.status(400).json({ error: 'Invalid callback id' });
    }
    if (relatedCallId && !UUID_RE.test(String(relatedCallId))) {
      return res.status(400).json({ error: 'Invalid related call id' });
    }
    if (!to) return res.status(400).json({ error: 'to number required' });
    if (fromNumber && !TWILIO_NUMBERS.findByNumber(fromNumber)) {
      return res.status(400).json({ error: 'fromNumber must be a Waves Twilio number' });
    }

    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('twilioVoice')) {
      return res.json({ success: false, error: 'Voice gate is disabled' });
    }

    // Credentials are checked by the bridge (TWILIO_NOT_CONFIGURED → 500
    // below); it also owns the call_log row, the Twilio call, and the
    // touchpoint. This handler keeps the admin-only validations.

    // The caller ID is server-chosen, regardless of which endpoint the UI
    // picker selected (fromNumber is still validated above so garbage input
    // fails loudly): the linked customer's home line under GATE_HOME_LINE,
    // else the main company line — set below once the customer is resolved.
    const source = relatedCommitmentId || rawSource === 'call-log-callback' ? 'admin-callback' : 'admin-click';
    // A callback attempt placed while the card policy is on is stamped so
    // rollback keeps its strict customer-leg proof and completion action,
    // whether the UI linked the commitment (card) or the source call (the
    // existing Call Log action). Pre-policy attempts keep the legacy proof.
    // Who placed it, from the verified session, never the body: the callback
    // spam settlement closes a voicemail's admin triage cards only on a
    // callback an ADMIN placed, so a technician who can reach this route
    // cannot settle admin review through it.
    const placedBy = { placed_by: req.technicianId, placed_by_role: req.techRole };
    // A commitment callback carries BOTH links: relatedCallId is set from the
    // promise row (authoritative, never the body) once it is locked below, so
    // the spam settlement and its correction always find the parent voicemail.
    const metadata = relatedCommitmentId ? { relatedCommitmentId, ...placedBy } : relatedCallId ? { relatedCallId, ...placedBy } : null;
    const cardPolicy = !!metadata && source === 'admin-callback' && require('../services/callback-cards').enabled();
    if (cardPolicy) metadata.callback_policy = 'card';
    // The dial target is persisted canonical so the live-call interlock can
    // match it exactly.
    const dialTo = normalizePhone(to) || to;

    const adminPhone = process.env.ADAM_PHONE || '+19415993489';
    const toLast10 = normalizePhoneLast10(to);
    const adminPhoneKeys = new Set(
      [...ADMIN_PHONES, adminPhone].map(normalizePhoneLast10).filter(Boolean),
    );
    if (toLast10 && adminPhoneKeys.has(toLast10)) {
      return res.status(400).json({ error: 'to must be a customer phone, not the admin bridge phone' });
    }
    const bridgeResolved = await resolveCallBridgePhone({ relatedCommitmentId, technicianId: req.technicianId, adminPhone, ownCellOnly: ringsOwnCellOnly(req) });
    if (bridgeResolved.errorStatus) return res.status(bridgeResolved.errorStatus).json({ error: bridgeResolved.error });
    const bridgePhone = bridgeResolved.bridgePhone;
    if (normalizePhone(to) === normalizePhone(bridgePhone)) {
      return res.status(400).json({ error: 'to must be a customer phone, not your bridge phone' });
    }
    attemptedTo = bridgePhone;

    // Prefer the explicit customer picked in the UI. Phone-only lookup is
    // ambiguous when spouses/contacts share a number, so auto-link only when
    // exactly one active customer owns the dialed number.
    let customer = null;
    if (customerId) {
      customer = await db('customers')
        .where({ id: customerId })
        .whereNull('deleted_at')
        .first();
      if (!customer) return res.status(404).json({ error: 'customerId not found' });
      const normalizedTo = normalizePhone(to);
      if (!normalizedTo || !(await matchesCustomerOrCallbackTarget(db, customer, normalizedTo, relatedCommitmentId))) {
        return res.status(400).json({ error: 'to must match the selected customer phone' });
      }
    } else if (!relatedCommitmentId) {
      // The Call Log callback action omits customerId when it dials one of
      // the linked customer's OTHER numbers (service contact, secondary):
      // that customer is the source call's, so the attempt is linked to
      // them — and takes their customer-level claim — when the dialed
      // number is one they are known by. Otherwise the phone-only lookup
      // below decides, as for any click-to-call.
      if (relatedCallId) customer = await customerOfSourceCall(relatedCallId, to);
      // A soft link (the client's customerIdHint — the customer whose page,
      // thread, estimate or lead the number came from): used only when the
      // dialed number is one that customer is known by (primary, secondary or
      // a service contact); otherwise the phone-only lookup decides, so a
      // stale number on an old thread or estimate is never refused.
      if (!customer && customerIdHint && UUID_RE.test(String(customerIdHint))) customer = await customerKnownByNumber(customerIdHint, to);
      if (!customer) customer = await findSingleCustomerForPhone(to).catch((e) => {
        logger.warn(`[admin-call] customer lookup failed for ${maskPhone(to)}: ${e.message}`);
        return null;
      });
    }
    const leadName = customer
      ? `${customer.first_name || ''} ${customer.last_name || ''}`.trim()
      : '';
    const from = require('../services/home-line').homeLineCallerId(customer);
    attemptedFrom = from;

    let bridgeClaimIds = [];
    // Every callback attempt under the card policy takes the customer claim
    // and live-call interlock — the card AND the existing Call Log action —
    // so two surfaces cannot ring one customer twice.
    if (relatedCommitmentId || cardPolicy) bridgeClaimIds = await db.transaction(async (trx) => {
      if (relatedCommitmentId && !require('../services/callback-cards').enabled()) throw Object.assign(new Error('Callback cards are disabled'), { status: 409 });
      // The same durable claim the tech-line bridge uses covers the gap
      // before call_log is inserted, keyed to the NUMBER being called: cards
      // share caller-ID lines (main or a home line), so a line-wide key would let
      // one ringing callback block every other customer's card; a
      // per-commitment or per-customer key would let a linked and an
      // unlinked attempt ring the same phone twice at once.
      // …and, when a customer is linked, to that CUSTOMER as well: two of
      // their known numbers must not ring at once either.
      const claimIds = [];
      for (const key of [`callback-card-bridge:${dialTo}`, ...(customer ? [`callback-card-bridge:customer:${customer.id}`] : [])]) {
        const claim = await trx.raw(`INSERT INTO sms_send_claims (claim_key) VALUES (?)
          ON CONFLICT (claim_key) DO UPDATE SET created_at = NOW()
          WHERE sms_send_claims.created_at < NOW() - interval '1 minute' RETURNING id`, [key]);
        if (!claim.rows.length) throw Object.assign(new Error('A callback was just started. Wait a minute before trying again.'), { status: 409 });
        claimIds.push(claim.rows[0].id);
      }
      // The live-call interlock covers the linked customer AND the dialed
      // number, so a linked and an unlinked attempt to one phone collide.
      const active = await require('../services/call-bridge').activeBridgeCall(
        { source, customerId: customer?.id || null, toPhone: dialTo }, trx);
      if (active) throw Object.assign(new Error('A callback is already ringing or connected. Wait for it to finish.'), { status: 409 });
      if (!relatedCommitmentId) return claimIds;
      const original = await trx('call_log as cl').whereIn('cl.id', trx('call_commitments').select('call_log_id')
        .where({ id: relatedCommitmentId, kind: 'callback', party: 'waves' })).forUpdate('cl').first('cl.*');
      const promise = original ? await trx('call_commitments as cc').where({ 'cc.id': relatedCommitmentId })
        .whereRaw(`NOT ${require('../services/call-commitments').staleAiRowSql('cc')}`).forUpdate('cc').first('cc.*') : null;
      const target = require('../services/callback-cards').callbackTargetPhone(original);
      if (!promise || promise.status !== 'open' || !original || normalizePhone(target) !== normalizePhone(to)
        || (original.customer_id || null) !== (customer?.id || null)) {
        throw Object.assign(new Error('This callback changed. Refresh before calling.'), { status: 409 });
      }
      if (!req.body.expected_at || new Date(req.body.expected_at).getTime() !== new Date(promise.updated_at).getTime()) {
        throw Object.assign(new Error('This callback changed. Refresh before calling.'), { status: 409 });
      }
      metadata.relatedCallId = promise.call_log_id;
      // Starting the call is the office vouching for an AI callback: record
      // the review through the ledger's confirm action so a later extraction
      // that omits the promise cannot hide work staff already took on.
      if (promise.human_state == null) {
        await require('../services/call-commitments').applyHumanUpdate(trx, promise.id, { action: 'confirm', reviewedBy: req.technicianId });
      }
      await trx('call_commitments').where({ id: promise.id }).update({ assigned_to: req.technicianId, updated_at: new Date() });
      await require('../services/audit-log').recordAuditEvent({ actor_type: 'technician', actor_id: req.technicianId,
        action: 'callback_call_claimed', resource_type: 'call_commitment', resource_id: promise.id,
        metadata: { claim_id: claimIds[0] }, critical: true, trx });
      return claimIds;
    });
    let bridged;
    try {
      if (relatedCommitmentId && !require('../services/callback-cards').enabled()) {
        throw Object.assign(new Error('Callback cards are disabled'), { status: 409 });
      }
      // The staff leg rings from the main line regardless of the gate — the
      // line the staff cell has always seen — and only the customer leg
      // presents the home line (callerIdNumber on the prompt URL → the
      // /outbound-connect <Dial callerId>). The lead auto-bridge splits the
      // two legs the same way (routes/lead-webhook.js).
      bridged = await placeBridgeCall({
        to: dialTo, bridgePhone, from, bridgeFrom: TWILIO_NUMBERS.mainLine.number, customer, source, adminUserId: req.technicianId, metadata: await require('../services/call-second-phone').callbackMetadata(db, metadata, customer), leadName,
      });
    } catch (err) {
      // An ambiguous create can already be ringing. Its claim and initiated
      // row survive, just as they do for calls from the technician's line.
      if (bridgeClaimIds.length && !err.bridgeAmbiguous) await db('sms_send_claims').whereIn('id', bridgeClaimIds).del();
      throw err;
    }
    if (relatedCommitmentId) await require('../services/audit-log').recordAuditEvent({ actor_type: 'technician', actor_id: req.technicianId,
      action: 'callback_called', resource_type: 'call_commitment', resource_id: relatedCommitmentId,
      metadata: { call_log_id: bridged.callLogId } });

    res.json({ success: true, callSid: bridged.callSid, callLogId: bridged.callLogId });
  } catch (err) {
    if (err.code === 'TWILIO_NOT_CONFIGURED') return res.status(500).json({ error: 'Twilio not configured' });
    if (err.status === 409) return res.status(409).json({ error: err.message });
    notifyTwilioFailure({
      channel: 'voice',
      direction: 'outbound',
      phase: 'send_api',
      status: 'failed',
      errorMessage: err.message,
      from: attemptedFrom,
      to: attemptedTo,
      link: '/admin/communications',
    });
    next(err);
  }
}
// An applicant's number is the owner's to call, as it is to text (sendSmsHandler). A customer's own number is not:
// callHandler checks that a named customer owns it.
async function applicantCallGuard(req, res, next) {
  try {
    const { to, customerId } = req.body || {};
    if (!isTechnicianRequest(req) || customerId || !(await isRecruitingPhone(to, undefined, { activeOnly: true }))) return next();
    if (await findSingleCustomerForPhone(to)) return next();
    return res.status(403).json({ error: 'The office calls this number.', code: 'TECHNICIAN_SCOPE' });
  } catch (err) { return next(err); }
}
router.post('/call', officeMessagesAccess, applicantCallGuard, onSiteCallMiddleware, callHandler);

// The phone Needs reply list must drop Done peers and read threads older than 14 days before search or paging.
async function inboxPendingRows(req, customerId) {
  const excludeHandled = !ownRouteOnly(req) && !customerId && req.query.excludeHandled === 'true';
  const options = { excludePhones: ADMIN_PHONES, customerId, since: NEEDS_REPLY_SINCE };
  const rows = await loadPendingSmsConversations({ ...options, includeInboxState: excludeHandled });
  const pending = excludeHandled ? openInboxRows(rows, { maxReadAgeDays: OFFICE_NEEDS_REPLY_READ_MAX_DAYS }) : rows;
  // The Needs you tab orders by wait, so it asks when each began.
  return { pending, excludeHandled, waits: excludeHandled && req.query.waits === 'true' ? await waitsFor(pending, options) : {} };
}

function replyPaging(enabled, pendingIds, next) {
  if (!enabled) return {};
  const ids = [...pendingIds].sort();
  const replyVersion = require('node:crypto').createHash('sha256').update(ids.join(',')).digest('base64url');
  return { replyVersion, replyNextId: next?.id ?? null };
}

// GET /api/admin/communications/log — SMS history (reads unified messages
// table since PR 2; sms_log still gets dual-written for legacy consumers).
router.get('/log', async (req, res, next) => {
  try {
    const { customerId, direction, messageType, page, limit, search, needsResponse } = req.query;
    if (customerId && isTechnicianRequest(req) && !(await mayMessageCustomer(req, customerId))) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    if (![undefined, 'true', 'false'].includes(needsResponse)) {
      return res.status(400).json({ error: 'Invalid needs-response filter' });
    }
    const responseDraftId = draftIdSql("COALESCE(sms_audit.metadata->>'draft_id', sms_response.metadata->>'draft_id', messages.metadata->>'draft_id')");
    const responseReplyToMessageId = draftReplyToMessageIdSql('mdx.sms_log_id');
    const receiptProjection = inboundSmsReceiptProjectionSql({
      messageAlias: 'messages', legacyAlias: 'sms_response', receiptAlias: 'sms_optout_receipt',
    });
    const legacyLinkSql = canonicalSmsLegacyLinkSql({
      messageAlias: 'messages', conversationAlias: 'conversations',
    });
    const addressProjection = canonicalSmsAddressProjectionSql({
      messageAlias: 'messages', conversationAlias: 'conversations',
      customerAlias: 'customers', legacyAlias: 'sms_response',
    });
    let phoneReplies = false;
    let pendingIds = [];
    let [pendingPeers, waitingSince] = [[], {}];

    let query = db('messages')
      .leftJoin('conversations', 'messages.conversation_id', 'conversations.id')
      .leftJoin('customers', 'conversations.customer_id', 'customers.id')
      .joinRaw(`LEFT JOIN LATERAL (
        ${legacyLinkSql}
      ) sms_response ON true`)
      .joinRaw(receiptProjection.joinSql)
      .joinRaw(`LEFT JOIN LATERAL (
        SELECT mal.metadata
        FROM messaging_audit_log mal
        WHERE mal.provider_message_id = messages.twilio_sid AND mal.channel = 'sms'
        ORDER BY mal.created_at DESC, mal.id DESC LIMIT 1
      ) sms_audit ON true`)
      .joinRaw(`LEFT JOIN LATERAL (
        SELECT mdx.intent = 'click_followup' AS is_click_followup,
               ${responseReplyToMessageId} AS reply_to_message_id
        FROM message_drafts mdx
        WHERE mdx.id = ${responseDraftId}
        LIMIT 1
      ) sms_answer ON true`)
      .where('messages.channel', 'sms')
      .select(
        'messages.id', 'messages.conversation_id', 'messages.direction', 'messages.body',
        'messages.delivery_status as status', 'messages.message_type',
        'messages.created_at', 'messages.media', 'messages.metadata', 'messages.is_read', 'messages.read_at', 'messages.twilio_sid',
        'conversations.customer_id', 'conversations.our_endpoint_id', 'conversations.contact_phone', 'conversations.metadata as conv_metadata', 'conversations.inbox_handled_at', 'conversations.inbox_handled_by', 'conversations.inbox_pinned_at',
        'customers.first_name', 'customers.last_name', 'customers.phone as customer_phone'
      )
      .select(
        db.raw(`${receiptProjection.responseMessageTypeSql} as response_message_type`),
        'sms_response.status as response_status',
        'sms_response.metadata as response_metadata',
        'sms_response.created_at as response_created_at',
        'sms_audit.metadata as response_audit_metadata',
        'sms_answer.is_click_followup as response_is_click_followup',
        'sms_answer.reply_to_message_id as response_reply_to_message_id',
        db.raw(`${receiptProjection.effectiveCreatedAtSql} as effective_created_at`),
        db.raw(`${addressProjection.contactPhoneSql} as effective_contact_phone`),
        db.raw(`${addressProjection.endpointSql} as effective_our_endpoint_id`),
      );

    // Recruiting threads (applicant texts carry a bearer interview link) are
    // owner-only — see utils/recruiting-thread-scope.js.
    query = hideRecruitingThreadsFromNonAdmin(query, req);
    // A technician's inbox is their own customers' threads only, unless they may
    // use office messages; texts to a third party who pays are office work either way.
    if (ownRouteOnly(req)) query = query.whereIn('conversations.customer_id', technicianCustomerIdsSubquery(req, db));
    query = hidePayerHoldsFromNonAdmin(query, req, 'messages.message_type');

    // Exclude internal admin phone messages from either side of the conversation,
    // including resolved addresses from sms_log / message metadata when
    // conversations.our_endpoint_id or contact_phone is NULL.
    for (const phone of ADMIN_PHONES) {
      query = query
        .where(b => b.whereNot('conversations.our_endpoint_id', phone)
          .orWhereNull('conversations.our_endpoint_id'))
        .where(b => b.whereNot('conversations.contact_phone', phone)
          .orWhereNull('conversations.contact_phone'))
        .where(b => b.whereNot('customers.phone', phone)
          .orWhereNull('customers.phone'))
        .whereRaw(`COALESCE(${addressProjection.endpointSql}, '') <> ?`, [phone])
        .whereRaw(`COALESCE(${addressProjection.contactPhoneSql}, '') <> ?`, [phone]);
    }

    // Exact contact match for a lead that has no customer record yet. Never
    // use broad body/name search to choose the conversation or mark it read.
    // `twilioSid` anchors the read on one message (an alert's deep link, which
    // must not carry a phone number), under the same visibility scoping as every
    // other read here. Alone it resolves to that message's contact; with
    // `customerId` it leaves the customer scope as it is and only guarantees the
    // anchor row is in the response — a sid that is not that customer's is not
    // found, so it never pulls in a foreign row. Either way the row is added to
    // page 1 below when the newest-first cap would leave it out.
    let contactFilter = req.query.phone;
    let anchorSid = null;
    if (req.query.twilioSid !== undefined) {
      const sid = typeof req.query.twilioSid === 'string' ? req.query.twilioSid.trim() : '';
      const anchor = sid && await query.clone().clearSelect().clearOrder()
        .where('messages.twilio_sid', sid)
        .modify((q) => { if (customerId) q.where('conversations.customer_id', customerId); })
        .first(db.raw(`${addressProjection.contactPhoneSql} as contact`));
      if (anchor?.contact) {
        anchorSid = sid;
        if (!customerId) contactFilter = anchor.contact;
      } else if (!customerId) {
        return res.json({ messages: [], page: 1, limit: DEFAULT_SMS_LOG_LIMIT, hasMore: false, nextPage: null });
      }
    }
    if (contactFilter !== undefined) {
      const phones = phoneMatchDigits(contactFilter);
      if (!phones.length) return res.status(400).json({ error: 'A valid contact phone is required' });
      query = query.whereRaw(`regexp_replace(${addressProjection.contactPhoneSql}, '[^0-9]', '', 'g') = ANY (?::text[])`, [phones]);
    }
    if (customerId) query = query.where('conversations.customer_id', customerId);
    if (direction) query = query.where('messages.direction', direction);
    if (messageType) query = query.where('messages.message_type', messageType);
    if (needsResponse === 'true') {
      const { pending, excludeHandled, waits } = await inboxPendingRows(req, customerId);
      [phoneReplies, waitingSince] = [excludeHandled, waits];
      pendingIds = pending.filter((row) => row.source === 'canonical').map((row) => row.id);
      pendingPeers = [...new Set(pending.map((row) => row.peer).filter(Boolean))];
      // Shared-reader peers are derived from immutable event evidence. The
      // ordinary route scopes still govern which history rows are visible.
      query = query.whereRaw(`${addressProjection.peerSql} = ANY (?::text[])`, [pendingPeers]);
      // Put one exact pending row per endpoint ahead of its history so old
      // work is immediately visible even when the peer has a long thread.
      query = query.orderByRaw('CASE WHEN messages.id = ANY (?::uuid[]) THEN 0 ELSE 1 END', [pendingIds]);
    }

    const searchTerm = typeof search === 'string' ? search.trim() : '';
    if (searchTerm) {
      const targetQuery = needsResponse === 'true' ? query.clone().clearSelect().clearOrder() : query;
      const { period, text } = readTypedSearch(searchTerm, []);
      const matchingMessages = applyListSearch(wherePeriod(targetQuery, 'messages.created_at', period), text, {
        nameExprs: ['customers.first_name', 'customers.last_name', 'customers.company_name'],
        textExprs: [
          'customers.first_name',
          'customers.last_name',
          'customers.company_name',
          "CONCAT_WS(' ', customers.first_name, customers.last_name)",
          addressProjection.contactPhoneSql,
          addressProjection.endpointSql,
          'customers.phone',
          'customers.email',
          'customers.address_line1',
          'messages.body',
        ],
        phoneExprs: [addressProjection.contactPhoneSql, addressProjection.endpointSql, 'customers.phone'],
        unitExistsSqls: SMS_KIND_SEARCH_SQLS,
      });
      if (needsResponse === 'true') {
        // Reuse every visibility/filter constraint when selecting peers. Return
        // their history, including pending rows whose body did not match search.
        const { peers } = await matchedPeers(req, matchingMessages, addressProjection);
        query = query.whereIn(db.raw(addressProjection.peerSql), peers);
      }
    }

    const filtered = query.clone();
    const requestedPage = parsePositiveInt(page) || 1;
    const requestedLimit = parsePositiveInt(limit) || DEFAULT_SMS_LOG_LIMIT;
    const effectiveLimit = Math.min(requestedLimit, MAX_SMS_LOG_LIMIT);
    const rowsPlusOne = await logPageRows(req, query, { searchTerm, pendingIds, limit: effectiveLimit + 1, offset: (requestedPage - 1) * effectiveLimit });
    const hasMore = rowsPlusOne.length > effectiveLimit;
    const pageRows = hasMore ? rowsPlusOne.slice(0, effectiveLimit) : rowsPlusOne;
    const anchorRow = anchorSid && requestedPage === 1 && !pageRows.some((r) => r.twilio_sid === anchorSid)
      ? await filtered.clone().where('messages.twilio_sid', anchorSid).first()
      : null;
    const rawRows = await require('../services/sms-inbox-triage').appendPage1NeedsReplyRows({ filtered, pageRows, anchorRow, requestedPage, filters: { searchTerm, needsResponse, contactFilter, direction, messageType, customerId }, isTechnician: ownRouteOnly(req), excludePhones: ADMIN_PHONES, logger });
    const rows = isTechnicianRequest(req) ? await messagesForTechnician(db, rawRows) : rawRows;
    const priorOutboundBodies = await loadPriorOutboundBodies(db, rows, { customerScoped: !!customerId });
    for (const row of rows) {
      if (priorOutboundBodies.has(String(row.id))) {
        row.response_prior_outbound_body = priorOutboundBodies.get(String(row.id));
      }
    }

    const fallbackCustomers = await resolveSmsLogCustomerFallbacks(rows);
    const pendingIdSet = new Set(pendingIds.map(String));
    // The office's like on a customer text, and customer likes on ours.
    const officeLike = require('../services/sms-office-like');
    // Which senders are tagged spam (a photo-only thread has no stamped text).
    const spamTag = require('../services/sms-spam-tag');
    const taggedKeys = await spamTag.taggedSenderKeys();

    const profilesClosed = await closedProfiles(req, [...rows.map((m) => m.customer_id), ...[...fallbackCustomers.values()].flatMap((c) => [c?.id, c?.customerId, c?.householdContact?.customerId])]);
    const messages = rows.map((m) => {
      const {
        fallbackCustomer, contact, contactKey, customerName, recipientCustomerId, householdContact,
      } = resolveMessageHouseholdIdentity(m, fallbackCustomers, customerDisplayName);
      const ours = m.effective_our_endpoint_id || m.our_endpoint_id;
      const from = m.direction === 'inbound' ? contact : ours;
      const to = m.direction === 'inbound' ? ours : contact;
      const { courtesyOnly, spamEnforced } = require('../services/sms-response-policy').responseFlags({
        direction: m.direction, body: m.body, media: m.media,
        metadata: m.metadata, legacyMetadata: m.response_metadata,
        auditMetadata: m.response_audit_metadata,
        priorOutboundBody: m.response_prior_outbound_body,
      });
      const responseMessageType = m.response_message_type || m.message_type;
      const responseStatus = m.response_status || m.status;
      const responseIsAnswer = require('../services/sms-response-policy').outboundIsAnswer({
        direction: m.direction, messageType: responseMessageType, status: responseStatus,
        isClickFollowup: m.response_is_click_followup === true, allowStaffConfirmations: true,
        replyToMessageId: m.response_reply_to_message_id, metadata: m.metadata, legacyMetadata: m.response_metadata, auditMetadata: m.response_audit_metadata,
      });
      return {
        id: m.id, conversationId: m.conversation_id, twilioSid: m.twilio_sid || null, direction: m.direction, from, to,
        body: m.body, status: m.status, messageType: m.message_type,
        responseMessageType, responseStatus, responseIsAnswer,
        ...(needsResponse === 'true'
          ? { responseNeedsResponse: pendingIdSet.has(String(m.id)), ...waitingSince[m.id] }
          : {}),
        responseReplyToMessageId: m.response_reply_to_message_id || null,
        responseCreatedAt: m.response_created_at || m.created_at,
        customerId: recipientCustomerId, customerName,
        profileClosed: [m.customer_id, recipientCustomerId, householdContact?.customerId].some((id) => profilesClosed.has(String(id))),
        ...require('../services/sms-inbox-triage').triageFieldsForMessage(m, contactKey),
        // The row's linked customer even when the contact is one of their
        // service-contact numbers (customerId above is the REPLY recipient and
        // stays null then). Call actions send it as a soft customerIdHint,
        // which /call re-validates against that customer's known numbers.
        // Display-only household attribution stays out of linkedCustomerId (carried
        // on householdContact.customerId instead) so /call customerIdHint is unchanged.
        linkedCustomerId: m.customer_id || (householdContact ? null : (fallbackCustomer?.id || null)),
        ...(householdContact ? { householdContact } : {}),
        createdAt: m.effective_created_at || m.created_at,
        isRead: !!m.is_read,
        readAt: m.read_at,
        courtesyOnly,
        spamEnforced,
        ...(contactKey && taggedKeys.has(contactKey) ? { senderSpamTagged: true } : {}),
        ...officeLike.likeFieldsForClient({
          direction: m.direction, body: m.body, metadata: m.metadata, messageType: m.message_type,
        }),
        media: m.media,
      };
    });
    const boundary = replyPaging(phoneReplies, pendingIds, rowsPlusOne[effectiveLimit]);
    const payload = await logPage(req, messages, { ...boundary, page: requestedPage, limit: effectiveLimit, hasMore, nextPage: hasMore ? requestedPage + 1 : null });
    res.json(await require('../services/sms-household-link-admin').attachThreadHouseholdSuggestion(
      db, payload, { req, contactFilter, anchorSid, messages: payload.messages },
    ));
  } catch (err) { next(err); }
});

// The composer's suggestions without a reply that carries card details, or the translation of a text that does.
function suggestionsForLogin(req, answer) {
  if (!isTechnicianRequest(req)) return answer;
  return {
    ...answer,
    draft: draftHasCardDetails(answer.draft) ? null : answer.draft,
    translation: draftHasCardDetails(answer.translation) ? null : answer.translation,
  };
}

// GET /api/admin/communications/agent-draft — latest pending Agent Review draft for composer
router.get('/agent-draft', async (req, res, next) => {
  try {
    const customerId = typeof req.query.customerId === 'string' ? req.query.customerId.trim() : '';
    const phoneLast10 = normalizePhoneLast10(req.query.phone);
    if (!customerId && !phoneLast10) {
      return res.status(400).json({ error: 'customerId or phone required' });
    }
    if (!(await technicianCustomerGuard(req, res, customerId))) return undefined;

    let q = db('agent_decisions as ad')
      .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
      .leftJoin('customers as c', 'ad.customer_id', 'c.id')
      .where('ad.source_channel', 'sms')
      .where('ad.status', 'pending_review')
      .whereNotNull('ad.suggested_message')
      .whereRaw("NULLIF(TRIM(ad.suggested_message), '') IS NOT NULL");

    // Fail closed on rollback: with the suggest-mode gate off, existing
    // pending house-voice cards must stop surfacing too — not just stop
    // being created.
    if (!isEnabled('smsSuggestMode')) q = q.whereNot('ad.workflow', SUGGEST_WORKFLOW);
    // Same for scheduling cards when GATE_SMS_SCHEDULING_SUGGEST is rolled back.
    q = require('../services/sms-suggest-mode').excludeGatedSchedulingSuggestions(q, 'ad');
    const richLead = require('../services/sms-rich-lead-drafter');
    q = richLead.excludeGatedRichLeadDrafts(q, 'ad', isTechnicianRequest(req));

    q = q
      .select(
        'ad.id',
        'ad.workflow',
        'ad.detected_intent',
        'ad.confidence',
        'ad.confidence_label',
        'ad.suggested_message',
        'ad.reasoning_summary',
        'ad.input_snapshot',
        'ad.created_at',
        'ad.customer_id',
        'ad.sms_log_id',
        's.from_phone as inbound_from_phone'
      )
      .orderBy('ad.created_at', 'desc')
      .limit(1);

    if (phoneLast10) {
      q = q.andWhere(function byActivePhoneThread() {
        this.whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10])
          .orWhereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10]);
      });
      if (customerId) q = q.andWhere('ad.customer_id', customerId);
    } else {
      q = q.andWhere('ad.customer_id', customerId);
    }

    const row = await q.first();
    // Inbox assist for a text in another language (GATE_SMS_ANY_LANGUAGE_INBOX, read inside; null when off): the
    // translation and the checked reply staff may send through this composer. Same customer guard as the draft.
    // It can never break the draft card: any failure reads as no translation.
    let translation = null;
    try {
      translation = customerId ? await require('../services/sms-translation').inboxAssistFor(customerId, new Date(), phoneLast10 ? String(req.query.phone) : null) : null;
    } catch (err) {
      logger.warn(`[communications] translation assist skipped: ${err.code || err.name || 'error'}`);
    }
    const { threadContext, pendingDrafts } = await loadComposerThreadSupplement({
      db,
      customerId,
      phoneLast10,
      isTechnician: isTechnicianRequest(req),
      soonestUpcomingVisit,
      skipElapsedVisit: isElapsedSameDayVisit,
      logger,
    });
    const resolved = await richLead.resolveVisibleAgentDraft({ row, phone: req.query.phone, customerId, pendingDrafts, parseJson });
    res.json(suggestionsForLogin(req, { translation, threadContext, ...resolved }));
  } catch (err) { next(err); }
});

// The sms_log rows a reply draft may read.
async function draftHistory(req, rows) {
  if (!isTechnicianRequest(req)) return rows;
  const pieces = await require('../services/tech-visit-texts').numberPieces(db, rows.map((s) => ({
    from: s.direction === 'inbound' ? s.from_phone : null, body: s.message_body, at: s.created_at, sid: s.twilio_sid })));
  return rows.filter((s, i) => !pieces[i] && !isTechnicianHiddenText({ message_type: s.message_type, body: s.message_body, metadata: s.metadata }));
}

// A technician who may use office messages reads the texts their inbox shows. A text with card details or to an applicant in the
// same thread stays unread, so the office still sees it waiting.
async function readShownTexts(req, { ids, conversationIds, readBefore }) {
  const rows = await hidePayerHoldsFromNonAdmin(hideRecruitingThreadsFromNonAdmin(db('messages'), req), req, 'messages.message_type')
    .where({ 'messages.channel': 'sms', 'messages.direction': 'inbound' })
    .where((named) => {
      named.whereIn('messages.id', ids);
      if (conversationIds.length) named.orWhere((thread) => thread.whereIn('messages.conversation_id', conversationIds).where('messages.created_at', '<=', readBefore));
    })
    .select('messages.id', 'messages.body', 'messages.message_type', 'messages.metadata');
  return require('../services/inbound-sms-read').markInboundSmsRead({
    messageIds: rows.filter((row) => !isTechnicianHiddenText(row)).map((row) => row.id),
    adminUserId: req.technicianId || null, role: 'admin',
  });
}

// Done and Keep on top act on the whole thread, including texts a technician is not shown. While one of those waits on
// the office, the thread stays where the office can see it.
async function officeTextWaiting(req, res, next) {
  if (!isTechnicianRequest(req)) return next();
  try {
    const threads = (Array.isArray(req.body?.conversationIds) ? req.body.conversationIds : []).filter((id) => UUID_RE.test(String(id)));
    // Done follows the person across every thread they texted in, so ask the same reader Done itself uses.
    // With a phone that is only this person's texts: another contact's bill in a shared thread does not block them.
    const { conversationIds: reached, peerMessageIds } = await require('../services/sms-inbox-triage').resolvePeerInboundTargets(db, {
      conversationIds: threads, phone: typeof req.body?.contactPhone === 'string' ? req.body.contactPhone : null, readBefore: new Date(),
    });
    // Done also marks the texts the caller names, so those count whoever sent them.
    const named = idList(req.body?.messageIds).filter((id) => UUID_RE.test(id));
    const rows = threads.length ? await db('messages')
      .where((touched) => touched.whereIn('messages.id', [...named, ...(peerMessageIds || [])])
        .orWhereIn('messages.conversation_id', peerMessageIds ? [] : reached))
      .where({ 'messages.channel': 'sms', 'messages.direction': 'inbound' })
      .select('messages.id', 'messages.is_read', 'messages.created_at', 'messages.body', 'messages.message_type', 'messages.metadata') : [];
    const hidden = rows.filter((row) => isRecruitingMessageType(row.message_type) || isTechnicianHiddenText(row));
    if (await anyStillWaiting(hidden)) {
      return res.status(409).json({ error: 'The office has a text to answer in this thread, so it stays open.' });
    }
    return next();
  } catch (err) { return next(err); }
}

// POST /api/admin/communications/messages/read — mark inbound SMS as read
const idList = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id.trim()) : []);

router.post('/messages/read', async (req, res, next) => {
  try {
    const ids = idList(req.body?.messageIds);
    const conversationIds = idList(req.body?.conversationIds);
    const readBefore = req.body?.readBefore ? new Date(req.body.readBefore) : null;
    if (!ids.length && !conversationIds.length) {
      return res.status(400).json({ error: 'messageIds or conversationIds required' });
    }
    if (conversationIds.length && (!readBefore || Number.isNaN(readBefore.getTime()))) {
      return res.status(400).json({ error: 'readBefore required when marking a conversation read' });
    }

    if (readsAllMessages(req)) return res.json({ success: true, ...await readShownTexts(req, { ids, conversationIds, readBefore }) });
    if (isTechnicianRequest(req)) {
      // Every named message and conversation must belong to one of the
      // technician's own customers; a thread with no customer is office work.
      const scoped = technicianCustomerIdsSubquery(req, db);
      const foreignMessage = ids.length ? await db('messages')
        .leftJoin('conversations', 'messages.conversation_id', 'conversations.id')
        .whereIn('messages.id', ids)
        .where((b) => b.whereNull('conversations.customer_id').orWhereNotIn('conversations.customer_id', scoped))
        .first('messages.id') : null;
      const foreignConversation = conversationIds.length ? await db('conversations')
        .whereIn('conversations.id', conversationIds)
        .where((b) => b.whereNull('conversations.customer_id').orWhereNotIn('conversations.customer_id', scoped))
        .first('conversations.id') : null;
      if (foreignMessage || foreignConversation) return res.status(404).json({ error: 'Message not found' });
    }
    const { markInboundSmsRead } = require('../services/inbound-sms-read');
    const { updated, notificationsCleared } = await markInboundSmsRead({
      messageIds: ids, conversationIds, readBefore, adminUserId: req.technicianId || null, role: req.techRole,
    });
    res.json({ success: true, updated, notificationsCleared });
  } catch (err) { next(err); }
});

// POST /api/admin/communications/conversations/triage — 1-tap Done, Keep on top (pin), or unpin
router.post('/conversations/triage', officeMessagesAccess, officeTextWaiting, require('../services/sms-inbox-triage').handleConversationTriagePost);

const READ_BEFORE_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;

// POST /api/admin/communications/messages/read-all — the inbox's Mark all read (owner 2026-11-19), and with
// contactPhone a row's Mark read (that sender only): every unread inbound text the inbox can show up to readBefore
// (the newest text the caller's list showed), through the one read writer. Internal admin-phone traffic stays out,
// as in /log. Office roles only: a technician reads one thread at a time through /messages/read, which checks each
// text against its own customers.
router.post('/messages/read-all', async (req, res, next) => {
  try {
    if (isTechnicianRequest(req)) return res.status(403).json({ error: 'Mark all read is for the office' });
    // An ISO instant with Z or an offset: a bare wall-clock time would be read in the server's zone.
    const rawBefore = req.body?.readBefore;
    const readBefore = typeof rawBefore === 'string' && READ_BEFORE_INSTANT_RE.test(rawBefore) ? new Date(rawBefore) : null;
    if (!readBefore || Number.isNaN(readBefore.getTime())) return res.status(400).json({ error: 'readBefore required (an ISO time with Z or an offset)' });
    // contactPhone: one inbox row's Mark read (that sender's texts only). Only a request without the field reads the
    // whole inbox; a present but empty or invalid phone is refused, never widened.
    const hasSender = Object.prototype.hasOwnProperty.call(req.body || {}, 'contactPhone');
    const contactPhone = hasSender ? req.body.contactPhone : null;
    if (hasSender && (typeof contactPhone !== 'string' || !phoneIdentityKey(contactPhone))) {
      return res.status(400).json({ error: 'contactPhone must be a phone number' });
    }
    const { markAllInboundSmsRead } = require('../services/inbound-sms-read');
    const { updated, notificationsCleared } = await markAllInboundSmsRead({
      readBefore,
      adminUserId: req.technicianId || null,
      role: req.techRole,
      excludePhones: ADMIN_PHONES,
      contactPhone,
    });
    res.json({ success: true, updated, notificationsCleared });
  } catch (err) { next(err); }
});

// The unread texts among these that a technician who may use office messages is shown.
async function shownUnreadIds(req, ids) {
  const rows = await hidePayerHoldsFromNonAdmin(hideRecruitingThreadsFromNonAdmin(db('messages'), req), req, 'messages.message_type')
    .whereIn('messages.id', ids)
    .where((unread) => unread.where('messages.is_read', false).orWhereNull('messages.is_read'))
    .select('messages.id', 'messages.body', 'messages.message_type', 'messages.metadata');
  return rows.filter((row) => !isTechnicianHiddenText(row)).map((row) => row.id);
}

// A technician's Messages badge: the same unread needs-a-reply count, over the texts its inbox shows: threads whose
// conversation belongs to a customer on its own route (as /log scopes it), so Mark all read can clear every one. A
// text in a thread with no customer is office work and never counts.
async function technicianUnreadCount(req, customerId) {
  const { loadPendingSmsConversations } = require('../services/sms-pending-conversations');
  const pending = await loadPendingSmsConversations({ excludePhones: ADMIN_PHONES, customerId, since: NEEDS_REPLY_SINCE });
  const ids = pending.map((row) => row.id).filter(Boolean);
  const visible = new Set(ids.length ? await (readsAllMessages(req) ? shownUnreadIds(req, ids) : db('messages as m')
    .join('conversations as c', 'c.id', 'm.conversation_id')
    .whereIn('m.id', ids)
    .whereIn('c.customer_id', technicianCustomerIdsSubquery(req, db))
    .andWhere(function unread() { this.where({ 'm.is_read': false }).orWhereNull('m.is_read'); })
    .pluck('m.id')) : []);
  const rows = pending.filter((row) => visible.has(row.id));
  return { conversations: new Set(rows.map((row) => row.peer)).size, messages: rows.length };
}

// Shared inbox count: needs-a-reply texts nobody has read (owner 2026-11-19); Customer 360 may scope it to the
// selected customer. A technician gets the count for its own customers only (Messages badge).
router.get('/unread-count', async (req, res, next) => {
  try {
    const { customerId } = req.query;
    if (customerId !== undefined && (typeof customerId !== 'string' || !UUID_RE.test(customerId))) {
      return res.status(400).json({ error: 'Invalid customer id' });
    }
    if (isTechnicianRequest(req)) {
      if (customerId && !(await technicianCustomerGuard(req, res, customerId))) return undefined;
      return res.json(await technicianUnreadCount(req, customerId));
    }
    const { countUnreadInboundSms } = require('../services/inbound-sms-read');
    return res.json(await countUnreadInboundSms({
      excludePhones: ADMIN_PHONES, customerId, role: req.techRole, since: NEEDS_REPLY_SINCE, unreadOnly: true,
    }));
  } catch (err) { return next(err); }
});

// POST /api/admin/communications/messages/:id/like — the office's like on a
// customer's newest text (owner 2026-11-02, "SMS Like Button"
// option B). It texts a thumbs-up back through sendSmsHandler, the composer's
// own send, and marks the text with who liked it and when. The rules live in
// services/sms-office-like.js.
router.post('/messages/:id/like', async (req, res, next) => {
  try {
    const officeLike = require('../services/sms-office-like');
    const target = UUID_RE.test(String(req.params.id || '')) ? await officeLike.loadLikeTarget(db, req.params.id) : null;
    if (!target) return res.status(404).json({ error: 'Text not found' });
    // A technician texts only their own route's customers: the composer's own
    // guard, before any write.
    if (!(await technicianCustomerGuard(req, res, target.recipientCustomerId))) return undefined;
    const refusal = officeLike.likeRefusal(target)
      || (await officeLike.newerThreadMessageExists(db, target) ? officeLike.NEWER_MESSAGE_REFUSAL : null);
    if (refusal) return res.status(409).json({ error: refusal });
    const claim = await officeLike.claimOfficeLike(db, target.id, { technicianId: req.technicianId, name: req.technician?.name });
    if (!claim) return res.status(409).json({ error: 'This text already has a like.' });
    const reply = await sendOfficeLikeText(req, target).catch(async (err) => {
      await officeLike.finishOfficeLike(db, target.id, claim.token, officeLikeSendVerdict(null, err));
      throw err;
    });
    const verdict = officeLikeSendVerdict(reply);
    await officeLike.finishOfficeLike(db, target.id, claim.token, verdict);
    if (reply.status >= 300) return res.status(reply.status).json(reply.json);
    // A suppressed send answers 200 with nothing delivered.
    if (verdict === 'not_sent') return res.status(422).json({ error: 'The thumbs-up was not sent, so the text has no like.' });
    try {
      const { markInboundSmsRead } = require('../services/inbound-sms-read');
      const readBefore = target.createdAt ? new Date(target.createdAt) : new Date();
      await markInboundSmsRead({
        messageIds: [target.id],
        conversationIds: target.conversationId ? [target.conversationId] : [],
        readBefore,
        adminUserId: req.technicianId,
        role: req.techRole,
      });
    } catch (readErr) {
      logger.warn('[communications] marking liked SMS read failed', { code: readErr?.code || 'unknown' });
    }
    return res.json({ success: true, officeLike: officeLike.officeLikeForClient({ office_like: { ...claim, status: verdict } }) });
  } catch (err) { next(err); }
});

// What the like's send did, from the handler's answer or its error: 'sent',
// 'uncertain' (it may have left) or 'not_sent'. A 200 alone proves nothing: a
// suppressed send answers 200 with a sentinel id, so the provider outcome
// decides. An error with no provider outcome may come after the provider took
// the text. (A like never reaches the applicant rail: the handler refuses it.)
function officeLikeSendVerdict(reply, err = null) {
  const outcome = err ? err.providerOutcome : reply.json;
  if (autoSendExecutor.isRealProviderSend(outcome)) return 'sent';
  if (autoSendExecutor.isAmbiguousProviderOutcome(outcome) || (err && !outcome)) return 'uncertain';
  return 'not_sent';
}

// Rich cross-channel AI Draft middleware (active only when GATE_SMS_RICH_AI_DRAFT=true).
router.use('/ai-draft', (req, res, next) => (req.method === 'POST'
  ? require('../services/sms-rich-drafter').maybeHandleRichAiDraft(req, res, next, { isTechnician: isTechnicianRequest(req) })
  : next()));

// POST /api/admin/communications/ai-draft — generate AI reply for a customer message
router.post('/ai-draft', async (req, res, next) => {
  try {
    const { customerPhone, lastMessage } = req.body;
    if (!customerPhone) return res.status(400).json({ error: 'customerPhone required' });

    // ONE normalized identity for both the recruiting guard and the history
    // read (Codex r8 P0): the history is keyed by the last 10 digits, so the
    // guard must judge exactly that identity — a foreign prefix on the same
    // 10 digits must not slip past the guard and into the prompt.
    const cleanPhone = String(customerPhone).replace(/\D/g, '').slice(-10);
    if (cleanPhone.length !== 10) return res.status(400).json({ error: 'customerPhone must be a 10-digit NANP number' });

    // Recruiting boundary (utils/recruiting-thread-scope.js): applicant
    // history carries the bearer interview link and is owner-only — refuse a
    // non-admin BEFORE any history for this phone is loaded into a prompt.
    if (req.techRole !== 'admin' && await isRecruitingPhone(cleanPhone)) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    // Look up customer context
    const customer = await db('customers').where('phone', 'like', `%${cleanPhone}`).first();
    if (ownRouteOnly(req)) {
      // The history below is keyed by phone, not by customer: when records
      // share the number, a technician drafts only if EVERY one is on their
      // route — otherwise another customer's texts would reach the prompt
      // (codex #5568 r9 P1). They can still type the reply themselves.
      // Stored phones carry punctuation: compare the last 10 digits, the
      // file's own rule elsewhere (pre-push P1). Every known-caller slot
      // counts (primary, service contacts, secondary): an off-route customer
      // who holds the number in a secondary slot must block the draft too.
      const { KNOWN_CALLER_PHONE_COLS } = require('../utils/known-caller-phone');
      const slotMatch = KNOWN_CALLER_PHONE_COLS
        .map((col) => `right(regexp_replace(COALESCE(${col}, ''), '[^0-9]', '', 'g'), 10) = ?`)
        .join(' OR ');
      const sharing = await db('customers')
        .whereRaw(`(${slotMatch})`, KNOWN_CALLER_PHONE_COLS.map(() => cleanPhone))
        .select('id');
      if (!sharing.length) return res.status(404).json({ error: 'Customer not found' });
      for (const row of sharing) {
        if (!(await mayMessageCustomer(req, row.id))) return res.status(404).json({ error: 'Customer not found' });
      }
    }

    // Get recent SMS history for context. Recruiting rows (job_*) are
    // excluded for EVERY caller, admin included: this is a customer-copy
    // prompt, and an applicant sharing the phone must never have interview
    // discussion or the bearer scheduling link fed into a service reply
    // (Codex #4623 r17). /log keeps showing them to admins.
    let historyQuery = excludeUnresolvedSendReservations(
      db('sms_log').where(function () {
        this.where('from_phone', 'like', `%${cleanPhone}`).orWhere('to_phone', 'like', `%${cleanPhone}`);
      }),
    )
      .whereRaw("COALESCE(sms_log.message_type, '') NOT LIKE 'job\\_%'")
      .whereRaw(notStandaloneSmsSql('sms_log'));
    // A technician's draft reads texts of its own customers only, even when the
    // number is shared with another record.
    if (ownRouteOnly(req)) historyQuery = historyQuery.whereIn('sms_log.customer_id', technicianCustomerIdsSubquery(req, db));
    const recentSms = await historyQuery
      .orderBy('created_at', 'desc')
      .limit(5);

    // A technician's draft never repeats card details.
    const conversationContext = (await draftHistory(req, recentSms)).reverse().map(s =>
      `${s.direction === 'inbound' ? 'Customer' : 'Waves'}: ${s.message_body}`
    ).join('\n');

    const msg = await dispatchWithFallback(MODELS.TEXT_POLICIES.customerCopy, {
      laneId: 'sms_suggest',
      maxTokens: 200,
      jsonMode: false,
      text: `You are responding as Waves via SMS. Write a short, friendly reply (under 160 characters).

About Waves:
- Family-owned pest control and lawn care in Southwest Florida
- Services: pest control, lawn care, mosquito control, termite protection, rodent trapping
- Locations: Lakewood Ranch, Sarasota, Parrish, Venice
- Main phone: (941) 297-5749
- Brand rule: say "Waves" only (never the full company name), unsigned, no emojis
- Tone: Warm, neighborly, genuine, direct. Use "we" and "our".

${customer ? `Customer: ${customer.first_name} ${customer.last_name}, ${customer.city || ''}, ${customer.waveguard_tier || ''} tier` : `Customer phone: ${customerPhone}`}

${conversationContext ? `Recent conversation:\n${conversationContext}` : ''}

${lastMessage ? `Customer's last message: "${lastMessage}"` : 'No specific message to reply to — write a friendly check-in.'}

Write ONLY the SMS reply text. Keep it under 160 characters. No quotes, labels, or signatures.`,
    }, {
      validate: (result) => {
        const draft = String(result.text || '').trim();
        return draft && draft.length <= 320 ? null : 'invalid_sms_draft';
      },
    });
    if (!msg.ok) return res.status(503).json({ error: 'AI drafting is temporarily unavailable' });
    const draft = String(msg.text || '').trim();
    res.json({ draft });
  } catch (err) {
    logger.error(`AI draft failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// pg returns DATE columns as a JS Date or a 'YYYY-MM-DD' string depending on
// parser config — normalize (same idiom as reschedule-public's apptDateStr).
function scheduledDateStr(value) {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : String(value).slice(0, 10);
}

// Mirrors the same-day 'rescheduled' leg of reschedule-public's eligibility:
// a 'rescheduled' row is a pending-rebook PLACEHOLDER, and once its quoted
// arrival window — max(window_end, window_start + ARRIVAL_WINDOW_MINUTES) —
// has elapsed, the public page rejects it as 'past'. Picking it here would
// insert a link that dead-ends even when a later usable visit exists, so the
// candidate walk skips it. Same-day pending/confirmed rows whose window
// elapsed stay pickable on purpose: those are MISSED visits and the public
// page offers the "we missed each other" rebook for them.
function isElapsedSameDayReschedulePlaceholder(svc, now = new Date()) {
  return String(svc.status || '').toLowerCase() === 'rescheduled' && isElapsedSameDayVisit(svc, now);
}
// The window math alone, status-agnostic: a same-day row whose quoted
// arrival window has elapsed. The card request pick skips these whatever
// their status (GH Codex #3851 r5 P2): the funnel rejects a date before
// today but not an elapsed time today, so a missed visit this morning
// would be minted for while a later eligible appointment exists.
function isElapsedSameDayVisit(svc, now = new Date()) {
  if (scheduledDateStr(svc.scheduled_date) !== etDateString(now)) return false;
  const toMin = (t) => {
    const m = String(t || '').match(/^(\d{1,2}):(\d{2})/);
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
  };
  const bounds = [];
  const end = toMin(svc.window_end);
  const start = toMin(svc.window_start);
  if (end != null) bounds.push(end);
  if (start != null) bounds.push(start + ARRIVAL_WINDOW_MINUTES);
  // No window on the row → can't prove the quoted window elapsed; the public
  // page treats it as still reschedulable, so keep it pickable here too.
  if (!bounds.length) return false;
  const nowEt = etParts(now);
  return Math.max(...bounds) <= nowEt.hour * 60 + nowEt.minute;
}

// Soonest customer-facing upcoming visit across an account — the visit
// the reschedule, appointment, and card-request composer inserts all
// anchor on (one pick, one set of exclusions).
//
// Candidate visits, soonest first. ET day frame: scheduled_date is a
// DATE column, so comparing against the ET 'YYYY-MM-DD' string is exact
// (same comparison reschedule-public makes). The status gate mirrors
// RESCHEDULABLE_STATUSES there — live (en_route/on_site) and terminal
// rows never match. Dispatch-owned pending call-pipeline bookings are
// excluded with the same null-safe predicate /api/schedule uses: their
// tentative times are hidden from the customer until the office
// confirms, so this button must not hand out a bearer link to one.
//
// The elapsed-placeholder skip happens in JS (the time math doesn't
// survive SQL TIME wrap-arounds cleanly), so page until a usable
// candidate turns up or the candidate set is exhausted — a page full of
// today's elapsed 'rescheduled' placeholders must not read as "no
// upcoming appointment" when a later visit exists. Ordering is fully
// deterministic (id tie-breaker), so offset pages can't skip or repeat
// rows within a request.
// `statuses`: the reschedule link rebooks a 'rescheduled' placeholder, so
// it is upcoming there; the appointment PAGE renders that status as
// pending_rebook (its retained date/window is stale — appointment-public),
// so the appointment link passes the statuses the page treats as upcoming
// (pre-push Codex P1).
// `skip`: the candidate predicate — the reschedule link skips only elapsed
// 'rescheduled' placeholders (a same-day pending/confirmed row past its
// window is a MISSED visit the rebook page serves); the appointment link
// skips whatever its page renders as 'past' (GH Codex #3844 r10 P1).
async function soonestUpcomingVisit(customerIds, { statuses = ['pending', 'confirmed', 'rescheduled'], skip = isElapsedSameDayReschedulePlaceholder, dbi = db, now = new Date() } = {}) {
  const PAGE = 25;
  let svc = null;
  for (let offset = 0; ; offset += PAGE) {
    const candidates = await dbi('scheduled_services')
      .whereIn('customer_id', customerIds)
      .whereIn('status', statuses)
      .where('scheduled_date', '>=', etDateString(now))
      .where((qb) => qb
        .whereNull('source_action')
        .orWhereNotIn('source_action', DISPATCH_OWNED_PENDING_SOURCE_ACTIONS)
        .orWhereNot('status', 'pending')
        .orWhere('customer_confirmed', true))
      .orderBy([
        { column: 'scheduled_date', order: 'asc' },
        { column: 'window_start', order: 'asc' },
        // Stable tie-breaker: two properties' visits can share a date and
        // window, and without a unique key the "soonest" pick would be
        // whichever row Postgres returns first that day.
        { column: 'id', order: 'asc' },
      ])
      .limit(PAGE)
      .offset(offset)
      .select('id', 'customer_id', 'scheduled_date', 'window_start', 'window_end', 'service_type', 'status', 'visit_id', 'source_action', 'customer_confirmed');
    // `skip` may be async (the composer's pick reads the grouped page state).
    svc = null;
    for (const c of candidates) {
      // A voice-agent booking a writer moved to 'confirmed' with customer_confirmed still false is a
      // street-level address hold the office has not cleared: no link to it (the SQL filter above
      // only drops the still-pending shape).
      if (isUnreviewedDispatchOwned(c)) continue;
      if (!(await skip(c, now))) { svc = c; break; }
    }
    if (svc || candidates.length < PAGE) break;
  }
  return svc;
}

// All live customer rows under one account. Self-adoption sets
// account_id = id, and rows created by webhook/call paths can carry NULL
// until the lazy login-time adoption (backfill 20260721000000) — callers
// pass the effective key (account_id || id).
// The visit the appointment page link opens. Also read by message-trail.js.
const soonestAppointmentPageVisit = (customerIds) => soonestUpcomingVisit(customerIds, {
  statuses: ['pending', 'confirmed'],
  // The state the page would render — grouped (a sibling in pending rebook
  // or underway, or an unreadable membership) or the row's own — so the
  // pick never inserts a link the send seam then refuses while a later
  // genuinely upcoming visit goes unconsidered (GH Codex #3844 r14 P2).
  skip: async (svc) => (await require('./appointment-public').pageStateForVisit(svc)).state !== 'upcoming',
});

async function customerIdsForAccount(accountKey, dbi = db) {
  const rows = await dbi('customers')
    .whereNull('deleted_at')
    .where((qb) => qb.where({ account_id: accountKey }).orWhere({ id: accountKey }))
    .select('id');
  return rows.map((r) => r.id);
}

// The greeting name for the composer prefill: the first name the given rows
// AGREE on (trimmed, case-insensitive; blank rows don't break agreement), or
// null when they name different people. A "first row" pick would be
// arbitrary and could greet the wrong household member on a shared number.
function agreedFirstName(rows) {
  const named = rows.map((r) => String(r.first_name || '').trim()).filter(Boolean);
  return named.length && new Set(named.map((n) => n.toLowerCase())).size === 1
    ? named[0]
    : null;
}

// The agreement set for the greeting: live rows that BOTH match the phone's
// exact last-10 digits AND belong to the resolved account (customerIds).
// The composer's customerId is NOT proof of an explicit operator pick
// (opening a thread auto-selects whichever row the latest message happened
// to carry — codex P2 #3340), so BOTH resolution paths clear name agreement
// across the number. The account scope matters on the customerId path:
// phone-only resolution 409s on a cross-account number, but customerId
// deliberately proceeds as the operator's disambiguation — a stranger's row
// sharing a reused number must never supply the greeting (codex P1 r2).
async function firstNameForPhone(last10, customerIds) {
  const rows = await db('customers')
    .whereNull('deleted_at')
    .whereIn('id', customerIds)
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .select('first_name');
  return agreedFirstName(rows);
}

// Composer inserts use the same SMS formatting as templates and sends.
const { stripSmsUrlScheme } = require('../services/messaging/sms-link-policy');

// Stamp the office's approval to move a visit online inside the self-serve
// move notice window: the start instant of the snapshot the link lookup
// refused, written only while the row still has that snapshot's date, start,
// status and group (a concurrent move, cancel or grouping wins and gets no
// approval — codex #6039 r1 P1, r2 P2, r4 P2). Only this column changes, so no reminder or
// confirmation re-arms; a later move clears it (trigger in 20261006230100).
// True when the row now carries the approval.
async function approveOfficeMove(svc) {
  const { visitStartInstant } = require('../services/scheduling/self-serve-notice');
  const { etCalendarDayOf } = require('../utils/datetime-et');
  const startsAt = visitStartInstant(svc);
  if (!startsAt) return false;
  const updated = await db('scheduled_services')
    .where({ id: svc.id, window_start: svc.window_start, status: svc.status })
    .whereRaw('scheduled_date = ?::date', [etCalendarDayOf(svc.scheduled_date)])
    // Grouping changes only visit_id and the page refuses a grouped row
    // (codex #6039 r4 P2).
    .whereRaw('visit_id IS NOT DISTINCT FROM ?', [svc.visit_id ?? null])
    .update({ office_move_approved_for: startsAt });
  if (updated) logger.info(`[reschedule-link] office approved online move inside notice window for ${svc.id}`);
  return updated > 0;
}

// The composer's reschedule link for `svc`. Inside the self-serve move
// notice window the office is the one asking the customer to move
// (rain-out, running late — owner 2026-10-06). The link is built first,
// with every check but the notice window; only a usable link gets the
// approval stamped, so no approval ever needs revoking (codex #6039 r2).
// The page and its commit honor the approval until the visit moves
// (self-serve-notice.js officeApprovedMove).
async function officeRescheduleLink(svc) {
  const first = await buildRescheduleLink(svc.id, { customerId: svc.customer_id });
  if (!first.tooSoonToMove) return first;
  const approved = await buildRescheduleLink(svc.id, { customerId: svc.customer_id, officeApproving: true });
  if (!approved.url || !(await approveOfficeMove(svc))) return first;
  return approved;
}

// POST /api/admin/communications/reschedule-link  { phone, customerId? }
// Composer helper: resolve the recipient's next upcoming reschedulable visit
// and return its self-serve /reschedule/:token short link for insertion into
// the SMS body. Read-only apart from the short-url row buildRescheduleLink
// mints and, inside the move notice window, the office move approval
// (approveOfficeMove). The reschedule token is a BEARER credential (AGENTS.md public-token
// section), so this fails closed on every axis:
//   - a technician only for a customer on their own route, and never with the
//     office move approval (services/tech-quick-links.js);
//   - POST body, not query string — the request logger's :redacted-url does
//     not classify `phone` as sensitive, so a GET would write customer
//     phone numbers to the request logs;
//   - phone is always required and must normalize to a full 10 digits
//     (fullPhoneLast10) — no partial LIKE matching;
//   - customerId, when the composer knows it, must belong to a live customer
//     whose phone matches the request (same cross-check as /rewrite-sms).
//     It then expands to the row's whole account: thread rows supply
//     whichever property profile last messaged, so scoping to that one row
//     would falsely 404 when a sibling property owns the next visit;
//   - phone-only resolution matches on the EXACT last-10 digits across all
//     non-deleted customer rows; rows under ONE shared account expand to the
//     account, while digits spanning DIFFERENT accounts (number reuse,
//     duplicate CRM entry) 409 — the operator disambiguates via the
//     dropdown, which takes the customerId path.
// Final eligibility stays owned by the public /reschedule/:token page (e.g.
// a missed same-day visit still rebooks there) — this endpoint only picks
// WHICH visit the link points to.
async function rescheduleLinkHandler(req, res) {
  try {
    const last10 = fullPhoneLast10(req.body?.phone);
    if (!last10) {
      return res.status(400).json({ error: 'Enter a full 10-digit phone number first' });
    }

    const customerId = req.body?.customerId;
    const account = await reserviceAccountIds(customerId, last10);
    if (account.error) return res.status(account.status).json({ error: account.error });
    const { customerIds } = account;
    if (!customerIds.length) {
      return res.status(404).json({ error: 'No customer found for that number' });
    }

    // The greeting name for the prefill: agreement across this ACCOUNT's
    // rows on this NUMBER, on both resolution paths — see firstNameForPhone.
    // Never the visit owner's row: on a multi-property account a sibling row
    // may own the visit under a different contact name, but the text still
    // goes to the phone's owner.
    const recipientFirstName = await firstNameForPhone(last10, customerIds);

    const svc = await soonestUpcomingVisit(await ownRouteCustomerIds(req, customerIds));
    if (!svc) return res.status(404).json({ error: 'No upcoming appointment for this customer' });

    // A technician gets the plain link: approving a move inside the notice window is the office's.
    const { url, line, tooSoonToMove } = isTechnicianRequest(req)
      ? await buildRescheduleLink(svc.id, { customerId: svc.customer_id })
      : await officeRescheduleLink(svc);
    // Still refused: the row moved between the read and the approval.
    // Distinct 409 so the composer doesn't say the visit has no reschedule
    // link at all (independent-reviewer finding on PR #5308).
    if (tooSoonToMove) {
      return res.status(409).json({
        error: 'This visit is too close to move online — ask them to reply or call.',
        code: 'too_close_to_move_online',
      });
    }
    // Null url = legacy pre-backfill row without a token (or shortener +
    // portal-url both unavailable) — nothing usable to insert.
    if (!url) return res.status(404).json({ error: 'This appointment has no reschedule link' });

    res.json({
      url: stripSmsUrlScheme(url),
      line: stripSmsUrlScheme(line),
      firstName: recipientFirstName,
      appointment: {
        id: svc.id,
        scheduledDate: scheduledDateStr(svc.scheduled_date),
        windowStart: svc.window_start ? String(svc.window_start).slice(0, 5) : null,
        serviceType: svc.service_type || null,
        status: svc.status,
      },
    });
  } catch (err) {
    logger.error(`reschedule-link lookup failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}
router.post('/reschedule-link', technicianLinkStep(() => 'reschedule'), (req, res) => rescheduleLinkHandler(req, res));

// POST /api/admin/communications/reservice-link  { phone, customerId? }
// Composer helper: resolve the recipient's self-serve /reservice/:token short
// link (customers.reservice_token — the standing free re-service scheduler)
// for insertion into the SMS body. Identity resolution mirrors
// /reschedule-link above exactly (POST body, full-10-digit phone,
// customerId↔phone cross-check, account expansion, multi-account 409) — the
// reservice token is the same class of BEARER credential. Two extra gates:
//   - 404 while GATE_RESERVICE_SELF_SERVE is dark (buildReserviceLink also
//     mints nothing then — belt and braces);
//   - the link only resolves for an account row with an ELIGIBLE lane
//     (services/reservice-scheduler.js) so the composer can't text a
//     link that lands on the not-eligible page. Final eligibility stays
//     owned by the public page — plan state can change after the text.
// The account's customer ids a re-service link is built for: the selected
// customer's account (their phone must match), else the one account the number
// names. Returns { customerIds } or { status, error } (the route's own words).
async function reserviceAccountIds(customerId, last10) {
  if (customerId && UUID_RE.test(String(customerId))) {
    const customer = await db('customers')
      .where({ id: customerId })
      .whereNull('deleted_at')
      .first('id', 'phone', 'account_id');
    if (!customer) return { status: 404, error: 'Customer not found' };
    if (fullPhoneLast10(customer.phone) !== last10) return { status: 400, error: 'phone must match the selected customer' };
    return { customerIds: await customerIdsForAccount(customer.account_id || customer.id) };
  }
  const matches = await db('customers')
    .whereNull('deleted_at')
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .select('id', 'account_id');
  if (!matches.length) return { status: 404, error: 'No customer found for that number' };
  const accountKeys = [...new Set(matches.map((m) => m.account_id || m.id))];
  if (accountKeys.length > 1) {
    return { status: 409, error: 'That number is on file for more than one customer account — pick the customer from the search dropdown first' };
  }
  return { customerIds: await customerIdsForAccount(accountKeys[0]) };
}

// The first row, in order, with an eligible re-service lane. A lookup FAILURE
// aborts the whole scan (Codex round-21 P2): never "no lanes, try the next
// sibling", which could text a link for a different property than the operator
// picked. Returns { eligibleId, lanes } (eligibleId null when none) or { lookupFailed }.
async function firstEligibleReserviceRow(orderedIds, loadLanes) {
  for (const id of orderedIds) {
    let rowLanes;
    try {
      rowLanes = await loadLanes(id);
    } catch (lookupErr) {
      logger.error(`reservice-link eligibility lookup failed for ${id}: ${lookupErr.message}`);
      return { lookupFailed: true };
    }
    if (rowLanes.length) return { eligibleId: id, lanes: rowLanes };
  }
  return { eligibleId: null, lanes: [] };
}

async function reserviceLinkHandler(req, res) {
  try {
    const { reserviceSelfServeEnabled, loadEligibleReserviceLanesStrict } = require('../services/reservice-scheduler');
    if (!reserviceSelfServeEnabled()) {
      return res.status(404).json({ error: 'Self-serve re-service links are not enabled' });
    }
    const last10 = fullPhoneLast10(req.body?.phone);
    if (!last10) {
      return res.status(400).json({ error: 'Enter a full 10-digit phone number first' });
    }

    const customerId = req.body?.customerId;
    let customerIds = [];
    if (customerId && UUID_RE.test(String(customerId))) {
      const customer = await db('customers')
        .where({ id: customerId })
        .whereNull('deleted_at')
        .first('id', 'phone', 'account_id');
      if (!customer) return res.status(404).json({ error: 'Customer not found' });
      if (fullPhoneLast10(customer.phone) !== last10) {
        return res.status(400).json({ error: 'phone must match the selected customer' });
      }
      customerIds = await customerIdsForAccount(customer.account_id || customer.id);
    } else {
      const matches = await db('customers')
        .whereNull('deleted_at')
        .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
        .select('id', 'account_id');
      if (!matches.length) {
        return res.status(404).json({ error: 'No customer found for that number' });
      }
      const accountKeys = [...new Set(matches.map((m) => m.account_id || m.id))];
      if (accountKeys.length > 1) {
        return res.status(409).json({
          error: 'That number is on file for more than one customer account — pick the customer from the search dropdown first',
        });
      }
      customerIds = await customerIdsForAccount(accountKeys[0]);
    }
    customerIds = await ownRouteCustomerIds(req, customerIds);
    if (!customerIds.length) {
      return res.status(404).json({ error: 'No customer found for that number' });
    }

    // Greeting name = agreement across this ACCOUNT's rows on this NUMBER,
    // on both resolution paths (see firstNameForPhone) — whichever sibling
    // row ends up owning the eligible lane, the text goes to the phone's
    // owner.
    const recipientFirstName = await firstNameForPhone(last10, customerIds);

    // The operator-selected row is checked FIRST — the /reservice page
    // builds availability around the token row's ADDRESS, so on a
    // multi-property account the sibling scan below must never shadow the
    // property the operator actually picked (codex P2 #3194). Remaining
    // siblings follow in a sorted (deterministic) order —
    // customerIdsForAccount has no ORDER BY of its own. First eligible row
    // wins; none → nothing to insert. Eligibility itself is the ONE shared
    // predicate (reservice-scheduler.loadEligibleReserviceLanes, Codex
    // round-4 P1) — the SAME check the SMS FREE RE-SERVICE fact and the
    // send-time promise recheck resolve through, so this route's behavior
    // can never drift from what those report.
    const selectedId = customerIds.find((id) => String(id).toLowerCase() === String(customerId || '').toLowerCase()) || null;
    const orderedIds = selectedId
      ? [selectedId, ...customerIds.filter((id) => id !== selectedId).sort()]
      : [...customerIds].sort();
    const scan = await firstEligibleReserviceRow(orderedIds, loadEligibleReserviceLanesStrict);
    if (scan.lookupFailed) return res.status(500).json({ error: 'Could not verify re-service eligibility — try again in a moment' });
    const { eligibleId, lanes } = scan;
    if (!eligibleId) {
      return res.status(404).json({ error: 'No active recurring plan on this account — a free re-service needs an active plan' });
    }

    const { buildReserviceLink } = require('../services/reservice-link');
    const { url, line } = await buildReserviceLink(eligibleId);
    if (!url) return res.status(404).json({ error: 'This customer has no re-service link' });

    res.json({
      url: stripSmsUrlScheme(url),
      line: stripSmsUrlScheme(line),
      customerId: eligibleId,
      lanes,
      firstName: recipientFirstName,
    });
  } catch (err) {
    logger.error(`reservice-link lookup failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}
router.post('/reservice-link', technicianLinkStep(() => 'reservice'), (req, res) => reserviceLinkHandler(req, res));

// POST /api/admin/communications/moving-link  { customerId?, phone }
// Composer helper (owner 2026-11-02): the
// customer's /moving/:token short link for insertion into the SMS body. With a
// selected customer, the full 10-digit phone must match it (as /reservice-link).
// Without one (a new text opened from Customer 360 by phone), the number must
// belong to exactly one customer profile; the composer adopts that customer.
// Opens the customer's move if there is none; sends nothing (the operator's
// own send is the only text).
async function movingLinkHandler(req, res) {
  try {
    const last10 = fullPhoneLast10(req.body?.phone);
    if (!last10) {
      return res.status(400).json({ error: 'Enter a full 10-digit phone number first' });
    }
    const customerId = req.body?.customerId;
    let customer;
    if (customerId) {
      if (!UUID_RE.test(String(customerId))) return res.status(400).json({ error: 'Pick the customer first' });
      customer = await db('customers')
        .where({ id: customerId })
        .whereNull('deleted_at')
        .first('id', 'phone', 'first_name');
      if (!customer) return res.status(404).json({ error: 'Customer not found' });
      if (fullPhoneLast10(customer.phone) !== last10) {
        return res.status(400).json({ error: 'phone must match the selected customer' });
      }
    } else {
      const matches = await db('customers')
        .whereNull('deleted_at')
        .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
        .limit(2)
        .select('id', 'phone', 'first_name');
      if (!matches.length) return res.status(404).json({ error: 'No customer found for that number' });
      if (matches.length > 1) {
        return res.status(409).json({ error: 'That number is on file for more than one customer. Pick the customer from the search first' });
      }
      [customer] = matches;
    }
    const Moves = require('../services/customer-moves');
    const move = await Moves.openMoveForCustomer(customer.id, { actorId: req.technicianId || null });
    const url = await Moves.movingLinkFor(move);
    return res.json({
      url: stripSmsUrlScheme(url),
      customerId: customer.id,
      moveId: move.id,
      firstName: String(customer.first_name || '').trim().split(/\s+/)[0] || null,
    });
  } catch (err) {
    logger.error(`moving-link lookup failed (${err?.code || err?.name || 'Error'})`);
    return res.status(500).json({ error: 'Could not make the moving link' });
  }
}
router.post('/moving-link', technicianLinkStep(() => 'moving'), (req, res) => movingLinkHandler(req, res));

// Quick Links review channel 'email' (owner ruling 2026-09-03): a SEND, not
// a link build — the gate-wrapped engine path emails the ask now and nothing
// is inserted into the text. strictChannel: the operator chose Email — never
// fall back to a text. Answers { status, body } for the route to send.
// The email went to the resolved email contact (a service contact when one
// is on file) — the toast names THAT person, not the phone's owner. A
// nicety: undefined when the row can't be read (the email already went).
async function emailContactFirstName(customerId) {
  try {
    const { getServiceContact, firstNameFrom, SERVICE_CONTACT_COLUMNS } = require('../services/customer-contact');
    const row = await db('customers').where({ id: customerId }).first('first_name', 'last_name', 'email', 'phone', ...SERVICE_CONTACT_COLUMNS);
    return row ? (firstNameFrom(getServiceContact(row).name) || undefined) : undefined;
  } catch {
    return undefined;
  }
}

// Email-leg refusals by reason — transient ones (prefs read, provider
// throw) are retryable and must not read as a missing address or an opt-out.
const EMAIL_LEG_REASONS = {
  prefs_unavailable: 'Notification preferences could not be read — try again',
  email_send_failed: 'The review email could not be sent — try again',
  opted_out: 'Review emails are turned off in this customer\'s notification preferences',
  email_off: 'Review emails are turned off in this customer\'s notification preferences',
  no_contact: 'No review email for this customer — no email on file',
  no_email: 'No review email for this customer — no email on file',
  email_blocked: 'The review email could not be sent — the address is suppressed',
  // Post-dispatch throw: the provider MAY hold it — never "try again".
  email_uncertain: "The review email may or may not have gone out — check the customer's email log before sending it again",
  already_reviewed: 'This customer is already marked as having left a review',
  review_link_clicked: ClickGuard.REVIEW_LINK_CLICKED_REASON,
  no_customer: 'That customer could not be found',
  // The email WENT but the row could not be stamped (twice): the ask is
  // invisible to the cooldown, so the operator must not click again.
  email_sent_unrecorded: 'The review email was sent, but it could not be recorded — do not send it again',
  email_uncertain_unrecorded: "The review email may or may not have gone out and could not be recorded — do not send it again; check the customer's email log",
  // The address was rejected AND the retry marker could not be restored:
  // this ask cannot be retried from here, and the text's cooldown refuses a
  // fresh one — never "try again".
  email_retry_lost: 'The review email was not accepted, and this ask can no longer be retried from here — send a fresh review request after the cooldown',
};

// The inline review ask once the composer's send has RETURNED: a real send
// stamps the row delivered (retried once — a lost stamp after a real send is
// the one state that can double-text the ask; failing that, the stale-claim
// reconcile in claimInlineForSend repairs it from the outbound log) and, for
// Both, emails the SAME row — only after the text really went. A suppressed
// (sentinel) send releases the claim and withholds the email leg, or the
// composer would report "Message sent." for a Both ask that delivered
// nothing (GH Codex #3856 r1 P1). Returns the Both email outcome, null when
// no email was requested.
async function settleInlineReviewAfterSend({ result, requestId, claimToken, emailRequested }) {
  const { isRealProviderSend } = require('../services/sms-auto-send');
  const ReviewService = require('../services/review-request');
  if (!isRealProviderSend(result)) {
    if (result?.deliveryOutcome === 'not_sent') await ReviewService.releaseInlineClaim(requestId, claimToken);
    return emailRequested ? { sent: false, reason: 'text_not_sent' } : null;
  }
  try {
    await ReviewService.markInlineDelivered(requestId, claimToken);
  } catch (firstErr) {
    logger.warn(`[communications] inline review mark-delivered failed, retrying once (requestId=${requestId}): ${firstErr.message}`);
    await ReviewService.markInlineDelivered(requestId, claimToken);
  }
  return emailRequested ? ReviewService.sendInlineEmailCopy(requestId, { skipClickGuard: true }) : null;
}

// The inline review ask once the composer's send has THROWN: a throw after
// provider acceptance (err.providerOutcome.sent === true, the scheduler's
// convention) means the ask DID text — stamp it delivered so it can never
// go out twice and, for Both, email the same row now as the happy path
// would have (the row is delivered, so no retry can reclaim it; GH Codex
// #3856 r5 P2), the outcome riding the error message the composer shows.
// Definitive non-delivery releases the claim. Uncertainty retains it for
// the existing stale-claim provider reconciliation.
async function settleInlineReviewAfterThrow({ err, requestId, claimToken, emailRequested }) {
  const ReviewService = require('../services/review-request');
  if (err?.providerOutcome?.deliveryOutcome !== 'accepted'
    && !require('../services/sms-auto-send').isRealProviderSend(err?.providerOutcome)) {
    // ONLY an explicit not_sent releases, and that is deliberate. Both call
    // sites stamp { sent: false, deliveryOutcome: 'not_sent' } on any throw
    // raised before `reviewProviderStarted`, so an unclassified outcome here
    // can only come from inside sendCustomerMessage — at or past the provider
    // handoff, where the customer may already hold the ask. Releasing on it
    // would let a second operator send the same ask; the claim instead ages
    // out through the normal stale-claim reconciliation. Both directions are
    // pinned in admin-communications-sms.test.js.
    if (err?.providerOutcome?.deliveryOutcome === 'not_sent') await ReviewService.releaseInlineClaim(requestId, claimToken);
    return;
  }
  await ReviewService.markInlineDelivered(requestId, claimToken);
  if (!emailRequested) return;
  const emailOutcome = await ReviewService.sendInlineEmailCopy(requestId, { skipClickGuard: true });
  err.message = `${err.message} The text was accepted; ${emailOutcome?.sent
    ? 'the review email was sent too.'
    : `the review email was not sent (${emailOutcome?.reason || 'unknown'}).`}`;
}

async function emailReviewAskNow(primaryId) {
  const ReviewService = require('../services/review-request');
  // A Both ask whose text went out but whose email leg failed: the text
  // already started the cooldown, so a fresh ask would be refused — re-send
  // the SAME row's email copy instead (idempotent per row; GH Codex #3856 r7 P2).
  // Fail CLOSED on a lookup error: an unreadable owed-leg state is not
  // "absent" — falling through would refuse a plain Both row on cooldown or
  // mint a second ask beside a stranded one (GH Codex #3856 r11 P2).
  let awaiting;
  try {
    awaiting = await ReviewService.findInlineAwaitingEmail(primaryId);
  } catch (err) {
    logger.warn(`[communications] owed review-email lookup failed (customerId=${primaryId}): ${err.message}`);
    return { status: 409, body: { error: "Could not check this customer's pending review email — try again", outcome: 'error', reason: 'owed_lookup_failed' } };
  }
  if (awaiting?.id) {
    // Under the same review-send lock as the ordinary Both delivery, so a tap
    // on the delivered text cannot land between the click check inside
    // sendInlineEmailCopy and the email provider call.
    const { runExclusive, wasLockSkipped } = require('../utils/cron-lock');
    const copy = await runExclusive(`review-send:${primaryId}`, () => ReviewService.sendInlineEmailCopy(awaiting.id, { skipClickGuard: true }),
      { recordHealth: false, waitForSlot: false });
    if (wasLockSkipped(copy)) {
      return { status: 409, body: { error: 'A review request to this customer is already being sent. Try again in a moment.', outcome: 'blocked', code: 'REVIEW_SEND_BUSY' } };
    }
    if (copy?.sent) {
      const firstName = await emailContactFirstName(primaryId);
      return { status: 200, body: { kind: 'review_request', channel: 'email', sent: true, requestId: awaiting.id, firstName, retriedInline: true } };
    }
    const error = EMAIL_LEG_REASONS[copy?.reason] || 'Review request email could not be sent';
    return { status: 409, body: { error, outcome: 'blocked', reason: copy?.reason || null } };
  }
  const ask = await ReviewService.sendGatedAsk({ customerId: primaryId, channel: 'email', triggeredBy: 'admin', strictChannel: true, staffComposer: true });
  if (ask.outcome === 'sent') {
    const firstName = await emailContactFirstName(primaryId);
    return { status: 200, body: { kind: 'review_request', channel: 'email', sent: true, requestId: ask.requestId, firstName } };
  }
  if (ask.outcome === 'blocked' && ['REVIEW_HISTORY_UNAVAILABLE', 'REVIEW_SEND_BUSY', 'REVIEW_SEND_UNRESOLVED'].includes(ask.code)) {
    return { status: ask.httpStatus || 409, body: { error: ask.reason, outcome: 'blocked', code: ask.code, nextAllowedAt: ask.nextAllowedAt } };
  }
  const outcomeReasons = {
    already_reviewed: 'This customer is already marked as having left a review',
    no_customer: 'That customer could not be found',
    archived: 'That customer is archived',
    concurrent: 'A review request to this customer is already being sent — try again in a moment',
    blocked: 'No review email for this customer — no email on file, or review emails are turned off in their notification preferences',
    deferred: 'A review request to this customer is already queued and will send automatically.',
  };
  const { REVIEW_GATE_REASONS } = require('../services/composer-customer-links');
  const error = REVIEW_GATE_REASONS[ask.outcome]
    || (ask.outcome === 'blocked' && EMAIL_LEG_REASONS[ask.reason])
    || outcomeReasons[ask.outcome]
    || 'Review request email could not be sent';
  return { status: ask.outcome === 'no_customer' ? 404 : 409, body: { error, outcome: ask.outcome } };
}

const REVIEW_LINK_CHANNELS = ['sms'];
// The channels on which the review ask is a SEND from /customer-link (the
// owner must be unambiguous — resolveLinkOwner's emailSend).
const EMAIL_SEND_CHANNELS = ['email', 'both'];

// POST /api/admin/communications/customer-link  { phone, customerId?, kind, serviceId? }
// serviceId: the schedule's stop menu names the tapped visit (owner 2026-12-03).
// It must come with its customerId and be that customer's visit, else refuse
// before anything is built or sent; prep_guide then links that visit or none.
// The Insert Link sheet's other per-customer links — kind ∈ review_request |
// pay_balance | estimate | referral | autopay_setup | appointment |
// card_request | prep_guide | service_report | contract | statement |
// receipt | project_report. Same
// fail-closed recipient contract as
// /reschedule-link (technicianLinkStep, POST body, full last-10 phone, customerId
// cross-checked then expanded to the account, cross-account 409). Builders
// live in services/composer-customer-links.js; a kind with nothing to insert
// answers 404 with the builder's plain reason.
// review_request mints a real review_requests row via createInline with
// armSafetyNet:false — the row is UNSCHEDULED, so the operator's own POST
// /sms send (carrying the returned requestId) is the ONLY thing that can
// deliver it; an abandoned draft never auto-texts, and a withdrawn draft
// just forgets the row client-side (the pending row is SHARED across
// composers via createInline reuse, so canceling it would break a sibling
// operator's valid send — the next insert reuses it instead). channel
// 'email' sends the ask now instead (emailReviewAskNow); 'sms' and 'both'
// mint the inline row as before — for 'both' the composer's send carries
// reviewRequestEmail so the email goes out with the text.
// The statement kind of /customer-link. A payer statement covers the
// bill-to's whole book and goes to the PAYER's AP phone — which is normally
// no customer's phone at all, so the builder resolves the payer from the
// recipient number itself (GH Codex #3844 r2 P1). The statement is
// authorized against the payer, but the text goes to a phone that may also
// be a customer's — exactly one live row on the number rides back as
// customerId so the composer selects it and the /sms send carries it: the
// recipient's own consent policy then applies instead of the unverified-
// lead classification, whose exact-phone consent read can miss a
// differently formatted number on file (r6 P1). Several rows on the number
// → the one the composer selected (it owns the number, so the /sms send
// trusts it), else 409 — never a guess, and never the unverified-lead
// policy for a number one of those rows has opted out (r7 P1). A body
// customerId is otherwise irrelevant to the statement itself.
async function statementLinkInsert(builders, last10, bodyCustomerId) {
  const result = await builders.buildStatementLink(last10);
  if (!result?.url) return { status: 404, body: { error: result?.reason || 'No payable statement for that number' } };
  const owners = await db('customers')
    .whereNull('deleted_at')
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .select('id');
  const selected = owners.find((o) => String(o.id) === String(bodyCustomerId || ''));
  if (!selected && owners.length > 1) {
    return { status: 409, body: { error: 'That number is on file for more than one customer — pick the customer from the search dropdown before inserting a statement link.' } };
  }
  return {
    status: 200,
    body: {
      kind: 'statement',
      url: stripSmsUrlScheme(result.url),
      line: stripSmsUrlScheme(result.line),
      statement: result.statement || undefined,
      immediateOnly: result.immediateOnly || undefined,
      customerId: (selected || owners[0])?.id,
    },
  };
}

// /customer-link's recipient: the operator-selected customer (phone cross-
// checked, then expanded to its account), else every live row on the
// number — which must sit on ONE account (cross-account 409). Same fail-
// closed contract as /reschedule-link. Returns { customerIds } or
// { status, error }.
async function resolveComposerRecipient(customerId, last10, serviceId = null) {
  if (customerId && UUID_RE.test(String(customerId))) {
    const customer = await db('customers')
      .where({ id: customerId })
      .whereNull('deleted_at')
      .first('id', 'phone', 'account_id');
    if (!customer) return { status: 404, error: 'Customer not found' };
    if (fullPhoneLast10(customer.phone) !== last10) return { status: 400, error: 'phone must match the selected customer' };
    if (serviceId && !(await db('scheduled_services').where({ id: serviceId, customer_id: customer.id }).first('id'))) {
      return { status: 409, error: 'That visit is not on this customer\'s record. Reopen the schedule and try again.' };
    }
    const customerIds = await customerIdsForAccount(customer.account_id || customer.id);
    return customerIds.length ? { customerIds } : { status: 404, error: 'No customer found for that number' };
  }
  const matches = await db('customers')
    .whereNull('deleted_at')
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .select('id', 'account_id');
  if (!matches.length) return { status: 404, error: 'No customer found for that number' };
  const accountKeys = [...new Set(matches.map((m) => m.account_id || m.id))];
  if (accountKeys.length > 1) {
    return { status: 409, error: 'That number is on file for more than one customer account — pick the customer from the search dropdown first' };
  }
  const customerIds = await customerIdsForAccount(accountKeys[0]);
  return customerIds.length ? { customerIds } : { status: 404, error: 'No customer found for that number' };
}

// Per-kind builders for /customer-link. Visit-anchored kinds share the
// reschedule-link pick (one set of exclusions — dispatch-owned pendings,
// elapsed placeholders); the builder takes the picked row so the pick stays
// route-owned. Statement is handled by statementLinkInsert before any
// customer resolution (the key here only admits the kind).
function composerLinkBuilders(body = {}, { linkOnly = false } = {}) {
  const builders = require('../services/composer-customer-links');
  return {
    review_request: (ids, primaryId) => builders.buildReviewRequestLink(primaryId),
    pay_balance: (ids) => builders.buildPayBalanceLink(ids),
    estimate: (ids) => (body.estimateId ? builders.buildLatestEstimateLink(ids, { estimateId: body.estimateId }) : builders.buildLatestEstimateLink(ids)),
    referral: (ids, primaryId) => builders.buildReferralLink(primaryId),
    // Lead consultation-booking link (lead-inspection-link-scope.md §4),
    // dark behind GATE_LEAD_INSPECTION_LINK. Per customer row like referral
    // above — the resolved owner's own lead, not any account sibling's.
    consultation: (ids, primaryId) => builders.buildConsultationLink(primaryId),
    // Auto Pay is per customer row (the phone's owner), same as referral.
    // The builder delegates to autopay-setup-link's single entry point —
    // gate, payer exemption, dedup and the saved-card auto-secure all
    // live there; a link_created outcome is the ONLY thing inserted.
    // linkOnly (a technician, or a code to show): the tap never turns Auto Pay on, or secures a visit, from a saved card.
    autopay_setup: (ids, primaryId) => (linkOnly
      ? builders.buildAutopaySetupLink(primaryId, { allowAutoSecure: false })
      : builders.buildAutopaySetupLink(primaryId)),
    // Visit-anchored kinds share the reschedule-link pick (one set of
    // exclusions — dispatch-owned pendings, elapsed placeholders); the
    // builder takes the picked row so the pick stays route-owned.
    appointment: async (ids) => builders.buildAppointmentPageLink(await soonestAppointmentPageVisit(ids)),
    // The prep page shows its customer's name and address and the /sms
    // send requires the recipient to own it (GH Codex #3844 r3 P2), so
    // the visit pick is the phone owner's row — never an account sibling's
    // (a sibling's visit would insert a link the send then refuses; pre-
    // push Codex P1). STRICT_OWNER_KINDS below.
    prep_guide: (ids, primaryId) => builders.buildPrepGuideLink([primaryId], body.serviceId || undefined),
    service_report: (ids) => builders.buildServiceReportLink(ids),
    // Bearer credentials for a payment-adjacent page (card request) or a
    // signable document (contract) are per customer ROW — the phone's
    // owner only, never an account sibling (pre-push Codex P0: the
    // document delivery's SMS_RECIPIENT_UNTRUSTED bar is the customer's
    // own phone, not any phone on the account). STRICT_OWNER_KINDS below.
    // The card funnel only accepts its own live statuses — a soonest
    // 'rescheduled' placeholder would be picked here and then rejected
    // there, hiding a later eligible visit (GH Codex #3844 r1 P1).
    // A same-day row whose window elapsed is skipped whatever its status
    // (GH Codex #3851 r5 P2) — the funnel would mint for the missed visit.
    card_request: async (ids, primaryId) => builders.buildCardRequestLink(
      await soonestUpcomingVisit([primaryId], { statuses: require('../services/appointment-card-request').LIVE_VISIT_STATUSES, skip: isElapsedSameDayVisit }),
      ...(linkOnly ? [{ skipAutoSecure: true }] : []),
    ),
    contract: (ids, primaryId) => builders.buildContractSigningLink([primaryId]),
    // Handled by statementLinkInsert before any customer resolution (the
    // key here only admits the kind).
    statement: null,
    // A receipt is the account's, like the pay link (a household shares
    // its bills) — the resolved owner is the recipient whose receipt-text
    // consent the builder checks; a project report the account's, like a
    // service report.
    receipt: (ids, primaryId) => builders.buildReceiptLink(ids, primaryId),
    project_report: (ids) => builders.buildProjectReportLink(ids),
  };
}

// Auto Pay is money-affecting and per row (a consented saved card can enroll
// on the spot) — never guess the row. The body's customerId is NOT proof of
// an operator pick (opening a thread auto-fills whichever sibling the latest
// message carried — see firstNameForPhone), so the check runs whether or not
// one was supplied: the phone must belong to exactly ONE row on the account,
// else 409 to the customer's own profile card (GH Codex #3812 r1 P1 +
// pre-push P0). A prep page is the owner's too (name + address on the page,
// ownership re-checked at /sms).
// Card requests and contract signing links are the same class of bearer
// (per row, money- or signature-adjacent) and take the same rule.
const STRICT_OWNER_KINDS = ['autopay_setup', 'card_request', 'contract', 'prep_guide'];
// Appointment pages and service reports are account-scoped (any sibling's
// visit or report) but the TEXT is a customer-specific bearer, so the
// resolved phone owner rides back for them too: the /sms send then carries
// customerId and the recipient's own consent policy applies — without it a
// typed-in number sends as an unverified conversational lead, whose consent
// read can miss the customer's notification_prefs entirely when the number
// is formatted differently on file (GH Codex #3844 r4 P1).
// A receipt link is account-scoped like the pay link but its text is a
// customer bearer too — the owner rides back so /sms applies the recipient's
// own consent policy, never the unverified-lead one (GH Codex #3893 r3 P1).
// Consultation resolves against ONE row (primaryId, like the
// STRICT_OWNER_KINDS above — buildConsultationLink is called with primaryId,
// never the whole account id set) but is not itself strict: when the
// operator typed a phone with no explicit customerId pick, the resolved
// owner must still ride back so the eventual /sms send carries customerId
// and applies that customer's own consent policy — without it the send
// goes out as an unverified conversational lead (pre-push Codex P1, same
// class of gap appointment/service_report/receipt were already fixed for).
const OWNER_RIDES_BACK_KINDS = [...STRICT_OWNER_KINDS, 'appointment', 'service_report', 'project_report', 'receipt', 'consultation'];

// The row a /customer-link kind targets: the operator-selected row first,
// else the account row whose phone matches the number, else the first
// sibling (sorted — the account expansion has no ORDER BY of its own).
// Returns { primaryId } or { status, error }.
// emailSend: the kind is not a text link but an email SEND to the resolved
// row's own contact (a Quick Links review ask by Email / Both) — strict
// like a prep page, whatever the kind: a number two siblings share must
// never pick the row whose inbox receives it (GH Codex #3856 r21 P1).
async function resolveLinkOwner(kind, customerIds, customerId, last10, { emailSend = false } = {}) {
  const selectedId = customerIds.find((id) => String(id).toLowerCase() === String(customerId || '').toLowerCase()) || null;
  const strictOwner = STRICT_OWNER_KINDS.includes(kind) || emailSend;
  if (selectedId && !strictOwner) return { primaryId: selectedId };
  const phoneRows = await db('customers')
    .whereNull('deleted_at')
    .whereIn('id', customerIds)
    .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .select('id');
  if (strictOwner && phoneRows.length !== 1) {
    return { status: 409, error: 'That number is on file for more than one customer on this account — send this link from that customer\'s profile instead' };
  }
  if (selectedId) return { primaryId: selectedId };
  // A number two live siblings on the account share: the owner that rides
  // back would be an arbitrary pick, and /sms would apply only that row's
  // consent — refuse, like the strict kinds, until the operator picks (GH
  // Codex #3844 r9 P1); the send seam refuses the same ambiguity.
  if (OWNER_RIDES_BACK_KINDS.includes(kind) && phoneRows.length > 1) {
    return { status: 409, error: 'That number is on file for more than one customer on this account — pick the customer from the search dropdown first' };
  }
  return { primaryId: phoneRows.map((r) => r.id).sort()[0] || [...customerIds].sort()[0] };
}

// Builder fields that ride to the composer verbatim when set. immediateOnly:
// the composer refuses to schedule or draft those kinds; /schedule-sms +
// drafts re-fence. standalone: the line is a complete greeted message,
// inserted as-is. leadId: consultation's lead-only fallback (no customer
// row yet) hands back the resolved lead so the composer's eventual send
// can route through the leads-page send route and get its audit trail
// (pre-push Codex P2) instead of going out as an unverified conversational
// text with no lead_activities row or new→contacted transition.
const LINK_RESULT_FIELDS = ['requestId', 'balance', 'estimate', 'appointment', 'prep', 'report', 'contract', 'statement', 'receipt', 'projectReport', 'expiresAt', 'immediateOnly', 'standalone', 'leadId'];

// One response shape for every /customer-link outcome — used by both the
// normal customer-resolved path and consultation's lead-only fallback below,
// so the two can never drift apart.
function customerLinkResponse(kind, channel, result, firstName, customerId) {
  return {
    kind,
    channel,
    url: stripSmsUrlScheme(result.url),
    line: stripSmsUrlScheme(result.line),
    firstName,
    ...Object.fromEntries(LINK_RESULT_FIELDS.map((field) => [field, result[field] || undefined])),
    customerId,
  };
}

// Consultation is the one /customer-link kind whose destination phone may
// belong to an unconverted lead with no customers row at all (GH Codex P1):
// resolveComposerRecipient's customer-only lookup 404s before Insert Link
// ever reaches buildConsultationLink for that lead. Tried only after the
// customer path finds nothing. A supplied leadId is NEVER trusted alone —
// it must be a well-formed id (else 400, before any query — pre-push
// Codex P2), resolve to a lead whose OWN phone is the destination number
// (else refuse outright: a leadId for a different phone must not mint a
// link the caller could not otherwise reach), and be a still-open,
// unconverted lead (leads.converted_at IS NULL and status in
// lead-statuses.js's OPEN_LEAD_STATUSES, the same canonical predicate the
// blocked-numbers route already applies to this table — pre-push Codex
// P1: a converted/closed lead is refused, never silently minted a link
// for or silently swapped for a different open lead on a fall-through).
// An id that resolves to no lead at all (stale/deleted) is treated as no
// override and falls through to the plain newest-non-deleted-OPEN-lead-by-
// phone lookup, same fallback shape as buildConsultationLink's own
// leadIdOverride. That phone-only lookup fetches up to two matches and
// refuses on ambiguity (pre-push Codex P1) rather than silently taking the
// newest — but only when no leadId was supplied at all: an explicit
// (stale) leadId still falls through to the best-effort newest match, the
// caller having already named a lead.
// Returns null (no lead either — caller keeps the original customer-not-
// found error), { status, error } (reject), or { lead }.
async function resolveConsultationLeadOnly(last10, leadId) {
  if (leadId && !UUID_RE.test(String(leadId))) {
    return { status: 400, error: 'leadId must be a valid id' };
  }
  // Shared with composer-customer-links.js's buildConsultationLink (the
  // customer-resolved path's equivalent two lookups) so the two files
  // cannot drift on what counts as a still-open lead.
  const { isOpenLeadRow, applyOpenLeadPredicate } = require('../services/lead-statuses');
  if (leadId) {
    const byId = await db('leads').where({ id: leadId }).whereNull('deleted_at').first('id', 'first_name', 'phone', 'status', 'converted_at', 'estimate_id');
    if (byId) {
      if (fullPhoneLast10(byId.phone) !== last10) {
        return { status: 404, error: 'That lead does not match the destination number' };
      }
      if (!isOpenLeadRow(byId)) {
        return { status: 404, error: 'That lead has already converted or closed — pick a different lead' };
      }
      return { lead: byId };
    }
    // A stale explicit selection (deleted or nonexistent lead) is refused,
    // never treated as permission to pick another lead on this number
    // (Codex #4709 r10 P1) — that could be a different household member.
    return { status: 404, error: 'That lead no longer exists — reopen the lead and try again' };
  }
  const matches = await applyOpenLeadPredicate(
    db('leads')
      .whereNull('deleted_at')
      .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
  )
    .orderBy('created_at', 'desc')
    .limit(2)
    .select('id', 'first_name', 'phone', 'estimate_id');
  if (matches.length > 1) {
    return { status: 409, error: 'multiple leads share this number; pick the lead' };
  }
  return matches.length ? { lead: matches[0] } : null;
}

// The lead-only response to send for consultation when the customer path
// found nothing (recipient 404), or null to fall through to that original
// error (no lead either, or a different kind). Kept as its own function so
// the route body below stays flat.
async function consultationLeadOnlyResponse(kind, last10, leadId, estimateId = null, rawPhone = null) {
  if (kind !== 'consultation' && kind !== 'estimate') return null;
  const leadOnly = await resolveConsultationLeadOnly(last10, leadId);
  if (!leadOnly) return null;
  if (leadOnly.error) return { status: leadOnly.status, body: { error: leadOnly.error } };
  const result = kind === 'estimate'
    ? (await require('../services/composer-customer-links').buildLeadEstimateLink(leadOnly.lead, last10, { estimateId, rawPhone })) || {}
    : (await require('../services/lead-consultation-link').buildLeadConsultationSmsLine(leadOnly.lead.id, leadOnly.lead.first_name)) || {};
  if (!result.url) return { status: 404, body: { error: result.reason || 'Nothing to link for this lead' } };
  // Rides back so the composer's eventual send can route through the
  // leads-page send route and pick up its audit trail (pre-push Codex P2).
  result.leadId = leadOnly.lead.id;
  return { status: 200, body: customerLinkResponse(kind, undefined, result, leadOnly.lead.first_name || '') };
}

// A /customer-link request's own fields, judged in the route's order: the kind
// (one the composer builds), a full 10-digit phone, and — for the Quick Links
// review ask only — its delivery channel (owner ruling 2026-09-03: sms | email
// | both). Returns { kind, last10, channel } or { status, error }.
function parseCustomerLinkEntityIds(body, kind) {
  const serviceId = body.serviceId ? String(body.serviceId) : null;
  if (serviceId && !(UUID_RE.test(serviceId) && UUID_RE.test(String(body.customerId || '')))) {
    return { status: 400, error: 'serviceId must be a valid visit id, sent with its customerId' };
  }
  const estimateId = body.estimateId ? String(body.estimateId) : null;
  if (estimateId && (kind !== 'estimate' || !UUID_RE.test(estimateId))) {
    return { status: 400, error: 'estimateId must be a valid estimate id, sent with kind=estimate' };
  }
  if (kind === 'estimate' && body.leadId && body.customerId) {
    return { status: 400, error: 'Cannot specify both customerId and leadId for an estimate link' };
  }
  return { serviceId, estimateId };
}

function customerLinkRequest(body, builderByKind) {
  const kind = String(body.kind || '');
  if (!(kind in builderByKind)) return { status: 400, error: `kind must be one of ${Object.keys(builderByKind).join(', ')}` };
  const last10 = fullPhoneLast10(body.phone);
  if (!last10) return { status: 400, error: 'Enter a full 10-digit phone number first' };
  const channel = kind === 'review_request' ? String(body.channel || 'sms') : undefined;
  if (channel && !REVIEW_LINK_CHANNELS.includes(channel)) {
    return {
      status: 400,
      error: ['email', 'both'].includes(channel)
        ? 'Email review requests are turned off. Send review requests by text only.'
        : 'channel must be sms',
    };
  }
  const ids = parseCustomerLinkEntityIds(body, kind);
  if (ids.error) return ids;
  return { kind, last10, channel, ...ids };
}

async function resolveRecipientOrLeadResponse(kind, body, request) {
  const { last10, serviceId, estimateId } = request;
  if (kind === 'estimate' && body.leadId) {
    const leadRes = await consultationLeadOnlyResponse(kind, last10, body.leadId, estimateId, body.phone);
    return { earlyResponse: leadRes || { status: 404, body: { error: 'Lead not found for that phone number' } } };
  }
  const recipient = await resolveComposerRecipient(body.customerId, last10, serviceId);
  if (!recipient.error) return { customerIds: recipient.customerIds };
  // Lead-only fallback only when NO customer was selected (Codex #4709
  // r14 P1): a selected customer that went stale is reported as such,
  // never silently swapped for a lead on the same phone.
  const fallback = recipient.status === 404 && !body.customerId
    ? await consultationLeadOnlyResponse(kind, last10, body.leadId, estimateId, body.phone)
    : null;
  return { earlyResponse: fallback || { status: recipient.status, body: { error: recipient.error } } };
}

async function customerLinkHandler(req, res) {
  try {
    const body = req.body || {};
    const builderByKind = composerLinkBuilders(body, { linkOnly: isTechnicianRequest(req) || body.use === 'code' });
    const request = customerLinkRequest(body, builderByKind);
    if (request.error) return res.status(request.status).json({ error: request.error });
    const { kind, last10, channel } = request;
    if (kind === 'statement') {
      const answer = await statementLinkInsert(require('../services/composer-customer-links'), last10, body.customerId);
      return res.status(answer.status).json(answer.body);
    }

    const { customerId } = body;
    const resolved = await resolveRecipientOrLeadResponse(kind, body, request);
    if (resolved.earlyResponse) return res.status(resolved.earlyResponse.status).json(resolved.earlyResponse.body);
    const { customerIds } = resolved;

    const recipientFirstName = await firstNameForPhone(last10, customerIds);
    const owner = await resolveLinkOwner(kind, customerIds, customerId, last10, { emailSend: EMAIL_SEND_CHANNELS.includes(channel) });
    if (owner.error) return res.status(owner.status).json({ error: owner.error });
    const { primaryId } = owner;

    // Email: a SEND, not a link build — nothing is inserted into the text.
    if (channel === 'email') {
      const answer = await emailReviewAskNow(primaryId);
      return res.status(answer.status).json(answer.body);
    }

    // The owner is judged on the whole account; the link is built from the technician's own customers only.
    const linkCustomerIds = await ownRouteCustomerIds(req, customerIds);
    if (!linkCustomerIds.includes(primaryId)) return res.status(404).json({ error: 'Customer not found' });
    const result = (await builderByKind[kind](linkCustomerIds, primaryId)) || {};
    // Auto Pay auto-secure: a consented saved card was enrolled instead of a
    // link being minted — a successful outcome with nothing to insert.
    if (result.autoSecured) {
      return res.json({ kind, url: null, line: '', autoSecured: true, firstName: recipientFirstName });
    }
    if (!result.url) {
      return res.status(404).json({ error: result.reason || 'Nothing to link for this customer' });
    }
    // Owner-bound kinds (and the account-scoped bearers above): the
    // resolved owner rides back so the composer can select it — the /sms
    // send then carries customerId and the link's owner policy applies
    // (GH Codex #3812 r3 P1).
    res.json(customerLinkResponse(kind, channel, result, recipientFirstName, OWNER_RIDES_BACK_KINDS.includes(kind) ? primaryId : undefined));
  } catch (err) {
    logger.error(`customer-link lookup failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}
router.post('/customer-link', technicianLinkStep((body) => String(body.kind || '')), (req, res) => customerLinkHandler(req, res));

// GET /api/admin/communications/link-library
// The Insert Link sheet's full searchable list (office review links computed
// live + stored manual/sitemap rows) — filtering happens client-side. Read
// stays at the router's tech-or-admin level: rows are public marketing URLs,
// nothing customer-scoped.
router.get('/link-library', async (req, res) => {
  try {
    const linkLibrary = require('../services/link-library');
    const referralPartnersService = require('../services/referral-partners');
    const isAdmin = req.techRole === 'admin';
    const [links, lastSyncedAt, partners, labels] = await Promise.all([
      linkLibrary.listLinks(),
      linkLibrary.sitemapLastSyncedAt(),
      referralPartnersService.listPartners({ activeOnly: !isAdmin }).catch((err) => {
        logger.warn(`referral-partners list skipped in link-library: ${err.message}`);
        return [];
      }),
      productLabelLinks({ office: isAdmin }).catch((err) => {
        logger.warn(`product labels skipped in link-library: ${err.message}`);
        return [];
      }),
    ]);
    const activePartners = partners.filter((p) => p.active);
    const featureGates = require('../config/feature-gates');
    res.json({
      links,
      labels,
      lastSyncedAt,
      // Technicians text customer links only while this is on; codes always work.
      techLinkTextsEnabled: featureGates.techQuickLinkTextsLive(),
      receiptLinksEnabled: featureGates.isEnabled('composerReceiptLinks'),
      // Codex #4709 r3 P1: the composer omits "Free consultation" while
      // GATE_LEAD_INSPECTION_LINK is dark.
      consultationLinksEnabled: featureGates.leadInspectionLinkLive(),
      referralPartners: activePartners.map(referralPartnersService.toQuickLinkRow),
      ...(isAdmin ? { allReferralPartners: partners } : {}),
      partnerNotifySmsEnabled: featureGates.partnerReferralTextsLive(),
    });
  } catch (err) {
    logger.error(`link-library list failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Referral partners CRUD (Settings ▸ Link Library) & gated zero-PII partner heads-up SMS.
const parsePartnerId = (raw) => (/^\d+$/.test(String(raw || '')) ? Number(raw) : null);
const runPartnerRoute = (label, fn) => async (req, res) => {
  try { await fn(req, res, require('../services/referral-partners')); } catch (err) {
    logger.error(`referral-partners ${label} failed (${err?.code || err?.name || 'Error'})`);
    res.status(500).json({ error: 'Referral partner request failed' });
  }
};

router.get('/referral-partners', requireAdmin, runPartnerRoute('list', async (_req, res, svc) => {
  const partners = await svc.listPartners({ activeOnly: false });
  res.json({ partners, partnerNotifySmsEnabled: require('../config/feature-gates').partnerReferralTextsLive() });
}));

router.post('/referral-partners', requireAdmin, runPartnerRoute('create', async (req, res, svc) => {
  const result = await svc.createPartner(req.body || {});
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.status(201).json({ partner: result.partner });
}));

router.patch('/referral-partners/:id', requireAdmin, runPartnerRoute('update', async (req, res, svc) => {
  const id = parsePartnerId(req.params.id);
  if (!id) return res.status(400).json({ error: 'invalid id' });
  const result = await svc.updatePartner(id, req.body || {});
  if (result.error) return res.status(result.status || 400).json({ error: result.error, code: result.code });
  res.json({ partner: result.partner });
}));

router.delete('/referral-partners/:id', requireAdmin, runPartnerRoute('delete', async (req, res, svc) => {
  const id = parsePartnerId(req.params.id);
  if (!id) return res.status(400).json({ error: 'invalid id' });
  const result = await svc.deletePartner(id);
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  res.json({ ok: true });
}));

router.post('/referral-partners/:id/notify', requireAdmin, runPartnerRoute('notify', async (req, res, svc) => {
  const id = parsePartnerId(req.params.id);
  if (!id) return res.status(400).json({ error: 'invalid id' });
  const result = await svc.sendPartnerHeadsUp({
    partnerId: id,
    idempotencyKey: req.body?.idempotencyKey ?? req.body?.idempotency_key ?? '',
    adminUserId: req.technicianId || null,
  });
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error, code: result.code });
  res.json(result);
}));

// POST /api/admin/communications/link-library  { name, url, category?, clause?, keywords? }
// Settings ▸ Link Library — add a hand-managed row.
router.post('/link-library', requireAdmin, async (req, res) => {
  try {
    const linkLibrary = require('../services/link-library');
    const { id, error } = await linkLibrary.createManualLink(req.body || {});
    if (error) return res.status(400).json({ error });
    res.json({ id });
  } catch (err) {
    logger.error(`link-library create failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/communications/link-library/:id — manual rows only;
// synced rows follow their source (sitemap / office config).
router.delete('/link-library/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'invalid id' });
    const linkLibrary = require('../services/link-library');
    const result = await linkLibrary.deleteManualLink(id);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    res.json({ ok: true });
  } catch (err) {
    logger.error(`link-library delete failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/communications/link-library/sync — Settings "Sync now":
// re-pull the marketing site's sitemap on demand (the daily job in
// services/scheduler.js does the same on schedule). { force: true } accepts
// an over-cap shrinkage for THIS run — the admin-confirmed recovery path
// after a genuine site restructure; the nightly job never forces.
router.post('/link-library/sync', requireAdmin, async (req, res) => {
  try {
    const linkLibrary = require('../services/link-library');
    const force = req.body?.force === true;
    // Same advisory lock as the 2:50 AM job — an unlocked second execution
    // path (two "Sync now" clicks, or a manual run overlapping the cron)
    // reads the same snapshot and races inserts into the unique url index.
    const { runExclusive } = require('../utils/cron-lock');
    const result = await runExclusive(
      'link-library-sitemap-sync',
      () => linkLibrary.syncSitemapLinks({ force }),
      { recordHealth: false },
    );
    if (result?.skipped) {
      const skip = cronLockSkipResponse(
        result,
        'System is busy right now — try again in a moment',
        'A sitemap sync is already running — try again in a moment',
      );
      return res.status(skip.status).json({ error: skip.error });
    }
    res.json(result);
  } catch (err) {
    logger.error(`link-library sync failed: ${err.message}`);
    if (err.shrinkage) {
      // Recoverable: the client offers a confirmed force re-run.
      return res.status(409).json({ error: `Sitemap sync refused — ${err.message}`, shrinkage: true });
    }
    res.status(502).json({ error: `Sitemap sync failed — ${err.message}` });
  }
});

function csvEscape(value) {
  if (value == null) return '';
  const raw = typeof value === 'object' ? JSON.stringify(value) : String(value);
  const s = /^[\t\r\n ]*[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function rowsToCsv(rows, columns) {
  return [
    columns.join(','),
    ...rows.map((row) => columns.map((col) => csvEscape(row[col])).join(',')),
  ].join('\n');
}

const SMS_REWRITE_MAX_INPUT = 2000;

function compactPromptText(value, max = 500) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}

function cleanSmsRewriteOutput(value) {
  return String(value || '')
    .trim()
    .replace(/^(rewritten sms|rewritten message|sms|draft|message|waves pest control|waves)\s*:\s*/i, '')
    .replace(/^[\s"'`]+|[\s"'`]+$/g, '')
    .trim();
}

function normalizeRewriteRecentMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && typeof m.body === 'string' && m.body.trim())
    .slice(-8)
    .map((m) => ({
      direction: m.direction === 'inbound' ? 'Customer' : 'Waves',
      body: compactPromptText(m.body, 260),
    }));
}

function fullPhoneLast10(value) {
  const digits = phoneDigits(value);
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  return '';
}

function rewriteCustomerSummary(customer) {
  if (!customer) return '';
  const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim();
  const parts = [
    name && `name: ${name}`,
    customer.city && `city: ${customer.city}`,
    customer.waveguard_tier && `tier: ${customer.waveguard_tier}`,
  ].filter(Boolean);
  return parts.length ? `Customer context: ${parts.join(', ')}` : '';
}

function buildSmsRewritePrompt({ body, customer, lastInboundMessage, recentMessages }) {
  const recent = normalizeRewriteRecentMessages(recentMessages);
  const recentContext = recent.length
    ? `Recent thread:\n${recent.map((m) => `${m.direction}: ${m.body}`).join('\n')}`
    : '';
  const lastInbound = compactPromptText(lastInboundMessage, 500);
  const customerSummary = rewriteCustomerSummary(customer);

  return `Rewrite the SMS draft below for Waves Pest Control.

Goals:
- Make it more professional, polished, and easy to understand.
- Correct spelling, grammar, capitalization, and punctuation.
- Keep the Waves style: warm, neighborly, genuine, plain-spoken, and solution-oriented.
- Keep it concise for SMS. Do not make it longer unless clarity requires it.

The draft may be raw speech-to-text. Clean it up:
- Remove filler words ("um", "uh", "er", and verbal-tic "like" / "you know") and accidental repeats.
- Apply spoken self-corrections, keeping only the final version (e.g. "Tuesday, no wait Wednesday" -> "Wednesday").
- Fix run-on sentences. Keep existing paragraph breaks, and put a blank line at a clear topic shift in a longer message.
- If a name is a clear mishearing of the customer's name below, use the spelling below. Never add a name that is not in the draft.

Rules:
- Preserve the operator's exact meaning, facts, dates, prices, names, addresses, links, phone numbers, promises, and instructions.
- Keep every number, clock time, gate code, and negation ("not", "no", "never") exact, apart from a spoken self-correction. Keep an amount spelled out in words exactly as written.
- Do not invent details, offers, discounts, arrival windows, guarantees, diagnoses, or commitments.
- Do not add emojis, hashtags, markdown, labels, greetings that were not implied, or a sign-off unless the draft already has one.
- If the draft includes STOP/opt-out, payment, legal, safety, or scheduling language, keep that meaning intact.
- Use plain ASCII punctuation: straight quotes, and no em dashes.
- Return only the rewritten SMS body.

${customerSummary}
${lastInbound ? `Customer's latest inbound message: ${lastInbound}` : ''}
${recentContext}

Draft:
${body}`;
}

// With no customer to go by, a technician may rewrite only for the on-site contact of a visit in their scope.
async function technicianMayNotRewrite(req) {
  if (!ownRouteOnly(req)) return false;
  const contact = await require('../services/tech-line-texts').visitTarget(req, req.body?.onSiteVisitId, 'onsite');
  return Boolean(contact.error);
}

// POST /api/admin/communications/rewrite-sms — polish an operator-written SMS
// into Waves' customer-facing tone without changing facts or commitments.
router.post('/rewrite-sms', async (req, res) => {
  try {
    const cleanBody = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (!cleanBody) return res.status(400).json({ error: 'body required' });
    if (cleanBody.length > SMS_REWRITE_MAX_INPUT) {
      return res.status(400).json({ error: `body must be ${SMS_REWRITE_MAX_INPUT} characters or fewer` });
    }

    let customer = null;
    const customerId = req.body?.customerId;
    if (customerId) {
      const requestedPhoneLast10 = fullPhoneLast10(req.body?.customerPhone);
      if (!requestedPhoneLast10) {
        return res.status(400).json({ error: 'customerPhone required with customerId' });
      }
      customer = await db('customers')
        .where({ id: customerId })
        .whereNull('deleted_at')
        .first('id', 'first_name', 'last_name', 'city', 'waveguard_tier', 'phone')
        .catch((err) => {
          logger.warn(`[sms-rewrite] customer lookup by id failed: ${err.message}`);
          return null;
        });
      if (!customer) return res.status(404).json({ error: 'customerId not found' });
      if (!(await technicianCustomerGuard(req, res, customer.id))) return undefined;
      const customerPhoneLast10 = fullPhoneLast10(customer.phone);
      if (!customerPhoneLast10 || customerPhoneLast10 !== requestedPhoneLast10) {
        return res.status(400).json({ error: 'customerPhone must match the selected customer phone' });
      }
    } else if (req.body?.customerPhone) {
      const last10 = fullPhoneLast10(req.body.customerPhone);
      if (last10) {
        const matches = await db('customers')
          .whereNull('deleted_at')
          .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
          .orderBy('updated_at', 'desc')
          .limit(2)
          .select('id', 'first_name', 'last_name', 'city', 'waveguard_tier')
          .catch((err) => {
            logger.warn(`[sms-rewrite] customer lookup by phone failed: ${err.message}`);
            return [];
          });
        if (matches.length === 1) {
          customer = matches[0];
          // Same scope as the customerId branch: a technician gets no context
          // for a customer off their route (pre-push Codex P1).
          if (!(await technicianCustomerGuard(req, res, customer.id))) return undefined;
        } else if (matches.length > 1) {
          logger.warn(`[sms-rewrite] ${matches.length} customers matched ${maskPhone(req.body.customerPhone)}; skipping customer context`);
        }
      }
    }

    // A technician rewrites only for a customer resolved and authorized
    // above (one of their route's): no customer, an unmatched or ambiguous
    // phone means no paid model call. Admins keep the context-free path
    // (codex #5568 r13 P1). The on-site contact of a visit in their scope
    // counts too: no customer goes into the prompt.
    if (!customer && await technicianMayNotRewrite(req)) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const rewritePrompt = buildSmsRewritePrompt({
      body: cleanBody,
      customer,
      lastInboundMessage: req.body?.lastInboundMessage,
      recentMessages: req.body?.recentMessages,
    });

    // Tone rewrite: the dedicated smsToneRewrite registry route (Claude Sonnet
    // via MODEL_SMS_SONNET — the same model/override the save-the-sale draft
    // lane and its canary monitor share), with OpenAI Terra as the
    // cross-provider backup. Dispatching MODEL_VOICE here instead would
    // silently detach rewrites from the SMS override/canary contract whenever
    // the two env vars diverge. Blank output is rejected so a content-filtered
    // success still reaches the other provider.
    const routed = await require('../services/llm/call').dispatchWithFallback(
      { name: 'smsToneRewrite', primary: MODELS.ROUTES.smsToneRewrite, fallback: MODELS.TEXT_POLICIES.customerCopy.fallback },
      { laneId: 'sms_tone', text: rewritePrompt, jsonMode: false, maxTokens: 500 },
      { validate: (result) => (String(result.text || '').trim() ? null : 'empty_response') },
    );
    const rewriteText = routed.ok ? routed.text : '';

    const rewritten = cleanSmsRewriteOutput(rewriteText);
    if (!rewritten) return res.status(502).json({ error: 'rewrite returned empty message' });
    res.json({ body: rewritten });
  } catch (err) {
    logger.error(`SMS rewrite failed: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/communications/schedule-sms — schedule SMS for later.
// The /5min scheduled-sms cron in server/services/scheduler.js picks up rows
// where status='scheduled' AND scheduled_for <= now() and dispatches them
// through sendCustomerMessage (same path as the immediate /sms route).
// The queue itself (every guard, the transaction and the row) lives in services/scheduled-sms-queue.js: this
// route and the Intelligence Bar's schedule_sms card both call it. The route-local helpers it needs for the
// Agent Review draft claim, the applicant reply context and the single-customer phone fallback are handed in.
router.post('/schedule-sms', async (req, res, next) => {
  try {
    // Office only, refused before anything is read (the shared writer refuses a non-admin first as well).
    if (req.techRole !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    const { status, body } = await scheduleCustomerSms(req.body || {}, { techRole: req.techRole, technicianId: req.technicianId }, {
      verifyAgentDecisionForSend, recruitingReplyContext, findSingleCustomerForPhone,
    });
    res.status(status).json(body);
  } catch (err) { next(err); }
});

// GET /api/admin/communications/scheduled — list scheduled messages (admin-only)
router.get('/scheduled', requireAdmin, async (req, res, next) => {
  try {
    // Queued recruiting texts carry the bearer interview link — owner-only
    // (utils/recruiting-thread-scope.js), same as every other reader.
    // Held payer texts (GATE_PAYER_INVOICE_SMS) preview a payer's and customer's names and street: office only too.
    const scheduled = await db('sms_log')
      .where({ status: 'scheduled' })
      .modify((q) => hideRecruitingThreadsFromNonAdmin(q, req, 'sms_log.message_type'))
      .modify((q) => hidePayerHoldsFromNonAdmin(q, req, 'sms_log.message_type'))
      .leftJoin('customers', 'sms_log.customer_id', 'customers.id')
      .select('sms_log.*', 'customers.first_name', 'customers.last_name')
      .orderBy('scheduled_for', 'asc');

    res.json({
      messages: scheduled.map(m => ({
        id: m.id, to: m.to_phone, from: m.from_phone, body: m.message_body,
        customerName: m.first_name ? `${m.first_name} ${m.last_name || ''}`.trim() : null,
        scheduledFor: m.scheduled_for, createdAt: m.created_at,
      })),
    });
  } catch (err) { next(err); }
});

// The recruiting row a composer send answers (replyToMessageId), verified
// server-side: the row must exist, carry a recruiting type, and belong to
// the phone being texted — a stale context from an earlier reply target is
// ignored. Returns { applicationId, ourEndpointId } or null.
async function recruitingReplyContext(messageId, to) {
  if (!messageId || typeof messageId !== 'string') return null;
  const row = await db('messages')
    .leftJoin('conversations', 'messages.conversation_id', 'conversations.id')
    .leftJoin('customers', 'conversations.customer_id', 'customers.id')
    .leftJoin('job_applications', function joinApp() {
      this.on(db.raw("job_applications.id::text = messages.metadata->>'job_application_id'"));
    })
    .where('messages.id', messageId)
    .first(
      'messages.message_type',
      'messages.metadata',
      'conversations.contact_phone',
      'customers.phone as customer_phone',
      db.raw("job_applications.contact_snapshot->>'phone' as application_phone"),
      'conversations.our_endpoint_id',
    );
  if (!row || !isRecruitingMessageType(row.message_type)) return null;
  const normalizedTo = normalizePhone(to);
  const rowPhone = normalizePhone(row.contact_phone || row.customer_phone);
  if (!normalizedTo || !rowPhone || rowPhone !== normalizedTo) return null;
  // When contact_phone is null (customer-linked thread) or an application snapshot
  // phone exists, verify the application's actual delivery phone matches `to` so
  // sendOwnerReply can never deliver to a different phone after a profile edit.
  // Return a conflict instead of null so callers refuse with 409 rather than
  // falling through to the customer SMS pipeline when a customerId is present.
  const appPhone = normalizePhone(row.application_phone);
  if ((appPhone && appPhone !== normalizedTo) || (!row.contact_phone && !appPhone)) {
    return {
      conflict: true,
      error: "This applicant's phone number changed — refresh the thread or reply from the recruiting queue.",
    };
  }
  const meta = parseJson(row.metadata, {});
  return { applicationId: meta.job_application_id || null, ourEndpointId: row.our_endpoint_id || null };
}

// DELETE /api/admin/communications/scheduled/:id — cancel scheduled message
//
// The actual cancel (thread lock, review-ask-reservation-in-place special
// case, recruiting comms_history reconciliation, agent_decision re-park/
// reopen) is extracted into scheduled-sms-cancel.js's cancelScheduledSmsRow
// — the single writer this route AND the Intelligence Bar's
// cancel_queued_message tool both call, so neither can reintroduce a bare
// status flip that strands one of those obligations (Codex round 1 on
// #5224, P1). This handler only translates that shared result back to the
// exact responses it always gave.
//
// `refuseWorkflowOwned: true` (found during a #5224 pre-push audit): a row an
// automated workflow owns (any metadata.entry_point other than recruiting,
// replay_purpose, or a bundled review request) is refused with 409 rather
// than silently deleted — deleting it here never runs that workflow's own
// cleanup and would strand its state, exactly like the Intelligence Bar's
// cancel_queued_message already refuses to. Recruiting texts and
// Agent-Review-linked rows are unaffected (the writer reconciles both).
router.delete('/scheduled/:id', requireAdmin, async (req, res, next) => {
  try {
    const result = await cancelScheduledSmsRow({
      id: req.params.id, techRole: req.techRole, technicianId: req.technicianId, refuseWorkflowOwned: true,
    });
    if (result.outcome === 'forbidden') return res.status(403).json({ error: 'Admin access required' });
    if (result.outcome === 'workflow_owned') {
      const label = String(result.workflow || '').replace(/_/g, ' ').trim();
      return res.status(409).json({
        error: `This text is queued by an automated workflow${label ? ` (${label})` : ''} and can't be deleted from the inbox. It will send or resolve on its own as that workflow finishes.`,
      });
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});

/* ── Blocked numbers (PR 4 inbox/block UX) ──
 * These are thin wrappers over the PR-1 `blocked_numbers` schema — the voice
 * rejection path reads from the same table, and admin-call-recordings.js owns
 * the call-disposition-as-spam flow. Surfaced here so the SMS inbox can block
 * without routing through the calls tab. */

// Block list role rule (updated owner 2026-11-29): admins read the full
// company list (with reason); technicians only see blocked numbers that match
// a customer on their own route (without admin reason), never unrelated
// company-wide spam/office numbers. Only an admin may block or unblock.
// GET /api/admin/communications/blocked-numbers — list + set for client-side filter
router.get('/blocked-numbers', async (req, res, next) => {
  try {
    let query = db('blocked_numbers');
    if (ownRouteOnly(req)) {
      const scopedCustomers = technicianCustomerIdsSubquery(req, db);
      query = query
        .whereRaw("length(regexp_replace(COALESCE(blocked_numbers.number, ''), '[^0-9]', '', 'g')) >= 10")
        .where(function scopeBlockedToTechRoute() {
          this.whereExists(function matchCustomerPhone() {
            this.select(1)
              .from('customers')
              .whereIn('customers.id', scopedCustomers)
              .whereRaw("length(regexp_replace(COALESCE(customers.phone, ''), '[^0-9]', '', 'g')) >= 10")
              .whereRaw("RIGHT(regexp_replace(COALESCE(customers.phone, ''), '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(blocked_numbers.number, ''), '[^0-9]', '', 'g'), 10)");
          }).orWhereExists(function matchConversationPhone() {
            this.select(1)
              .from('conversations')
              .whereIn('conversations.customer_id', scopedCustomers)
              .whereRaw("length(regexp_replace(COALESCE(conversations.contact_phone, ''), '[^0-9]', '', 'g')) >= 10")
              .whereRaw("RIGHT(regexp_replace(COALESCE(conversations.contact_phone, ''), '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(blocked_numbers.number, ''), '[^0-9]', '', 'g'), 10)");
          });
        });
    }
    const rows = await query.orderBy('blocked_at', 'desc');
    res.json({
      numbers: rows.map(r => ({
        number: r.number,
        blockType: r.block_type,
        // A technician learns that a route-scoped number is blocked, not why:
        // the reason an admin typed is office-only.
        ...(req.techRole === 'admin' ? { reason: r.reason } : {}),
        autoBlocked: !!r.auto_blocked,
        blockedAt: r.blocked_at,
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/admin/communications/blocked-numbers — add a number
// Body: { number, blockType?, reason? }
// The inbox "Mark spam" action posts here for an unknown-sender thread.
// The number is stored as E.164 because the spam-block middleware matches
// the Twilio From value exactly; a thread's contactPhone may carry local
// formatting. A number that resolves to a live customer (main phone or a
// service-contact slot) is refused, mirroring the call-disposition guard —
// blocking it would silently drop that customer's texts.
router.post('/blocked-numbers', requireAdmin, async (req, res, next) => {
  try {
    const { blockType, reason } = req.body;
    const number = normalizePhone(req.body.number);
    if (!phoneMatchDigits(req.body.number).length) return res.status(400).json({ error: 'valid number required' });

    const owner = await findKnownCallerCustomer(db, number);
    if (owner) {
      return res.status(409).json({
        error: 'This number belongs to an existing customer and cannot be blocked. Archive or edit the customer record instead.',
        code: 'CUSTOMER_NUMBER',
        customer_id: owner.id,
        customer_name: [owner.first_name, owner.last_name].filter(Boolean).join(' ') || null,
      });
    }
    // An OPEN lead (a quote requester who has not converted) has no
    // customer row yet, so its thread looks unknown in the inbox; blocking
    // it would silently drop the prospect's next text and call (codex
    // #4213 P1).
    const { OPEN_LEAD_STATUSES } = require('../services/lead-statuses');
    // No catch: a failing safety check must refuse the block, not allow it.
    const openLead = await db('leads')
      .whereIn('status', OPEN_LEAD_STATUSES)
      .whereNull('converted_at')
      .whereNull('deleted_at')
      .whereIn(db.raw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g')"), phoneMatchDigits(number))
      .first('id', 'first_name', 'last_name');
    if (openLead) {
      return res.status(409).json({
        error: 'This number belongs to an open lead and cannot be blocked. Close or convert the lead first.',
        code: 'LEAD_NUMBER',
        lead_id: openLead.id,
      });
    }

    const outcome = await require('../middleware/spam-block').upsertHardBlockNumber({
      number,
      blockType: blockType || 'hard_block',
      blockedBy: req.technicianId,
      reason: reason || null,
    });
    res.json({ success: true, ...(outcome.alreadyBlocked ? { alreadyBlocked: true } : {}), ...(outcome.upgraded ? { upgraded: true } : {}) });
  } catch (err) { next(err); }
});

// DELETE /api/admin/communications/blocked-numbers/:number — unblock
router.delete('/blocked-numbers/:number', requireAdmin, async (req, res, next) => {
  try {
    await db('blocked_numbers').where({ number: req.params.number }).del();
    res.json({ success: true });
  } catch (err) { next(err); }
});

/* ── Spam tag (owner 2026-11-02) ──
 * "Mark spam" TAGS a sender instead of blocking it: its texts stay in the
 * inbox, marked read with a Spam tag and no alert (services/sms-spam-tag.js).
 * Calls are not blocked. Admin-only, like the block routes. */

// POST /api/admin/communications/spam-senders — Body: { number, reason? }
router.post('/spam-senders', requireAdmin, async (req, res, next) => {
  try {
    const spamTag = require('../services/sms-spam-tag');
    const result = await spamTag.tagSpamSender({
      number: req.body?.number,
      adminUserId: req.technicianId,
      reason: req.body?.reason,
      source: 'inbox',
    });
    res.json({ success: true, alreadyTagged: result.alreadyTagged, readFailed: result.readFailed });
  } catch (err) {
    if (err.code === 'INVALID_NUMBER') return res.status(400).json({ error: err.message });
    if (err.code === 'CUSTOMER_NUMBER' || err.code === 'LEAD_NUMBER') {
      return res.status(409).json({ error: err.message, code: err.code, ...err.details });
    }
    next(err);
  }
});

// DELETE /api/admin/communications/spam-senders/:number — "Not spam"
router.delete('/spam-senders/:number', requireAdmin, async (req, res, next) => {
  try {
    const spamTag = require('../services/sms-spam-tag');
    const result = await spamTag.untagSpamSender({ number: req.params.number, adminUserId: req.technicianId });
    res.json({ success: true, removed: result.removed });
  } catch (err) {
    if (err.code === 'INVALID_NUMBER') return res.status(400).json({ error: err.message });
    next(err);
  }
});

// POST /api/admin/communications/household-link — admin-only 1-tap Link / Confirm / Unlink
// for household SMS contacts ($0/mo, owner 2026-12-14). Never mutates conversations.customer_id,
// service_contacts_consent_at, or login_attested_phone_keys.
router.post('/household-link', requireAdmin, (req, res, next) => (
  require('../services/sms-household-link-admin').handleHouseholdLinkRoute(db, req, res).catch(next)
));

// GET /api/admin/communications/compliance-export
// Query: customerId?, phone?, days?, format=json|csv
router.get('/compliance-export', requireAdmin, async (req, res, next) => {
  try {
    const days = Math.min(Math.max(parsePositiveInt(req.query.days) || 90, 1), 730);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const format = String(req.query.format || 'json').toLowerCase();
    const normalizedPhone = normalizeCompliancePhone(req.query.phone || '');

    let auditQuery = db('messaging_audit_log')
      .where({ channel: 'sms' })
      .where('created_at', '>=', since)
      .orderBy('created_at', 'desc')
      .limit(2000);

    if (req.query.customerId) auditQuery = auditQuery.where({ customer_id: req.query.customerId });
    if (normalizedPhone) auditQuery = auditQuery.where({ to_hash: phoneHash(normalizedPhone) });
    // Applicant sends are owner-only (body_preview holds the whole invite,
    // bearer interview link included) — same boundary as /log, see
    // utils/recruiting-thread-scope.js.
    if (req.techRole !== 'admin') auditQuery = auditQuery.whereNot({ audience: 'applicant' });

    const auditRows = await auditQuery.select(
      'id',
      'created_at',
      'customer_id',
      'to_last4',
      'audience',
      'purpose',
      'entry_point',
      'identity_trust_level',
      'body_preview',
      'segment_count',
      'encoding',
      'consent_status',
      'consent_source',
      'consent_campaign',
      'validators_passed',
      'validators_failed',
      'blocked_code',
      'blocked_reason',
      'provider',
      'provider_message_id',
      'sent_at',
      'provider_error',
      'metadata'
    );

    let suppressionRows = [];
    if (normalizedPhone) {
      suppressionRows = await db('messaging_suppression')
        .where({ phone: normalizedPhone })
        .orderBy('created_at', 'desc')
        .limit(50)
        .catch((err) => {
          if (/does not exist|messaging_suppression/i.test(err.message)) return [];
          throw err;
        });
    }

    let contactChecks = [];
    if (normalizedPhone) {
      contactChecks = await db('sms_contact_compliance_checks')
        .where({ phone_hash: phoneHash(normalizedPhone) })
        .orderBy('checked_at', 'desc')
        .limit(50)
        .catch((err) => {
          if (/does not exist|sms_contact_compliance_checks/i.test(err.message)) return [];
          throw err;
        });
    }

    if (format === 'csv') {
      const columns = [
        'id', 'created_at', 'customer_id', 'to_last4', 'audience', 'purpose',
        'entry_point', 'identity_trust_level', 'body_preview', 'segment_count',
        'encoding', 'consent_status', 'consent_source', 'consent_campaign',
        'validators_passed', 'validators_failed', 'blocked_code', 'blocked_reason',
        'provider', 'provider_message_id', 'sent_at', 'provider_error', 'metadata',
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="waves-sms-compliance-${Date.now()}.csv"`);
      return res.send(rowsToCsv(auditRows, columns));
    }

    res.json({
      days,
      customerId: req.query.customerId || null,
      phoneLast4: normalizedPhone ? normalizedPhone.replace(/\D/g, '').slice(-4) : null,
      audit: auditRows,
      suppression: suppressionRows.map((row) => ({
        phoneLast4: String(row.phone || '').replace(/\D/g, '').slice(-4),
        reason: row.reason,
        active: !!row.active,
        source: row.source,
        capturedBody: row.captured_body,
        createdAt: row.created_at,
        clearedAt: row.cleared_at,
      })),
      contactChecks: contactChecks.map((row) => ({
        phoneLast4: row.phone_last4,
        source: row.source,
        lineType: row.line_type,
        carrier: row.carrier,
        dncListed: row.dnc_listed,
        reassignedRisk: row.reassigned_risk,
        checkedAt: row.checked_at,
      })),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/communications/template-performance?days=30
router.get('/template-performance', requireAdmin, async (req, res, next) => {
  try {
    const days = Math.min(Math.max(parsePositiveInt(req.query.days) || 30, 1), 365);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    // The exact rendered row (metadata.templateKey) when the sender recorded
    // it; otherwise the message-type alias the older rows carry.
    const rows = await db('messaging_audit_log')
      .where({ channel: 'sms' })
      .where('created_at', '>=', since)
      .select(db.raw("COALESCE(metadata->>'templateKey', metadata->>'original_message_type', purpose, 'unknown') as template_key"))
      .select(db.raw("COALESCE(metadata->>'sms_variant_key', '') as variant_key"))
      .count('* as attempts')
      .sum({ segments: 'segment_count' })
      .select(db.raw("SUM(CASE WHEN sent_at IS NOT NULL THEN 1 ELSE 0 END) as sent"))
      .select(db.raw("SUM(CASE WHEN blocked_code IS NOT NULL THEN 1 ELSE 0 END) as blocked"))
      .select(db.raw("SUM(CASE WHEN provider_error IS NOT NULL THEN 1 ELSE 0 END) as provider_failures"))
      .groupByRaw("COALESCE(metadata->>'templateKey', metadata->>'original_message_type', purpose, 'unknown'), COALESCE(metadata->>'sms_variant_key', '')")
      .orderBy('attempts', 'desc');

    res.json({
      days,
      templates: rows.map((row) => {
        const attempts = Number(row.attempts || 0);
        const sent = Number(row.sent || 0);
        const blocked = Number(row.blocked || 0);
        const providerFailures = Number(row.provider_failures || 0);
        return {
          templateKey: row.template_key,
          variantKey: row.variant_key || null,
          attempts,
          sent,
          blocked,
          providerFailures,
          segments: Number(row.segments || 0),
          sendRate: attempts ? sent / attempts : 0,
          blockRate: attempts ? blocked / attempts : 0,
        };
      }),
    });
  } catch (err) { next(err); }
});

// POST /api/admin/communications/contact-compliance-checks
// Manual/provider-import scaffold for DNC/RND/line-type results.
router.post('/contact-compliance-checks', requireAdmin, async (req, res, next) => {
  try {
    const normalized = normalizeCompliancePhone(req.body?.phone);
    if (!normalized) return res.status(400).json({ error: 'valid phone required' });
    const digits = normalized.replace(/\D/g, '');
    const [row] = await db('sms_contact_compliance_checks')
      .insert({
        phone_hash: phoneHash(normalized),
        phone_last4: digits.slice(-4),
        source: String(req.body.source || 'manual').slice(0, 40),
        line_type: req.body.lineType || req.body.line_type || null,
        carrier: req.body.carrier || null,
        dnc_listed: req.body.dncListed ?? req.body.dnc_listed ?? null,
        reassigned_risk: req.body.reassignedRisk ?? req.body.reassigned_risk ?? null,
        consent_checked_at: req.body.consentCheckedAt || req.body.consent_checked_at || null,
        raw_result: req.body.rawResult || req.body.raw_result || {},
      })
      .returning(['id', 'checked_at']);
    res.status(201).json({ success: true, id: row?.id, checkedAt: row?.checked_at });
  } catch (err) { next(err); }
});

// GET /api/admin/communications/collections-voice-status — kill-switch
// dashboard read for the collections outbound-voice lane (PR B). Read-only:
// gate states, case counts by state, and the last few call outcomes off the
// collections contact ledger (masked; no PII beyond what the admin bell
// already shows). Safe with the lane dark — every count is simply zero.
router.get('/collections-voice-status', requireAdmin, async (req, res, next) => {
    let queryFailed = null;
  try {
    const { isVoiceLatePaymentEnabled, isPayLinkEnabled, isAutoDialEnabled } = require('../services/collections/outbound-voice/gates');
    const { retentionDays } = require('../services/collections/outbound-voice/retention');

    const caseRows = await db('collection_cases')
      .select('current_state')
      .count('* as count')
      .groupBy('current_state')
      .catch((err) => { queryFailed = err.message; return []; });
    const caseCounts = {};
    for (const row of caseRows) caseCounts[row.current_state] = parseInt(row.count, 10);

    const recent = await db('collections_contact_ledger')
      .where({ channel: 'voice', source: 'collections_voice' })
      .orderBy('occurred_at', 'desc')
      .limit(10)
      .select('id', 'customer_id', 'occurred_at', 'metadata')
      .catch((err) => { queryFailed = err.message; return []; });
    const lastOutcomes = recent.map((r) => {
      const meta = typeof r.metadata === 'string'
        ? (() => { try { return JSON.parse(r.metadata); } catch { return {}; } })()
        : (r.metadata || {});
      return {
        occurredAt: r.occurred_at,
        customerId: r.customer_id,
        outcome: meta.outcome || 'dialed',
        liveConversation: Boolean(meta.live_conversation),
        voicemailLeft: Boolean(meta.voicemail_left),
        payLinkSent: Boolean(meta.pay_link_sent),
        sendFailed: Boolean(meta.send_failed),
      };
    });

    if (queryFailed) {
      // A dashboard read failure must SURFACE (gh prb-r8), never render as
      // an empty-but-healthy lane.
      return res.status(503).json({ error: 'collections_status_unavailable', detail: queryFailed });
    }
    res.json({
      gates: {
        GATE_VOICE_LATE_PAYMENT: isVoiceLatePaymentEnabled(),
        GATE_VOICE_LATE_PAYMENT_PAYLINK: isPayLinkEnabled(),
        GATE_COLLECTIONS_POLICY: process.env.GATE_COLLECTIONS_POLICY === 'true',
        GATE_COLLECTIONS_SHADOW: process.env.GATE_COLLECTIONS_SHADOW === 'true',
        // Effective state (codex gh-r1 P2): an armed auto-dial and a
        // disabled sweep must never look identical on the kill-switch view.
        GATE_VOICE_LATE_PAYMENT_AUTODIAL: isAutoDialEnabled(),
      },
      retentionDays: retentionDays(),
      caseCounts,
      lastOutcomes,
    });
  } catch (err) { next(err); }
});

// POST /api/admin/communications/collections-cases/:id/dial — the SUPERVISED
// single-dial lever (PR C): the shakedown tool and the standing manual
// escape hatch. Admin-only (requireAdmin — this places a phone call), and
// refuses entirely while the master gate is dark. Promotes a 'shadow' or
// 'proposed' case to 'approved' (guarded on state + case_version; a
// concurrent move loses cleanly) stamped with the acting admin, then hands
// it to originateCollectionCall — which re-runs the FULL contact policy at
// dial time and fails closed on every leg. This endpoint makes no
// eligibility judgment of its own; the policy engine is the boundary.
router.post('/collections-cases/:id/dial', requireAdmin, async (req, res, next) => {
  try {
    const { isVoiceLatePaymentEnabled } = require('../services/collections/outbound-voice/gates');
    if (!isVoiceLatePaymentEnabled()) {
      return res.status(409).json({ error: 'lane_dark', detail: 'GATE_VOICE_LATE_PAYMENT is off' });
    }
    // UUID guard (codex gh-r2): a malformed id would make Postgres throw a
    // 22P02 cast error and turn a bad identifier into a 500.
    if (!UUID_RE.test(String(req.params.id || ''))) {
      return res.status(400).json({ error: 'invalid_case_id' });
    }
    const caseRow = await db('collection_cases')
      .where({ id: req.params.id })
      .first('id', 'customer_id', 'current_state', 'case_version', 'idempotency_key', 'hold_reason');
    if (!caseRow) return res.status(404).json({ error: 'case_not_found' });

    const actor = `admin:${req.technician?.email || req.technicianId || 'unknown'}`;
    let promotedByUs = false;
    if (caseRow.current_state === 'shadow' || caseRow.current_state === 'proposed') {
      const now = new Date();
      // Under the customer case lock (codex gh-r5): promotion is a
      // customer-level decision — the shadow sweep's rotation and the
      // auto-dial promote take the same lock, and another live/held case
      // for this customer refuses (two pipelines / dispute-hold bypass).
      const { withCaseLock } = require('../services/collections/case-lock');
      const promoted = await withCaseLock(caseRow.customer_id, async (trx) => {
        // Owner re-read IN the lock (codex gh-r8): a merge committed since
        // our read may have repointed the row — locking the stale owner
        // would govern the wrong customer. Update fences customer_id too.
        const current = await trx('collection_cases')
          .where({ id: caseRow.id })
          .first('customer_id');
        if (!current || String(current.customer_id) !== String(caseRow.customer_id)) return false;
        // Live states only for the SUPERVISED path: the admin endpoint IS
        // the release mechanism for supervised parks, so a parked sibling
        // must not block a human's deliberate retry — only genuinely live
        // pipeline states do.
        const liveElsewhere = await trx('collection_cases')
          .where({ customer_id: caseRow.customer_id })
          .whereIn('current_state', ['approved', 'dialing', 'held'])
          .whereNot('id', caseRow.id)
          .first('id');
        if (liveElsewhere) return 'live_elsewhere';
        const updated = await trx('collection_cases')
          .where({ id: caseRow.id, customer_id: caseRow.customer_id, current_state: caseRow.current_state, case_version: caseRow.case_version })
          .update({
            current_state: 'approved',
            approved_by: actor,
            approved_at: now,
            approval_expires_at: new Date(now.getTime() + 24 * 60 * 60 * 1000),
            hold_reason: null,
            updated_at: trx.fn.now(),
          });
        return updated > 0;
      });
      if (promoted === 'live_elsewhere') {
        return res.status(409).json({ error: 'another_case_live', detail: 'this customer already has an approved/dialing/held case' });
      }
      if (!promoted) {
        return res.status(409).json({ error: 'case_moved', detail: 'the case changed state while approving — reload and retry' });
      }
      promotedByUs = true;
    } else if (caseRow.current_state !== 'approved') {
      // held / cancelled / expired / dialing — never dialable from here.
      return res.status(409).json({ error: 'case_not_dialable', state: caseRow.current_state });
    }

    // Mirror of the sweep's revert (codex gh-r5): a pre-dial refusal or
    // throw leaves the row 'approved' — invisible to both sweeps and with
    // its card already retired — so OUR promotion is returned to the
    // queue. Fenced on state, version, and this request's actor; rows
    // origination moved are untouched.
    const revertOurPromotion = async () => {
      if (!promotedByUs) return;
      await db('collection_cases')
        .where({ id: caseRow.id, current_state: 'approved', case_version: caseRow.case_version, approved_by: actor })
        .update({
          current_state: 'proposed',
          approved_by: null,
          approved_at: null,
          approval_expires_at: null,
          // Restore the pre-promotion hold_reason (codex gh-r8): promotion
          // nulls it, and a dial_failed park that loses its marker through
          // promote+revert would re-enter the automatic queue silently.
          hold_reason: caseRow.hold_reason ?? null,
          updated_at: db.fn.now(),
        })
        .catch((err) => logger.warn(`[collections-dial] admin-promotion revert failed for case ${caseRow.id}: ${err.message} — approval expiry (24h) is the backstop`));
    };

    const { originateCollectionCall } = require('../services/collections/outbound-voice/origination');
    let result;
    try {
      result = await originateCollectionCall(caseRow.id);
    } catch (err) {
      await revertOurPromotion();
      throw err;
    }
    if (!result.dialed && result.reason !== 'dial_failed') {
      await revertOurPromotion(); // the fence no-ops when origination moved the row
    } else if (result.dialed) {
      // Retire the "no call will be placed" card only once a call actually
      // went out (codex gh-r6 P2 / gh-r7): during the shakedown the card is
      // the operator's only surface carrying the case id. dial_failed keeps
      // it too — origination parks that case for SUPERVISED reapproval (the
      // auto sweep excludes it), so the card is the retry path.
      const { retireProposalCard } = require('../services/collections/outbound-voice/dial-sweep');
      await retireProposalCard(caseRow.idempotency_key);
    }
    // Refusals are the policy speaking — return them verbatim, 200: the
    // admin asked "try to dial", and "policy said no, case re-queued" is a
    // successful answer to that question.
    return res.json(result);
  } catch (err) { next(err); }
});

router._internals = {
  buildSmsRewritePrompt,
  cleanSmsRewriteOutput,
  csvEscape,
  fullPhoneLast10,
  isElapsedSameDayReschedulePlaceholder,
  isElapsedSameDayVisit,
  normalizeRewriteRecentMessages,
  rowsToCsv,
};

module.exports = router;

// The Insert Link builders, callable without an HTTP request: the Intelligence
// Bar's create_customer_link runs the SAME handler the composer's Insert Link
// sheet posts to (recipient resolution, owner rules, per-kind builders) and
// reads its answer as { status, body } instead of an Express response.
function collectedReply() {
  const out = { status: 200, body: null };
  const res = {
    status(code) { out.status = code; return res; },
    json(body) { out.body = body; return out; },
  };
  return { res, out };
}
async function runLinkHandler(handler, body) {
  const { res, out } = collectedReply();
  await handler({ body: body || {} }, res);
  return out;
}
module.exports.customerLinkInsert = (body) => runLinkHandler(customerLinkHandler, body);
module.exports.rescheduleLinkInsert = (body) => runLinkHandler(rescheduleLinkHandler, body);
module.exports.reserviceLinkInsert = (body) => runLinkHandler(reserviceLinkHandler, body);
// The Intelligence Bar's approve / revise cards for an Agent Review draft run the SAME handler as POST /sms with the body the
// composer's Use Draft posts ({ to, body, customerId, fromNumber, agentDecisionId, agentDraft }), without an HTTP request: the
// handler's own verification, claim, thread parking, provider-boundary checks, send and accepted / corrected settlement
// are the composer's. Resolves { status, json }; an error passed to next() rejects. `pins` is bar-only: suggestedMessage
// (the draft the card showed, held by the verification and the claim) and latestInboundId (re-read at the provider boundary).
function sendSmsFromBar({ body, actor, pins }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    const req = {
      body: body || {},
      technicianId: actor?.technicianId || null,
      technician: actor?.technician || null,
      techRole: 'admin',
      ibAgentPins: pins,
    };
    Promise.resolve(sendSmsHandler(req, res, reject)).catch(reject);
  });
}
module.exports.sendSmsFromBar = sendSmsFromBar;
// The bell's Call button (services/alert-call-button.js) runs the SAME handler as POST /call, with the body the
// linked page's own Call button posts, without an HTTP request: its checks, claims, caller ID and bridge are the
// page's. The bell serves and runs buttons for the admin role only. Resolves { status, json }; an error passed to
// next() rejects.
function placeCallFromAlert({ body, technicianId }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    const req = { body: body || {}, technicianId: technicianId || null, techRole: 'admin' };
    Promise.resolve(callHandler(req, res, reject)).catch(reject);
  });
}
module.exports.placeCallFromAlert = placeCallFromAlert;
// A technician's question about a customer's texts (services/intelligence-bar/tech-account-reads.js) runs the SAME handler as
// GET /log, without an HTTP request, so it reads what Messages shows that login. `caller` is { techRole, technicianId }.
// Resolves { status, json }; an error passed to next() rejects.
const smsLogRoute = router.stack.find((layer) => layer.route?.path === '/log' && layer.route.methods.get).route;
async function readSmsLog({ caller, query }) {
  const { res, out } = collectedReply();
  await smsLogRoute.stack.at(-1).handle({ ...caller, query }, res, (err) => { throw err; });
  return { status: out.status, json: out.body };
}
module.exports.readSmsLog = readSmsLog;
// The phone an office login's call rings first, as callHandler picks it, for the Intelligence Bar's card: { bridgePhone, own }.
module.exports.staffBridgePhone = (technicianId) => resolveCallBridgePhone({ technicianId, adminPhone: process.env.ADAM_PHONE || '+19415993489' });
// The like's text (POST /messages/:id/like): the same handler with the fields
// "Text back" posts for the liked text, run in-process like sendSmsFromBar.
// req.officeLikeTarget adds the like's provider-boundary check. A line we no
// longer own is left out, and the handler picks the sender as for any text.
function sendOfficeLikeText(req, target) {
  const { OFFICE_LIKE_BODY } = require('../services/sms-office-like');
  const line = target.ourEndpoint ? TWILIO_NUMBERS.findByNumber(target.ourEndpoint) : null;
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    const likeReq = {
      body: {
        to: target.contactPhone,
        body: OFFICE_LIKE_BODY,
        replyToMessageId: target.id,
        ...(target.recipientCustomerId ? { customerId: target.recipientCustomerId } : {}),
        ...(line ? { fromNumber: target.ourEndpoint } : {}),
      },
      technicianId: req.technicianId || null,
      technician: req.technician || null,
      techRole: req.techRole,
      officeLikeTarget: target,
    };
    Promise.resolve(sendSmsHandler(likeReq, res, reject)).catch(reject);
  });
}
// Test seam for the technician texting scope.
router._technicianCustomerGuard = technicianCustomerGuard;
router._technicianAllowedFromNumber = technicianAllowedFromNumber;
router._pickedSender = pickedSender;
// Test seam for the like's send verdict.
router._officeLikeSendVerdict = officeLikeSendVerdict;
router._techTextPrivacy = { messagesForTechnician, draftHistory };
module.exports.soonestUpcomingVisit = soonestUpcomingVisit;
module.exports.soonestAppointmentPageVisit = soonestAppointmentPageVisit;
module.exports.customerIdsForAccount = customerIdsForAccount;
