/**
 * Inbound Praise Classifier & 1-Tap Review Approval Card (GATE_REVIEW_PRAISE_CARD).
 *
 * Owner ruling 2026-12-18 ("do all" + "flipoped and go", Fable 5.2 advised):
 * - Dark by default behind GATE_REVIEW_PRAISE_CARD (strict 'true').
 * - Deterministic pre-filter skips short courtesy ("OK"/"Thanks"), complaints,
 *   and open billing/scheduling questions at $0 before any LLM call.
 * - Haiku 5.5 classifier (thinking OFF, maxTokens: 120, deduped per sms_log.id,
 *   50 calls/ET day hard cap) confirms genuine customer praise with no open ask.
 * - 5 pre-verified static 1-segment GSM-7 templates ($0 drafting); tracked review
 *   link is server-locked outside the editable text box on Approve & Send.
 * - Phone alert via raiseAdminAlert + inline 1-tap card in Messages & Customer 360:
 *   red warnings on unpaid bills or open stops, 90-day per-customer praise cap,
 *   cancels any pending Day-5/Day-8 ask on Approve & Send, and expires untouched
 *   cards (24h fallback when behind a check-in sequence; 48h unsolicited).
 */
const { TEXT_POLICIES } = require('../config/models');
const { dispatchWithFallback } = require('./llm/call');
const { countSegments } = require('./messaging/segment-counter');
const { normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
const { firstNameFrom } = require('./customer-contact');
const { phoneIdentityKey } = require('../utils/phone');
const logger = require('./logger');

const PRAISE_CARD_CATEGORY = 'review_praise_card';
const PRAISE_DEDUPE_PREFIX = 'review_praise_card:sms:';
// 50 a day across restarts and servers. If the count cannot be read, no paid call is made.
const CLASSIFIER_CAP = { bucket: 'review-praise-classifier', defaultMax: 50, failClosed: true };
const PRAISE_COOLDOWN_DAYS = 90;
const UNSOLICITED_EXPIRY_HOURS = 48;
const CHECKIN_FALLBACK_HOURS = 24;
const CLAIM_LEASE_MS = 2 * 60 * 1000; // crashed/interrupted approval claims auto-recover after 2 min

// 5 pre-verified static templates ($0 drafting). Every template + 12-char name
// + "\n\nhttps://portal.wavespestcontrol.com/l/12345" fits 1 GSM-7 segment (<=160).
const PRAISE_TEMPLATES = Object.freeze([
  {
    id: 'praise_quick',
    label: 'Quick',
    body: 'Hi {first}, glad to hear that! Got 20 seconds to share how it went with Waves?',
  },
  {
    id: 'praise_warm',
    label: 'Warm',
    body: 'Thanks so much, {first}! Hearing that makes our day. Mind dropping a quick note?',
  },
  {
    id: 'praise_neighbor',
    label: 'Neighbor',
    body: 'So glad things look good, {first}! Mind sharing a quick line for neighbors?',
  },
  {
    id: 'praise_short',
    label: 'Short',
    body: 'Awesome news, {first}! Mind sharing a quick review for Waves when you get a sec?',
  },
  {
    id: 'praise_appreciate',
    label: 'Appreciative',
    body: 'Appreciate you saying that, {first}! Would you mind sharing your experience?',
  },
]);

const PRAISE_TEMPLATE_BY_ID = Object.fromEntries(PRAISE_TEMPLATES.map((t) => [t.id, t]));

const REACTION_RE = /^(?:Liked|Loved|Laughed at|Emphasized|Disliked|Questioned)\s+["\u201c]/i;
const AUTO_RESPONDER_RE = /\b(?:operations?\s+hours\s+are|business\s+hours\s+are|auto-?reply|out\s+of\s+(?:the\s+)?office|leave\s+us\s+your\s+name\s+and\s+a\s+message)\b/i;

const BARE_COURTESY_RE = /^(?:ok(?:ay)?|k|kk|yes|yep|yeah|yup|no|nope|sure|thanks?(?:\s+you)?(?:\s+so\s+much)?|ty|thx|got\s+it|sounds\s+good|great|awesome|perfect|cool|will\s+do|see\s+you(?:\s+then)?|appreciated?)[.!?\s]*$/i;

const COMPLAINT_OR_ISSUE_RE = /\b(?:still\s+(?:seeing|have|having|getting|a\s+problem)|not\s+working|didn'?t\s+work|never\s+showed|no\s+show|cancel(?:led|ed|ing)?|refund|overcharg|double\s+charg|wrong\s+amount|damage[ds]?|broke|broken|stained|dead\s+(?:tree|plant|shrub|grass|lawn)|brown\s+(?:spot|patch|grass)|terrible|horrible|worst|unhappy|upset|mad|angry|frustrat|disappoint|complaint|missed\s+(?:the|my|our)|forgot\s+to|left\s+(?:the\s+)?gate\s+open|(?:bugs?|ants?|roaches?|bed\s*bugs?|rats?|mice|fleas?)\s+(?:are\s+)?back|made\s+me\s+sick|sold\s+our\s+house|moving\s+out|decided\s+to\s+try|other\s+company|haven'?t\s+seen\s+a\s+report)\b/i;

const OPEN_QUESTION_RE = /\b(?:can\s+you|could\s+you|would\s+you|when\s+(?:are|will|is|can)|what\s+time|how\s+much|reschedule|move\s+(?:my|our|the)\s+(?:visit|appointment|service)|change\s+(?:my|our|the)\s+(?:day|date|time|card|payment)|invoice|bill(?:ing)?|charge\s+my|autopay|auto\s*pay|pay\s+(?:my|the)|quote|estimate|price|cost|come\s+back|re-?service|skip\s+(?:this|next)|pause|stop\s+(?:all\s+)?(?:pest|lawn|service)|call\s+me|give\s+me\s+a\s+call|just\s+(?:wanted\s+to\s+)?confirm(?:ing)?|for\s+confirming|lockbox|clean\/sanitize|remove\s+the\s+traps|stick\s+to\s+email|heads\s+up\s+by\s+text)\b/i;

const SUBSTANTIVE_PRAISE_RE = /\b(?:all\s+(?:clear|quiet|gone)|no\s+more\s+(?:ants?|bugs?|roaches?|rats?|mice|fleas?|wasps?|bees?|spiders?|mosquit|daubers?|activity|issues?|problems?)|(?:ants?|bugs?|roaches?|rats?|mice|fleas?|wasps?|bees?|spiders?|mosquit\w*|daubers?)\s+(?:just\s+|are\s+|have\s+)?(?:gone|disappeared|cleared|all\s+gone)|haven'?t\s+seen\s+(?:a\s+one|any|a\s+single)|worked\s+(?:great|well|wonders|like\s+a\s+charm)|very\s+effective|seems\s+(?:very\s+)?effective|looks?\s+(?:great|good|amazing|awesome|wonderful|fantastic|so\s+much\s+better|much\s+better)|everything\s+(?:was|is|looks?)\s+(?:great|excellent|awesome|wonderful|amazing|clear|quiet)|(?:great|awesome|amazing|wonderful|fantastic|excellent|outstanding|phenomenal|superb|stellar)\s+(?:job|work|service|tech|technician|team|crew|experience)|did\s+(?:a\s+|an\s+)?(?:great|awesome|amazing|wonderful|fantastic|excellent|thorough)\s+job|highly\s+recommend|love\s+(?:waves|you\s+guys|your\s+(?:service|team|company))|(?:so|very|super|really)\s+(?:happy|pleased|impressed|satisfied|grateful)|thank\s+you\s+so\s+much\s+for\s+(?:coming|taking\s+care|getting|helping|the\s+great|your\s+great)|appreciate\s+(?:you|you\s+guys|you\s+man|all\s+you)|best\s+(?:pest|lawn|service|company)|so\s+(?:polite|friendly|professional|thorough|courteous|helpful|kind|knowledgeable))\b/i;

// The one link in the text is ours, added after this check: no other web address, and no {placeholder} the sender fills in.
const LINK_OR_PLACEHOLDER_RE = /[{}]|\b[a-z0-9-]+\.(?:com|net|org|io|co|us|info|biz|ly|me|app)\b/i;

const BANNED_CUSTOM_COPY_RE = /\b(?:google\s+review|5[\s-]*star|five[\s-]*star|positive\s+review|if\s+you(?:'re|\s+are)\s+happy|discount|credit|gift\s*card|free\s+visit|waves\s+pest\s+control)\b/i;

const CLASSIFIER_SYSTEM_PROMPT = [
  'Classify an inbound customer SMS to a local pest & lawn service (Waves).',
  'Return JSON only: {"is_praise": true|false, "has_open_question": true|false, "reason": "<short reason>"}',
  'Set is_praise=true ONLY when the customer expresses genuine satisfaction, gratitude for good results, or compliments the service/tech.',
  'Set is_praise=false for routine confirmations ("ok", "thanks", "got it", "see you Tuesday"), complaints, mixed feedback, or neutral replies.',
  'Set has_open_question=true if the text ALSO asks about scheduling, rescheduling, billing, invoices, prices, or needs a service callback.',
].join('\n');

/**
 * Deterministic $0 pre-filter (also serves as the offline keyword baseline).
 * Returns { candidate: boolean, reason: string }.
 */
function preScreenPraiseCandidate(rawBody) {
  const text = String(rawBody || '').replace(/\s+/g, ' ').trim();
  if (text.length < 10) return { candidate: false, reason: 'too_short' };
  if (REACTION_RE.test(text)) return { candidate: false, reason: 'tapback_reaction' };
  if (AUTO_RESPONDER_RE.test(text)) return { candidate: false, reason: 'auto_responder' };
  if (BARE_COURTESY_RE.test(text)) return { candidate: false, reason: 'bare_courtesy' };
  if (/^stop\b|^unsubscribe\b/i.test(text)) return { candidate: false, reason: 'opt_out' };
  if (COMPLAINT_OR_ISSUE_RE.test(text)) return { candidate: false, reason: 'complaint_or_issue' };
  if (OPEN_QUESTION_RE.test(text)) return { candidate: false, reason: 'open_billing_or_schedule' };
  if (text.includes('?') && /\b(?:when|where|why|how|what|who|can|could|will|did|do|does|is|are)\b/i.test(text)) {
    return { candidate: false, reason: 'open_question' };
  }
  if (!SUBSTANTIVE_PRAISE_RE.test(text)) return { candidate: false, reason: 'no_praise_signal' };
  return { candidate: true, reason: 'praise_signal' };
}

function parseClassifierJson(raw) {
  if (raw && typeof raw === 'object') return raw;
  const match = String(raw || '').match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

async function invokePraiseClassifierModel(body, invokeModel) {
  const clipped = String(body || '').slice(0, 400);
  const raw = invokeModel
    ? await invokeModel({ system: CLASSIFIER_SYSTEM_PROMPT, text: clipped })
    : await dispatchWithFallback(TEXT_POLICIES.reviewPraiseClassifier, {
      system: CLASSIFIER_SYSTEM_PROMPT,
      text: clipped,
      jsonMode: true,
      maxTokens: 120,
      timeoutMs: 6000,
      laneId: 'review_praise_classifier',
      promptVersion: 'v1',
    });
  return parseClassifierJson(raw?.parsed ?? raw?.text ?? raw);
}

async function classifyInboundPraise({ body, invokeModel = null } = {}) {
  const pre = preScreenPraiseCandidate(body);
  if (!pre.candidate) return { isPraise: false, hasOpenQuestion: false, reason: pre.reason, usedModel: false };
  if (!(await require('../middleware/public-llm-shared-cap').consumeSharedDailyCap(CLASSIFIER_CAP)).allowed) {
    return { isPraise: false, hasOpenQuestion: false, reason: 'daily_cap_reached', usedModel: false };
  }
  try {
    const parsed = await invokePraiseClassifierModel(body, invokeModel);
    const isPraise = parsed?.is_praise === true;
    const hasOpenQuestion = parsed?.has_open_question === true;
    return {
      isPraise: isPraise && !hasOpenQuestion,
      hasOpenQuestion,
      reason: String(parsed?.reason || (isPraise ? 'praise' : 'not_praise')).slice(0, 120),
      usedModel: true,
    };
  } catch (err) {
    logger.warn(`[review-praise-card] classifier failed: ${err.message}`);
    return { isPraise: false, hasOpenQuestion: false, reason: 'classifier_error', usedModel: true };
  }
}

function renderPraiseTemplate(templateId, firstName = '') {
  const tpl = PRAISE_TEMPLATE_BY_ID[templateId] || PRAISE_TEMPLATES[0];
  const first = firstNameFrom(firstName) || 'there';
  return tpl.body.replace(/\{first\}/g, first);
}

function renderAllPraiseTemplates(firstName = '') {
  return PRAISE_TEMPLATES.map((t) => ({
    id: t.id,
    label: t.label,
    body: renderPraiseTemplate(t.id, firstName),
  }));
}

function validatePraiseApprovalCopy(rawCopy) {
  const cleaned = normalizeGsmPunctuation(String(rawCopy || '').replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim());
  if (cleaned.length < 10) return { ok: false, error: 'Message is too short.' };
  if (LINK_OR_PLACEHOLDER_RE.test(cleaned)) return { ok: false, error: 'Take out the web address or { } — the review link is added for you.' };
  if (BANNED_CUSTOM_COPY_RE.test(cleaned)) {
    return { ok: false, error: 'Keep the message natural — avoid "Google review", "5-star", discounts, or full company name.' };
  }
  const sampleWithLink = `${cleaned}\n\nhttps://portal.wavespestcontrol.com/l/12345678901`;
  const seg = countSegments(sampleWithLink);
  if (seg.encoding !== 'GSM_7' || seg.segmentCount > 1) {
    return { ok: false, error: 'Keep copy under 110 plain characters so the text + link stay 1 SMS segment.' };
  }
  return { ok: true, clean: cleaned };
}

async function loadCustomerWarnings(db, customerId, now = new Date()) {
  let hasUnpaidBill = false;
  let hasOpenStop = false;
  try {
    const { openBalanceInvoices } = require('./open-balance');
    const open = await openBalanceInvoices(customerId, { database: db });
    hasUnpaidBill = Array.isArray(open) && open.length > 0;
  } catch { /* non-fatal warning lookup */ }
  try {
    const openStop = await db('scheduled_services')
      .where({ customer_id: customerId })
      .whereIn('status', ['en_route', 'on_site'])
      .first('id');
    const openReq = openStop ? null : await db('service_requests')
      .where({ customer_id: customerId })
      .whereNotIn('status', ['completed', 'closed', 'cancelled', 'resolved', 'declined'])
      .first('id');
    hasOpenStop = Boolean(openStop || openReq);
  } catch { /* non-fatal warning lookup */ }
  return { hasUnpaidBill, hasOpenStop, checkedAt: now.toISOString() };
}

async function hasPraiseCardWithinCooldown(db, customerId, now = new Date()) {
  const since = new Date(now.getTime() - PRAISE_COOLDOWN_DAYS * 86400000);
  const leaseCutoff = new Date(now.getTime() - CLAIM_LEASE_MS);
  const sentAlert = await db('notifications')
    .where({ recipient_type: 'admin', category: PRAISE_CARD_CATEGORY })
    .whereRaw("metadata->>'customerId' = ?", [String(customerId)])
    .where((qb) => {
      qb.where((done) => done.whereIn('resolution', ['praise_sent', 'praise_queued']).andWhere('done_at', '>=', since))
        .orWhere((claiming) => claiming.where({ resolution: 'praise_claiming' }).andWhere('done_at', '>=', leaseCutoff));
    })
    .first('id');
  if (sentAlert) return true;
  const sentReq = await db('review_requests')
    .where({ customer_id: customerId })
    .where('template_key', 'like', 'praise_%')
    .where((qb) => qb.where('sent_at', '>=', since).orWhere('sms_sent_at', '>=', since))
    .first('id');
  return Boolean(sentReq);
}

function prefsBlockPraiseSms(prefs) {
  return Boolean(prefs && (prefs.review_request === false || prefs.sms_enabled === false || prefs.review_request_channel === 'email'));
}

async function evaluateCustomerPraiseEligibility(db, customer, now = new Date()) {
  if (!customer?.id || customer.deleted_at || customer.has_left_google_review) {
    return { eligible: false, reason: 'already_reviewed_or_deleted' };
  }
  const ReviewService = require('./review-request');
  if (await ReviewService.customerHasLinkedGoogleReview(customer.id).catch(() => false)) {
    return { eligible: false, reason: 'already_reviewed_linked' };
  }
  const prefs = await db('notification_prefs').where({ customer_id: customer.id }).first().catch(() => null);
  if (prefsBlockPraiseSms(prefs)) return { eligible: false, reason: 'opted_out' };
  if (await hasPraiseCardWithinCooldown(db, customer.id, now)) {
    return { eligible: false, reason: 'praise_90d_cap' };
  }
  const gate = await ReviewService.checkUnscheduledAskGates(customer.id, { isAsk: true, allowActiveSequence: true });
  if (!gate?.allowed) return { eligible: false, reason: gate?.outcome || 'ask_gate_blocked' };
  return { eligible: true, reason: null };
}

function sanitizeAlertText(raw, maxLen) {
  return String(raw || '')
    .replace(/!/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

// The person a review text to this customer would reach, only when they are the one who wrote the praise.
async function praiseWriterContact(db, customer, smsLogId) {
  const inbound = await db('sms_log').where({ id: smsLogId, direction: 'inbound' }).first('from_phone');
  const contact = await require('./recipient-optin').resolveServiceContactSmsRecipient(customer);
  const wrote = phoneIdentityKey(inbound?.from_phone);
  return wrote && wrote === phoneIdentityKey(contact?.phone) ? contact : null;
}

async function buildAndRaisePraiseAlert({ db, customer, contact, smsLogId, dedupeKey, body, receivedAt, now }) {
  const warnings = await loadCustomerWarnings(db, customer.id, now);
  const activeSeq = await db('review_sequences').where({ customer_id: customer.id }).whereIn('status', ['active', 'deferred']).first('id').catch(() => null);
  const expiryHours = activeSeq ? CHECKIN_FALLBACK_HOURS : UNSOLICITED_EXPIRY_HOURS;
  const expiresAt = new Date(now.getTime() + expiryHours * 3600000).toISOString();
  const firstName = firstNameFrom(contact.name || customer.first_name || customer.name) || 'Customer';
  const customerName = String(`${customer.first_name || ''} ${customer.last_name || ''}`.trim() || customer.name || firstName);
  const quote = String(body).replace(/\s+/g, ' ').trim().slice(0, 220);

  const { raiseAdminAlert } = require('./admin-alert-compose');
  await raiseAdminAlert(
    PRAISE_CARD_CATEGORY,
    {
      area: 'Comms',
      severity: 'needs-you',
      who: 'person',
      action: sanitizeAlertText(`send review link to ${firstName}`, 50),
      why: sanitizeAlertText(`${firstName} texted positive feedback and has not reviewed Waves yet.`, 110),
      link: `/admin/communications?thread=${encodeURIComponent(customer.id)}`,
      doneWhen: 'praise_sent',
      subject: { type: 'customer', id: customer.id, label: customerName },
    },
    {
      customerId: customer.id,
      bell: true,
      bannerKind: PRAISE_CARD_CATEGORY,
      dedupeKey,
      dedupeOpenOnly: false,
      metadata: {
        customerId: String(customer.id),
        smsLogId,
        quote,
        receivedAt: new Date(receivedAt).toISOString(),
        customerName,
        firstName,
        defaultTemplateId: PRAISE_TEMPLATES[0].id,
        hasActiveCheckinSequence: Boolean(activeSeq),
        expiresAt,
        ...warnings,
        ...(await require('./alert-choice-scope').listedStamp(PRAISE_CARD_CATEGORY)),
      },
    },
  );
  return { created: true, dedupeKey, warnings, expiresAt };
}

function hasValidPraiseInput(customer, smsLogId, body) {
  return Boolean(customer?.id && smsLogId && body);
}

async function handleInboundSmsForPraise({
  db = require('../models/db'),
  customer,
  smsLogId,
  body,
  receivedAt = new Date(),
  now = new Date(),
  invokeModel = null,
  env = process.env,
} = {}) {
  const gates = require('../config/feature-gates');
  if (!gates.reviewPraiseCardLive?.(env)) return { created: false, reason: 'gate_off' };
  if (!hasValidPraiseInput(customer, smsLogId, body)) return { created: false, reason: 'missing_input' };

  const dedupeKey = `${PRAISE_DEDUPE_PREFIX}${smsLogId}`;
  const existing = await db('notifications')
    .where({ recipient_type: 'admin', category: PRAISE_CARD_CATEGORY })
    .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
    .first('id')
    .catch(() => null);
  if (existing) return { created: false, reason: 'already_processed' };

  const elig = await evaluateCustomerPraiseEligibility(db, customer, now);
  if (!elig.eligible) return { created: false, reason: elig.reason };
  const contact = await praiseWriterContact(db, customer, smsLogId);
  if (!contact) return { created: false, reason: 'writer_is_not_recipient' };

  const verdict = await classifyInboundPraise({ body, invokeModel });
  if (!verdict.isPraise) return { created: false, reason: verdict.reason };

  return buildAndRaisePraiseAlert({ db, customer, contact, smsLogId, dedupeKey, body, receivedAt, now });
}

function parseAlertMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function whereOpenOrStaleClaim(qb, leaseCutoff) {
  return qb.where((open) => {
    open.whereNull('done_at').orWhere((stale) => stale.where({ resolution: 'praise_claiming' }).andWhere('done_at', '<', leaseCutoff));
  });
}

async function loadOpenPraiseCardContext(db, alertId, now = new Date()) {
  const leaseCutoff = new Date(now.getTime() - CLAIM_LEASE_MS);
  const alert = await whereOpenOrStaleClaim(
    db('notifications').where({ id: alertId, recipient_type: 'admin', category: PRAISE_CARD_CATEGORY }),
    leaseCutoff,
  ).first();
  if (!alert) return { statusCode: 404, error: 'Praise card is no longer open.' };
  if (!isUnexpiredPraiseAlert(alert, now.getTime())) {
    return { statusCode: 410, error: 'Praise card has expired.' };
  }
  const meta = parseAlertMeta(alert.metadata);
  const customerId = meta.customerId || meta.subject?.id || null;
  const customer = customerId ? await db('customers').where({ id: customerId }).first() : null;
  if (!customer) return { statusCode: 404, error: 'Customer not found.' };
  const elig = await evaluateCustomerPraiseEligibility(db, customer, now);
  if (!elig.eligible) return { statusCode: 409, error: `Cannot send praise review ask (${elig.reason}).` };
  const contact = await praiseWriterContact(db, customer, meta.smsLogId);
  if (!contact) return { statusCode: 409, error: 'This text would go to a different number than the one that wrote. Reply from the conversation instead.' };
  return { alert, meta, customer, contact };
}

function resolveApprovalText(templateId, body, meta, customer) {
  const requested = String(templateId || meta.defaultTemplateId || PRAISE_TEMPLATES[0].id);
  const chosenTemplate = PRAISE_TEMPLATE_BY_ID[requested] ? requested : PRAISE_TEMPLATES[0].id;
  const rawBody = typeof body === 'string' && body.trim()
    ? body
    : renderPraiseTemplate(chosenTemplate, meta.firstName || customer.first_name);
  return { chosenTemplate, check: validatePraiseApprovalCopy(rawBody) };
}

const activeCustomerApprovalClaims = new Set();

async function stopCustomerReviewSequences(db, customerId) {
  const ReviewService = require('./review-request');
  const rows = await db('review_sequences')
    .where({ customer_id: customerId })
    .whereIn('status', ['active', 'deferred'])
    .select('id');
  for (const row of rows) await ReviewService.stopReviewSequence(row.id, 'praise_card_approved');
}

// Closes the card, then stops the customer's scheduled asks. False when those could not be stopped (tried twice).
async function finalizeApprovedPraiseCard(db, alertId, customerId, resolution) {
  await db('notifications')
    .where({ id: alertId, recipient_type: 'admin', category: PRAISE_CARD_CATEGORY })
    .update({ resolution })
    .catch(() => {});
  const stop = () => stopCustomerReviewSequences(db, customerId);
  return stop().catch(stop).then(() => true, (err) => {
    logger.error(`[review-praise-card] scheduled asks not stopped (alertId=${alertId}): ${err.message}`);
    return false;
  });
}

async function claimPraiseCardApproval(db, alertId, now) {
  const leaseCutoff = new Date(now.getTime() - CLAIM_LEASE_MS);
  const updated = await whereOpenOrStaleClaim(
    db('notifications').where({ id: alertId, recipient_type: 'admin', category: PRAISE_CARD_CATEGORY }),
    leaseCutoff,
  ).update({ done_at: now, resolution: 'praise_claiming' });
  return Number(updated) > 0;
}

async function releasePraiseCardClaim(db, alertId) {
  await db('notifications')
    .where({ id: alertId, recipient_type: 'admin', category: PRAISE_CARD_CATEGORY, resolution: 'praise_claiming' })
    .update({ done_at: null, resolution: null })
    .catch(() => {});
}

function classifyApprovalSend(sendResult) {
  const outcome = sendResult?.outcome;
  const sent = outcome === 'sent';
  const queued = outcome === 'deferred' || outcome === 'send_failed';
  // The phone company may already have it: the card stays closed, so nobody sends it twice.
  const uncertain = sendResult?.code === 'SMS_DELIVERY_UNCERTAIN';
  return { sent, queued, uncertain, nextAllowedAt: queued ? (sendResult.nextAllowedAt || null) : null, requestId: sendResult?.requestId || null };
}

async function sendAndFinalizeApproval({ db, alert, customer, contact, chosenTemplate, cleanBody }) {
  const ReviewService = require('./review-request');
  const sendResult = await ReviewService.sendGatedAsk({
    customerId: customer.id, customer, channel: 'sms', templateId: chosenTemplate, body: `${cleanBody}\n\n{review_url}`,
    triggeredBy: 'praise_card', strictChannel: true, skipLegacyFollowup: true, allowActiveSequence: true,
    approvedPhone: contact.phone,
  });
  const outcome = classifyApprovalSend(sendResult);
  if (!outcome.sent && !outcome.queued && !outcome.uncertain) {
    await releasePraiseCardClaim(db, alert.id);
    return { statusCode: 409, error: sendResult?.reason || sendResult?.outcome || 'Could not send review text.' };
  }
  const stopped = await finalizeApprovedPraiseCard(db, alert.id, customer.id, outcome.sent ? 'praise_sent' : 'praise_queued');
  if (outcome.uncertain) return { statusCode: 409, error: sendResult.reason };
  if (!stopped) return { statusCode: 409, error: 'The review text is on its way, so do not send it again. The scheduled reminders could not be stopped: stop them on the Reviews page.' };
  return {
    statusCode: 200,
    payload: {
      ok: true, sent: outcome.sent, queued: outcome.queued, deferred: outcome.queued,
      nextAllowedAt: outcome.nextAllowedAt, alertId: alert.id, requestId: outcome.requestId,
    },
  };
}

async function approvePraiseCard({ db = require('../models/db'), alertId, templateId, body, now = new Date() } = {}) {
  const ctx = await loadOpenPraiseCardContext(db, alertId, now);
  if (ctx.error) return ctx;
  const { alert, meta, customer, contact } = ctx;
  const lockKey = String(customer.id);
  if (activeCustomerApprovalClaims.has(lockKey)) {
    return { statusCode: 409, error: 'Approval already in progress for this customer.' };
  }
  activeCustomerApprovalClaims.add(lockKey);
  let claimed = false;
  try {
    const { chosenTemplate, check } = resolveApprovalText(templateId, body, meta, customer);
    if (!check.ok) return { statusCode: 400, error: check.error };
    claimed = await claimPraiseCardApproval(db, alert.id, now);
    if (!claimed) return { statusCode: 409, error: 'Praise card was already claimed.' };
    return await sendAndFinalizeApproval({ db, alert, customer, contact, chosenTemplate, cleanBody: check.clean });
  } catch (err) {
    if (claimed) await releasePraiseCardClaim(db, alert.id);
    throw err;
  } finally {
    activeCustomerApprovalClaims.delete(lockKey);
  }
}

function isUnexpiredPraiseAlert(row, nowMs) {
  const meta = parseAlertMeta(row?.metadata);
  if (!meta.expiresAt) return true;
  const exp = new Date(meta.expiresAt).getTime();
  return !Number.isFinite(exp) || exp > nowMs;
}

// Closes only an open praise card: any other alert id leaves that alert alone. 0 when nothing was closed.
async function dismissPraiseCard({ db = require('../models/db'), alertId } = {}) {
  const card = await db('notifications').where({ id: alertId, recipient_type: 'admin', category: PRAISE_CARD_CATEGORY }).whereNull('done_at').first('id');
  if (!card) return 0;
  return require('./admin-alert-episodes').closeAdminAlertIds(db, [card.id], 'praise_dismissed', { resolution: 'praise_dismissed' });
}

async function listOpenPraiseCards({ db = require('../models/db'), customerId = '', now = new Date() } = {}) {
  const leaseCutoff = new Date(now.getTime() - CLAIM_LEASE_MS);
  const q = whereOpenOrStaleClaim(
    db('notifications').where({ recipient_type: 'admin', category: PRAISE_CARD_CATEGORY }),
    leaseCutoff,
  ).orderBy('created_at', 'desc').limit(10);
  if (customerId) q.whereRaw("metadata->>'customerId' = ?", [customerId]);
  const rows = await q.select('id', 'title', 'created_at', 'metadata');
  const activeRows = rows.filter((r) => isUnexpiredPraiseAlert(r, now.getTime()));
  return Promise.all(activeRows.map(async (row) => {
    const meta = parseAlertMeta(row.metadata);
    const cid = meta.customerId || meta.subject?.id || null;
    const warnings = cid
      ? await loadCustomerWarnings(db, cid, now)
      : { hasUnpaidBill: Boolean(meta.hasUnpaidBill), hasOpenStop: Boolean(meta.hasOpenStop) };
    return {
      alertId: row.id,
      customerId: cid,
      createdAt: row.created_at,
      expiresAt: meta.expiresAt || null,
      quote: meta.quote || '',
      customerName: meta.customerName || 'Customer',
      firstName: meta.firstName || '',
      hasActiveCheckinSequence: Boolean(meta.hasActiveCheckinSequence),
      hasUnpaidBill: warnings.hasUnpaidBill,
      hasOpenStop: warnings.hasOpenStop,
      defaultTemplateId: meta.defaultTemplateId || PRAISE_TEMPLATES[0].id,
      templates: renderAllPraiseTemplates(meta.firstName || ''),
    };
  }));
}

module.exports = {
  PRAISE_CARD_CATEGORY,
  PRAISE_DEDUPE_PREFIX,
  PRAISE_TEMPLATES,
  CLASSIFIER_CAP,
  PRAISE_COOLDOWN_DAYS,
  preScreenPraiseCandidate,
  classifyInboundPraise,
  renderPraiseTemplate,
  renderAllPraiseTemplates,
  validatePraiseApprovalCopy,
  loadCustomerWarnings,
  evaluateCustomerPraiseEligibility,
  handleInboundSmsForPraise,
  listOpenPraiseCards,
  approvePraiseCard,
  dismissPraiseCard,
};
