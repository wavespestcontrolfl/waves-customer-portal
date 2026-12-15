/**
 * SMS Suggest Mode — Phase D of the SMS brand-voice loop.
 *
 * Per-intent graduation step between shadow and auto-send: when an intent
 * class is flipped to 'suggest' (sms_intent_modes), the house-voice draft is
 * published as an agent_decisions pending_review row, which the comms
 * composer already renders as an "Agent Review Draft" card with a Use Draft
 * button. A human still reads, optionally edits, and presses Send — nothing
 * here sends a message.
 *
 * Outcome telemetry rides the existing review plumbing:
 *   accepted   — staff sent the suggestion verbatim (comms send handler)
 *   corrected  — staff edited the suggestion before sending
 *   ignored    — staff sent their own reply while a suggestion was pending
 *   superseded — a newer inbound from the same customer replaced it
 *   expired    — nobody replied within EXPIRY_HOURS (nightly sweep)
 * Per-intent accepted/corrected/ignored rates are the graduation input for
 * Phase E, alongside the shadow-judge score history.
 *
 * HARD RULES (code, not config):
 *   - Escalation intents never become suggestions, whatever the mode row says.
 *   - scheduling_intent=true drafts never become suggestions in Phase D,
 *     except (GATE_SMS_SCHEDULING_SUGGEST, dark) a draft whose offered times
 *     came from a booking picker: it becomes a SUGGESTION only, never an
 *     auto-send, whatever its intent's rung (schedulingOfferSuggestible).
 *   - Fail closed: any lookup error resolves to 'shadow'.
 *
 * Suggested drafts get message_drafts status='suggested'. The nightly judge
 * skips ACCEPTED ones — a suggestion sent verbatim becomes the outbound
 * itself, and judging a draft against its own text would inflate scores.
 * CORRECTED ones ARE judged (owner 2026-07-11, training throughput): the
 * human's edited send is independent ground truth.
 *
 * PII: never log message bodies or full phone numbers from this module.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isEnabled } = require('../config/feature-gates');
const OFFER_SOURCES = require('./sms-offer-sources');
const {
  REPLY_RESERVATION_HOLD_HOURS,
  preserveSoleAcceptedReplyReceipts,
} = require('./messaging/review-ask-reservation');
const { phoneIdentityKey } = require('../utils/phone');
const { redactOfferLinks } = require('../utils/offer-link-redaction');
const { phoneIdentitySql } = require('./sms-response-policy');

// The graduation ladder. 'auto_send' is the top rung — its delivery path
// lives in sms-auto-send.js and only fires behind GATE_SMS_AUTO_SEND with a
// server-enforced eligibility re-check. Escalation intents never leave shadow.
const VALID_MODES = ['shadow', 'suggest', 'auto_send'];
const AUTO_SEND_MODE = 'auto_send';
const ESCALATION_INTENTS = new Set(['customer_issue_needs_review']);

// Redaction placeholders the corpus redactors emit ([name], [phone], …). A
// draft must NEVER reach a customer with one — the few-shot exemplars contain
// them, and prompt instructions alone aren't a guarantee. This is the
// deterministic, verifier-independent guard the delivery paths fail closed on.
const REDACTION_PLACEHOLDER_RE = /\[(name|phone|email|ssn|card|address|url|zip|redacted)\]/i;
function hasRedactionPlaceholder(text) {
  return REDACTION_PLACEHOLDER_RE.test(String(text || ''));
}

// House rule: no prices in customer SMS — billing amounts belong on invoices
// and in a human's hands, and the July 2026 live judge readout showed the
// drafter INVENTING dollar figures (a quoted "$415.75" that appeared nowhere
// in the facts). Deterministic and verifier-independent like the placeholder
// guard: a draft carrying price talk stays shadow / never auto-sends.
//
// Pattern is a SUPERSET of the Ask Waves price scrub (ask-waves-intake
// PRICE_TALK_RE — that one is the floor; changes there should be folded in
// here): dollar figures ($45), digits OR spelled-out amounts + dollar/buck
// in singular/plural/hyphenated forms ("a 50-dollar credit", "four hundred
// dollars", "a hundred bucks"), USD on either side ("USD 50", "45 USD"),
// Spanish currency incl. hundreds ("doscientos dólares"), per-cadence rates
// without a currency word ("45/mo", "forty five per visit"), and explicit
// price grammar around price nouns in both directions and languages ("the
// price is 415", "the price is fifty", "el precio es 45", "415.75 is the
// total"). False positives are acceptable — they fail toward human review,
// never toward a customer send.
const PRICE_NUM_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|few|couple)';
const PRICE_NUM_WORD_ES = '(?:un[oa]?|unos|unas|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|diecis[eé]is|diecisiete|dieciocho|diecinueve|veinte|veinti[\\wáéíóú]+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien(?:to)?|\\w*cient[oa]s|quinient[oa]s|mil|pocos)';
const PRICE_EN_AMOUNT = `(?:\\d[\\d,]*(?:\\.\\d+)?|a|${PRICE_NUM_WORD}(?:[-\\s]+(?:and[-\\s]+)?${PRICE_NUM_WORD})*)`;
const PRICE_ES_AMOUNT = `(?:\\d[\\d,]*(?:\\.\\d+)?|${PRICE_NUM_WORD_ES}(?:[-\\s]+(?:y[-\\s]+)?${PRICE_NUM_WORD_ES})*)`;
// The context branches use a STRICT amount (no bare "a") — "the price is a
// bit high" is not a quote; "a hundred bucks" still matches via the currency
// branch, where "a" is load-bearing.
const PRICE_EN_AMOUNT_STRICT = `(?:\\d[\\d,]*(?:\\.\\d+)?|${PRICE_NUM_WORD}(?:[-\\s]+(?:and[-\\s]+)?${PRICE_NUM_WORD})*)`;
const PRICE_WORD_EN = '(?:total|price|cost|costs|fee|charge|charges|quote|estimate|balance)';
const PRICE_WORD_ES = '(?:precio|costo|total|tarifa|saldo)';
const PRICE_QUOTE_RE = new RegExp(
  '\\$\\s*\\.?\\d' // $45, $ 1,200.50, $.99
  + '|\\bUSD\\s*\\d' // USD 50
  + `|\\b${PRICE_EN_AMOUNT_STRICT}\\s*USD\\b` // 45 USD, forty-five USD (reversed)
  + `|\\b${PRICE_EN_AMOUNT}[-\\s]+(?:dollars?|bucks?|cents?)\\b` // 45 dollars, a 50-dollar credit, 99 cents
  + `|${PRICE_EN_AMOUNT}\\s*¢` // 99¢
  + `|\\b${PRICE_ES_AMOUNT}[-\\s]+(?:d[oó]lar(?:es)?|pesos?|centavos?)\\b` // 45 dólares, doscientos dólares, noventa centavos
  + `|\\b${PRICE_EN_AMOUNT}\\s*(?:\\/|per\\s+|an?\\s+|each\\s+|every\\s+)(?:mo\\b|month|quarter|week|visit|treatment|application|year|yr\\b|qtr\\b|wk\\b)` // 45/mo, forty five per visit
  + `|\\b${PRICE_ES_AMOUNT}\\s+(?:al|por|cada)\\s+(?:mes|trimestre|semana|visita|a[ñn]o|aplicaci[oó]n|tratamiento)\\b` // 45 al mes
  // Explicit price GRAMMAR around strong price nouns, both directions and
  // both languages — a connector is required on purpose: "the price is 415" /
  // "the price is fifty" / "el precio es 45" quote a price, while "your
  // estimate expires in 30 days" (no connector) is a date and must pass.
  + `|\\b${PRICE_WORD_EN}\\b(?:\\s+due|\\s+owed)?\\s*(?:is|was|will\\s+be|would\\s+be|(?:will\\s+|would\\s+)?comes?\\s+(?:out\\s+)?to|came\\s+to|runs?|of|at|:)\\s*\\$?${PRICE_EN_AMOUNT_STRICT}\\b` // the price is 415 / fifty, balance due is 415.75
  + `|\\b${PRICE_WORD_ES}\\b\\s*(?:es|ser[íi]a|ser[áa]|de|:)\\s*\\$?${PRICE_ES_AMOUNT}\\b` // el precio es 45
  + `|\\b${PRICE_EN_AMOUNT_STRICT}\\s+(?:is|was|will be|es|ser[áa])\\s+(?:the\\s+|el\\s+|la\\s+)?(?:${PRICE_WORD_EN}|${PRICE_WORD_ES})\\b` // 415.75 is the total
  // Direct price VERBS — "the service costs 415.75", "we charge 415.75",
  // "cuesta 45.50", "cobramos 60" — no connector, the verb IS the claim.
  + `|\\b(?:costs?|charge[sd]?|charging)\\s+(?:you\\s+|about\\s+|around\\s+|just\\s+)?\\$?${PRICE_EN_AMOUNT_STRICT}\\b`
  + `|\\b(?:cuestan?|cobramos|cobran?)\\s+\\$?${PRICE_ES_AMOUNT}\\b`
  // Cents-bearing amount after a bare copula — "that will be 415.75". Cents
  // are required: "that will be 3" is a time or a count, not a quote.
  + '|\\b(?:that|it|this)\\s+(?:will\\s+be|would\\s+be|is|comes?\\s+to)\\s+\\$?\\d[\\d,]*\\.\\d{2}\\b'
  // Weak words that double as identifiers (invoice, payment, pay) require
  // CENTS so "invoice #04395" stays clean.
  + '|\\b(?:invoice|payment|pay)\\b[^\\n]{0,30}?\\b\\d[\\d,]*\\.\\d{2}\\b',
  'i',
);
function hasPriceQuote(text) {
  return PRICE_QUOTE_RE.test(String(text || ''));
}

const SUGGESTED_STATUS = 'suggested';
const SUGGEST_WORKFLOW = 'sms_house_voice_suggest';
const SUGGEST_AGENT_NAME = 'House Voice Drafter';
const SUGGEST_DECISION_VERSION = 'house_voice_suggest_v1';
const EXPIRY_HOURS = 48;
// How long recoverSuggestionHoldingStates protects a reservation flagged
// provider_outcome_uncertain before treating it as an ordinary orphan.
// Bounded terminal settlement, not a resend: reopening only returns the
// linked decision(s) to pending_review for operator visibility.
const UNCERTAIN_RESERVATION_HOLD_HOURS = REPLY_RESERVATION_HOLD_HOURS;

// Human-authored/approved outbounds that really left the system — the same
// ground-truth allowlists the shadow judge pairs against (sms-shadow-judge).
const HUMAN_REPLY_TYPES = ['manual', 'ai_approved', 'ai_revised'];
const SENT_STATUSES = ['queued', 'sent', 'delivered'];

const THREAD_LOCK_NS = 'sms_suggest_thread';

/**
 * One advisory xact lock per SMS thread, SHARED by every path that creates
 * or resolves suggestions: drafter publish, the post-send ignore sweep, and
 * the schedule park+queue transaction. Without a common lock a publish can
 * pass its answered/in-flight guards before a staff reply commits, then
 * insert an actionable card the staff path's sweep never saw. Keyed on the
 * thread phone (last 10) — the identity every path has; falls back to the
 * customer id. Releases at commit/rollback. (Two-key pattern per booking.js.)
 */
