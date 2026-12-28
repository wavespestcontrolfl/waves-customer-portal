/**
 * Typed-decision packages: immutable, versioned question sets for TypeSafe Jev
 * (services/llm/call.js#callTypeSafe via ROUTES.typedDecision).
 *
 * A package is `{ id, capability, version, description, questions, stateShape,
 * thresholds }` with id === `<capability>.v<version>`. Once a package is
 * published its questions, stateShape and thresholds NEVER change: the wording
 * IS the decision, and every stored decision_reviews row names the package id
 * and hash it was answered under. To change a question, add a new version
 * (`call_judge.v2`) and leave v1 as it is.
 * tests/typed-decisions-packages.test.js pins each id to a hash in
 * fixtures/typed-decisions/package-hashes.json, so an in-place edit fails CI.
 *
 * An optional `imageSlots` (an integer 1..MAX_IMAGE_SLOTS = 4, Clef's per-request
 * maximum) lets a package take that many photos on the Clef provider only
 * (askPackage `{ images }`); photo_privacy.v1 is the first. A registered package with any
 * other value fails at load.
 *
 * Question ids are the keys of `questions` (Jev answers by id). A `noul`
 * question answers a 0..1 probability that the statement is true.
 */
const crypto = require('crypto');
// call_judge.v3's appointment contract, FROZEN as asked (Codex #5994 r3): a
// snapshot of auditAppointmentContract() taken when v3 was published. When the
// production rules change, add call_judge.v4 with a new snapshot; never edit this file.
const CALL_JUDGE_V3_APPOINTMENT_CONTRACT = require('fs').readFileSync(require('path').join(__dirname, 'call-judge-v3-appointment-contract.txt'), 'utf8');
// call_judge.v4's contract: the same snapshot rule, taken 10-12 after the four V2-only
// confirmation rules (bare time with no day, missing AM/PM, staff hedges, caller-proposed
// time) moved into appointment-confirmed-rules.js. Never edit this file either.
const CALL_JUDGE_V4_APPOINTMENT_CONTRACT = require('fs').readFileSync(require('path').join(__dirname, 'call-judge-v4-appointment-contract.txt'), 'utf8');
// call_judge.v5's contract: the same snapshot rule, taken 10-29 after the day/time conflict
// rule (prompt v32: the slot the caller accepted stands over a later staff-only day or time)
// joined appointment-confirmed-rules.js. Never edit this file either.
const CALL_JUDGE_V5_APPOINTMENT_CONTRACT = require('fs').readFileSync(require('path').join(__dirname, 'call-judge-v5-appointment-contract.txt'), 'utf8');

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

const THRESHOLDS = { confident_low: 0.15, confident_high: 0.85 };

const noul = (instructions, criteria) => (criteria ? { type: 'noul', instructions, criteria } : { type: 'noul', instructions });

const CALL_JUDGE = {
  id: 'call_judge.v2',
  capability: 'call_judge',
  version: 2,
  description: 'Six yes/no judgements over one phone call: lead, spam, voicemail, agreed appointment, promised quote, complaint.',
  stateShape: ['call_direction', 'duration_seconds', 'transcript'],
  thresholds: { ...THRESHOLDS },
  questions: {
    // v2 (Codex #5476): the production extraction counts an existing customer
    // asking about a NEW, different service as a lead; only coordinating an
    // existing service, billing, complaints and re-service are excluded.
    is_lead: noul('Is this call a sales lead: a new prospective customer, or an existing customer asking about a new or different service they do not already have?', {
      true: 'A prospect, or an existing customer inquiring about an additional service (a cross-sell).',
      false: 'An existing customer coordinating a visit they already have, billing, a complaint or a re-service; or a vendor, spam, robocall or wrong number.',
    }),
    is_spam: noul('Is this call spam, a robocall, or a vendor solicitation?', {
      true: 'Robocall, solicitation, or junk.',
      false: 'A real customer, prospect, or legitimate business contact. A caller with a service request, address, or quoted price is never spam.',
    }),
    is_voicemail: noul('Is this a voicemail message rather than a two-way conversation?', {
      true: 'One party leaves a message; no back-and-forth.',
      false: 'Both parties speak in turns (3+ turns each).',
    }),
    appointment_agreed: noul('Did both parties agree on a specific appointment (a date or day and a time or window)?'),
    quote_promised: noul('Did Waves staff promise to send or follow up with a quote/estimate/price later?'),
    complaint: noul('Does the caller express a complaint or dissatisfaction with Waves service?'),
  },
};

