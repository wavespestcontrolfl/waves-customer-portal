/**
 * Lead auto-reply — once-per-phone mechanism.
 *
 * Owns the "AT MOST ONCE per person, ever" guarantee (owner ruling
 * 2026-08-05) for the lead_auto_reply_biz standard reply, and the shared
 * first-touch claim primitive the Lead Response Agent's personalized SMS
 * (lead_response_auto_reply, see services/lead-response-tools.js) now
 * tests against too (owner ruling 2026-09-26: only ONE automated text
 * ever reaches a new website lead — the agent's personalized reply
 * REPLACES the standard reply; the standard reply is the fallback for
 * when the agent doesn't send).
 *
 * Extracted verbatim from routes/lead-webhook.js — no behavior change.
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { sendCustomerMessage, normalizeRecipient, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { gsmSafeName } = require('./messaging/gsm-normalize');
const { countSegments } = require('./messaging/segment-counter');
const { withSmsConsentLock, lockSmsPhone } = require('../utils/customer-comms-lock');
const { deliveredTexts } = require('./messaging/auto-text-holds');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { isValidNanpNumber } = require('../utils/phone');
const { etParts } = require('../utils/datetime-et');
const { hasHeldPartnerReferralLead } = require('./partner-referral-comms-hold');

/**
 * The lead auto-reply (lead_auto_reply_biz) is sent AT MOST ONCE per
 * person, ever (owner ruling 2026-08-05).
 *
 * Audit leg: messaging_audit_log rows with
 * entry_point='lead_webhook_auto_reply' — this route is the ONLY sender
 * of the menu template, so the entry point identifies it exactly
 * (sms_log.message_type='auto_reply' is shared with the public-quote
 * booking invite and can't distinguish templates). Only rows with a
 * non-null sent_at count: blocked and provider-failed attempts never
 * reached the customer and must not suppress a real first send.
 * to_hash is sha256 of the wrapper-normalized recipient
 * (+1XXXXXXXXXX for NANP — see normalizeRecipient in
 * services/messaging/send-customer-message.js and sha256 in
 * services/messaging/audit.js); phoneFormatted here is built the same
 * way, so the hashes line up.
 *
 * Legacy leg: 36 menu sends predate the first audit row
 * (2026-05-04T11:16:45Z). For rows STRICTLY BEFORE that instant we
 * fall back to the old sms_log signature. The bound is a fixed UTC
 * instant (not an ET business-day window), so comparing against the
 * raw timestamptz is correct. Post-cutover sms_log rows are never
 * consulted — that's what keeps quote-wizard sends from
 * false-positively suppressing the menu.
 *
 * Durable marker: lead_auto_reply_sends is a CLAIM-BEFORE-SEND record —
 * the caller commits it (an atomic ON CONFLICT test-and-set that also
 * serializes concurrent requests) before calling Twilio, confirms it
 * with the real SID on success, and releases it only on PROVABLY
 * undelivered outcomes (see resolveLeadAutoReplyClaim). There is
 * therefore no instant where a delivered menu lacks durable evidence:
 * persistAudit failing (best-effort, {id:null}) or a crash between
 * Twilio's accept and any later write both leave the claim in place.
 * An unresolved claim (null twilio_sid) suppresses by design — fail
 * closed; delete the row to re-arm the phone. Checked first — it is
 * the only leg fully controlled by this once-ever mechanism.
 *
 * The audit leg additionally requires a REAL Twilio SID (SM/MM prefix):
 * gate-blocked / template-disabled / owner-silence sends record
 * sent_at with a sentinel provider_message_id even though no text
 * reached the customer — those must not suppress a later real send.
 * All 167 historical sent rows for this entry point carry real SIDs
 * (prod-verified), so the filter changes nothing for genuine sends.
 *
 * FAIL CLOSED: if any dedup query errors, report "already sent" so
 * the caller skips the send. A missed greeting is recoverable (the
 * operator lead alert still fires); texting a customer the same
 * automated message twice is the failure this guard exists to prevent.
 */