async function lockSuggestThread(trx, key) {
  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    [THREAD_LOCK_NS, String(key)]
  );
}

/**
 * Shared thread guard-gauntlet for any path that would put a fresh house-voice
 * reply on a thread — the suggest publish AND the auto-send executor. Returns
 * a blocker reason, or null when the thread is clear. Reads committed state
 * only: call it INSIDE the locked transaction so a concurrent staff reply or
 * newer inbound can't slip past between the check and the write.
 *   human_answered  — a human-authored outbound already answered this inbound
 *   reply_in_flight — a human reply for this thread is queued/sending
 *   newer_inbound   — a newer inbound exists; this reply's context is stale
 * Thread scope is the customer phone (last 10); customer_id is the fallback
 * when the inbound carried no phone. (Auto-sent outbounds use their own
 * message_type, deliberately NOT in HUMAN_REPLY_TYPES — "did a HUMAN answer?"
 * is the question, and a newer auto-send always implies a newer inbound, which
 * the newer_inbound guard already catches.)
 */
async function threadHasLiveAnswer(trx, { threadLast10, customerId, inboundCreatedAt, inboundSmsLogId = null, excludeReservationMessageType = null }) {
  // Compare against the DB's OWN timestamp, never the JS Date the caller read
  // back: pg stores created_at at microsecond precision and a JS Date carries
  // milliseconds, so `created_at > <Date>` matched the inbound row ITSELF
  // (its µs tail exceeds the truncated value). Every thread then read as
  // 'newer_inbound' and not one suggestion was ever published (found
  // 2026-08-28: 310/310 live drafts self-matched). With the row id known,
  // the bound is the row's stored value and the row itself is excluded.
  const after = inboundSmsLogId
    ? trx.raw('(SELECT created_at FROM sms_log WHERE id = ?)', [inboundSmsLogId])
    : inboundCreatedAt;
  const notSelf = function notSelf(q) {
    if (inboundSmsLogId) q.whereNot('id', inboundSmsLogId);
  };
  const byThread = (phoneColumn) => function matchThread() {
    if (threadLast10) {
      this.whereRaw(
        `RIGHT(REGEXP_REPLACE(COALESCE(${phoneColumn}, ''), '[^0-9]', '', 'g'), 10) = ?`,
        [threadLast10]
      );
    } else {
      this.where({ customer_id: customerId });
    }
  };

  const answered = await trx('sms_log')
    .where({ direction: 'outbound' })
    .where(byThread('to_phone'))
    .whereIn('message_type', HUMAN_REPLY_TYPES)
    .whereIn('status', SENT_STATUSES)
    .where('created_at', '>', after)
    .first('id');
  if (answered) return 'human_answered';

  const replyInFlight = await trx('sms_log')
    .where({ direction: 'outbound' })
    .where(byThread('to_phone'))
    .where(function replyOrProviderHandoff() {
      this.where(function humanReplyAfterInbound() {
        this.whereIn('message_type', HUMAN_REPLY_TYPES)
          .where('created_at', '>', after);
      }).orWhere(function liveProviderHandoff() {
        this.whereRaw("metadata->>'provider_handoff_reservation' = 'true'")
          .where('created_at', '>=', new Date(Date.now() - REPLY_RESERVATION_HOLD_HOURS * 60 * 60 * 1000));
        if (excludeReservationMessageType) {
          this.whereRaw("COALESCE(message_type, '') <> ?", [excludeReservationMessageType]);
        }
      });
    })
    .whereIn('status', ['scheduled', 'sending'])
    .first('id');
  if (replyInFlight) return 'reply_in_flight';

  const newerInbound = await trx('sms_log')
    .where({ direction: 'inbound' })
    // Recruiting replies (job_*, PR #4623) are not customer-thread activity.
    .whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
    .where(byThread('from_phone'))
    .where('created_at', '>', after)
    .modify(notSelf)
    .first('id');
  if (newerInbound) return 'newer_inbound';

  return null;
}

function isEscalationIntent(intent) {
  return ESCALATION_INTENTS.has(String(intent || ''));
}

/**
 * Pure eligibility check — everything that must hold BEFORE the mode row is
 * even consulted. Suggestions need a customer and an inbound sms_log link
 * because the composer card and the send-handler ownership check both match
 * on them; without either, the card could never surface or be verified.
 */
// The pickers an SMS offer can come from (sms-offer-sources.js)
// and the id each one's send-time recheck asks it about.
const PICKER_OFFER_ID_FIELD = Object.freeze({
  [OFFER_SOURCES.SCHEDULER_OFFER_SOURCE]: 'scheduledServiceId',
  [OFFER_SOURCES.ESTIMATE_OFFER_SOURCE]: 'estimateId',
  [OFFER_SOURCES.BOOK_OFFER_SOURCE]: 'serviceKey',
  [OFFER_SOURCES.WEBSITE_OFFER_SOURCE]: 'serviceKey',
  // GATE_SMS_PROMPT_B1: the free re-service page's openings; serviceKey names the reported lane(s) the send-time recheck asks it about.
  // A suggestion card only: a person books the pick, and nothing here books or sends.
  [OFFER_SOURCES.RESERVICE_OFFER_SOURCE]: 'serviceKey',
});

/**
 * GATE_SMS_SCHEDULING_SUGGEST (dark), read at call time. Owner 2026-10-02:
 * scheduling drafts that carry a picker snapshot reach the staff card; staff
 * still press send.
 */
function schedulingSuggestLive() {
  return require('../config/feature-gates').gateEnvValue('GATE_SMS_SCHEDULING_SUGGEST');
}

/**
 * Pure: does this open_times_snapshot prove the draft's offered times came
 * from a booking picker? Quoted windows, a picker source, and the id that
 * picker rechecks with at send time. A legacy zone-finder snapshot (no
 * source) or one missing its id does not count.
 */
function isPickerOfferSnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.quotedWindows) || !snapshot.quotedWindows.length) return false;
  const field = PICKER_OFFER_ID_FIELD[snapshot.lookup?.source];
  return Boolean(field && snapshot.lookup[field]);
}

/** A scheduling-intent draft that may take the suggestion card. */
function schedulingOfferSuggestible({ schedulingIntent, openTimesSnapshot }) {
  return Boolean(schedulingIntent) && isPickerOfferSnapshot(openTimesSnapshot) && schedulingSuggestLive();
}

/**
 * Rollback fails closed: with GATE_SMS_SCHEDULING_SUGGEST off, a scheduling
 * card already published stops surfacing and can no longer be sent, not just
 * stops being created. Adds the exclusion to a knex query over
 * agent_decisions aliased `alias`; a no-op while the gate is on. A suggestion
 * decision's entity_id is its message_drafts row.
 */
function excludeGatedSchedulingSuggestions(query, alias = 'ad') {
  if (schedulingSuggestLive()) return query;
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error('excludeGatedSchedulingSuggestions: bad alias');
  return query.whereRaw(
    `NOT (${alias}.workflow = ? AND EXISTS (SELECT 1 FROM message_drafts gated_md
      WHERE gated_md.id = ${alias}.entity_id AND gated_md.scheduling_intent = true))`,
    [SUGGEST_WORKFLOW],
  );
}

/**
 * Fire-time half of the same rollback (Codex #5617 r2): a scheduling card staff
 * QUEUED while GATE_SMS_SCHEDULING_SUGGEST was on must not fire after it is
 * unset. True when the gate is off and the decision is a suggestion whose
 * draft is scheduling-intent. An unreadable row fails closed (true): the
 * scheduled send is blocked and staff see the card retired with a note.
 */
async function decisionIsGatedSchedulingSuggestion({ decisionId, dbh = db }) {
  if (!decisionId || schedulingSuggestLive()) return false;
  try {
    const row = await dbh('agent_decisions as ad')
      .join('message_drafts as md', 'md.id', 'ad.entity_id')
      .where('ad.id', decisionId)
      .where('ad.workflow', SUGGEST_WORKFLOW)
      .first('md.scheduling_intent');
    return row?.scheduling_intent === true;
  } catch (err) {
    logger.warn(`[sms-suggest] scheduling-gate recheck failed for decision ${decisionId}: ${String(err?.code || err?.name || 'error').slice(0, 40)}; blocking`);
    return true;
  }
}

function suggestionEligible({ reply, customerId, smsLogId, intent, schedulingIntent, openTimesSnapshot = null }) {
  if (!reply || !String(reply).trim()) return false;
  if (!customerId || !smsLogId) return false;
  if (schedulingIntent && !schedulingOfferSuggestible({ schedulingIntent, openTimesSnapshot })) return false;
  if (isEscalationIntent(intent)) return false;
  return true;
}