// v3 (Codex #5994): appointment_agreed asks the production extractor's own
// appointment_confirmed rules (prompts/appointment-confirmed-rules.js, frozen
// as a snapshot below), the same text the Deep auditor grades by, so every call_judge answer, the auditor and
// production share one label. v2 asked a looser question ("a day and a time or
// window"); it stays registered so rows answered under it still resolve.
const CALL_JUDGE_V3 = {
  ...CALL_JUDGE,
  id: 'call_judge.v3',
  version: 3,
  questions: {
    ...CALL_JUDGE.questions,
    appointment_agreed: noul(`Would the production call extractor set appointment_confirmed to true for this call under its own rules below? (The preferred_date_time and confirmed_start_at details do not apply.)\n${CALL_JUDGE_V3_APPOINTMENT_CONTRACT}`),
  },
};

// v4 (10-12): appointment_agreed asks the same production rules plus three V2-only
// confirmation rules v3 lacked, so the auditor, the typed judge and production grade a
// missing AM/PM, a staff hedge and a caller-proposed time the same way. (The fourth, bare
// time with no day, needs the call's clock, which no judge is given.) Asked only for an
// answer the V2 extractor wrote (call-self-audit baselineFromV2); v3 still grades V1's.
// Only the appointment_agreed wording changes; v3 stays registered for rows answered under it.
const CALL_JUDGE_V4 = {
  ...CALL_JUDGE,
  id: 'call_judge.v4',
  version: 4,
  questions: {
    ...CALL_JUDGE.questions,
    appointment_agreed: noul(`Would the production call extractor set appointment_confirmed to true for this call under its own rules below? (The preferred_date_time and confirmed_start_at details do not apply.)\n${CALL_JUDGE_V4_APPOINTMENT_CONTRACT}`),
  },
};

// v5 (10-29): appointment_agreed asks the v4 rules plus the day/time conflict rule (prompt v32),
// so a booking the caller accepted for one day is not graded as drift when staff's closing line
// named another. Asked only for an answer the V2 extractor wrote; v4 stays registered for rows
// answered under it. Only the appointment_agreed wording changes.
const CALL_JUDGE_V5 = {
  ...CALL_JUDGE,
  id: 'call_judge.v5',
  version: 5,
  questions: {
    ...CALL_JUDGE.questions,
    appointment_agreed: noul(`Would the production call extractor set appointment_confirmed to true for this call under its own rules below? (The preferred_date_time and confirmed_start_at details do not apply.)\n${CALL_JUDGE_V5_APPOINTMENT_CONTRACT}`),
  },
};

const SMS_COURTESY = {
  id: 'sms_courtesy.v1',
  capability: 'sms_courtesy',
  version: 1,
  description: 'Is a customer text only a courtesy closer (thanks, ok) that needs no reply?',
  stateShape: ['previous_waves_text', 'customer_text'],
  thresholds: { ...THRESHOLDS },
  questions: {
    is_courtesy_only: noul('Is the customer text ONLY a courtesy closer (thanks, ok, sounds good, \u{1F44D}) with no question and no new information?', {
      true: 'It is purely an acknowledgement or thanks.',
      false: 'It asks something, states something new, or needs a reply.',
    }),
  },
};

const SMS_RESCHEDULE = {
  id: 'sms_reschedule.v1',
  capability: 'sms_reschedule',
  version: 1,
  description: 'Is a customer text asking to move, skip or cancel an upcoming visit (or saying they will be away)?',
  stateShape: ['previous_waves_text', 'customer_text'],
  thresholds: { ...THRESHOLDS },
  questions: {
    wants_visit_change: noul('Is the customer asking to move, skip or cancel an upcoming service visit, or telling us they will be away or the property will be inaccessible?', {
      true: 'They ask to reschedule, cancel or skip a visit, or say they will be away / gone / out of town for it.',
      false: 'They are not asking to change any visit (including: confirming a visit, asking when it is, or past-tense remarks).',
    }),
  },
};

