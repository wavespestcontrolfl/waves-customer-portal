'use strict';

// Profile capture and separately gated SMS follow-up share extraction receipts,
// the audited profile writer, commitment ledger, cron lock and exception bell.
// No customer communications, scheduling writes, account merges or money movement.
const db = require('../models/db');
const logger = require('./logger');
const { gateEnvValue, gateEnvTimestamp, promiseRecordEvidenceMode } = require('../config/feature-gates');
const numbers = require('../config/twilio-numbers');
const { runExclusive } = require('../utils/cron-lock');
const { recordAuditEvent } = require('./audit-log');
const NotificationService = require('./notification-service');
const { raiseAdminAlert, validStructuredFields, cutAtWord, breaksAlertRules, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { validate: isUuid } = require('uuid');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { hashExtractionSource, recordExtractionAttempt, shouldSkipExtraction, TERMINAL_STATUSES } = require('./data-hygiene/source-extraction-store');
const { stalePendingExtractionProposals, findPendingExtractionProposal, upsertSensitiveProposal, findSmsExtractionProposals, buildIdempotencyKey } = require('./data-hygiene/proposal-store');
const { resolvePropertyPreferencesTarget, applyPropertyPreferenceValue } = require('./data-hygiene/property-preferences');
const { VERSION, extractSmsOperations, explicitContactPreference, matchesAccessCode, statesClock } = require('./sms-operational-extractor');
const { NOTE_FIELDS, noteVerdict, saveNote } = require('./message-note-save');
const { IRRIGATION_INPUT_FIELDS } = require('./irrigation-schedule-confirmation');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { isSmsReaction } = require('./sms-intent');
const { parseETDateTime, etDateString, addETDays } = require('../utils/datetime-et');
const { verifyThreadCompletion, BASIS: THREAD_BASIS } = require('./sms-commitment-thread-close');
const { customerDidIt, loadSmsFulfillmentEvidence, verifySmsFulfillment, revalidateSmsFulfillment, admissibleWitness, replyFulfillment, withExtendedEvidence, fulfillmentFingerprint, SYSTEM_EVENT_TYPES, PROVIDER_RETRY_MS, WITNESS_TRANSITION_STATUSES, LOGGED_MOVE_SQL, PAYMENT_WITNESS_KINDS, paymentEvidenceRow } = require('./sms-commitment-fulfillment');
const { witnessChangeSignature, recordHardProofShadow } = require('./sms-hard-proof-shadow');
const { dismissObsoleteSmsCommitment } = require('./commitment-obsolete-check');
const textCalendar = require('./text-promise-calendar');

const { hashSensitiveValue } = require('./data-hygiene/sensitive-vault');
const REPLAY_VERSION = `${VERSION}:replay`;

const enabled = () => gateEnvValue('GATE_SMS_OPERATIONAL_ACTIONS');
const smsCommitmentsEnabled = () => enabled() && gateEnvValue('GATE_SMS_COMMITMENT_FOLLOWUP');
// The reader writes a text's facts only while its gate is on and the text came at or after the activation time.
const readerWritesTextFrom = (createdAt) => {
  const since = gateEnvTimestamp('GATE_SMS_OPERATIONAL_ACTIONS_SINCE');
  return enabled() && Boolean(since) && new Date(createdAt) >= since;
};
const HUMAN_TYPES = ['manual', 'ai_approved', 'ai_revised'];
const SOURCE_COLUMNS = ['id', 'customer_id', 'direction', 'message_body', 'message_type', 'created_at', 'from_phone', 'to_phone', 'status', 'twilio_sid', 'admin_user_id'];
const EXCLUDED_TYPES = ['opt_out', 'opt_in', 'sms_reaction', 'help_request'];
// Owner decision 2026-09-07: bounded typed fields auto-apply, each behind its
// strict validator. Owner 2027-01-01: a lasting request saves itself too, as a
// dated line in the customer's own words (message-note-save.js). The irrigation
// notes, and every free-form fact of a replay, stay pending proposals in the
// data-hygiene queue.
const AUTO_APPLY_FIELDS = new Set(['contact_preference', 'neighborhood_gate_code', 'property_gate_code', 'lockbox_code', 'garage_code']);
const tail = (v) => String(v || '').replace(/\D/g, '').slice(-10);
// A sentence can request the same kind of work for two properties or two
// recipients/deliverables. Keep that scope in identity. Source-row locking
// and operational_analysis prevent a reworded retry from committing a
// second extraction of the same SMS.
const keyOf = (item) => `${item.party}:${item.kind}:${hashExtractionSource(
  JSON.stringify([item.quote, item.property_id, item.description]),
).slice(0, 20)}`;

// `unlinked`: an inbound text from a number with no customer record (the
// access codes net files it for the office to link); every other rule holds.
function eligibleMessage(message = {}, { captured = false, unlinked = false } = {}) {
  const statuses = captured ? ['sent', 'delivered', 'failed', 'undelivered'] : ['sent', 'delivered'];
  const ourNumber = message.direction === 'inbound' ? message.to_phone : message.from_phone;
  return (!!message.customer_id || (unlinked && message.direction === 'inbound')) && !!message.message_body
    && !isInternalTestCustomerId(message.customer_id)
    && tail(ourNumber) !== tail(numbers.tollFree.number)
    && !!numbers.findByNumber(ourNumber)
    && !EXCLUDED_TYPES.includes(message.message_type)
    // Loud tapbacks are stored as ordinary inbound rows; the webhook's own
    // detector keeps every reaction out of profile extraction.
    && !isSmsReaction(message.message_body)
    && (message.direction === 'inbound'
      // Automated senders also use "manual"; persisted staff attribution
      // must accompany a human message type before capturing a promise.
      || (smsCommitmentsEnabled() && !!message.admin_user_id
        && HUMAN_TYPES.includes(message.message_type) && statuses.includes(message.status)));
}

// Explicit time windows anywhere in the current SMS require staff review,
// independent of the model's duration label: relative windows, absences and
// travel, seasons, weekdays and calendar dates all bound an instruction.
// Movement "through" a gate or an ordinal door on its own does not.
const WEEKDAY = String.raw`(?:(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b|(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\.)`;
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const ORDINAL_DAY = String.raw`(?:[12]?\d|3[01])(?:st|nd|rd|th)`;
const COUNT = String.raw`(?:\d+|an?|one|two|three|four|five|six|seven|several|(?:a )?few|(?:a )?couple(?: of)?)`;
const TEMPORARY_INSTRUCTION = new RegExp([
  String.raw`\b(?:today|tomorrow|tonight|temporar(?:y|ily)|for now|currently|right now|at the moment|in the meantime|one[- ]time|upcoming|during|until|till|vacation|holiday|snowbird|travel(?:l)?ing)\b`,
  String.raw`\b(?:for|before|at|after) (?:our|your|the|this|my) (?:next |upcoming |scheduled )?(?:visit|service|appointment|treatment)\b`,
  String.raw`\bfor the (?:time being|moment|rest of)\b`,
  String.raw`\b(?:just|only) (?:for|on|this|today|tomorrow|tonight|once)\b`,
  String.raw`\bthis (?:time|once|visit|appointment|service|round|week(?:end)?|month|morning|afternoon|evening|summer|winter|spring|fall)\b`,
  String.raw`\bnext (?:visit|appointment|service|time|week|month)\b`,
  String.raw`\b(?:next|coming|following) (?:${COUNT} )?(?:days?|weeks?|months?|visits?)\b`,
  String.raw`\bfor (?:the next |another )?${COUNT} (?:days?|weeks?|months?|nights?)\b`,
  String.raw`\bover the (?:weekend|summer|winter|holidays?)\b`,
  String.raw`\b(?:through|thru) (?:the (?:weekend|end of|summer|winter|spring|fall|holidays?|week|month)\b|${WEEKDAY}|${MONTH}\b)`,
  String.raw`\bout of (?:town|the country|state)\b`,
  String.raw`\bon (?:a |our |my )?(?:trip|cruise|honeymoon)\b`,
  String.raw`\baway (?:until|till|through|thru|for|on|this|next|starting)\b`,
  String.raw`\b(?:while|when|whilst) (?:(?:we|i|they)(?:[’']re| are|[’']m| am)? )?(?:away|gone|out of town)\b`,
  String.raw`\b(?:we|i|they)(?:[’']re| are|[’']m| am|[’']ll be| will be|[’']ve| have) (?:away|gone|out|off|leaving|not (?:here|home|around|in town)|unavailable)\b`,
  String.raw`\b(?:back|return(?:s|ing)?) in ${COUNT} (?:days?|weeks?|months?)\b`,
  String.raw`\b${WEEKDAY}`,
  String.raw`\b${MONTH}\.? ?(?:${ORDINAL_DAY}|\d{1,2})\b`,
  String.raw`\b(?:${ORDINAL_DAY}|\d{1,2}) (?:of )?${MONTH}\b`,
  String.raw`\b(?:on|by|until|till|before|after|around|starting) the ${ORDINAL_DAY}\b`,
  String.raw`\b\d{1,2}/\d{1,2}(?:/\d{2,4})?\b`,
  String.raw`\b\d{4}-\d{2}-\d{2}\b`,
].join('|'), 'i');

// Codex #4816 r20: relative or calendar timing the customer stated ("call me
// tomorrow", "this afternoon", "Friday", "mid Oct", "in 2 days") is still
// stated timing when the extractor leaves due_text empty; it must not be
// replaced by a per-kind default that could ring before that period.
// One unit vocabulary for every relative-offset form, so no form carries a
// shorter unit list than another (Codex #4816 r25/r33): OFFSET_UNIT after
// "in / within / give me …", SPAN_UNIT after "next / coming / following /
// over the next". "this year" stays out: "ants all this year" is usually
// the past, and a false match would drop a real follow-up's bell.
const OFFSET_UNIT = String.raw`(?:secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|weeks?|wks?|months?|mos?|years?|yrs?)`;
const SPAN_UNIT = String.raw`(?:days?|weeks?|months?|years?)`;
// What the customer asks ABOUT is the topic, not the deadline: "call me
// about my next visit", "about this month's invoice", "regarding Friday's
// service" (Codex #4816 r37–r39 kept finding one topical form per round).
// The clause after about/regarding/concerning, up to the next punctuation,
// is dropped before the timing test; "in/within/after/give me about 2
// hours" is an offset, not a topic, and stays. "from" names the source
// of an artifact ("the report from this morning", Codex #4816 r41). Erring
// toward the default deadline is the safe side: a missed bell is the worse
// failure.
// The clause always takes its first word ("about tomorrow's visit", "about
// my next visit"), then stops before a word that starts a trailing deadline
// ("about my invoice tomorrow", "... on Friday", "... by 5", "... next
// week"), so that timing is still tested (Codex #4816 r40).
const TRAILING_TIMING_START = String.raw`(?:today|tomorrow|tmrw|tonight|asap|eod|eow|by|before|after|on|until|till|at|in|within|later|end`
  + String.raw`|(?:mon|tues|wednes|thurs|fri|satur|sun)day|this (?:morning|afternoon|evening|week(?:end)?)|next (?:week(?:end)?|month|year))\b`;

// A possessive period names the topic, not the deadline: "about this
// month's invoice", "tomorrow's appointment", "Friday's visit" (Codex #4816
// r38). NOT_POSSESSIVE follows each bare period form.
const NOT_POSSESSIVE = String.raw`(?!['’]s\b)`;
const STATED_TIMING = new RegExp([
  String.raw`\b(?:today|tomorrow|tmrw|tonight|this (?:morning|afternoon|evening|week(?:end)?|month)|next (?:week(?:end)?|month|year)|later (?:today|this week)|end of (?:the )?(?:day|week|month|year)|eod|eow)\b${NOT_POSSESSIVE}`,
  // Day parts after a timing preposition ("call me in the morning", "after
  // work"), or plural as a standing preference ("evenings are best"). A bare
  // "good morning" is a greeting, not timing (Codex #4816 r24).
  String.raw`\b(?:in the|during the|by|before|after|around|until|till|early|late) (?:morning|afternoon|evening|night)\b`,
  String.raw`\b(?:mornings|afternoons|evenings|nights)\b`,
  // The period forms TEMPORARY_INSTRUCTION already knows (Codex #4816 r27).
  String.raw`\bover the (?:weekend|summer|winter|holidays?|next (?:${COUNT} )?${SPAN_UNIT})\b`,
  String.raw`\b(?:through|thru) the (?:weekend|week|month)\b`,
  String.raw`\b(?:next|coming|following) (?:${COUNT} )?${SPAN_UNIT}\b${NOT_POSSESSIVE}|\bnext time\b`,
  // A next visit is timing only when a timing preposition introduces it
  // ("at the next visit", "before my next appointment"); "call to discuss
  // the next appointment" names the topic (Codex #4816 r42).
  String.raw`\b(?:at|on|during|before|after|by|until|till|for)(?: (?:the|my|our|your))? next (?:visit|appointment|service)\b`,
  String.raw`\b(?:after|before) (?:work|school|lunch|dinner|noon)\b|\b(?:at )?lunch ?time\b`,
  String.raw`\b${WEEKDAY}${NOT_POSSESSIVE}`,
  // Undotted abbreviations ("call me Fri"). Wed/sat/sun double as ordinary
  // words, so they count only after a day preposition (Codex #4816 r21).
  String.raw`\b(?:mon|tue|tues|thu|thur|thurs|fri)\b`,
  String.raw`\b(?:on|by|next|this|til|till|until|before|after) (?:wed|sat|sun)\b`,
  // Any relative offset introduced as one, every unit and its abbreviations
  // ("in 30 min", "within 2 hrs", "in half an hour", "give me 20 mins"), and
  // "in a bit" / "in a few" — Codex #4816 r25 closes the family rather than
  // one unit at a time. Bare "later", "shortly" or "2 hours" are left out:
  // an undated row never bells, so a false match would drop a real
  // follow-up, while a vague "later" only makes the default bell early.
  // "about"/"like"/"around" only qualify an introducer ("in about 2 hours"):
  // standing alone they describe a topic or history ("about 2 years of
  // invoices", "here like 2 hours"), not callback timing (Codex #4816 r37).
  String.raw`\b(?:in|within|after|give me)(?: (?:about|like|around|roughly|maybe))? (?:(?:${COUNT}|half an?|an?(?: half)?|\d+(?:\.\d+)?)\s*(?:-|to|or)?\s*(?:\d+\s*)?)${OFFSET_UNIT}\b`,
  String.raw`\b(?:in|after) (?:a (?:bit|few|while|sec|second|minute|moment)|a little (?:bit|while)|a few)\b`,
  String.raw`\b(?:mid|early|late)[- ]?(?:${MONTH}\b|next (?:week|month|year)\b)`,
  String.raw`\b${MONTH}\.? ?(?:${ORDINAL_DAY}|\d{1,2})\b`,
  String.raw`\b(?:${ORDINAL_DAY}|\d{1,2}) (?:of )?${MONTH}\b`,
  // The calendar-date forms match TEMPORARY_INSTRUCTION's, ISO included
  // (Codex #4816 r23).
  String.raw`\b(?:on|by|until|till|before|after|around|starting) the ${ORDINAL_DAY}\b`,
  String.raw`\b\d{1,2}/\d{1,2}(?:/\d{2,4})?\b`,
  String.raw`\b\d{4}-\d{2}-\d{2}\b`,
].join('|'), 'i');

// Stops before any word where STATED_TIMING itself matches, so every date
// form it knows ("10/14", "Oct 14", "the 15th", weekdays) survives, plus the
// preposition starts above (Codex #4816 r43).
// "from" names a source ("the report from this morning", r41) unless an
// open-ended marker makes it a start date ("call me from Friday onward",
// "from tomorrow on", r44): then the clause is left for the timing test.
// The other introducers always take their first word ("about tomorrow's
// visit").
const TOPIC_STOP = String.raw`(?!${TRAILING_TIMING_START}|${STATED_TIMING.source})`;
// The marker must directly follow the start expression (at most three
// words in): "the service that happened on Friday" is a source (r46).
const RECORD_NOUN = String.raw`(?:reports?|photos?|pictures?|pics|videos?|images?|invoices?|statements?|bills?|receipts?|records?|notes|results|readings|logs?|data|charges|paperwork|documents?)`;
const FROM_START_DATE = String.raw`(?!(?:[^\s,.;!?]+\s+){1,3}(?:on|onwards?|forward|until|till|through|thru)\b)`;
const TOPIC_CLAUSE = new RegExp(
  // After a record noun, "from" names what the record covers, a range's
  // end date included ("the report from Friday through Sunday", Codex #4816
  // r48); it still stops before a trailing deadline ("the report from last
  // week tomorrow", r50).
  String.raw`(?<=\b${RECORD_NOUN}\s)from\s+[^\s,.;!?]+`
  + String.raw`(?:\s+(?:(?:that|which|who|where)\s[^,.;!?]*|(?:through|thru|until|till|to)\s+[^\s,.;!?]+|${TOPIC_STOP}[^\s,.;!?]+))*`
  + String.raw`|(?<!\b(?:in|within|after|give me) )\b`
  + String.raw`(?:(?:about|regarding|concerning|re:|in regards? to|with regards? to)\s+|from\s+${FROM_START_DATE})`
  // A relative clause ("the service that happened on Friday") describes the
  // topic, so it runs to the clause end, its dates included (r46).
  + String.raw`[^\s,.;!?]+(?:\s+(?:(?:that|which|who|where)\s[^,.;!?]*|${TOPIC_STOP}[^\s,.;!?]+))*`, 'gi');
function withoutTopics(quote) {
  return String(quote || '').replace(TOPIC_CLAUSE, ' ');
}

// Owner ruling 2026-09-28: the exact same-day tokens that still leave a
// Waves obligation undated below ("today", "tonight", the day-part trio,
// "later today", "eod", "end of (the) day") — the subset of STATED_TIMING's
// own vocabulary that names TODAY specifically, never a longer span ("this
// week/month" stay out on purpose: those keep the legacy undated behavior).
// NOT_POSSESSIVE follows every form, as in STATED_TIMING, so "today's
// appointment" or "tonight's visit" names the topic and is left to the
// existing per-kind handling (Codex #5170 r3 P2). A qualifier bound to the
// same-day form ("later tonight", "any time today", "sometime this
// afternoon") is part of it, so stripping takes it too and it never reads
// as a later option below (r3 P2).
const SAME_DAY_QUALIFIER = String.raw`(?:(?:later|any ?time|some ?time|early|late) )?`;
const SAME_DAY_TIMING = new RegExp([
  String.raw`\btoday\b${NOT_POSSESSIVE}`,
  String.raw`\btonight\b${NOT_POSSESSIVE}`,
  String.raw`\bthis (?:morning|afternoon|evening)\b${NOT_POSSESSIVE}`,
  String.raw`\beod\b${NOT_POSSESSIVE}`,
  String.raw`\bend of (?:the )?day\b${NOT_POSSESSIVE}`,
].map((form) => String.raw`\b${SAME_DAY_QUALIFIER}${form.slice(2)}`).join('|'), 'i');
// Global twin used only to strip every same-day occurrence before re-testing
// STATED_TIMING on what is left (Codex conventions keep the stateful global
// regex out of resolveDueDeadline's own module-level .test() calls).
const SAME_DAY_TIMING_STRIP = new RegExp(SAME_DAY_TIMING.source, 'gi');
// A later option offered beside the same-day timing ("today or next visit",
// "today, otherwise whenever") that STATED_TIMING does not recognize on its
// own (a bare "next visit" needs a preposition there) keeps the legacy
// undated row: a same-day deadline would bell before the option the customer
// allowed (Codex #5170 r1 P2). Only a later OPTION counts, never the bare
// word "or": "today or not", "call or text me today" and "this afternoon or
// tonight" stay same-day (r2 P2).
const SAME_DAY_ALTERNATIVE = /\bnext (?:visit|appointment|service|time)\b|\b(?:whenever|any ?time|some ?time|later(?! today)|another (?:day|time)|some ?other (?:day|time)|a different (?:day|time))\b/i;

// Outcomes a visit-only fact may reach without anyone needing to act: the
// duration verdict itself and the scope/authority guards that can run before
// it. Safety reviews (REVIEW_ON_NEGATION) are deliberately absent.
const VISIT_ONLY_SILENCED_OUTCOMES = ['temporary_instruction', 'property_ambiguous', 'contact_authority', 'conflicting_facts', 'mixed_topics'];

// A negated or uncertain report does not establish an active system or a
// pet on site (next-stop alerts treat any pet_details as a pet). Keep these
// as review exceptions before the shared write, whatever the model labelled.
const NEGATED_OR_UNCERTAIN = /\b(?:no|not|never|without|none|unsure|uncertain|maybe|perhaps|might|removed|used to|anymore|any more|passed away|gone|lack(?:s|ing)?)\b|n['’]t/i;
const REVIEW_ON_NEGATION = Object.freeze({ pet_details: 'pet_needs_review',
  ...Object.fromEntries(IRRIGATION_INPUT_FIELDS.map((field) => [field, 'irrigation_needs_review'])) });

function factVerdict(fact, { properties, current = {}, expectedCurrent = current, senderIsPrimary, messageBody = '' }) {
  if (!senderIsPrimary) return 'contact_authority';
  if (properties.length !== 1 || fact.property_id !== properties[0].id) return 'property_ambiguous';
  if (fact.duration !== 'durable' || TEMPORARY_INSTRUCTION.test(`${messageBody} ${fact.quote}`)) return 'temporary_instruction';
  if (fact.field === 'contact_preference'
    && explicitContactPreference(fact.quote) !== fact.value) return 'preference_uncertain';
  if (fact.field.endsWith('_code') && !matchesAccessCode(fact, { messageBody, properties })) return 'code_uncertain';
  const maxLength = { neighborhood_gate_code: 100, property_gate_code: 100, lockbox_code: 100,
    garage_code: 100, irrigation_controller_location: 200 }[fact.field] ?? 600;
  if (fact.value.length > maxLength) return 'value_too_long';
  const before = current[fact.field] ?? null;
  if (before !== (expectedCurrent[fact.field] ?? null)) return 'changed_during_extraction';
  if (before === fact.value) return 'unchanged';
  // Existing information is not erased merely because a new model pass
  // found different wording. Explicit correction policy is owner-reviewed.
  if (![null, ''].includes(before)) return 'existing_value_conflict';
  return 'apply';
}

// A grounded free-form fact for an empty field is offered to staff through the
// existing sensitive-proposal path: the same row shape, vault and approve
// route the data-hygiene extraction phase uses (create-on-apply when the
// customer has no preferences row yet).
async function proposeFact(trx, message, fact, current) {
  // The same SMS is also dual-written to the unified inbox, where the admin
  // extraction phase may already have proposed this field from a regex
  // fragment, and an older SMS can be retried after a newer one succeeded.
  // The customer's newest statement wins. Only a matching Twilio identity
  // identifies a twin; a distinct newer correction always outranks this SMS.
  if (await findPendingExtractionProposal({ trx, scope_id: message.customer_id, field: fact.field,
    newerThan: message.created_at, sameMessageSid: message.twilio_sid })) return { id: null, created: false };
  const input = {
    rule_id: 'extract.sms_profile', rule_version: VERSION, resource_type: 'property_preferences',
    resource_id: current?.id || null, scope_type: 'customer', scope_id: message.customer_id, field: fact.field,
    current_value: current?.[fact.field] ?? null, proposed_value: fact.value,
    source: 'message-extraction', confidence: 0.9, tier: 'medium', is_sensitive: true,
    // The proposals API returns evidence without the audited reveal step, so
    // the text itself stays in the vault and the customer conversation.
    evidence: { evidence_source_type: 'message', evidence_source_id: message.id, sms_log_id: message.id,
      channel: 'sms', source_at: new Date(message.created_at).toISOString(), twilio_sid: message.twilio_sid || null,
      property_id: fact.property_id, extractor_version: VERSION,
      source_excerpt: 'Customer SMS; the text is in the vault and the customer conversation.' },
  };
  // Re-extraction can return an identical proposal. Preserve its pending or
  // terminal disposition before retiring siblings; the idempotent insert
  // would otherwise leave that very proposal stale with no replacement.
  const prior = await findSmsExtractionProposals({ trx, scope_id: message.customer_id,
    sms_log_id: message.id, twilio_sid: message.twilio_sid });
  const sameFact = prior.filter((proposal) => proposal.field === fact.field
    && proposal.evidence?.after_hash === hashSensitiveValue(fact.value));
  const existing = sameFact.find((proposal) => proposal.status !== 'pending') || sameFact[0]
    || await trx('data_hygiene_proposals').where({ idempotency_key: buildIdempotencyKey(input) }).forUpdate().first('id', 'status');
  if (existing) return { id: existing.status === 'pending' ? existing.id : null, created: false };
  const retired = await stalePendingExtractionProposals({ trx, scope_id: message.customer_id, field: fact.field,
    notNewerThan: message.created_at, sameMessageSid: message.twilio_sid });
  const proposal = await upsertSensitiveProposal(input, { trx });
  return { id: proposal.id, created: proposal.inserted, retired_proposal_ids: retired.map((row) => row.id).sort() };
}

// Why a fact needs a person to read the message, whatever its field's own rules say, or null. The safety review
// outranks the duplicate-field conflict: a cat plus "not sure about the dog" is two pet_details facts, and the
// uncertain one must still ring (Codex #4816 r38). Every free-form value is the whole message, so two distinct
// free-form fields in one batch claim the same text for different topics.
function unclearFact(fact, facts, messageBody) {
  if (REVIEW_ON_NEGATION[fact.field] && NEGATED_OR_UNCERTAIN.test(messageBody)) return REVIEW_ON_NEGATION[fact.field];
  if (facts.filter((f) => f.field === fact.field).length > 1) return 'conflicting_facts';
  if (AUTO_APPLY_FIELDS.has(fact.field)) return null;
  return facts.some((f) => f.field !== fact.field && !AUTO_APPLY_FIELDS.has(f.field)) ? 'mixed_topics' : null;
}

// The email reader (email-operational-actions.js) saves its notes through this too, with `channel: 'email'`.
async function applyFacts(trx, message, facts, context) {
  const outcomes = [];
  let persistedCurrent = context.current;
  for (const fact of facts) {
    if (context.replayAppliedFields?.has(fact.field)) {
      outcomes.push({ ...fact, outcome: 'previously_applied' });
      continue;
    }
    const savesNote = !context.replayAppliedFields && NOTE_FIELDS.has(fact.field);
    const verdict = unclearFact(fact, facts, message.message_body) || (savesNote
      ? noteVerdict(fact, { ...context, current: persistedCurrent, sourceAt: message.created_at, channel: message.channel,
        oneVisitWords: TEMPORARY_INSTRUCTION.test(`${message.message_body} ${fact.quote}`) })
      : factVerdict(fact, context));
    if (verdict !== 'apply') { outcomes.push({ ...fact, outcome: verdict }); continue; }
    if (savesNote) {
      const saved = await saveNote({ trx, customerId: message.customer_id, fact, current: persistedCurrent, extractorVersion: VERSION,
        source: { channel: message.channel || 'sms', id: message.id, at: message.created_at, twilioSid: message.twilio_sid } });
      persistedCurrent = saved.current;
      context.current = { ...context.current, id: persistedCurrent.id, [fact.field]: persistedCurrent[fact.field] };
      outcomes.push({ ...fact, outcome: saved.outcome });
      continue;
    }
    // An explicit replay can offer new facts to staff but cannot refill a
    // cleared field or repeat an automatic write from an older message.
    if (context.replayAppliedFields || !AUTO_APPLY_FIELDS.has(fact.field)) {
      const proposal = await proposeFact(trx, message, fact, persistedCurrent);
      const proposalId = proposal.id;
      outcomes.push({ ...fact, outcome: proposalId ? 'proposed' : 'superseded', proposal_id: proposalId,
        proposal_created: proposal.created,
        ...(proposal.retired_proposal_ids?.length ? { retired_proposal_ids: proposal.retired_proposal_ids } : {}) });
      continue;
    }
    // A newer distinct pending proposal for this typed field (the extraction
    // phase saw a later message) outranks an older retried SMS: leave it to staff.
    if (await findPendingExtractionProposal({ trx, scope_id: message.customer_id, field: fact.field,
      newerThan: message.created_at, sameMessageSid: message.twilio_sid })) {
      outcomes.push({ ...fact, outcome: 'superseded' });
      continue;
    }
    const proposal = { scope_id: message.customer_id, field: fact.field, resource_id: persistedCurrent?.id || null };
    const target = await resolvePropertyPreferencesTarget({ trx, proposal, currentRaw: persistedCurrent?.[fact.field] ?? null });
    await applyPropertyPreferenceValue({ trx, proposal, target, proposedRaw: fact.value });
    // The admin extraction phase may already hold a pending proposal for this
    // field; its approve would now fail the before-value check, so retire it
    // here instead of leaving stale review work.
    await stalePendingExtractionProposals({ trx, scope_id: message.customer_id, field: fact.field });
    await recordAuditEvent({ trx, critical: true, actor_type: 'system', action: 'sms.property_preference.updated',
      resource_type: 'property_preferences', resource_id: target.id,
      metadata: { sms_log_id: message.id, customer_id: message.customer_id, property_id: fact.property_id,
        field: fact.field, extractor_version: VERSION } });
    persistedCurrent = { ...target, [fact.field]: fact.value };
    // A row created by this batch hydrates DB defaults, not customer
    // choices. Keep untouched logical fields empty while CAS uses the
    // actual persisted values under the transaction's row lock.
    context.current = { ...context.current, id: target.id, [fact.field]: fact.value };
    outcomes.push({ ...fact, outcome: 'applied' });
  }
  return outcomes;
}

// A scheduled send has a durable queue row and may also have a provider log.
// Always retain the queue identity, including before it settles and when the
// provider log is absent. Body equality is not identity: distinct sends stay
// separate, and send-time rendering/phone refresh may change the provider row.
function withoutScheduledDeliveryTwins(query, alias) {
  query.whereNotExists(function scheduledQueue() {
    this.select(1).from('sms_log as scheduled_source')
      .where(`${alias}.direction`, 'outbound')
      .where('scheduled_source.direction', 'outbound')
      .whereNotNull('scheduled_source.scheduled_for')
      .whereRaw("scheduled_source.id::text = ??->>'scheduled_sms_log_id'", [`${alias}.metadata`])
      .whereRaw('scheduled_source.customer_id = ??', [`${alias}.customer_id`]);
  });
}

async function scheduledSourceMessage(conn, message) {
  if (message?.direction !== 'outbound') return message;
  // Keep queue identity but use the actual send's text, endpoints, time and
  // status. Recovery may re-stamp the queue hours later; relative deadlines
  // must not move with it. Locking the delivery also closes callback races.
  const delivery = await conn('sms_log').where({ direction: 'outbound', customer_id: message.customer_id })
    .whereRaw("metadata->>'scheduled_sms_log_id' = ?", [message.id])
    .orderBy('created_at', 'desc').orderBy('id', 'desc').forUpdate().first(...SOURCE_COLUMNS);
  return delivery ? { ...delivery, id: message.id, operational_analysis: message.operational_analysis } : message;
}

async function loadMessageContext(conn, message) {
  message = await scheduledSourceMessage(conn, message);
  const [history, properties, preferences] = await Promise.all([
    // codex #4331 P2 (structural pass): an unresolved review-ask reservation
    // must not read as prior history for this operational-action extraction.
    excludeUnresolvedSendReservations(conn('sms_log').where({ customer_id: message.customer_id }).where('created_at', '<', new Date(message.created_at)))
      .where(function endpoints() {
        this.where({ from_phone: message.from_phone, to_phone: message.to_phone })
          .orWhere({ from_phone: message.to_phone, to_phone: message.from_phone });
      }).orderBy('created_at', 'desc').limit(20).select(...SOURCE_COLUMNS),
    conn('customer_properties').where({ customer_id: message.customer_id, active: true })
      .select('id', 'is_primary', 'address_line1', 'address_line2', 'city', 'zip'),
    conn('property_preferences').where({ customer_id: message.customer_id }).first(),
  ]);
  return { message, history: history.reverse(), properties, preferences: preferences || {}, captureCommitments: smsCommitmentsEnabled(), captureAdditionalProperties: require('./sms-additional-properties').enabled() };
}

async function appliedSmsProfileFields(conn, message) {
  const [audits, proposals] = await Promise.all([
    conn('audit_log').where({ action: 'sms.property_preference.updated', resource_type: 'property_preferences' })
      .whereRaw("metadata->>'sms_log_id' = ?", [message.id]).pluck('metadata'),
    findSmsExtractionProposals({ trx: conn, scope_id: message.customer_id,
      sms_log_id: message.id, twilio_sid: message.twilio_sid }),
  ]);
  return new Set([...audits.map((entry) => entry.field),
    ...proposals.filter((proposal) => ['approved', 'auto_applied', 'reverted'].includes(proposal.status)).map((proposal) => proposal.field)]);
}

// R5 — per-kind default deadlines (owner ruling 2026-09-24: "actions vs
// follow-ups should have different timeframes"). Applied only when the
// extractor could not resolve an explicit stated due_at (groundExtraction
// keeps a bare "this morning"/"mid Oct" undated on purpose). Quick
// request/response asks get a same-day window; everything else, paperwork,
// reports and a technician follow-up included, gets a day (owner 2026-12-28,
// "I think paperwork should be 24 hours", and the same for the technician).
// The deadline is stamped when the item is written, so an open item keeps the
// one it has.
// send_reschedule_link sits with schedule_visit: both ask Waves to move a
// booking, one by hand and one by texting the self-serve link.
const DEFAULT_DEADLINE_HOURS = Object.freeze({
  callback: 4, send_appointment_confirmation: 4,
  schedule_visit: 24, send_reschedule_link: 24, send_estimate: 24, other: 24,
  send_report: 24, send_paperwork: 24, technician_follow_up: 24,
});
// Owner ruling 2026-09-24 (late): a promise Adam made himself is the ask
// most likely to embarrass him if it slips, so it always gets the tighter
// 48h window — overriding the per-kind table above, regardless of kind.
const PROMISE_DEFAULT_DEADLINE_HOURS = 48;
// The kinds whose own 24 hours (owner 2026-12-28) hold for a promise too keep them. Every kind a Waves promise
// can carry is in the per-kind table (the extractor's promiseKind).
const PROMISE_DEADLINE_HOURS = Object.freeze({
  ...Object.fromEntries(Object.keys(DEFAULT_DEADLINE_HOURS).map((kind) => [kind, PROMISE_DEFAULT_DEADLINE_HOURS])),
  send_report: 24, send_paperwork: 24, technician_follow_up: 24,
});

// due_basis: 'stated' when the extractor grounded an explicit deadline in
// the source text; 'default_kind' when either this per-kind/basis table or
// the same-day rule below filled one in instead; null when the kind has no
// default and nothing was stated (legacy behavior — refreshSmsCommitments'
// null-due branch still applies).
//
// due_basis reuse (owner ruling 2026-09-28): the same-day rule below could
// have introduced its own 'same_day' value, but call_commitments carries a
// CHECK constraint enumerating due_basis ('stated' | 'suggested' |
// 'default_kind' — see migrations 20260901000010/20260925000001/…000002),
// and NEVER EDIT AN EXISTING MIGRATION rules out widening it in place; a new
// value needs a new migration for a distinction no reader currently needs.
// Every due_basis reader was checked (grep -rn due_basis server/): the Calls
// tab only special-cases 'suggested' for its "(suggested)" label
// (CallIntelligencePanel.jsx); nothing anywhere branches on 'default_kind'
// specifically. A same-day deadline IS a default this per-kind/basis table
// would otherwise have filled in — it fires only where R5's table already
// would have — so it reuses 'default_kind' rather than add a migration and
// an enum value for a rendering distinction no surface asks for.
// End of the business day on an ET calendar date (8 PM ET matches the
// follow-up SLA's 8 AM–8 PM ET window). Less than an hour after the text
// (it lands after ~7 PM ET) pushes the deadline to 9 AM ET the next morning
// instead of bell-in-an-hour. parseETDateTime does the DST-correct
// wall-clock -> instant conversion; never hand-roll the offset here.
function endOfBusinessDay(day, messageDate) {
  const endOfDay = parseETDateTime(`${day}T20:00`);
  return endOfDay.getTime() - messageDate.getTime() < 3600000
    ? parseETDateTime(`${etDateString(addETDays(endOfDay, 1))}T09:00`)
    : endOfDay;
}

function resolveDueDeadline(item, messageCreatedAt) {
  if (item.due_at) return { due_at: item.due_at, due_basis: 'stated' };
  // Defaults are Waves' own service windows. A customer-owned promise ("I'll
  // send photos") keeps the legacy undated behavior; a 48h stamp would show
  // the customer's own action as an overdue follow-up (Codex #4816 r2).
  if (item.party !== 'waves') return { due_at: null, due_basis: null };
  // The customer DID state a time ("tomorrow at 9 or 10", "mid Oct") that the
  // extractor could not resolve to a clock instant: leave it undated rather
  // than manufacture a per-kind deadline that contradicts what was said
  // (Codex #4816 r1). The row still closes on evidence; it never bells.
  // The grounded quote only, never the rest of the message (Codex #4816 r28
  // reversing r22): an undated row never bells, so timing borrowed from an
  // unrelated sentence ("The treatment on 2026-08-01 failed; please call
  // me") would silently drop a real follow-up, while timing a shortened
  // quote omits only makes the default bell early. A missed bell is the
  // worse failure.
  // timing_unverified is computed from every clock in the SMS; it speaks for
  // this obligation only when its own quote states a clock ("Call me at 3
  // and send the estimate" leaves the estimate its default — Codex #4816 r31).
  const unresolvedClock = item.timing_unverified && statesClock(item.quote);
  // A staff promise naming a day but no clock ("I'll stop by today",
  // "tomorrow", "Wednesday", "this weekend"): the extraction names the day
  // and groundExtraction checked it (due_date). Due at the end of that
  // business day (owner-approved staff-promise plan, 2026-09-28).
  if (item.basis === 'promise' && item.due_date && !unresolvedClock) {
    return { due_at: endOfBusinessDay(item.due_date, new Date(messageCreatedAt)).toISOString(), due_basis: 'default_kind' };
  }
  // Quotes are short excerpts; the cap keeps the timing regexes bounded.
  const strippedQuote = withoutTopics(String(item.quote || '').slice(0, 500));
  if (item.due_text || unresolvedClock || STATED_TIMING.test(strippedQuote)) {
    // Owner ruling 2026-09-28: an ask about TODAY ("Did you come to my house
    // today?", "Should we skip today?") used to leave the row undated like
    // any other stated timing, so it never bells staff. Give it an
    // end-of-business-day deadline instead — but ONLY when every stated
    // timing in play is a same-day token and no clock was stated at all: an
    // unresolved clock (above) always wins undated, and a resolved due_at
    // already returned 'stated' before reaching here.
    // "Only same-day timing": strip the same-day tokens from both the
    // topic-stripped quote and due_text, then re-run STATED_TIMING on each
    // remainder. Either remainder still matching ("today or tomorrow",
    // "today, else Friday", a due_text that names more than the same day)
    // keeps the legacy undated behavior — the safer side, since a missed
    // bell is worse than an early one (comment above).
    const sameDayRemainderClear = (text) => !STATED_TIMING.test(String(text || '').replace(SAME_DAY_TIMING_STRIP, ' '));
    const sameDayOnly = !unresolvedClock
      && SAME_DAY_TIMING.test(strippedQuote) && sameDayRemainderClear(strippedQuote)
      && !SAME_DAY_ALTERNATIVE.test(strippedQuote.replace(SAME_DAY_TIMING_STRIP, ' '))
      && !SAME_DAY_ALTERNATIVE.test(String(item.due_text || '').replace(SAME_DAY_TIMING_STRIP, ' '))
      && sameDayRemainderClear(item.due_text);
    if (!sameDayOnly) return { due_at: null, due_basis: null };
    const messageDate = new Date(messageCreatedAt);
    return { due_at: endOfBusinessDay(etDateString(messageDate), messageDate).toISOString(), due_basis: 'default_kind' };
  }
  const hours = (item.basis === 'promise' ? PROMISE_DEADLINE_HOURS : DEFAULT_DEADLINE_HOURS)[item.kind];
  if (hours == null) return { due_at: null, due_basis: null };
  return { due_at: new Date(new Date(messageCreatedAt).getTime() + hours * 3600000).toISOString(), due_basis: 'default_kind' };
}

// True when a fact needs no human: a visit-only fact the scope guards stopped, or
// an access note held back as a temporary instruction (see the ruling above).
function isQuietTemporaryFact(f) {
  return (f.duration === 'visit_only' && VISIT_ONLY_SILENCED_OUTCOMES.includes(f.outcome))
    || (f.field === 'access_notes' && f.outcome === 'temporary_instruction');
}

// The facts a review bell rings for: not settled, and not quiet (the rulings above). The bell's Save button
// (sms-text-note-buttons.js) reads the same set back from the source text.
const SETTLED_OUTCOMES = Object.freeze(['applied', 'unchanged', 'proposed', 'superseded', 'previously_applied']);
const bellExceptions = (facts) => facts.filter((f) => !SETTLED_OUTCOMES.includes(f.outcome) && !isQuietTemporaryFact(f));

// Plain words for the review bell (owner ruling 2026-10-21). The title names
// the customer; the body says what the reader wanted to save and why it
// stopped. It NEVER quotes the customer's text (title, body, detail or
// metadata): a text can hold a code, a spelled-out code word or an address, and
// no screen caught them all (Codex #6414 r1/r2). The first line is the whole
// visible bell (the admin brevity guard cuts a multi-line body at its first
// line and keeps the rest under "Show full text").
const REVIEW_FIELD_LABELS = Object.freeze({
  access_notes: 'access note', pet_details: 'pet note', contact_preference: 'contact preference',
  neighborhood_gate_code: 'neighborhood gate code', property_gate_code: 'gate code', lockbox_code: 'lockbox code',
  garage_code: 'garage code', irrigation_controller_location: 'irrigation controller location',
});
const reviewFieldLabel = (field) => REVIEW_FIELD_LABELS[field] || String(field).replaceAll('_', ' ');
const REVIEW_REASONS = Object.freeze({
  existing_value_conflict: 'it conflicts with the note on file',
  temporary_instruction: 'the text sounds like a one-time instruction',
  property_ambiguous: 'it could not be tied to one property',
  contact_authority: 'the sender is not the main contact on the account',
  sender_unproven: 'the text may not really be from this customer',
  newer_note_waiting: 'a newer suggestion for it is waiting for a person',
  conflicting_facts: 'the text gives two different values for it',
  mixed_topics: 'the text mixes several topics',
  pet_needs_review: 'a "no" or "not sure" pet report needs a person to read it',
  irrigation_needs_review: 'a "no" or "not sure" report needs a person to read it',
  preference_uncertain: 'the contact preference is not clear',
  code_uncertain: 'the code does not clearly match this property',
  value_too_long: 'the value is too long to save',
  changed_during_extraction: 'the profile changed while the text was read',
});

// Why the reader stopped. The verdict code temporary_instruction is also what
// factVerdict returns for any duration that is not 'durable', so an 'uncertain'
// label gets its own words (Codex #6414 r3).
const UNCERTAIN_DURATION_REASON = 'it is not clear if this is lasting or just for one visit';
function reviewReason(f) {
  // An unclear length alone saves a note, so a held one was stopped by its one-visit words.
  if (f.outcome === 'temporary_instruction' && f.duration === 'uncertain' && !NOTE_FIELDS.has(f.field)) return UNCERTAIN_DURATION_REASON;
  return REVIEW_REASONS[f.outcome] || 'it needs a person to check it';
}

// The admin-alert spec parts (docs/admin-notifications.md): a "Comms — ..."
// headline inside 60 characters, a one-sentence why inside 110, and the full
// reason lines in `detail`.
function reviewBellCopy({ customer, exceptions, channel = 'text' }) {
  const { fitAction, fullName } = require('./admin-alert-names');
  const name = fullName(customer);
  const action = name
    ? fitAction('Comms', name, [(n) => `check ${n}'s ${channel} note`, (n) => `check ${n}'s note`])
    : `check a customer ${channel} note`;
  const lines = exceptions.map((f, i) => `${i === 0 ? 'Wanted' : 'Also wanted'} to save as ${reviewFieldLabel(f.field)}; ${reviewReason(f).replace(/\btext\b/g, channel)}.`);
  const more = lines.length > 1 ? ` (+${lines.length - 1} more)` : '';
  const first = lines[0].replace(/\.$/, '');
  const room = MAX_WHY_CHARS - more.length - 1;
  const lead = first.length <= room ? `${first}.` : cutAtWord(first, room + 1);
  let why = `${lead}${more}`;
  if (breaksAlertRules(why)) why = `Part of a customer ${channel} needs a person to check it.`;
  return { action, why, detail: [...lines, 'Open the conversation to check.'].join('\n') };
}

// The bell list (GET /api/admin/notifications) shows a review bell's source text, read from the text itself
// while the list is served (owner 2026-11-02 "do all": show the words the way the "SMS from" alert does). The
// words are never stored on the bell (title, body, detail or metadata): a text can hold a code or a word that
// opens a door, and no screen catches every form (Codex #6414 r1/r2, #7466 r1/r2), so what the bell keeps, rings
// on a phone and hands to needs_me stays the reader's own copy above. Admin role only, one read per page, by the
// bell's own text and customer; masked the way every bell body is (redactedWords), like the "SMS from" row that
// already shows the same text. A failed read serves the list without it.
const SOURCE_TEXT_MAX_CHARS = 1600;
async function withTextNoteSources(rows, { role } = {}, conn = db) {
  if (role !== 'admin' || !Array.isArray(rows)) return rows;
  const metaOf = (row) => {
    if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
    try { return JSON.parse(row?.metadata || '{}') || {}; } catch { return {}; }
  };
  const wanted = rows.map((row) => {
    const meta = metaOf(row);
    const ok = meta.triggerKey === 'sms_operational_exception' && isUuid(String(meta.sms_log_id || '')) && isUuid(String(meta.customerId || ''));
    return ok ? meta : null;
  });
  const ids = [...new Set(wanted.filter(Boolean).map((meta) => String(meta.sms_log_id)))];
  if (!ids.length) return rows;
  let texts;
  try {
    texts = await excludeUnresolvedSendReservations(conn('sms_log').whereIn('id', ids)).select('id', 'customer_id', 'message_body');
  } catch (err) {
    logger.warn(`[sms-operations] review bell source texts not read: ${err.message}`);
    return rows;
  }
  const { redactedWords } = require('./admin-alert-names');
  return rows.map((row, i) => {
    const meta = wanted[i];
    const source = meta && texts.find((t) => String(t.id) === String(meta.sms_log_id) && String(t.customer_id) === String(meta.customerId));
    const text = source ? redactedWords(source.message_body) : '';
    return text ? { ...row, source_text: cutAtWord(text, SOURCE_TEXT_MAX_CHARS) } : row;
  });
}

// Each obligation with its property, its deadline and, for a visit, a move or a cancellation staff promised, what the
// calendar must show (text-promise-calendar.js).
async function planObligations(trx, { obligations, message, properties, history, customerId }) {
  const previous = (history || []).findLast((row) => row.direction === 'inbound') || null;
  const plans = [];
  for (const item of obligations) {
    const propertyId = properties.length === 1 && properties[0].id === item.property_id ? item.property_id : null;
    const promised = await textCalendar.intakePromise(trx, { item, message, previous, customerId, propertyId });
    // With several homes a visit at one says nothing about a promise for another; a day cleared at all of them does.
    const calendar = properties.length > 1 && promised?.type !== 'remove' ? null : promised;
    plans.push({ item, propertyId, calendar: calendar ? { calendar } : {},
      deadline: calendar ? { due_at: textCalendar.promiseDueAt(message), due_basis: 'default_kind' } : resolveDueDeadline(item, message.created_at) });
  }
  return plans;
}

async function recordMessageOperations(conn, message, extracted, matchedContext) {
  const replay = matchedContext.replay === true;
  if (replay && message.direction !== 'inbound') return { skipped: 'source_changed' };
  const extractorVersion = replay ? REPLAY_VERSION : VERSION;
  const obligations = !replay && matchedContext.captureCommitments ? extracted.obligations : [];
  return conn.transaction(async (trx) => {
    // Match portal preference saves and merges: preference advisory lock,
    // customer, then its SMS rows. Do not hold a child row while awaiting its owner.
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['property-preferences', String(message.customer_id)]);
    const customer = await trx('customers').where({ id: message.customer_id }).whereNull('deleted_at').forUpdate().first();
    if (!customer) return { skipped: 'customer_unavailable' };
    const source = await trx('sms_log').modify(withoutScheduledDeliveryTwins, 'sms_log')
      .where({ id: message.id }).forUpdate().first();
    const live = await scheduledSourceMessage(trx, source);
    const gatesPermitWrite = [enabled(), replay || matchedContext.captureCommitments === smsCommitmentsEnabled()].every(Boolean);
    if (!gatesPermitWrite) return { skipped: 'gate_changed' };
    if (!eligibleMessage(live) || ['customer_id', 'message_body', 'direction', 'message_type', 'from_phone', 'to_phone', 'created_at']
      .some((field) => {
        if (field === 'created_at') return new Date(live[field]).getTime() !== new Date(message[field]).getTime();
        return (live[field] ?? null) !== (message[field] ?? null);
      })) return { skipped: 'source_changed' };
    const since = gateEnvTimestamp('GATE_SMS_OPERATIONAL_ACTIONS_SINCE');
    if (!since || new Date(live.created_at) < since) return { skipped: 'outside_activation_window' };
    let replayAppliedFields;
    const receipt = { trx, source_type: 'message', source_id: message.id,
      extractor_version: extractorVersion, source_hash: hashExtractionSource(message.message_body) };
    if (replay) {
      const prior = await shouldSkipExtraction(receipt);
      if (prior.skip) return { skipped: 'replay_receipt_terminal', receipt_status: prior.existing.status };
      replayAppliedFields = await appliedSmsProfileFields(trx, live);
    } else if (live.operational_analysis?.version === VERSION) return { skipped: 'already_processed' };
    // The address fields feed the house-number and ZIP check of a natural-wording code at write time.
    const properties = await trx('customer_properties').where({ customer_id: customer.id, active: true }).select('id', 'address_line1', 'zip');
    const [current = {}] = await trx('property_preferences').where({ customer_id: customer.id }).forUpdate().limit(1).select('*');
    const sender = { inbound: message.from_phone, outbound: message.to_phone }[message.direction];
    const matches = await trx('customers').whereNull('deleted_at')
      .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [tail(sender)]).limit(2).select('id');
    const senderIsPrimary = matches.length === 1 && matches[0].id === customer.id;
    const facts = await applyFacts(trx, message, extracted.facts, {
      properties, current, expectedCurrent: matchedContext.preferences, senderIsPrimary, messageBody: message.message_body,
      replayAppliedFields,
    });
    const additional = !replay && matchedContext.captureAdditionalProperties
      ? await require('./sms-additional-properties').stageAdditionalProperties({ trx, message: live, proposals: extracted.additional_properties })
      : null;
    const plans = await planObligations(trx, { obligations, message, properties, history: matchedContext.history, customerId: customer.id });
    if (obligations.length) await trx('call_commitments').insert(plans.map(({ item, propertyId, calendar, deadline: { due_at: dueAt, due_basis: dueBasis } }) => {
      return {
        sms_log_id: message.id, commitment_key: keyOf({ ...item, property_id: propertyId }), party: item.party, kind: item.kind,
        description: item.description, channel: 'sms', due_at: dueAt,
        due_basis: dueBasis, source: 'ai', extractor_version: VERSION,
        evidence: JSON.stringify([{ quote: item.quote, sms_log_id: message.id, matched: true,
          speaker: { inbound: 'caller', outbound: 'agent' }[message.direction] }]),
        // The customer's only active property when the text arrived: an
        // unscoped cancel ask is answered only by a cancellation there, never
        // by a property that became the sole one later (Codex #4816 r20).
        sms_context: { basis: item.basis, due_text: item.due_text, property_id: propertyId,
          property_ambiguous: !propertyId,
          customer_id: customer.id, source_at: message.created_at,
          // Whether money landing can answer this ask at all: the
          // extraction's own judgement (answered_by_payment; a refund or a
          // payment-method change never is, however worded). Payment
          // admissibility and the event page read it, since an ask's words
          // never change after intake (Codex #4996 r6).
          ...(PAYMENT_WITNESS_KINDS.includes(item.kind) ? { money_answerable: item.answered_by_payment === true } : {}),
          // The day a staff promise named (groundExtraction checked it): the
          // completion check reads it, since due_at alone is a UTC instant.
          ...(item.basis === 'promise' && item.due_date ? { due_date: item.due_date } : {}),
          ...calendar },
      };
    })).onConflict(['sms_log_id', 'commitment_key']).ignore();
    // The existing notifier writes only through trx. Preview rolls this back
    // with the proposals, while execution hashes the same dedupe decision.
    // Owner ruling 2026-09-24 (R4, the access-note text "my son should be
    // there"): a temporary access note is not urgent, so a fact the
    // extractor labels visit_only never rings the review bell on its own.
    // It still rides in `analysis.facts` and counts toward
    // `unverified_count` on a bell some OTHER real exception raises.
    // - Keyed on the extractor's label (the schema's only temporary value),
    //   whichever SCOPE guard caught the fact first: a visit-only fact is
    //   never written, so property ambiguity, contact authority, a duplicate
    //   or mixed topics add nothing for staff to decide (Codex #4816
    //   r29/r32). An allowlist, so a safety review (a negated or uncertain
    //   pet/irrigation report) or any future outcome still rings (r34).
    // - 'uncertain' is the extractor asking for review, so it rings (r10).
    // - A durable fact held back only by temporary wording rings: every fact
    //   quotes the whole message, so the wording cannot be tied to it ("I'm
    //   away tomorrow. My lockbox code is 1234") (r26/r27).
    // Owner ruling 2026-10-21 ("what does sms instructions need review do?",
    // all fixes go): a held-back ACCESS NOTE never rings on its own, whatever
    // duration label the extractor gave it. Live rows that rang for nothing:
    // "It's the door up the sidewalk" and "You are welcome to come earlier..
    // I'm here" (both 'uncertain'). An access note is a how-to-reach-the-door
    // line, not a safety fact, and held back by temporary wording it is by
    // definition not a profile write. Narrow on purpose: the field is named,
    // so a gate/lockbox code, a pet or irrigation report held back the same
    // way (the r10/r26/r27 cases above) still rings.
    const temporaryFacts = facts.filter(isQuietTemporaryFact);
    const exceptions = bellExceptions(facts);
    let notification = null;
    // Owner ruling 2026-09-24: dropped model proposals (rejected by the
    // grounding filter) are not, on their own, a real exception — only a
    // fact that actually needs a human decision rings the review bell.
    // `dropped` still rides in `operational_analysis` and, when a bell does
    // fire for a real exception, in that bell's `unverified_count`.
    if (exceptions.length) {
      const copy = reviewBellCopy({ customer, exceptions });
      const notif = await raiseAdminAlert('alert', {
        area: 'Comms', action: copy.action, why: copy.why, severity: 'needs-you',
        link: `/admin/customers?customerId=${encodeURIComponent(customer.id)}&tab=comms`,
        subject: { type: 'customer', id: String(customer.id) }, doneWhen: 'text_note_checked', who: 'person',
        // Owner 2026-11-02 "C": Save to profile / One visit only (sms-text-note-buttons.js).
        buttons: require('./sms-text-note-buttons').textNoteButtons(),
      }, { trx, bell: true, dedupeKey: `sms-property-instructions:${message.id}`, detail: copy.detail,
        metadata: { triggerKey: 'sms_operational_exception', customerId: customer.id, sms_log_id: message.id,
          fields: exceptions.map((f) => f.field), unverified_count: extracted.dropped + temporaryFacts.length,
          reasons: [...new Set(exceptions.map((f) => f.outcome))] } });
      if (!notif.id) throw new Error('sms_operations_bell_not_persisted');
      notification = notif.deduped
        ? { action: 'preserve_notification', notification_id: notif.id }
        : { action: 'create_notification' };
    }
    let analysis = { version: VERSION, processed_at: new Date().toISOString(), facts, additional_properties: additional, dropped: extracted.dropped };
    if (replay) {
      // Bind the actual locked decisions, including private values, to the
      // operator's preview without exposing them. Fresh proposal UUIDs vary
      // across rollback; preserved and retired proposal identities must still match.
      analysis.preview_hash = hashSensitiveValue({ purpose: 'sms-profile-replay', version: VERSION,
        source: SOURCE_COLUMNS.map((column) => [column, live[column] ?? null]),
        facts: facts.map((fact) => ({ field: fact.field, value: fact.value, quote: fact.quote,
          duration: fact.duration, property_id: fact.property_id, outcome: fact.outcome,
          proposal_created: fact.proposal_created, retired_proposal_ids: fact.retired_proposal_ids,
          proposal_id: fact.proposal_created ? null : fact.proposal_id ?? null })), dropped: extracted.dropped, notification });
      const previewAuthorized = [matchedContext.dryRun, matchedContext.previewHash === analysis.preview_hash].some(Boolean);
      if (!previewAuthorized) {
        throw Object.assign(new Error('sms_profile_replay_preview_changed'), { code: 'SMS_REPLAY_PREVIEW_CHANGED' });
      }
      analysis.notification = notification;
      await recordAuditEvent({ trx, critical: true, actor_type: 'system', action: 'sms.profile.replayed',
        resource_type: 'sms_log', resource_id: message.id,
        metadata: { initiated_by: 'operator', extractor_version: VERSION, preview_hash: analysis.preview_hash,
          outcomes: facts.map(({ field, outcome, proposal_id }) => ({ field, outcome, proposal_id })) } });
      analysis = { ...live.operational_analysis, replay: analysis };
    }
    await trx('sms_log').where({ id: message.id }).update({ operational_analysis: analysis });
    await recordExtractionAttempt({ ...receipt, status: 'ok', proposal_count: facts.length + obligations.length });
    return { recorded: obligations.length, applied: facts.filter((f) => f.outcome === 'applied').length,
      proposed: facts.filter((f) => f.outcome === 'proposed').length,
      preserved: facts.filter((f) => f.outcome === 'previously_applied').length };
  });
}