/** Pure validation for a mode flip — shared by the admin endpoint and tests. */
function validateModeChange(intent, mode) {
  const cleanIntent = String(intent || '').trim();
  if (!cleanIntent || cleanIntent.length > 50) {
    return { ok: false, error: 'intent must be a non-empty string of at most 50 chars' };
  }
  if (!VALID_MODES.includes(mode)) {
    return { ok: false, error: `mode must be one of: ${VALID_MODES.join(', ')}` };
  }
  if (mode !== 'shadow' && isEscalationIntent(cleanIntent)) {
    return { ok: false, error: 'escalation intents are locked to shadow and never graduate' };
  }
  return { ok: true, intent: cleanIntent };
}

/** Mode for one intent. Missing row or lookup error = 'shadow' (fail closed). */
async function getIntentMode(intent) {
  if (isEscalationIntent(intent)) return 'shadow';
  try {
    const row = await db('sms_intent_modes').where({ intent: String(intent || '') }).first('mode');
    return row && VALID_MODES.includes(row.mode) ? row.mode : 'shadow';
  } catch (err) {
    logger.warn(`[sms-suggest] intent mode lookup failed (${intent}): ${err.message}; resolving shadow`);
    return 'shadow';
  }
}

/**
 * Resolve the delivery target for a freshly parsed draft — the single source
 * of truth the drafter branches on. Returns the ladder rung the draft should
 * take: 'shadow' (silent), 'suggest' (composer card), or 'auto_send'
 * (executor sends it). Fail closed at every step:
 *   - ineligible (no reply / no customer+inbound / scheduling / escalation) → shadow
 *   - intent mode 'auto_send' → auto_send only if GATE_SMS_AUTO_SEND is on;
 *     otherwise gracefully DEGRADE to a human-reviewed suggestion (never a
 *     silent drop) when suggest is available, else shadow
 *   - intent mode 'suggest' → suggest only if GATE_SMS_SUGGEST_MODE is on
 *   - anything else → shadow
 * The executor independently re-verifies all of this before sending; this is
 * the drafter-side resolution, not the security boundary.
 */
// requireReview (PR #5499): a draft that must reach a person whatever its intent's
// rung — a "thanks" that arrived while something is still owed. Suggest when the
// suggestion surface is on, never auto-send.
// openTimesSnapshot (GATE_SMS_SCHEDULING_SUGGEST): a scheduling draft whose
// times came from a booking picker is a suggestion at most — the card and the
// staff send's recheck are the whole path; it never rides the auto-send rung.
async function resolveDeliveryMode({ reply, customerId, smsLogId, intent, schedulingIntent, openTimesSnapshot = null, requireReview = false }) {
  if (!suggestionEligible({ reply, customerId, smsLogId, intent, schedulingIntent, openTimesSnapshot })) return 'shadow';
  if (requireReview || schedulingIntent) return isEnabled('smsSuggestMode') ? 'suggest' : 'shadow';
  const mode = await getIntentMode(intent); // 'shadow' | 'suggest' | 'auto_send'; escalation forced shadow
  // Gratitude is always inert shadow storage for the drafter, whatever its
  // rung or gate: never an immediate send (the quiet window forbids it) and
  // never a human-review card. The delayed sweep reads its own gate and mode
  // and is the only caller of its executor.
  if (intent === require('./sms-gratitude').GRATITUDE_INTENT) return 'shadow';
  if (mode === AUTO_SEND_MODE) {
    if (isEnabled('smsAutoSend')) return AUTO_SEND_MODE;
    return isEnabled('smsSuggestMode') ? 'suggest' : 'shadow';
  }
  if (mode === 'suggest') return isEnabled('smsSuggestMode') ? 'suggest' : 'shadow';
  return 'shadow';
}

/**
 * Back-compat: the message_drafts STATUS for a freshly parsed draft. The draft
 * row is always inserted as 'shadow'; only a published suggestion flips it to
 * 'suggested'. Auto-send drafts also insert as 'shadow' (the executor flips
 * them to 'auto_sent' after the send confirms), so this maps every non-suggest
 * rung to 'shadow'.
 */
async function resolveDraftStatus(args) {
  return (await resolveDeliveryMode(args)) === 'suggest' ? SUGGESTED_STATUS : 'shadow';
}

async function listIntentModes() {
  return db('sms_intent_modes').orderBy('intent', 'asc');
}

/**
 * The ladder is climbed one rung at a time: auto_send is written only over a
 * stored 'suggest' mode (Codex r2 on #5531). Judge-graded readiness evidence
 * accrues while an intent is still in shadow, and evaluateAutoSendEligibility
 * deliberately evaluates the suggest → auto_send rung without reading the
 * stored mode, so without this check a direct API caller could promote a
 * well-judged shadow intent straight to autonomous sending. The fixed-copy
 * gratitude lane is the one documented exception: it never suggests and
 * qualifies from shadow through its own non-delivery exam.
 */
function autoSendRequiresSuggest(intent) {
  return intent !== require('./sms-gratitude').GRATITUDE_INTENT;
}

async function setIntentMode({ intent, mode, actor, reason, dbi = db }) {
  const check = validateModeChange(intent, mode);
  if (!check.ok) {
    const err = new Error(check.error);
    err.statusCode = 400;
    throw err;
  }
  const patch = {
    mode,
    updated_by: actor || 'admin',
    reason: reason || null,
    updated_at: new Date(),
  };
  if (mode === AUTO_SEND_MODE && autoSendRequiresSuggest(check.intent)) {
    // Conditional update: the row must exist AND sit at 'suggest'. An intent
    // with no row is shadow by definition, so there is no insert path here —
    // the update either lands on the suggest row or touches nothing.
    const [row] = await dbi('sms_intent_modes')
      .where({ intent: check.intent, mode: 'suggest' })
      .update(patch)
      .returning('*');
    if (!row) {
      const err = new Error('auto_send is earned from suggest — promote this intent to suggest first');
      err.statusCode = 409;
      throw err;
    }
    return row;
  }
  const [row] = await dbi('sms_intent_modes')
    .insert({ intent: check.intent, ...patch })
    .onConflict('intent')
    .merge(['mode', 'updated_by', 'reason', 'updated_at'])
    .returning('*');
  return row;
}

/**
 * Return unused suggestions' drafts to the judge pool. A suggestion that
 * ends pending_review WITHOUT being sent (ignored / superseded / expired)
 * leaves exactly the ground truth Phase C scores against — the human's own
 * reply, or silence — so its draft flips back to status='shadow' for the
 * nightly judge. Only accepted/corrected drafts stay 'suggested': there the
 * outbound IS the draft text, and judging it against itself would inflate
 * scores. Decisions store the draft as their entity (entity_type
 * 'message_draft'), which is what this resolves through.
 */
async function revertDraftsToShadow(trx, draftIds) {
  const ids = (draftIds || []).filter(Boolean);
  if (!ids.length) return 0;
  return trx('message_drafts').whereIn('id', ids).where({ status: SUGGESTED_STATUS }).update({ status: 'shadow' });
}

/**
 * Pure ordering decision for a publish attempt. Drafting is fire-and-forget
 * from the webhook, so two drafts for the same customer can finish out of
 * order — an OLDER inbound's draft completing later must not supersede the
 * newer card. Pending rows with a strictly newer inbound block this publish
 * entirely; rows with an older (or unknown) inbound get superseded.
 */
function splitPendingSuggestions(pending, inboundAt) {
  // new Date(null) is epoch zero, not NaN — reject missing anchors explicitly.
  const anchor = inboundAt ? new Date(inboundAt).getTime() : NaN;
  if (!Number.isFinite(anchor)) return { newerExists: true, supersede: [] };
  const newerExists = (pending || []).some((row) => {
    const t = new Date(row.inbound_at || 0).getTime();
    return Number.isFinite(t) && t > anchor;
  });
  return { newerExists, supersede: newerExists ? [] : (pending || []) };
}

/**
 * Withhold-path companion to publishSuggestion: when a NEWER inbound's draft
 * is withheld (price guard, leaked placeholder, unconverged verify), the
 * thread's older pending cards were drafted against a conversation that has
 * since moved on — leaving them actionable invites a stale staff send. Runs
 * the same lock, thread scope, and ordering rule as publishSuggestion, and
 * ONLY the supersede step (no insert). Idempotent — safe to call even when
 * publishSuggestion already ran or nothing is pending. Fail-soft: an error
 * leaves cards in place (the expiry sweep and staff-send ignore sweep still
 * cover them) and never breaks the webhook.
 */
async function supersedeStaleSuggestions({ customerId, smsLogId } = {}) {
  if (!smsLogId) return 0;
  try {
    return await db.transaction(async (trx) => {
      const inbound = await trx('sms_log').where({ id: smsLogId }).first('created_at', 'from_phone');
      if (!inbound?.created_at) return 0;
      const threadLast10 = String(inbound.from_phone || '').replace(/\D/g, '').slice(-10) || null;
      await lockSuggestThread(trx, threadLast10 || customerId);

      const pending = await trx('agent_decisions as ad')
        .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
        .where({ 'ad.workflow': SUGGEST_WORKFLOW, 'ad.status': 'pending_review' })
        .where(function pendingThreadScope() {
          if (threadLast10) {
            this.whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [threadLast10]);
          } else {
            this.where('ad.customer_id', customerId);
          }
        })
        .select('ad.id', 'ad.entity_id', 'ad.sms_log_id', 's.created_at as inbound_at');

      // STRICTLY older only — deliberately NOT splitPendingSuggestions. The
      // publish path replaces an equal-timestamp card with a fresh insert; a
      // withhold has no replacement, so sweeping the SAME inbound's card
      // (e.g. this inbound drafted twice and the retry was withheld) would
      // delete a perfectly valid suggestion. Same-sms_log rows are excluded
      // outright, equal-or-newer timestamps survive.
      const anchor = new Date(inbound.created_at).getTime();
      if (!Number.isFinite(anchor)) return 0;
      const supersede = pending.filter((r) => {
        if (r.sms_log_id === smsLogId) return false;
        const t = new Date(r.inbound_at || 0).getTime();
        return Number.isFinite(t) && t < anchor;
      });
      if (!supersede.length) return 0;

      const changed = await trx('agent_decisions')
        .whereIn('id', supersede.map((r) => r.id))
        .where({ status: 'pending_review' })
        .update({
          status: 'superseded',
          correction_note: 'A newer inbound arrived; its draft was withheld — review the thread before replying.',
          updated_at: new Date(),
        })
        .returning(['id', 'entity_id']);
      await revertDraftsToShadow(trx, changed.map((r) => r.entity_id));
      return changed.length;
    });
  } catch (err) {
    logger.warn(`[sms-suggest] stale-suggestion sweep failed: ${err.message}`);
    return 0;
  }
}