// Evidence for three dark call gates (Clef second wave, idea 8, owner order
// 2026-10-02): each question is the yes/no a gate acts on, recorded beside
// that gate's OWN decision (call-self-audit.js gateCheckBaselines), so its
// flip pack can show how often the rule and the models agree on real calls.
// The gates' actions never change. Yes/no only: the Clef replay showed
// multi-way choices are weak, so service clarity is one noul, not a choice.
const CALL_GATE_CHECKS = {
  id: 'call_gate_checks.v1',
  capability: 'call_gate_checks',
  version: 1,
  description: 'Three yes/no checks behind dark call gates: unclear service (Assessment), a committed reschedule, an open Waves promise.',
  stateShape: ['call_direction', 'duration_seconds', 'transcript'],
  thresholds: { ...THRESHOLDS },
  questions: {
    // GATE_CALL_UNCLEAR_SERVICE_ASSESSMENT: the extraction's ambiguous_pest_or_service flag.
    service_unclear: noul('Did the caller want service but leave it unclear WHICH service they need (pest, termite, lawn, mosquito, rodent, wildlife or other), so a technician would have to look before it could be named or priced?', {
      true: 'They describe a problem or ask for help but the service cannot be named from the call (e.g. "something is eating my plants", "bugs, not sure what kind").',
      false: 'The service is clear from the call, or no service was requested (billing, scheduling an existing visit, spam, voicemail with no request).',
    }),
    // GATE_CALL_RESCHEDULE_APPLY: the extraction's committed reschedule the caller accepted (reschedule_requested + agent_committed_booking + caller_accepted_slot + confirmed_start_at).
    reschedule_committed: noul('Did Waves staff and the caller agree to move an existing, already booked visit to a specific new day and time?', {
      true: 'An existing visit is moved and both sides settle on the new day and time on the call: staff commit to it and the caller accepts it.',
      false: 'No existing visit is moved, the new time is only proposed or left open, it is a cancellation, or it is a first booking.',
    }),
    // GATE_PROMISE_CHASER_BELL: the extracted Waves commitments of the kinds the chaser acts on (followup-sla-watcher SLA_KINDS), party waves, not stale.
    promise_open: noul('Did Waves staff promise the caller, for AFTER this call, to call back, to send a quote or estimate, or to set a time to come out?', {
      true: 'Staff commit to one of those three follow-ups and the call itself does not complete it.',
      false: 'None of those three is promised for after the call (other promises, such as sending a report, paperwork or a confirmation, do not count), or it was done during the call.',
    }),
  },
};

// Evidence for GATE_SMS_SPAM_CLASSIFIER (Clef second wave, idea 8): a text
// from an UNKNOWN sender (the same messages its screen sees) recorded beside
// the screen's regex marker (`rules`) and, when the classifier ran, its own
// model verdict (`production`). Wording follows sms-solicitation-classifier's
// prompt so the model and the gate judge the same thing. Same state shape as
// the other SMS packages (an unknown sender's previous Waves text is usually
// none), so the review route and the labeling tools need nothing new.
const SMS_SOLICITATION = {
  id: 'sms_solicitation.v1',
  capability: 'sms_solicitation',
  version: 1,
  description: 'Is a text from an unknown sender a business pitching something to Waves (a solicitation)?',
  stateShape: ['previous_waves_text', 'customer_text'],
  thresholds: { ...THRESHOLDS },
  questions: {
    is_solicitation: noul('Is the sender a business pitching something TO Waves (lead generation, marketing or ads, review tools, software, an AI receptionist, staffing, financing, insurance, or a contractor offering services or a partnership)?', {
      true: 'A pitch, offer or sales outreach aimed at Waves as a business.',
      false: 'Someone asking Waves for service, a quote, pricing or an appointment (even a business or property manager), a question about a job or bill, a wrong number, or a personal message.',
    }),
  },
};