const LEAD_AUTO_REPLY_AUDIT_CUTOVER = new Date('2026-05-04T11:16:45Z');
const REAL_TWILIO_SID_RE = /^(SM|MM)/;
// Both automated first-touch texts count as "already greeted": the standard
// reply and the Lead Response agent's personal text. Before the one-text
// ruling the agent could reach a phone whose standard reply had failed,
// leaving only a lead_response_auto_reply audit row and no claim marker.
const LEAD_FIRST_TOUCH_ENTRY_POINTS = ['lead_webhook_auto_reply', 'lead_response_auto_reply'];

async function hasPriorLeadAutoReply(phoneFormatted, dbc = db) {
  try {
    const markerHit = await dbc('lead_auto_reply_sends')
      .where({ phone_digits: String(phoneFormatted).slice(-10) })
      .first();
    if (markerHit) return true;

    const toHash = crypto.createHash('sha256').update(String(phoneFormatted || ''), 'utf8').digest('hex');
    const auditHit = await dbc('messaging_audit_log')
      .whereIn('entry_point', LEAD_FIRST_TOUCH_ENTRY_POINTS)
      .where({ to_hash: toHash })
      .whereNotNull('sent_at')
      .whereRaw("provider_message_id ~ '^(SM|MM)'")
      .first();
    if (auditHit) return true;

    const legacyHit = await dbc('sms_log')
      .where({ direction: 'outbound', message_type: 'auto_reply' })
      .where('created_at', '<', LEAD_AUTO_REPLY_AUDIT_CUTOVER)
      .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [String(phoneFormatted).slice(-10)])
      .first();
    return !!legacyHit;
  } catch (dedupErr) {
    logger.warn(`[lead-auto-reply] auto-reply dedup check failed — skipping send (fail closed): ${dedupErr.message}`);
    return true;
  }
}

/**
 * Settle a pre-send lead-auto-reply claim after the send attempt.
 *
 *  - Real Twilio SID → confirm the claim (stamp twilio_sid).
 *  - DETERMINISTIC no-delivery → release the claim so a later
 *    submission can greet the customer. Deterministic means the text
 *    provably never reached the carrier path:
 *      · wrapper policy block (blocked === true — provider never called)
 *      · gate/template/owner sentinel sid (sent:true without a real SID)
 *      · terminal provider failure (Twilio definitively rejected)
 *  - AMBIGUOUS outcomes KEEP the claim (fail closed): a retryable
 *    transport error (timeout, socket reset) can occur AFTER Twilio
 *    accepted the message, so releasing on those could let a later
 *    form send the menu a second time to a customer who received the
 *    first one. Same for unknown/absent result shapes.
 *  - If the release itself fails we keep the claim (fail closed) and
 *    log — a suppressed greeting is recoverable, a duplicate is not.
 *
 * Never throws: claim settlement must not mask the original send error.
 * claimSettlement is the verdict alone, shared with the current-customer
 * quote text's own claim rows.
 */
function claimSettlement(smsResult) {
  const sid = smsResult && smsResult.sent ? String(smsResult.providerMessageId || '') : '';
  if (REAL_TWILIO_SID_RE.test(sid)) return { confirm: sid };
  const deterministicNoDelivery = !!smsResult && (
    // The messaging wrapper's canonical verdict: a throw before dispatch
    // carries deliveryOutcome 'not_sent' (provider never called).
    classifyDeliveryCertainty(smsResult) === 'not_sent'
    || smsResult.blocked === true
    || smsResult.sent === true // sentinel sid: gate-blocked / template-disabled / owner-silence
    || (smsResult.sent === false && smsResult.terminal === true)
  );
  return deterministicNoDelivery ? { release: true } : { keep: true };
}

async function resolveLeadAutoReplyClaim(phoneDigits, smsResult, dbc = db) {
  try {
    const settle = claimSettlement(smsResult);
    if (settle.confirm) {
      await dbc('lead_auto_reply_sends').where({ phone_digits: phoneDigits }).update({ twilio_sid: settle.confirm });
      return;
    }
    if (settle.release) {
      await dbc('lead_auto_reply_sends').where({ phone_digits: phoneDigits }).whereNull('twilio_sid').del();
    } else {
      logger.warn(`[lead-auto-reply] auto-reply outcome ambiguous (retryable/unknown) — keeping claim, fail closed`);
    }
  } catch (settleErr) {
    logger.warn(`[lead-auto-reply] auto-reply claim settlement failed (claim stays, fail closed): ${settleErr.message}`);
  }
}