async function runSmsOperationalActions({ now = new Date(), conn = db, extract = extractSmsOperations } = {}) {
  if (!enabled()) return { skipped: 'gate_off' };
  const since = gateEnvTimestamp('GATE_SMS_OPERATIONAL_ACTIONS_SINCE');
  if (!since) return { skipped: 'activation_time_required' };
  return runExclusive('sms-operational-actions', async () => {
    const candidates = await conn('sms_log as s').modify(withoutScheduledDeliveryTwins, 's').where('s.created_at', '>=', since).where('s.created_at', '<=', now)
      // Filter the effective delivery before LIMIT: failed or pre-activation
      // sends must not occupy the recovery page forever. A later successful
      // delivery becomes eligible without clearing a terminal receipt.
      .whereRaw(`COALESCE((SELECT CASE
        WHEN delivery.status IN ('sent', 'delivered') AND delivery.created_at >= ?
          AND delivery.admin_user_id IS NOT NULL THEN TRUE ELSE FALSE END
        FROM sms_log delivery
        WHERE s.direction = 'outbound' AND delivery.direction = 'outbound'
          AND delivery.customer_id = s.customer_id
          AND delivery.metadata->>'scheduled_sms_log_id' = s.id::text
        ORDER BY delivery.created_at DESC, delivery.id DESC LIMIT 1), TRUE)`, [since])
      .whereNull('s.operational_analysis').whereNotNull('s.customer_id')
      .where(function staffOrCustomer() {
        this.where('s.direction', 'inbound').orWhereNotNull('s.admin_user_id');
      })
      .whereExists(function availableCustomer() {
        this.select(1).from('customers as c').whereRaw('c.id = s.customer_id').whereNull('c.deleted_at');
      })
      .where(function settledMessage() {
        this.where('s.direction', 'inbound').orWhereIn('s.status', ['sent', 'delivered', 'failed', 'undelivered']);
      })
      .whereNotExists(function completedAttempt() {
        this.select(1).from('data_hygiene_source_extractions as x').whereRaw('x.source_id = s.id')
          .where({ 'x.source_type': 'message', 'x.extractor_version': VERSION })
          .whereIn('x.status', ['ok', 'no_fields', 'failed_max_retries']);
      }).orderBy('s.created_at').orderBy('s.id').limit(30)
      // The same projection as history: media metadata (provider URLs, object
      // keys) is never part of the text the providers see.
      .select(...SOURCE_COLUMNS.map((column) => `s.${column}`));
    let processed = 0;
    let failed = 0;
    let skipped = 0;
    for (const message of candidates) {
      if (!enabled()) break;
      const source = { source_type: 'message', source_id: message.id, extractor_version: VERSION,
        source_hash: hashExtractionSource(message.message_body) };
      if (!eligibleMessage(message)) { await recordExtractionAttempt({ ...source, trx: conn, status: 'no_fields' }); continue; }
      try {
        const context = await loadMessageContext(conn, message);
        if (!eligibleMessage(context.message) || new Date(context.message.created_at) < since) { skipped += 1; continue; }
        source.source_hash = hashExtractionSource(context.message.message_body);
        const extracted = await extract(context);
        const outcome = await recordMessageOperations(conn, context.message, extracted, context);
        if (outcome.skipped) { skipped += 1; continue; }
        processed += 1;
      } catch {
        failed += 1;
        await conn.transaction(async (trx) => {
          if (!enabled()) return;
          const receipt = await recordExtractionAttempt({ ...source, trx, status: 'failed', error_message: 'sms_operations_failed' });
          if (receipt.status !== 'failed_max_retries') return;
          const notification = await NotificationService.notifyAdmin('alert', 'An SMS needs a manual review',
            'The SMS agent could not finish processing this conversation after its retries. Open the customer profile to check the requested work.',
            { trx, bell: true, dedupeKey: `sms-operations-failed:${message.id}`,
              link: `/admin/customers?customerId=${encodeURIComponent(message.customer_id)}&tab=comms`,
              // The bell labels (area, severity, who, done-when, subject). This row is written here, not through the
              // trigger registry, so no registry rule supplies them. No `text_note_checked`: the text-note close rule
              // (admin-alert-relevance.js) must never match the failure bell.
              metadata: { triggerKey: 'sms_operational_exception', customerId: message.customer_id, sms_log_id: message.id,
                ...validStructuredFields({ area: 'Comms', severity: 'needs-you', who: 'person', doneWhen: 'message_reviewed',
                  subject: { type: 'customer', id: String(message.customer_id || '') } }) } });
          if (!notification?.id) throw new Error('sms_operations_bell_not_persisted');
        });
        logger.warn(`[sms-operations] extraction failed for sms_log ${message.id}`);
      }
    }
    return { processed, failed, skipped };
  });
}