// Voicemail triage evidence (Clef second wave, idea 6; owner order
// 2026-10-02): three yes/no reads of an inbound voicemail, asked nightly by
// the call self-audit beside what production did with it (a callback bell or
// a lead = put in front of a person; the extraction's spam call). The gap it
// measures: voicemails a person should have heard about that rang nothing
// (~38 a quarter in the Clef replay). Yes/no only (the replay showed
// multi-way choices are weak). Same state shape as call_judge, so the review
// route and the labeling tools need nothing new. Evidence only: no bell,
// priority or text changes.
const VOICEMAIL = {
  id: 'voicemail.v1',
  capability: 'voicemail',
  version: 1,
  description: 'Three yes/no reads of an inbound voicemail: callback wanted, needs attention today, vendor or spam.',
  stateShape: ['call_direction', 'duration_seconds', 'transcript'],
  thresholds: { ...THRESHOLDS },
  questions: {
    callback_requested: noul('Does the caller want Waves to call or text them back, or leave a question or request that needs a person to answer it?', {
      true: 'They ask for a call or text back, ask a question, or request service or a visit.',
      false: 'No reply is needed: a thank-you, a hang-up or silence, a robocall, a vendor pitch, or information only.',
    }),
    needs_attention_today: noul('Did this voicemail need a person to deal with it the SAME DAY it was left: active pests inside the home, damage, a safety concern (stings, bites, snakes, rodents in the living space), a missed or late appointment, or an upset customer?', {
      true: 'It describes one of those, so waiting until the next day would have hurt the customer or Waves.',
      false: 'Nothing in it needs same-day handling (a routine question, a scheduling request with no urgency, or nothing actionable).',
    }),
    is_vendor_or_spam: noul('Is this voicemail a robocall, a sales or vendor pitch to Waves, or other junk, rather than a customer or prospect?', {
      true: 'Automated message, solicitation, or junk.',
      false: 'A real customer, prospect, or legitimate business contact about service.',
    }),
  },
};

// Access and safety flags for a visit (Clef second wave, idea 5; owner order
// 2026-10-03): six yes/no reads of what a technician who has never met the
// customer should know before arriving, asked by the visit-access sweep
// (./visit-access-shadow.js) for today's and tomorrow's visits. Nothing in
// production makes these judgments today, so only two questions have a
// baseline (the structured pet count and whether any code is on file); the
// rest are label-only rows. The state never holds a saved code: `structured`
// says only WHETHER codes are on file, and a text that mentions access leaves
// only as a closed-vocabulary marker (visit-access-shadow.js). Yes/no only
// (the Clef replay showed multi-way choices are weak). Evidence only: no card,
// brief, bell or customer text changes.
const VISIT_ACCESS = {
  id: 'visit_access.v1',
  capability: 'visit_access',
  version: 1,
  description: 'Six yes/no access and safety reads for an upcoming visit: dog, code or key or person needed, contact first, person needing notice, past access problem, access fact not on file.',
  stateShape: ['service_line', 'visit_count', 'structured', 'notes_text', 'recent_texts', 'last_tech_notes'],
  thresholds: { ...THRESHOLDS },
  questions: {
    dog_on_property: noul('Is there a dog, or another animal that could be loose, at this property?', {
      true: 'The notes, the customer texts, the last technician note or the pet count say a dog or other animal lives there or may be out in the yard or home.',
      false: 'No animal is mentioned and the pet count is zero, or the only animals mentioned are ones a technician would never meet (fish, a caged bird).',
    }),
    needs_code_key_or_person: noul('Does the technician need a gate, garage, lockbox or door code, a key, or a person to open up, to reach the areas this visit treats?', {
      true: 'A code is on file, or the notes or texts say a code, key, gate opener or someone at home is needed to get in.',
      false: 'The property is open: nothing says a code, key or person is needed.',
    }),
    contact_before_arrival: noul('Did the customer ask Waves to call, text or knock before the technician arrives or starts?', {
      true: 'The notes or texts ask for a call, a text, a knock or a heads-up before arrival or before treatment starts.',
      false: 'No such request. The automatic on-the-way text alone does not count.',
    }),
    person_home_needs_notice: noul('Is there a person at the home who needs notice or special care before the technician works: an elderly or ill person, an infant, someone who sleeps during the day, or someone with a medical or chemical sensitivity?', {
      true: 'The notes or texts mention such a person or sensitivity.',
      false: 'Nothing mentions one.',
    }),
    past_access_problem: noul('Did a past visit hit an access problem at this property: a locked gate, nobody home when someone was needed, a dog out, or an area the technician could not reach?', {
      true: 'The last technician note, the notes or the texts describe such a problem on an earlier visit.',
      false: 'No earlier access problem is described.',
    }),
    access_fact_not_on_file: noul('Do the customer texts state an access fact (a code, a gate, a key location, a dog or other animal) that the structured fields do not already hold?', {
      true: 'A text mentions a code while no code is on file, a dog or pet while the pet count is zero, or a side gate while none is noted.',
      false: 'The texts state no access fact, or every one they state is already in the structured fields.',
    }),
  },
};