async function recipientStillCurrent(customerId, phoneDigits, conn = db) {
  const query = conn('customers').where({ id: customerId }).whereNull('deleted_at');
  if (conn !== db) query.forNoKeyUpdate();
  const row = await query.first('phone');
  const currentDigits = String(row?.phone || '').replace(/\D/g, '').slice(-10);
  return row && currentDigits === phoneDigits
    ? { ok: true }
    : { ok: false, code: 'LEAD_SUBJECT_CHANGED', reason: 'Customer deleted or phone changed before the delayed lead reply' };
}

// The delayed fallback goes out up to a minute after the form; in that time
// staff may have contacted, disqualified or deleted the lead, or the
// customer may have texted first. Send only while the lead is still
// untouched: the recipient is current, the customer has not texted since the
// form arrived (a reply need not move intake or lead status), intake has not
// moved past the webhook's own seeding, and the customer's lead rows (if
// any) include a live pre-contact one.
const UNTOUCHED_INTAKE_STATUSES = [null, 'awaiting_service', 'awaiting_address'];
const PRE_CONTACT_LEAD_STATUSES = ['new', 'pending', 'started'];
async function delayedLeadReplyStillEligible(customerId, phoneDigits, conn = db, { since = null } = {}) {
  const recipient = await recipientStillCurrent(customerId, phoneDigits, conn);
  if (!recipient.ok) return recipient;
  if (since) {
    // Any text either way since the form: the customer replied, or staff
    // already answered from the Inbox (which leaves lead status untouched).
    // deliveredTexts (messaging/auto-text-holds.js) is the one definition of
    // "a text that reached the other side", shared with the voicemail and
    // missed-call text holds: outbound counts only when Twilio actually
    // accepted it (a real SM/MM sid, not scheduled/cancelled/failed — a reply
    // staff merely scheduled has reached nobody), and an unresolved send
    // reservation (a 'sending' placeholder) is never a text.
    const exchanged = await deliveredTexts(conn)
      .where('created_at', '>=', since)
      .where((q) => q.where({ customer_id: customerId })
        .orWhereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneDigits])
        .orWhereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneDigits]))
      .first('id');
    if (exchanged) {
      return { ok: false, code: 'LEAD_CONVERSATION_STARTED', reason: 'A text was exchanged with the customer before the delayed lead reply' };
    }
    // A human reply still in flight on this thread (the Inbox sender commits
    // its 'sending' reservation before its provider call): the human wins.
    // Human reply types only, so this send's OWN provider-handoff
    // reservation (twilio.js creates one before the handoff while gratitude
    // coordination is on) can never block it. Accepted replies and newer
    // inbound texts are covered by the query above. The thread advisory lock
    // is not held here: the provider call can take it on its own connection.
    const { HUMAN_REPLY_TYPES } = require('./sms-suggest-mode');
    const humanReplyInFlight = await conn('sms_log')
      .where({ direction: 'outbound' })
      .whereIn('message_type', HUMAN_REPLY_TYPES)
      .whereIn('status', ['scheduled', 'sending'])
      .where('created_at', '>=', since)
      .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneDigits])
      .first('id');
    if (humanReplyInFlight) {
      return { ok: false, code: 'LEAD_CONVERSATION_STARTED', reason: 'A staff reply is in flight before the delayed lead reply' };
    }
  }
  const customer = await conn('customers').where({ id: customerId }).first('lead_intake_status');
  if (!UNTOUCHED_INTAKE_STATUSES.includes(customer?.lead_intake_status ?? null)) {
    return { ok: false, code: 'LEAD_CONVERSATION_STARTED', reason: 'The lead conversation moved on before the delayed lead reply' };
  }
  // Locked through dispatch (customer before lead, the Customer 360 order):
  // a staff status change waits until the provider has the request.
  const leadQuery = conn('leads').where({ customer_id: customerId });
  if (conn !== db) leadQuery.forNoKeyUpdate();
  const leads = await leadQuery.select('status', 'deleted_at', 'phone');
  const livePreContactLeads = leads.filter(lead => !lead.deleted_at && (lead.status == null || PRE_CONTACT_LEAD_STATUSES.includes(lead.status)));
  if (leads.length && !livePreContactLeads.length) {
    return { ok: false, code: 'LEAD_NO_LONGER_PRE_CONTACT', reason: 'The lead was contacted, closed or deleted before the delayed lead reply' };
  }
  // Staff can correct the phone on the lead alone (PUT /api/admin/leads/:id
  // leaves customers.phone as is): a live lead now on another number means
  // the captured recipient is stale.
  const leadPhoneChanged = livePreContactLeads.some(lead => lead.phone
    && String(lead.phone).replace(/\D/g, '').slice(-10) !== phoneDigits);
  if (leadPhoneChanged) {
    return { ok: false, code: 'LEAD_SUBJECT_CHANGED', reason: 'The lead phone changed before the delayed lead reply' };
  }
  return { ok: true };
}