/**
 * True when a decision's anchoring inbound is no longer the newest customer
 * message on its thread — the context it was drafted against has moved on.
 * Anchor-less decisions (no sms_log link) return false: they can't be judged
 * here, and the send path's ownership/claim guards still apply.
 */
async function suggestionAnchorIsStale({ decisionId, dbi = db, excludeSmsLogId } = {}) {
  const row = await dbi('agent_decisions as ad')
    .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
    .where('ad.id', decisionId)
    .first('ad.sms_log_id', 'ad.workflow', 'ad.input_snapshot', 's.created_at as inbound_at', 's.from_phone', 's.to_phone');
  if (!row) return false;
  if (row.workflow === 'sms_rich_lead_draft') {
    const unusable = await require('./sms-rich-lead-drafter').isRichLeadDecisionUnusableAtFire({ row, queuedSmsLogId: excludeSmsLogId, dbi });
    if (unusable) return true;
  }
  if (!row.inbound_at) return false;
  const last10 = String(row.from_phone || '').replace(/\D/g, '').slice(-10);
  if (!last10) return false;
  const newer = await dbi('sms_log')
    .where({ direction: 'inbound' })
    .whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
    .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .where('created_at', '>', row.inbound_at)
    .whereNot('id', row.sms_log_id)
    .first('id');
  if (newer) return true;
  // A HUMAN answer landing after the anchor makes a queued agent reply just
  // as obsolete as a newer inbound — staff manually replied while this one
  // sat scheduled. excludeSmsLogId is the caller's OWN claimed row (the
  // scheduled send being fired was created after the anchor by definition
  // and must not self-flag).
  const humanReply = await dbi('sms_log')
    .where({ direction: 'outbound' })
    .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [last10])
    .whereIn('message_type', HUMAN_REPLY_TYPES)
    .whereIn('status', [...SENT_STATUSES, 'scheduled', 'sending'])
    .where('created_at', '>', row.inbound_at)
    .modify((q) => { if (excludeSmsLogId) q.whereNot('id', excludeSmsLogId); })
    .first('id');
  return Boolean(humanReply);
}

/**
 * The newest customer text on a thread (its id), by the same rule suggestionAnchorIsStale uses: inbound, not a job-applicant
 * reply, matched on the phone's last ten digits. The Intelligence Bar pins it on an Agent Review card and re-reads it at the
 * provider boundary (pass the held connection as dbi). Null when the thread has none.
 */
async function newestInboundIdForThread(last10, dbi = db) {
  const key = String(last10 || '').replace(/\D/g, '').slice(-10);
  if (!key) return null;
  const row = await dbi('sms_log')
    .where({ direction: 'inbound' })
    .whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
    .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [key])
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .first('id');
  return row ? String(row.id) : null;
}

/**
 * Staff dismissed ONE pending Agent Review card without sending anything: pending_review -> ignored, with the same fields
 * ignoreParkedSuggestions writes for a card a staff reply passed over (human_verdict 'ignored', reviewer, time) and the same draft
 * return to the judge pool (revertDraftsToShadow), in one transaction under the thread lock. Guarded on the status and, when
 * given, on the exact suggested text (the Intelligence Bar's card pin). Returns true when this call ignored it.
 */
async function ignorePendingSuggestion({ decisionId, expectedSuggestedMessage, phoneLast10, reviewedBy, note } = {}) {
  return db.transaction(async (trx) => {
    if (phoneLast10) await lockSuggestThread(trx, phoneLast10);
    const q = trx('agent_decisions').where({ id: decisionId, status: 'pending_review' });
    if (typeof expectedSuggestedMessage === 'string') q.where('suggested_message', expectedSuggestedMessage);
    const [row] = await q.update({
      status: 'ignored',
      human_verdict: 'ignored',
      correction_note: note || 'Dismissed by staff without a reply.',
      reviewed_by: reviewedBy || 'Admin',
      reviewed_at: new Date(),
      updated_at: new Date(),
    }).returning(['id', 'entity_id']);
    if (!row) return false;
    await revertDraftsToShadow(trx, [row.entity_id]);
    return true;
  });
}

/**
 * Guardedly retire ONE stale decision at the moment staleness is discovered
 * (send-time 409, or a scheduled send's fire-time re-check): fromStatus →
 * superseded, and a house-voice suggestion's draft returns to the judge
 * pool. Without this, a stale card whose newer inbound produced no
 * replacement (withheld draft, reaction, failure) would resurface after
 * every "refresh the thread" 409, forever. Guarded + idempotent. Fail-soft
 * by default (the 409 path must never break a send response); `strict: true`
 * rethrows instead — callers running inside their OWN transaction (the
 * scheduler's fire-time cleanup) must roll back rather than commit a blocked
 * SMS with its decision still claimed. In both modes, `false` means the row
 * was not in fromStatus (someone else already handled it) — never an error.
 */
async function supersedeStaleDecision({ decisionId, fromStatus = 'pending_review', note, dbi = db, strict = false } = {}) {
  const run = () => dbi.transaction(async (trx) => {
    const [row] = await trx('agent_decisions')
      .where({ id: decisionId, status: fromStatus })
      .update({
        status: 'superseded',
        correction_note: note || 'A newer customer message arrived — review the thread before replying.',
        updated_at: new Date(),
      })
      .returning(['id', 'entity_id', 'entity_type', 'workflow']);
    if (!row) return false;
    if (row.workflow === SUGGEST_WORKFLOW && row.entity_type === 'message_draft') {
      await revertDraftsToShadow(trx, [row.entity_id]);
    }
    return true;
  });
  if (strict) return run();
  try {
    return await run();
  } catch (err) {
    logger.warn(`[sms-suggest] stale-decision supersede failed (${decisionId}): ${err.message}`);
    return false;
  }
}

const INTENDED_ACTIONS_MAX = 10;
const INTENDED_ACTION_NOTE_MAX = 200;

/**
 * Sanitize intended_actions for persistence on a published review card
 * (Codex r3 P1): an action-bearing draft that cannot auto-send reaches
 * publishSuggestion, which is the reviewer's only chance to see what the
 * draft promises before it goes out. Absent/malformed input (anything that
 * isn't an array) returns null — the caller omits the key entirely, so the
 * input_snapshot shape stays byte-identical for every publishSuggestion
 * caller that predates this field. A present array is capped and each
 * entry reduced to {type, note?} — type a non-empty string, note trimmed to
 * 200 chars — so an oversized or malformed action never bloats
 * input_snapshot or breaks its JSON.
 */
function sanitizeIntendedActions(intendedActions) {
  if (!Array.isArray(intendedActions)) return null;
  return intendedActions
    .filter((a) => a && typeof a.type === 'string' && a.type.trim())
    .slice(0, INTENDED_ACTIONS_MAX)
    .map((a) => {
      const entry = { type: a.type.trim() };
      if (typeof a.note === 'string' && a.note.trim()) entry.note = a.note.trim().slice(0, INTENDED_ACTION_NOTE_MAX);
      return entry;
    });
}

/**
 * Publish one suggested draft into the comms composer: supersede any older
 * pending suggestion for the customer (one card per thread, newest inbound
 * wins — their drafts go back to the judge), then insert the pending_review
 * decision the composer card reads. Returns the decision id, or null when
 * not published (failure, or a newer suggestion is already up) — the caller
 * reverts the draft to shadow so the judge still covers it.
 */