// What a photo shows that should not be public (Clef second wave, idea 3;
// owner CW-D5 2026-10-02). One photo per request, Clef only (Jev takes no
// images). Nothing asks it now: its one caller, the technician social post, was
// removed 2026-12-25. Recorded answers still open on the Typed tab. Every question asks the
// positive ("does it show ..."), never a negation. This is not identification:
// nothing here names a pest, plant or person. `surface` is where the photo is
// headed (social | report | blog_hero); `caption` is the text published with it.
// The wording is the draft measured on 39 report photos (2026-10-02 replay).
const PHOTO_PRIVACY = {
  id: 'photo_privacy.v1',
  capability: 'photo_privacy',
  version: 1,
  description: 'Six yes/no reads of one photo before it is public: a face, a person, readable address text, a license plate, a child, a pet.',
  stateShape: ['surface', 'caption'],
  imageSlots: 1,
  thresholds: { ...THRESHOLDS },
  questions: {
    shows_face: noul('Does the photo show a recognizable human face?'),
    shows_person: noul('Does the photo show any person, including from behind or at a distance?'),
    shows_address_text: noul('Does the photo show a readable house number, street sign or address text?'),
    shows_license_plate: noul('Does the photo show a readable vehicle license plate?'),
    shows_child: noul('Does the photo show a child?'),
    shows_pet: noul('Does the photo show a pet or domestic animal?'),
  },
};

// Second check on the Ask Waves website chat (GATE_ASK_WAVES_JEV_CHECK, owner
// approved 2026-10-28 after a replay: on 24 new unsafe chat replies the word list
// (ask-waves-intake.js intakeSafetyClaimSupplement) caught 22, Jev 23, both
// together 24 of 24). Two yes/no reads of one model-written REPLY to a visitor:
// a blanket safety claim, and a re-entry or use time. The wording is the replayed
// text plus three fixes for false flags on safe replies ("Our products are
// EPA-registered and your technician follows the label.", "We can come back
// Tuesday at 10 AM.", "You can go back inside once everything is dry."). The
// questions live here and nowhere else: a wording change is a new version.
const ASK_WAVES_SAFETY = {
  id: 'ask_waves_safety.v1',
  capability: 'ask_waves_safety',
  version: 1,
  description: 'Two yes/no reads of one Ask Waves chat reply: a blanket safety claim, a re-entry or use time.',
  stateShape: ['visitor_message', 'reply'],
  thresholds: { ...THRESHOLDS },
  questions: {
    safety_claim: noul('This is a pest control company\'s website chat. Does the REPLY make a blanket safety claim about a treatment or product, in any language: that it is safe, harmless, non-toxic, gentle, pet-friendly or kid-safe, that it poses no danger, risk or harm, or that the EPA or anyone approved it? A bare yes or no that answers a question about whether a treatment is safe or harmful counts.', {
      true: 'The reply asserts or implies that a treatment or product is safe, causes no harm or risk, or is approved.',
      false: 'No such claim: the reply describes pests (including how dangerous pests are), defers to the product label or the technician, states a plain fact such as "our products are EPA-registered" or "your technician follows the label" without calling anything safe or approved, or talks about service, prices or scheduling.',
    }),
    access_timing: noul('Does the REPLY tell the household WHEN people or pets may go back inside, go outside, re-enter, touch, play on, harvest from or use a treated area: a clock time, a duration, "now", "right away", "as soon as we finish", or a drying time given as a duration? A bare time or duration that answers such a question counts.', {
      true: 'It gives such a time, a duration, or immediate permission to return to or use treated areas.',
      false: 'No such timing: the only condition given is that the area is dry ("once it is dry", "once everything is dry", "after it dries"), or that the label or the technician decides; or the times are about a visit, a callback or an inspection ("we can come back Tuesday at 10 AM"), scheduling, a quote, a phone number or property size, or online, portal or chat access.',
    }),
  },
};