// What the follow-up bell says is owed, per kind (owner audit 2026-10-01: a bell must
// name WHO and WHAT). `action` completes "<Area> — <action>" with the customer's name;
// `open` ends the why when nothing on file shows the work done. A promise staff texted
// (basis 'promise') is owed the same thing, so it shares the kind's wording; only the
// why changes ("We said ..." instead of the customer's own words).
const KIND_ALERT = {
  send_estimate: { area: 'Comms', action: (n) => `send ${n} the estimate`, open: 'no estimate sent yet' },
  callback: { area: 'Comms', action: (n) => `call ${n} back`, open: 'no callback on record yet' },
  send_report: { area: 'Comms', action: (n) => `send ${n} the report`, open: 'no report sent yet' },
  send_paperwork: { area: 'Comms', action: (n) => `send ${n} the paperwork`, open: 'no paperwork sent yet' },
  technician_follow_up: { area: 'Comms', action: (n) => `have a tech follow up with ${n}`, open: 'no tech follow-up on record yet' },
  schedule_visit: { area: 'Schedule', action: (n) => `schedule ${n}'s visit`, open: 'no visit scheduled yet' },
  send_appointment_confirmation: { area: 'Schedule', action: (n) => `confirm ${n}'s appointment`, open: 'no confirmation sent yet' },
  send_reschedule_link: { area: 'Schedule', action: (n) => `send ${n} the reschedule link`, open: 'no reschedule link sent yet' },
  other: { area: 'Comms', action: (n) => `follow up with ${n}`, open: 'nothing on record shows it done' },
};