// Auto-reply to lead — send AT MOST ONCE per person, ever (owner ruling
// 2026-08-05). Callers gate this to new customer rows; the same person can
// still produce a second "new" row (phone stored in a different format,
// deleted/merged record, double submission racing the 5-min window — 20
// phones got the menu text twice in prod). See hasPriorLeadAutoReply for the
// dedup predicate. Concurrency: the CLAIM ITSELF is the mutex — the ON
// CONFLICT DO NOTHING ... RETURNING insert is an atomic per-phone
// test-and-set, so two concurrent callers can both pass the history check
// but exactly one wins the claim row and sends; the loser skips. No
// transaction and no advisory lock, so no handler ever holds one pool
// connection while waiting on a second (that shape deadlocks the pool under
// a burst). Fails CLOSED: any error in the check or claim path skips the
// send — a missed greeting beats texting a customer twice. Later inbound
// replies are still classified by server/services/lead-intake.js. Edit copy
// in the admin UI.
// The lead text is one SMS segment. A typed first name must not break that:
// a letter outside GSM-7 (the ë in "Zoë") would flip the whole body to
// UCS-2, and a very long name would add a segment. The name is folded to
// GSM-7 first; if the body still runs past one segment, the greeting falls
// back to "there". Both renders pin the base row (noVariants): a weighted
// variant re-rolled for the fallback could be a different, longer creative
// (Codex #6336 P2). The current-customer quote text renders its own row the
// same way (CURRENT_CUSTOMER_QUOTE_TEXT).
// Owner ruling 2026-12-07 ("do ll 4"): outside 8 AM-8 PM ET, do not promise
// "we'll call you shortly"; keep "Reply CALL" intact for downstream reply
// matching (lead-call-reply-ring.js / lead-call-text-followup.js) and never
// say "closed". Shorter than the daytime phrase so it stays inside 1 GSM segment.
function adaptLeadAutoReplyForHours(body, now = new Date()) {
  if (!body) return body;
  const { hour } = etParts(now);
  if (hour >= 8 && hour < 20) return body;
  return String(body).replace(/Reply CALL and we'll call you shortly/i, 'Reply CALL to pick a call time');
}

async function renderLeadAutoReply(firstName, customerId, { templateKey = 'lead_auto_reply_biz', workflow = 'lead_webhook_auto_reply', now = new Date() } = {}) {
  const render = async (name) => {
    const body = await renderSmsTemplate(
      templateKey,
      { first_name: name },
      { workflow, entity_type: 'customer', entity_id: customerId },
      { noVariants: true }
    );
    if (!body) throw new Error(`SMS template ${templateKey} is missing, inactive, or invalid`);
    return adaptLeadAutoReplyForHours(body, now);
  };
  const body = await render(gsmSafeName(firstName));
  if (countSegments(body).segmentCount <= 1) return body;
  return render('there');
}

const VOICEMAIL_TEXT_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTIVE_VOICEMAIL_CLAIM_OUTCOMES = ['claimed', 'sent', 'scheduled', 'uncertain'];

// Prevent a conflicting lead_auto_reply_biz or Lead Response Agent first-touch
// text within 24 hours of a voicemail text-back OR an active in-flight
// voicemail_sms_claims phone claim (owner 2026-12-14 "ok do your rec"). Fails
// closed on read error and never logs bound phone digits.
async function hasRecentVoicemailText(phoneFormatted, dbc = db, now = new Date()) {
  const digits = String(phoneFormatted || '').replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) return false;
  try {
    const since = new Date(now.getTime() - VOICEMAIL_TEXT_DEDUP_WINDOW_MS);
    const claimHit = await dbc('voicemail_sms_claims')
      .where({ phone: `+1${digits}` })
      .where('created_at', '>=', since)
      .whereIn('outcome', ACTIVE_VOICEMAIL_CLAIM_OUTCOMES)
      .first('phone');
    if (claimHit) return true;

    const hit = await excludeUnresolvedSendReservations(
      dbc('sms_log')
        .where({ direction: 'outbound', message_type: 'voicemail_quote_link' })
        .where('created_at', '>=', since)
        .whereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
        .whereRaw("COALESCE(twilio_sid, '') ~ '^(SM|MM)'")
        .whereRaw("COALESCE(status, '') NOT IN ('failed', 'undelivered', 'canceled')"),
    ).first('id');
    return !!hit;
  } catch (err) {
    logger.warn(`[lead-auto-reply] recent voicemail text check failed — skipping send (fail closed): ${String(err?.code || err?.name || 'error')}`);
    return true;
  }
}

