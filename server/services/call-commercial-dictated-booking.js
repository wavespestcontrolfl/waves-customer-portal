/**
 * Commercial dictated booking — the SECOND path (beside, never a relaxation
 * of, hasAgentCommittedEvidence in call-triage-flags.js) that clears the
 * commercial_requires_quote hold.
 *
 * Owner ruling 2026-09-30 (call-booker gates review, item 8): a commercial
 * job that Waves staff dictate on the call — and the caller accepts —
 * auto-books instead of always going to the office. INBOUND calls only for now
 * (owner ruling, same day: outbound diarization has swapped Agent:/Caller:
 * labels, so it waits until staff identity on an outbound recording can be
 * established independently of the labels — the processor applies
 * !isOutboundCall at both call sites). This builds on the owner's 2026-09-24
 * rule ("staff booking a commercial job on the recording clears the quote
 * hold"), whose strict agent-commit check rejected nearly every real call.
 *
 * Safety (owner-approved, the grounding method of reschedules): BOTH the staff
 * commitment quote and the caller's acceptance quote must be found word for
 * word in a turn of the right speaker. call-reschedule-agreement.js
 * groundNewBookingAgreement does that with the reschedule module's own turn
 * parser, quote grounding, screens and slot-word checks (groundRescheduleAgreement
 * itself is unchanged); it fails closed on an unlabeled or one-speaker
 * transcript and when a quote appears only in the other speaker's turn. It
 * also covers the new-booking shapes a move never has: "Sure, that works."
 * as the caller's acceptance or as staff's reply to the caller's exact
 * proposal, and a final time turn that omits the day.
 *
 * On top of that grounding, this path adds what a NEW commercial booking needs:
 *   - a price agreed on the call, grounded in the transcript: the
 *     extraction's quoted_price_usd (the field booking consumes — an accepted
 *     price entry alone is not enough: it carries billing units the visit
 *     price cannot), the extraction's judgements that staff offered that amount
 *     as Waves' own quote, the caller accepted it and it was final (schema
 *     1.21.0), and pinned quotes for the offer and the acceptance that the code
 *     verifies (right speaker, offer states the amount, acceptance later). No
 *     price agreed → the job still goes to the office for a quote.
 *   - it books a NEW visit: an extraction that also names an existing
 *     appointment being moved is a reschedule, never a commercial booking.
 * canAutoRoute (call-triage-flags.js) applies the rest — a confirmed start on
 * the hour, GATE_CALL_AGENT_COMMIT_TRUSTED_LABELS — and the processor requires
 * GATE_CALL_AGENT_COMMIT_BOOKING (the kill switch of the commercial exception)
 * too; every other hold, address validation and capacity check stays exactly as
 * it was. Only commercial_requires_quote is cleared, and it rides in
 * failedOpenFlags so the office still gets the advisory card (book-and-flag).
 *
 * SECOND mode, no price (owner ruling 2026-10-06, GATE_CALL_COMMERCIAL_ASSESSMENT_BOOKING):
 * a commercial Waves Assessment that staff book on the call with NO price
 * discussed books at the catalog price, on outbound callback calls (lead_auto_bridge)
 * as well as inbound. It skips the price terms (there is no price to ground) and
 * keeps everything else: the same word-for-word grounding of the staff
 * commitment and the caller's acceptance (here also the shape where STAFF
 * proposes the slot, the caller says yes and staff commits), the confirmed
 * on-the-hour slot canAutoRoute checks, and the catalog check that EVERY service
 * view of the call resolves to the Waves Assessment row. Any price at all (an
 * extracted amount, a price judgement, or a "$"/"dollars" in the transcript)
 * sends the call to the priced path above, unchanged.
 * Outbound recordings need one more proof. Speaker labels are LLM-inferred and
 * have swapped on outbound calls, so a customer's own line could ground as a
 * staff commitment. Recordings are single-channel, so staff identity is anchored
 * on the words: an Agent-labeled turn says "this is <name> with|from|at Waves"
 * and no Caller-labeled turn does (outboundStaffIdentityProven); otherwise the
 * call holds ('outbound_staff_identity_unproven'). ONE predicate: canAutoRoute
 * reaches this function from the live lane, the shadow pass and the audit
 * reconstruction alike.
 *
 * Contract: commercialDictatedBookingGrounded({ v2, transcript, callStartedAt, quoteBookable,
 *   pricedPath = true, assessmentBooking = null })   // assessmentBooking: { bookable(v2), outbound }
 *   -> { ok, reason }
 */
'use strict';

const { groundNewBookingAgreement, groundingTools } = require('./call-reschedule-agreement');
const { resolveCallAgreedPrice, resolveCommercialRangeHighPrice } = require('../utils/call-agreed-price');
// The same validation appointment creation applies to the quoted total
// (resolveCallBookingPrice drops one outside its bounds and books at the
// catalog price or none): reuse it, never copy the bounds.
const { sanitizeQuotedCallPrice } = require('./call-booking-catalog');

const { parseTurns, turnsHolding, spokenFiguresIn, spokenNumbersIn } = groundingTools;