async function publishSuggestion({ draftId, customerId, smsLogId, inboundMessage, reply, intent, confidence, model, promptVersion, lintFailures, openTimesSnapshot = null, paymentStatusSnapshot = null, labelFactsSnapshot = null, intendedActions = null, factsGeneratedAt = null, reserviceLanesSnapshot = null, reserviceBookedSnapshot = null, zelleInvoiceId = null, liveEtaSnapshot = null, techNames = null, visitLoopCommitmentIds = null, visitLoopStatus = null }) {
  try {
    return await db.transaction(async (trx) => {
      // The inbound row is immutable — safe to read before the lock; the
      // thread phone it carries IS the lock key.
      const inbound = await trx('sms_log').where({ id: smsLogId }).first('created_at', 'from_phone');
      if (!inbound?.created_at) return null;

      // Thread identity = the customer phone this inbound arrived from.
      // Every guard below scopes to THIS thread, not the whole customer: a
      // multi-phone customer (service contacts carry three slots) can have
      // parallel conversations, and an answer or newer inbound on one
      // thread must not block or supersede the card on another. Phone-only
      // admin sends (customer_id null) match through the same phone scope;
      // customer_id is only the fallback when the inbound has no phone.
      const threadLast10 = String(inbound.from_phone || '').replace(/\D/g, '').slice(-10) || null;

      // Serializes against other publishers AND the staff send/queue paths
      // (same lock in the /sms ignore sweep and the schedule transaction):
      // every guard below reads committed state, and anything we insert is
      // visible to the next locked path.
      await lockSuggestThread(trx, threadLast10 || customerId);

      // Shared guard-gauntlet (mirrored by the auto-send executor): a human
      // reply already out, a staff reply queued/in-flight, or a newer inbound
      // whose own draft is still generating all mean this draft's context is
      // stale. Any hit → leave the draft shadow for the judge. The pending-
      // suggestion ordering check below catches the published-card case the
      // newer-inbound scan can't yet see.
      if (await threadHasLiveAnswer(trx, { threadLast10, customerId, inboundCreatedAt: inbound.created_at, inboundSmsLogId: smsLogId })) {
        return null;
      }

      // Same thread scope as the guards: supersede/ordering must only see
      // cards for THIS conversation — a multi-phone customer's other thread
      // keeps its own card.
      const pending = await trx('agent_decisions as ad')
        .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
        .where({ 'ad.workflow': SUGGEST_WORKFLOW, 'ad.status': 'pending_review' })
        .where(function pendingThreadScope() {
          if (threadLast10) {
            this.whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [threadLast10]);
          } else {
            this.where('ad.customer_id', customerId);
          }
        })
        .select('ad.id', 'ad.entity_id', 's.created_at as inbound_at');

      const { newerExists, supersede } = splitPendingSuggestions(pending, inbound.created_at);
      if (newerExists) return null;

      if (supersede.length) {
        // Re-guard on pending_review and revert only rows actually changed:
        // the composer can mark one accepted/corrected between our SELECT
        // and this UPDATE, and a sent suggestion must keep its status and
        // stay out of the judge pool.
        const changed = await trx('agent_decisions')
          .whereIn('id', supersede.map((r) => r.id))
          .where({ status: 'pending_review' })
          .update({
            status: 'superseded',
            correction_note: 'Replaced by a suggestion for a newer inbound message.',
            updated_at: new Date(),
          })
          .returning(['id', 'entity_id']);
        await revertDraftsToShadow(trx, changed.map((r) => r.entity_id));
      }

      const numericConfidence = Number.isFinite(Number(confidence)) ? Number(confidence) : null;
      const sanitizedIntendedActions = sanitizeIntendedActions(intendedActions);
      // Codex #5194 P2: the instant the drafter rendered the SLA phrase into
      // factsBlock (sms-shadow-drafter's generateGroundedDraft), not this
      // publish's own timestamp — a card can sit in the composer a while
      // before a human sends it, but the promise's deadline is anchored to
      // when the facts were generated, read back by slaDraftedAt
      // (sms-followup-sla.js). null on a caller that predates this field or
      // passed something unusable — the read side falls back to created_at.
      const factsGeneratedAtIso = factsGeneratedAt instanceof Date && Number.isFinite(factsGeneratedAt.getTime())
        ? factsGeneratedAt.toISOString()
        : null;
      const [row] = await trx('agent_decisions')
        .insert({
          workflow: SUGGEST_WORKFLOW,
          agent_name: SUGGEST_AGENT_NAME,
          decision_version: SUGGEST_DECISION_VERSION,
          mode: 'suggest',
          status: 'pending_review',
          entity_type: 'message_draft',
          entity_id: draftId,
          customer_id: customerId,
          source_channel: 'sms',
          sms_log_id: smsLogId,
          detected_intent: intent || 'GENERAL',
          confidence: numericConfidence,
          confidence_label: numericConfidence === null
            ? null
            : numericConfidence >= 0.85 ? 'high' : numericConfidence >= 0.6 ? 'medium' : 'low',
          // comms_lint rides the snapshot so the composer card can show the
          // reviewer WHY a draft was flagged (and, for auto-send intents,
          // why it was demoted to a card) — a flagged draft must never look
          // like a clean one behind an actionable Use Draft button.
          input_snapshot: JSON.stringify({
            sms: { body: inboundMessage },
            draft_id: draftId,
            ...(Array.isArray(lintFailures) && lintFailures.length ? { comms_lint: lintFailures } : {}),
            // Pre-push audit P2: carried from the draft so the send-time
            // choke point (verifyAgentDecisionForSend) can recheck quoted
            // OPEN TIMES without a live re-fetch at publish time — this is
            // just the snapshot, never a probe.
            ...(openTimesSnapshot ? { open_times_snapshot: openTimesSnapshot } : {}),
            ...(labelFactsSnapshot ? { label_facts_snapshot: labelFactsSnapshot } : {}),
            // Codex round-3 P2: the re-service lane(s) this draft's reply
            // promises (validateReserviceOffer's own resolution, carried
            // from sms-shadow-drafter.js) — null/omitted for an ordinary
            // draft with no re-service promise. Read back at send time by
            // agentDecisionSendBlockReason / the scheduler's queued-send
            // recheck (reservicePromiseStillEligible) so a promise already
            // reviewed can still be blocked if the customer's eligibility
            // changed before it fired.
            ...(Array.isArray(reserviceLanesSnapshot) && reserviceLanesSnapshot.length ? { reservice_lanes_snapshot: reserviceLanesSnapshot } : {}),
            // Codex round-18 P2: the booked re-service callback the reply's already-booked fact described.
            ...(reserviceBookedSnapshot && Object.keys(reserviceBookedSnapshot).length ? { reservice_booked_snapshot: reserviceBookedSnapshot } : {}),
            // Codex r3 P1: the actions this draft promises (payment link,
            // booking, escalation…) must ride the same snapshot a reviewer's
            // card reads — otherwise a card can promise an action the
            // reviewer never sees or executes. null (not passed by the
            // caller) omits the key so the snapshot shape is unchanged for
            // callers that predate this field.
            ...(sanitizedIntendedActions !== null ? { intended_actions: sanitizedIntendedActions } : {}),
            ...(factsGeneratedAtIso ? { facts_generated_at: factsGeneratedAtIso } : {}),
            // Pre-push audit P1 (finding 2): the invoice the drafter's Zelle
            // fact was built for, so a send-time recheck can re-run
            // isZelleTransferEligible against that SAME invoice's CURRENT
            // state — never the customer's open invoice as it stands at
            // send time, which the fact may no longer describe (paid off,
            // a saved-card charge or PI started since). null when the
            // draft was never Zelle-eligible.
            ...(zelleInvoiceId ? { zelle_invoice_id: zelleInvoiceId } : {}),
            // the payment-status sentences the reply copies (null = none), re-rendered and rechecked at every send seam
            ...(paymentStatusSnapshot ? { payment_status_snapshot: paymentStatusSnapshot } : {}),
            // Independent review finding (PR #5334): the visit(s) this
            // draft's LIVE ETA fact was drawn from, carried through so the
            // send-time choke point (verifyAgentDecisionForSend /
            // agent-decision-send-checks.js) can recheck a minutes-away
            // claim is still current before the reviewer's Send goes out —
            // never a probe, just the snapshot, exactly like open_times_snapshot.
            ...(liveEtaSnapshot ? { live_eta_snapshot: liveEtaSnapshot } : {}),
            // Technician first name(s), independent of live entries (round-42 P2): read back at
            // send time so name-subjected status wording is recognized with no live snapshot.
            ...(Array.isArray(techNames) && techNames.length ? { tech_names: techNames } : {}),
            // PR #5499 r1: the open call_commitments ids this draft's VISIT STATUS & OPEN
            // LOOPS lines named — agentDecisionSendBlockReason / the scheduler recheck
            // they are still open before the reviewed reply goes out.
            ...(Array.isArray(visitLoopCommitmentIds) && visitLoopCommitmentIds.length ? { visit_loop_commitment_ids: visitLoopCommitmentIds } : {}),
            // ...and the stop count its Tech position line showed (recounted when the reply mentions stops).
            ...(visitLoopStatus ? { visit_loop_status: visitLoopStatus } : {}),
          }),
          suggested_message: reply,
          reasoning_summary: 'House-voice suggested reply (brand-voice loop Phase D). Review, edit if needed, and send.',
          model: model || null,
          prompt_version: promptVersion || null,
          idempotency_key: `${SUGGEST_WORKFLOW}:draft:${draftId}`,
        })
        .onConflict('idempotency_key')
        .ignore()
        .returning('id');
      if (!row?.id) return null;

      // Atomic with the decision insert (and under the thread lock): the
      // draft only leaves the judge pool once its composer card exists. The
      // drafter inserts every draft as shadow first — a crash anywhere
      // before this commit leaves a judged shadow row, never an orphaned
      // 'suggested' draft with no card.
      await trx('message_drafts')
        .where({ id: draftId, status: 'shadow' })
        .update({ status: SUGGESTED_STATUS });

      return row.id;
    });
  } catch (err) {
    logger.warn(`[sms-suggest] publish failed (draft ${draftId}): ${err.message}`);
    return null;
  }
}

/** Pure verdict for a send derived from a reviewed draft: verbatim or edited. */
function classifySendVerdict(sentBody, suggestedMessage) {
  // GSM canonicalization on both sides: the send path normalizes what
  // actually goes out (curly quotes → straight, em dash → hyphen), so a
  // crash-recovered sms_log body would byte-differ from an UNCHANGED
  // smart-punctuation suggestion and be misclassified as 'corrected'.
  const { normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
  const normalize = (value) => normalizeGsmPunctuation(String(value || '')).replace(/\s+/g, ' ').trim();
  return normalize(sentBody) === normalize(suggestedMessage) ? 'accepted' : 'corrected';
}

/**
 * Holding state while a reviewed draft waits in the scheduled-send queue.
 * 'scheduled' decisions are invisible to the composer card fetch and the
 * expiry sweep (both filter pending_review), so the same suggestion can't
 * be used twice and can't expire out from under a queued send. Reopened on
 * cancel/failure; resolved (accepted/corrected) when the send fires.
 */
async function markSuggestionScheduled({ decisionId, scheduledFor }, dbh = db) {
  return dbh('agent_decisions')
    .where({ id: decisionId, status: 'pending_review' })
    .update({
      status: 'scheduled',
      correction_note: `Reviewed draft scheduled from the SMS inbox for ${scheduledFor instanceof Date ? scheduledFor.toISOString() : scheduledFor}.`,
      updated_at: new Date(),
    });
}

/**
 * Park every OTHER pending house-voice suggestion on the thread while a
 * scheduled reply waits in the queue — otherwise the composer keeps the
 * card actionable and the suggestion can be sent on top of the queued
 * reply. Phone-scoped like the post-send ignore sweep; returns the parked
 * decision ids so the scheduled row can record them (fire = ignored,
 * cancel/failure = reopened).
 */
// The pending house-voice suggestions on one phone's thread: the query parkThreadSuggestions parks, and
// threadHasPendingSuggestion asks about without changing anything.
// Suggest-workflow decisions always link the INBOUND sms_log row, where
// from_phone is the customer and to_phone is the Waves line — matching
// to_phone would park every suggestion that arrived on that line.
function pendingThreadSuggestionsQuery(phoneLast10, dbh = db) {
  const q = dbh('agent_decisions as ad')
    .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
    .whereIn('ad.workflow', [SUGGEST_WORKFLOW, 'sms_rich_lead_draft'])
    .where('ad.status', 'pending_review')
    .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10]);
  return require('./sms-rich-lead-drafter').excludeGatedRichLeadDrafts(q, 'ad');
}