// An ask row's emails.customer_id, else the row's own email_customer_id —
// the same resolution email-operational-actions.js uses; both follow a
// customer merge.
const RESOLVED_EMAIL_CUSTOMER_ID_SQL = 'COALESCE(e.customer_id, cc.email_customer_id)';

// Only the customer profile opts into SMS/email rows. Call queues and
// workers continue using their call-scoped reader and implicit deadline
// rules. Coordinator correction #4, 2026-09-29: the SMS branch's own
// query/columns are UNCHANGED (a plain UNION ALL with a second, email-
// sourced branch, kept to compatible column names) — an SMS row's output
// shape is byte-identical to before. `channel` distinguishes the two for a
// reader (e.g. the customer-profile panel's own label).
// `channels` (optional, additive): read only these sources ('sms' / 'email') so a
// caller that renders one channel's rows is not bounded by the other's.
// `lane` (optional, additive): 'request' = asks the customer is waiting on
// (sms_context.basis 'request'); 'promise' = Waves-owned promises (party waves,
// any other basis) — so a caller rendering one lane is not bounded by the other.
const SMS_COMMITMENT_LANES = {
  request: (b) => b.whereRaw("cc.sms_context->>'basis' = 'request'"),
  promise: (b) => b.where('cc.party', 'waves').whereRaw("COALESCE(cc.sms_context->>'basis', '') <> 'request'"),
};
async function listSmsCommitments(conn, { customerId, limit = 20, offset = 0, now = new Date(), channels = null, lane = null }) {
  const byLane = (b) => { if (SMS_COMMITMENT_LANES[lane]) SMS_COMMITMENT_LANES[lane](b); };
  const smsRows = conn('call_commitments as cc')
    .join('sms_log as s', 's.id', 'cc.sms_log_id')
    .join('customers as c', 'c.id', 's.customer_id')
    .where({ 's.customer_id': customerId, 'cc.status': 'open' }).whereNull('c.deleted_at')
    .modify(byLane)
    .select('cc.id', 'cc.party', 'cc.kind', 'cc.description', 'cc.status', 'cc.due_at', 'cc.human_note',
      'cc.sms_log_id', conn.raw('NULL::uuid as email_id'), 's.created_at as sms_started_at',
      's.customer_id', conn.raw("'sms' as channel"));
  const emailRows = conn('call_commitments as cc')
    .join('emails as e', 'e.id', 'cc.email_id')
    .whereRaw(`${RESOLVED_EMAIL_CUSTOMER_ID_SQL} = ?`, [customerId]).where({ 'cc.status': 'open' })
    .whereExists(function availableCustomer() {
      this.select(1).from('customers as c').whereRaw(`c.id = ${RESOLVED_EMAIL_CUSTOMER_ID_SQL}`).whereNull('c.deleted_at');
    })
    .modify(byLane)
    .select('cc.id', 'cc.party', 'cc.kind', 'cc.description', 'cc.status', 'cc.due_at', 'cc.human_note',
      conn.raw('NULL::uuid as sms_log_id'), 'cc.email_id', 'e.received_at as sms_started_at',
      conn.raw('?::uuid as customer_id', [customerId]), conn.raw("'email' as channel"));
  const wanted = Array.isArray(channels) ? channels : ['sms', 'email'];
  const parts = [wanted.includes('sms') && smsRows, wanted.includes('email') && emailRows].filter(Boolean);
  if (!parts.length) return [];
  const rows = await conn.unionAll(parts, true)
    .orderByRaw('due_at ASC NULLS LAST, sms_started_at ASC, id ASC')
    .limit(Math.max(1, Math.min(201, Number(limit) || 20)))
    .offset(Math.max(0, Number(offset) || 0));
  return rows.map((row) => ({ ...row, overdue: !!row.due_at && new Date(row.due_at) <= now }));
}

const stale = (message) => Object.assign(new Error(message), { status: 409 });

// Lock the source row the commitment hangs on and prove the requested profile
// still owns it (a merge or relink may have moved it while controls were open).
async function lockCommitmentSource(trx, initial, id, customerId) {
  if (initial.sms_log_id) {
    const source = await trx('sms_log').where({ id: initial.sms_log_id }).forUpdate().first();
    if (source?.customer_id !== customerId) throw stale('SMS follow-up moved; reload this profile');
    return source.id;
  }
  const source = await trx('emails').where({ id: initial.email_id }).forUpdate().first();
  if (!source) throw stale('Email follow-up moved; reload this profile');
  const row = await trx('call_commitments').where({ id }).first('email_customer_id');
  // An ask row's emails.customer_id follows a merge; a staff promise's
  // SENT row never carries one (email-sync.js never sets it on a SENT
  // row), so its own email_customer_id does — same rule as refresh.
  if ((source.customer_id || row?.email_customer_id) !== customerId) throw stale('Email follow-up moved; reload this profile');
  return source.id;
}

// The commitment is still this source's, still open, and its lane is on.
async function assertCommitmentOpen(trx, initial, id, sourceId) {
  const current = await trx('call_commitments').where({ id }).forUpdate().first();
  const channel = initial.sms_log_id ? 'SMS' : 'Email';
  if ((initial.sms_log_id ? current?.sms_log_id : current?.email_id) !== sourceId || current.status !== 'open') {
    throw stale(`${channel} follow-up changed; reload this profile`);
  }
  const gateOpen = initial.sms_log_id ? smsCommitmentsEnabled() : gateEnvValue('GATE_EMAIL_OPERATIONAL_ACTIONS');
  if (!gateOpen) throw stale(`${channel} follow-up is disabled`);
}

// Staff settled the promise (dismiss / fulfill): its bell is done, by that
// person. Any other staff update (an edit, a snooze) leaves the promise
// open, so the bell is only read.
// done_by names the workflow and the person (`sms-commitments:<id>`),
// never a bare person id: the follow-up itself is closed, so the bell
// Done is not a person's to Reopen (PERSON_DONE_BY_SQL refuses it).
async function settleCommitmentAlert(trx, initial, id, { action, reviewedBy }) {
  const settled = ['dismiss', 'fulfill'].includes(action);
  const channel = initial.sms_log_id ? 'sms' : 'email';
  // Any other staff update leaves the promise open, so its bell is only read.
  const update = settled
    ? require('./notification-service')._private.doneColumns({ by: `${channel}-commitments:${reviewedBy}`, resolution: `Follow-up ${action === 'dismiss' ? 'dismissed' : 'marked done'} by staff`, keepExisting: true, conn: trx })
    : { read_at: trx.fn.now() };
  if (initial.sms_log_id) await closeSmsCommitmentAlerts(trx, { commitmentId: id, smsLogId: initial.sms_log_id, settled }, update);
  else await require('./email-operational-actions').closeEmailCommitmentAlerts(trx, { commitmentId: id, emailId: initial.email_id, settled }, update);
}

// Done on a text follow-up bell (docs/admin-notifications.md: the emitter that
// raises a row owns clearing it). A person's Done on a text follow-up bell
// used to write only the notifications row, so the next sweep tick saw the
// commitment still open and rang again. Done now also marks every open
// promise the bell speaks for as done, by that person, through the same
// writer as the profile panel's Mark done (human_state, reviewed_by,
// reviewed_at, audit event). Returns the number of commitments settled.
// Best effort per commitment: one that changed since (already closed, source
// moved) is skipped and logged, never a failure for the Done click.
const SMS_ALERT_KEY = /^sms-commitment-customer:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
async function settleCommitmentsForDoneAlert(conn, notificationId, { reviewedBy }) {
  if (!reviewedBy) return 0;
  const metadata = alertMeta(await conn('notifications').where({ id: notificationId, recipient_type: 'admin' }).first('metadata'));
  const scope = alertScope(metadata);
  if (!scope || !metadata.customerId) return 0;
  // A customer's alert lists its promises: Done settles the ones the person saw on it.
  let settled = 0;
  for (const id of scope.ids) {
    try {
      await applySmsCommitmentUpdate(conn, id, { customerId: metadata.customerId, action: 'fulfill', note: 'Marked done from the alert', reviewedBy });
      settled += 1;
    } catch (err) {
      logger.warn(`[sms-operations] Done on alert ${notificationId} left commitment ${id} as is: ${err.message}`);
    }
  }
  return settled;
}

async function applySmsCommitmentUpdate(conn, id, { customerId, action, note, reviewedBy, ending = null }) {
  if (!['fulfill', 'dismiss'].includes(action)) throw Object.assign(new Error('SMS follow-up supports Mark done or Dismiss'), { status: 400 });
  if (note !== undefined && typeof note !== 'string') throw Object.assign(new Error('note must be text'), { status: 400 });
  return conn.transaction(async (trx) => {
    const initial = await trx('call_commitments').where({ id }).first('sms_log_id', 'email_id', 'kind');
    if (!initial?.sms_log_id && !initial?.email_id) throw Object.assign(new Error('SMS follow-up not found'), { status: 404 });
    // A reschedule-link promise's office verdict also retires a call-log-
    // ONLY delivery ledger inside applyHumanUpdate (reschedule-link-
    // promises.js, reached by call_log_id alone) — no email analog exists.
    // Refused here rather than risk that path with a null call_log_id
    // (coordinator correction #4, 2026-09-29 — the one deliberate scope
    // limit on this generalization, reported rather than patched around).
    if (initial.email_id && initial.kind === 'send_reschedule_link') throw stale('This follow-up needs staff review outside this panel');
    // Match intake/watcher lock order. The requested profile must still own
    // the source after a merge or relink while its controls were open.
    const customer = await trx('customers').where({ id: customerId }).whereNull('deleted_at').forUpdate().first('id');
    if (!customer) throw stale('Customer unavailable');
    const sourceId = await lockCommitmentSource(trx, initial, id, customerId);
    await assertCommitmentOpen(trx, initial, id, sourceId);
    const { applyHumanUpdate } = require('./call-commitments');
    const updated = await applyHumanUpdate(trx, id, { action, note, reviewedBy, ending });
    // Staff tokens resolve to technicians rows, including the admin role.
    await recordAuditEvent({ trx, critical: true, actor_type: 'technician', actor_id: reviewedBy,
      action: `${initial.sms_log_id ? 'sms' : 'email'}.commitment.${action}`, resource_type: 'call_commitment', resource_id: id,
      metadata: { sms_log_id: initial.sms_log_id || null, email_id: initial.email_id || null, customer_id: customerId } });
    await settleCommitmentAlert(trx, initial, id, { action, reviewedBy });
    return updated;
  });
}

// Codex #4816 r15–r19: the newest visit activity for the row's customer,
// after the source text, that the event page has not scanned yet — newer
// than the sms_context.event_seen_at watermark. The same activity
// loadSmsFulfillmentEvidence reads (creation, completion, a status
// transition, a logged move); admissibility still decides whether it
// answers the row. A watermark rather than a lookback window or cursor: the
// page drains every pending event however many rows qualify, a scanned row
// leaves it until new activity lands, and no event expires unseen. The
// watermark advances only to the activity this read actually saw (as text,
// keeping microseconds), never to the tick time, so a visit write that
// commits after the read with an earlier timestamp stays unseen (r19).
// Visit writers stamp their activity with the transaction-start time
// (job_status_history.transitioned_at defaults to now()), so one that began
// before a read can commit after it with an earlier timestamp than anything
// the read saw (Codex #4816 r20). The watermark therefore never passes
// now - EVENT_COMMIT_GRACE_MS, which outlasts any visit transaction: such a
// write stays above it. A fresh event is re-scanned for a tick or two until
// the cap passes it; the verdict cache makes that free of model calls.
const EVENT_COMMIT_GRACE_MS = 10 * 60 * 1000;
const RETRY_AFTER_SQL = "(cc.sms_context->'fulfillment_check'->>'retry_after')::timestamptz";
// Anchored to the obligation's effective source time: a scheduled outbound
// promise's queue row predates the delivery that actually made it (Codex
// #4816 r27).
const SOURCE_AT = "COALESCE((cc.sms_context->>'source_at')::timestamptz, s.created_at)";
// The watermark was read against one customer's visits: after a merge or
// merge undo moves the source SMS, it no longer applies (Codex #4816 r28).
const EVENT_SEEN_AT = `CASE WHEN cc.sms_context->>'event_seen_customer_id' = s.customer_id::text
  THEN (cc.sms_context->>'event_seen_at')::timestamptz END`;
const UNSEEN_FLOOR = `GREATEST(${SOURCE_AT}, COALESCE(${EVENT_SEEN_AT}, ${SOURCE_AT}))`;
// The floor and the tick bound sit in every branch, so each scan starts from
// the row's watermark rather than the customer's whole visit history.
const unseen = (column) => `${column} <= ? AND ${column} > ${UNSEEN_FLOOR}`;
// Visit activity, and money landing (R2): a payments row that can be
// evidence (paymentEvidenceRow, the payment legs' own test) or a received
// estimate deposit. Without the money branches a payment-only ask waited for
// its cursor page — a full rotation under backlog (Codex #4996 r1). Money
// wakes only the kinds that can cite it, and only through a row a leg reads:
// a callback or report row it cannot answer must not take a slot from a
// settlement question (r4), nor may a fee or a refund in flight (r9). A
// payment or deposit counts from when its row last changed, not its
// settlement stamp: a late webhook records a settlement from hours or days
// ago (stripe-webhook.js), which the watermark has long passed.
const PAYMENT_CHANGED_AT = "GREATEST(pm.updated_at, COALESCE((pm.metadata->>'settled_event_at')::timestamptz, pm.created_at))";
// Read against the event page's candidate row, like RETRY_AFTER_SQL and
// SOURCE_AT: `cc` is the open call_commitments row and `s` its source
// sms_log row (openRows in refreshSmsCommitments). An ask money can answer
// carries the extraction's stamp; one without it never wakes on money, as
// money never answers it.
const MONEY_KIND = `cc.kind IN (${PAYMENT_WITNESS_KINDS.map((v) => `'${v}'`).join(', ')})
  AND cc.sms_context->>'money_answerable' = 'true'`;