// Does a text state this amount, as digits ("$1,500", "150.00") or as spoken words
// ("a hundred forty nine dollars")? The ONLY number reading left in this file: it
// grounds the booked amount in the staff's own offer quote. It does NOT scan for
// other figures: whether a later correction or an added charge happened is the
// extraction's judgement (price_is_final), per the owner ruling of 2026-10-01.
function amountsIn(text) {
  const str = String(text || '');
  const digits = [...str.matchAll(/(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/g)]
    .map((m) => Number(`${m[1].replace(/,/g, '')}${m[2] ? `.${m[2]}` : ''}`));
  return [...digits, ...spokenFiguresIn(str)];
}
// Cents spoken after "dollars and": 0–99 as digits or words ("five", "fifteen",
// "ninety-nine"). spokenFiguresIn skips values below 20, so cents get their own reader.
const CENT_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const CENT_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function centsIn(phrase) {
  const p = String(phrase || '').trim().toLowerCase();
  if (/^\d{1,2}$/.test(p)) return Number(p);
  const words = p.split(/[\s-]+/).filter(Boolean);
  if (words.length === 1 && CENT_ONES.includes(words[0])) return CENT_ONES.indexOf(words[0]);
  const tens = CENT_TENS.indexOf(words[0]);
  if (tens < 2) return null;
  if (words.length === 1) return tens * 10;
  const ones = CENT_ONES.indexOf(words[1]);
  return words.length === 2 && ones >= 1 && ones <= 9 ? tens * 10 + ones : null;
}
// The amount written immediately before a position ("For twenty rooms it is 150" -> 150,
// "... one hundred fifty" -> 150): the digit group or the run of number words that ends the
// text, never an earlier figure in the sentence.
const NUMBER_WORD_RUN = /((?:\b(?:a|and|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b[\s-]*)+)$/i;
function amountEndingAt(prefix) {
  const digits = /(\d{1,3}(?:,\d{3})+|\d+)\s*$/.exec(prefix);
  if (digits) return Number(digits[1].replace(/,/g, ''));
  const words = NUMBER_WORD_RUN.exec(prefix);
  return words ? spokenFiguresIn(words[1]).at(-1) ?? null : null;
}
function statesAmount(text, amount) {
  const str = String(text || '');
  const amounts = amountsIn(str);
  // A dollars-and-cents compound ("one hundred fifty dollars and five cents", "150 dollars
  // and 50 cents") reads as two figures: the last figure before "dollars and" and the cents
  // after it become ONE amount (150.05), and neither part counts on its own. A compound
  // that cannot be read fails closed: the quote does not state the amount.
  for (const m of str.matchAll(/\bdollars?\s+and\s+([a-z0-9 -]+?)\s+cents?\b/gi)) {
    const dollars = amountEndingAt(str.slice(0, m.index));
    const cents = centsIn(m[1]);
    if (dollars == null || cents == null) return false;
    for (const part of [dollars, ...amountsIn(m[1])]) {
      const i = amounts.indexOf(part);
      if (i >= 0) amounts.splice(i, 1);
    }
    amounts.push(Math.round(dollars * 100 + cents) / 100);
  }
  return amounts.includes(amount);
}

// The agreed price is real. The extraction JUDGES the price language (schema 1.21.0:
// staff offered this amount as Waves' own quote, the caller accepted it, and it was
// FINAL: no later correction or added charge) and pins a quote for the offer and the
// acceptance; this code only verifies: every judgement is true (a missing one fails
// closed), each quote is word for word in a turn of its required speaker, the OFFER
// quote states the booked amount (quoted_price_usd), and the acceptance comes in a
// LATER turn than the offer.
function priceGrounded(v2, transcript, amount) {
  const svc = v2.service_request || {};
  if (svc.price_offered_by_staff !== true) return 'price_offer_unjudged';
  if (svc.price_accepted_by_caller !== true) return 'price_acceptance_unjudged';
  if (svc.price_is_final !== true) return 'price_not_final';
  const turns = parseTurns(transcript);
  if (!turns || new Set(turns.map((t) => t.agent)).size < 2) return 'price_ungrounded';
  const pinned = (path, speaker) => (Array.isArray(v2.evidence) ? v2.evidence : [])
    .filter((e) => e?.field_path === path && e.speaker === speaker && typeof e.quote === 'string')
    .flatMap((e) => turnsHolding(turns, e.quote, speaker).map((turn) => ({ turn, quote: e.quote })));
  // The quote AND its whole turn state the amount: a quote clipped inside the spoken
  // amount ("The service is $150" from "The service is $150.50.") reads 150 while the
  // turn reads 150.50, so it does not ground $150 (codex #5377 local r1 P1).
  const offers = pinned('/service_request/price_offered_by_staff', 'agent')
    .filter(({ quote, turn }) => statesAmount(quote, amount) && statesAmount(turn.raw, amount));
  if (!offers.length) return 'price_not_stated_by_staff';
  const accepted = pinned('/service_request/price_accepted_by_caller', 'caller')
    .some(({ turn }) => offers.some((offer) => turns.indexOf(turn) > turns.indexOf(offer.turn)));
  return accepted ? null : 'price_not_accepted_by_caller';
}

// The agreed-price terms, checked in order; the first that fails is the reason.
// `t` carries { v2, agreed, quoted, entry, quoteBookable }.
const PRICE_TERM_CHECKS = [
  // A price was agreed on the call. A range ("$90 to $100") is not one price.
  ['no_price_agreed', (t) => !t.agreed],
  ['price_is_a_range', (t) => [t.agreed, ...(t.agreed.additionalTerms || [])].some((term) => term.amountMax != null)],
  // More than one accepted term ("$150 to start plus $50/month") is not one
  // price either: booking stamps quoted_price_usd only, so the extra accepted
  // charge would never reach the appointment. The office books it.
  ['price_has_multiple_terms', (t) => (t.agreed.additionalTerms || []).length > 0],
  // Booking stamps the visit price from quoted_price_usd alone (one accepted
  // total, extraction-compat's quoted_price); an accepted price entry with a
  // billing unit and no quoted total would unlock the booking without that
  // amount ever reaching the appointment, so it is not enough.
  ['no_quoted_total', (t) => typeof t.quoted !== 'number' || !(t.quoted > 0) || t.agreed.amount !== t.quoted],
  // The booked row carries one per-visit price. A recurring billing unit
  // ("$150 a month") stamped as that price would lose the recurring term, so
  // only a one-time / per-application / unitless amount books here. The
  // schema records a bare "$150" with unit 'unknown' — that is unitless.
  // The unit is read from an ACCEPTED price entry for this exact total:
  // resolveCallAgreedPrice synthesizes a unitless term from quoted_price_usd
  // when no entry matches, so a missing, unaccepted or unit-less entry would
  // otherwise let "$150 a month" book as a bare $150 visit (codex #5377 r15 P1).
  ['no_accepted_price_entry', (t) => !t.entry],
  ['price_unit_not_bookable', (t) => !['one_time', 'per_application', 'unknown'].includes(t.entry.unit)],
  // The booking path discards a total outside its accepted range (or with
  // sub-cent precision) and books at the catalog price or none, so the
  // caller's accepted amount would never reach the appointment: the office
  // books it instead.
  ['quoted_total_not_bookable', (t) => sanitizeQuotedCallPrice(t.quoted) !== t.quoted],
  // ...and the catalog-aware half of the same resolver (resolveCallBookingPrice):
  // it discards every quote when the resolved catalog row is recurring or a
  // covered re-service. The caller supplies the check (it alone can load and
  // resolve the catalog row the way the booking does); without one, or when the
  // quote does not survive it, the office books it.
  ['price_not_bookable_for_service', (t) => typeof t.quoteBookable !== 'function' || t.quoteBookable(t.quoted, t.v2) !== true],
];

// The accepted price entry for exactly this total (no range), or undefined.
function acceptedEntryFor(svc, quoted) {
  const entries = Array.isArray(svc.prices) && svc.prices.length ? svc.prices : [svc.price];
  return entries.find((e) => e && e.accepted === true && e.amount_usd === quoted && !(e.amount_max_usd > e.amount_usd));
}

// Did a price come up on the call at all? The extraction JUDGES it over the whole call, both speakers
// (service_request.price_discussed, schema 1.24.0; the price_is_final precedent, owner ruling
// 2026-10-01) and the lane requires exactly false: true, null or missing sends the call to the priced
// path. Everything below is an EXTRA fail-closed layer on top, never a replacement, for EVERY view:
//  - the V2 service_request: the quoted total, a price entry with an amount or a range end,
//    and ANY price judgement (a false one means price talk happened too: only null means none);
//  - every V1 view the processor hands in (the merged record AND the one before V2 adoption):
//    a quoted price, a price amount, a price entry, quote_requested or quote_promised;
//  - the transcript, in ANY turn: a price noun (price, cost, charge, fee, total, quote, rate,
//    pay, payment, invoice, bill, deposit) or a currency word / figure ($, dollars, bucks).
//    "free" and "no charge" / "no cost" / "no fee" are not price talk;
//  - ANY number in an agent-labeled turn, bare amounts included (agentSaidNumber), except the
//    recorded slot words of the grounded slot turn.
// The no-price assessment mode needs ALL of these quiet; one of them sends the call to the
// priced path.
const PRICE_TALK = /\$\s*\d|\b(?:dollars?|bucks?|price[sd]?|pricing|costs?|charg(?:e|es|ed|ing)|fees?|totals?|quot(?:e|es|ed|ing)|estimat(?:e|es|ed|ing)|rates?|pay|pays|paying|paid|payments?|invoic(?:e|es|ed|ing)|bill|bills|billed|billing|deposits?)\b/i;
const NO_CHARGE = /\b(?:no|without|free of)\s+(?:extra\s+|additional\s+|any\s+)?(?:charge|charges|cost|costs|fee|fees)\b/gi;
const hasAmount = (e) => !!e && typeof e === 'object' && (e.amount_usd != null || e.amount_max_usd != null);
function v1ViewPriced(view) {
  if (!view || typeof view !== 'object') return false;
  const entries = [view.price, ...(Array.isArray(view.prices) ? view.prices : [])];
  return [view.quoted_price, view.quoted_price_usd, view.price_amount_usd, view.price_amount_max_usd].some((v) => v != null)
    || view.quote_requested === true || view.quote_promised === true || entries.some(hasAmount);
}
// A bare amount ("It'll be 149." / "one forty-nine" / "a hundred and fifty") says no price noun,
// so the screen above misses it. The class is closed instead: ANY number in an AGENT-labeled turn
// (digits, or number words of any size, including the ambiguous runs and "one"/"two" as words)
// means price may have come up. The ONE exemption is the grounded slot turn itself: the agent
// turn holding the pinned slot proposal or commitment quote may carry the recorded hour, day and
// period words (and ordinal dates) of the agreed slot, and nothing else numeric. Caller turns are
// not screened (addresses, zips, sizes). An article "one" ("one second") fails closed too.
const ORDINAL_DATE = /\b(?:\d{1,2}(?:st|nd|rd|th)|(?:twenty|thirty)[\s-]?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)|(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth))\b/gi;
const escapeRe = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function withoutSlotWords(text, words) {
  let out = String(text || '').replace(ORDINAL_DATE, ' ');
  for (const w of [words?.hour, words?.day, words?.period]) {
    if (typeof w === 'string' && w.trim()) out = out.replace(new RegExp(`(?<![\\w])${escapeRe(w.trim())}(?::00)?(?![\\w])`, 'gi'), ' ');
  }
  return out.replace(/\bo['’]?\s?clock\b/gi, ' ');
}
const hasNumber = (text) => /\d/.test(text) || spokenNumbersIn(text).length > 0;
function agentSlotTurnSet(v2, turns) {
  const slotQuotes = (Array.isArray(v2?.evidence) ? v2.evidence : [])
    .filter((e) => e?.speaker === 'agent' && typeof e.quote === 'string'
      && ['/scheduling/confirmed_start_at', '/scheduling/agent_committed_booking'].includes(e.field_path));
  return new Set(slotQuotes.flatMap((e) => turnsHolding(turns, e.quote, 'agent')));
}

function agentSaidNumber(v2, transcript) {
  const turns = parseTurns(transcript);
  if (!turns) return false; // an unlabeled transcript never grounds the agreement anyway
  const words = v2?.scheduling?.agreed_slot_words;
  const slotTurns = agentSlotTurnSet(v2, turns);
  return turns.some((t) => t.agent && hasNumber(slotTurns.has(t) ? withoutSlotWords(t.raw, words) : t.raw));
}

function priceDiscussed(svc = {}, transcript = '', v1Views = [], v2 = null) {
  const entries = [svc.price, ...(Array.isArray(svc.prices) ? svc.prices : [])];
  return svc.price_discussed !== false // the extraction's whole-call judgement: exactly false, or it was discussed (null / missing included)
    || svc.quoted_price_usd != null
    || [svc.price_offered_by_staff, svc.price_accepted_by_caller, svc.price_is_final].some((j) => j != null)
    // V2 quote signals: true counts (any value other than false / null / undefined fails closed)
    || [svc.quote_requested, svc.quote_promised].some((q) => q !== false && q != null)
    || entries.some(hasAmount)
    || (Array.isArray(v1Views) ? v1Views : []).some(v1ViewPriced)
    || PRICE_TALK.test(String(transcript || '').replace(NO_CHARGE, ' '))
    || agentSaidNumber(v2, transcript);
}

// Staff identity on an OUTBOUND recording, independent of who the labels say is who:
// an Agent-labeled turn introduces itself as Waves and no Caller-labeled turn does. A
// swapped or mixed labeling puts the introduction on the Caller side (or on neither),
// and the call holds. The introduction is a plain first-person ASSERTION that OPENS
// the turn (an optional greeting and the customer's name first): "Hey Jennifer, this
// is Adam with Waves." Not a question ("this is Adam with Waves?"), not a negation
// ("this is not Adam with Waves"), not reported speech ("you told me this is Adam
// with Waves": the turn does not start with it).
const NAME_WORD = "(?!(?:not|never|no)\\b)[a-z][a-z'.-]*";
const STAFF_INTRO_HEAD = new RegExp(
  "^\\s*(?:(?:hi|hello|hey|good\\s+(?:morning|afternoon|evening))\\b[\\s,.!-]*(?:(?!this\\b)[a-z][a-z'.-]*[\\s,.!-]*)?)?"
  + `this\\s+is\\s+${NAME_WORD}(?:\\s+${NAME_WORD}){0,2}\\s*,?\\s+(?:with|from|at)\\s+waves\\b(?:\\s+pest\\s+control\\b)?`,
  'i',
);
// What may follow "Waves" in the SAME sentence, whatever the punctuation: nothing, or a greeting
// or question about the customer ("how are you", "I'm calling about ..."). Anything else is a
// hedge or a tag question ("... with Waves right", "isn't it").
const STAFF_INTRO_TAIL = /^(?:(?:and\s+)?how\s+(?:are\s+you|is\s+your\s+day|are\s+things|(?:'s|is)\s+it\s+going)(?:\s+(?:doing|today|this\s+(?:morning|afternoon|evening)))*|(?:(?:i(?:'m|\s+am)|we(?:'re|\s+are))\s+)?calling\s+(?:about|to|regarding|in\s+reference\s+to|because)\b.*)$/i;
// Tag-question and hedge words are rejected anywhere in that sentence, punctuation or not.
const STAFF_INTRO_HEDGE = /\b(?:right|correct|yes|yeah|yep|huh|isn['’]?t\s+it|aren['’]?t\s+you|is\s+it|is\s+that|i\s+think|maybe|i\s+guess|you\s+said|you\s+told)\b/i;
function staffIntroAsserted(raw) {
  const text = String(raw || '');
  const head = STAFF_INTRO_HEAD.exec(text);
  if (!head) return false;
  const after = /^([^.!?]*)([.!?]|$)/.exec(text.slice(head[0].length));
  const tail = after[1].replace(/^[\s,;:-]+|[\s,;:-]+$/g, '');
  if (STAFF_INTRO_HEDGE.test(head[0] + ' ' + after[1])) return false;
  return tail ? STAFF_INTRO_TAIL.test(tail) : after[2] !== '?';
}
const ANY_STAFF_INTRO = /\bthis is\s+[a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*){0,2}\s*,?\s+(?:with|from|at)\s+waves\b/i;
function outboundStaffIdentityProven(transcript) {
  const turns = parseTurns(transcript);
  if (!turns) return false;
  const introduces = (turn) => staffIntroAsserted(turn.raw);
  // The exclusion is the LOOSE reading: a Caller turn that says it anywhere ("... this is
  // Jordan with Waves too") already puts the labels in doubt, so it fails closed.
  return turns.some((t) => t.agent && introduces(t)) && !turns.some((t) => !t.agent && ANY_STAFF_INTRO.test(String(t.raw || '')));
}

// The schedule the call must carry before any price or agreement is read.
const SCHEDULE_CHECKS = [
  ['no_scheduling', (sched) => !sched || typeof sched !== 'object'],
  ['not_confirmed', (sched) => sched.status !== 'confirmed' || !sched.confirmed_start_at],
];

// What the no-price assessment mode needs before it grounds the agreement, in order;
// the first that fails is the reason. `t` carries { v2, transcript, assessmentBooking }.
const ASSESSMENT_CHECKS = [
  // The offline audit has no record of the V1 price before V2 adoption: the V1 view is unknown, so hold.
  ['pre_adoption_price_unknown', (t) => t.assessmentBooking.priceRecordMissing === true],
  // A NEW visit only: an extraction that names an existing appointment being moved is a
  // reschedule (call-reschedule-apply.js), never a commercial assessment booking.
  ['moves_existing_visit', (t) => !!t.v2.scheduling.moved_appointment_date || !!t.v2.scheduling.moved_appointment_words
    || t.v2.scheduling.moved_appointment_relative_date_used === true || t.v2.scheduling.status === 'reschedule_requested'],
  // Every service view must resolve to the Waves Assessment row (the caller's check).
  ['assessment_service_not_resolved', (t) => typeof t.assessmentBooking.bookable !== 'function' || t.assessmentBooking.bookable(t.v2) !== true],
  ['outbound_staff_identity_unproven', (t) => t.assessmentBooking.outbound === true && !outboundStaffIdentityProven(t.transcript)],
];
// A price came up (or the assessment mode is off): only the priced path may book it.
const PRICED_PATH_CHECKS = [['price_discussed', (t) => !t.pricedPath], ...PRICE_TERM_CHECKS];

function hasMovesExistingVisit(sched = {}) {
  return !!sched.moved_appointment_date || !!sched.moved_appointment_words
    || sched.moved_appointment_relative_date_used === true || sched.status === 'reschedule_requested';
}

const SMALL_SPOKEN_DOLLAR_RE = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)\s+(?:dollars?|bucks)\b/i;
const RANGE_DISQUALIFIER_RE = /\b(?:normally|usually|regularly|instead|discount(?:ed)?|off|actually|correction|plus|extra|additional|on\s+top)\b/i;
const PRICE_NEGATION_RE = /\b(?:not|no|never|don'?t|doesn'?t|didn'?t|won'?t|wouldn'?t|can'?t|cannot|isn'?t|aren'?t|wasn'?t|weren'?t|nothing|neither|nor)\b/i;
const WHOLE_JOB_PRICE_CUE_RE = /\$\s*\d|\b(?:dollars?|bucks|price[sd]?|pricing|costs?|charg(?:e|es|ed|ing)|totals?|quot(?:e|es|ed|ing)|estimat(?:e|es|ed|ing)|ballpark)\b/i;
const PARTIAL_PRICE_RE = /\b(?:deposit[s]?|down\s*payment|retainer|setup|set-?up|startup|start-?up|initial|first\s+(?:visit|treatment|month)|trip\s+(?:fee|charge)|service\s+call|inspection\s+fee|diagnostic|minimum|starting\s+at|starts?\s+at|at\s+least|base\s+(?:fee|rate|price)|travel|mileage|material[s]?|chemical[s]?|labor|tax(?:es)?|surcharge|add-?on|part(?:ial)?|fee[s]?|rate[s]?)\b/i;
const NON_ONE_TIME_UNIT_RE = /\b(?:per\s+(?:month|mo|quarter|qtr|year|yr|week|wk|bi-?month|visit|service|treatment|application|hour|hr|day|unit|bay|room|suite|building|acre|sq\.?\s*ft\.?|square\s+f(?:oo|ee)t)|(?:a|an|every(?:\s+(?:\d+|two|three|four|six|other))?)\s+(?:months?|mo|quarters?|qtr|years?|yr|weeks?|wk|bi-?month|hours?|hrs?|days?|units?|bays?|rooms?|suites?|buildings?|acres?|sq\.?\s*ft\.?|square\s+f(?:oo|ee)t)|monthly|quarterly|annually|yearly|weekly|bi-?monthly|bi-?weekly|each)\b|\/\s*(?:mo|month|qtr|quarter|yr|year|wk|week|hr|hour|visit|unit|sqft)\b/i;
const WAIVED_PRICE_RE = /\b(?:(?:no|without|free\s+of)\s+(?:extra\s+|additional\s+|any\s+)?(?:charge|charges|cost|costs|fee|fees)|(?:is|it'?s|for|do\s+it|totally|completely)\s+free|free\s+(?:treatment|service|visit)|complimentary|waiv(?:e|ed|ing)\s+(?:the\s+|that\s+|our\s+|your\s+)?(?:fee|charge|cost|price|invoice|bill|it))\b/i;
const RANGE_PRICE_LEAD_RE = /(?:\$\s*$|\b(?:looking\s+at(?:\s+(?:like|about|around|roughly))?|runs?(?:\s+(?:about|around|like))?|running(?:\s+(?:about|around|like))?|(?:it'?s|it\s+is|be|is|costs?|charg(?:e|es|ing)|pric(?:e|ed|ing)|quot(?:e|ed|ing)|estimat(?:e|ed|ing)|total(?:s|ing)?|ballpark)(?:\s+(?:is|at|of|like|about|around|roughly|between))?)\s*(?:between\s+)?)$/i;
const ALLOWED_RANGE_TAIL_RE = /^\s*(?:(?:dollars?|bucks)\b\s*)?(?:[.!,?;)]|$|(?:for\s+(?:the|that|this|a|your|our|it)\b|total\b|one[- ]time\b|to\s+(?:treat|spray|handle|take\s+care|clear|rid)\b|depending\b|on\s+(?:the|that|this)\b|so\b|right\s+now\b))/i;
const SPOKEN_NUM_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)';
const SPOKEN_AMT_RE = `(?:(?:a|${SPOKEN_NUM_WORD})(?:[\\s-]+(?:and[\\s-]+)?${SPOKEN_NUM_WORD}){0,5})`;
const DIGIT_AMT_RE = '(?:\\$\\s*)?\\d{1,3}(?:,\\d{3})*(?:\\.\\d{1,2})?|\\$\\s*\\d+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?';
const RANGE_AMT_TOKEN = `(?:${DIGIT_AMT_RE}|${SPOKEN_AMT_RE})`;
const DIRECT_RANGE_RE = new RegExp(`(?:\\bbetween\\s+)?(${RANGE_AMT_TOKEN})(?:\\s*(?:dollars?|bucks))?\\s*(to|through|thru|or|and|[-\u2010-\u2015])\\s*(${RANGE_AMT_TOKEN})\\b`, 'gi');

function parsedSingleAmount(fragment) {
  const nums = amountsIn(fragment);
  return nums.length === 1 && Number.isFinite(nums[0]) ? nums[0] : null;
}

function hasDisqualifiedRangeContext(str) {
  return /\?/.test(str) || RANGE_DISQUALIFIER_RE.test(str) || PRICE_NEGATION_RE.test(str)
    || WAIVED_PRICE_RE.test(str) || PARTIAL_PRICE_RE.test(str) || NON_ONE_TIME_UNIT_RE.test(str);
}

function quoteConnectsRangeEndpoints(text, low, high) {
  const str = String(text || '');
  if (hasDisqualifiedRangeContext(str)) return false;
  for (const m of str.matchAll(DIRECT_RANGE_RE)) {
    if (/^and$/i.test(m[2]) && !/^between\b/i.test(m[0].trim())) continue;
    const prefix = str.slice(0, m.index);
    const tail = str.slice(m.index + m[0].length);
    const hasCurrency = /\$\s*\d|\b(?:dollars?|bucks)\b/i.test(m[0]) || /^\s*(?:dollars?|bucks)\b/i.test(tail);
    if (!ALLOWED_RANGE_TAIL_RE.test(tail) || (!hasCurrency && !RANGE_PRICE_LEAD_RE.test(prefix))) continue;
    if (parsedSingleAmount(m[1]) === low && parsedSingleAmount(m[3]) === high) return true;
  }
  return false;
}

function turnAmountsOnlyRange(raw, low, high) {
  const str = String(raw || '');
  if (!WHOLE_JOB_PRICE_CUE_RE.test(str) || SMALL_SPOKEN_DOLLAR_RE.test(str) || hasDisqualifiedRangeContext(str)) return false;
  const amounts = amountsIn(str);
  if (!amounts.length || amounts.some((n) => !Number.isFinite(n))) return false;
  const distinct = new Set(amounts);
  return distinct.size === 2 && distinct.has(low) && distinct.has(high) && quoteConnectsRangeEndpoints(str, low, high);
}

// Verbatim grounding for a staff-stated one-time price range (owner ruling
// 2026-12-08): the range quote must appear verbatim in an Agent turn at or
// before the commitment turn, in whole-job dollar one-time context directly
// connecting low to high with no ambiguous/third number. Per owner ruling
// 2026-10-01 (see amountsIn above and docs/gates-and-env.md), this file does
// NOT scan subsequent turns for other figures or word-list revisions:
// whole-call revisions/counteroffers are the V2 extraction's judgement
// (quoted_price_usd == null, single prices[] term, quote_promised !== true).
function rangePriceGrounded(transcript, range, commitTurnIndex) {
  const turns = parseTurns(transcript);
  if (!turns || new Set(turns.map((t) => t.agent)).size < 2) return 'price_ungrounded';
  if (!statesAmount(range.evidenceQuote, range.low)
    || !statesAmount(range.evidenceQuote, range.high)
    || !quoteConnectsRangeEndpoints(range.evidenceQuote, range.low, range.high)) {
    return 'price_not_stated_by_staff';
  }
  const matchingTurns = turnsHolding(turns, range.evidenceQuote, 'agent');
  if (!matchingTurns.length) return 'price_not_stated_by_staff';
  const validTurn = matchingTurns.find((turn) => statesAmount(turn.raw, range.low)
    && statesAmount(turn.raw, range.high)
    && turnAmountsOnlyRange(turn.raw, range.low, range.high)
    && (typeof commitTurnIndex !== 'number' || turns.indexOf(turn) <= commitTurnIndex));
  return validTurn ? null : 'price_range_ungrounded';
}

function tryCommercialRangeBooking({ v2, transcript, callStartedAt, quoteBookable, fallbackReason }) {
  if (hasMovesExistingVisit(v2?.scheduling)) return { ok: false, reason: 'moves_existing_visit' };
  const range = resolveCommercialRangeHighPrice(v2);
  if (!range) return { ok: false, reason: fallbackReason };
  if (sanitizeQuotedCallPrice(range.low) !== range.low || sanitizeQuotedCallPrice(range.high) !== range.high) {
    return { ok: false, reason: 'quoted_total_not_bookable' };
  }
  if (typeof quoteBookable !== 'function' || quoteBookable(range.high, v2, { rangePrice: range }) !== true) {
    return { ok: false, reason: 'price_not_bookable_for_service' };
  }
  const grounding = groundNewBookingAgreement({ v2, transcript, callStartedAt, acceptedSlot: true });
  if (!grounding.ok) return { ok: false, reason: grounding.reason };
  const rangeErr = rangePriceGrounded(transcript, range, grounding.commitTurnIndex);
  if (rangeErr) return { ok: false, reason: rangeErr };
  return {
    ok: true,
    reason: 'dictated_range_booking_grounded',
    mode: grounding.mode,
    bookedPrice: range.high,
    priceRange: { low: range.low, high: range.high, evidenceQuote: range.evidenceQuote },
  };
}

const RANGE_FALLBACK_REASONS = new Set(['no_price_agreed', 'price_is_a_range', 'no_quoted_total']);

function handleFailedCommercialTerms(failedReason, ctx) {
  if (!ctx.noPriceMode && ctx.pricedPath && RANGE_FALLBACK_REASONS.has(failedReason)) {
    return tryCommercialRangeBooking({ ...ctx, fallbackReason: failedReason });
  }
  return { ok: false, reason: failedReason };
}

const VISIT_NOUN_RE = '(?:assessment|inspection|estimate|walk[- ]?through|site\\s+survey|look[- ]?visit|visit|evaluation|consultation|quote\\s+visit|look)';
const VISIT_ACTION_RE = '(?:come\\s+(?:out|by)|coming\\s+(?:out|by)|stop\\s+by|send\\s+(?:someone|a\\s+tech(?:nician)?)\\s+out|take\\s+a\\s+look|taking\\s+a\\s+look)';
const FREE_VISIT_PHRASE = new RegExp(
  '(?:'
  + `\\b(?:free|complimentary|no[- ]cost|no[- ]charge)\\s+(?:on[- ]?site\\s+)?(?:waves\\s+)?${VISIT_NOUN_RE}\\b`
  + `|\\b${VISIT_NOUN_RE}\\s+(?:is|will\\s+be|'s|would\\s+be)\\s+(?:completely\\s+|totally\\s+)?(?:free|complimentary|(?:at\\s+)?no\\s+(?:extra\\s+|additional\\s+|any\\s+)?(?:charge|cost|fee)|free\\s+of\\s+(?:charge|cost))\\b`
  + `|\\b(?:no|without|free\\s+of)\\s+(?:extra\\s+|additional\\s+|any\\s+)?(?:charge|charges|cost|costs|fee|fees)\\s+(?:for|to)\\s+(?:the\\s+|an?\\s+|that\\s+)?(?:${VISIT_NOUN_RE}|${VISIT_ACTION_RE})\\b`
  + `|\\b${VISIT_ACTION_RE}\\s+(?:for\\s+)?(?:free|(?:at\\s+)?no\\s+(?:extra\\s+|additional\\s+|any\\s+)?(?:charge|cost|fee)|free\\s+of\\s+(?:charge|cost)|complimentary)\\b`
  + `|\\b(?:don'?t|do\\s+not|won'?t|will\\s+not|never)\\s+charge\\s+(?:anything\\s+)?(?:for|to)\\s+(?:the\\s+|an?\\s+)?(?:${VISIT_NOUN_RE}|${VISIT_ACTION_RE})\\b)`,
  'gi',
);
const FREE_DISQUALIFIER_RE = /\b(?:not|never|no|none|nothing|neither|nor|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|won['’]?t|wouldn['’]?t|can['’]?t|cannot|don['’]?t|do\s+not|doesn['’]?t|does\s+not|didn['’]?t|did\s+not|unavailable|if|unless|when|provided|assuming|depending|contingent|only|upon|credited|applied|rebated|refunded|waived|contract|agreement|sign[- ]?up|purchase|membership|subscription|first\s+treatment|paid\s+(?:service|treatment)|for\s+(?:homeowners?|residential|existing|current|members?|new\s+customers?)|homeowners?\s+only|residential\s+only|with\s+(?:a|an|any|your|signed|annual|ongoing|recurring|service|treatment|paid))\b/i;
const CROSS_TURN_CONDITION_RE = /\b(?:only\s+if|unless|if\s+you\s+(?:sign|book|go\s+with|buy|proceed|move\s+forward|commit)|if\s+we\s+(?:do|treat|sign|book|service)|with\s+(?:a|an|any|your|signed|annual|ongoing|recurring|service|treatment|paid)\s+(?:contract|agreement|plan|service|treatment|membership|subscription)|upon\s+(?:signing|booking|purchasing|approving|agreeing)|contingent\b|credited\s+toward|applied\s+toward|rebated|refunded|signed\s+contract|service\s+agreement|sign[- ]?up\s+for\s+(?:service|a\s+plan|treatment)|paid\s+(?:service|treatment)|for\s+(?:homeowners?|residential)\s+only|homeowners?\s+only|residential\s+only)\b/i;
const FREE_MENTION_RE = /\b(?:free|complimentary|no[- ]cost|no[- ]charge|waiv(?:e|ed|ing))\b/i;
const COMPETITOR_QUOTE_RE = /\b(?:someone\s+else|another\s+(?:company|guy|guys|pest|place|vendor|provider)|other\s+(?:company|guy|guys|pest|place|vendor|provider)|competitors?|they\s+(?:quoted|offered|charged|offer|do)|their\s+(?:free|assessment|inspection|quote|price)|did\s+(?:they|someone)|you\s+(?:said|mentioned|told|quoted|paid|were\s+paying)|your\s+budget)\b/i;
const WAVES_OFFER_VERB_RE = /\b(?:(?:it(?:'s|\s+is)|that(?:'s|\s+is)|treatment|service|cleanout|trapping|exclusion|quote|price|total|package|cost)\s+(?:is|would\s+be|will\s+be|runs?|costs?|starts?\s+at|comes?\s+to)|(?:we|our\s+\w+)\s+(?:charge|quote|price|offer)|(?:is|would\s+be|will\s+be|runs?|costs?|starts?\s+at|comes?\s+to|charge)\s+(?:about\s+|around\s+)?(?:\$|[\d]|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|a\s+hundred))\b/i;
const POST_DECLINE_TREATMENT_RE = /\b(?:treatments?|treat|treating|spray|spraying|cleanout|clean-out|trapping|exclusion|baiting|fogging|fumigat\w*|knockdown)\b/i;
const QUOTE_NOUN_SUBJECT_RE = /\b(?:the\s+(?:price|quote|cost|total|treatment|service|offer)|this\s+(?:price|quote|treatment)|that\s+(?:price|quote|treatment|amount|total))\s+(?:is\s+)?(?:too\s+(?:much|high|expensive|steep|pricey)|out\s+of\s+(?:my|our)\s+budget)\b/i;
const IMMEDIATE_PRONOUN_DECLINE_RE = /\b(?:that(?:'s|\s+is)|it(?:'s|\s+is))\s+(?:too\s+(?:much|high|expensive|steep|pricey)|out\s+of\s+(?:my|our)\s+budget)\b/i;
const EXPLICIT_TREATMENT_DECLINE_RE = /\b(?:can['’]?t\s+(?:afford|spend|pay)\s+(?:that|the\s+(?:price|quote|treatment))|don['’]?t\s+want\s+(?:to\s+(?:pay|spend)\s+(?:that|for\s+the\s+treatment)|the\s+(?:treatment|full\s+treatment|paid\s+service))|(?:pass|passing|hold\s+off|skip(?:ping)?|decline|declining)\s+(?:on\s+)?(?:the\s+|that\s+)?(?:quote|price|treatment|paid\s+service)|not\s+(?:ready|looking|going)\s+to\s+(?:pay|spend|book\s+(?:the\s+|that\s+)?treatment))\b/i;
const AMOUNT_CLAUSE_REJECT_RE = /\b(?:too\s+(?:much|high|expensive|steep|pricey)|out\s+of\s+(?:my|our)\s+budget|can['’]?t\s+(?:do|afford|spend|pay)|won['’]?t\s+(?:do|pay)|don['’]?t\s+want|pass\s+on|skip|hold\s+off|decline|declining|no\s+on|no\s+thanks?\s+on)\b/i;
const NEGATED_OBJECTION_RE = /\b(?:(?:not|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|never|hardly|barely)\s+(?:really\s+|all\s+that\s+)?(?:too\s+(?:much|high|expensive|steep|pricey)|bad|out\s+of\s+(?:my|our)\s+budget)|(?:don['’]?t|do\s+not|doesn['’]?t|didn['’]?t|wouldn['’]?t|not|never)\s+(?:think|believe|feel|say|saying|find|seem))\b/i;
const CALLER_PRICE_ACCEPT_RE = /\b(?:(?:let['’]?s|we['’]?ll|i['’]?ll|i\s+will|go\s+ahead\s+and)\s+(?:do|book|schedule|take|go\s+with)\s+(?:it|that|the\s+treatment|the\s+service)|i['’]?ll\s+take\s+(?:it|that)|go\s+ahead\s+with\s+(?:the\s+)?(?:treatment|service|quote|that)|(?:i['’]?ll|we['’]?ll|i\s+can|we\s+can)\s+pay\b|more\s+than\s+(?:fair|reasonable|fine|good)|actually\b[^.!?\n]{0,35}\b(?:take\s+it|do\s+it|do\s+the\s+treatment|pay|go\s+with|works?\s+for\s+(?:me|us)|is\s+(?:fine|good|okay|ok|great)|fine\s+with))\b/i;
const CLAUSE_PRICE_REF_RE = /\b(?:price|quote|treatment|paid\s+service|that\s+amount|that\s+total)\b/i;
const CLAUSE_POSITIVE_PRICE_RE = /\b(?:works?\s+for\s+(?:me|us)|is\s+(?:fine|good|okay|ok|great|fair|reasonable)|sounds?\s+(?:good|fine|great|fair|ok|okay)|(?:i['’]?ll|we['’]?ll|let['’]?s)\s+(?:do|take|pay|book|go\s+with)|go\s+ahead|deal|agree|accepted?|fine\s+with|okay\s+with|ok\s+with|good\s+with|can\s+(?:do|pay|afford))\b/i;
const CLOCK_OR_DAY_SLOT_RE = /\b(?:(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)\s+(?:at|around|after|before)\s+(?:\d{1,2}(?::[0-5]\d)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon)|(?:1[0-2]|[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?|o['’]?\s?clock))\b/gi;
const SPOKEN_SMALL_COUNT_RE = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
const NON_PRICE_UNIT_RE = '(?:square\\s*f(?:oo|ee)t|sq\\.?\\s*ft\\.?|acres?|visits?|treatments?|months?|weeks?|days?|hours?|minutes?|mins?|seconds?|units?|rooms?|beds?|bedrooms?|baths?|bathrooms?|stories|floors?|buildings?|people|employees|years?|times?|percent|%)';
const NON_PRICE_NUM_RE = new RegExp(
  `\\b(?:(?:\\+?1[-.\\s]?)?\\(?\\d{3}\\)?[-.\\s]\\d{3}[-.\\s]\\d{4}|\\d{5}(?:-\\d{4})?|\\d{1,6}\\s+(?:[NSEW]\\.?\\s+)?[A-Za-z0-9.'-]+\\s+(?:street|st|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|pkwy|parkway|cir|circle|hwy|highway|trail|trl|ter|terrace|loop)|(?:suite|ste|unit|apt|building|bldg|floor|fl)\\.?\\s*#?\\s*\\d+[a-z]?|(?:\\d+(?:,\\d{3})*(?:\\.\\d+)?|${SPOKEN_SMALL_COUNT_RE})\\s*(?:-?\\s*)?${NON_PRICE_UNIT_RE}|20[2-9]\\d)\\b`,
  'gi',
);
const FULL_DIGIT_AMT_RE = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?(?!\\d)';
const FULL_PRICE_TOKEN = `(?:${FULL_DIGIT_AMT_RE}|${SPOKEN_AMT_RE})`;
const SPOKEN_AMT_TOKEN_RE = new RegExp(`\\b${SPOKEN_AMT_RE}\\b`, 'gi');
const CURRENCY_AMOUNT_RE = new RegExp(`(?:\\$\\s*(${FULL_DIGIT_AMT_RE})|(${FULL_PRICE_TOKEN})\\s*(?:dollars?|bucks)\\b)`, 'gi');
const BOOKING_EVIDENCE_PATHS = new Set([
  '/scheduling/confirmed_start_at',
  '/scheduling/agent_committed_booking',
  '/scheduling/caller_accepted_slot',
]);

function stripFreeVisitLanguage(raw) {
  return String(raw || '').replace(FREE_VISIT_PHRASE, ' ');
}

function hasExplicitFreeVisitPhrase(raw) {
  const text = String(raw || '');
  if (COMPETITOR_QUOTE_RE.test(text)) return false;
  FREE_VISIT_PHRASE.lastIndex = 0;
  if (!FREE_VISIT_PHRASE.test(text)) return false;
  return !FREE_DISQUALIFIER_RE.test(stripFreeVisitLanguage(text));
}

function hasFreeContradiction(raw) {
  const text = String(raw || '');
  if (CROSS_TURN_CONDITION_RE.test(text)) return true;
  if (!FREE_MENTION_RE.test(text)) return false;
  return FREE_DISQUALIFIER_RE.test(stripFreeVisitLanguage(text));
}

function extractDeclinedEntries(v2) {
  const svc = v2?.service_request || {};
  if (svc.quoted_price_usd != null || resolveCallAgreedPrice(v2) != null) return null;
  if (svc.price_accepted_by_caller === true || svc.price_is_final === true) return null;
  if (svc.quote_promised !== false && svc.quote_promised != null) return null;
  const entries = [svc.price, ...(Array.isArray(svc.prices) ? svc.prices : [])].filter((e) => e && typeof e === 'object');
  if (!entries.some(hasAmount)) return null;
  const invalid = entries.some((e) => e.caller_response !== 'declined' || e.accepted === true
    || e.stated_by !== 'agent' || typeof e.evidence_quote !== 'string' || !e.evidence_quote.trim());
  if (invalid) return null;
  const nums = entries.flatMap((e) => [e.amount_usd, e.amount_max_usd]).filter((n) => typeof n === 'number' && Number.isFinite(n));
  return nums.length ? { entries, amounts: new Set(nums) } : null;
}

function v1EntryDeclined(entry, declinedAmounts) {
  if (!entry || typeof entry !== 'object') return true;
  if (entry.accepted === true || entry.caller_response !== 'declined') return false;
  if (entry.amount_usd != null && !declinedAmounts.has(Number(entry.amount_usd))) return false;
  if (entry.amount_max_usd != null && !declinedAmounts.has(Number(entry.amount_max_usd))) return false;
  return true;
}

function v1ViewDeclinedClean(view, declinedAmounts) {
  if (!view || typeof view !== 'object') return true;
  if (view.quoted_price != null || view.quoted_price_usd != null) return false;
  if (view.quote_promised === true || view.price_accepted === true) return false;
  for (const amt of [view.price_amount_usd, view.price_amount_max_usd]) {
    if (amt == null) continue;
    if (!declinedAmounts.has(Number(amt))) return false;
    if (view.v1_retired !== true && view.price_caller_response !== 'declined') return false;
  }
  const entries = [view.price, ...(Array.isArray(view.prices) ? view.prices : [])];
  return entries.every((e) => v1EntryDeclined(e, declinedAmounts));
}

function groundedStaffOfferIndices(entries, turns) {
  const indices = [];
  for (const e of entries) {
    const reqNums = [e.amount_usd, e.amount_max_usd].filter((n) => typeof n === 'number' && Number.isFinite(n));
    if (!reqNums.every((n) => statesAmount(e.evidence_quote, n))) return null;
    const match = turnsHolding(turns, e.evidence_quote, 'agent').find((t) => !/\?/.test(t.raw)
      && !COMPETITOR_QUOTE_RE.test(t.raw)
      && WAVES_OFFER_VERB_RE.test(t.raw)
      && reqNums.every((n) => statesAmount(t.raw, n)));
    if (!match) return null;
    indices.push(turns.indexOf(match));
  }
  return indices.length ? indices : null;
}

function stripDeclinedAmountsFromText(text, declinedAmounts) {
  let out = text;
  for (const amt of declinedAmounts) {
    const plain = escapeRe(String(amt));
    const grouped = escapeRe(amt.toLocaleString('en-US'));
    out = out.replace(new RegExp(`(?:\\$\\s*)?(?:${grouped}|${plain})(?:\\.00)?(?!\\d|\\.\\d)`, 'gi'), ' ');
  }
  return out.replace(SPOKEN_AMT_TOKEN_RE, (m) => {
    const nums = amountsIn(m);
    return nums.length === 1 && declinedAmounts.has(nums[0]) ? ' ' : m;
  });
}

function hasUnexplainedAmount(raw, slotWords, declinedAmounts, allowDeclined) {
  const str = String(raw || '');
  if (/\bdollars?\s+and\s+[a-z0-9 -]+?\s+cents?\b/i.test(str)
    && (!allowDeclined || ![...declinedAmounts].some((a) => statesAmount(str, a)))) return true;
  for (const m of str.matchAll(CURRENCY_AMOUNT_RE)) {
    const nums = amountsIn(m[1] || m[2] || '');
    if (!nums.length || nums.some((n) => !allowDeclined || !declinedAmounts.has(n))) return true;
  }
  let scrubbed = withoutSlotWords(str.replace(CLOCK_OR_DAY_SLOT_RE, ' ').replace(NON_PRICE_NUM_RE, ' '), slotWords);
  if (allowDeclined) scrubbed = stripDeclinedAmountsFromText(scrubbed, declinedAmounts);
  return hasNumber(scrubbed);
}

function bookingEvidenceAfterDecline(v2, turns, boundaryIdx) {
  const items = (Array.isArray(v2?.evidence) ? v2.evidence : [])
    .filter((e) => e && typeof e.quote === 'string' && BOOKING_EVIDENCE_PATHS.has(e.field_path));
  if (!items.length) return false;
  return items.every((e) => turnsHolding(turns, e.quote, e.speaker)
    .some((t) => turns.indexOf(t) > boundaryIdx));
}

function splitSubClauses(raw) {
  return String(raw || '')
    .split(/(?<=[.!?])\s+|[;\n]+|(?<!^(?:no(?:\s+thanks?)?|nope|nah)),\s+/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

function clauseAcceptsPrice(clause, amountList) {
  if (CALLER_PRICE_ACCEPT_RE.test(clause)) return true;
  const mentionsPrice = CLAUSE_PRICE_REF_RE.test(clause) || amountList.some((amt) => statesAmount(clause, amt));
  return mentionsPrice && CLAUSE_POSITIVE_PRICE_RE.test(clause) && !/\b(?:not|can['’]?t|don['’]?t|won['’]?t|never)\b/i.test(clause);
}

function clauseRejectsQuote(clause, amountList, followsOfferDirectly) {
  if (/\?/.test(clause) || NEGATED_OBJECTION_RE.test(clause) || clauseAcceptsPrice(clause, amountList)) return false;
  if (EXPLICIT_TREATMENT_DECLINE_RE.test(clause) || QUOTE_NOUN_SUBJECT_RE.test(clause)) return true;
  if (followsOfferDirectly && IMMEDIATE_PRONOUN_DECLINE_RE.test(clause)) return true;
  return amountList.some((amt) => statesAmount(clause, amt)) && AMOUNT_CLAUSE_REJECT_RE.test(clause);
}

function isQuoteTiedCallerDecline(raw, amountList, followsOfferDirectly) {
  const clauses = splitSubClauses(raw);
  if (clauses.some((c) => clauseAcceptsPrice(c, amountList))) return false;
  let lastReject = -1;
  let lastAmount = -1;
  clauses.forEach((c, idx) => {
    if (amountList.some((amt) => statesAmount(c, amt))) lastAmount = idx;
    if (clauseRejectsQuote(c, amountList, followsOfferDirectly)) lastReject = idx;
  });
  return lastReject >= 0 && lastReject >= lastAmount;
}

function pinnedFreeAssessmentSlotExists(v2, turns, boundaryIdx) {
  const hourWord = v2?.scheduling?.agreed_slot_words?.hour;
  const hourRe = typeof hourWord === 'string' && hourWord.trim()
    ? new RegExp(`(?<![\\w])${escapeRe(hourWord.trim())}(?::00)?(?![\\w])`, 'i')
    : null;
  const slotQuotes = (Array.isArray(v2?.evidence) ? v2.evidence : [])
    .filter((e) => e?.speaker === 'agent' && typeof e.quote === 'string'
      && ['/scheduling/confirmed_start_at', '/scheduling/agent_committed_booking'].includes(e.field_path));
  return slotQuotes.some((e) => {
    const sentences = String(e.quote || '').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
    const sameSentenceBound = sentences.some((s) => hasExplicitFreeVisitPhrase(s)
      && !POST_DECLINE_TREATMENT_RE.test(s)
      && (!hourRe || hourRe.test(s)));
    return sameSentenceBound
      && turnsHolding(turns, e.quote, 'agent').some((t) => turns.indexOf(t) > boundaryIdx
        && hasExplicitFreeVisitPhrase(t.raw)
        && !POST_DECLINE_TREATMENT_RE.test(t.raw));
  });
}

function postDeclineTurnsClean(turns, boundaryIdx, firstOfferIdx, slotTurns, slotWords, declinedAmounts) {
  const amountList = [...declinedAmounts];
  return turns.every((t, i) => {
    if (hasFreeContradiction(t.raw)) return false;
    if (!t.agent && i > firstOfferIdx && splitSubClauses(t.raw).some((c) => clauseAcceptsPrice(c, amountList))) return false;
    const checkNumeric = t.agent ? i <= boundaryIdx : i >= firstOfferIdx;
    if (checkNumeric && hasUnexplainedAmount(t.raw, slotWords, declinedAmounts, i <= boundaryIdx)) return false;
    if (i <= boundaryIdx) return true;
    if (POST_DECLINE_TREATMENT_RE.test(t.raw) || PRICE_TALK.test(stripFreeVisitLanguage(t.raw))) return false;
    return !t.agent || !hasNumber(slotTurns.has(t) ? withoutSlotWords(t.raw, slotWords) : t.raw);
  });
}

// Declined-quote free commercial look-visit (owner ruling 2026-12-14): when a caller
// explicitly declines a Waves-offered treatment quote and agrees to book a free Waves
// Assessment instead, admit the assessment lane ONLY when every price entry is
// strictly staff-stated + declined with grounded verbatim offer evidence, an
// affirmative same-clause caller rejection stands at or after the final price mention
// with no later acceptance, a pinned Agent slot quote after that rejection
// unconditionally binds the booked slot to a Waves free look-visit with zero
// free-visit conditions anywhere on the call, all pinned booking turns follow cleanly,
// and every service view resolves to Waves Assessment.
function declinedQuoteFreeAssessment(v2, transcript, v1Views = []) {
  const extracted = extractDeclinedEntries(v2);
  if (!extracted) return false;
  const { entries, amounts: declinedAmounts } = extracted;
  if (!(Array.isArray(v1Views) ? v1Views : []).every((v) => v1ViewDeclinedClean(v, declinedAmounts))) return false;
  const turns = parseTurns(transcript);
  if (!turns || new Set(turns.map((t) => t.agent)).size < 2) return false;
  const offerIndices = groundedStaffOfferIndices(entries, turns);
  if (!offerIndices) return false;
  const firstOfferIdx = Math.min(...offerIndices);
  const lastOfferIdx = Math.max(...offerIndices);
  const amountList = [...declinedAmounts];
  let lastAmountIdx = lastOfferIdx;
  let lastCallerDeclineIdx = -1;
  turns.forEach((t, i) => {
    if (amountList.some((amt) => statesAmount(t.raw, amt))) lastAmountIdx = Math.max(lastAmountIdx, i);
    if (!t.agent && i > lastOfferIdx && isQuoteTiedCallerDecline(t.raw, amountList, i === lastOfferIdx + 1)) lastCallerDeclineIdx = i;
  });
  if (lastCallerDeclineIdx < 0 || lastCallerDeclineIdx < lastAmountIdx) return false;
  if (!pinnedFreeAssessmentSlotExists(v2, turns, lastCallerDeclineIdx)) return false;
  if (!bookingEvidenceAfterDecline(v2, turns, lastCallerDeclineIdx)) return false;
  const slotTurns = agentSlotTurnSet(v2, turns);
  return postDeclineTurnsClean(turns, lastCallerDeclineIdx, firstOfferIdx, slotTurns, v2?.scheduling?.agreed_slot_words, declinedAmounts);
}

function commercialDictatedBookingGrounded({ v2, transcript, callStartedAt, quoteBookable, pricedPath = true, assessmentBooking = null } = {}) {
  const early = SCHEDULE_CHECKS.find(([, fails]) => fails(v2?.scheduling));
  if (early) return { ok: false, reason: early[0] };
  const svc = v2.service_request || {};
  const noPriceMode = !!assessmentBooking && (
    !priceDiscussed(svc, transcript, assessmentBooking.v1Views, v2)
    || declinedQuoteFreeAssessment(v2, transcript, assessmentBooking.v1Views)
  );
  const terms = { v2, transcript, assessmentBooking, pricedPath, agreed: resolveCallAgreedPrice(v2), quoted: svc.quoted_price_usd, entry: acceptedEntryFor(svc, svc.quoted_price_usd), quoteBookable };
  const failedTerm = (noPriceMode ? ASSESSMENT_CHECKS : PRICED_PATH_CHECKS).find(([, fails]) => fails(terms));
  if (failedTerm) {
    return handleFailedCommercialTerms(failedTerm[0], { v2, transcript, callStartedAt, quoteBookable, pricedPath, noPriceMode });
  }
  const grounding = groundNewBookingAgreement({ v2, transcript, callStartedAt, allowAgentProposed: noPriceMode });
  if (!grounding.ok) return { ok: false, reason: grounding.reason };
  if (!noPriceMode) {
    const priceErr = priceGrounded(v2, transcript, terms.quoted);
    if (priceErr) return { ok: false, reason: priceErr };
    return { ok: true, reason: 'dictated_booking_grounded', mode: grounding.mode };
  }
  return { ok: true, reason: 'assessment_booking_grounded', mode: grounding.mode, assessment: true };
}

module.exports = { commercialDictatedBookingGrounded, outboundStaffIdentityProven, priceDiscussed, declinedQuoteFreeAssessment };
