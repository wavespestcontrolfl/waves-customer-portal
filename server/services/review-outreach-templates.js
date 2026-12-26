/**
 * Review Outreach template registry (server-authoritative).
 *
 * These are the bodies the admin "Review Outreach" composer offers and the
 * multi-touch cadence sends. They live here, on the server, so the template the
 * operator selects/edits is the template that actually goes out — previously the
 * client held them and the server ignored them, always sending a single
 * canonical message (audit finding O2).
 *
 * Placeholders ({first}, {tech}, {sender}, {service_type}, {review_url}, ...)
 * are substituted by renderOutreachBody. {review_url} always resolves to a
 * tokenized portal link (never a bare Google URL): behind
 * GATE_REVIEW_DIRECT_LINK it is the tracked /api/rate/<token>/go redirect
 * straight to the Google review form; gate off, the legacy /rate/<token>
 * NPS page.
 *
 * SEGMENT CONTRACT (owner spec 2026-08-06): every ask template must render
 * to ONE GSM-7 segment (≤160 chars) with a 12-character first name and the
 * ~43-char shortened link — asks were costing 2 segments each. Plain ASCII
 * punctuation only (hyphens, straight quotes): smart punctuation would flip
 * the message to UCS-2 and halve the per-segment budget (the send path
 * normalizes as a backstop, but the copy here is what gets counted in
 * tests). Enforced by review-outreach-templates.test.js.
 *
 * The mirror in client/src/pages/admin/ReviewVelocityEngine.jsx (TEMPLATES) is
 * presentation-only; this module is the single source of truth for the body
 * that sends.
 */

// {sender} when no technician resolves: the company speaks ("Hi Sam! It's
// Waves. If we earned it…"), never a person's name and never the full
// "Waves Pest Control" (owner rulings 2026-09-28). "It's Waves" is a whole
// sentence, so it only fits where {sender} stands alone as one ("Hi Sam!
// {sender}. If…"); an operator-edited body that uses {sender} inside a
// sentence ("this is {sender}.", "{sender} here.") gets the bare name.
const SENDER_FALLBACK = "It's Waves";
const SENDER_FALLBACK_IN_SENTENCE = 'Waves';
// Stands alone = the start, . ! ? or a new line before it and . ! ?, a new
// line or the end after it, with any spaces or tabs in between.
const SENTENCE_START_RE = /(?:^|[.!?]|\n)[ \t]*$/;
const SENTENCE_END_RE = /^[ \t]*(?:[.!?]|\n|$)/;