// Read-only: is a suggested reply waiting on this phone's thread? The Intelligence Bar's schedule_sms refuses
// while one is (a queued text would park it and become uncancelable from the bar).
async function threadHasPendingSuggestion(phoneLast10, dbh = db) {
  if (!phoneLast10) return false;
  return !!(await pendingThreadSuggestionsQuery(phoneLast10, dbh).first('ad.id'));
}

async function parkThreadSuggestions({ phoneLast10, excludeDecisionId }, dbh = db) {
  if (!phoneLast10) return [];
  const pendingQuery = pendingThreadSuggestionsQuery(phoneLast10, dbh);
  if (excludeDecisionId) pendingQuery.whereNot('ad.id', excludeDecisionId);
  const pending = await pendingQuery.select('ad.id');
  if (!pending.length) return [];

  const parked = await dbh('agent_decisions')
    .whereIn('id', pending.map((r) => r.id))
    .where({ status: 'pending_review' })
    .update({
      status: 'scheduled',
      correction_note: 'A staff reply to this thread is queued or in flight — suggestion parked.',
      updated_at: new Date(),
    })
    .returning('id');
  return parked.map((r) => r.id);
}

/**
 * Persist the existing sms_log holding marker with the decisions whose
 * settlement depends on the provider result. Recovery can then tell a real
 * orphan from a send whose outcome still needs reconciliation, even while the
 * auto-send gate is off.
 */
async function createReplyHoldingReservation(dbh, {
  to, customerId = null, fromNumber, body, adminUserId = null,
  agentDecisionId = null, parkedDecisionIds = [], reservationKind = 'manual', uncertain = false,
  manualWrapperReservation = false, messageType = null,
}) {
  const reservationMarker = reservationKind === 'provider_handoff'
    ? 'provider_handoff_reservation'
    : `${reservationKind}_send_reservation`;
  const metadata = {
    [reservationMarker]: true,
    ...(uncertain ? { provider_outcome_uncertain: true } : {}),
    ...(manualWrapperReservation ? { manual_wrapper_reservation: true } : {}),
    ...(agentDecisionId ? { agent_decision_id: agentDecisionId } : {}),
    ...(parkedDecisionIds.length ? { parked_decision_ids: parkedDecisionIds } : {}),
  };
  const [row] = await dbh('sms_log')
    .insert({
      customer_id: customerId,
      direction: 'outbound',
      from_phone: fromNumber,
      to_phone: to,
      message_body: redactOfferLinks(body),
      status: 'sending',
      message_type: messageType || (reservationKind === 'auto' ? 'ai_autosent' : 'manual'),
      admin_user_id: adminUserId,
      metadata: JSON.stringify(metadata),
    })
    .returning('id');
  return row?.id || null;
}

// Wrapper-only retry interlock. An uncertain manual attempt may already have
// reached the provider, so another wrapper-managed send to the same thread
// must wait for reconciliation. This runs under lockSuggestThread and uses
// the same 24-hour bound as the shared reservation readers/recovery policy.
// Other reserveHumanReply callers retain their existing behavior unless they
// explicitly opt in.
async function hasActiveManualReplyReservation(dbh, { threadIdentity }) {
  if (!threadIdentity) return false;
  const cutoff = new Date(Date.now() - UNCERTAIN_RESERVATION_HOLD_HOURS * 60 * 60 * 1000);
  const row = await dbh('sms_log')
    .where({ direction: 'outbound', status: 'sending' })
    .whereRaw("metadata->>'manual_send_reservation' = 'true'")
    .whereRaw("metadata->>'manual_wrapper_reservation' = 'true'")
    .where('created_at', '>=', cutoff)
    .whereRaw(`${phoneIdentitySql("BTRIM(COALESCE(to_phone, ''))")} = ?`, [threadIdentity])
    .first('id');
  return Boolean(row);
}

async function settleReplyHoldingReservation({ reservationId, uncertain = false, acceptedResult = null }) {
  if (!reservationId) return true;
  try {
    if (acceptedResult) {
      const context = acceptedResult.reservationContext || {};
      const providerMessageId = acceptedResult.providerMessageId || null;
      const providerSid = /^(SM|MM)[a-f0-9]{32}$/i.test(providerMessageId || '')
        ? providerMessageId
        : null;
      const providerAcceptedAt = new Date(context.providerAcceptedAt);
      const validProviderAcceptedAt = Number.isFinite(providerAcceptedAt.getTime())
        ? providerAcceptedAt
        : null;
      const metadataPatch = {
        ...context.metadata,
        provider_outcome: 'accepted',
        ...(context.channel ? { provider_channel: context.channel } : {}),
        ...(providerMessageId ? { provider_message_id: providerMessageId } : {}),
      };
      const updated = await db('sms_log')
        .where({ id: reservationId, direction: 'outbound', status: 'sending' })
        .update({
          status: 'sent',
          twilio_sid: providerSid,
          ...(validProviderAcceptedAt ? { created_at: validProviderAcceptedAt } : {}),
          ...(context.fromNumber ? { from_phone: context.fromNumber } : {}),
          ...(context.to ? { to_phone: context.to } : {}),
          ...(Object.prototype.hasOwnProperty.call(context, 'body') ? { message_body: redactOfferLinks(context.body) } : {}),
          ...(context.messageType ? { message_type: context.messageType } : {}),
          metadata: db.raw(
            "COALESCE(metadata, '{}'::jsonb) || ?::jsonb",
            [JSON.stringify(metadataPatch)]
          ),
          updated_at: new Date(),
        });
      return updated > 0;
    }
    if (uncertain) {
      const updated = await db('sms_log')
        .where({ id: reservationId, direction: 'outbound', status: 'sending' })
        .update({
          metadata: db.raw(
            "COALESCE(metadata, '{}'::jsonb) || ?::jsonb",
            [JSON.stringify({ provider_outcome_uncertain: true })]
          ),
          updated_at: new Date(),
        });
      return updated > 0;
    }
    await preserveSoleAcceptedReplyReceipts(
      db('sms_log').where({ id: reservationId })
    ).del();
    return true;
  } catch (err) {
    // Recovery keeps a linked reservation while its decisions remain held and
    // clears it after they settle, so bookkeeping failure stays fail-safe.
    logger.warn(`[sms-auto-send] reply reservation settlement failed (${reservationId}): ${err.message}`);
    return false;
  }
}

/**
 * A human is about to reply to a thread from an operator surface that holds
 * no suggestion card (the tech portal's own-line text). The lifecycle the
 * admin composer runs inline, as one pair:
 *   reserveHumanReply — under the thread lock: back off when an autonomous
 *     reply (Phase E) is mid-send; leave the 'sending' marker its guard
 *     (threadHasLiveAnswer) sees; park the thread's pending suggestions.
 *   settleHumanReply — settle the marker; sent → parked suggestions are
 *     ignored (the human answered), not sent → they reopen, and an uncertain
 *     result retains the linked marker for reconciliation.
 * The parked ids also ride the provider-created sms_log row (metadata
 * parkedDecisionIds) so a crash between Twilio's accept and settle is
 * recovered by the orphan sweep, exactly as the composer's send is.
 */
async function reserveHumanReply({
  to, customerId = null, fromNumber, body, adminUserId = null,
  blockOnActiveManualReservation = false,
}) {
  const threadLast10 = String(to || '').replace(/\D/g, '').slice(-10) || null;
  const threadIdentity = phoneIdentityKey(to);
  // Cutoff for the post-send stale sweep: a suggestion for an inbound that
  // arrives AFTER this was never on the operator's screen and keeps its card.
  const startedAt = new Date();
  const base = { phoneLast10: threadLast10, startedAt };
  if (!threadLast10) return { ...base, parkedDecisionIds: [], heldDecisionIds: [], reservationId: null, autoSendInFlight: false };
  const autoSend = require('./sms-auto-send');
  const { isEnabled } = require('../config/feature-gates');
  return db.transaction(async (trx) => {
    await lockSuggestThread(trx, threadLast10);
    // Either autonomous lane can own the shared thread claim. Gratitude is
    // intentionally independent of the general gate, and its claims outlive
    // a later kill-switch flip while the activation stamp is set.
    // The same predicate publishes the reservation below, so a claim made by an
    // older instance during a rolling disable always observes this reply.
    const autoSendEnabled = isEnabled('smsAutoSend') || require('./sms-gratitude-context').gratitudeClaimsPossible()
      || require('./sms-unanswered-reply').unansweredClaimsPossible();
    if (autoSendEnabled) {
      if (await autoSend.hasActiveAutoSendClaim(trx, { threadLast10, customerId })) {
        return { ...base, parkedDecisionIds: [], heldDecisionIds: [], reservationId: null, autoSendInFlight: true };
      }
    }
    if (blockOnActiveManualReservation
      && await hasActiveManualReplyReservation(trx, { threadIdentity })) {
      return {
        ...base,
        parkedDecisionIds: [],
        heldDecisionIds: [],
        reservationId: null,
        autoSendInFlight: false,
        manualReplyInFlight: true,
      };
    }
    const parkedDecisionIds = await parkThreadSuggestions({ phoneLast10: threadLast10 }, trx);
    // The gate controls only the autonomous-send interlock. A manual reply
    // that parks decisions or opts into wrapper retry blocking always needs
    // durable recovery linkage, even with both autonomous gates off.
    const reservationId = autoSendEnabled || parkedDecisionIds.length || blockOnActiveManualReservation
      ? await createReplyHoldingReservation(trx, {
        to, customerId, fromNumber, body, adminUserId, parkedDecisionIds,
        // reserveHumanReply returns directly to the tech-line provider call;
        // transaction failure aborts first, and any later transport timeout
        // already has durable uncertainty linkage.
        uncertain: true,
        manualWrapperReservation: blockOnActiveManualReservation,
      })
      : null;
    return { ...base, parkedDecisionIds, heldDecisionIds: parkedDecisionIds, reservationId, autoSendInFlight: false };
  });
}

