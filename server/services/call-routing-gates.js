const crypto = require('crypto');

function computeAppointmentIdempotencyKey({
  callLogId,
  schedulingStatus,
  confirmedStartAt,
  primaryServiceCategory,
  addressHash,
}) {
  const parts = [
    'call-pipeline-v2',
    callLogId || 'unknown',
    schedulingStatus || 'unknown',
    confirmedStartAt || 'no-confirmed-start',
    primaryServiceCategory || 'unknown-service',
    addressHash || 'unknown-address',
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 64);
}

function computeAddressHash(serviceAddress) {
  if (!serviceAddress) return null;
  const parts = [
    (serviceAddress.street_line_1 || '').toLowerCase().trim(),
    (serviceAddress.city || '').toLowerCase().trim(),
    (serviceAddress.postal_code || '').trim(),
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

// opts.impliedConsent (gated, INBOUND calls only): a customer who called US,
// requested service, and agreed to a time has an established business
// relationship and implied consent for a TRANSACTIONAL confirmation (not
// marketing). A do-not-contact request always overrides. Owner directive
// 2026-07-10: don't hold an inbound booker's confirmation over a missing
// explicit "yes you can text me."
function checkTcpaConsent(extraction, opts = {}) {
  if (!extraction || !extraction.consent) {
    return opts.impliedConsent
      ? { canSms: true, canEmail: true, reason: 'implied_consent_inbound' }
      : { canSms: false, canEmail: true, reason: 'no_consent_data' };
  }

  const consent = extraction.consent;

  if (consent.do_not_contact_request === true) {
    return { canSms: false, canEmail: false, reason: 'do_not_contact_requested' };
  }

  if (consent.sms_consent_given === true) {
    return { canSms: true, canEmail: true, reason: 'sms_consent_given' };
  }

  if (opts.impliedConsent) {
    return { canSms: true, canEmail: true, reason: 'implied_consent_inbound' };
  }

  return { canSms: false, canEmail: true, reason: 'sms_consent_not_given' };
}

// v2-1.1.0: agent-commitment authorization (gated demotion of
// caller_not_authorized) changed what canAutoRoute can decide — the
// route_decisions migration contract requires a version bump so reprocessing
// a call writes a NEW decision row instead of being onConflict-ignored into
// the stale pre-rule one. EVERY consumer must use these constants: the
// producer and same-run outcome update take V2_DECISION_VERSION (they own
// only rows this code writes); history-spanning readers (admin review
// queues) take V2_DECISION_VERSIONS so pre-bump rows stay visible.
// v2-1.2.0: unknown-relationship callers no longer hard-block on
// caller_not_authorized, and an AV-localized in-area premise no longer
// hard-blocks a confirmed booking on address_unverified (owner ruling
// 2026-07-31) — both change what canAutoRoute can decide, so reprocessing
// must write a new decision row instead of onConflict-ignoring into the
// pre-rule one.
// v2-1.3.0: street recovery now REFUSES a PREMISE verdict whose only missing
// component is the subpremise (a resolved building given without its unit —
// address-validation/recovery.js `avMissingUnitOnly`). Such a call previously
// could recover into an accepted verdict and auto-route; it now keeps its
// address hold and lands in review. That changes what canAutoRoute can
// decide, and the producer inserts with onConflict-ignore, so without a bump
// a force-reprocess would keep the stale auto_route recommendation while the
// fresh run holds the call — corrupting the promotion metrics and any
// feedback tied to that decision row.
// Authorization, confidence and scheduling decisions changed in v2-1.5.0.
// v2-1.6.0 recognizes matching saved-address components and preserves stated
// geography through service-area validation (the change once reserved as
// 1.4, landed after 1.5). Reprocessing gets a fresh decision.
// v2-1.7.0: a linked, actively served customer's on-file address satisfies
// the four recoverable address flags on an unconfirmed call (they leave the
// verdict and the card set; onFileAddressSatisfiedFlags records them), and a
// not_confirmed verdict with no scheduling ask files no fallback card — a
// force-reprocess of an older recording can now change its blocked reasons,
// so the route_decisions key must not collide with the pre-change row.
// v2-1.8.0: a grounded agent commitment now also demotes
// commercial_requires_quote (owner ruling 2026-09-24 — Waves personnel
// dictating the booking on the recording), so a commercial call that used to
// land in review can auto-route; a force-reprocess must write a fresh
// decision row rather than onConflict-ignore into the stale needs_review one.
// v2-1.9.0: the grounded-agent-commitment sentence scan
// (hasAgentCommittedEvidence / agentCommitmentSentenceVerified in
// call-triage-flags.js) closed three false-positive gaps a local+Codex
// audit found — a sentence's SECOND (and later) conditional clause is now
// inspected instead of only the first, a declarative unavailability
// statement ("The technician is unavailable.") now poisons like an unmet-
// authorization one already did, and the "N o'clock" time matcher now
// honors an explicit trailing am/pm instead of always inferring one from
// business hours. A call whose old pass demoted caller_not_authorized or
// commercial_requires_quote on one of these shapes now stays blocked
// instead — strictly MORE conservative, never less — so a force-reprocess
// must write a fresh decision row rather than onConflict-ignore into the
// stale auto-routed one.
// v2-1.10.0: the other-sentence poisoning screen inside
// agentCommitmentSentenceVerified (call-triage-flags.js) converted from a
// blacklist to a WHITELIST (otherSentenceIsClean) — every sentence other
// than the pinned commitment must now be built entirely from the closed
// COMMITMENT_TURN_VOCAB (with a narrow conditional-clause carve-out), which
// closed three more false-positive gaps a local+Codex audit found: a
// comma-less clause whose consequent verb swallowed the real condition
// ("If we have space I'll email you."), a declarative cancellation
// ("Actually, we have to cancel."), and an implicit condition with no
// trigger word at all ("Weather permitting.", "Contingent on the
// weather."). A call whose old pass demoted caller_not_authorized or
// commercial_requires_quote on one of these shapes now stays blocked
// instead — again strictly MORE conservative, never less — so a
// force-reprocess must write a fresh decision row rather than
// onConflict-ignore into the stale auto-routed one.
// v2-1.11.0: round 3's whitelist inversion assumed a declarative naming an
// unmet authorization requirement would always fail the base vocabulary
// check on its own — but "I need him to confirm the appointment." is built
// entirely from ordinary COMMITMENT_TURN_VOCAB words (i/need/him/to/
// confirm/the/appointment), so the vocabulary early return short-circuited
// past every authorization check before it ever ran. The declarative
// poison screen (sentenceHasDeclarativePoisonVocabulary, now including the
// anchored AUTHORIZATION_NEED_RE "need <party> to <authorize>" shape) now
// runs FIRST in otherSentenceIsClean, ahead of the vocabulary early return,
// and also guards the pinned commitment sentence itself. A call whose old
// pass demoted caller_not_authorized or commercial_requires_quote on this
// shape now stays blocked instead — again strictly MORE conservative, never
// less — so a force-reprocess must write a fresh decision row rather than
// onConflict-ignore into the stale auto-routed one.
// v2-1.12.0: otherSentenceIsClean (call-triage-flags.js) converged from
// vocabulary-membership screening onto a single rule — OTHER sentences may
// not talk about scheduling AT ALL. Rounds 3-4 grew COMMITMENT_TURN_VOCAB
// to keep specific benign asides passing, and that growth itself opened
// new holes ("should"/"confirmation" happening to be vocabulary let "We
// should confirm the appointment." pass whole). A new SCHEDULING_PREDICATE_TERMS
// screen (confirm/appointment/book/schedule/visit/see-you/weekday/month/
// time-of-day/technician/available/quote/…, checked after benign topic
// phrases are stripped) now poisons any other sentence that talks about
// scheduling, independent of vocabulary membership or conditional
// structure. A call whose old pass demoted caller_not_authorized or
// commercial_requires_quote on one of these three shapes ("We should
// confirm the appointment.", "We need your confirmation of the
// appointment.", "If you need it, we will book the appointment.") now
// stays blocked instead — again strictly MORE conservative, never less —
// so a force-reprocess must write a fresh decision row rather than
// onConflict-ignore into the stale auto-routed one.
// v2-1.13.0: otherSentenceIsClean (call-triage-flags.js) picked up three
// codex round-6 fixes that change canAutoRoute's decision surface both
// ways. STRICTER: AUTHORIZATION_NEED_RE gained a second anchored
// alternative for the direct-object authorization shape ("need your okay"/
// "waiting on his approval" — no third-party "to <verb>" infinitive), so a
// call that used to demote caller_not_authorized/commercial_requires_quote
// on that shape now stays blocked. MORE PERMISSIVE (both narrow, anchored
// shapes, never open vocabulary growth): (1) REINFORCING_AFFIRMATION_RE
// recognizes a purely reinforcing other-sentence ("You're confirmed.") as
// clean before the scheduling-predicate screen, since it states no new
// scheduling fact; (2) the bare ' may ' entry in SCHEDULING_PREDICATE_TERMS
// (colliding with the modal verb) is replaced by MAY_DATE_RE, which
// recognizes "May" only in genuine date-shaped usage, so a benign aside
// using "may" as a modal ("it may go to him") no longer poisons the turn.
// A force-reprocess must write a fresh decision row rather than
// onConflict-ignore into the stale one either way.
// v2-1.14.0: otherSentenceIsClean (call-triage-flags.js) picked up two
// codex round-7 fixes. STRICTER: "should" is no longer a free token in
// BENIGN_CONDITIONAL_GLUE_WORDS (it now grounds a sentence only through
// the anchored NOTIFICATION_ROUTING_RE shape), and a new APPROVAL_REQUEST_RE
// ("get/have/wait for <possessive> okay/approval/sign off/…") joins the
// declarative-poison screen, so a call that used to demote
// caller_not_authorized/commercial_requires_quote on "We should get your
// okay." or "have to get his sign off." now stays blocked. MORE
// PERMISSIVE (a narrow, anchored extension, never open vocabulary):
// REINFORCING_AFFIRMATION_RE gained a second alternative for a direct
// past-tense reinforcement in the agent's own voice ("We confirmed your
// appointment.") — states no new scheduling fact, same as "You're
// confirmed." already covered, so it no longer poisons on "confirmed"/
// "appointment". A force-reprocess must write a fresh decision row rather
// than onConflict-ignore into the stale one either way.
// v2-1.15.0: AUTHORIZATION_NEED_RE's infinitive branch (call-triage-flags.js)
// covered only THIRD-PARTY authorization parties (him/her/them/someone/the
// owner/…); the caller themself needing to grant authorization is the same
// shape with a different pronoun. "I need YOU to okay it." named no party
// from the original list and no verb match either (a trailing object like
// "it" wasn't accounted for). Widened the party group to include
// you/us/me/you guys/y'all and added an optional trailing object after the
// verb group, same anchored shape. A call whose old pass demoted
// caller_not_authorized/commercial_requires_quote on this shape now stays
// blocked, so a force-reprocess must write a fresh decision row rather than
// onConflict-ignore into the stale one.
// v2-1.16.0: two codex round-9 P1s (call-triage-flags.js). (1) Neither
// AUTHORIZATION_NEED_RE nor APPROVAL_REQUEST_RE covered a DIRECTIVE to a
// third party to grant approval — "I will tell him to okay it." named no
// "need"/"waiting"/"get...your" trigger, and "tell" only reached the
// sentence because BENIGN_CONDITIONAL_GLUE_WORDS is consulted for every
// OTHER sentence, not just a conditional one. Added
// THIRD_PARTY_APPROVAL_DIRECTIVE_RE, the same anchored "(tell/ask/have/get)
// <party> (to)? <authorization verb> (<object>)?" shape. (2) Ordinal date
// tokens ("3rd") were admitted by the final vocabulary whitelist but never
// recognized as scheduling CONTENT by sentenceHasSchedulingPredicate, so
// "We're set for the 3rd." (a bare date, no weekday/month/"confirm" term)
// cleared every OTHER-sentence screen; the bare-digit fallback now also
// matches an ordinal suffix. MAY_DATE_RE also widened to accept "May the
// 3rd" (an optional "the" between month and day), the other common spoken
// order. Both are MORE RESTRICTIVE — they poison shapes the previous
// version let ground — so a call whose old pass demoted
// caller_not_authorized on either shape now stays blocked, and a
// force-reprocess must write a fresh decision row rather than
// onConflict-ignore into the stale one.
// v2-1.17.0 (codex round 9, 86991f9bdc): subject-led approval needs ("You
// need to okay it."), "yeah but no" reversals, and a conditional consequent
// that commits the agent ("…we'll have you down") now poison — MORE
// RESTRICTIVE.
// v2-1.18.0 (codex round 10): non-possessive approval requirements ("We
// need the okay.") now poison — MORE RESTRICTIVE; "No problem." no longer
// trips the bare-"no" screen — restores grounding the previous version lost.
// v2-1.19.0 (codex round 11): first-person approval requirements ("I need
// to okay it."), "We are (all) booked." capacity statements, and a cardinal
// date in date position ("Sunday the 10") that disagrees with the slot day
// now poison / fail binding — all MORE RESTRICTIVE, so a force-reprocess
// must write a fresh decision row rather than onConflict-ignore.
// v2-1.20.0 (codex round 12): modal subject-led approval requirements
// ("You'll need to okay it.") now poison — MORE RESTRICTIVE.
// v2-1.21.0 (codex round 13): a conditional whose consequent commits the
// agent ("If the email goes to you, we'll put you down."), "yes"/"green
// light" as approval nouns ("We need your yes."), and a standalone period
// on a bare hour ("Sunday PM at 10" binds 22:00, not the inferred 10:00)
// — the first two MORE RESTRICTIVE, the third re-binds the stated slot, so a
// force-reprocess must write a fresh decision row rather than onConflict-ignore.
// v2-1.22.0 (codex round 14): a conditional consequent is guilty unless it is
// a known-benign anchored shape ("If the email goes to you, then we are all
// set."), a delegated decision ("It's up to him."), and agent/caller-side
// modal uncertainty ("We may get you in.") now poison — all MORE
// RESTRICTIVE, so a force-reprocess must write a fresh decision row rather
// than onConflict-ignore.
// v2-1.23.0 (codex round 15): a month named by context ("We are set for
// May."), a 3-4 digit number ("set for 2027", "set for 1030"), a dangling
// conditional antecedent ("If the email goes to you." then "We're all
// set."), and a modal coordinated onto a benign routing modal ("It may go
// to him and may put you down.") now poison — all MORE RESTRICTIVE, so a
// force-reprocess must write a fresh decision row rather than onConflict-ignore.
// v2-1.24.0 (codex round 16): demonstrative approval requirements ("We need
// that okay.") and spoken day periods ("set for the morning") in OTHER
// sentences now poison — MORE RESTRICTIVE.
// v2-1.25.0 (codex round 17): a pending approval as a sentence subject ("The
// okay will come in the email.") poisons, and a lone period initial after
// the hour ("10 o'clock p.") fails binding — MORE RESTRICTIVE.
// v2-1.26.0 (codex round 18): "confirming"/"inspection" in OTHER sentences,
// a booking consequent appended after a benign "let us know if…" closer, an
// article-less pending approval ("Okay will come in the email."), and a
// topic-less pronoun routing sentence ("It should go to him.") now poison —
// MORE RESTRICTIVE.
// v2-1.27.0 (codex round 19): a subjectless ("Need to okay it.") or
// coordinated ("…get a text and need to okay it.") approval need, and a
// second conditional trigger with no consequent of its own, now poison —
// MORE RESTRICTIVE.
// v2-1.28.0 (codex round 20): an approval directive sent through a
// channel ("We'll text him to okay it.") now poisons — MORE RESTRICTIVE.
// v2-1.29.0 (codex round 21): any authorization verb after an infinitive
// "to" or a modal/future auxiliary ("…to him to okay it", "You will okay
// it.") and pending booking idioms ("Need to put you down.") now poison —
// MORE RESTRICTIVE.
// v2-1.30.0 (codex round 22): determiner-less "We need yes.", any
// "<party> in" booking idiom, a compound antecedent with a non-benign
// component, and the bare "We'll see." hedge now poison — MORE RESTRICTIVE.
// v2-1.31.0 (owner ruling 2026-09-26, after codex round 22): a non-
// conditional OTHER sentence grounds only if it is an allowlisted whole-
// sentence shape (acknowledgement, courtesy closer, let-us-know closer,
// benign document/notification send, notification routing) — vocabulary
// membership no longer clears it. Net MORE RESTRICTIVE (a few courtesy
// words outside the old vocabulary, e.g. "Have a good one.", now ground),
// so a force-reprocess must write a fresh decision row.
// v2-1.32.0 (codex round 23): a condition clause is benign only as a
// WHOLE benign routing shape (not on any topic word), and a later agent
// turn that retracts/caveats the commitment (negation, poison, change
// marker, or scheduling content not binding the same slot) holds the call
// — MORE RESTRICTIVE.
// v2-1.33.0 (codex round 24): a later same-slot sentence must be a full
// affirmative restatement ("Sunday at noon is off." holds) — MORE RESTRICTIVE.
// v2-1.34.0 (codex round 25): later CALLER turns get a rejection/caveat
// screen too ("No, Sunday does not work for me." holds) — MORE RESTRICTIVE.
// v2-1.35.0 (codex round 26): direct caller refusals ("I decline.", "I
// have to pass.") in a later turn hold the call — MORE RESTRICTIVE.
// v2-1.36.0 (codex round 27): a later caller sentence referring to the
// time/day/date must be a plain same-slot acknowledgement, and refusal verb
// stems (reject/object/refuse/decline/cancel…) hold — MORE RESTRICTIVE.
// v2-1.37.0 (owner ruling 2026-09-25, SINGLE-SENTENCE RULE, final): after 18
// Codex rounds each finding a new OTHER-sentence phrasing that slipped past
// the closed-vocabulary/allowlist screen of the round before it, a
// committing agent turn now grounds ONLY when the pinned commitment
// sentence stands ALONE in that turn — any other sentence holds the call
// for a human, with one narrow allowance for a whole OTHER sentence that
// exactly matches a tiny acknowledgement list (yes/yeah/okay/ok/alright/all
// right/perfect/great/awesome/sounds good/thank you/thanks/no problem).
// Replaces the round 3-27 other-sentence whitelist entirely — MORE
// RESTRICTIVE (a real booking with any other non-acknowledgement sentence
// in the committing turn — e.g. "Yep, it should go to him, the
// notification. We'll see you Sunday at noon." — no longer auto-books; the
// owner explicitly accepts that cost).
// v2-1.38.0 (owner ruling 2026-09-25, round 28 extension): the SAME
// single-sentence rule now applies to every turn AFTER the committing one,
// from either speaker — every later sentence must be an exact
// acknowledgement/closer match (the committing-turn list plus bye/goodbye/
// have a good day/have a great day/you too/thank you so much/talk to you
// then/see you then) or the call holds for a human. Replaces the round
// 23-27 later-turn term lists and same-slot-restatement carve-out entirely
// — MORE RESTRICTIVE (ordinary wrap-up like "Can I get your email address?"
// or "Our technician will text you when he's on the way." in a later turn
// no longer grounds; only a bare acknowledgement/closer does).
// v2-1.39.0: an acknowledgement/closer sentence may be SEVERAL listed
// phrases back to back ("Okay, thank you.", "Alright, bye.") — LESS
// restrictive than v2-1.38.0's single-exact-phrase match (every token must
// still be a listed phrase, so no withdrawal/condition can ride along); a
// force-reprocess writes a fresh decision row.
// v2-1.40.0 (codex round 29): a question-marked acknowledgement ("Okay?",
// "Yes?") around the commitment or in a later turn never qualifies — MORE
// RESTRICTIVE.
// v2-1.41.0 (codex round 30): Unicode question marks mark a sentence
// interrogative; "for"/"on" put a lone cardinal in date position (both MORE
// restrictive); "in the morning"/"in the afternoon" are parsed as the
// stated period (grounds an explicit booking v2-1.40.0 held).
// v2-1.42.0 (codex round 31): a lone number must sit in hour or date
// position to bind; a spoken day period must contain the slot hour — MORE
// RESTRICTIVE.
// v2-1.43.0 (codex round 32): "a.m."/"p.m." collapse keeps the sentence
// break before a new capitalized non-calendar word ("10 a.m. Okay.") —
// grounds a booking v2-1.42.0 held.
// v2-1.44.0: a real_estate_agent/lender arranging a WDO inspection with a
// confirmed time is an authorized caller (owner ruling 2026-09-26,
// isAuthorizedWdoArrangerBooking) — caller_not_authorized is no longer raised
// for that shape, so a force-reprocess of such a call can move from review to
// auto-route and must write a fresh decision row.
// v2-1.45.0: fail-open booking applies to OUTBOUND calls too (owner
// directive 2026-09-26: every call-agent rule works the same for both
// directions), so a force-reprocess of an outbound call can move from
// review to auto-route and must write a fresh decision row. (v2-1.44.0 is
// the lender/realtor WDO arranger contract, #4890.)
// v2-1.47.0 (codex #4890 post-merge review P1, follow-up to the v2-1.44.0
// arranger contract): isWdoInspectionRequest now requires INSPECTION/report
// identity and rejects any treat/tent/fumigate/bait/Termidor/remediation
// wording on specific_service_name, failing closed on anything ambiguous —
// a lender/realtor call the model itself labels "WDO Treatment Service" no
// longer clears caller_not_authorized. MORE RESTRICTIVE (a force-reprocess
// of such a treatment-shaped call can move from auto-route back to review
// and must write a fresh decision row); an actual WDO-inspection arranger
// call is unaffected. (v2-1.46.0 is reserved by #4919, in review at the
// time of this change.)
// v2-1.48.0: a home_buyer (schema 1.15.0) ordering their own WDO inspection
// with a confirmed time is an authorized caller, same as the v2-1.44.0
// lender/realtor contract (owner ruling 2026-09-26, "WDO buyers").
// caller_not_authorized is no longer raised for that shape, so a
// force-reprocess of such a call can move from review to auto-route and must
// write a fresh decision row. Every other home_buyer request still carries
// the ask.
// v2-1.49.0: a family_member (schema 1.18.0) booking service at their
// relative's home with a confirmed time is an authorized caller, for ANY
// service type (owner ruling 2026-09-28, isAuthorizedFamilyMemberBooking).
// caller_not_authorized is no longer raised for that shape, so a
// force-reprocess of a call an earlier pass blocked on it (e.g. call
// f5a54dbd) can move from review to auto-route and must write a fresh
// decision row. An unconfirmed family_member call, or a spouse_partner
// booking at their OWN household, still carries the ask exactly as before.
// v2-1.50.0: a NEW booking's start hour agreed without AM/PM ("can we plan
// on 2 o'clock?" / "Sure.") is confirmed at its business-hours reading (7-11
// morning; 12 and 1-6 afternoon), as reschedules already were (owner
// decision 2026-09-29; live miss: call 4de755e1). The extraction contract
// (prompt v18) now returns confirmed for such a call, so a force-reprocess of
// one an earlier pass parked on not_confirmed can move to auto-route and must
// write a fresh decision row. A stated period that conflicts with the
// reading, approximations, alternatives and offers stay unconfirmed.
// v2-1.52.0 (owner ruling 2026-12-08): inbound staff-dictated commercial
// bookings with a stated one-time price range now clear commercial_requires_quote
// at the higher end of the quoted range, and commercial quote bookability reads
// concrete one-time V2 services directly when V1 extraction is retired.
// v2-1.53.0 (owner ruling 2026-12-14): commercial assessment bookability and
// residential whole-structure unit waivers read concrete single-service V2
// extractions directly when V1 extraction is retired, with unit-designator and
// partial-building occupancy safeguards.
// v2-1.54.0 (owner ruling 2026-12-18 "go all", Phase 0): single-property
// known callers stating agreeing locality + landmark commentary (no street,
// no conflicting digits/town) reuse their validated on-file home, open
// residential prospects beyond new_lead earn server-validated addressOnly
// trust, and live human-booked confirmed on-the-hour visits no longer block
// on after_hours_emergency.
const V2_DECISION_VERSION = 'v2-1.54.0';
const V2_DECISION_VERSIONS = ['v2-1.0.0', 'v2-1.1.0', 'v2-1.2.0', 'v2-1.3.0', 'v2-1.4.0', 'v2-1.5.0', 'v2-1.6.0', 'v2-1.7.0', 'v2-1.8.0', 'v2-1.9.0', 'v2-1.10.0', 'v2-1.11.0', 'v2-1.12.0', 'v2-1.13.0', 'v2-1.14.0', 'v2-1.15.0', 'v2-1.16.0', 'v2-1.17.0', 'v2-1.18.0', 'v2-1.19.0', 'v2-1.20.0', 'v2-1.21.0', 'v2-1.22.0', 'v2-1.23.0', 'v2-1.24.0', 'v2-1.25.0', 'v2-1.26.0', 'v2-1.27.0', 'v2-1.28.0', 'v2-1.29.0', 'v2-1.30.0', 'v2-1.31.0', 'v2-1.32.0', 'v2-1.33.0', 'v2-1.34.0', 'v2-1.35.0', 'v2-1.36.0', 'v2-1.37.0', 'v2-1.38.0', 'v2-1.39.0', 'v2-1.40.0', 'v2-1.41.0', 'v2-1.42.0', 'v2-1.43.0', 'v2-1.44.0', 'v2-1.45.0', 'v2-1.47.0', 'v2-1.48.0', 'v2-1.49.0', 'v2-1.50.0', 'v2-1.51.0', 'v2-1.52.0', 'v2-1.53.0', 'v2-1.54.0'];

// Columns a later pass REFRESHES on an existing route_decisions row. The audit
// key (call, version, mode, recording) used to make a reprocess a no-op
// (ON CONFLICT DO NOTHING), so a pass that decided DIFFERENTLY — a dark gate
// flipped on or off, a rule changed without a version bump — left the first
// pass's recommendation, blocked reasons and created_at standing, and every
// "newest decision per call" reader (admin-triage's DISTINCT ON ... created_at
// DESC, the feedback and resolution readers) kept showing the superseded
// verdict. A version bump only papered over that for ONE flip direction. The
// write now refreshes the DECISION columns and created_at on conflict, so the
// newest row for a call/mode/recording is always the latest pass, whatever the
// version. Outcome linkage (created_scheduled_service_id, sms_enqueued) is
// deliberately NOT refreshed: a booking made by an earlier pass still exists,
// and a held reprocess must not orphan it.
const ROUTE_DECISION_REFRESH_COLUMNS = [
  'validator_recommendation',
  'final_action_taken',
  'blocked_reasons',
  'allowed_reasons',
  'ai_validation_model',
  'ai_validation_prompt_version',
  'ai_validation_schema_version',
  'created_at',
];

// REVISIONS of a reviewed decision. A row a human has reviewed is never
// mutated, but every later pass must still have ONE writable row that records
// its decision AND its later outcome (codex #5377 r4 / r7 / r8 P1). A decision's
// FAMILY is its base version row plus one '+r1' revision (distinct audit key,
// varchar(30) safe): the pass writes the family's UNREVIEWED member — the base
// when nothing is reviewed, else the other member — whatever its verdict, and
// the same-run outcome update lands on that row. route_feedback is unique per
// call (one current verdict, re-review repoints it), so at most ONE member is
// reviewed at a time and base + one revision always suffice. Bounded so every
// revision version is enumerable for the history-spanning readers
// (V2_DECISION_VERSIONS_WITH_REVISIONS). Independent of any one gate.
const ROUTE_DECISION_MAX_REVISIONS = 1;
const routeDecisionRevisionVersion = (baseVersion, n) => `${baseVersion}+r${n}`;
const routeDecisionRevisionVersions = (baseVersion) => Array.from(
  { length: ROUTE_DECISION_MAX_REVISIONS }, (_, i) => routeDecisionRevisionVersion(baseVersion, i + 1),
);
// A decision version and every revision of it.
const routeDecisionFamilyVersions = (baseVersion) => [baseVersion, ...routeDecisionRevisionVersions(baseVersion)];
const V2_DECISION_VERSIONS_WITH_REVISIONS = V2_DECISION_VERSIONS.flatMap(routeDecisionFamilyVersions);

// THE join every reader uses to attach a route_feedback verdict to a
// route_decisions row (codex #5377 r8 + r9 P1). A verdict attaches ONLY to the
// row it points at (or, for a legacy verdict, when it carries no decision link).
// There is deliberately NO sibling inheritance: a later pass writes the family's
// other row (see upsertRouteDecision), and that row is a new decision nobody has
// judged — even when its recommendation and reasons repeat the judged one, the
// extraction behind it (name, service, address, slot, model, prompt, schema) can
// differ, and a verdict on the old row must not vouch for it. So the inbox shows
// it unreviewed, which is correct. One shared helper so every reader stays in
// lockstep. Pure SQL text (no bindings) over the aliases given, so it drops into
// a knex joinRaw. Nothing here writes: reviewed rows are never mutated.
function routeFeedbackJoinCondition(decisionAlias = 'route_decisions', feedbackAlias = 'route_feedback') {
  const d = decisionAlias;
  const f = feedbackAlias;
  return `${f}.call_log_id = ${d}.call_log_id AND (${f}.route_decision_id IS NULL OR ${f}.route_decision_id = ${d}.id)`;
}
// `query` already selects FROM route_decisions (alias `decisionAlias`).
function leftJoinRouteFeedback(query, decisionAlias = 'route_decisions') {
  return query.joinRaw(`LEFT JOIN route_feedback ON ${routeFeedbackJoinCondition(decisionAlias, 'route_feedback')}`);
}
function innerJoinRouteFeedback(query, decisionAlias = 'route_decisions') {
  return query.joinRaw(`JOIN route_feedback ON ${routeFeedbackJoinCondition(decisionAlias, 'route_feedback')}`);
}

// EVERY writer of route_decisions takes the CALL row lock first, then the decision
// rows (codex #5446 r1 + r2 P1): FOR UPDATE on the decision rows that exist now
// cannot stop another writer INSERTING a new decision row, so the verdict writers
// (withLockedRouteDecisions) lock the call and every route_decisions writer must
// too, in the same order: call_log -> route_decisions. The writers:
//   - upsertRouteDecision      (both processor lanes; insert + refresh)
//   - updateUnreviewedRouteDecisions (the same-run outcome update; also the refresh)
//   - insertRouteDecisionLocked (the legacy shadow decision writer and the backfill)
async function lockCallRow(trx, callLogId) {
  return trx('call_log').where({ id: callLogId }).forUpdate().first('id');
}

// A route_decisions INSERT that honors the lock order above: lock the call row,
// then insert (targetless, rolling-deploy safe, exactly as every writer does).
// Returns the inserted rows (`returning`) or [].
async function insertRouteDecisionLocked(conn, payload, { returning = null } = {}) {
  return conn.transaction(async (trx) => {
    await lockCallRow(trx, payload.call_log_id);
    const q = trx('route_decisions').insert(payload).onConflict().ignore();
    return returning ? q.returning(returning) : q;
  });
}

// The revision of a decision row as the database sees it: Postgres's `xmin`
// system column (the id of the transaction that last wrote the row). It changes on
// EVERY update of the row — a reprocess refresh, the same-run outcome update, any
// later writer — without anyone remembering to bump a column, and needs no
// migration. Cast to text so it survives the driver (xid is not a JS number).
// Equality only; a frozen tuple reads as 2, which only ever errs toward a 409.
const ROUTE_DECISION_XMIN_TEXT = 'route_decisions.xmin::text';
const ROUTE_DECISION_REVISION_SQL = `${ROUTE_DECISION_XMIN_TEXT} AS revision`;

// The decisions the auto-routed review LISTS and judges: one definition for the
// list query (routeDecisionsListedScope, SQL) and the verdict writer's pick of the
// current decision (isListedRouteDecision, JS), so they cannot disagree (codex
// #5446 r2 P2).
const LISTED_ROUTE_DECISION_MODE = 'enforce';
const isListedRouteDecision = (row) => !!row && row.mode === LISTED_ROUTE_DECISION_MODE
  && V2_DECISION_VERSIONS_WITH_REVISIONS.includes(row.decision_version);
function routeDecisionsListedScope(query) {
  return query.whereIn('decision_version', V2_DECISION_VERSIONS_WITH_REVISIONS).where('mode', LISTED_ROUTE_DECISION_MODE);
}

// Every write to an existing route_decisions row (the refresh above and the
// processor's same-run outcome update) skips a row a human has reviewed:
// route_feedback points at the row by id and calibration joins the row's
// CURRENT action, reasons and outcome to the verdict (codex #5371 r6 + r7 P1).
// The predicate alone is NOT enough (codex #5371 r9 P1): under READ COMMITTED a
// verdict can commit between the predicate and the UPDATE landing. Every
// mutation therefore goes through updateUnreviewedRouteDecisions, which takes
// the row lock first, and every route_feedback writer takes the SAME row lock
// (withLockedRouteDecisions) before it inserts, so the two are serialized on the
// route_decisions row: whichever gets the lock first wins, and the other sees
// its result (a refresh after a verdict finds the feedback and skips; a verdict
// after a refresh attaches to the refreshed row it now reads).
function excludeReviewedDecisions(query, conn) {
  return query.whereNotExists(function reviewed() {
    this.select(conn.raw('1')).from('route_feedback').whereRaw('route_feedback.route_decision_id = route_decisions.id');
  });
}

// A scope value that is an ARRAY matches any of its members (the processor's
// outcome update names a decision's whole revision family).
function applyRouteDecisionScope(query, scope) {
  for (const [col, val] of Object.entries(scope)) {
    if (Array.isArray(val)) query.whereIn(col, val); else query.where(col, val);
  }
  return query;
}

// Lock the route_decisions rows matching `scope`, then update those of them a
// human has not reviewed. Must run inside a transaction (`trx`) so the lock
// spans both statements; the second statement takes a fresh READ COMMITTED
// snapshot after the lock is granted, so a verdict committed while this waited
// is seen by the NOT EXISTS predicate. Returns rows updated.
async function updateUnreviewedRouteDecisions(trx, scope, patch) {
  // Call row first, like every route_decisions writer (lockCallRow).
  if (scope.call_log_id && !Array.isArray(scope.call_log_id)) await lockCallRow(trx, scope.call_log_id);
  const locked = await applyRouteDecisionScope(trx('route_decisions'), scope).forUpdate().select('id');
  if (!locked.length) return 0;
  return excludeReviewedDecisions(
    trx('route_decisions').whereIn('id', locked.map((r) => r.id)).update(patch),
    trx,
  );
}

// The ONLY door for route_feedback writes: locks the call's route_decisions rows
// FOR UPDATE inside a transaction, hands the locked rows to `fn(trx, rows)`, and
// commits. `fn` picks the decision the verdict attaches to (from the rows it now
// holds the lock on, so they cannot change underneath it) and writes the
// route_feedback row on `trx`. Optional narrowing: `decisionId` (a specific row
// the reviewer named) and `mode`.
async function withLockedRouteDecisions(conn, { callLogId, decisionId = null, mode = null }, fn) {
  return conn.transaction(async (trx) => {
    // Lock the CALL row first (codex #5446 r1 P1): FOR UPDATE on the decision rows
    // that exist now cannot stop a reprocess from INSERTING a new decision row (a
    // new version or recording key) after this snapshot, and a displayed-decision
    // check against a stale snapshot would pass. The fenced upsertRouteDecision
    // takes call_log FOR UPDATE before it touches route_decisions, so every writer
    // serializes on the call, in the same order: call_log -> route_decisions.
    await lockCallRow(trx, callLogId);
    const q = trx('route_decisions').where({ call_log_id: callLogId }).forUpdate();
    if (decisionId) q.where({ id: decisionId });
    if (mode) q.where({ mode });
    // + the revision (xmin), read under the lock, for the displayed-revision check
    const rows = await q.select('*', trx.raw(ROUTE_DECISION_REVISION_SQL));
    return fn(trx, rows);
  });
}

// Which decision does a verdict attach to? The reviewer judged a DISPLAYED
// decision; a reprocess since the page loaded may have written a newer one, and a
// verdict silently landing on it would judge a decision nobody looked at. Called
// with the call's decision rows AFTER the row lock (withLockedRouteDecisions) and
// `newestOf(rows)` (each reader's own "the current decision" pick):
//   - no displayed id (an older client): today's behavior, the newest row;
//   - the displayed row is not among the locked rows: { missing: true };
//   - the displayed row is no longer the newest (or is a different decision than
//     the one the pick names): { stale: true } — the caller answers 409 and the
//     client reloads;
//   - the displayed row's REVISION moved: a decision row is updated IN PLACE after
//     it is displayed — a reprocess refresh (same id; action, reasons replaced) or
//     the same-run outcome update (booked / skipped) — so the id alone cannot tell
//     the reviewer's evidence from a changed one. The client sends the `revision`
//     (xmin) it displayed and a different one under the lock is { stale: true }
//     too. Absent (an older client): the id check alone;
//   - otherwise the displayed row.
function resolveDisplayedRouteDecision(rows, displayedId, newestOf, displayedRevision = null) {
  const newest = newestOf(rows) || null;
  if (!displayedId) return { decision: newest };
  const shown = rows.find((r) => r.id === displayedId);
  if (!shown) return { missing: true };
  if (!newest || newest.id !== shown.id) return { stale: true, decision: newest };
  if (displayedRevision && String(shown.revision) !== String(displayedRevision)) return { stale: true, decision: newest };
  return { decision: shown };
}
const STALE_ROUTE_DECISION = 'STALE_ROUTE_DECISION';

// Insert-or-refresh, so the INSERT stays TARGETLESS (ON CONFLICT DO NOTHING
// names no constraint: tolerant of BOTH the legacy three-column constraint and
// the recording-keyed index during a rolling deploy, Codex #3736 r9 P1 —
// Postgres cannot do a targetless DO UPDATE). Everything after it is ONE
// FAMILY RULE under the row lock (codex #5377 r4 / r7 / r8 P1): read the
// decision's family (base + '+r1') FOR UPDATE — every route_feedback writer
// takes the same row lock, so a verdict cannot land mid-write — find the
// REVIEWED member (route_feedback is one verdict per call: at most one), and
// write the OTHER one: the base when nothing (or the revision) is reviewed, else
// the revision, insert-or-refresh, WHATEVER the pass's verdict. A reviewed row
// is never touched. So every pass has exactly one writable row that records its
// decision and, later, its outcome; that row is a new, unreviewed decision (a
// verdict attaches only to the row it points at: routeFeedbackJoinCondition).
// `fence` ({ callLogId, processingToken }) makes ALL of it conditional on this
// pass still owning the call's processing_token: the ownership row is locked FOR
// UPDATE and re-read in the same transaction as the writes (the processor's own
// fence shape), so a superseded worker can neither insert a first decision nor
// overwrite a newer pass's (codex #5371 r8 P1). A fence that was ASKED FOR but is
// incomplete fails closed: nothing is written. The unfenced path runs in a
// transaction too: the row lock needs one.
// Returns 1 (written) / null (fence not held: nothing written). `out`, when
// given, receives `decisionVersion`: the version of the row this pass wrote (null
// only on a lost fence) — the same-run outcome update targets it.
async function upsertRouteDecision(conn, decision, fence = null, out = null) {
  const report = (version) => { if (out) out.decisionVersion = version; };
  const write = async (c) => {
    // Call row first (lockCallRow): the unfenced path (audit/backfill) takes the
    // lock too; the fenced path already holds it from the ownership read below.
    await lockCallRow(c, decision.call_log_id);
    await c('route_decisions').insert(decision).onConflict().ignore();
    const base = decision.decision_version;
    const scope = { call_log_id: decision.call_log_id, mode: decision.mode, recording_sid: decision.recording_sid };
    const family = await applyRouteDecisionScope(c('route_decisions'), { ...scope, decision_version: routeDecisionFamilyVersions(base) })
      .forUpdate().select('*');
    const ids = family.map((r) => r.id);
    const reviewedIds = new Set(ids.length
      ? (await c('route_feedback').whereIn('route_decision_id', ids).select('route_decision_id')).map((r) => r.route_decision_id)
      : []);
    const reviewed = family.find((r) => reviewedIds.has(r.id)) || null;
    const target = reviewed && reviewed.decision_version === base ? routeDecisionRevisionVersion(base, 1) : base;
    const existing = family.find((r) => r.decision_version === target);
    if (existing) {
      const refresh = {};
      for (const col of ROUTE_DECISION_REFRESH_COLUMNS) refresh[col] = decision[col];
      await c('route_decisions').where({ id: existing.id }).update(refresh);
    } else {
      await c('route_decisions').insert({ ...decision, decision_version: target }).onConflict().ignore();
    }
    report(target);
    return 1;
  };
  if (!fence) return conn.transaction(write);
  if (!fence.callLogId || !fence.processingToken) { report(null); return null; }
  return conn.transaction(async (trx) => {
    const owned = await trx('call_log')
      .where({ id: fence.callLogId })
      .where('processing_token', fence.processingToken)
      .forUpdate()
      .first('id');
    if (!owned) { report(null); return null; }
    return write(trx);
  });
}

function buildRouteDecision({
  callLogId,
  extraction,
  finalTriageFlags,
  routingResult,
  action,
  mode = 'enforce',
  recordingSid = null,
}) {
  const scheduling = extraction?.scheduling || {};
  const confidence = extraction?.confidence || {};

  return {
    call_log_id: callLogId,
    decision_version: V2_DECISION_VERSION,
    mode,
    // The recording this decision was derived from is part of the audit
    // key: a replaced recording's pass writes its OWN row instead of
    // colliding with (and then updating) the discarded audio's decision.
    recording_sid: recordingSid || '',
    validator_recommendation: routingResult?.allowed
      ? (scheduling.status === 'confirmed' ? 'auto_create_appointment' : 'upsert_customer_only')
      : 'needs_review',
    final_action_taken: action,
    // Only ACTUAL vetoes reach the audit record (codex round-5 P2 +
    // round-7 P2). Two failure modes to avoid:
    //   - the central gates return reasons that are not triage flags
    //     (address_not_validated / off_hour_start) — the reason itself is
    //     the veto and must lead;
    //   - a call held on a hard flag can simultaneously carry ADVISORY
    //     flags (prior_complaint_unresolved, competing_quotes_active, an
    //     unknown model flag). finalTriageFlags contains those too, so
    //     serializing it recorded advisories as vetoes and the AI feedback
    //     aggregation counted them as such. The triage_flags path uses
    //     routingResult.appointmentBlockingFlags — exactly the flags that
    //     blocked. Central-gate and scheduling returns carry no blocking
    //     flags by construction (the flag stage passed), so they fall back
    //     to [] — never to finalTriageFlags.
    blocked_reasons: JSON.stringify(
      routingResult?.allowed
        ? []
        : [
          ...(routingResult?.reason && routingResult.reason !== 'triage_flags' ? [routingResult.reason] : []),
          // Fallback when appointmentBlockingFlags is absent: a named
          // NON-flag reason (central gates, low_confidence, scheduling)
          // means the flag stage passed — record nothing extra. No reason
          // at all is the legacy shape some callers/tests still produce —
          // keep its historical finalTriageFlags behavior.
          ...(routingResult?.appointmentBlockingFlags
            ?? (routingResult?.reason && routingResult.reason !== 'triage_flags' ? [] : finalTriageFlags)),
        ],
    ),
    allowed_reasons: JSON.stringify(routingResult?.allowed ? ['all_gates_passed'] : []),
    ai_validation_model: extraction?.meta?.extraction_model || null,
    ai_validation_prompt_version: extraction?.meta?.extraction_prompt_version || null,
    ai_validation_schema_version: extraction?.meta?.schema_version || null,
    created_at: new Date(),
  };
}

// The filing-time snapshot of WHAT and WHERE the caller asked for — the
// evidence sweep matches later bookings (scheduling_window) and delivered
// estimates (quote_scope) against THIS, never the call's rolling
// ai_extraction_enriched: a force-reprocess overwrites that while the open
// card keeps its original ask.
function askSnapshot(extraction) {
  const request = extraction?.service_request || {};
  const address = extraction?.property?.service_address || {};
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    // The requested categories (primary + secondaries), the specific
    // catalog service the caller named (a coarse category — pest_general
    // for a flea treatment — is not the ask, and a generic booking in that
    // category must not answer it), and the cadence asked for (a recurring-
    // plan inquiry and a one-time request both reduce to the same category,
    // and a one-time booking must never answer the plan ask).
    requested_service_categories: [request.primary_service_category, ...list(request.secondary_categories)].filter((c) => text(c)),
    requested_specific_service: text(request.specific_service_name),
    requested_service_intent: text(request.service_intent),
    // WHERE the caller asked for service: the sweep's same-customer booking
    // arm applies only when the ask named no address or exactly the on-file
    // one.
    requested_address: {
      street_line_1: address.street_line_1 ?? null,
      street_line_2: address.street_line_2 ?? null,
      city: address.city ?? null,
      postal_code: address.postal_code ?? null,
      raw_text: address.raw_text ?? null,
      // The OTHER properties the call named: how many, and each one with a
      // street as the sweep's readings — a two-property ask is judged
      // property by property, and a named property the snapshot cannot
      // read fails closed (codex r24 P2).
      additional_properties: list(extraction?.property?.additional_properties).length,
      additional: list(extraction?.property?.additional_properties)
        .filter((p) => p && typeof p === 'object' && text(p.street_line_1))
        .map((p) => ({ street_line_1: text(p.street_line_1), street_line_2: p.street_line_2 ?? null, city: p.city ?? null, postal_code: p.postal_code ?? null, raw_text: p.raw_text ?? null })),
    },
  };
}

// The on-file address a card snapshots (see buildTriageItem.onFileAddress):
// the customers columns by name, or null without a street.
function onFileAddressSnapshot(a) {
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (!a || typeof a !== 'object' || !text(a.address_line1)) return null;
  return { address_line1: text(a.address_line1), address_line2: text(a.address_line2), city: text(a.city), zip: text(a.zip) };
}

// secondary_contact_captured items are only useful if the row carries the
// contact to confirm. Several sites insert this flag (the enforce-mode
// deterministic-flags loop first, the processor's payload-rich insert
// second) and the open-row unique index makes the FIRST insert win — so
// attach the extraction's own secondary_contact here, where every insert
// site flows through, instead of relying on the caller to pass it.
function secondaryContactPayload(extraction) {
  if (!extraction?.secondary_contact) return {};
  return {
    secondary_contact: extraction.secondary_contact,
    // Full multi-party list (1.4.0) so the card shows EVERY named party.
    ...(Array.isArray(extraction?.secondary_contacts) && extraction.secondary_contacts.length > 1
      ? { secondary_contacts: extraction.secondary_contacts }
      : {}),
    // 4th+ parties exist beyond the array — cue the office to re-listen.
    ...(extraction?.other_parties_mentioned === true ? { other_parties_mentioned: true } : {}),
  };
}

// GATE_CALL_PREPAY_CHOICE: the plan the caller chose on the call (service_request.billing_choice), so the office
// card says "Caller chose annual prepay". Nothing is added with the gate off or when the call named no plan.
function billingChoiceSnapshot(extraction) {
  if (!require('../config/feature-gates').callPrepayChoiceLive()) return {};
  const choice = require('./call-prepay-choice').billingChoiceOf(extraction);
  return choice ? { billing_choice: choice } : {};
}

// Scheduling-shaped cards carry the model's captured window fields so the
// office can book "Tuesday, first slot" from the card instead of re-listening
// to the recording — plus the filing-time service snapshot, so the
// evidence sweep matches later bookings (scheduling_window) and delivered
// quotes against what THIS call asked for, never the rolling extraction.
function schedulingWindowSnapshot(extraction) {
  const s = extraction.scheduling;
  return {
    status: s.status ?? null,
    confirmed_start_at: s.confirmed_start_at ?? null,
    requested_date_range_start: s.requested_date_range_start ?? null,
    requested_date_range_end: s.requested_date_range_end ?? null,
    preferred_time_of_day: s.preferred_time_of_day ?? null,
    // Days the caller EXCLUDED from the requested range ("Tuesday to
    // Thursday, not Wednesday"): a booking on one does not answer the ask
    // (codex r16 P1).
    blackout_dates: Array.isArray(s.blackout_dates) ? s.blackout_dates.filter((d) => typeof d === 'string' && d.trim()) : [],
    callback_window_start: s.callback_window_start ?? null,
    callback_window_end: s.callback_window_end ?? null,
    scheduling_notes_raw: s.scheduling_notes_raw ?? null,
    ...askSnapshot(extraction),
    ...billingChoiceSnapshot(extraction),
  };
}
const SCHEDULING_PAYLOAD_FLAGS = new Set([
  'not_confirmed', 'confirmed_without_start_time', 'ambiguous_scheduling',
  'reschedule_or_cancel', 'cancellation_request',
  'existing_appointment_coordination', 'auto_booking_skipped_after_approval',
  // The off-hour card's whole job is to show the agreed time so the office
  // can place it on an hour boundary — it needs the scheduling payload.
  'off_hour_start',
  // The authorization card keeps its filing-time scheduling status: the
  // evidence sweep must never clear it while the call's CONFIRMED
  // appointment is still unbooked, and a reprocess can rewrite the
  // rolling extraction's status underneath the open card.
  'caller_not_authorized',
  // Address-review cards too: when a confirmed call is held solely on its
  // address card, the sweep's completed-visit rule must keep the card
  // until a booking answers the snapshotted ask.
  'missing_service_address', 'low_confidence_address', 'address_unverifiable',
  'address_unverified', 'address_validation_unavailable',
  'address_not_validated',
  // The house-number disagreement card holds a confirmed booking too (the
  // processor's booking hold), so it carries the ask the booking must
  // answer before the sweep may close it (pre-push audit P1 on #4666).
  'on_file_house_number_conflict',
  // The lender/realtor WDO-arranger slot elapsed before the in-transaction
  // insert (call-recording-processor's slotElapsedAtBookingTime recheck) — the
  // office needs the agreed time it can no longer book (codex #4890
  // post-merge review P2).
  'arranger_slot_elapsed_pre_insert',
]);

// Address-review cards carry the address the call NAMED, snapshotted at
// filing: the evidence sweep proves "a visit completed at the address this
// call named" against THIS, never the call's rolling extraction columns
// (a force-reprocess rewrites those while the open card keeps its ask).
const ADDRESS_SNAPSHOT_FLAGS = new Set([
  'missing_service_address', 'low_confidence_address', 'address_unverifiable',
  'address_unverified', 'address_validation_unavailable',
  'address_not_validated',
]);
function heardAddressSnapshot(extraction) {
  const sa = extraction?.property?.service_address || {};
  return { street_line_1: sa.street_line_1 ?? null, street_line_2: sa.street_line_2 ?? null, city: sa.city ?? null, postal_code: sa.postal_code ?? null, raw_text: sa.raw_text ?? null };
}

function localityContextSnapshot(extraction, onFileAddress) {
  const prop = extraction?.property || {};
  const caller = extraction?.caller || {};
  const sa = prop.service_address || {};
  const extra = Array.isArray(prop.additional_properties) ? prop.additional_properties : [];
  const flags = Array.isArray(extraction?.triage_flags) ? extraction.triage_flags : [];
  return {
    caller_role: caller.relationship_to_property ?? null,
    subdivision_or_community: sa.subdivision_or_community ?? null,
    service_address_occupancy: prop.service_address_occupancy ?? null,
    service_address_is_primary_residence: prop.service_address_is_primary_residence ?? null,
    additional_properties_count: extra.length,
    triage_flags: flags,
    shared_phone_ambiguous: onFileAddress?.shared_phone_ambiguous ?? null,
  };
}

const LOCALITY_CONTEXT_FLAGS = new Set([
  ...ADDRESS_SNAPSHOT_FLAGS,
  ...SCHEDULING_PAYLOAD_FLAGS,
  'quote_promised',
]);

// "Ask which unit" is useless without saying which building — and the
// enforce lane files this card through the generic deterministic-flags
// loop, which passes no extraPayload. Same argument as the secondary
// contact above: attach it HERE, where every insert site flows through
// (the open-row unique index makes the first insert win). The shadow
// bridge passes its own extraPayload to override this with the LEGACY V1
// address, which is what the record holds in that mode.
// Prefer GOOGLE's resolved building over the extraction's. A verdict can
// carry `hasReplaced` (a corrected street or ZIP) alongside the missing
// subpremise, and deriveStatus returns `ambiguous` for it — so nothing
// downstream adopts the correction, and stamping the extraction would
// print the misheard street on a card whose entire job is to say WHICH
// building needs a unit (codex r17 P2). The normalized form is the
// building Google actually resolved.
function unitAskBuilding(extraction, addressValidation) {
  const sa = extraction?.property?.service_address || {};
  const n = addressValidation?.normalized || {};
  return {
    street_line_1: n.street_line_1 || sa.street_line_1 || null,
    city: n.city || sa.city || null,
    postal_code: n.postal_code || sa.postal_code || sa.zip || null,
  };
}

// Flag → the payload it carries, ONE table (codex r29 P2): every stamp
// whose flag set contains the card's flag is merged into the payload, in
// this order. Adding a card type is a row here, not a branch in the
// constructor.
const FLAG_PAYLOAD_STAMPS = [
  { flags: new Set(['secondary_contact_captured']), stamp: ({ extraction }) => secondaryContactPayload(extraction) },
  // Multi-property cards previously carried no addresses — the one surface
  // built to tell the office "there's a second property" required transcript
  // archaeology to learn WHICH property.
  { flags: new Set(['multi_property_call']),
    stamp: ({ extraction }) => (Array.isArray(extraction?.property?.additional_properties) && extraction.property.additional_properties.length
      ? { additional_properties: extraction.property.additional_properties } : {}) },
  { flags: SCHEDULING_PAYLOAD_FLAGS, stamp: ({ extraction }) => (extraction?.scheduling ? { scheduling_window: schedulingWindowSnapshot(extraction) } : {}) },
  // A promised quote is a promise about SPECIFIC services at ONE address:
  // the delivered estimate must cover those services and price that
  // address before the card closes (codex r17 P1). Same snapshot as the
  // scheduling cards, under its own key — quote cards carry no window.
  { flags: new Set(['quote_promised']), stamp: ({ extraction }) => ({ quote_scope: askSnapshot(extraction) }) },
  // The surname card's provenance evidence: the names THIS call heard, at
  // filing (codex r18 P1). The merged V1 names the surname backfill writes
  // from arrive as extraPayload.heard_name_v1 from the processor.
  { flags: new Set(['missing_last_name', 'missing_first_name']),
    stamp: ({ extraction }) => ({ heard_name: { first_name: extraction?.caller?.first_name ?? null, last_name: extraction?.caller?.last_name ?? null } }) },
  { flags: ADDRESS_SNAPSHOT_FLAGS, stamp: ({ extraction }) => ({ heard_address: heardAddressSnapshot(extraction) }) },
  { flags: LOCALITY_CONTEXT_FLAGS, stamp: ({ extraction, onFileAddress }) => ({ locality_context: localityContextSnapshot(extraction, onFileAddress) }) },
  { flags: new Set(['missing_unit_number']), stamp: ({ extraction, addressValidation }) => ({ unit_ask_building: unitAskBuilding(extraction, addressValidation) }) },
  // A hold armed because the VALID extraction said the line cannot get texts (ani_cannot_text) is marked on
  // both of its cards, so closing callback_number_needed can tell it must not release that hold.
  // A caller who ALSO disclaimed the number keeps that meaning on the callback card
  // (ownership_disclaimed): "Line can get texts" never clears it; its own Resolve does.
  { flags: new Set(['callback_number_needed', 'text_number_differs']),
    stamp: ({ extraction }) => (extraction?.caller?.ani_cannot_text === true
      ? { no_text_hold: true, ...(extraction?.caller?.caller_id_disclaimed === true ? { ownership_disclaimed: true } : {}) }
      : {}) },
];

function buildTriageItem({
  callLogId,
  flag,
  extraction,
  severity = 'blocking',
  // Flag-specific evidence merged into the payload (e.g. the as-heard vs
  // recovered street + candidate list for address flags) so the Needs Review
  // card can show WHAT to confirm, not just that something needs confirming.
  extraPayload = null,
  // The AV verdict behind this card, when the caller has one. Only the
  // unit-ask stamp reads it — see below.
  addressValidation = null,
  // The linked customer's on-file address AT FILING (the processor's
  // known-caller lookup), stamped on every card as payload.on_file_address
  // — null when the call had no linked customer with a street. The
  // evidence sweep judges "the ask named no address" and "the ask named
  // exactly the on-file one" against THIS, never the customer's current
  // columns: a record moved from property A to B after the card would
  // otherwise let a booking or estimate at B close the call's implicit
  // property-A ask (codex r29 P1). A card filed without it (the backlog)
  // gets no on-file evidence — fail closed.
  onFileAddress = null,
}) {
  const flagToCategoryMap = {
    out_of_service_area: 'out_of_service_area',
    missing_service_address: 'address_review',
    low_confidence_address: 'address_review',
    address_unverified: 'address_review',
    // Specific companion to address_unverified: AV resolved the building but
    // the unit number is missing (condo/townhome) — same review lane.
    missing_unit_number: 'address_review',
    address_validation_unavailable: 'address_review',
    // MODEL flag — fail-open books past it for a known customer, so its
    // advisory card must land in the address-review lane, not service_unknown.
    address_unverifiable: 'address_review',
    ambiguous_scheduling: 'time_ambiguous',
    reschedule_or_cancel: 'time_ambiguous',
    // Gate-rejection reason strings double as flags on the Needs Review row —
    // unmapped they filed under service_unknown, so a caller who said
    // "Tuesday, first slot" was buried with billing questions instead of
    // showing up as a booking that needs a time.
    not_confirmed: 'time_ambiguous',
    confirmed_without_start_time: 'time_ambiguous',
    // Confirmed at a :15/:30/:45 start — window_start is always HH:00:00
    // (owner rule), so the office places it on an hour boundary rather than
    // the pipeline silently rounding a time the caller was told.
    off_hour_start: 'time_ambiguous',
    // Auto-route needs a positively validated address (or a dispatch to the
    // customer's verified on-file one). Nothing to fix on the time — the
    // office confirms WHERE the visit goes.
    address_not_validated: 'address_review',
    cancellation_request: 'time_ambiguous',
    after_hours_emergency: 'time_ambiguous',
    existing_appointment_coordination: 'time_ambiguous',
    auto_booking_skipped_after_approval: 'time_ambiguous',
    existing_appointment_same_date: 'time_ambiguous',
    // Phone re-service refused because the lane already has an open free
    // callback (call-recording-processor's in-transaction lane dedupe) —
    // scheduling coordination, same review lane as the same-day hold.
    open_reservice_callback_exists: 'time_ambiguous',
    // Phone re-service held because the live-lane eligibility recheck under
    // the booking locks no longer grants the lane (plan cancelled or
    // customer deactivated since resolution) — office decides what to book.
    reservice_eligibility_lapsed: 'time_ambiguous',
    // Phone re-service held because the call's resolved property has no
    // qualifying live coverage of its own (multi-property account — the
    // account-level lane grant does not extend to an uncovered rental).
    reservice_property_uncovered: 'time_ambiguous',
    // The lender/realtor WDO-arranger's agreed slot elapsed before the
    // in-transaction insert — same review lane as the other scheduling
    // holds; the office re-books the agreed appointment (codex #4890
    // post-merge review P2).
    arranger_slot_elapsed_pre_insert: 'time_ambiguous',
    // Several live bookings plausibly match the call (same service line
    // within a day of the discussed date) — a human picks which one the
    // call belongs to instead of the AI inserting a duplicate.
    ambiguous_existing_appointment: 'time_ambiguous',
    // On-file proof was computed against a different customer than booking
    // resolved to and the call carried no street of its own (codex P1) —
    // nothing either side vouches for, so the office confirms WHERE.
    on_file_proof_customer_mismatch: 'address_review',
    // The call validated a premise on the customer's own street with a
    // DIFFERENT house number — a typo on one side or the other. Advisory:
    // the office confirms which number before an estimate or visit goes out.
    on_file_house_number_conflict: 'address_review',
    // The call was attached to a human's existing booking, so the promised
    // follow-up treatment was NOT auto-booked — the office books visit 2.
    attached_booking_followup_unbooked: 'time_ambiguous',
    auto_booking_previously_cancelled: 'time_ambiguous',
    // Pending booking created from an OUTBOUND callback — office confirms the
    // appointment (and any card/payer) before it's treated as booked.
    outbound_booking_review: 'time_ambiguous',
    multi_property_call: 'address_review',
    caller_not_authorized: 'customer_field_conflict',
    hoa_common_area_requires_approval: 'customer_field_conflict',
    commercial_requires_quote: 'customer_field_conflict',
    prior_complaint_unresolved: 'customer_field_conflict',
    sms_consent_missing: 'customer_field_conflict',
    // Booked appointment whose confirmation SMS was HELD (implied consent
    // covers only the inbound ANI and the ANI was undialable) — the office
    // confirms the number and sends the confirmation manually.
    implied_consent_non_ani_recipient: 'customer_field_conflict',
    low_extraction_confidence: 'service_unknown',
    spam_or_wrong_number: 'service_unknown',
    caller_phone_missing: 'customer_field_conflict',
    // Caller said the ANI isn't theirs (shared/office line) and gave no
    // spoken callback — same review lane as the other phone/consent asks;
    // the appointment already booked, this only gets a real number.
    callback_number_needed: 'customer_field_conflict',
    // The caller's line cannot take texts and they gave another number for texts, but
    // the call linked to an existing customer whose account phone differs — the office
    // swaps the account phone (owner ruling 2026-10-07). Advisory; filed by the processor.
    text_number_differs: 'customer_field_conflict',
    do_not_contact_requested: 'customer_field_conflict',
    lead_creation_failed: 'customer_field_conflict',
    name_email_mismatch: 'name_review',
    // Hard bounce on a call-captured email → audio re-verification proposed
    // candidates for the owner's read-back confirm (email-bounce-reverify.js).
    email_bounce_reverify: 'name_review',
    // Call-dictated email flags (call-recording-processor bridge): the card
    // carries the as-heard address, candidates, and the read-back question —
    // the same contact-confirm job as the two name_review flags above.
    email_unverified: 'name_review',
    email_invalid: 'name_review',
    // Booking proceeded WITHOUT an email (advisory, owner ruling 2026-07-31)
    // — the office collects it on the confirmation touch.
    customer_email_missing: 'name_review',
    voicemail: 'service_unknown',
    // Shadow address/identity bridge reasons (deriveCallReviewBridge).
    missing_last_name: 'name_review',
    // Booked on a last name alone (GATE_CALL_FIRST_NAME_ADVISORY) — the office
    // collects the first name; never holds the booking.
    missing_first_name: 'name_review',
    // The caller spelled their own name and the spelling differs from the name saved for
    // them (contact-dictation names section) — advisory, card-only, never an auto-write.
    name_spelling_differs: 'name_review',
    rental_or_tenant_occupied: 'customer_field_conflict',
    second_service_address: 'address_review',
    // Call-classified property roles (occupancy contradiction / primary-
    // residence flip) awaiting the office's one-click apply — the card
    // payload carries property_role_proposals (property-role-proposals.js).
    property_role_confirm: 'address_review',
    address_recovered: 'address_review',
    address_readback: 'address_review',
    secondary_contact_captured: 'customer_field_conflict',
    secondary_contact_is_existing_customer: 'customer_field_conflict', buyer_property_owner_conflict: 'customer_field_conflict',
    // A family caller named an account holder: live accounts with that exact name, for the office
    // to confirm and link the call to (call-family-name-link.js). Suggest-only.
    family_account_candidates: 'customer_field_conflict',
    shared_phone_ambiguous: 'customer_field_conflict',
    // The call linked to an existing customer via something WEAKER than the
    // phone (pre-set call.customer_id, name/context) and the caller's number
    // is not on any of that customer's phone slots — the office confirms the
    // identity and saves the number to the account if it's really them.
    caller_phone_not_on_file: 'customer_field_conflict',
    // The intake call died mid-conversation before the service address was
    // captured — the office calls the prospect back (an address-request text
    // may also have gone out; the payload says which).
    call_dropped_mid_intake: 'address_review',
    unassigned_auto_booking: 'time_ambiguous',
    // Advisory schedule-clash / time-sanity cards for AI call bookings
    // (call-recording-processor): the visit BOOKED as normal — the card
    // surfaces a cross-customer time overlap, or a transcript-parsed time
    // outside 8a–5p / on a weekend, for the office to re-slot.
    booking_time_conflict: 'time_ambiguous',
    booking_out_of_hours: 'time_ambiguous',
    // AI extraction retry budget exhausted (call-recording-processor) — the
    // call has NO extraction, so nothing downstream (lead/customer/route
    // decision) exists; this card is the only surface it gets.
    extraction_failed_permanent: 'service_unknown', card_pause_recording_truncated: 'service_unknown',
    // A second Twilio recording arrived while the row's recording was
    // load-bearing (a pass was reading it, or the call had finished) — the
    // office listens and adopts it deliberately (twilio-voice-webhook
    // parkAdditionalRecording; admin adopt-recording action).
    additional_recording: 'service_unknown',
    // The pass expected to mint a customer (named caller, phone, real
    // prospect) and the insert did not land — same lane as its lead twin,
    // and this card is the only surface the failure gets.
    customer_creation_failed: 'customer_field_conflict',
    // The caller chose annual prepay on a call the pipeline booked (call-prepay-choice.js, GATE_CALL_PREPAY_CHOICE):
    // one admin-only card with a one-tap accept of the open estimate as annual prepay.
    call_prepay_choice: 'billing_review',
    // A call booked a pest visit while the customer had an open estimate (call-phone-yes-accept.js,
    // GATE_CALL_PHONE_YES_ACCEPT), or named a distinct paying party without an active payer_id.
    call_phone_yes: 'billing_review', unresolved_billing_party: 'billing_review',
  };

  const synopsis = extraction?.meta?.call_summary || null;
  const flagPayload = Object.assign({}, ...FLAG_PAYLOAD_STAMPS
    .filter(({ flags }) => flags.has(flag))
    .map(({ stamp }) => stamp({ extraction, addressValidation, onFileAddress })));

  return {
    call_log_id: callLogId,
    category: flagToCategoryMap[flag] || 'service_unknown',
    severity,
    reason_code: flag,
    status: 'open',
    summary: synopsis,
    payload: JSON.stringify({
      flag,
      confidence: extraction?.confidence?.overall,
      // Always present (null = the call made no scheduling claim): the
      // evidence sweep's confirmed-unbooked guard fails closed on a card
      // with no status key at all.
      scheduling_status: extraction?.scheduling?.status ?? null,
      on_file_address: onFileAddressSnapshot(onFileAddress),
      ...flagPayload,
      ...(extraPayload && typeof extraPayload === 'object' ? extraPayload : {}),
    }),
    created_at: new Date(),
    updated_at: new Date(),
  };
}

// Review cards that SURVIVE a recording swap (the webhook's replace and the
// operator's adopt-recording retire the rest as superseded): the card about
// the recordings themselves, the owed dispatch-blocking unit question (human
// verdict only — AGENTS.md), and the email-review cards whose newest
// resolved disposition the first-touch release gate reads as operator
// approval and whose bounce read-back the owner owes (Codex #3764 r3 + r4).
const SUPERSEDE_KEPT_REASON_CODES = Object.freeze([
  'additional_recording',
  'missing_unit_number',
  'email_unverified',
  'email_invalid',
  'email_bounce_reverify',
  // An owed first-name capture on the call's linked customer: replacing the recording does
  // not supply the name, and a superseded (terminal) card would block re-filing it.
  'missing_first_name',
  // The phone-yes card belongs to the booked visit and the open estimate, not to the transcript (also in
  // SUPERSEDE_KEPT_CARD_SQL below, which the implausible-transcript rejection reads).
  'call_phone_yes',
  // Billing-party card holds survive recording replacement/rejection until billing is resolved.
  'unresolved_billing_party',
]);

// Owner ruling 2026-09-30: a street-level address hold's review card (the
// outbound_booking_review card whose payload.street_level_address is set) also
// survives a recording swap. It lives exactly as long as its visit is
// unconfirmed — confirm, correct or cancel resolve it — so a replacement that no
// longer books never strands the pending visit without its task. Two-valued
// (COALESCE) so an ordinary card, or one with no payload, still retires.
// The same rule keeps the owed-follow-up card the confirm hook files for such a
// hold (its skipped_reason marker): a sweep must not retire the office's task or
// make a system resolution read as "handled".
// An owed first-name card belongs to the call's linked CUSTOMER, not to the transcript:
// no transcript cleanup (swap, adopt, or an implausible-transcript rejection) closes it,
// because a terminal card blocks re-filing it (codex #5559 r13).
// The phone-yes card (GATE_CALL_PHONE_YES_ACCEPT) belongs to the booked visit and the open estimate, for the same
// reason: its sweep re-reads the yes from the new read, and closes it when the visit or the estimate is gone.
const SUPERSEDE_KEPT_CARD_SQL = "NOT ((reason_code = 'outbound_booking_review' AND COALESCE(payload->>'street_level_address', '') = 'true') OR (reason_code = 'attached_booking_followup_unbooked' AND COALESCE(payload->>'skipped_reason', '') = 'street_level_address_confirmed_follow_up_unbooked') OR reason_code = 'call_phone_yes' OR reason_code = 'unresolved_billing_party' OR reason_code = 'missing_first_name')";

module.exports = {
  SUPERSEDE_KEPT_CARD_SQL,
  excludeReviewedDecisions,
  updateUnreviewedRouteDecisions,
  withLockedRouteDecisions,
  lockCallRow,
  insertRouteDecisionLocked,
  ROUTE_DECISION_XMIN_TEXT,
  ROUTE_DECISION_REVISION_SQL,
  isListedRouteDecision,
  routeDecisionsListedScope,
  resolveDisplayedRouteDecision,
  STALE_ROUTE_DECISION,
  SUPERSEDE_KEPT_REASON_CODES,
  onFileAddressSnapshot,
  computeAppointmentIdempotencyKey,
  computeAddressHash,
  checkTcpaConsent,
  buildRouteDecision,
  upsertRouteDecision,
  ROUTE_DECISION_REFRESH_COLUMNS,
  buildTriageItem,
  V2_DECISION_VERSION,
  V2_DECISION_VERSIONS,
  V2_DECISION_VERSIONS_WITH_REVISIONS,
  ROUTE_DECISION_MAX_REVISIONS,
  routeDecisionRevisionVersion,
  routeDecisionFamilyVersions,
  routeFeedbackJoinCondition,
  leftJoinRouteFeedback,
  innerJoinRouteFeedback,
};