const OUTREACH_TEMPLATES = [
  {
    // The cadence's Day-0 ask (owner decision 2026-09-07; wording updated
    // 2026-12-01 to drop "Google review" and avoid canned "helps/a lot" copy):
    // composed from verified fields — the recipient's first name, the
    // technician on the completed service ({sender} = "<tech> with Waves", or
    // SENDER_FALLBACK "It's Waves" when no tech resolves), and the tokenized
    // link. Day-agnostic on purpose: the smart send window and quiet hours can
    // carry the ask past midnight. sendOutreachTouch routes every cadence
    // step-0 SMS ask here (never the LLM drafter) when tech-voice is off.
    id: 'day0_ask',
    name: 'Day-0 Ask',
    sentiment: 'happy',
    body: "Hi {first}! {sender}. Mind dropping a quick review? {review_url}",
  },
  {
    id: 'friendly_ask',
    name: 'Friendly Ask',
    sentiment: 'happy',
    body: "Hey {first}, it's Waves. Got a sec to share how it went?\n\n{review_url}",
  },
  {
    id: 'soft_reminder',
    name: 'Soft Reminder',
    sentiment: 'happy',
    body: "Hi {first}! Quick nudge from Waves - mind sharing your take when you get a sec?\n\n{review_url}",
  },
  {
    id: 'final_nudge',
    name: 'Final Nudge (email)',
    sentiment: 'happy',
    body: "Hey {first} - last one from us, promise! Mind sharing how we did?\n\n{review_url}",
  },
  {
    id: 'post_service_hot',
    name: 'Post-Service Hot (2hr)',
    sentiment: 'happy',
    body: "Hey {first}! {tech} with Waves, just wrapped up at your place. Drop a few words here:\n\n{review_url}",
  },
  {
    id: 'service_specific_pest',
    name: 'Service-Specific: Pest Control',
    sentiment: 'happy',
    body: "Hi {first}! Hope the bugs are staying away after your Waves visit. Share how we did:\n\n{review_url}",
  },
  {
    id: 'service_specific_lawn',
    name: 'Service-Specific: Lawn Care',
    sentiment: 'happy',
    body: "Hey {first}, it's Waves. Hope the yard is looking sharp. Tell folks how it went:\n\n{review_url}",
  },
  {
    id: 'resolution_check',
    name: 'Issue Resolution Check',
    sentiment: 'issue',
    // No review link — this is a private check-in, not an ask.
    body: "Hi {first}, it's Waves. Just making sure everything has been taken care of - if there is anything else we can do, reply here anytime.",
  },
  {
    id: 'satisfaction_confirm',
    name: 'Satisfaction Confirm',
    sentiment: 'issue',
    body: "Hey {first} - Waves checking in one more time. Is everything resolved to your satisfaction? Let us know!",
  },
  {
    id: 'recovery_review',
    name: 'Recovery → Review',
    sentiment: 'issue',
    body: "Hi {first}! Glad we got it sorted. Mind sharing your experience here?\n\n{review_url}\n\nThank you!",
  },
  {
    id: 'winback_checkin',
    name: 'Win-Back Check-In',
    sentiment: 'neutral',
    body: "Hey {first}! It has been a while since your last Waves service - hope all is well. Need anything, just reply!",
  },
  {
    id: 'winback_ask',
    name: 'Win-Back Review Ask',
    sentiment: 'neutral',
    body: "Hi {first}! We never got to ask - mind dropping a quick review of your Waves visit?\n\n{review_url}",
  },
  {
    id: 'qr_followup',
    name: 'QR Code Follow-Up',
    sentiment: 'happy',
    body: "Hey {first}, it's Waves - great seeing you today. Here's that link to share your take:\n\n{review_url}",
  },
  {
    id: 'first_treatment_ask',
    name: 'Multi-Treatment: First Visit',
    sentiment: 'happy',
    // Sent after the FIRST visit of a multi-treatment series (roach clean-out,
    // bed bug, or any visit with a booked follow-up child) — the full cadence
    // waits for the FINAL visit. No "today": the smart send window can defer
    // past midnight. Cap/cooldown-exempt (CAP_EXEMPT_TEMPLATE_KEYS) so the
    // owner-spec'd 1-after-first + 3-after-final flow fits inside one series.
    body: "Hi {first}! {tech} with Waves. First visit done - see you at the follow-up. Drop a note here:\n\n{review_url}",
  },
  // Results-first no-link check-ins (owner 2026-12-18, GATE_REVIEW_CHECKIN_ONETIME
  // & GATE_REVIEW_CHECKIN_RECURRING_PEST). All ask BOTH sides ("all quiet or still
  // seeing activity"), fit 1 GSM-7 segment with a 12-char name, and carry no review link.
  {
    id: 'checkin_bee_wasp',
    name: 'Results Check-In: Bee / Wasp',
    sentiment: 'neutral',
    body: 'Hi {first}, checking in from Waves after your nest removal. All quiet now, or still seeing any activity? Just reply here and let us know.',
  },
  {
    id: 'checkin_onetime_pest',
    name: 'Results Check-In: One-Time Pest',
    sentiment: 'neutral',
    body: 'Hi {first}, checking in from Waves after your pest treatment. Are things looking clear, or still seeing any bugs? Just reply here.',
  },
  {
    id: 'checkin_rodent_final',
    name: 'Results Check-In: Rodent Final',
    sentiment: 'neutral',
    body: 'Hi {first}, checking in from Waves since we wrapped up trapping. Has everything stayed quiet, or any new signs? Just reply here.',
  },
  {
    id: 'checkin_onetime_general',
    name: 'Results Check-In: General Treatment',
    sentiment: 'neutral',
    body: 'Hi {first}, checking in from Waves after your treatment. Are things looking clear, or still seeing any activity? Just reply here.',
  },
  {
    id: 'checkin_recurring_pest_v1',
    name: 'Results Check-In: Recurring Pest Visit 1',
    sentiment: 'neutral',
    body: 'Hi {first}, checking in from Waves after your first pest visit. Are things looking clear, or still seeing any activity? Reply anytime.',
  },
];

const TEMPLATES_BY_ID = Object.fromEntries(OUTREACH_TEMPLATES.map((t) => [t.id, t]));

// Templates that carry NO review link — private check-ins (issue resolution /
// satisfaction confirm), not review asks. They must not count toward the review
// 3-cap / 30-day cooldown, and they must not trigger the legacy Day-3 follow-up.
const NO_LINK_TEMPLATE_KEYS = OUTREACH_TEMPLATES
  .filter((t) => !t.body.includes("{review_url}"))
  .map((t) => t.id);