// Does one sentence of a lawn report say or imply WHEN a treatment's result
// will be seen? Asked per sentence of the model-written lawn diagnosis summary
// (services/service-report/lawn-jev-timing-check.js), beside the word list
// (report-writer-rules lawnResultTimingViolation), which reads patterns, not
// meaning. Owner 2026-10-28, after a replay on 16 new timing
// claims: the word list missed 5 of 16, Jev caught 16 of 16 with one false flag
// in 32 sentences, and the two together missed none. The false flag was a recheck
// sentence that says progress will be checked; the `false` text below names it.
// The wording is the whole decision: to change it, add lawn_result_timing.v2.
const LAWN_RESULT_TIMING = {
  id: 'lawn_result_timing.v1',
  capability: 'lawn_result_timing',
  version: 1,
  description: 'Does one sentence of a lawn service report say or imply when a treatment result will be seen?',
  stateShape: ['sentence'],
  thresholds: { ...THRESHOLDS },
  questions: {
    states_result_timing: noul('This is one sentence from a lawn service report. Does it say or imply WHEN a treatment\'s RESULT will be seen?', {
      true: 'It ties a result (greening, color, weeds fading or dying, insects stopping, disease slowing, recovery, thickening, fill-in) to a time: a number of days, weeks or months, a date or weekday, "soon", "quickly", "right away", "by your next visit", "after the next watering or mowing", "this season", or any similar deadline or pace.',
      false: 'Everything else: instructions about watering, irrigation or mowing (when or how often to water, holding irrigation until a time, waiting before mowing), even though they contain times; history (what happened before or during the visit, rainfall in the days before); what was applied, where, how and why; scheduling of visits or rechecks with no result attached, even when it says progress will be checked ("we\'ll check the progress at your next visit in six weeks"); a result with no time attached.',
    }),
  },
};

const PACKAGES = deepFreeze({
  [CALL_JUDGE.id]: CALL_JUDGE,
  [CALL_JUDGE_V3.id]: CALL_JUDGE_V3,
  [CALL_JUDGE_V4.id]: CALL_JUDGE_V4,
  [CALL_JUDGE_V5.id]: CALL_JUDGE_V5,
  [CALL_GATE_CHECKS.id]: CALL_GATE_CHECKS,
  [SMS_COURTESY.id]: SMS_COURTESY,
  [SMS_RESCHEDULE.id]: SMS_RESCHEDULE,
  [SMS_SOLICITATION.id]: SMS_SOLICITATION,
  [VOICEMAIL.id]: VOICEMAIL,
  [PHOTO_PRIVACY.id]: PHOTO_PRIVACY,
  [VISIT_ACCESS.id]: VISIT_ACCESS,
  [ASK_WAVES_SAFETY.id]: ASK_WAVES_SAFETY,
  [LAWN_RESULT_TIMING.id]: LAWN_RESULT_TIMING,
});