async function settleHumanReply({ phoneLast10 = null, startedAt = null, parkedDecisionIds = [], heldDecisionIds = parkedDecisionIds, reservationId = null, sent, acceptedResult = null, ambiguous = false, reviewedBy, reason }) {
  // tech-line deliberately passes [] instead of its reserved parked ids for
  // an ambiguous provider result, and sets `ambiguous: true` explicitly —
  // needed because a reservation created solely to fence an in-flight
  // auto-send (autoSendEnabled with no suggestion yet published) has
  // heldDecisionIds: [] too, so the two cases can't be told apart from the
  // decision-id arrays alone. A definite miss passes the real ids and
  // reopens them below; a no-card, non-ambiguous reservation has no state
  // to protect and can be removed.
  const uncertain = !sent && reservationId && parkedDecisionIds.length === 0 && (ambiguous || heldDecisionIds.length > 0);
  if (!sent) {
    await settleReplyHoldingReservation({ reservationId, uncertain });
    if (parkedDecisionIds.length) await reopenScheduledSuggestions({ decisionIds: parkedDecisionIds, reason: reason || 'The staff reply was not sent — suggestion reopened.' });
    return;
  }
  // Promote the reservation to accepted evidence before later bookkeeping.
  // If the normal provider row or the ignore update failed, recovery can use
  // this linked row instead of reopening cards on an answered thread.
  if (!await settleReplyHoldingReservation({ reservationId, acceptedResult: acceptedResult || {} })) return;
  const ignored = parkedDecisionIds.length
    ? await ignoreParkedSuggestions({ decisionIds: parkedDecisionIds, reviewedBy })
    : 0;
  // The reserve transaction's lock released at its commit; a publish that
  // started before the reply can land between that commit and Twilio's
  // accept — the same interval the admin composer sweeps (codex #4072 r2 P1).
  await sweepStaleSuggestionsAfterReply({ phoneLast10, sendStartedAt: startedAt, reviewedBy, note: 'A staff reply to this thread was sent.' });
  if (ignored === parkedDecisionIds.length) {
    await settleReplyHoldingReservation({ reservationId });
  }
}

/**
 * Belt-and-braces sweep for cards published BETWEEN the park commit and
 * send completion (the thread lock releases when the park transaction
 * commits, and a publish can land while Twilio runs). Phone-scoped
 * through the suggestion's inbound sms_log row — the same ownership
 * match the composer card fetch uses. Cutoff on the INBOUND's timestamp
 * vs send start: a suggestion for a customer message that arrived while
 * the send was in flight was never on the operator's screen and must
 * keep its card. Retried once: this is the only path that resolves those
 * cards — ones it misses have no recovery linkage and stay actionable on
 * an answered thread until the next staff send or the 48h expiry.
 */