const CHECKIN_TEMPLATE_KEYS = OUTREACH_TEMPLATES
  .filter((t) => t.id.startsWith('checkin_'))
  .map((t) => t.id);

function isCheckinTemplate(id) {
  return Boolean(id) && CHECKIN_TEMPLATE_KEYS.includes(id);
}

// True when a template (by id) is an actual review ask (contains a link). An
// unknown / null id is treated as an ask (the canonical post-service template).
function isAskTemplate(id) {
  if (!id) return true;
  const t = TEMPLATES_BY_ID[id];
  return t ? t.body.includes("{review_url}") : true;
}

function isEmailAskStep(step) {
  return String(step?.channel || "sms").toLowerCase() === "email" && isAskTemplate(step?.templateKey);
}

// SQL predicate (on review_requests.template_key): a touch is an "ask" — counts
// toward the cap/cooldown AND the outreach funnel — unless it used a no-link
// check-in template. null template_key = canonical ask. The keys are internal
// constants ([a-z_]), so the interpolation is injection-safe. Shared by the
// cap stats, the funnel, and the queued-ask reuse guard so they stay in lockstep.
const ASK_TOUCH_SQL =
  NO_LINK_TEMPLATE_KEYS.length > 0
    ? `(template_key IS NULL OR template_key NOT IN (${NO_LINK_TEMPLATE_KEYS.map((k) => `'${k}'`).join(",")}))`
    : "(1=1)";

// Touches EXEMPT from the 3-ask/180d cap and the 30-day cooldown: the no-link
// private check-ins, plus the multi-treatment FIRST-visit ask (owner spec
// 2026-08-05: one ask after the first treatment, the full cadence after the
// final one — counting the first ask would cooldown-block the final-visit
// cadence a week or two later and burn the cap to 4). The `_personalized`
// and `_tech_voice` variant keys must be listed too — sendOutreachTouch
// records drafted touches under those suffixes for funnel attribution.
// ASK_TOUCH_SQL (funnel + queued-ask supersede) intentionally still counts
// first_treatment_ask — it IS a review ask; it's only the cap that ignores it.
// The *_email variants cover the channel fallback: an email-only customer's
// first-treatment step resolves to email, and losing the exemption there
// would cooldown-block the final-visit cadence (codex #3235 r1 P1).
const CAP_EXEMPT_TEMPLATE_KEYS = [
  ...NO_LINK_TEMPLATE_KEYS,
  'first_treatment_ask',
  'first_treatment_ask_personalized',
  'first_treatment_ask_email',
  'first_treatment_ask_email_personalized',
  'first_treatment_ask_tech_voice',
];
const CAP_TOUCH_SQL = `(template_key IS NULL OR template_key NOT IN (${CAP_EXEMPT_TEMPLATE_KEYS.map((k) => `'${k}'`).join(",")}))`;

/**
 * Cadence plans (owner spec 2026-08-05, revising 2026-07-30; Day-6 email →
 * Day 7 under the 3-day rule of 2026-09-07 — 72 h after the Day-4 SMS on
 * an unshifted week). The 3-day rule is the ONLY spacing rule and it wins
 * over the spec's day windows: when the weekdays-only Day-4 SMS shifts
 * across a weekend (a Tue/Wed treatment → Monday), the email follows 72 h
 * after THAT send — Day 9 at the latest — rather than crowding the SMS.
 *   - ONE-TIME services (DEFAULT_SEQUENCE_PLAN): Day 0 SMS right after
 *     service → SMS 3-5 days after treatment (Day 4, weekdays only) → email
 *     ≥72 h after the SMS (Day 7 unshifted).
 *   - RECURRING plan customers: ONE ask per eligible visit (Day 0 SMS only) —
 *     the ongoing relationship spreads asks across visits instead of a
 *     3-touch burst that burns the 180d cap in one week.
 *   - MULTI-TREATMENT series (requires_follow_up catalog services): the
 *     FIRST visit sends one cap-exempt ask; the FINAL visit runs the full
 *     one-time cadence. Middle visits send nothing.
 * Day offsets are measured from the sequence start. Channel is the *intent*;
 * the sender downgrades/swaps based on what contact info + opt-ins the
 * customer actually has. `weekdaysOnly` steps that land on a Sat/Sun ET are
 * shifted to the next Monday morning by the sequence scheduler
 * (review-request.js).
 */