// Whose estimate a deposit is on: the customer's own, or an unowned one a
// lead of theirs names. A superset of whereEstimateCustomerOwnership (which
// also drops estimates another lead claims) is enough to trigger a check;
// the evidence read applies the exact rule.
const ESTIMATE_MAY_BELONG = `(e.customer_id = s.customer_id OR (e.customer_id IS NULL AND (
    e.id IN (SELECT l.estimate_id FROM leads l WHERE l.deleted_at IS NULL AND l.customer_id = s.customer_id)
    OR e.estimate_data ->> 'lead_id' IN (SELECT l.id::text FROM leads l WHERE l.deleted_at IS NULL AND l.customer_id = s.customer_id))))`;
const UNSEEN_EVENT_ACTIVITY = `(SELECT MAX(a.at) FROM (
    SELECT v.created_at AS at FROM scheduled_services v WHERE v.customer_id = s.customer_id AND ${unseen('v.created_at')}
    UNION ALL SELECT v.completed_at FROM scheduled_services v WHERE v.customer_id = s.customer_id AND ${unseen('v.completed_at')}
    UNION ALL SELECT h.transitioned_at FROM job_status_history h JOIN scheduled_services v ON v.id = h.job_id
      WHERE v.customer_id = s.customer_id AND ${unseen('h.transitioned_at')}
        AND h.to_status IN (${WITNESS_TRANSITION_STATUSES.map((v) => `'${v}'`).join(', ')})
    UNION ALL SELECT r.created_at FROM reschedule_log r JOIN scheduled_services v ON v.id = r.scheduled_service_id
      WHERE v.customer_id = s.customer_id AND ${unseen('r.created_at')}
        AND ${LOGGED_MOVE_SQL('r')}
    UNION ALL SELECT ${PAYMENT_CHANGED_AT} FROM payments pm WHERE ${MONEY_KIND} AND pm.customer_id = s.customer_id
        AND ${paymentEvidenceRow('pm')} AND ${unseen(PAYMENT_CHANGED_AT)}
    UNION ALL SELECT GREATEST(ed.updated_at, ed.received_at) FROM estimate_deposits ed JOIN estimates e ON e.id = ed.estimate_id
      WHERE ${MONEY_KIND} AND ed.status IN ('received', 'credited') AND ${unseen('GREATEST(ed.updated_at, ed.received_at)')}
        AND ${ESTIMATE_MAY_BELONG}
  ) a)`;

// Match merge and intake: customer, source, then commitment. A relink, an
// edited or ineligible source, a gate turned off, or a row a person already
// closed while verification ran all return null, so the verdict is retried
// against the current state.
async function lockLiveCommitment(trx, row, message) {
  const customer = await trx('customers').where({ id: message.customer_id }).whereNull('deleted_at').forUpdate().first('id', 'active', 'churned_at', 'pipeline_stage', 'pipeline_stage_changed_at');
  const source = customer && await scheduledSourceMessage(trx, await trx('sms_log').where({ id: message.id }).forUpdate().first());
  const sameSource = !!source && eligibleMessage(source, { captured: true })
    && source.customer_id === message.customer_id && source.message_body === message.message_body;
  const live = sameSource && await trx('call_commitments').where({ id: row.id }).forUpdate().first();
  return live && smsCommitmentsEnabled() && live.status === 'open' && live.human_state == null ? { source, live, customer } : null;
}

function obsoleteSmsDismissHelpers() {
  return {
    lockLiveCommitment,
    lockCustomerAlert,
    smsCustomerAlertKey,
    CUSTOMER_ALERT_LISTS_SQL,
    listedOn,
    alertMeta,
    alertPromises,
    foldCustomerAlerts,
    closeSmsCommitmentAlerts,
  };
}

// The explanation behind the bell, kept in `detail` (the why carries the customer's
// words instead): where it was said, then what the records show. `when` is the ET time
// the message arrived; `word` is text or email. An alert for promises from several
// texts keeps only `records`: each quoted line names its own text.
const OVERDUE_BELL_DETAIL = {
  uncertain: { said: (when, word) => `The ${when} ET ${word} needs a completion check.`, records: 'Some follow-up evidence is unavailable or ambiguous; the agent cannot determine whether the work was completed. Open the customer profile to verify.' },
  open: { said: (when, word) => `Requested or promised in the ${when} ET ${word}.`, records: 'The available follow-up records do not establish completion. Open the customer profile to take the next step.' },
  late: { said: (when, word) => `Promised in the ${when} ET ${word}.`, records: 'The records show it done only after the promised deadline. Open the customer profile to follow up.' },
};
// When a promise's text was sent (a scheduled text's actual delivery): read with the promise, else the message at hand.
const textAt = (item, message) => item.source_created_at || message.created_at;

// The words that created the obligation: the extraction's grounded quote, else its
// description, else (a text only) the message itself.
function obligationWords(row, message) {
  let evidence = row.evidence;
  if (typeof evidence === 'string') { try { evidence = JSON.parse(evidence); } catch (_) { evidence = null; } }
  const quoted = Array.isArray(evidence) ? evidence.map((item) => item?.quote).find((q) => typeof q === 'string' && q.trim()) : null;
  return quoted || row.description || message.message_body || '';
}