async function sweepStaleSuggestionsAfterReply({ phoneLast10, sendStartedAt, excludeDecisionId = null, reviewedBy, note }) {
  if (!phoneLast10 || !sendStartedAt) return;
  const runStaleSweep = async () => {
    await db.transaction(async (trx) => {
      // Same thread lock the drafter's publish takes: a publish that
      // hasn't committed yet will land AFTER this sweep and re-check
      // the (now committed) outbound in its answered guard.
      await lockSuggestThread(trx, phoneLast10);

      // s is always the suggestion's INBOUND row — from_phone is the
      // customer; matching to_phone (the Waves line) would sweep every
      // suggestion that arrived on that line.
      const staleQuery = trx('agent_decisions as ad')
        .leftJoin('sms_log as s', 'ad.sms_log_id', 's.id')
        .whereIn('ad.workflow', [SUGGEST_WORKFLOW, 'sms_rich_lead_draft'])
        .where('ad.status', 'pending_review')
        .where('s.created_at', '<', sendStartedAt)
        .whereRaw("RIGHT(REGEXP_REPLACE(COALESCE(s.from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phoneLast10]);
      if (excludeDecisionId) staleQuery.whereNot('ad.id', excludeDecisionId);
      const stale = await staleQuery.select('ad.id', 'ad.entity_id');
      if (!stale.length) return;
      // Revert only rows the guarded UPDATE actually changed: a parallel
      // operator can send one of these suggestions between the SELECT
      // and the UPDATE, and that draft must stay out of the judge pool.
      const ignored = await trx('agent_decisions')
        .whereIn('id', stale.map((r) => r.id))
        .where('status', 'pending_review')
        .update({
          status: 'ignored',
          human_verdict: 'ignored',
          correction_note: note,
          reviewed_by: reviewedBy || 'Admin',
          reviewed_at: new Date(),
          updated_at: new Date(),
        })
        .returning(['id', 'entity_id', 'workflow']);
      await revertDraftsToShadow(trx, ignored.filter((r) => !r.workflow || r.workflow === SUGGEST_WORKFLOW).map((r) => r.entity_id));
    });
  };
  try {
    await runStaleSweep();
  } catch (sweepErr) {
    // Code only: a knex message binds the thread phone (AGENTS.md PII-in-logs).
    logger.warn(`[sms-suggest] stale-card sweep failed, retrying once (${sweepErr.code || sweepErr.name || 'error'})`);
    try {
      await runStaleSweep();
    } catch (retryErr) {
      logger.error(`[sms-suggest] stale-card sweep failed twice (${retryErr.code || retryErr.name || 'error'}) — pending cards may linger on an answered thread until the next send or expiry`);
    }
  }
}

/** Cancel/failure path: the customer was never answered — the cards return. */
async function reopenScheduledSuggestions({ decisionIds, reason, dbi = db }) {
  const ids = (Array.isArray(decisionIds) ? decisionIds : [decisionIds]).filter(Boolean);
  if (!ids.length) return 0;
  try {
    return await dbi('agent_decisions')
      .whereIn('id', ids)
      .where({ status: 'scheduled' })
      .update({
        status: 'pending_review',
        correction_note: reason || 'Scheduled send did not go out — suggestion reopened.',
        updated_at: new Date(),
      });
  } catch (err) {
    logger.warn(`[sms-suggest] reopen failed (${ids.length} decisions): ${err.message}`);
    return 0;
  }
}

/**
 * A fired scheduled reply answers the thread: suggestions parked behind it
 * resolve as ignored — the operator chose their own (or another) reply —
 * and their drafts return to the judge pool, exactly like the immediate
 * send path's ignore sweep.
 */
async function ignoreParkedSuggestions({ decisionIds, reviewedBy }) {
  const ids = (Array.isArray(decisionIds) ? decisionIds : [decisionIds]).filter(Boolean);
  if (!ids.length) return 0;
  try {
    return await db.transaction(async (trx) => {
      const ignored = await trx('agent_decisions')
        .whereIn('id', ids)
        .where({ status: 'scheduled' })
        .update({
          status: 'ignored',
          human_verdict: 'ignored',
          correction_note: 'A staff reply to this thread was sent.',
          reviewed_by: reviewedBy || 'Admin',
          reviewed_at: new Date(),
          updated_at: new Date(),
        })
        .returning(['id', 'entity_id', 'workflow']);
      await revertDraftsToShadow(trx, ignored.filter((r) => !r.workflow || r.workflow === SUGGEST_WORKFLOW).map((r) => r.entity_id));
      return ignored.length;
    });
  } catch (err) {
    logger.warn(`[sms-suggest] parked-ignore failed (${ids.length} decisions): ${err.message}`);
    return 0;
  }
}

/**
 * Resolve a reviewed draft decision after its SCHEDULED send actually fired
 * (the immediate /sms route resolves inline; the 5-min dispatch cron calls
 * this). Guarded on pending_review — if the decision was already resolved
 * or expired while the send waited, this is a no-op. Works for any
 * workflow's decision: the schedule route only stashes ids it verified.
 */
async function resolveSuggestionAfterSend({ decisionId, sentBody, reviewedBy }) {
  try {
    // 'scheduled' is the expected state (set at schedule time);
    // pending_review covers rows scheduled before the holding state shipped.
    const RESOLVABLE = ['scheduled', 'pending_review'];
    const decision = await db('agent_decisions')
      .where({ id: decisionId })
      .whereIn('status', RESOLVABLE)
      .first('id', 'suggested_message');
    if (!decision) return null;

    const verdict = classifySendVerdict(sentBody, decision.suggested_message);
    const changed = await db('agent_decisions')
      .where({ id: decisionId })
      .whereIn('status', RESOLVABLE)
      .update({
        status: verdict,
        human_verdict: verdict,
        correction_note: verdict === 'accepted'
          ? 'Reviewed draft scheduled and sent from the SMS inbox.'
          : 'Reviewed draft edited, scheduled, and sent from the SMS inbox.',
        reviewed_by: reviewedBy || 'Admin',
        reviewed_at: new Date(),
        updated_at: new Date(),
      });
    return changed ? verdict : null;
  } catch (err) {
    logger.warn(`[sms-suggest] post-scheduled-send resolution failed (decision ${decisionId}): ${err.message}`);
    return null;
  }
}

/**
 * Nightly sweep: a suggestion nobody acted on within EXPIRY_HOURS is stale —
 * surfacing it days later under a dead thread is noise, and unresolved rows
 * would skew the ignored-rate graduation signal. Their drafts return to the
 * judge pool: human silence is the both_no_reply / human_no_reply signal.
 */
/**
 * Crash recovery for the 'scheduled' holding state — runs UNGATED in the
 * nightly cron: the composer claim/park paths put ANY SMS Agent Review
 * decision (lead workflows included) into 'scheduled' regardless of the
 * suggest-mode gate, and a post-claim crash must never strand those rows
 * invisible.
 */
async function recoverSuggestionHoldingStates({ orphanMinutes = 30, uncertainReconciliationHours = UNCERTAIN_RESERVATION_HOLD_HOURS } = {}) {
  // Short window on purpose: legacy immediate-send claims and pre-reservation
  // failures can have no backing sms_log row. The NOT EXISTS check keeps queued
  // sends and linked reply reservations untouched while delivery is unresolved.
  // Runs from the 5-min scheduled-SMS cron as well as the nightly sweep.
  const cutoff = new Date(Date.now() - orphanMinutes * 60 * 1000);
  // A reservation flagged provider_outcome_uncertain has no durable delivery
  // evidence to wait on — Twilio never returned a SID, so the sent-linked
  // sweep above can never resolve it. Protecting it indefinitely would hide
  // the suggestion (and any auto-send claim) from every operator surface
  // forever (codex P2). Bounded instead: it still blocks reopening while
  // recent (the ordinary case — most uncertainty resolves within minutes),
  // but past this window it is treated like any other orphan and reopened
  // for operator visibility. Reopening only flips agent_decisions.status —
  // it never touches sms_log or fires a send, so this cannot duplicate the
  // text; it just stops silently swallowing a suggestion no one can act on.
  const uncertainCutoff = new Date(Date.now() - uncertainReconciliationHours * 60 * 60 * 1000);

  // Sent-linked first: a 'scheduled' decision whose queued row already went
  // SENT means the cron crashed between its sent-update and resolution. The
  // customer WAS texted — reopening would resurface a card on an answered
  // thread (and house-voice rows would later miscount as expired). Resolve
  // the used decision against the sent body; ignore the parked ones. Both
  // helpers are guarded, so racing a live cron iteration double-resolves to
  // the same verdict.
  try {
    // Status allowlist matches SENT_STATUSES: a delivery callback can flip
    // a sent row to 'delivered' before this sweep runs.
    const sentUsed = await db('agent_decisions as ad')
      .joinRaw("JOIN sms_log sl ON sl.metadata->>'agent_decision_id' = ad.id::text AND sl.status IN ('queued', 'sent', 'delivered')")
      .where({ 'ad.status': 'scheduled', 'ad.source_channel': 'sms' })
      .select('ad.id', 'sl.message_body', 'sl.admin_user_id');
    for (const row of sentUsed) {
      await resolveSuggestionAfterSend({
        decisionId: row.id,
        sentBody: row.message_body,
        reviewedBy: row.admin_user_id || 'Admin',
      });
    }

    const sentParked = await db('agent_decisions as ad')
      .joinRaw("JOIN sms_log sl ON jsonb_exists(COALESCE(sl.metadata->'parked_decision_ids', '[]'::jsonb), ad.id::text) AND sl.status IN ('queued', 'sent', 'delivered')")
      .where({ 'ad.status': 'scheduled', 'ad.source_channel': 'sms' })
      .distinct('ad.id')
      .pluck('ad.id');
    if (sentParked.length) {
      await ignoreParkedSuggestions({ decisionIds: sentParked, reviewedBy: 'Admin' });
    }
    if (sentUsed.length || sentParked.length) {
      logger.info(`[sms-suggest] recovered ${sentUsed.length} used + ${sentParked.length} parked decisions behind already-sent rows`);
    }
  } catch (recoverErr) {
    logger.warn(`[sms-suggest] sent-linked recovery failed: ${recoverErr.message}`);
  }

  // Then orphans: a 'scheduled' decision whose queued sms_log row no longer
  // exists in a live state (cancelled outside the cancel route, stale-claim
  // recovery marked it failed, or the process died mid-immediate-send)
  // would hang forever — reopen it into its own workflow's lifecycle; for
  // house-voice rows the created_at-keyed expiry gives it a terminal state
  // if it's already past the window.
  const reopened = await db('agent_decisions as ad')
    .where({ 'ad.source_channel': 'sms', 'ad.status': 'scheduled' })
    .where('ad.updated_at', '<', cutoff)
    .whereRaw(`NOT EXISTS (
      SELECT 1 FROM sms_log sl
      WHERE sl.status IN ('scheduled', 'sending')
        AND (
          sl.metadata->>'agent_decision_id' = ad.id::text
          OR jsonb_exists(COALESCE(sl.metadata->'parked_decision_ids', '[]'::jsonb), ad.id::text)
        )
        AND (
          (sl.metadata->>'manual_send_reservation' IS DISTINCT FROM 'true'
            AND sl.metadata->>'auto_send_reservation' IS DISTINCT FROM 'true')
          OR sl.created_at >= ?
          OR (sl.metadata->>'provider_outcome_uncertain' = 'true' AND sl.updated_at >= ?)
        )
    )`, [cutoff, uncertainCutoff])
    .update({
      status: 'pending_review',
      correction_note: 'Scheduled send never fired — suggestion reopened by the recovery sweep.',
      updated_at: new Date(),
    });
  if (reopened > 0) logger.info(`[sms-suggest] reopened ${reopened} orphaned scheduled suggestions`);
  return reopened;
}

async function expireStaleSuggestions({ maxAgeHours = EXPIRY_HOURS } = {}) {
  const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);
  return db.transaction(async (trx) => {
    // Single guarded UPDATE ... RETURNING — no SELECT-then-UPDATE window in
    // which the composer could resolve a row we then stomp to expired.
    const expired = await trx('agent_decisions')
      .where({ workflow: SUGGEST_WORKFLOW, status: 'pending_review' })
      .where('created_at', '<', cutoff)
      .update({
        status: 'expired',
        correction_note: `No staff action within ${maxAgeHours}h of the inbound.`,
        updated_at: new Date(),
      })
      .returning(['id', 'entity_id']);
    if (!expired.length) return 0;

    await revertDraftsToShadow(trx, expired.map((r) => r.entity_id));

    logger.info(`[sms-suggest] expired ${expired.length} stale suggestions`);
    return expired.length;
  });
}

const LEGACY_SHADOW_WORKFLOWS = Object.freeze([
  'estimate_conversion_sms',
  'service_scheduling_sms',
  'customer_sms_triage',
]);
const LEGACY_SHADOW_EXPIRY_DAYS = 7;

// Track 5C: expire obsolete June-era regex shadow pending_review rows in
// agent_decisions older than 7 days so they do not clog review queues forever.
// Keeps estimate-conversion-agent.js intact for telemetry and tests.
async function expireLegacyShadowDecisions({ maxAgeDays = LEGACY_SHADOW_EXPIRY_DAYS, database = db } = {}) {
  const days = Number.isFinite(Number(maxAgeDays)) && Number(maxAgeDays) > 0 ? Number(maxAgeDays) : LEGACY_SHADOW_EXPIRY_DAYS;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const expired = await database('agent_decisions')
    .whereIn('workflow', LEGACY_SHADOW_WORKFLOWS)
    .where({ status: 'pending_review' })
    .where('created_at', '<', cutoff)
    .update({
      status: 'expired',
      correction_note: `Auto-expired legacy shadow decision after ${days}d with no staff action.`,
      updated_at: new Date(),
    });
  if (expired > 0) logger.info(`[sms-suggest] auto-expired ${expired} legacy shadow agent_decisions row(s)`);
  return expired;
}

module.exports = {
  LEGACY_SHADOW_WORKFLOWS,
  LEGACY_SHADOW_EXPIRY_DAYS,
  expireLegacyShadowDecisions,
  VALID_MODES,
  AUTO_SEND_MODE,
  autoSendRequiresSuggest,
  ESCALATION_INTENTS,
  SUGGESTED_STATUS,
  SUGGEST_WORKFLOW,
  SUGGEST_AGENT_NAME,
  SUGGEST_DECISION_VERSION,
  EXPIRY_HOURS,
  HUMAN_REPLY_TYPES,
  SENT_STATUSES,
  isEscalationIntent,
  hasRedactionPlaceholder,
  hasPriceQuote,
  supersedeStaleSuggestions,
  suggestionAnchorIsStale,
  supersedeStaleDecision,
  newestInboundIdForThread,
  ignorePendingSuggestion,
  suggestionEligible,
  isPickerOfferSnapshot,
  schedulingOfferSuggestible,
  excludeGatedSchedulingSuggestions,
  decisionIsGatedSchedulingSuggestion,
  validateModeChange,
  splitPendingSuggestions,
  classifySendVerdict,
  getIntentMode,
  threadHasLiveAnswer,
  resolveDeliveryMode,
  resolveDraftStatus,
  listIntentModes,
  setIntentMode,
  publishSuggestion,
  sanitizeIntendedActions,
  revertDraftsToShadow,
  markSuggestionScheduled,
  parkThreadSuggestions,
  threadHasPendingSuggestion,
  createReplyHoldingReservation,
  settleReplyHoldingReservation,
  reserveHumanReply,
  settleHumanReply,
  sweepStaleSuggestionsAfterReply,
  reopenScheduledSuggestions,
  ignoreParkedSuggestions,
  resolveSuggestionAfterSend,
  recoverSuggestionHoldingStates,
  expireStaleSuggestions,
  lockSuggestThread,
};