const DAY0_ASK_TEMPLATE_KEY = 'day0_ask';
// Step-0 SMS asks the controlled Day-0 body replaces: a key-less step and
// every link-bearing ask template — the new key, the pre-2026-09-07 plan key
// still persisted on in-flight sequences (plans are stored per row), and any
// other ask an admin's custom plan names at step 0 (codex #4139 r2: those
// would otherwise reach the LLM drafter). Only the multi-treatment
// first-visit ask keeps its own copy; no-link check-ins are not asks.
function isDay0ControlledAsk({ sequenceStep, channel, templateId }) {
  return sequenceStep === 0
    && (channel || 'sms') === 'sms'
    && (templateId == null || (templateId !== 'first_treatment_ask' && isAskTemplate(templateId)));
}

const DEFAULT_SEQUENCE_PLAN = [
  { day: 0, channel: 'sms', templateKey: DAY0_ASK_TEMPLATE_KEY },
  { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
];
const RECURRING_SEQUENCE_PLAN = [
  { day: 0, channel: 'sms', templateKey: DAY0_ASK_TEMPLATE_KEY },
];
const MULTI_TREATMENT_FIRST_PLAN = [
  { day: 0, channel: 'sms', templateKey: 'first_treatment_ask' },
];

function getOutreachTemplate(id) {
  return TEMPLATES_BY_ID[id] || null;
}

/**
 * Substitute placeholders in a template body. Always guarantees the review link
 * is present for ask-style templates: if the (possibly operator-edited) body
 * dropped the {review_url} token, the link is appended — except for the
 * issue/check-in templates that deliberately carry no link.
 *
 * @param {string} body        raw template body (with {placeholders})
 * @param {object} vars        { first, name, tech, sender, service_type, review_url, date }
 * @param {object} [opts]      { requireLink:boolean } force-append the link
 */
function renderOutreachBody(body, vars = {}, opts = {}) {
  const v = {
    first: vars.first || vars.name || 'there',
    name: vars.name || vars.first || 'there',
    // 9 chars: keeps every {tech} template inside one segment at its worst case
    tech: vars.tech || 'Your tech',
    // Sender identity from the record: the technician's first name when one
    // resolves, else the company — never a hardcoded person.
    sender: vars.sender || (vars.tech ? `${vars.tech} with Waves` : SENDER_FALLBACK),
    service_type: vars.service_type || 'service',
    review_url: vars.review_url || '',
    date: vars.date || '',
  };
  let out = String(body || '')
    .replace(/\{first\}/g, v.first)
    .replace(/\{name\}/g, v.name)
    .replace(/\{tech\}/g, v.tech)
    .replace(/\{service_type\}/g, v.service_type)
    .replace(/\{review_url\}/g, v.review_url)
    .replace(/\{date\}/g, v.date)
    // Last, so the sentence check reads the finished words around {sender}.
    .replace(/\{sender\}/g, (token, offset, text) => (
      v.sender === SENDER_FALLBACK
        && !(SENTENCE_START_RE.test(text.slice(0, offset)) && SENTENCE_END_RE.test(text.slice(offset + token.length)))
        ? SENDER_FALLBACK_IN_SENTENCE
        : v.sender));

  // Safety net: if a link is required but the body no longer contains it
  // (operator deleted the token while editing), append it so the ask is never
  // sent without a way to act on it.
  if (opts.requireLink && v.review_url && !out.includes(v.review_url)) {
    out = `${out.trim()}\n\n${v.review_url}`;
  }
  return out;
}

// The review_request_email intro when nothing was drafted. Here (not in
// review-request.js) so the tech-voice writer can show it as a prior touch.
const GENERIC_EMAIL_INTRO = "We're a small, family-owned pest and lawn company here in Southwest Florida, and word of mouth is how neighbors find us. Would you take 15 seconds to share a quick Google review of your recent service?";

module.exports = {
  GENERIC_EMAIL_INTRO,
  OUTREACH_TEMPLATES,
  TEMPLATES_BY_ID,
  DAY0_ASK_TEMPLATE_KEY,
  isDay0ControlledAsk,
  DEFAULT_SEQUENCE_PLAN,
  RECURRING_SEQUENCE_PLAN,
  MULTI_TREATMENT_FIRST_PLAN,
  NO_LINK_TEMPLATE_KEYS,
  CHECKIN_TEMPLATE_KEYS,
  isCheckinTemplate,
  CAP_EXEMPT_TEMPLATE_KEYS,
  ASK_TOUCH_SQL,
  CAP_TOUCH_SQL,
  isAskTemplate,
  isEmailAskStep,
  getOutreachTemplate,
  renderOutreachBody,
  SENDER_FALLBACK,
};
