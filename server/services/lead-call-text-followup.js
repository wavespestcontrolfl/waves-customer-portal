/**
 * Lead call/text follow-ups (owner 2026-10-24, wording approved word for
 * word):
 *
 *   TEXT, any hour:   "Great, we can handle it by text! What service(s) are you interested in?"
 *   CALL after hours: "Got it! What time tomorrow works best for us to call you?"
 *   a clear time:     "You're all set. We'll call you tomorrow at 10:00 AM."
 *
 * Never "we're closed" (owner: "we are open 24 hrs"). A daytime CALL is the
 * ring's job (lead-call-reply-ring.js); here it only cancels an open time ask.
 *
 * The time answer books a 15-minute slot (8:00 AM to 7:45 PM ET). A slot
 * another lead already holds moves this one to the next free slot, and the
 * confirmation names the booked time. An unclear answer, a time outside
 * 8 AM-8 PM, a day with no free slot after the time, or our own text that
 * did not send, raises one Leads bell instead of a text. The reminder texts
 * and the call at the booked time are a later change (part 2b); until it
 * lands this gate stays off.
 *
 * Only a reply to OUR lead text counts (the ring's own check), never an
 * existing customer unless our current-customer quote text reached them
 * (GATE_CURRENT_CUSTOMER_QUOTE_TEXT; their TEXT answer then goes to a person,
 * not the intake machine), one follow-up of each kind per phone per 24 h, one
 * open follow-up per phone, one booked call per slot (lead_callback_requests).
 */
const db = require('../models/db');
const logger = require('./logger');
const { parseCallTextReply } = require('./sms-service-intent');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { withSmsConsentLock } = require('../utils/customer-comms-lock');
const { CUSTOMER_STAGES, FORMER_CUSTOMER_STAGES } = require('./customer-stages');
const { etParts, etDateString, addETDays, parseETDateTime, formatETTime, dateOnlyString } = require('../utils/datetime-et');

const ENTRY_POINT = 'lead_call_text_followup';
const TEXT_REPLY_BODY = 'Great, we can handle it by text! What service(s) are you interested in?';
const NIGHT_CALL_BODY = 'Got it! What time tomorrow works best for us to call you?';
const EARLY_MORNING_CALL_BODY = 'Got it! What time today works best for us to call you?';

function afterHoursCallBody(now) {
  return etParts(now).hour >= 20 ? NIGHT_CALL_BODY : EARLY_MORNING_CALL_BODY;
}
const FORM_AWARE_MAX_LEAD_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const REPEAT_FORM_GRACE_MS = 5 * 60 * 1000;
const STREET_NUMBER_RE = /^\s*\d{1,6}\s+[A-Za-z]/;
// Explicit allowlist (owner 2026-12-04, Fable 5.2 review): only known website
// form labels map to natural plain-English phrases. Any blank, edited, or
// unmapped value fails closed to TEXT_REPLY_BODY.
const FORM_SERVICE_PHRASES = Object.freeze({
  'Recurring Pest Control': 'recurring pest control',
  'One-Time Pest Control': 'one-time pest control',
  'Recurring Lawn Care': 'recurring lawn care',
  'One-Time Lawn Care': 'one-time lawn care',
  'Recurring Pest Control + Recurring Lawn Care': 'pest control and lawn care',
  'One-Time Pest Control + One-Time Lawn Care': 'one-time pest control and lawn care',
  'Cockroach Control': 'cockroach control',
});
const ONE_PER_KIND_WINDOW_MS = 24 * 60 * 60 * 1000;
const ANSWER_WINDOW_MS = 24 * 60 * 60 * 1000;
const FIRST_SLOT_MINUTES = 8 * 60;
const LAST_SLOT_MINUTES = 19 * 60 + 45;
const SLOT_MINUTES = 15;
const CUSTOMER_OR_FORMER_STAGES = [...CUSTOMER_STAGES, ...FORMER_CUSTOMER_STAGES];