// Atomically coordinate lead_auto_reply_sends claim acquisition with
// voicemail_sms_claims on the shared per-phone SMS lock (`lockSmsPhone`,
// phone-only so it never inverts customer-comms -> phone lock order).
async function acquireLeadFirstTouchClaim({ phoneFormatted, phoneDigits, customerId, dbc = db }) {
  const run = async (conn) => {
    await lockSmsPhone(conn, phoneFormatted);
    if (await hasRecentVoicemailText(phoneFormatted, conn)) {
      return { claimed: false, reason: 'recent_voicemail_text' };
    }
    const claim = await conn('lead_auto_reply_sends')
      .insert({ phone_digits: phoneDigits, customer_id: customerId, twilio_sid: null })
      .onConflict('phone_digits')
      .ignore()
      .returning('phone_digits');
    return { claimed: claim.length > 0, reason: claim.length > 0 ? null : 'already_claimed' };
  };
  return dbc.isTransaction ? run(dbc) : dbc.transaction(run);
}

async function sendLeadAutoReplyOnce({ customer, phoneFormatted, firstName, location, leadSource, revalidateRecipient = false, leadReceivedAt = null }) {
  if (!isValidNanpNumber(phoneFormatted)) {
    logger.info(`[lead-auto-reply] Auto-reply skipped for customer ${customer.id}: non-US or invalid NANP phone`);
    return;
  }
  if (await hasHeldPartnerReferralLead(db, { customerId: customer.id, phone: phoneFormatted })) {
    logger.info(`[lead-auto-reply] Auto-reply held for customer ${customer.id}: partner-referred lead requires direct opt-in`);
    return;
  }
  if (await hasPriorLeadAutoReply(phoneFormatted)) {
    logger.info(`[lead-auto-reply] Auto-reply skipped for customer ${customer.id}: already sent once to this phone`);
    return;
  }
  if (await hasRecentVoicemailText(phoneFormatted)) {
    logger.info(`[lead-auto-reply] Auto-reply skipped for customer ${customer.id}: voicemail text-back already sent within 24h`);
    await clearServiceMenuIntakeState(customer.id);
    return;
  }

  // Render BEFORE claiming: a template failure claims nothing and the
  // phone stays re-armed.
  const replyMsg = await renderLeadAutoReply(firstName, customer.id);

  // CLAIM-BEFORE-SEND, serialized on lockSmsPhone against voicemail_sms_claims
  // and committed before the Twilio call: two competing first-touch lanes
  // cannot both win for the same phone.
  const phoneDigits = String(phoneFormatted).slice(-10);
  const claimResult = await acquireLeadFirstTouchClaim({ phoneFormatted, phoneDigits, customerId: customer.id });
  if (!claimResult.claimed) {
    logger.info(`[lead-auto-reply] Auto-reply skipped for customer ${customer.id}: ${claimResult.reason || 'claim already held'} for this phone`);
    if (claimResult.reason === 'recent_voicemail_text') await clearServiceMenuIntakeState(customer.id);
    return;
  }

  // A throw (for example a refused or failed locked handoff) carries the
  // wrapper's tagged outcome; settle the claim on it (a provable not_sent
  // releases it) before rethrowing, as the agent's send path does.
  const smsResult = await sendCustomerMessage({
    to: phoneFormatted,
    body: replyMsg,
    channel: 'sms',
    audience: 'lead',
    purpose: 'conversational',
    customerId: customer.id,
    identityTrustLevel: 'phone_matches_customer',
    entryPoint: 'lead_webhook_auto_reply',
    providerPreSendCheck: async ({ dbi } = {}) => {
      const conn = dbi || db;
      if (await hasHeldPartnerReferralLead(conn, { customerId: customer.id, phone: phoneFormatted })) {
        return { ok: false, code: 'PARTNER_REFERRAL_COMMS_HOLD', reason: 'Partner-referred lead requires direct homeowner opt-in' };
      }
      return (await hasRecentVoicemailText(phoneFormatted, conn))
        ? { ok: false, code: 'RECENT_VOICEMAIL_TEXT', reason: 'Voicemail text-back already sent or claimed within 24h' }
        : { ok: true };
    },
    // The delayed fallback (after the Lead Response agent) goes out up to a
    // minute after the form. Like the agent's own send, it dispatches inside
    // the customer's comms lock with the customer row locked, after
    // re-checking the row still exists and still has this phone, so a staff
    // correction or delete either lands first (refused: a not-sent block,
    // which releases the claim below) or waits until Twilio has the request.
    ...(revalidateRecipient ? {
      withSmsHandoff: dispatch => withSmsConsentLock(db, { phone: phoneFormatted, customerId: customer.id }, async (trx) => {
        if (await hasHeldPartnerReferralLead(trx, { customerId: customer.id, phone: phoneFormatted })) {
          return { ok: false, code: 'PARTNER_REFERRAL_COMMS_HOLD', reason: 'Partner-referred lead requires direct homeowner opt-in' };
        }
        if (await hasRecentVoicemailText(phoneFormatted, trx)) {
          return { ok: false, code: 'RECENT_VOICEMAIL_TEXT', reason: 'Voicemail text-back already sent or claimed within 24h' };
        }
        const current = await delayedLeadReplyStillEligible(customer.id, phoneDigits, trx, { since: leadReceivedAt });
        return current.ok ? dispatch(trx) : current;
      }),
    } : {}),
    metadata: {
      original_message_type: 'auto_reply',
      customerLocationId: location.id,
      lead_source: leadSource.source,
      templateKey: 'lead_auto_reply_biz',
    },
  }).catch(async (err) => {
    await resolveLeadAutoReplyClaim(phoneDigits, err?.providerOutcome || null);
    throw err;
  });
  if (!smsResult.sent) {
    logger.warn(`[lead-auto-reply] Auto-reply blocked/failed for customer ${customer.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
    if (smsResult.code === 'RECENT_VOICEMAIL_TEXT') await clearServiceMenuIntakeState(customer.id);
  }
  // No quiet-hours requeue: lead_webhook_auto_reply is a customer-action
  // entry point (owner ruling 2026-08-29) — the menu answers the
  // customer's own form fill immediately, at any hour, so QUIET_HOURS_HOLD
  // cannot surface here and every result settles the once-ever claim
  // directly.
  await resolveLeadAutoReplyClaim(phoneDigits, smsResult);
}

// A current or past customer who sends the website quote form
// (GATE_CURRENT_CUSTOMER_QUOTE_TEXT, owner 2026-11-02 "text and bell") gets the
// lead text's CALL or TEXT offer from its own template: the same words without
// "Reply STOP to opt out.", since the recipient is a customer
// (docs/sms-stop-line-policy.md, test 2). Not the lead text's once-ever rule (a
// customer may ask for another quote another day): at most one a day per phone.
// current_customer_quote_texts keeps one row per attempt, a claim-before-send
// record like lead_auto_reply_sends: under a per-phone advisory lock, a new row
// is inserted only when no row for the phone is under a day old, and committed
// before the Twilio call. The real SID confirms that row; a provable
// no-delivery deletes it; an ambiguous outcome keeps it (fail closed: the phone
// waits the day). A delivered row is the witness the CALL ring and the
// call/text follow-ups read (lead-call-reply-ring.js customerBlocker), and a
// later attempt never touches it.
const CURRENT_CUSTOMER_QUOTE_TEXT = Object.freeze({ templateKey: 'current_customer_quote_text', workflow: 'current_customer_quote_text' });
const CURRENT_CUSTOMER_QUOTE_TEXT_TABLE = 'current_customer_quote_texts';

async function claimCurrentCustomerQuoteText(phoneDigits, customerId) {
  return db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${CURRENT_CUSTOMER_QUOTE_TEXT_TABLE}:${phoneDigits}`]);
    const recent = await trx(CURRENT_CUSTOMER_QUOTE_TEXT_TABLE)
      .where({ phone_digits: phoneDigits })
      .whereRaw("claimed_at > now() - interval '24 hours'")
      .first('id');
    if (recent) return null;
    const [row] = await trx(CURRENT_CUSTOMER_QUOTE_TEXT_TABLE)
      .insert({ phone_digits: phoneDigits, customer_id: customerId })
      .returning(['id']);
    return row.id;
  });
}