// The words the bell's headline quotes. One message can hold several
// obligations, each with the same evidence quote (prod 2026-10-06: two promises
// in one staff text rang two bells with the same first sentence). When the
// obligation's own description appears in the ORIGINAL quote as whole words,
// that slice of the quote is redacted and quoted, so each bell names its own
// promise and every word shown is the sender's. Matching runs before
// redaction, so two promises that differ only in a contact detail still find
// their own slices. Anything the slice cannot carry alone (sentence
// punctuation, any token the alert composer forbids) keeps today's headline:
// the quote's first sentence.
// Unicode-aware (any script; combining marks belong to their word). Scripts
// written without spaces between words (Han, kana, Hangul stems + endings,
// Thai, ...) get no edge check. Script_Extensions, not Script: shared marks
// such as the kana prolonged-sound mark ー are Common by Script.
const LETTER = /[\p{L}\p{N}\p{M}]/u;
const UNSPACED_SRC = '[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}]';
const UNSPACED = new RegExp(UNSPACED_SRC, 'u');
// The edge's base character: the first one, or the last one before any
// trailing combining marks.
function needsEdge(chars) {
  const base = chars.find((ch) => !/\p{M}/u.test(ch));
  return base !== undefined && LETTER.test(base) && !UNSPACED.test(base);
}
function matchedSlice(rawQuote, description) {
  const part = typeof description === 'string' ? description.trim().replace(/[.!?。！？]+$/u, '') : '';
  if (!LETTER.test(part)) return null;
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const chars = [...part];
  // An edge only rejects a neighbour from a SPACED script: a Japanese or
  // Korean ending attached to a Latin word (PDFを) is still a word break.
  const lead = needsEdge(chars) ? `(?<!(?!${UNSPACED_SRC})[\\p{L}\\p{N}\\p{M}_])` : '';
  const tail = needsEdge([...chars].reverse()) ? `(?!(?!${UNSPACED_SRC})[\\p{L}\\p{N}\\p{M}_])` : '';
  const found = new RegExp(`${lead}${escaped}${tail}`, 'iu').exec(rawQuote);
  return found ? found[0] : null;
}
// Is the matched text one plain phrase? Judged on the ORIGINAL words, before
// redaction rewrites them. Only two periods are allowed: inside an email
// address (lowercase domain, so "a@b.com.Then" still ends a sentence) and
// between two digits (2.5). Every other period, including a bare domain
// (example.com is a URL the alert rules mean to keep out), and any ! ? or
// CJK sentence ender, is a break.
const EMAIL_TOKEN = /[\p{L}\p{N}._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gu;
function isPlainPhrase(raw) {
  const rest = raw.replace(/[.!?。！？]+$/u, '').replace(EMAIL_TOKEN, '').replace(/(?<=\p{N})\.(?=\p{N})/gu, '');
  return !/[.!?。！？]/u.test(rest);
}
function headlineWords(quote, rawQuote, description, redact) {
  const compose = require('./admin-alert-compose');
  const raw = matchedSlice(rawQuote, description);
  const slice = raw && isPlainPhrase(raw) && redact(raw).replace(/\s+/g, ' ').trim().replace(/[.!?。！？]+$/u, '');
  if (slice && !compose.breaksAlertRules(slice)) return slice;
  return compose.firstSentence(quote).replace(/[.!?]+$/, '');
}

// Owner ruling 2026-09-28: a staff promise kept late rings the bell, then
// clears. The deadline tick normally rings before the late record lands; when
// verification runs only after both (Codex #5248 r3), the late record rings
// the bell first and closes the row on a later tick.
function keptLate(row, verdict) {
  // A close from the later text thread (the customer said they got it, or a
  // person said it was sent) is not a late record: nothing is left to ring.
  return verdict.verdict === 'fulfilled' && verdict.basis !== THREAD_BASIS && row.sms_context?.basis === 'promise' && row.due_at != null
    && new Date(verdict.matched_at) > new Date(row.due_at);
}

// One open admin alert per customer (owner 2026-11-16, "one alert for each customer"): every text follow-up of a
// customer that needs the office sits on one alert, keyed on the customer. The alert lists those promises
// (metadata.commitment_ids, the promises of the text that rang last first). A promise joins when its own overdue check rings,
// together with the other open promises from its text (owner 2026-10-22: one staff text such as "Adam will be out
// there and he'll look into it" yields several promises, and they are one alert). The alert rings exactly when the
// alert of one text rang before: when it first appears, and again when a promise joins from a text that has no
// promise on it. A text with a promise on the open alert never rings it again.
const smsCustomerAlertKey = (customerId) => `sms-commitment-customer:${customerId}`;
const openSourceCommitments = (conn, smsLogId) => conn('call_commitments')
  .where({ sms_log_id: smsLogId, status: 'open', party: 'waves' }).whereNull('human_state')
  .orderBy('created_at').orderBy('id');

function alertMeta(row) {
  const value = row?.metadata;
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
}
// The promises an alert lists, in its order.
const listedOn = (meta) => [...new Set([...(Array.isArray(meta.commitment_ids) ? meta.commitment_ids : []), meta.commitment_id]
  .filter(Boolean).map(String))];
// Two bindings, the same list of promise ids twice: the row lists one of them.
const LISTS_ANY_SQL = "(metadata->>'commitment_id' = ANY(?::text[]) OR jsonb_exists_any(COALESCE(metadata->'commitment_ids', '[]'::jsonb), ?::text[]))";
// A customer's alert that lists one of the promises. Any customer's key: after a merge a closed row keeps the
// former owner's key.
const CUSTOMER_ALERT_LISTS_SQL = `(metadata->>'dedupeKey' LIKE 'sms-commitment-customer:%' AND ${LISTS_ANY_SQL})`;
// An alert, open or closed, has spoken for the promise's text: the test of the "kept late" ring. Two bindings: the
// two older keys (closedOlderAlertKeys), then the text's id. A customer's alert keeps the id of every text it has
// listed a promise from in metadata.spoke_for.
const SPOKE_FOR_SQL = `(metadata->>'dedupeKey' = ANY(?::text[]) OR (metadata->>'dedupeKey' LIKE 'sms-commitment-customer:%'
  AND jsonb_exists(COALESCE(metadata->'spoke_for', '[]'::jsonb), ?::text)))`;
// Closed history only: no code writes these keys since #7902 (one alert per customer). This read keeps the
// "kept late" ring quiet for a promise whose only earlier alert is a closed row an older build keyed on the
// promise or on its text.
const closedOlderAlertKeys = (commitmentId, textId) => [`sms-commitment:${commitmentId}`, `sms-commitment-source:${textId}`];

// What an alert row speaks for, read from its key: a customer's alert lists its promises.
function alertScope(meta) {
  return SMS_ALERT_KEY.test(String(meta.dedupeKey || '')) ? { ids: listedOn(meta) } : null;
}

// When the text behind a promise was sent. A scheduled text reads as its actual delivery, the rule of
// scheduledSourceMessage, but without its row lock: the alert's lock is held here, and a lock on another text's
// rows after it could deadlock with that text's own check.
const sourceSentSql = (column) => `COALESCE((SELECT d.${column} FROM sms_log d
    WHERE s.direction = 'outbound' AND d.direction = 'outbound' AND d.customer_id = s.customer_id
      AND d.metadata->>'scheduled_sms_log_id' = s.id::text
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1), s.${column})`;
// Open text promises that can sit on an alert (Waves', untouched by a person), by id, oldest
// first. owner_id is the customer the text belongs to now (it follows a merge); source_created_at is the text's time.
const alertPromises = (conn, { ids = [] }) => conn('call_commitments as cc').join('sms_log as s', 's.id', 'cc.sms_log_id')
  .where({ 'cc.status': 'open', 'cc.party': 'waves' }).whereNull('cc.human_state')
  .whereRaw('cc.id::text = ANY(?::text[])', [ids])
  .orderBy('cc.created_at').orderBy('cc.id')
  .select('cc.*', 's.customer_id as owner_id', conn.raw(`${sourceSentSql('created_at')} AS source_created_at, ${sourceSentSql('message_body')} AS source_body`));
const customerCommsLink = (customerId) => `/admin/customers?customerId=${encodeURIComponent(customerId)}&tab=comms`;

// One lock per customer's alert, taken before its promise list is read, so a ring and a close for one customer
// never work from the same list. It is the alert service's own lock for the customer's key (notifyAdmin takes
// it before it touches the row), so every writer locks the key first and the row
// second. Always taken after the customer, text and promise row locks.
const lockCustomerAlert = (trx, customerId) => trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${smsCustomerAlertKey(customerId)}`]);

// The promises of `candidates` that still need an alert: every one rule 3 does not hold (notOnTrack).
async function needingAlert(trx, candidates, customerId, now) {
  const kept = [];
  for (const item of candidates) {
    if ((await notOnTrack(trx, [item], { customer_id: customerId, created_at: item.source_created_at }, now)).length) kept.push(item);
  }
  return kept;
}

// Fold the open alert rows that speak for this customer's text promises into one. The rows: the customer's own,
// rows written for the customer, and rows that list one of `ids` (a row still keyed on the former owner after a
// merge moved the text). The customer's own row stands.
// Without one, a row whose open promises all belong to this customer takes the customer's key (an unread one
// first), so the fold itself never rings. Every other such row closes as replaced. A row that still holds another
// customer's open promise is left to that customer. Returns the row that stands (or null) and the customer's
// promises that are on an open alert already, the standing row's first.
async function foldCustomerAlerts(trx, { customerId, ids }) {
  const key = smsCustomerAlertKey(customerId);
  const { doneColumns, DONE_CLEARED } = require('./notification-service')._private;
  const found = (await trx('notifications').where({ recipient_type: 'admin' }).whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE 'sms-commitment-customer:%'")
    .whereRaw(`(metadata->>'customerId' = ? OR metadata->>'dedupeKey' = ? OR ${LISTS_ANY_SQL})`,
      [customerId, key, ids, ids])
    .orderBy('created_at', 'desc').orderBy('id', 'desc').forUpdate().select('id', 'read_at', 'metadata'))
    .map((row) => [row, alertMeta(row)])
    .map(([row, meta]) => ({ id: row.id, unread: require('./bell-inbox').isUnread(row.read_at, meta), key: meta.dedupeKey, scope: alertScope(meta),
      spoke: [...(Array.isArray(meta.spoke_for) ? meta.spoke_for : []), meta.sms_log_id].filter(Boolean).map(String) }))
    .filter((row) => row.scope);
  const open = await alertPromises(trx, { ids: found.flatMap((row) => row.scope.ids) });
  const byId = new Map(open.map((item) => [item.id, item]));
  for (const row of found) {
    row.promises = row.scope.ids.map((id) => byId.get(id)).filter(Boolean);
    // The texts the row has spoken for: the stored list, its own text, and the texts of the promises it shows.
    row.spoke = [...new Set([...row.spoke, ...row.promises.map((item) => item.sms_log_id)])];
  }
  const own = found.find((row) => row.key === key) || null;
  const folded = found.filter((row) => row !== own
    && (row.key === key || (row.promises.length > 0 && row.promises.every((item) => item.owner_id === customerId))));
  const stands = own || folded.find((row) => row.unread) || folded[0] || null;
  const replaced = folded.filter((row) => row !== stands);
  if (stands) stands.spoke = [...new Set([stands, ...replaced].flatMap((row) => row.spoke))];
  // A folded row follows its promises to this customer (a merge moved them): its link opens this profile.
  const owned = (extra = {}) => ({ link: customerCommsLink(customerId),
    metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ customerId, ...extra })]) });
  if (replaced.length) {
    await trx('notifications').whereIn('id', replaced.map((row) => row.id)).update({ ...owned(),
      ...doneColumns({ by: 'supersede', resolution: 'Replaced by one alert for this customer', keepExisting: true, conn: trx }) });
  }
  // A folded row that was unread keeps the alert unread: the person has not seen that promise.
  const unread = Boolean(stands) && !stands.unread && replaced.some((row) => row.unread);
  if (stands && (stands.key !== key || unread)) {
    await trx('notifications').where({ id: stands.id })
      .update({ ...owned({ dedupeKey: key, spoke_for: stands.spoke }), ...(unread ? { read_at: null, ...DONE_CLEARED } : {}) });
  }
  const known = [...new Set([stands, ...found.filter((row) => row !== stands)].filter(Boolean).flatMap((row) => row.promises))]
    .filter((item) => item.owner_id === customerId);
  return { stands, known };
}

// Write the customer's alert for `members`, the lead first. `message` is the text behind the promise being checked,
// when there is one; a lead from another text is worded from its own stored text time.
function writeCustomerAlert(trx, { customerId, members, stands, verdict, scannedId = null, message = null, joins = false, refreshOnly = false }) {
  const [lead] = members;
  const source = message && lead.sms_log_id === message.id ? message
    : { id: lead.sms_log_id, customer_id: customerId, created_at: lead.source_created_at, message_body: '' };
  // Every text the alert has listed a promise from: SPOKE_FOR_SQL reads it.
  const spokeFor = [...new Set([...(stands?.spoke || []), ...members.map((item) => String(item.sms_log_id))])];
  return ringOverdueBell(trx, { row: lead, message: source, verdict: sourceAlertVerdict(verdict, members, scannedId),
    dedupeKey: smsCustomerAlertKey(customerId), promises: members, spokeFor, joins, refreshOnly });
}

// The customer's alert after `commitmentId` left it. While another promise still needs the alert, the open row is
// rewritten to those promises and does not ring (a refresh of an OPEN row only; nothing is created). Returns the ids
// of the customer's alert rows to close: the open row when no promise is left on it and, unless `openOnly`, a row a
// person marked done once no promise it lists is open (their Reopen would bring back an alert with nothing behind it).
async function customerAlertsToClose(trx, { customerId, commitmentId, openOnly, now, folded = null }) {
  await lockCustomerAlert(trx, customerId);
  const { stands, known } = folded || await foldCustomerAlerts(trx, { customerId, ids: [commitmentId] });
  // The state comes from the promises still open, never from the one that just
  // settled (a settled promise's "kept late" must not stay on the alert).
  const remaining = await needingAlert(trx, known.filter((item) => item.id !== commitmentId), customerId, now);
  if (stands && remaining.length) await writeCustomerAlert(trx, { customerId, members: remaining, stands, verdict: { verdict: 'open' }, refreshOnly: true });
  const closing = stands && !remaining.length ? [stands.id] : [];
  if (openOnly) return closing;
  const done = await trx('notifications').where({ recipient_type: 'admin' }).whereNotNull('done_at')
    .whereRaw(CUSTOMER_ALERT_LISTS_SQL, [[commitmentId], [commitmentId]]).select('id', 'metadata');
  const stillOpen = new Set((await alertPromises(trx, { ids: done.flatMap((row) => listedOn(alertMeta(row))) })).map((item) => item.id));
  return [...closing, ...done.filter((row) => !listedOn(alertMeta(row)).some((id) => stillOpen.has(id))).map((row) => row.id)];
}

// Close the alerts for a promise that no longer needs one: done, dismissed, expired, or held by a booked visit.
// The customer's alert stays open while another promise still needs it (notOnTrack: rule 3 of
// GATE_PROMISE_RECORD_EVIDENCE holds one with a visit booked ahead). `openOnly` touches open rows only: a temporary
// close (rule 3, on track until a visit) never takes over a row a person marked done.
async function closeSmsCommitmentAlerts(trx, { commitmentId, smsLogId, settled = true, openOnly = false, now = new Date(), folded = null }, update) {
  const rows = () => trx('notifications').where({ recipient_type: 'admin' }).modify((q) => { if (openOnly) q.whereNull('done_at'); });
  // The text's owner now.
  const text = await trx('sms_log as s').where({ 's.id': smsLogId }).first('s.customer_id');
  // A non-settling update (edit, snooze) marks the alerts that speak for the promise read, not done.
  if (!settled) return rows().whereRaw(CUSTOMER_ALERT_LISTS_SQL, [[commitmentId], [commitmentId]]).update(update);
  const closing = text?.customer_id ? await customerAlertsToClose(trx, { customerId: text.customer_id, commitmentId, openOnly, now, folded }) : [];
  return rows().whereIn('id', closing).update(update);
}

// An alert an older build keyed on the promise (`sms-commitment:<id>`) or on its text (`sms-commitment-source:<id>`) is
// closed history now: no code writes those keys since #7902 (one alert per customer), and no reader looks for them.
// A closed one can still come back open, though: a person's Reopen in Recently done, the age-out undo
// (reopenPromiseAgeOut), the retention undo (undoRetentionRun) and the quiet fall-off undo (reopenQuietFallOff) clear
// done on a row and nothing else. Every one of those calls this on the rows it reopened, in its own transaction, so the
// row takes the customer's key (or folds into the customer's open alert) before it is seen: it then folds, rings and
// settles with its promises like a row written today. `notificationIds` are the rows just reopened; `commitmentIds`
// find the open older-key rows that list one of those promises. A row whose customer cannot be told (its open
// promises belong to more than one customer, or it names none) is left as it is. Returns the rows that were adopted.
const SOURCE_ALERT_PREFIX = 'sms-commitment-source:';
const OLDER_ALERT_KEY_SQL = "(metadata->>'dedupeKey' LIKE 'sms-commitment-source:%' OR metadata->>'dedupeKey' LIKE 'sms-commitment:%')";
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The older-key rows named by the caller, grouped by the customer each one speaks for (`closed`: rows still done too).
async function olderKeyAlertsByCustomer(trx, { notificationIds = [], commitmentIds = [], closed = false }) {
  const byId = [...new Set(notificationIds.filter(Boolean).map(String))];
  const byPromise = [...new Set(commitmentIds.filter(Boolean).map(String))];
  const byCustomer = new Map();
  if (!byId.length && !byPromise.length) return byCustomer;
  const rows = await trx('notifications').where({ recipient_type: 'admin' }).whereRaw(OLDER_ALERT_KEY_SQL)
    .modify((q) => { if (!closed) q.whereNull('done_at'); })
    .where((q) => {
      if (byId.length) q.whereIn('id', byId);
      if (byPromise.length) q.orWhereRaw(LISTS_ANY_SQL, [byPromise, byPromise]);
    })
    .orderBy('id').select('id', 'metadata');
  for (const row of rows) {
    const meta = alertMeta(row);
    // The promises the row spoke for: the ones it lists and, for a text's alert (`sms-commitment-source:<text id>`),
    // every open promise of that text (the row could list only the promise that rang).
    const textId = String(meta.dedupeKey).startsWith(SOURCE_ALERT_PREFIX) ? String(meta.dedupeKey).slice(SOURCE_ALERT_PREFIX.length) : null;
    meta.commitment_ids = [...new Set([...listedOn(meta), ...(textId && UUID_TEXT.test(textId) ? (await openSourceCommitments(trx, textId).pluck('id')).map(String) : [])])];
    // Who the row speaks for: the owner of its open promises (a merge moves a text, and the row's own customer id
    // can be the former owner), else the customer it was written for.
    const owners = [...new Set((await alertPromises(trx, { ids: listedOn(meta) })).map((item) => item.owner_id))];
    const customerId = owners.length === 1 ? owners[0] : (!owners.length && UUID_TEXT.test(String(meta.customerId || '')) ? String(meta.customerId) : null);
    if (!customerId) {
      if (!closed) logger.warn(`[sms-operations] reopened older-key alert ${row.id} left as is: ${owners.length ? 'its promises belong to more than one customer' : 'no customer to key it on'}`);
      continue;
    }
    byCustomer.set(customerId, [...(byCustomer.get(customerId) || []), { id: row.id, meta }]);
  }
  return byCustomer;
}

// The customer alert locks for older-key rows a caller is about to reopen (`notificationIds`, still done), taken in one
// order BEFORE its write locks those rows: a settle holds the customer's lock and then waits on the customer's rows,
// and a batch that already holds one of them must not wait on the lock.
async function lockOlderKeyAlertCustomers(trx, notificationIds) {
  for (const customerId of [...(await olderKeyAlertsByCustomer(trx, { notificationIds, closed: true })).keys()].sort()) await lockCustomerAlert(trx, customerId);
}

async function adoptOlderKeyAlerts(trx, { notificationIds = [], commitmentIds = [], now = new Date() } = {}) {
  const byCustomer = await olderKeyAlertsByCustomer(trx, { notificationIds, commitmentIds });
  // One order for every caller that holds more than one of these locks. A caller that reopens rows took these locks
  // before its write (lockOlderKeyAlertCustomers); taking one again changes nothing.
  const customers = [...byCustomer.keys()].sort();
  for (const customerId of customers) {
    await lockCustomerAlert(trx, customerId);
    const group = byCustomer.get(customerId);
    for (const { id, meta } of group) {
      const spoke = [...new Set([...(Array.isArray(meta.spoke_for) ? meta.spoke_for : []), meta.sms_log_id].filter(Boolean).map(String))];
      await trx('notifications').where({ id, recipient_type: 'admin' }).whereNull('done_at').update({ link: customerCommsLink(customerId),
        metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ customerId, dedupeKey: smsCustomerAlertKey(customerId),
          commitment_ids: listedOn(meta), spoke_for: spoke })]) });
    }
    // Two alerts for one customer fold into one, as for any other pair of rows; the one that stands lists them all.
    const { stands, known } = await foldCustomerAlerts(trx, { customerId, ids: group.flatMap(({ meta }) => listedOn(meta)) });
    // The Reopen's 72-hour hold (metadata.quietHoldFrom) goes with the promises to the row that stands, so the quiet
    // fall-off does not close the restored promises early.
    const hold = group.map(({ meta }) => meta.quietHoldFrom).filter(Boolean).sort().pop();
    if (stands && hold) {
      await trx('notifications').where({ id: stands.id }).whereRaw("COALESCE(metadata->>'quietHoldFrom', '') < ?", [hold])
        .update({ metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ quietHoldFrom: hold })]) });
    }
    const members = stands ? await needingAlert(trx, known, customerId, now) : [];
    if (members.length) await writeCustomerAlert(trx, { customerId, members, stands, verdict: { verdict: 'open' }, refreshOnly: true });
  }
  return [...byCustomer.values()].reduce((sum, group) => sum + group.length, 0);
}

// The undo of a close that took text promises off their alerts (the age-out's reopen). `ids` are the text promises
// that are open again. `reopenClosed` reopens the alert rows that close had closed; it runs under the alert lock of
// every customer concerned (the key first, the rows second, as every other writer). A promise the close only took
// off a customer's alert that stayed open then goes back on it without a ring, when the alert has spoken for its
// text. With no open alert it waits for its next overdue check, which rings a fresh one. Returns what
// `reopenClosed` returned.
async function restoreSmsCommitmentAlerts(trx, ids, reopenClosed, { now = new Date() } = {}) {
  const byCustomer = new Map();
  for (const item of ids.length ? await alertPromises(trx, { ids }) : []) byCustomer.set(item.owner_id, [...(byCustomer.get(item.owner_id) || []), item]);
  // One order for every caller that holds more than one of these locks.
  const customers = [...byCustomer.keys()].sort();
  for (const customerId of customers) await lockCustomerAlert(trx, customerId);
  const reopened = await reopenClosed();
  // A closed row an older build keyed on the promise or its text may have come back: it takes the customer's key first.
  await adoptOlderKeyAlerts(trx, { commitmentIds: ids, now });
  for (const customerId of customers) {
    const items = byCustomer.get(customerId);
    const { stands, known } = await foldCustomerAlerts(trx, { customerId, ids: items.map((item) => item.id) });
    const listed = new Set(known.map((item) => item.id));
    const back = items.filter((item) => !listed.has(item.id) && stands?.spoke.includes(item.sms_log_id));
    const members = back.length ? await needingAlert(trx, [...known, ...back], customerId, now) : [];
    if (members.length) await writeCustomerAlert(trx, { customerId, members, stands, verdict: { verdict: 'open' }, refreshOnly: true });
  }
  return reopened;
}

// The technician's copy of a reminder about a text with card details leaves out its words (notification-triggers.js). The quote can
// leave out what makes the text one, so the whole text it came from is read too.
function aboutCardDetails(item, message) {
  const { hasCardCredentials } = require('./tech-visit-texts');
  const ownText = !item.sms_log_id || item.sms_log_id === message.id ? message.message_body : '';
  return [obligationWords(item, message), item.source_body, ownText].some((words) => hasCardCredentials(words));
}

// The bell's words (owner audit 2026-10-01): the customer's name and what is owed in the
// headline, their quoted words in the why, the whole story in `detail`.
// The parts of the bell that differ between one promise, several from one text and
// several from more than one text: the kind's wording, the quoted lines, the headline
// words and the status.
function bellParts({ row, message, group, names, closing, state }) {
  const rawQuote = obligationWords(row, message);
  const quote = names.redactedWords(rawQuote);
  if (!group) {
    const alert = textCalendar.calendarAlert(row.sms_context?.calendar) || KIND_ALERT[row.kind] || KIND_ALERT.other;
    return { alert, billing: aboutCardDetails(row, message), promised: row.sms_context?.basis === 'promise', quoteLine: quote ? `“${quote.slice(0, 600)}”` : null,
      closingLine: closing, openStatus: alert.open, headline: quote && headlineWords(quote, rawQuote, row.description, names.redactedWords) };
  }
  // The words each promise is quoted by. A promise from another source never falls back to this message's body.
  const wordsOf = (item) => {
    const itemSourceId = item.sms_log_id || item.email_id;
    const raw = obligationWords(item, itemSourceId && itemSourceId !== message.id ? {} : message);
    return headlineWords(names.redactedWords(raw), raw, item.description, names.redactedWords);
  };
  const kinds = new Set(group.map((item) => item.kind));
  const shared = { alert: KIND_ALERT[kinds.size === 1 ? row.kind : 'other'] || KIND_ALERT.other,
    billing: group.some((item) => aboutCardDetails(item, message)), promised: group.every((item) => item.sms_context?.basis === 'promise'), openStatus: 'nothing on record shows them done' };
  if (state.texts > 1) {
    // Each line names the day of its own text; the why quotes the lead promise and counts the rest.
    const lines = [...new Set(group.map((item) => {
      const words = wordsOf(item);
      return words && `• “${words.slice(0, 300)}” (${names.shortDateET(textAt(item, message))})`;
    }).filter(Boolean))];
    return { ...shared, quoteLine: lines.join('\n'),
      closingLine: `${group.length} follow-ups from ${state.texts} ${state.channelWord}s are still open. ${closing}`,
      headline: wordsOf(row), said: row.sms_context?.basis === 'promise', day: names.shortDateET(textAt(row, message)), more: group.length - 1,
      mixed: !shared.promised && group.some((item) => item.sms_context?.basis === 'promise') };
  }
  // Promises that quote alike show once.
  const words = [...new Set(group.map(wordsOf).filter(Boolean))];
  return { ...shared, quoteLine: words.map((w) => `• “${w.slice(0, 300)}”`).join('\n'),
    closingLine: `${group.length} follow-ups from this one ${state.channelWord} are still open. ${closing}`,
    headline: words.join('” and “') };
}

// The detail's opening words: promised or asked, and where it was said. Several texts can hold both.
function saidWhere({ promised, mixed, group, texts, channelWord, when }) {
  if (texts > 1) return `${promised ? 'we promised these' : (mixed ? 'asked or promised' : 'asked')} in ${texts} ${channelWord}s`;
  return `${promised ? `we promised ${group ? 'these' : 'this'}` : 'asked'} by ${channelWord} on ${when} ET`;
}

function overdueBellCopy({ row, message, verdict, customerName, channelWord, promises = null }) {
  const names = require('./admin-alert-names');
  const when = new Date(message.created_at).toLocaleString('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const state = verdict.late ? 'late' : verdict.verdict;
  // Several promises: one alert that names all of them. Same kind keeps the
  // kind's wording; mixed kinds fall back to a general follow-up.
  const group = Array.isArray(promises) && promises.length > 1 ? promises : null;
  // Promises from more than one source (a customer's text alert or an email thread alert) name each day on its own line.
  const texts = group ? new Set(group.map((item) => item.sms_log_id || item.email_id)).size : 1;
  const wording = OVERDUE_BELL_DETAIL[state] || OVERDUE_BELL_DETAIL.open;
  const closing = texts > 1 ? wording.records : `${wording.said(when, channelWord)} ${wording.records}`;
  const parts = bellParts({ row, message, group, names, closing, state: { channelWord, texts } });
  const status = state === 'late' ? 'done only after the promised time'
    : (state === 'uncertain' ? "can't tell if it was done" : parts.openStatus);
  const day = parts.day ?? names.shortDateET(message.created_at);
  const detail = [
    `${customerName || 'A customer'}: ${saidWhere({ promised: parts.promised, mixed: parts.mixed, group, texts, channelWord, when })}.`,
    parts.quoteLine, parts.closingLine,
  ].filter(Boolean).join('\n');
  return {
    detail,
    billing: parts.billing,
    spec: {
      area: parts.alert.area,
      action: names.fitAction(parts.alert.area, customerName || 'the customer', [parts.alert.action]),
      why: names.whyWithQuote({ lead: (parts.said ?? parts.promised) ? 'We said ' : '', quote: parts.headline,
        tail: `${day ? ` (${day})` : ''}${parts.more ? ` and ${parts.more} more` : ''} — ${status}.` }),
      severity: 'needs-you',
      link: customerCommsLink(message.customer_id),
      subject: { type: 'customer', id: message.customer_id },
      doneWhen: 'promise_fulfilled',
      who: 'person',
      // Called back on a text call-back promise only (admin-alert-buttons.js): the bell's
      // own Done with that note, which also settles the follow-up. It places no call. An email follow-up gets
      // none: Done's settle step settles text follow-ups only, so the email promise would ring again. Call comes
      // first: the customer page's own Call (alert-call-button.js, GATE_ALERT_CALL_BUTTON).
      ...(parts.alert === KIND_ALERT.callback && channelWord === 'text'
        ? { buttons: require('./alert-call-button').callButtons({ customerId: message.customer_id, close: 'called_back' }) } : {}),
    },
  };
}

// The deadline passed and the records do not establish completion.
// sourceIdField/triggerKey are optional overrides, added so
// email-operational-actions.js can reuse this exact bell/dedupe/close
// mechanics with its own source column (email_id) — coordinator correction
// #3, 2026-09-29: "export and reuse ringOverdueBell ... through small
// exports only". An email source also words the bell for an email. The bell
// names the customer and quotes the words behind it (owner audit 2026-10-01);
// the title is not the dedupe key (dedupeKey is), so the wording may change.
// Every existing SMS caller omits the overrides, so the SMS bell keeps its
// dedupe, link and metadata shape.
// `joins` (a customer's text alert): the open alert has no promise from the text of the promise being checked, so it
// rings again and rises to the top of the bell when it takes the promise in. Without it an open alert is refreshed quietly.
async function ringOverdueBell(trx, { row, message, verdict, dedupeKey, sourceIdField = 'sms_log_id', triggerKey = 'sms_operational_followup', promises = null, spokeFor, refreshOnly = false, joins = false }) {
  const customerName = await require('./admin-alert-names').lookupCustomerName(trx, message.customer_id);
  const { spec, detail, billing } = overdueBellCopy({ row, message, verdict, customerName, channelWord: sourceIdField === 'email_id' ? 'email' : 'text', promises });
  const ringOpts = {
    trx, bell: true, dedupeKey, refreshOnDedupe: true, detail,
    metadata: { triggerKey, customerId: message.customer_id, billing,
      [sourceIdField]: message.id, commitment_id: row.id, kind: row.kind, verification: verdict.late ? 'kept_late' : verdict.verdict,
      // itemKeys: the alert service's ring-on-change stamp, so a change of promises always rewrites the open row.
      // spoke_for (a customer's alert): the id of every text the open alert has listed a promise from.
      ...(promises ? { commitment_ids: promises.map((item) => item.id), itemKeys: promises.map((item) => String(item.id)).sort(), spoke_for: spokeFor } : {}),
      // A refresh merges over the standing row: a row that is no longer call-back only must drop Called back,
      // or a tap would settle promises that are not call-backs.
      ...(spec.buttons ? {} : { buttons: null }) } };
  // A promise rings once (owner 2026-10-14). The probe
  // looks only at OPEN rows, at any age: an open row is refreshed without a
  // ring (read state, done state and push stay), so a later check never makes
  // a new row. With no open row (first time, or a person marked it done and
  // the promise is still overdue) the insert is fresh: one new row, one bell.
  // The one ring an open row can get: a promise joins from a text that has no promise on it (`joins`).
  // promise: a follow-up we owe the customer (it already rings through bell: true).
  const notification = await raiseAdminAlert('alert', { ...spec, promise: true },
    { ...ringOpts, dedupeOpenOnly: true, ringOnRefresh: () => joins && !refreshOnly, bumpOnRefresh: true });
  if (!notification?.id && !notification?.suppressed) throw new Error('sms_operations_bell_not_persisted');
  // Only the newest row for this key may stay open (a promise once piled up four
  // to six unread rows, prod 2026-10-05). Runs for a deduped result too, so
  // rows an older build left behind close on the next ring. openToCloser: a
  // row a person marked done is taken over too (their Reopen would bring an
  // obsolete duplicate back); a row a system component closed is left alone.
  if (notification.id && !refreshOnly) {
    const { doneColumns, openToCloser } = require('./notification-service')._private;
    await openToCloser(trx('notifications')
      .where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
      .whereNot({ id: notification.id }), 'supersede')
      .update(doneColumns({ by: 'supersede', resolution: 'Replaced by a newer reminder for the same promise', keepExisting: true, conn: trx }));
  }
  return notification;
}

// One alert speaks for every promise it lists, so its state is read from
// all of them, not from whichever row the scan reached first. Precedence:
// uncertain > kept late > open. "Can't tell if it was done" is the strongest
// claim to make the office look (a person must check), so it wins; a promise
// that was kept but late (overdueBellCopy's 'late' wording) outranks plain open
// so a late-but-done promise never reads as "nothing on record shows it done".
// `scannedId` is the row being scanned now; its state is `verdict`, the others
// are read from their stored checks. Order-independent: it is a max over states.
const STATE_RANK = { open: 0, late: 1, uncertain: 2 };
function promiseState(item) {
  const check = item.sms_context?.fulfillment_check;
  if (check?.verdict === 'uncertain') return 'uncertain';
  return check && keptLate(item, check) ? 'late' : 'open';
}
function sourceAlertVerdict(verdict, promises, scannedId = null) {
  const own = verdict.late ? 'late' : (verdict.verdict === 'uncertain' ? 'uncertain' : 'open');
  const states = [own, ...promises.filter((item) => item.id !== scannedId).map(promiseState)];
  const top = states.reduce((best, state) => (STATE_RANK[state] > STATE_RANK[best] ? state : best), 'open');
  if (top === 'uncertain') return { ...verdict, verdict: 'uncertain', late: false };
  return top === 'late' ? { ...verdict, late: true } : verdict;
}

// The overdue alert for a text commitment: one open alert per customer. `row` is the commitment whose check
// rang. It joins the alert with the other open promises from its text, and leads the list when it is new there.
// Promises already on the alert keep their order, so a later check of one of them changes nothing a person sees.
async function ringSmsCustomerBell(trx, { row, message, verdict, now }) {
  const customerId = message.customer_id;
  await lockCustomerAlert(trx, customerId);
  const ofText = (item) => ({ ...item, owner_id: customerId, source_created_at: message.created_at });
  const siblings = (await openSourceCommitments(trx, message.id)).filter((item) => item.id !== row.id).map(ofText);
  const { stands, known } = await foldCustomerAlerts(trx, { customerId, ids: [row.id, ...siblings.map((item) => item.id)] });
  const seen = new Set(known.map((item) => item.id));
  // The ring of the alert that was keyed on one text (owner 2026-10-22), kept: a text with a promise on the open
  // alert never rings it again, so another promise from that text (one a booked visit held for a time) joins without
  // a ring, after the promises the alert already shows. A text with no promise on the open alert rings it.
  const back = !seen.has(row.id);
  const joins = !known.some((item) => item.sms_log_id === message.id);
  const scanned = ofText(row);
  const fresh = siblings.filter((item) => !seen.has(item.id));
  // Rule 3 may hold any promise but the one that rang: its own hold was checked before the ring.
  const kept = new Set((await needingAlert(trx, [...fresh, ...known.filter((item) => item.id !== row.id)], customerId, now)).map((item) => item.id));
  const order = joins ? [scanned, ...fresh, ...known]
    : [...known.map((item) => (item.id === row.id ? scanned : item)), ...(back ? [scanned] : []), ...fresh];
  const members = order.filter((item) => item === scanned || kept.has(item.id));
  return writeCustomerAlert(trx, { customerId, members, stands, verdict, scannedId: row.id, message, joins });
}

// Close-only reconciliation with the later text thread. A row the records have
// not settled (open, uncertain, a failed check, or undated with no witness) may
// close when a later text clearly confirms it: the customer got it, or a person
// said it was sent. A close by the records stands exactly as before; the thread
// never reopens or holds anything. A failed thread read changes nothing.
const THREAD_CALLS_PER_CUSTOMER = 3;

async function reconcileWithThread({ conn, row, current, message, now, verdict, verifyThread }) {
  if (verdict.verdict === 'fulfilled') return verdict;
  try {
    const thread = await verifyThread(conn, current, message, now);
    if (!thread) return verdict;
    current.sms_context = { ...current.sms_context, thread_check: thread };
    if (thread.verdict === 'fulfilled') return thread;
    await conn('call_commitments').where({ id: row.id, status: 'open' }).whereNull('human_state')
      .update({ sms_context: conn.raw("COALESCE(sms_context, '{}'::jsonb) || jsonb_build_object('thread_check', ?::jsonb)", [JSON.stringify(thread)]) });
  } catch (err) {
    logger.warn(`[sms-operations] thread check failed for commitment ${row.id}: ${err.message}`);
  }
  return verdict;
}

// GATE_PROMISE_RECORD_EVIDENCE (owner 2026-10-29, fix F4) — read at call time.
// 'off' = nothing here runs. 'shadow' = nothing applies; it writes audit rows.
// 'true' = rule 3 (on track until the visit) and the extended evidence apply.
const promiseRecordMode = () => promiseRecordEvidenceMode?.() ?? 'off';
const SHADOW_FULFILLMENT_ACTION = 'sms_commitment.fulfillment.shadow';
const SHADOW_ON_TRACK_ACTION = 'sms_commitment.on_track.shadow';
// Extra model calls per refresh run in shadow mode.
const SHADOW_MODEL_CALLS_PER_RUN = 10;
// The text's other open promises that still need its shared alert: every one
// rule 3 does not hold (findOnTrackVisit; a failed read holds nothing, so that
// promise keeps the alert). Only in 'true' mode, the one setup where a
// hold closes an alert; otherwise every promise keeps it. The ring, the hold and a settle all read this list, so the alert's
// promises do not depend on which one a run scanned last (Codex #6974 r3).
async function notOnTrack(conn, promises, message, now) {
  if (!promises.length || promiseRecordMode() !== 'true') return promises;
  const kept = [];
  for (const item of promises) {
    if ((await findOnTrackVisit(conn, item, message, now))?.mode !== 'true') kept.push(item);
  }
  return kept;
}
const etShortDateTime = (at) => new Date(at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
// Rule 3: a waves row of these kinds (a promise Waves made or a customer's
// request, whatever its basis) that is booked onto a visit is on track until
// that visit's window ends.
const ON_TRACK_KINDS = ['other', 'callback', 'technician_follow_up'];
// A visit that did not run is no visit still to come. (A completed visit is
// kept: R1 closes the ask it answers, and a promise it left open is held only
// until that window's end.)
const ON_TRACK_EXCLUDED_STATUSES = ['cancelled', 'canceled', 'no_show', 'skipped'];
// A dated promise is not carried out by a visit booked months after its due day.
const ON_TRACK_MAX_DAYS_AFTER_DUE = 14;
// True when the visit's Eastern day is at most ON_TRACK_MAX_DAYS_AFTER_DUE days after the promise's due day.
const withinOnTrackHorizon = (visit, dueDay) => {
  const day = String(visit.scheduled_date || '').slice(0, 10);
  const gap = (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${dueDay}T00:00:00Z`)) / 86400000;
  return Number.isFinite(gap) && gap <= ON_TRACK_MAX_DAYS_AFTER_DUE;
};
const onTrackWindowEnd = (visit) => {
  const day = String(visit.scheduled_date || '').slice(0, 10);
  const clock = (value) => (/^\d{2}:\d{2}/.test(String(value || '')) ? String(value).slice(0, 5) : null);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const end = clock(visit.window_end);
  const start = clock(visit.window_start);
  // The flat-60 convention of the scheduler when a window has a start and no end.
  const at = end ? parseETDateTime(`${day}T${end}`)
    : (start ? new Date(parseETDateTime(`${day}T${start}`).getTime() + 3600000) : null);
  return at && !Number.isNaN(at.getTime()) ? at : null;
};
// The nearest visit that keeps an overdue waves row (promise or request) on track: live (not
// cancelled, no-show or skipped), not a recurring-series child, at the
// promise's property when it names one, created after the promise text, with
// its window end still ahead and its day no more than ON_TRACK_MAX_DAYS_AFTER_DUE
// (14) days after the promise's due day. Null when the gate is off, the row is not such a
// promise, nothing qualifies, or the read fails (the ring then stands).
async function findOnTrackVisit(conn, commitment, message, now) {
  const mode = promiseRecordMode();
  if (mode === 'off' || commitment.party !== 'waves' || !ON_TRACK_KINDS.includes(commitment.kind)) return null;
  // The calendar itself is the proof of these: a visit still to come never holds "we'll take you off tomorrow".
  if (commitment.sms_context?.calendar) return null;
  // Only an overdue ring is held: a row not yet due rings nothing to hold.
  if (commitment.due_at == null || new Date(commitment.due_at) > now) return null;
  try {
    const sourceAt = new Date(commitment.sms_context?.source_at || message.created_at);
    if (Number.isNaN(sourceAt.getTime())) return null;
    const visits = await conn('scheduled_services').where({ customer_id: message.customer_id })
      .whereNull('recurring_parent_id')
      .where((q) => q.whereNull('status').orWhereNotIn('status', ON_TRACK_EXCLUDED_STATUSES))
      .where('created_at', '>', sourceAt).where('created_at', '<=', now)
      .whereRaw('scheduled_date >= ?::date', [etDateString(new Date(now.getTime() - 86400000))])
      .modify((q) => { if (commitment.sms_context?.property_id) q.where({ property_id: commitment.sms_context.property_id }); })
      .orderBy('scheduled_date').limit(20)
      .select('id', 'status', 'created_at', conn.raw('scheduled_date::text as scheduled_date'),
        conn.raw('window_start::text as window_start'), conn.raw('window_end::text as window_end'));
    const dueDay = etDateString(new Date(commitment.due_at));
    const ahead = visits.filter((visit) => withinOnTrackHorizon(visit, dueDay))
      .map((visit) => ({ visit, end: onTrackWindowEnd(visit) })).filter(({ end }) => end && end > now)
      .sort((a, b) => a.end - b.end);
    return ahead.length ? { mode, visit_id: ahead[0].visit.id, window_end: ahead[0].end.toISOString() } : null;
  } catch (err) {
    logger.warn(`[sms-operations] on-track visit check failed for commitment ${commitment.id}: ${err.message}`);
    return null;
  }
}