// Code only in logs: a knex message carries the bindings (the phone digits).
const errCode = (err) => String(err?.code || err?.name || 'error');

function phoneDigits(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

function inCallHours(now) {
  const { hour } = etParts(now);
  return hour >= 8 && hour < 20;
}

function fullName(customer) {
  return [customer?.first_name, customer?.last_name]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join(' ') || 'a lead';
}

// ── Time answers ─────────────────────────────────────────────────────────
// Words around a time that change nothing: "10am works", "around 2 please".
const FILLER = /\b(?:tomorrow|tmrw|tmr|works?|working|would|be|is|are|good|great|fine|perfect|ok|okay|sure|yes|yeah|yep|please|pls|plz|thanks?|thank you|ty|around|about|at|maybe|probably|sounds|that|for|me|best|time|call|any|anytime|o'?clock|ish)\b/g;
// "by 10", "after 10", "before noon", "between 10 and 12", "10-11": a range or a
// deadline, not a time.
const RANGE = /\b(?:by|after|before|between|until|till|til|or|and|from|to|later|earlier|whenever|any ?time)\b|\d\s*-\s*\d/;

/**
 * A single clock time from a short reply. Returns { minutes } (minutes after
 * midnight ET), or null when the reply is not one plain time. A bare hour
 * reads 8-11 as morning and 12-7 as afternoon (calls run 8 AM-8 PM).
 */
function parseCallTime(text) {
  if (typeof text !== 'string') return null;
  let s = text.toLowerCase().replace(/[’']/g, "'").replace(/[.,!?;]+/g, ' ').trim();
  if (!s || s.length > 60) return null;
  if (RANGE.test(s)) return null;
  s = s.replace(/\b12\s*noon\b|\bnoon\b|\bmidday\b/g, '12:00 pm');
  s = s.replace(/\bin the (?:morning)\b|\bmorning\b/g, ' am ').replace(/\bin the (?:afternoon|evening)\b|\bafternoon\b|\bevening\b/g, ' pm ');
  s = s.replace(/\ba\s*m\b/g, 'am').replace(/\bp\s*m\b/g, 'pm');
  s = s.replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s+(am|pm))?$/.exec(s);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] == null ? 0 : Number(m[2]);
  const meridiem = m[3] || m[4] || null;
  if (hour < 1 || hour > 12 || minute > 59) return null;
  if (meridiem === 'am') hour = hour === 12 ? 0 : hour;
  else if (meridiem === 'pm') hour = hour === 12 ? 12 : hour + 12;
  else hour = hour >= 8 && hour <= 11 ? hour : (hour === 12 ? 12 : hour + 12);
  return { minutes: hour * 60 + minute };
}

function parseCallTimeForDay(text, allowToday) {
  if (typeof text !== 'string') return null;
  return parseCallTime(allowToday ? text.replace(/\btoday\b/gi, ' ') : text);
}

// The ET day a night ask is for: after 8 PM it is the next day. Between
// midnight and 8 AM "tomorrow" is read as the coming morning (a lead texting
// at 1 AM means after they sleep), so the day is today; the confirmation
// names it ("today at 10:00 AM"), so the lead sees which day was booked.
function targetDateFor(askedAt) {
  return etParts(askedAt).hour >= 20 ? etDateString(addETDays(askedAt, 1)) : etDateString(askedAt);
}

function slotInstant(date, minutes) {
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return parseETDateTime(`${date}T${hh}:${mm}`);
}

// ── Eligibility ──────────────────────────────────────────────────────────
async function closeStaleRows(digits, now, conn = db) {
  const phoneMatch = ["RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ?", [digits]];
  await conn('lead_callback_requests').where({ state: 'asked' }).whereRaw(...phoneMatch)
    .where('created_at', '<', new Date(now.getTime() - ANSWER_WINDOW_MS))
    .update({ state: 'cancelled', updated_at: now });
}

async function sentKindRecently({ digits, kind, now }, conn = db) {
  return conn('lead_callback_requests')
    .where({ kind })
    .whereRaw("RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ?", [digits])
    .where('created_at', '>=', new Date(now.getTime() - ONE_PER_KIND_WINDOW_MS))
    // A claim still settling (NULL) counts: only a text that provably never left does not.
    .whereRaw("send_outcome IS DISTINCT FROM 'not_sent'")
    .first('id');
}

async function newestLead(customerId) {
  return db('leads')
    .where({ customer_id: customerId })
    .whereNull('deleted_at')
    .orderBy('created_at', 'desc')
    .first('id', 'lead_type', 'service_interest', 'estimate_id', 'created_at', 'extracted_data');
}

function parseExtractedData(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Website quote forms normally mint a `form_submission` lead, EXCEPT when a
// voicemail lead attached via prefill/phone match (lead-webhook.js preserves
// `lead_type: 'voicemail'` for attribution and stamps durable
// `form_submitted_at` + `form_service_interest` into extracted_data so later
// wizard stages overwriting `stage` do not erase the submitted service).
function formAwareSubmissionContext(lead) {
  if (!lead) return null;
  if (lead.lead_type === 'form_submission') {
    return { serviceLabel: lead.service_interest, submittedAt: lead.created_at };
  }
  if (lead.lead_type === 'voicemail') {
    const extracted = parseExtractedData(lead.extracted_data);
    const hasFormAttachment = Boolean(extracted?.form_submitted_at) || extracted?.stage === 'lead_webhook_received';
    if (hasFormAttachment && extracted.existing_customer_attach !== true) {
      return {
        serviceLabel: extracted.form_service_interest
          || (extracted.stage === 'lead_webhook_received' ? extracted.service_interest : null)
          || null,
        submittedAt: extracted.form_submitted_at || lead.created_at,
      };
    }
  }
  return null;
}

async function hasNewerFormSubmission({ customerId, digits, leadCreatedAt, now }) {
  const leadAt = new Date(leadCreatedAt);
  // A repeat form from an existing lead logs a customer_interactions note
  // without creating a new lead row or sending a second quote SMS.
  const repeatNote = await db('customer_interactions')
    .where({ customer_id: customerId, subject: 'Form submission (existing customer)' })
    .where('created_at', '>', leadAt)
    .where('created_at', '<=', now)
    .first('id');
  if (repeatNote) return true;
  const cutoff = new Date(leadAt.getTime() + REPEAT_FORM_GRACE_MS);
  const row = await db('sms_log')
    .modify(excludeUnresolvedSendReservations)
    .where({ direction: 'outbound' })
    .whereRaw("RIGHT(regexp_replace(to_phone, '[^0-9]', '', 'g'), 10) = ?", [digits])
    .where('message_body', 'like', '%Reply CALL%')
    .where('created_at', '>', cutoff)
    .where('created_at', '<=', now)
    .whereRaw("COALESCE(status, '') NOT IN ('failed', 'undelivered')")
    .first('id');
  return Boolean(row);
}

function formAwareTextBody({ customer, lead, now = new Date() }) {
  if (!customer || !lead) return null;
  // Current/former customer quote forms do not create a new lead row, so the
  // newest lead row could belong to an older inquiry. Fail closed.
  if (CUSTOMER_OR_FORMER_STAGES.includes(customer.pipeline_stage)) return null;
  // Only echo explicit website form submissions (including voicemail leads that
  // received an attached website form submission — never bare call/manual leads).
  const formCtx = formAwareSubmissionContext(lead);
  if (!formCtx || !formCtx.serviceLabel || !formCtx.submittedAt) return null;
  // Never close an open address ask or accept city-only address_line1 values.
  if (customer.lead_intake_status === 'awaiting_address') return null;
  if (!STREET_NUMBER_RE.test(String(customer.address_line1 || ''))) return null;
  const leadAt = new Date(formCtx.submittedAt);
  if (Number.isNaN(leadAt.getTime())) return null;
  if (now.getTime() - leadAt.getTime() > FORM_AWARE_MAX_LEAD_AGE_MS) return null;
  const key = String(formCtx.serviceLabel).trim().replace(/\s+/g, ' ');
  if (!Object.prototype.hasOwnProperty.call(FORM_SERVICE_PHRASES, key)) return null;
  return `Great, we can handle it by text! We have your request for ${FORM_SERVICE_PHRASES[key]}. Anything specific you're seeing or want us to know?`;
}

// ── Sending ──────────────────────────────────────────────────────────────
// `requireState`: the send goes only if the request still has this state,
// held under a row lock through the provider request (inside the consent lock).
async function sendFollowup({ customer, phone, body, kind, requestId, requireState = null }) {
  const { sendCustomerMessage } = require('./messaging/send-customer-message');
  const { isRealProviderSend, isAmbiguousProviderOutcome } = require('./sms-auto-send');
  let result;
  try {
    result = await sendCustomerMessage({
      to: phone,
      body,
      channel: 'sms',
      audience: 'lead',
      purpose: 'conversational',
      customerId: customer.id,
      identityTrustLevel: 'phone_matches_customer',
      entryPoint: 'lead_call_text_followup',
      // Every follow-up dispatches inside the shared SMS consent lock (the
      // STOP and preference writers' own), so a STOP that lands meanwhile
      // wins. With requireState the request row is also locked through the
      // provider request: a TEXT that cancels it waits, so a text never goes
      // for a changed request.
      withSmsHandoff: (dispatch) => withSmsConsentLock(db, { phone, customerId: customer.id }, async (trx) => {
        if (requireState) {
          const row = await trx('lead_callback_requests').where({ id: requestId }).forUpdate().first('state');
          if (row?.state !== requireState) {
            return { ok: false, code: 'LEAD_CALLBACK_CHANGED', reason: 'the call request changed before the text went out' };
          }
        }
        return dispatch(trx);
      }),
      metadata: {
        original_message_type: 'auto_reply',
        templateKey: `${ENTRY_POINT}_${kind}`,
        leadCallbackRequestId: requestId,
      },
    });
  } catch (err) {
    result = err?.providerOutcome && typeof err.providerOutcome === 'object' ? err.providerOutcome : null;
    if (!result) {
      logger.warn(`[lead-call-text-followup] send threw for customer ${customer.id} (${errCode(err)})`);
      return 'uncertain';
    }
  }
  if (result?.sent && isRealProviderSend(result)) return 'sent';
  if (isAmbiguousProviderOutcome(result)) return 'uncertain';
  return 'not_sent';
}

const BELL_RETRY_DELAYS_MS = [0, 2000, 10000];

// One Leads bell per request, tried 3 times; only a written, deduped or
// deliberately held row counts (the ring's own rule, lead-call-reply-ring.js).
async function raiseLeadBell({ customer, leadId, requestId, why, actions = null, key = 'lead-call-text-followup', bannerKind = null }, delaysMs = BELL_RETRY_DELAYS_MS) {
  const { raiseAdminAlert } = require('./admin-alert-compose');
  const { fitAction } = require('./admin-alert-names');
  const { _test: { bellSettled } } = require('./lead-call-reply-ring');
  const spec = {
    area: 'Leads',
    action: fitAction('Leads', fullName(customer), actions || [(who) => `call ${who} back`, (who) => `call ${who}`]),
    why,
    severity: 'needs-you',
    link: leadId ? `/admin/leads?lead=${leadId}` : `/admin/customers?customerId=${encodeURIComponent(customer.id)}`,
    subject: leadId ? { type: 'lead', id: String(leadId) } : { type: 'customer', id: String(customer.id) },
    doneWhen: 'lead_contacted',
    who: 'person',
    contact: true,
    // Call: the lead page's own Call (alert-call-button.js, GATE_ALERT_CALL_BUTTON).
    buttons: require('./alert-call-button').callButtons({ customerId: customer.id }),
  };
  for (const delay of delaysMs) {
    if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
    try {
      const result = await raiseAdminAlert('lead', spec, {
        bell: true,
        dedupeKey: `${key}:${requestId}`,
        ...(bannerKind ? { bannerKind } : {}),
        metadata: { leadId, customerId: customer.id, leadCallbackRequestId: requestId },
      });
      if (bellSettled(result)) return true;
    } catch (err) {
      logger.warn(`[lead-call-text-followup] bell try failed for customer ${customer.id} (${errCode(err)})`);
    }
  }
  logger.error(`[lead-call-text-followup] bell not delivered for customer ${customer.id} after ${delaysMs.length} tries (request ${requestId})`);
  return false;
}

async function syncCallbackReminderBlock({ request, customer, scheduledFor }) {
  try {
    const { upsertLeadCallbackReminderBlock } = require('./schedule-block-reminders');
    await upsertLeadCallbackReminderBlock({
      requestId: request?.id,
      customerName: fullName(customer),
      phone: request?.phone || customer?.phone || null,
      scheduledFor,
    });
  } catch (err) {
    logger.warn(`[lead-call-text-followup] callback reminder block sync failed for request ${request?.id} (${errCode(err)})`);
  }
}

async function removeCallbackReminderBlocks(requestIds) {
  if (!requestIds?.length) return;
  try {
    const { deleteLeadCallbackReminderBlocks } = require('./schedule-block-reminders');
    await deleteLeadCallbackReminderBlocks(requestIds);
  } catch (err) {
    logger.warn(`[lead-call-text-followup] callback reminder block cleanup failed (${errCode(err)})`);
  }
}

async function cancelOpenCallRequestsForText(trx, kind, phoneMatch, now) {
  if (kind !== 'text_reply') return [];
  const rows = await trx('lead_callback_requests')
    .whereIn('state', ['asked', 'scheduled'])
    .where({ kind: 'call_request' })
    .whereRaw(...phoneMatch)
    .update({ state: 'cancelled', updated_at: now })
    .returning('id');
  return (rows || []).map((r) => (r && typeof r === 'object' ? r.id : r)).filter(Boolean);
}

// Settles only a row still in the claimed state: a TEXT answer or a
// daytime CALL that cancelled it while our text was going out wins.
async function settleSend(requestId, outcome, { sentState, now }) {
  await db('lead_callback_requests').where({ id: requestId, state: 'asked' }).update({
    send_outcome: outcome,
    state: outcome === 'not_sent' ? 'cancelled' : sentState,
    updated_at: now,
  });
  if (outcome !== 'not_sent') {
    await db('lead_callback_requests').where({ id: requestId }).whereNot({ state: 'asked' }).whereNull('send_outcome')
      .update({ send_outcome: outcome, updated_at: now });
  }
}

async function resolveTextReplyBody({ customer, lead, digits, now }) {
  try {
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('leadTextFormAwareReply')) return null;
    const candidate = formAwareTextBody({ customer, lead, now });
    if (!candidate) return null;
    const formCtx = formAwareSubmissionContext(lead);
    const anchorAt = formCtx?.submittedAt || lead.created_at;
    if (await hasNewerFormSubmission({ customerId: customer.id, digits, leadCreatedAt: anchorAt, now })) return null;
    return candidate;
  } catch (err) {
    logger.warn(`[lead-call-text-followup] form-aware lookup failed for customer ${customer?.id} (${errCode(err)})`);
    return null;
  }
}

async function syncIntakeStatusAfterTextReply({ customer, lead, formAwareBody, now }) {
  if (CUSTOMER_OR_FORMER_STAGES.includes(customer.pipeline_stage)) return;
  if (formAwareBody) {
    // Only stamp estimate_drafted when a linked draft exists; otherwise clear
    // intake to null so diagnostic replies route directly to the normal Inbox
    // without falsely claiming a draft exists. Never overwrite awaiting_address.
    const nextStatus = lead?.estimate_id ? 'estimate_drafted' : null;
    await db('customers').where({ id: customer.id })
      .where((q) => q.whereNull('lead_intake_status').orWhere('lead_intake_status', 'awaiting_service'))
      .update({ lead_intake_status: nextStatus, updated_at: now });
  } else {
    await db('customers').where({ id: customer.id })
      .where((q) => q.whereNull('lead_intake_status').orWhere('lead_intake_status', 'awaiting_address'))
      .update({ lead_intake_status: 'awaiting_service', updated_at: now });
  }
}

// ── Flows ────────────────────────────────────────────────────────────────
async function startFollowup({ customer, fromPhone, smsLogId, kind, now }) {
  const digits = phoneDigits(fromPhone);
  const { leadTextBlocker } = require('./lead-call-reply-ring');
  const blocker = await leadTextBlocker({ customer, digits, now });
  if (blocker) return { action: 'none', reason: blocker };
  const lead = await newestLead(customer.id);
  const leadId = lead?.id || null;

  // The once-a-day check and the claim share one per-phone lock, and the
  // claim commits before the text goes out: a second handler for the same
  // phone waits, then finds this row (in flight or sent) and stops.
  const claim = await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${ENTRY_POINT}:${digits}`]);
    const phoneMatch = ["RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ?", [digits]];
    // A TEXT answer replaces an open night ask: the lead chose text instead.
    // Closed even when no new text goes out, so their next reply reaches intake.
    // A booked call is cancelled the same way: the lead switched to text.
    const cancelledCallIds = await cancelOpenCallRequestsForText(trx, kind, phoneMatch, now);
    if (await sentKindRecently({ digits, kind, now }, trx)) return { reason: 'sent_today', cancelledCallIds };
    const open = await trx('lead_callback_requests').whereIn('state', ['asked', 'scheduled']).whereRaw(...phoneMatch).first('id');
    if (open) return { reason: 'open_followup', cancelledCallIds };
    const [row] = await trx('lead_callback_requests').insert({
      customer_id: customer.id,
      lead_id: leadId,
      phone: fromPhone,
      kind,
      state: 'asked',
      request_sms_log_id: smsLogId,
      target_date: kind === 'call_request' ? targetDateFor(now) : null,
    }).returning(['id']);
    return { requestId: row.id, cancelledCallIds };
  });
  await removeCallbackReminderBlocks(claim.cancelledCallIds);
  if (!claim.requestId) return { action: 'none', reason: claim.reason };
  const { requestId } = claim;

  const formAwareBody = kind === 'text_reply'
    ? await resolveTextReplyBody({ customer, lead, digits, now })
    : null;
  const body = kind === 'text_reply' ? (formAwareBody || TEXT_REPLY_BODY) : afterHoursCallBody(now);
  // The time question goes only while its request is still open: a TEXT that
  // cancelled it first wins, and that is a choice, not a failed send.
  const outcome = await sendFollowup({ customer, phone: fromPhone, body, kind, requestId, requireState: kind === 'call_request' ? 'asked' : null });
  const cancelledFirst = kind === 'call_request' && outcome === 'not_sent'
    && (await db('lead_callback_requests').where({ id: requestId }).first('state'))?.state === 'cancelled';
  await settleSend(requestId, outcome, { sentState: kind === 'text_reply' ? 'done' : 'asked', now });
  if (kind === 'text_reply' && outcome !== 'not_sent') {
    await syncIntakeStatusAfterTextReply({ customer, lead, formAwareBody, now });
  }
  if (outcome === 'not_sent' && !cancelledFirst) {
    await raiseLeadBell({
      customer, leadId, requestId,
      why: kind === 'text_reply'
        ? 'Replied TEXT to our lead text; our reply asking which service did not send.'
        : 'Replied CALL after 8 PM; our text asking for a call time did not send.',
    });
  }
  return { action: kind === 'text_reply' ? 'text_reply_sent' : 'time_asked', outcome };
}

// Books the first free slot at or after `minutes` on the request's day.
async function bookSlot(request, minutes, now) {
  for (let m = minutes; m <= LAST_SLOT_MINUTES; m += SLOT_MINUTES) {
    const at = slotInstant(request.target_date, m);
    if (at <= now) continue;
    try {
      const updated = await db('lead_callback_requests').where({ id: request.id, state: 'asked' })
        .update({ state: 'scheduled', scheduled_for: at, updated_at: now });
      return updated ? at : null;
    } catch (err) {
      if (err?.code !== '23505') throw err; // the slot is held: try the next one
    }
  }
  return null;
}

// target_date is a DATE: pg hands it back as midnight UTC, which ET would
// read as the day before. dateOnlyString keeps the calendar day.
function dateText(value) {
  return dateOnlyString(value) || '';
}

async function answerTimeAsk({ customer, request, body, smsLogId, now }) {
  const { whyWithQuote } = require('./admin-alert-names');
  // The first answer claims the ask; a second text handled at the same time
  // (or a later correction) changes nothing and raises nothing.
  const claimed = await db('lead_callback_requests').where({ id: request.id, state: 'asked' }).whereNull('answer_text')
    .update({ answer_sms_log_id: smsLogId, answer_text: String(body).slice(0, 500), updated_at: now });
  if (!claimed) return { action: 'none', reason: 'already_answered' };
  // Only a request still open goes to the owner: one a TEXT or the ring
  // cancelled meanwhile needs no call.
  const toOwner = async (why) => {
    const moved = await db('lead_callback_requests').where({ id: request.id, state: 'asked' }).update({ state: 'needs_owner', updated_at: now });
    if (!moved) return { action: 'none', reason: 'cancelled' };
    await raiseLeadBell({ customer, leadId: request.lead_id, requestId: request.id, why });
    return { action: 'owner_bell' };
  };

  // "tomorrow at 10" sent on the booked day itself means the day after: a
  // day we did not ask about, so a person picks it.
  if (/\b(?:tomorrow|tmrw|tmr)\b/i.test(body) && etDateString(now) >= dateText(request.target_date)) {
    return toOwner(whyWithQuote({ lead: 'Asked for a call; their reply names another day: ', quote: String(body).trim() }));
  }
  const parsed = parseCallTimeForDay(body, etDateString(now) === dateText(request.target_date));
  if (!parsed) return toOwner(whyWithQuote({ lead: 'Asked for a call; their time reply: ', quote: String(body).trim() }));
  const asked = formatETTime(slotInstant(dateText(request.target_date), parsed.minutes));
  if (parsed.minutes < FIRST_SLOT_MINUTES || parsed.minutes > LAST_SLOT_MINUTES) {
    return toOwner(`Asked for a call at ${asked}, outside 8 AM to 8 PM; pick a time with them.`);
  }
  // Round up to the slot grid: 10:05 books 10:15.
  const start = Math.ceil(parsed.minutes / SLOT_MINUTES) * SLOT_MINUTES;
  const booked = await bookSlot({ ...request, target_date: dateText(request.target_date) }, start, now);
  if (!booked) return toOwner(`Asked for a call at ${asked}; no call slot is free after that time.`);
  await syncCallbackReminderBlock({ request, customer, scheduledFor: booked });

  const dayWord = etDateString(booked) === etDateString(now) ? 'today' : 'tomorrow';
  const confirm = `You're all set. We'll call you ${dayWord} at ${formatETTime(booked)}.`;
  const outcome = await sendFollowup({ customer, phone: request.phone, body: confirm, kind: 'call_confirm', requestId: request.id, requireState: 'scheduled' });
  const still = await db('lead_callback_requests').where({ id: request.id }).first('state');
  if (still?.state === 'cancelled') {
    await removeCallbackReminderBlocks([request.id]);
  }
  if (outcome === 'not_sent' && still?.state === 'scheduled') {
    await raiseLeadBell({ customer, leadId: request.lead_id, requestId: request.id, why: `Call booked for ${formatETTime(booked)}; our confirmation text did not send.` });
  }
  return { action: 'booked', scheduledFor: booked, outcome };
}

/**
 * True when this sender has an open time ask: the SMS webhook then keeps the
 * text away from the lead-intake machine (which could read "10 AM works" as
 * an address) and leaves it to handleLeadReply. Never throws.
 */
async function hasOpenTimeAsk({ customer, fromPhone, now = new Date() }) {
  try {
    if (!customer?.id) return false;
    const digits = phoneDigits(fromPhone);
    if (digits.length !== 10) return false;
    const open = await db('lead_callback_requests')
      .where({ state: 'asked', kind: 'call_request', customer_id: customer.id })
      .whereNull('answer_text')
      .whereRaw("RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ?", [digits])
      .where('created_at', '>=', new Date(now.getTime() - ANSWER_WINDOW_MS))
      .first('id');
    return !!open;
  } catch (err) {
    logger.warn(`[lead-call-text-followup] open-ask check failed for customer ${customer?.id} (${errCode(err)})`);
    return false;
  }
}

/**
 * Called by the SMS webhook after the ack for every inbound text the intake
 * machine did not consume. Returns { action, ... }. Never throws.
 */
async function handleLeadReply({ customer, body, fromPhone, smsLogId = null, now = new Date() }) {
  try {
    if (!customer?.id || !String(body || '').trim()) return { action: 'none', reason: 'no_input' };
    if (!/^\+1\d{10}$/.test(String(fromPhone || ''))) return { action: 'none', reason: 'bad_phone' };
    const digits = phoneDigits(fromPhone);
    await closeStaleRows(digits, now);

    const choice = parseCallTextReply(body);
    if (choice === 'text') return startFollowup({ customer, fromPhone, smsLogId, kind: 'text_reply', now });
    if (choice === 'call') {
      // A daytime CALL is the ring's: it closes an open time ask once it rings.
      if (inCallHours(now)) return { action: 'none', reason: 'ring_handles_day_call' };
      return startFollowup({ customer, fromPhone, smsLogId, kind: 'call_request', now });
    }

    const open = await db('lead_callback_requests')
      .where({ state: 'asked', kind: 'call_request', customer_id: customer.id })
      .whereNull('answer_text')
      .whereRaw("RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ?", [digits])
      // NULL = our question is still settling: an answer that fast still counts.
      .whereRaw("COALESCE(send_outcome, '') <> 'not_sent'")
      .orderBy('created_at', 'desc')
      .first();
    if (!open) return { action: 'none', reason: 'no_open_ask' };
    // Still a lead? A row that became a customer since the question closes,
    // unless the question answered our current-customer quote text.
    const { customerBlocker } = require('./lead-call-reply-ring');
    if (await customerBlocker({ customer, digits, asOf: open.created_at })) {
      await db('lead_callback_requests').where({ id: open.id, state: 'asked' }).update({ state: 'cancelled', updated_at: now });
      return { action: 'none', reason: 'existing_customer' };
    }
    return answerTimeAsk({ customer, request: open, body, smsLogId, now });
  } catch (err) {
    logger.error(`[lead-call-text-followup] failed for customer ${customer?.id} (${errCode(err)})`);
    return { action: 'none', reason: 'error' };
  }
}

module.exports = {
  handleLeadReply,
  hasOpenTimeAsk,
  parseCallTime,
  ENTRY_POINT,
  TEXT_REPLY_BODY,
  NIGHT_CALL_BODY,
  EARLY_MORNING_CALL_BODY,
  FORM_SERVICE_PHRASES,
  _test: { targetDateFor, slotInstant, bookSlot, dateText, formAwareTextBody, formAwareSubmissionContext, afterHoursCallBody, parseCallTimeForDay },
  // For lead-callback-scheduler.js (part 2b): the same send, bell, and block cleanup rules.
  _shared: { sendFollowup, raiseLeadBell, removeCallbackReminderBlocks },
};