// Settles this attempt's own row only. Never throws.
async function settleCurrentCustomerQuoteText(claimId, smsResult) {
  try {
    const settle = claimSettlement(smsResult);
    if (settle.confirm) {
      await db(CURRENT_CUSTOMER_QUOTE_TEXT_TABLE).where({ id: claimId }).update({ twilio_sid: settle.confirm });
    } else if (settle.release) {
      await db(CURRENT_CUSTOMER_QUOTE_TEXT_TABLE).where({ id: claimId }).whereNull('twilio_sid').del();
    } else {
      logger.warn('[lead-auto-reply] current-customer quote text outcome ambiguous — keeping claim, fail closed');
    }
  } catch (settleErr) {
    logger.warn(`[lead-auto-reply] current-customer quote text claim settlement failed (claim stays, fail closed): ${String(settleErr?.code || settleErr?.name || 'error')}`);
  }
}

async function sendCurrentCustomerQuoteText({ customer, phoneFormatted, location, leadSource }) {
  const { hasHeldPartnerReferralLead, currentCustomerQuoteTextPartnerPreSendCheck } = require('./partner-referral-comms-hold');
  if (await hasHeldPartnerReferralLead(db, { customerId: customer?.id, phone: phoneFormatted, email: customer?.email })) {
    logger.info(`[lead-auto-reply] Current-customer quote text held for partner-referred customer ${customer?.id || 'unknown'}`);
    return { sent: false, blocked: true, code: 'PARTNER_REFERRAL_COMMS_HOLD', reason: 'partner_referral_comms_hold' };
  }
  // Greeted by the first name on the customer row, never the typed one: the
  // form is public, so a typed "name" (a link, an instruction) must never reach
  // a customer's phone from our number. Rendered before the claim: a template
  // failure claims nothing.
  const body = await renderLeadAutoReply(customer.first_name, customer.id, CURRENT_CUSTOMER_QUOTE_TEXT);
  const claimId = await claimCurrentCustomerQuoteText(String(phoneFormatted).slice(-10), customer.id);
  if (!claimId) {
    logger.info(`[lead-auto-reply] Current-customer quote text skipped for customer ${customer.id}: one went to this phone in the last day`);
    return { sent: false, reason: 'sent_today' };
  }
  const smsResult = await sendCustomerMessage({
    to: phoneFormatted,
    body,
    channel: 'sms',
    // The lead text's audience and purpose: the same quote conversation (its
    // CALL / TEXT follow-ups go out as audience 'lead' too), and a text that
    // asks for a reply always stays SMS.
    audience: 'lead',
    purpose: 'conversational',
    customerId: customer.id,
    identityTrustLevel: 'phone_matches_customer',
    entryPoint: 'current_customer_quote_text',
    providerPreSendCheck: currentCustomerQuoteTextPartnerPreSendCheck(db, { customer, phoneFormatted }),
    metadata: {
      original_message_type: 'auto_reply',
      customerLocationId: location.id,
      lead_source: leadSource.source,
      templateKey: CURRENT_CUSTOMER_QUOTE_TEXT.templateKey,
    },
  }).catch(async (err) => {
    await settleCurrentCustomerQuoteText(claimId, err?.providerOutcome || null);
    throw err;
  });
  if (!smsResult.sent) {
    logger.warn(`[lead-auto-reply] Current-customer quote text blocked/failed for customer ${customer.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
  }
  // A customer-action entry point (validators/send-window.js): it goes at once,
  // at any hour, so every result settles the claim here.
  await settleCurrentCustomerQuoteText(claimId, smsResult);
  return smsResult;
}

// First-touch test-and-set for the Lead Response Agent's personalized SMS
// (owner ruling 2026-09-26): the agent's reply is the customer's first
// automated text for a phone with no prior lead_webhook_auto_reply send iff
// this wins the SAME claim the standard reply uses — one first-touch claim,
// shared by whichever automated text reaches the phone first. Fail closed:
// any error (including inside hasPriorLeadAutoReply, which already fails
// closed to "already sent") reports claimed:false, so the caller never
// appends the opt-out line or stamps a claim it can't be sure it won.
// A text actually reached the carrier: sent AND a real Twilio SM/MM sid.
// Success-shaped sentinels (template disabled, gate, owner silence) report
// sent:true with a placeholder id and reached nobody.
function isDeliveredSms(result) {
  return result?.sent === true && REAL_TWILIO_SID_RE.test(String(result.providerMessageId || ''));
}

async function claimLeadFirstTouch(phone, customerId, dbc = db) {
  // The messaging layer's own recipient normalizer: '(941) 555-0100' and
  // '+19415550100' reach the same handset, so they must hit the same claim
  // key and the same audit to_hash (the webhook already passes this form).
  const phoneFormatted = normalizeRecipient(phone) || '';
  const phoneDigits = phoneFormatted.slice(-10);
  try {
    if (await hasHeldPartnerReferralLead(dbc, { customerId, phone: phoneFormatted })) {
      return { claimed: false, phoneDigits, reason: 'partner_referral_comms_hold' };
    }
    if (await hasPriorLeadAutoReply(phoneFormatted, dbc)) {
      return { claimed: false, phoneDigits };
    }
    const res = await acquireLeadFirstTouchClaim({ phoneFormatted, phoneDigits, customerId, dbc });
    return { claimed: res.claimed, phoneDigits };
  } catch (err) {
    logger.warn(`[lead-auto-reply] claimLeadFirstTouch failed — fail closed (claimed:false): ${err.message}`);
    return { claimed: false, phoneDigits };
  }
}

/**
 * The webhook seeds lead_intake_status='awaiting_service', which expects an
 * answer to the standard reply. Once the Lead Response agent's personal text
 * is accepted by Twilio, that state no longer matches what the customer was
 * asked, so the next reply takes the normal AI draft path instead. Called at
 * the confirmed send itself, so later agent work (a session error, a queue
 * for review) cannot skip it. Guarded: only the untouched seed is cleared; a
 * state the form data already advanced (awaiting_address) or a reply already
 * moved on is left alone. Non-fatal.
 */
async function clearServiceMenuIntakeState(customerId, dbc = db) {
  if (!customerId) return;
  try {
    await dbc('customers')
      .where({ id: customerId, lead_intake_status: 'awaiting_service' })
      .update({ lead_intake_status: null });
  } catch (stateErr) {
    logger.warn(`[lead-auto-reply] intake state clear after agent send failed: ${stateErr.message}`);
  }
}

module.exports = {
  recipientStillCurrent,
  delayedLeadReplyStillEligible,
  clearServiceMenuIntakeState,
  LEAD_AUTO_REPLY_AUDIT_CUTOVER,
  hasPriorLeadAutoReply,
  hasRecentVoicemailText,
  resolveLeadAutoReplyClaim,
  sendLeadAutoReplyOnce,
  renderLeadAutoReply,
  adaptLeadAutoReplyForHours,
  claimLeadFirstTouch,
  isDeliveredSms,
  sendCurrentCustomerQuoteText,
  CURRENT_CUSTOMER_QUOTE_TEXT,
};