// Shadow mode, rule 3: the ring still happened; record that it would have
// been held, once per promise per Eastern day. Never throws.
async function recordOnTrackShadow(conn, commitment, onTrack, now) {
  try {
    const already = await conn('audit_log')
      .where({ action: SHADOW_ON_TRACK_ACTION, resource_type: 'call_commitment', resource_id: commitment.id })
      .whereRaw("(created_at AT TIME ZONE 'America/New_York')::date = ?::date", [etDateString(now)]).first('id');
    if (already) return false;
    await recordAuditEvent({ trx: conn, actor_type: 'system', action: SHADOW_ON_TRACK_ACTION,
      resource_type: 'call_commitment', resource_id: commitment.id,
      metadata: { commitment_id: commitment.id, kind: commitment.kind, due_at: commitment.due_at,
        visit_id: onTrack.visit_id, window_end: onTrack.window_end } });
    return true;
  } catch (err) {
    logger.warn(`[sms-operations] on-track shadow write failed for commitment ${commitment.id}: ${err.message}`);
    return false;
  }
}

// Shadow mode, rules 1 and 2: when the normal check left a promise open and
// the extended evidence holds a record the normal one refused (an invoice for
// a staff promise, an accepted estimate), ask the model once more on the
// extended evidence and write ONE audit row. Nothing else changes. Capped per
// run, and never again for the same evidence (the fingerprint hash).
async function recordFulfillmentShadow(conn, { current, message, evidence, baseVerdict, now, verify, eventOnly, budget }) {
  try {
    const staff = current.kind === 'other' && current.sms_context?.basis === 'promise';
    if ((!staff && current.kind !== 'send_estimate') || budget.left <= 0) return false;
    const extended = withExtendedEvidence(current);
    const wider = await loadSmsFulfillmentEvidence(conn, extended, message, now);
    const baseRefs = new Map(evidence.records.map((record) => [record.ref, record]));
    const fresh = wider.records.filter((record) => ['invoice', 'estimate'].includes(record.type)
      && admissibleWitness(record, extended, wider.records)
      && !(baseRefs.has(record.ref) && admissibleWitness(baseRefs.get(record.ref), current, evidence.records)));
    if (!fresh.length) return false;
    const { evidenceHash } = fulfillmentFingerprint(extended, wider, { eventOnly });
    const already = await conn('audit_log').where({ action: SHADOW_FULFILLMENT_ACTION, resource_type: 'call_commitment', resource_id: current.id })
      .whereRaw("metadata->>'evidence_hash' = ?", [evidenceHash]).first('id');
    if (already) return false;
    budget.left -= 1;
    const verdict = await verify(extended, wider, { now, eventOnly });
    // A provider outage is retried on a later run, not recorded as an answer.
    if (['provider_failed', 'invalid_model_output'].includes(verdict?.reason)) return false;
    await recordAuditEvent({ trx: conn, actor_type: 'system', action: SHADOW_FULFILLMENT_ACTION,
      resource_type: 'call_commitment', resource_id: current.id,
      metadata: { commitment_id: current.id, kind: current.kind, sms_log_id: message.id,
        new_records: fresh.map((record) => ({ type: record.type, id: record.id })),
        shadow_verdict: verdict?.verdict ?? null, shadow_reason: verdict?.reason ?? null,
        shadow_record: verdict?.record_type ? { type: verdict.record_type, id: verdict.record_id } : null,
        base_verdict: baseVerdict?.verdict ?? null, evidence_hash: evidenceHash } });
    return true;
  } catch (err) {
    logger.warn(`[sms-operations] fulfillment shadow failed for commitment ${current.id}: ${err.message}`);
    return false;
  }
}

// The shadow rows of one refresh, written after its transaction so an audit
// write can never undo a persisted verdict. Shadow mode only; both writers
// never throw.
async function recordPromiseRecordShadows(conn, { persisted, rang, onTrack, current, message, evidence, verdict, inWindow, threadOnly, now, verify, budget }) {
  if (!persisted) return;
  if (rang && onTrack?.mode === 'shadow') await recordOnTrackShadow(conn, current, onTrack, now);
  // Only a promise the normal check left open (a closed one had a fulfilled verdict).
  if (verdict.verdict === 'fulfilled' || inWindow || threadOnly || promiseRecordMode() !== 'shadow') return;
  await recordFulfillmentShadow(conn, { current, message, evidence, baseVerdict: verdict, now, verify, eventOnly: false, budget });
}

async function resolveFulfillmentVerdict({ current, evidence, threadOnly, inWindow, now, verify }) {
  if (threadOnly) return { checked: { verdict: 'open' }, witnessSig: null };
  const witnessSig = witnessChangeSignature(current, evidence, { eventOnly: inWindow });
  const priorCheck = current.sms_context?.fulfillment_check;
  const sigCached = priorCheck?.witness_sig === witnessSig
    && priorCheck.verdict !== 'fulfilled'
    && (!priorCheck.retry_after || new Date(priorCheck.retry_after) > now)
    && !replyFulfillment(evidence, current, { eventOnly: inWindow });
  if (sigCached) return { checked: priorCheck, witnessSig };
  const rawChecked = await verify(current, evidence, { now, eventOnly: inWindow });
  const checked = rawChecked && typeof rawChecked === 'object'
    ? { ...rawChecked, witness_sig: rawChecked.witness_sig || witnessSig }
    : rawChecked;
  return { checked, witnessSig };
}

async function prepareSmsCommitmentForRefresh(conn, row, now) {
  const message = await scheduledSourceMessage(conn, await conn('sms_log').where({ id: row.sms_log_id }).first(...SOURCE_COLUMNS));
  // A later delivery failure cannot erase already-recorded staff work.
  // Intake still refuses failed sources; captured promises stay actionable.
  if (!message || !eligibleMessage(message, { captured: true })) return { early: { outcome: 'ineligible' } };
  // The SMS foreign key follows merges and merge undo. Embedded context
  // is only a snapshot; never let its former owner strand the obligation.
  const current = { ...row, sms_context: { ...row.sms_context, customer_id: message.customer_id } };
  const obsolete = await dismissObsoleteSmsCommitment(conn, { row: current, message, now }, obsoleteSmsDismissHelpers());
  if (obsolete === 'dismissed') {
    return { early: { outcome: 'dismissed_obsolete', verdict: { verdict: 'dismissed' }, closed: false, dismissed: true } };
  }
  if (obsolete === 'deferred') {
    return { early: { outcome: 'deferred' } };
  }
  return { message, current };
}

async function followAlertOwner(trx, commitmentId, customerId) {
  await lockCustomerAlert(trx, customerId);
  await trx('notifications').where({ recipient_type: 'admin' })
    .whereRaw(CUSTOMER_ALERT_LISTS_SQL, [[commitmentId], [commitmentId]]).update({
      link: customerCommsLink(customerId),
      metadata: trx.raw("jsonb_set(metadata, '{customerId}', to_jsonb(?::text), true)", [customerId]),
    });
}

// Closed without a model: the calendar shows what we promised, or the customer wrote that they did it themselves.
async function closeOnRecord(trx, { row, source, verdict, resolution, now }) {
  await trx('call_commitments').where({ id: row.id }).update({ status: 'fulfilled', fulfillment: verdict, fulfilled_at: now, updated_at: now });
  await closeSmsCommitmentAlerts(trx, { commitmentId: row.id, smsLogId: source.id, now },
    require('./notification-service')._private.doneColumns({ by: 'sms-commitments', resolution, at: now, keepExisting: true, conn: trx }));
}

// A promise only the calendar can keep (sms_context.calendar): no text, no thread and no model speaks for it.
async function refreshCalendarPromise(conn, { row, current, message, now }) {
  let outcome = { outcome: 'deferred' };
  await conn.transaction(async (trx) => {
    const locked = await lockLiveCommitment(trx, row, message);
    if (!locked) return;
    const { source, live } = locked;
    if (live.sms_context.customer_id !== source.customer_id) await followAlertOwner(trx, row.id, source.customer_id);
    const shown = await textCalendar.calendarShows(trx, current, source.customer_id);
    const verdict = { verdict: shown ? 'fulfilled' : 'open', basis: 'calendar', extractor_version: VERSION };
    outcome = { outcome: 'verified', verdict, closed: shown };
    // Done late is still done: nothing is left for the office, so it closes without ringing (owner 2026-12-27).
    if (shown) return closeOnRecord(trx, { row, source, verdict, resolution: 'The calendar shows it', now });
    await trx('call_commitments').where({ id: row.id }).update({ sms_context: { ...current.sms_context, fulfillment_check: verdict } });
    if (row.due_at != null && new Date(row.due_at) <= now) await ringSmsCustomerBell(trx, { row, message, verdict, now });
  });
  return outcome;
}

async function closeSelfDone(conn, { row, message, now }) {
  let closed = false;
  await conn.transaction(async (trx) => {
    const locked = await lockLiveCommitment(trx, row, message);
    // Read again under the lock: a "still not working" may have landed since.
    if (!locked || !await customerDidIt(trx, locked.live, message)) return;
    await closeOnRecord(trx, { row, source: locked.source, now, resolution: 'The customer wrote that they did it',
      verdict: { verdict: 'fulfilled', basis: 'customer_did_it', extractor_version: VERSION } });
    closed = true;
  });
  return closed ? { outcome: 'verified', verdict: { verdict: 'fulfilled' }, closed } : { outcome: 'deferred' };
}

// What needs no model: a row already out of the running, a calendar promise, a thing the customer did themselves.
async function settleOnRecord(conn, row, { early, message, current }, now) {
  if (early) return early;
  if (current.sms_context.calendar) return refreshCalendarPromise(conn, { row, current, message, now });
  return await customerDidIt(conn, current, message) ? closeSelfDone(conn, { row, message, now }) : null;
}