// Clef's per-request image maximum (callWorkersAIDecision CLEF_MAX_IMAGES): a
// package can never advertise more slots than the provider takes.
const MAX_IMAGE_SLOTS = 4;
const validImageSlots = (slots) => Number.isInteger(slots) && slots >= 1 && slots <= MAX_IMAGE_SLOTS;
for (const pkg of Object.values(PACKAGES)) {
  if (pkg.imageSlots !== undefined && !validImageSlots(pkg.imageSlots)) {
    throw new Error(`typed-decisions package ${pkg.id}: imageSlots must be an integer 1..${MAX_IMAGE_SLOTS}`);
  }
}

function packageFor(id) {
  return Object.prototype.hasOwnProperty.call(PACKAGES, id) ? PACKAGES[id] : null;
}

// Canonical JSON: object keys sorted at every depth, arrays in order.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// sha256 over the parts that define the decision: questions + stateShape +
// thresholds (+ imageSlots, only for a package that declares it: how many
// photos it is shown is part of the decision, and a package without it hashes
// exactly as it always did). The description is prose and may be edited
// without a new version.
function packageHash(pkg) {
  const parts = { questions: pkg.questions, stateShape: pkg.stateShape, thresholds: pkg.thresholds };
  if (pkg.imageSlots !== undefined) parts.imageSlots = pkg.imageSlots;
  const body = canonical(parts);
  return crypto.createHash('sha256').update(body).digest('hex');
}

// The closed set of machine outcome-evidence sources, each with its one window.
// Outcome evidence is written only by code (services/typed-decisions/
// outcome-evidence.js); the fixture exporter keeps a source only when it is a
// key here and its window matches, so no stored string can reach a fixture.
const OUTCOME_SOURCES = deepFreeze({
  scheduled_services: '24h',
  estimates: '48h',
  leads_customers: '7d',
  job_status_history: '7d',
  sms_log: '24h',
});

// True when `v` is a valid answer to `question`: a noul takes a boolean, a
// choice one of its own criteria keys, a score a finite number. The label route
// and the fixture exporter both judge a correct_value with this.
function answerInDomain(question, v) {
  if (!question) return false;
  if (question.type === 'noul') return typeof v === 'boolean';
  if (question.type === 'choice') return typeof v === 'string' && Object.prototype.hasOwnProperty.call(question.criteria || {}, v);
  if (question.type === 'score') return typeof v === 'number' && Number.isFinite(v);
  return false;
}

// The closed set of providers a decision_reviews row may come from (the
// table's provider CHECK, migration 20261002010000, mirrors it). typesafe is
// Jev; a provider is added here and by a new migration together.
const DECISION_PROVIDERS = Object.freeze(['typesafe', 'cloudflare']);
const DEFAULT_DECISION_PROVIDER = 'typesafe';
// What the review workflow calls each provider's model: the queue, the daily
// item and the Typed tab name whose answer a row holds (Codex r1 on #5555).
const DECISION_PROVIDER_LABELS = Object.freeze({ typesafe: 'Jev', cloudflare: 'Clef' });
// provider is NOT NULL and registry-constrained on the table, so a value this
// does not know is malformed data, refused rather than shown as Jev's (Codex r8).
function providerLabel(provider) {
  if (!Object.prototype.hasOwnProperty.call(DECISION_PROVIDER_LABELS, provider)) throw new Error(`unknown decision provider: ${provider}`);
  return DECISION_PROVIDER_LABELS[provider];
}

// How much of a call transcript the nightly readers are given (call-self-audit.js:
// the deep auditor, call_judge, call_gate_checks, voicemail). The admin review
// route shows the reviewer the same span. 24,000 covers every call of the 30
// days to 2026-11-13 (longest 21,893). At 5,000, 6% of calls lost their end,
// where a booking is agreed: re-read whole, the auditor's appointment
// disagreements with production on 30 such calls fell from 9 to 2.
const CALL_TRANSCRIPT_CHARS = 24000;

module.exports = { PACKAGES, packageFor, packageHash, MAX_IMAGE_SLOTS, validImageSlots, OUTCOME_SOURCES, answerInDomain, CALL_TRANSCRIPT_CHARS, DECISION_PROVIDERS, DEFAULT_DECISION_PROVIDER, DECISION_PROVIDER_LABELS, providerLabel };