// One open row: skip, verify, and close or bell. Returns what happened so
// the caller can count it.
async function refreshSmsCommitment(conn, row, now, verify, verifyThread = verifyThreadCompletion, shadowBudget = { left: SHADOW_MODEL_CALLS_PER_RUN }) {
  const prep = await prepareSmsCommitmentForRefresh(conn, row, now);
  const settled = await settleOnRecord(conn, row, prep, now);
  if (settled) return settled;
  const { message, current } = prep;
  const evidence = await loadSmsFulfillmentEvidence(conn, current, message, now);
  // An outcome reached while a source query failed outright (truncation is
  // persistent, so it does not count) is retried: the missing source may hold
  // the event that selected the row (Codex #4816 r21/r26/r34).
  const incomplete = evidence.failures.some((f) => !f.endsWith('_truncated'));
  const settle = (outcome) => (incomplete ? 'deferred' : outcome);
  const deadlinePassed = row.due_at != null && new Date(row.due_at) <= now;
  // No deadline to enforce yet (none stated, or the window is still open)
  // and nothing on file even looks like an answer: skip the model call
  // entirely rather than spend it on an obligation with no chance of a
  // grounded verdict, and leave the row open and silent. An undated row has
  // one more way to finish: the later text thread (threadOnly below).
  const noWitness = !deadlinePassed && !evidence.records.some((record) => admissibleWitness(record, current, evidence.records));
  const threadOnly = noWitness && row.due_at == null;
  if (noWitness && !threadOnly) return { outcome: settle('no_witness') };
  // R1 (owner ruling 2026-09-24): inside an open window only an event may
  // act. An admissible visit record (field progress, a move, a
  // cancellation) reaches `verify` at once; a message witness (a staff
  // text, a call) waits for the deadline before it costs a model call,
  // exactly as a stated-deadline row always has. A NULL due_at is never an
  // open window. Inside the window the event is what earned the early
  // check, so only an event record may ground it (Codex #4816 r17): the
  // model cannot close the row early by citing the call instead.
  const inWindow = row.due_at != null && !deadlinePassed;
  const eventWitness = evidence.records.some((record) => SYSTEM_EVENT_TYPES.includes(record.type)
    && admissibleWitness(record, current, evidence.records));
  if (!eventWitness && inWindow) return { outcome: settle('not_due') };
  const { checked, witnessSig } = await resolveFulfillmentVerdict({ current, evidence, threadOnly, inWindow, now, verify });
  // R1 holds for the thread too: inside an open window a text cannot close
  // the row early, so the thread check waits for the deadline (Codex #6415 r7).
  const verdict = inWindow ? checked : await reconcileWithThread({ conn, row, current, message, now, verdict: checked, verifyThread });
  if (threadOnly && verdict.verdict !== 'fulfilled') return { outcome: settle('no_witness') };
  let closed = false;
  // GATE_PROMISE_RECORD_EVIDENCE rule 3: an overdue promise with a visit still
  // to come does not ring until that visit's window ends. Read before the
  // transaction so a failed read can never abort it; null with the gate off.
  const onTrack = await findOnTrackVisit(conn, current, message, now);
  const holdBell = onTrack?.mode === 'true';
  let rang = false;
  // Only a verdict this transaction actually persisted counts as handled.
  // Every early exit — a relinked or changed source, the gate turning off, a
  // fulfilled verdict the revalidator could not commit (a locked or changed
  // witness) — is retried, so its event stays unseen (Codex #4816 r18/r19).
  let persisted = false;
  await conn.transaction(async (trx) => {
    const locked = await lockLiveCommitment(trx, row, message);
    if (!locked) return;
    const { source, live } = locked;
    const latest = { ...live, sms_context: { ...live.sms_context, customer_id: source.customer_id } };
    if (verdict.verdict === 'fulfilled' && !await revalidateSmsFulfillment(trx, latest, source, verdict, now)) return;
    if (live.sms_context.customer_id !== source.customer_id) {
      // Rolling dedupe only refreshes recent rows. Older bells must also
      // follow a merge or undo instead of opening the retired account: a
      // customer's alert (open or closed) by the promise it lists. The alert's
      // lock comes before its rows.
      await followAlertOwner(trx, row.id, source.customer_id);
    }
    await trx('call_commitments').where({ id: row.id }).update({
      sms_context: { ...current.sms_context, fulfillment_check: verdict },
    });
    persisted = true;
    // No alert, open or closed, has spoken for this promise's text yet.
    if (keptLate(live, verdict) && !holdBell && !await trx('notifications').where({ recipient_type: 'admin' })
      .whereRaw(SPOKE_FOR_SQL, [closedOlderAlertKeys(row.id, source.id), source.id]).first('id')) {
      // A suppressed bell leaves no row to find next tick: close now instead.
      const bell = await ringSmsCustomerBell(trx, { row, message, verdict: { ...verdict, late: true }, now });
      rang = true;
      if (!bell.suppressed) return;
    }
    if (verdict.verdict === 'fulfilled') {
      await trx('call_commitments').where({ id: row.id }).update({
        status: 'fulfilled', fulfillment: verdict, fulfilled_at: now, updated_at: now,
      });
      await closeSmsCommitmentAlerts(trx, { commitmentId: row.id, smsLogId: source.id, now },
        require('./notification-service')._private.doneColumns({ by: 'sms-commitments',
          resolution: verdict.basis === THREAD_BASIS ? `The text follow-up was done (${verdict.note})` : 'The text follow-up was done',
          at: now, keepExisting: true, conn: trx }));
      closed = true;
      return;
    }
    // A NULL-due commitment only ever closes quietly on real evidence; it
    // never rings a bell on its own (there is no stated deadline to have
    // passed). The fulfillment_check above is still stored so a later
    // pass with new evidence does not repeat the same model call for free.
    // Rule 3 ('true'): an overdue alert that rang before the visit was booked
    // closes while the visit is ahead, through the usual closer (open rows
    // only; the customer's alert keeps the other promises that still need
    // it). The ring's open-only probe lets the ring after the
    // window raise a fresh alert (or ring the customer's open alert again, when
    // the text has no promise left on it), and the ring's supersede step leaves a
    // system close alone.
    if (holdBell) {
      await closeSmsCommitmentAlerts(trx, { commitmentId: row.id, smsLogId: source.id, openOnly: true, now },
        require('./notification-service')._private.doneColumns({ by: 'sms-commitments',
          resolution: `On track: a visit is booked until ${etShortDateTime(onTrack.window_end)} ET`, at: now, keepExisting: true, conn: trx }));
      return;
    }
    if (deadlinePassed) {
      await ringSmsCustomerBell(trx, { row, message, verdict, now });
      rang = true;
    }
  });
  await recordPromiseRecordShadows(conn, { persisted, rang, onTrack, current, message, evidence, verdict,
    inWindow, threadOnly, now, verify, budget: shadowBudget });
  if (persisted && !threadOnly && !verdict?.retry_after) {
    await recordHardProofShadow(conn, {
      commitment: current,
      evidence,
      opusVerdict: verdict,
      evidenceHash: verdict?.evidence_hash || witnessSig,
      eventOnly: inWindow,
      now,
    });
  }
  // A provider or schema failure is persisted with retry_after, but no model
  // judged the event: keep it pending (verify reuses the stored failure until
  // retry_after, so this costs no extra provider calls).
  return { outcome: persisted && !verdict.retry_after ? settle('verified') : 'deferred', verdict, closed };
}

function recordSmsRefreshCounts(counts, result) {
  if (result.outcome === 'no_witness') counts.skipped_no_witness += 1;
  if (result.outcome === 'not_due') counts.skipped_not_due += 1;
  if (result.verdict?.verdict === 'uncertain') counts.unverified += 1;
  if (result.closed) counts.fulfilled += 1;
  if (result.dismissed) counts.dismissed = (counts.dismissed || 0) + 1;
}

async function refreshSmsCommitments({ now = new Date(), conn = db, verify = verifySmsFulfillment, verifyThread = verifyThreadCompletion } = {}) {
  if (!smsCommitmentsEnabled()) return { skipped: 'gate_off' };
  if (!gateEnvTimestamp('GATE_SMS_OPERATIONAL_ACTIONS_SINCE')) return { skipped: 'activation_time_required' };
  const counts = { scanned: 0, fulfilled: 0, unverified: 0, skipped_no_witness: 0, skipped_not_due: 0 };
  const PAGE = 25;
  // Two bounded pages per tick, each with its own durable cursor, so an old
  // open item cannot monopolize the first page and strand later customers.
  // Due work (deadline passed, or a legacy NULL due_at that closes on
  // evidence but never bells) keeps its full page; rows whose window is
  // still open are probed on a SEPARATE page for early system-event closure
  // (R1) and never eat into due capacity (Codex #4816 r4: a backlog of
  // future-dated rows must not delay a 4h callback bell). Inside the window
  // only a system event or an admissible event witness may act; the model
  // check and the bell still wait for the deadline.
  const openRows = () => conn('call_commitments as cc').join('sms_log as s', 's.id', 'cc.sms_log_id')
    .join('customers as c', 'c.id', 's.customer_id').whereNull('c.deleted_at')
    .where({ 'cc.status': 'open', 'cc.party': 'waves' }).whereNull('cc.human_state');
  const page = async (cursorKey, scope) => {
    const cursor = await conn('system_settings').where({ key: cursorKey }).first('value');
    const afterId = /^[a-f0-9-]{36}$/i.test(cursor?.value || '') ? cursor.value : null;
    const rows = await scope(openRows()).modify((q) => { if (afterId) q.where('cc.id', '>', afterId); })
      .orderBy('cc.id').limit(PAGE).select('cc.*');
    return { cursorKey, rows };
  };
  // A third page, ahead of the cursors: any open row (due, undated or
  // future) with unseen event activity (visit or payment), so an event is
  // checked on the next tick wherever the cursors stand (Codex #4816
  // r15–r17; Codex round 1 P2, #4996: payment activity joined the scan).
  const tickBound = Array(6).fill(now);
  // A row waiting out a provider/schema failure's retry_after cannot make
  // progress on the same evidence (verify returns the stored failure until
  // then), so it yields its slot rather than pinning the page through an
  // outage; its event stays unseen and it returns once the retry is due.
  // Activity newer than the failed attempt changes the evidence, so it brings
  // the row back at once (Codex #4816 r21).
  // Least recently stamped first, so a re-scan inside the commit grace never
  // holds back a row whose event has not been seen at all.
  // The unseen-activity scan runs ONCE per candidate row (a LATERAL join)
  // and is reused by the filter, the backoff override and the watermark,
  // instead of being re-evaluated in each. OFFSET 0 is the optimization
  // fence: without it Postgres flattens the one-column subquery and inlines
  // the scan back into every reference.
  const eventRows = await openRows()
    .joinRaw(`CROSS JOIN LATERAL (SELECT ${UNSEEN_EVENT_ACTIVITY} AS unseen_at OFFSET 0) ev`, tickBound)
    .whereNotNull('ev.unseen_at')
    // A stored failure reached for another owner (sms_context.customer_id is
    // rewritten with every persisted verdict) says nothing about the current
    // owner's evidence: a merge or undo lifts the backoff (Codex #4816 r32).
    .where((q) => q.whereRaw(`${RETRY_AFTER_SQL} IS NULL OR ${RETRY_AFTER_SQL} <= ?`, [now])
      .orWhereRaw("cc.sms_context->>'customer_id' IS DISTINCT FROM s.customer_id::text")
      // Newer than what the failed attempt read: the same commit-grace cap
      // as the watermark, so a visit write that began before that attempt
      // but committed after it still counts (Codex #4816 r30).
      .orWhereRaw(`ev.unseen_at > COALESCE((cc.sms_context->>'event_attempted_through')::timestamptz,
        ${RETRY_AFTER_SQL} - make_interval(secs => ?))`, [PROVIDER_RETRY_MS / 1000]))
    // A deferred row keeps its event but moves behind rows not yet tried, so
    // repeated deferrals cannot hold the page prefix (Codex #4816 r28).
    .orderByRaw(`GREATEST(${EVENT_SEEN_AT}, (cc.sms_context->>'event_attempted_at')::timestamptz) ASC NULLS FIRST, cc.id`).limit(PAGE)
    .select('cc.*', 's.customer_id as event_customer_id', conn.raw('LEAST(ev.unseen_at, ?::timestamptz)::text AS event_seen_through',
      [new Date(now.getTime() - EVENT_COMMIT_GRACE_MS)]));
  const seenThrough = new Map(eventRows.map(({ id, event_seen_through: at, event_customer_id: customerId }) => [id, { at, customerId }]));
  const pages = [
    await page('sms_operations.fulfillment_cursor', (q) => q.where((w) => w.whereNull('cc.due_at').orWhere('cc.due_at', '<=', now))),
    await page('sms_operations.future_cursor', (q) => q.where('cc.due_at', '>', now)),
  ];
  const rows = [...new Map([...eventRows.map(({ event_seen_through: _at, event_customer_id: _customer, ...row }) => row), ...pages.flatMap((p) => p.rows)]
    .map((row) => [row.id, row])).values()];
  // Every new text changes each row's thread fingerprint, so one text per tick
  // could buy a model call for every open row of that customer. Each customer
  // gets THREAD_CALLS_PER_CUSTOMER new thread calls a tick; the rest keep
  // their record verdict (and its alert) until a later tick (Codex #6415).
  const threadCalls = new Map();
  const shadowBudget = { left: SHADOW_MODEL_CALLS_PER_RUN };
  const budgetedThread = (c, commitment, message, at) => verifyThread(c, commitment, message, at, { mayCall: () => {
    const used = threadCalls.get(message.customer_id) || 0;
    if (used >= THREAD_CALLS_PER_CUSTOMER) return false;
    threadCalls.set(message.customer_id, used + 1);
    return true;
  } });
  for (const row of rows) {
    if (!smsCommitmentsEnabled()) return { ...counts, skipped: 'gate_off' };
    counts.scanned += 1;
    const result = await refreshSmsCommitment(conn, row, now, verify, budgetedThread, shadowBudget);
    recordSmsRefreshCounts(counts, result);
    // Stamped only after the row is handled: an error above, or a deferred
    // close, leaves its event pending for the next tick.
    // Only while the row is still open and untouched by staff: a human
    // closure or correction in between wins.
    if (seenThrough.has(row.id)) {
      const { at, customerId } = seenThrough.get(row.id);
      await conn('call_commitments').where({ id: row.id, status: 'open' }).whereNull('human_state').update({ sms_context: result.outcome === 'deferred'
        ? conn.raw("COALESCE(sms_context, '{}'::jsonb) || jsonb_build_object('event_attempted_at', ?::text, 'event_attempted_through', ?::text)", [now.toISOString(), at])
        : conn.raw("(COALESCE(sms_context, '{}'::jsonb) - 'event_attempted_at' - 'event_attempted_through') || jsonb_build_object('event_seen_at', ?::text, 'event_seen_customer_id', ?::text)", [at, customerId]) });
    }
  }
  for (const { cursorKey, rows: pageRows } of pages) {
    const nextCursor = pageRows.length === PAGE ? pageRows[pageRows.length - 1].id : null;
    await conn('system_settings').insert({ key: cursorKey, value: nextCursor, category: 'sms_operations' })
      .onConflict('key').merge({ value: nextCursor, updated_at: now });
  }
  return counts;
}

// Explicit operator action only. The scheduled intake never clears analysis
// markers or terminal receipts to replay messages after a model/body change.
async function replaySmsProfile({ smsLogId, execute = false, previewHash, conn = db, extract = extractSmsOperations } = {}) {
  if (!isUuid(smsLogId)) return { skipped: 'invalid_sms_log_id' };
  if (!enabled()) return { skipped: 'gate_off' };
  const since = gateEnvTimestamp('GATE_SMS_OPERATIONAL_ACTIONS_SINCE');
  if (!since) return { skipped: 'activation_time_required' };
  const message = await conn('sms_log as s').where({ 's.id': smsLogId, 's.direction': 'inbound' })
    .where('s.created_at', '>=', since)
    .whereExists(function availableCustomer() {
      this.select(1).from('customers as c').whereRaw('c.id = s.customer_id').whereNull('c.deleted_at');
    }).first(...SOURCE_COLUMNS.map((column) => `s.${column}`), 's.operational_analysis');
  if (!eligibleMessage(message)) return { skipped: 'source_unavailable' };
  const previousReceipt = await conn('data_hygiene_source_extractions')
    .where({ source_type: 'message', source_id: smsLogId }).whereIn('status', TERMINAL_STATUSES).first('id');
  if (!message.operational_analysis && !previousReceipt) return { skipped: 'not_previously_analyzed' };
  const receipt = { trx: conn, source_type: 'message', source_id: smsLogId,
    extractor_version: REPLAY_VERSION, source_hash: hashExtractionSource(message.message_body) };
  const prior = await shouldSkipExtraction(receipt);
  if (prior.skip) return { skipped: 'replay_receipt_terminal', receipt_status: prior.existing.status };
  if (execute && !/^[a-f0-9]{64}$/.test(previewHash || '')) return { skipped: 'preview_required' };
  return runExclusive('sms-operational-actions', async () => {
    try {
      if (!enabled()) return { skipped: 'gate_off' };
      const lockedReceipt = await shouldSkipExtraction(receipt);
      if (lockedReceipt.skip) return { skipped: 'replay_receipt_terminal', receipt_status: lockedReceipt.existing.status };
      const context = { ...await loadMessageContext(conn, message), captureCommitments: false };
      const extracted = await extract(context);
      if (execute) return await recordMessageOperations(conn, message, extracted, { ...context, replay: true, previewHash });
      const preview = await conn.transaction();
      try {
        const outcome = await recordMessageOperations(preview, message, extracted, { ...context, replay: true, dryRun: true });
        if (outcome.skipped) return { dry_run: true, ...outcome };
        const simulated = await preview('sms_log').where({ id: smsLogId }).first('operational_analysis');
        const outcomes = simulated.operational_analysis.replay.facts.map((fact) => ({
          field: fact.field, action: fact.outcome === 'proposed'
            ? (fact.proposal_created ? 'create_proposal' : 'preserve_pending') : fact.outcome,
          ...(fact.retired_proposal_ids?.length ? { retired_proposal_ids: fact.retired_proposal_ids } : {}),
        }));
        return { dry_run: true, sms_log_id: smsLogId, preview_hash: simulated.operational_analysis.replay.preview_hash, ...outcome,
          unverified_count: simulated.operational_analysis.replay.dropped, outcomes,
          ...(simulated.operational_analysis.replay.notification ? { notification: simulated.operational_analysis.replay.notification } : {}) };
      } finally {
        await preview.rollback();
      }
    } catch (error) {
      if (error.code === 'SMS_REPLAY_PREVIEW_CHANGED') return { skipped: 'preview_changed' };
      if (!execute) return { dry_run: true, failed: true };
      return conn.transaction(async (trx) => {
        // Success locks this same source before recording its receipt. A
        // delayed failure must not downgrade an already committed replay.
        const live = await trx('sms_log').where({ id: smsLogId }).forUpdate().first('id');
        if (!live || !enabled()) return { failed: true };
        const completed = await shouldSkipExtraction({ ...receipt, trx });
        if (completed.skip) return { skipped: 'replay_receipt_terminal', receipt_status: completed.existing.status };
        await recordExtractionAttempt({ ...receipt, trx, status: 'failed', error_message: 'sms_profile_replay_failed' });
        return { failed: true };
      });
    }
  }, { recordHealth: false });
}

module.exports = { findOnTrackVisit, onTrackWindowEnd, isQuietTemporaryFact, bellExceptions, applyFacts, reviewFieldLabel, reviewBellCopy, withTextNoteSources, smsCommitmentsEnabled, readerWritesTextFrom, eligibleMessage, factVerdict, loadMessageContext, recordMessageOperations, runSmsOperationalActions, replaySmsProfile, refreshSmsCommitments, listSmsCommitments, applySmsCommitmentUpdate, settleCommitmentsForDoneAlert, closeSmsCommitmentAlerts, restoreSmsCommitmentAlerts, adoptOlderKeyAlerts, lockOlderKeyAlertCustomers, sourceAlertVerdict, DEFAULT_DEADLINE_HOURS, PROMISE_DEFAULT_DEADLINE_HOURS, resolveDueDeadline, ringOverdueBell, keptLate };
