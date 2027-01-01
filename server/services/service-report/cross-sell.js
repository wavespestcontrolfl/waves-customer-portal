// ============================================================
// cross-sell.js — the live service report's "add your next service" offer.
//
// Owner-approved 2026-08-11: a completed-visit report may offer the ONE next
// service family the customer doesn't have (pest ↔ lawn, then tree & shrub),
// priced by the estimator engine when the property data supports a real
// number, or as an unpriced "request a quote" CTA when it doesn't. LIVE web
// views only — the PDF is a permanent service record and carries no pricing
// by documented rule (ServiceReportDocument header). Owner ruling 2026-09-28
// ("three pillars is fine for now, yes applies there too"): the ladder push
// stops at the three pillars everywhere — termite is no longer offered as
// the fourth rung on the report card, the portal offer card, or the
// photo-triage lane's ladder pick (see OFFER_LADDER below).
//
// This module COMPOSES the two existing authorities instead of re-deciding
// anything itself:
//   - loadOwnedRecurringServiceKeys (waveguard-existing-services) answers
//     "which families does this customer already have" — catalog-authoritative
//     and fail-closed (a thrown ownership lookup suppresses the card, because
//     recommending a service the customer may already buy is the one failure
//     this feature must never produce).
//   - buildCustomerPricingResponse (customer-pricing-ai) prices the offer with
//     every money ruling already encoded: never re-price an owned service,
//     PROPERTY_DETAILS_NEEDED instead of guessing at missing measurements,
//     combined WaveGuard-tier pricing, manual-review + confidence flags.
// ============================================================

const logger = require('../logger');

// Offer families (owner matrix 2026-08-13, superseding the 08-11 first-gap
// ladder): one offer per report, never stacked. Mosquito is deliberately
// absent — it affects the price tier but never the target — and palm is
// assessment-first by catalog design (booking_enabled false), never offered.
// The full ownership matrix + identity-start rules live in
// pickOfferTarget/startFamilyForIdentity below; the test file pins every row.
// Owner ruling 2026-09-28 (applies to EVERY offer surface — the report card,
// the portal offer card, and the photo-triage lane alike, confirmed
// explicitly: "three pillars is fine for now, yes applies there too"):
// offers push the three pillars only — pest, lawn, tree & shrub. Termite
// left the ladder everywhere (it was the fourth rung, offered once a
// customer owned all three); `termite`/`termite_bait` ownership still counts
// as "has a plan, not the anchor" via offerVocabulary below, it is simply
// never the OFFER on any surface. One shared picker, ladder, and ownership
// matrix for buildReportCrossSell, buildPortalOffer / buildPortalPurchaseBasis
// / resolvePortalOfferTarget, and buildOfferForFamily (photo-triage) — they
// can never disagree about what a customer may be offered.
// Owner ruling 2026-11-21 ("let's leave tree and shrub off ... just do pest
// control and lawn care", every pushed surface): the ladder PUSHES pest and
// lawn only. Tree & shrub stays a family a customer may CHOOSE from the My
// Plan list (PURCHASE_FAMILIES) and a family the photo-triage lane may name
// (a requested target, owner-reviewed) — it is never the ladder's pick.
const OFFER_LADDER = ['pest_control', 'lawn_care'];

// What a customer may CHOOSE to add from the My Plan "Add a service" list
// (owner 2026-11-12: "let's have the rodent bait and the mosquito also added
// to it"): the ladder's three, plus mosquito and rodent bait. No surface
// PUSHES those two: the ladder above still picks the Home card and the report
// card, and buildOfferForFamily (photo triage) answers null for them as it
// always has. Termite stays out: its station installation is charged at the
// start, and a one-tap purchase charges nothing at confirm.
const PURCHASE_ONLY_FAMILIES = ['mosquito', 'rodent_bait'];
const PURCHASE_FAMILIES = [...OFFER_LADDER, 'tree_shrub', ...PURCHASE_ONLY_FAMILIES];

// Guarded-ownership families for the report's recent-report ambiguity guard
// ONLY (see guardedFamilies below) — separate from OFFER_LADDER because
// termite is no longer an offer rung on ANY surface but a recent,
// uncorroborated termite report identity is exactly as ambiguous as a
// recent pest/lawn/tree one (P0, pre-push finding on this change): the
// unseeded-next-visit gap and a just-cancelled termite plan are
// indistinguishable, so a recent uncorroborated termite report must still
// fail the whole report card closed rather than fall through to
// startFamilyForIdentity and pitch a 'start pest' card to a customer who
// may still own a termite plan.
// Tree & shrub stays guarded after leaving the ladder (2026-11-21) for the
// same reason termite did: a recent uncorroborated T&S identity is exactly as
// ambiguous about ownership as it was before.
const GUARDED_OWNERSHIP_FAMILIES = [...OFFER_LADDER, 'tree_shrub', 'termite'];

// Prompts routed through customer-pricing-ai's own SERVICE_MATCHERS so the
// offer prices exactly what the portal pricing panel would price for the same
// words — one vocabulary, no parallel matcher to drift. SHARED with the
// portal/photo-triage offer surfaces below (buildPortalOffer,
// buildOfferForFamily) — never add a family here that those surfaces should
// not also start reaching by requestedTargetKey. mosquito and rodent_bait
// are here for the My Plan purchase list alone (PURCHASE_ONLY_FAMILIES): the
// ladder never picks them and buildOfferForFamily refuses them.
const OFFER_PROMPTS = {
  pest_control: 'pest control',
  lawn_care: 'lawn care',
  tree_shrub: 'tree and shrub',
  termite: 'termite',
  mosquito: 'mosquito',
  rodent_bait: 'rodent bait stations',
};

// Card display names — stable copy, independent of pricing-ai's internal
// labels ('termite' would otherwise render as bare "Termite").
const OFFER_LABELS = {
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  tree_shrub: 'Tree & Shrub Care',
  termite: 'Termite Protection',
  mosquito: 'Mosquito Control',
  rodent_bait: 'Rodent Bait Stations',
};

// The single variant the card shows, matching the generic-prompt default the
// pricing panel auto-selects for each family (quarterly pest, 9x lawn,
// standard T&S, monthly mosquito; termite and rodent bait have exactly one
// variant). Monthly is also the one mosquito program a customer can start in
// any month: the seasonal program has no visit to book from November to
// January.
const PREFERRED_OPTION_IDS = {
  pest_control: 'pest-quarterly',
  lawn_care: 'lawn-enhanced',
  tree_shrub: 'tree-standard',
  termite: 'termite-basic',
  mosquito: 'mosquito-monthly',
  rodent_bait: 'rodent-bait',
};

// The families the My Plan list sells at more than one visit count, preferred
// first: the customer picks one there (owner 2026-12-30). Every other offer
// surface shows the preferred option alone.
const PURCHASE_CHOICES = Object.freeze({ tree_shrub: ['tree-standard', 'tree-four'] });

// Ownership vocabulary (waveguard-existing-services) spells the termite
// family 'termite_bait'; the pricing-ai offer vocabulary spells it 'termite'.
const OWNED_KEY_TO_OFFER_KEY = { termite_bait: 'termite' };

function offerVocabulary(ownedKeys = []) {
  return new Set(ownedKeys.map((key) => OWNED_KEY_TO_OFFER_KEY[key] || key));
}

// Ownership matrix (owner ruling 2026-08-13, every cell approved; termite
// rung removed 2026-09-28 on every surface — see OFFER_LADDER above) — the
// ONE picker shared by buildReportCrossSell, buildPortalOffer /
// buildPortalPurchaseBasis / resolvePortalOfferTarget, and buildOfferForFamily
// (photo-triage): they can never disagree about what a customer may be
// offered. Tree & shrub left the ladder 2026-11-21 (see OFFER_LADDER):
//   pest+lawn (with or without anything)   → NO card (referral fills the slot)
//   T&S without lawn (incl. T&S+termite)   → lawn
//   has pest                               → lawn
//   has lawn                               → pest
//   termite-only / rodent- / mosquito-only → pest
// Rule order IS the precedence: the T&S-without-lawn row deliberately beats
// the pest→lawn row (T&S+termite → lawn, not pest).
function pickOfferTarget(ownedKeys) {
  const owned = offerVocabulary(ownedKeys);
  const pest = owned.has('pest_control');
  const lawn = owned.has('lawn_care');
  const tree = owned.has('tree_shrub');
  // Owns both ladder rungs → nothing to offer (termite left 2026-09-28, tree
  // & shrub 2026-11-21; their ownership still counts as "has a plan").
  if (pest && lawn) return null;
  if (tree && !lawn) return 'lawn_care';
  if (pest) return 'lawn_care';
  if (lawn) return 'pest_control';
  // termite-only, or only non-ladder evidence (rodent, mosquito): the
  // customer has a plan but not the anchor — offer recurring pest.
  return 'pest_control';
}

// Identity-start rules (owner matrix 2026-08-13): when the customer owns
// NOTHING recurring, the offer starts the family today's report belongs to —
// a one-time lawn visit starts recurring lawn, a one-time T&S visit starts
// recurring LAWN (2026-11-21: T&S is never pushed; lawn is its ladder
// neighbour, the same answer the T&S-without-lawn ownership row gives), and
// everything else (pest, roach/flea/bed-bug specialties,
// rodent, termite, WDO, mosquito, unknown) starts recurring pest, the anchor.
// Both the T&S and the lawn wording start lawn; the T&S match still runs
// after the palm veto so "Palm Tree Injections" stays with the anchor.
function startFamilyForIdentity(row = {}) {
  const s = [row.service_key, row.service_name, row.service_type]
    .filter(Boolean).join(' ').replace(/[_-]+/g, ' ').toLowerCase();
  // Palm vetoes the tree match (pre-push P1): "Palm Tree Injections" carries
  // the tree token but palm is its own assessment-first family — same
  // palm-first ordering as waveguard-existing-services. A palm one-time
  // falls through to the default anchor like every other specialty.
  if (/\bpalms?\b/.test(s)) return 'pest_control';
  // Plurals matched explicitly (codex #3379 r1 P2): "Trees & Shrubs" and
  // "Ornamentals" are normal catalog wording, and \btree\b alone misses
  // them — the ownership classifier handles the same variants.
  if (/\b(trees?|shrubs?|ornamentals?)\b/.test(s)) return 'lawn_care';
  if (/\b(lawns?|turf)\b/.test(s)) return 'lawn_care';
  return 'pest_control';
}

// Does the price the pricer just built rest on the SAME qualifying-service
// baseline this module proved? The pricer reloads ownership itself, through
// its own membership-gated, default-scoped query — so the two can disagree
// in both directions, and each direction moves money the wrong way:
//   - MISSING: a family evidenced here but absent from the model means the
//     engine priced the offer STANDALONE instead of at the combined
//     WaveGuard tier (codex #3367 r8 P0) — the price comes out too high.
//   - UNEXPECTED: a family the model carries but the STRICT scope rejected
//     (a past or locality-less legacy row the outer load discarded before
//     scoping — reachable with GATE_AUTO_WAVEGUARD_TIER off) grants an
//     unearned combined-tier DISCOUNT (codex #3367 PR r19) — too low.
// A subset check catches only the first, so equality is the requirement.
// Compared over the QUALIFYING families alone: those are the ones that move
// the tier, and ownership is deliberately broader than qualification.
// rodent_bait joined the tier-qualifying families 2026-08-29 (owner
// directive) — a rodent plan now moves the tier, so a disagreement about it
// between the strict ownership read and the pricer's own reload prices the
// offer at the wrong tier in either direction (codex #3591 r11 P1).
// rodent_bait's membership follows the LIVE pricing_config.rodent_waveguard
// flag (codex #3591 r21 P1): with tier_qualifier off the canonical model
// loader excludes it while the broad ownership read still carries it — an
// unconditional baseline would then flag every rodent customer's report
// offer as incomplete and demote it to the unpriced CTA.
const QUALIFYING_BASELINE_CORE = ['pest_control', 'lawn_care', 'mosquito', 'tree_shrub', 'termite'];
function qualifyingBaseline() {
  let rodentQualifies = true;
  try {
    rodentQualifies = require('../pricing-engine/discount-engine').serviceCountsTowardWaveGuardTier('rodent_bait');
  } catch { rodentQualifies = true; }
  return new Set([...QUALIFYING_BASELINE_CORE, ...(rodentQualifies ? ['rodent_bait'] : [])]);
}

function qualifyingBaselineMismatch(evidencedOwnedKeys = [], modeledKeys = []) {
  const baseline = qualifyingBaseline();
  const evidenced = [...offerVocabulary(evidencedOwnedKeys)].filter((key) => baseline.has(key));
  const modeled = [...new Set(modeledKeys || [])].filter((key) => baseline.has(key));
  return {
    incomplete: evidenced.some((key) => !modeled.includes(key)),
    unexpected: modeled.some((key) => !evidenced.includes(key)),
  };
}

function pickOption(options = [], targetKey, optionId) {
  if (!options.length) return null;
  // A picked visit count is that option or nothing, never a stand-in.
  if (PURCHASE_CHOICES[targetKey]?.includes(optionId)) return options.find((option) => option.id === optionId) || null;
  return options.find((option) => option.id === PREFERRED_OPTION_IDS[targetKey])
    || options.find((option) => option.serviceKey === targetKey)
    || options[0];
}

// A price may only render when the engine stood behind it: no manual-review
// flag, not low-confidence, and a real PER-APPLICATION amount (the only
// unit the card is allowed to show — AGENTS.md per-application rule).
// Anything else demotes the card to an unpriced request-a-quote CTA — a
// fallback-derived number on a customer surface is the trap this check
// exists to close.
// scopeKeysShareLocality moved to estimate-property-linkage (PR r7) — one
// authority for the property-equality proof, shared with filterRowsToStreet.
const { scopeKeysShareLocality } = require('../estimate-property-linkage');
const { hasPresenceValue } = require('../pricing-engine/property-calculator');
const { hasGlobalVerifyFlag, hasHighPriorityDimensionFlag } = require('../lookup-confidence');
// Moved to visit-property-scope.js (codex round-5 P1) so the upcoming-visits
// card can share this exact single-premises proof instead of re-deriving
// its own (a legacy no-evidence row on a multi-property account must not
// pass sameResolvedProperty against a primary-property report just because
// the customer mirror happens to be all either side has). Same semantics as
// before the move: deliberately a PROOF of single-premises, not a search for
// a second one; an unreadable witness throws and the outer catch here
// suppresses the card, the same fail-closed posture the linked branches
// take — the card treats a throw/false differently (excludes the one
// unscoped row, not the whole card).
const { customerHasOnlyPrimaryPremises } = require('./visit-property-scope');
// The plan start offer's lookup (buildStartOffer). Its own file and its own
// entry in lookup-callers.js; the module requires nothing until it is called.
const { strictCacheOnlyPropertyLookup } = require('./start-offer-lookup');

// Stable digest of every field the card RENDERS. Key order is fixed by
// construction, so the same visible offer always hashes identically.
function offerFingerprint(payload = {}) {
  const o = payload.option || {};
  const canonical = [
    payload.serviceKey || '', payload.label || '', payload.mode || '',
    payload.relationship || '',
    o.id || '', o.label || '', o.cadence || '',
    o.perVisit == null ? '' : Number(o.perVisit).toFixed(2),
    o.waveguardTier || '', o.confidence || '',
  ].join('|');
  return require('crypto').createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

function optionIsPriceable(option) {
  if (!option) return false;
  if (option.manualReview) return false;
  if (String(option.confidence || '').toLowerCase() === 'low') return false;
  // A positive one-time/setup component may not price on the card (codex
  // #3367 PR r5): per-application is the ONLY price field this payload may
  // carry (r7 ruling), so a termite-basic dueAtStart would price-lock an
  // undisclosed charge — demote to the quote CTA instead.
  if (Number(option.dueAtStart) > 0 || Number(option.oneTime) > 0) return false;
  // Deliberately NOT demoted here: the pest line's standing initialFee
  // (option.setupFee). Priced pest cards are live, owner-verified behavior,
  // and the fee is the standard membership fee every estimate page itemizes
  // BEFORE acceptance — the owner's copy ruling names the estimate page as
  // the disclosure surface. The click-to-estimate mint's belt check permits
  // exactly that line-declared fee and refuses any OTHER one-time charge
  // (GitHub #3391 P1).
  return Number(option.perVisit) > 0;
}

// Bait-station setup fee (service-pricing.js priceBaitSetup, owner ruling
// 2026-08-29): $99 one-time, unwaived unless the customer already has
// ANOTHER WaveGuard-qualifying recurring service (on the estimate or
// already active). The estimator prices it as an INTRINSIC, SEPARATE
// oneTimeItems line keyed rodent_bait_setup — not folded into the
// rodent_bait line's own price — so quoteAmountFromLine/findLineItem (which
// match only the target service's own line) never surface it on `option`,
// and optionIsPriceable's dueAtStart/oneTime check above never sees it
// either. A card this module marks 'priced' for a not-yet-a-WaveGuard-
// member customer then carries an undisclosed one-time charge the click
// mint's belt check (GitHub #3391) rejects with a 409 (codex round-1 P1).
// Mirrors the estimator's OWN otherQualifiers/isWaveGuardMember predicate
// (estimate-engine.js) via the SAME determineWaveGuardTier the estimator
// calls — no parallel qualifying-count logic — over `currentServiceKeys`,
// the identical modeled baseline qualifyingBaselineMismatch already reads,
// so this can never disagree with the ownership frame the rest of the card
// prices against.
function rodentSetupFeeUnwaived(targetKey, currentServiceKeys) {
  if (targetKey !== 'rodent_bait') return false;
  const { determineWaveGuardTier } = require('../pricing-engine/discount-engine');
  const otherQualifiers = (Array.isArray(currentServiceKeys) ? currentServiceKeys : [])
    .filter((key) => key !== 'rodent_bait');
  return determineWaveGuardTier(otherQualifiers).qualifyingCount === 0;
}

function parseJsonColumn(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function positiveOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Did the estimate this seed came from carry its own review markers (codex
// #3367 PR r13)? engineInputs is not the whole evidence: an estimate whose
// estimator flagged fields for on-site verification (fieldVerify — weak or
// conflicting property sources, turf flags), or that priced at low
// confidence, was sent as a number a human agreed to CHECK. Replaying its
// dimensions into a DIFFERENT service's price would launder that into an
// unqualified exact per-application figure, since the new price is graded
// on its own inputs and knows nothing about the original's caveat.
//
// WHAT counts as a marker: a non-empty list of verify codes (fieldVerify,
// fieldVerifyFlags, turfFlags), or the row test the
// plan mint holds its own fresh result to (draft-builder's
// lineNeedsReviewBeforeExactPrice: lineRequiresReview, a heuristic turf
// grade, a LOW pricing confidence, a guessed footprint). A hand-kept subset
// read a LOW turf confidence only, so a heuristic turf BASIS at MEDIUM
// (plausibleMaxTurfCap), a measurement request, a list of manual-review
// reasons or a guessed footprint read as clean (#8132 pre-push r31).
// One engine note is a marker too (ENGINE_REVIEW_NOTE_TYPE): the engine
// writes LAWN_CUSTOM_QUOTE into the result's notes exactly when a row carries
// customQuoteFlag, and the mapped result keeps the note but drops that flag
// from a one-time lawn row (pre-push r12 on this branch). No other note type
// states a review requirement.
// A stored row can also spell the quote-required flag in snake_case
// (quote_required, requires_custom_quote). No writer in the code base does,
// and on 2026-11-21 no stored estimate held either key, but the two readers
// of stored recurring rows take both spellings (estimate-converter.js
// recurringRowRequiresQuote, estimate-public.js), so a row they treat as
// quote-required is not a clean seed here (pre-push r13).
//
// WHERE it looks: every object of the stored blob. The blob has kept its
// rows in many places (raw lineItems, the mapped recurring.services and
// one-time items, the selected lawn's lawnMeta, the result-level review
// summaries), and a list of places misses the next one: on 2026-11-20, 19
// accepted estimates held a review-marked row the old list did not read. A
// missed marker reads as "clean", so an unknown key is read, never skipped.
// Two parts of the blob are not markers of the price:
//   - what was fed INTO the pricer:
//       a. the stored requests (SEED_INPUT_KEYS), at any depth: the estimator
//          also attaches the request to the result it saves. The lookup
//          profile kept there lists verify flags for most properties, and
//          reading all of them would end nearly every seeded price. ONE kind
//          is read (owner 2026-11-22): a HIGH flag on home size, lot size,
//          stories or the whole lookup (lookup-confidence's
//          hasHighPriorityDimensionFlag), the lookup's own "verify before
//          pricing" grade on a dimension a seed replays. It counts whether or
//          not the office corrected the number afterwards: the stored request
//          does not say, and the office prices such a home by hand. On
//          2026-11-22, 12 of 165 production seeds read as clean and held one;
//       b. the service picks at the root (`services` as an object keyed by
//          service). The quote wizard stores the request body's picks there
//          as submitted, beside the normalized engineInput, and the lead
//          auto-draft stores its mapped picks there. A caller's option is not
//          a priced row (pre-push r3 on this branch). Rows are kept in lists
//          (result.recurring.services): a list under this key is read, and so
//          is an object under it anywhere below the root.
//   - the turf signal on a result's `property` summary (its turf grade and
//     its turfFlags list): the engine's own lawn-size guess for the lot,
//     which every result carries, a pest-only quote included. Whether that
//     guess reached the quote's price is the engine's to say, and it says it
//     in the result's fieldVerify list: the summary's flags for a quote that
//     priced a turf service, empty for any other. That list is read like any
//     other marker. So the summary itself counts in two cases only:
//       1. the caller replays a lawn size (replaysLawnSize; the seed loader
//          passes what it replays, and a caller that says nothing gets the
//          strict reading). A replayed size is the one case where the guess
//          could reach a new price as a supplied measurement. Without one, a
//          new lawn price computes and grades its own turf.
//       2. the result does not keep the engine's list, so nothing says
//          whether the guess reached its price. It is read strictly.
//
// A SLIM engine result cannot show that its quote was clean, so it always
// counts (pre-push r2 to r5 on this branch). The quote wizard and the lead
// auto-draft store a projection under `engineResult` (public-quote.js;
// lead-estimate-automation.js compactLineItem): they drop the engine's
// fieldVerify list and row markers the shared row test reads. The wizard's
// rows lose the review flag and its reasons, the turf confidence, the
// footprint markers and the tree-count source; the auto-draft's rows keep
// one folded quote-required flag. What is left can read as clean whatever
// the engine said: a parcel-capped lawn quote did, and so did a Tree & Shrub
// quote priced on a default of zero trees. The check does not rebuild the
// engine's answer from the stored request or from the slim rows: a request
// can be older than the result beside it, and the dropped markers are gone.
// The missing list is
// how it knows the projection: the engine's result and the mapped one both
// keep it (on 2026-11-21 the 74 stored estimates with an `engineResult` and
// no list were all wizard quotes or lead auto-drafts, none accepted). A
// published website quote stores the full result
// (website-quote-publication.js), so a quote the customer accepted online is
// read as the engine graded it.
//
// BOTH results are read when an estimate holds a `result` and an
// `engineResult` (pre-push r8 to r11 on this branch). A staff save stores the
// mapped result and its raw twin from the same pricing run
// (admin-estimate-persistence.js: "the RAW server engine result rides along
// with its mapped twin"), and the mapped one does not carry every row marker:
// an oversize one-time lawn row keeps its customQuoteFlag on the raw row only
// (the mapped result keeps the engine's note for it, read above).
// So the check does not pick one of the two as the estimate's price. Two
// narrower readings were built and dropped: reading only the result that
// estimate-result-container.js calls current lost that flag, and reading
// the other one for a service priced only there needs the pricing audit's
// line merge. The cost of reading both is on the safe side: an older
// estimate whose `engineResult` was left behind by a revision keeps the
// quote button for a marker on a row since corrected, as it does on main,
// and a slim `engineResult` beside a full `result` counts. On 2026-11-21
// no production seed's verdict depended on which of the two is read.
const SEED_INPUT_KEYS = new Set(['inputs', 'engineInputs', 'engineInput', 'engineRequest', 'enriched']);
const ENGINE_REVIEW_NOTE_TYPE = 'LAWN_CUSTOM_QUOTE';

function estimateRequiresFieldVerification(estData, { replaysLawnSize = true } = {}) {
  if (!estData || typeof estData !== 'object') return false;
  const { lineNeedsReviewBeforeExactPrice } = require('../estimator-engine/draft-builder');
  const listsCodes = (list) => Array.isArray(list) && list.length > 0;
  // The row test's zero-tree marker asks for the row's service. The mapped
  // result keeps the Tree & Shrub pricer's treeCountSource on the selected
  // program's meta (results.tsMeta), which names no service, so a price on a
  // default of zero trees read as clean (pre-push r6 on this branch). Only
  // that pricer writes the field: an object that holds it and names no
  // service is graded as the tree_shrub row it describes.
  //
  // The row test clears the marker when the palms priced: palms on the
  // service line, or any palms with the reserve armed. The meta keeps the
  // palm count, its source and the quote-time knobs, and not the row's
  // palmReserveActive flag (pre-push r7). pricedTreeShrubPalmCount is the
  // existing reader of that evidence on both shapes, so the meta's palms
  // clear the marker exactly when the raw row's do.
  const { pricedTreeShrubPalmCount } = require('../pricing-engine/tree-shrub-palm-priced');
  const asRow = (c) => (c.treeCountSource !== undefined && c.service === undefined
    ? { ...c, service: 'tree_shrub', palmReserveActive: pricedTreeShrubPalmCount(c) != null }
    : c);
  const markedForReview = (c, turfCounts) => listsCodes(c.fieldVerify) || listsCodes(c.fieldVerifyFlags)
    || (turfCounts && listsCodes(c.turfFlags)) || c.type === ENGINE_REVIEW_NOTE_TYPE
    || c.quote_required === true || c.requires_custom_quote === true
    || lineNeedsReviewBeforeExactPrice(asRow(c), { turfGrade: turfCounts });
  const turfSummaryCounts = (result) => replaysLawnSize || !Array.isArray(result.fieldVerify);
  const isKeyed = (value) => Object.prototype.toString.call(value) === '[object Object]';
  const servicePicks = (node, key, value) => node === estData && key === 'services' && isKeyed(value);
  const slimResult = (key, value) => key === 'engineResult' && isKeyed(value) && !Array.isArray(value.fieldVerify);
  // The stored JSON is a finite tree, so the walk needs no depth limit; a
  // limit would be a place where a marker reads as clean.
  // `request` marks a node below a stored request: only the lookup's HIGH
  // dimension flags are read there.
  const pending = [{ node: estData, turfCounts: true, request: false }];
  while (pending.length) {
    const { node, turfCounts, request } = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const item of node) pending.push({ node: item, turfCounts, request });
      continue;
    }
    if (request) {
      if (hasHighPriorityDimensionFlag(node)) return true;
      for (const child of Object.values(node)) pending.push({ node: child, turfCounts, request });
      continue;
    }
    if (markedForReview(node, turfCounts)) return true;
    for (const [childKey, child] of Object.entries(node)) {
      if (servicePicks(node, childKey, child)) continue;
      if (SEED_INPUT_KEYS.has(childKey)) {
        pending.push({ node: child, turfCounts, request: true });
        continue;
      }
      if (slimResult(childKey, child)) return true;
      pending.push({ node: child, turfCounts: childKey !== 'property' || turfSummaryCounts(node), request });
    }
  }
  return false;
}

// Property-dimension seed from the customer's own estimate history: the
// engineInputs blob that priced their live plan is the best evidence for the
// dimensions the profile and cached lookup don't carry (prod audit 2026-08-11:
// without it, effectively NO real report could price an offer). Two hard
// rules (codex #3367 r-prepush ×2):
//   - ACCEPTED estimates only — a draft/sent/expired estimate was never
//     agreed to as money, and an engine auto-draft's fallback dimensions
//     must not launder into a customer-facing price.
//   - The estimate must RESOLVE to the property being reported on
//     (scopeStreet = the customer's primary street, or the report's stamped
//     street when the mirror is blank). No scope street, or an addressless/
//     unparsable estimate → NO seed (codex #3367 r5: a moved or
//     multi-property customer's legacy estimate could otherwise price the
//     wrong premises).
// Fill-only semantics are enforced downstream in resolvePropertyContext.
// The accepted estimate's own cage evidence (GATE_CAGE_TWO_SIZES "hold"): the county cage area
// and/or the four-size answer (and the legacy key's presence) from its stored profile,
// engineRequest.profile first, then enriched. Null when neither has any. A seeded cage size is held on THIS evidence, because a
// lawn-only estimate never priced the cage (it only moves pest).
function seedCageEvidence(estData) {
  const { fourBandCageSize, validFour, hasLegacyKey } = require('../property-lookup/cage-sizes');
  for (const profile of [estData?.engineRequest?.profile, estData?.enriched]) {
    if (!profile || typeof profile !== 'object') continue;
    const evidence = {};
    if (fourBandCageSize(profile.poolCageSqft) !== null) evidence.poolCageSqft = Number(profile.poolCageSqft);
    // The key's PRESENCE marks a profile written under two sizes (cage-sizes.js reads it that
    // way), so it is copied even when its value is null or not a size.
    if (hasLegacyKey(profile)) evidence.poolCageLegacySize = validFour(profile.poolCageLegacySize);
    if (profile.poolCageSizeInferred === true) evidence.poolCageSizeInferred = true;
    if (Object.keys(evidence).length > 0) return evidence;
  }
  return null;
}

// Rows per pricing-JSON read of the seed: main's old cap, so a premises with a
// dozen accepted quotes or fewer costs one JSON read after the address list.
const SEED_PAGE_SIZE = 12;

async function loadEstimateSeed(database, customerId, scopeStreet) {
  if (!scopeStreet) return null;
  // Accepted rows only, and the whole history when needed (codex pre-push,
  // GATE_PORTAL_PLAN_START r15): a cap on the newest dozen ran BEFORE the
  // acceptance and premises checks, so a run of newer quotes (open ones here,
  // or accepted ones at another premises) hid the accepted estimate whose
  // review markers must demote a seeded price, and the seed read as absent.
  // One read lists the accepted history's addresses, newest first, the id
  // breaking created_at ties (r27): offset pages each saw a fresh snapshot,
  // so a row that left the set between reads pushed the next row past the
  // next page. The pricing JSON is then read only for rows at this premises,
  // a dozen at a time, stopping at the first eligible row (r23: one unbounded
  // read parsed every accepted quote's pricing JSON on each report and
  // portal-offer answer). The status checks keep the accepted-only rule
  // independent of the query; a row that left the set before its JSON read
  // reads as having no inputs.
  const linkage = require('../estimate-property-linkage');
  const listed = await database('estimates')
    .where({ customer_id: customerId, status: 'accepted' })
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .select('id', 'address', 'status');
  // The estimate's address keys to the home being priced. Both reads apply it:
  // the pricing JSON is read with its own address (codex pre-push P1), so an
  // address corrected between the reads never seeds the former home.
  const atThisHome = (address) => {
    const street = linkage.normalizedEstimateStreet(address);
    if (!street || !linkage.sameScopeKey(street, scopeStreet)) return false;
    // A street-only key (no city, no zip) wildcard-matches EVERY
    // same-street property under sameScopeKey's lenient locality rule
    // (codex #3367 PR r3): a multi-property customer with the same street
    // name in two cities could seed the wrong premises. The scope
    // machinery marks these ambiguous legacy keys explicitly — no
    // disambiguation, no seed (an older fully-qualified estimate may still
    // seed instead).
    if (linkage.scopeKeyLacksLocality(street)) return false;
    // Same shared-locality proof as the visit stamp (PR r6): disjoint
    // locality fields (city-only vs zip-only) must not match across cities.
    return scopeKeysShareLocality(street, scopeStreet);
  };
  const candidates = listed.filter((row) => row.status === 'accepted' && atThisHome(row.address));
  let pick = null;
  for (let at = 0; !pick && at < candidates.length; at += SEED_PAGE_SIZE) {
    const batch = candidates.slice(at, at + SEED_PAGE_SIZE);
    const bodies = await database('estimates')
      .whereIn('id', batch.map((row) => row.id))
      .where({ customer_id: customerId, status: 'accepted' })
      .select('id', 'address', 'estimate_data');
    const bodyById = new Map(bodies.map((body) => [body.id, body]));
    // The batch's bodies in the listed order, so the first surviving row is
    // the most recently accepted same-property estimate; a row that left the
    // accepted set before this read has none.
    for (const body of batch.map((row) => bodyById.get(row.id)).filter(Boolean)) {
      if (!atThisHome(body.address)) continue;
      const estData = parseJsonColumn(body.estimate_data) || {};
      // engineInputs / inputs (admin + agent saves) or the public quote's
      // singular engineInput — the normalized request it priced, which is
      // where its footprint-trust stamp lives (Codex #6398 r20).
      const inputs = estData.engineInputs || estData.inputs || estData.engineInput || {};
      // Inputs with no dimension cannot seed (codex pre-push r29 P1): none, a
      // value that is not an object, an empty object, or one holding only
      // service picks must not stop the scan before an older same-premises
      // estimate with measurements, whose review markers then apply.
      if (![inputs.homeSqFt, inputs.lotSqFt, inputs.lawnSqFt, inputs.turfSf, inputs.bedArea, inputs.stories].some(positiveOrNull)) continue;
      pick = { inputs, estData };
      break;
    }
  }
  if (!pick) return null;
  const inputs = pick.inputs;
  const cleanString = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  // A JSON object (not an array, null or a scalar) is copied.
  let cleanedFeatures = Object.prototype.toString.call(inputs.features) === '[object Object]'
    ? { ...inputs.features }
    : null;
  // attachedGarage is a TOP-LEVEL estimator input, not a features member
  // (property-lookup-v2 builds the inputs that way), so copying
  // inputs.features alone dropped it — while pest pricing adds a real
  // garage adjustment for it and the customers table has no column to fall
  // back on. A lawn-derived seed for an attached-garage property could
  // therefore price-lock a Pest Control per-application amount BELOW the
  // true one. Replayed into the feature evidence, where the pricer's
  // hasAttachedGarageForPest already looks (property.features.attachedGarage),
  // so it inherits the same fill-only and lookup-rejection safeguards as
  // every other modifier.
  if (inputs.attachedGarage != null) {
    cleanedFeatures = { ...cleanedFeatures, attachedGarage: !!inputs.attachedGarage };
  }
  // Water adjacency has the same top-level/feature split, with a twist
  // (codex #3367 PR r18): the V2 adapter persists the real enum
  // ('CANAL_ADJACENT', 'POND_ON_PROPERTY', …) at inputs.nearWater while
  // writing features.nearWater FALSE, because it only compares the enum to
  // 'YES'. Copying features alone therefore loses water adjacency entirely,
  // and the pest, mosquito, and rodent modifiers that key on it price low.
  // Normalized the same way the pricer's own adoption does — any value that
  // is not 'NONE' is adjacency — and only ever upgraded to true, so a
  // features member that already says true is never contradicted.
  // Normalized through the ENGINE'S OWN presence rule, not a hand-rolled
  // list (pre-push P0): V2 inputs routinely carry the negative spelling
  // 'NO', which a NONE/UNKNOWN denylist read as adjacency and would have
  // ADDED the water adjustment — inflating a customer-visible, price-locked
  // offer. hasPresenceValue is the same predicate normalizeFeatureInputs
  // uses to derive features.nearWater, so the replay agrees with the engine
  // by construction. Only ever upgrades to true; a features member that
  // already says true is never contradicted.
  if (hasPresenceValue(inputs.nearWater)) {
    cleanedFeatures = { ...cleanedFeatures, nearWater: true };
  }
  let zeroTreeCountAmbiguous = false;
  if (cleanedFeatures
    && Object.prototype.hasOwnProperty.call(cleanedFeatures, 'treeCount')
    && !(Number(cleanedFeatures.treeCount) > 0)) {
    delete cleanedFeatures.treeCount;
    zeroTreeCountAmbiguous = true;
  }
  const seedLawnSqFt = positiveOrNull(inputs.lawnSqFt) || positiveOrNull(inputs.turfSf);
  const seed = {
    homeSqFt: positiveOrNull(inputs.homeSqFt),
    lotSqFt: positiveOrNull(inputs.lotSqFt),
    lawnSqFt: seedLawnSqFt,
    bedArea: positiveOrNull(inputs.bedArea),
    bedAreaSource: cleanString(inputs.bedAreaSource),
    stories: positiveOrNull(inputs.stories),
    storiesSource: cleanString(inputs.storiesSource),
    firstFloor: inputs.firstFloor || null,
    // The Tree & Shrub open-parcel basis trusts a seeded footprint only as
    // far as the source estimate did (Codex #6398 security r19): a public
    // quote stamps treeShrubFootprintTrusted false on its body-controlled
    // homeSqFt, so copying the dimension without the stamp handed the
    // customer-pricing engine a footprint with no provenance. true / false
    // ride through; an unstamped estimate carries null (unknown).
    treeShrubFootprintTrusted: typeof inputs.treeShrubFootprintTrusted === 'boolean' ? inputs.treeShrubFootprintTrusted : null,
    treeShrubFootprintSqFt: positiveOrNull(inputs.treeShrubFootprintSqFt),
    // Non-dimensional pricing evidence rides with the dimensions (codex
    // #3367 PR r1): a pool-cage home whose accepted estimate carried the
    // modifiers must not price as a bare property on a lookup cache miss.
    features: cleanedFeatures,
    // A stored zero tree count has NO provenance (codex #3367 PR r9+r10):
    // the v1 adapter serializes both an operator-confirmed zero and its
    // own synthetic unobserved zero into the same field. Neither replaying
    // it (prices zero trees when synthetic) nor dropping it (prices
    // phantom trees when authoritative) is safe, so the seed carries the
    // ambiguity and a tree & shrub offer demotes to the quote CTA.
    zeroTreeCountAmbiguous,
    // The source estimate's own review posture rides along (codex #3367 PR
    // r13): a dimension that its estimator flagged for on-site verification
    // must not be replayed into an exact price for a different service,
    // which would be graded high-confidence on inputs that were never
    // qualified. Demotes to the quote CTA; the offer itself still renders.
    requiresFieldVerification: estimateRequiresFieldVerification(pick.estData, { replaysLawnSize: seedLawnSqFt != null }),
    propertyType: cleanString(inputs.propertyType),
    yearBuilt: positiveOrNull(inputs.yearBuilt),
    constructionMaterial: cleanString(inputs.constructionMaterial),
    foundationType: cleanString(inputs.foundationType),
    roofType: cleanString(inputs.roofType),
    cageEvidence: seedCageEvidence(pick.estData),
  };
  // The scan took only a row with a dimension, so the seed carries one.
  return seed;
}

// Default property lookup for the offer price: CACHE-ONLY. The live lookup
// pipeline (geocode + satellite + AI vision, 60s budget) must never run
// inside a report view; a cached row is adopted, a miss prices from the
// stored profile alone and the card degrades to the CTA when that isn't
// enough. Lazy-required — property-lookup-v2 is heavy and cyclic-prone.
async function cacheOnlyPropertyLookup(address) {
  const { performPropertyLookup } = require('../../routes/property-lookup-v2');
  // Scope decision: lookup-callers.js (report_cross_sell: customer report, cache-only).
  const { lookupOptionsFor } = require('../property-lookup/lookup-callers');
  return performPropertyLookup(address, lookupOptionsFor('report_cross_sell', { cacheOnly: true, persist: false }));
}

// buildReportCrossSell(service, database) → crossSell payload | null.
// `service` is the reports-public joined row (service_records + customers
// COALESCE address). Best-effort by contract: every failure path returns
// null — the report itself must never notice this feature exists.
async function buildReportCrossSell(service, database, {
  propertyLookup = cacheOnlyPropertyLookup,
  // Opt-in ONLY (click-to-estimate mint path): ride the picked option's raw
  // engine context out on a server-internal `engineContext` key. The READ
  // path never passes this, so the public report payload — which spreads
  // this return wholesale — can never carry engine inputs, and the
  // fingerprint is computed over the public payload alone either way.
  includeEngineContext = false,
} = {}) {
  try {
    const customerId = service?.customer_id;
    if (!customerId || !database) return null;

    const customer = await database('customers').where({ id: customerId }).first();
    if (!customer || customer.active === false || customer.deleted_at) return null;

    // Commercial properties never get the card: the engine refuses real
    // prices there (quoteRequired manual review) and commercial expansion is
    // a proposal conversation, not a report card. Checked on the stored
    // column here, on the report's OWN service identity (codex #3367 r8: an
    // explicitly commercial report with a blank property_type column must
    // not fall through to the single_family default), and again on the
    // lookup-resolved type after pricing.
    const { isCommercialProperty } = require('../pricing-engine/commercial-helpers');
    if (isCommercialProperty({ propertyType: customer.property_type })) return null;
    if (/\bcommercial\b/i.test(String(service.service_type || ''))) return null;

    // The pricing panel prices the customer's PRIMARY property. A report for
    // a visit stamped at a different address (rental, secondary home) must
    // not carry a price computed for the primary — suppress instead. The
    // route's COALESCE means service.address_line1 already falls back to the
    // customer mirror, so a divergence here is a genuinely stamped one.
    const linkage = require('../estimate-property-linkage');
    const primaryStreet = linkage.normalizedStampedStreet(
      customer.address_line1, customer.address_line2, customer.city, customer.zip
    );
    // FAIL CLOSED without a primary street (codex #3367 r6 P0): every
    // downstream frame — ownership scoping, the pricing panel's profile
    // fields, the estimate seed — is anchored to the customer's primary
    // property. With no primary street those frames can't be proven to
    // describe ONE property (a multi-property customer could earn an
    // unearned combined tier or another property's price), so no card.
    if (!primaryStreet) return null;
    // A primary key without locality wildcard-matches every same-street
    // property under sameScopeKey (codex #3367 PR r5) — the same rejection
    // already applied to raw stamps and estimate seeds applies to the
    // anchor itself: unprovable premises, no card.
    if (linkage.scopeKeyLacksLocality(primaryStreet)) return null;
    // The joined row COALESCEs stamped city/zip to the customer mirror, so
    // a stamp carrying ONLY line1 masquerades as the primary locality
    // (codex #3367 PR r4): a multi-property customer with the same street
    // and unit in two cities would price the wrong premises. When the
    // linked scheduled row is available, the RAW stamp is the truth: a
    // stamped line1 with no stamped city or zip is unprovable — no card;
    // a raw-localized stamp compares strictly. Rows without a linked visit
    // keep the joined-row comparison (a divergent line1 there is still a
    // genuinely stamped divergence).
    let linkedVisit = null;
    // Was the premises this report describes actually PROVEN, rather than
    // assumed? Only a resolved stamp or a resolved property/estimate link
    // proves it; everything else falls back to the single-premises proof
    // below (pre-push P0).
    let premisesProven = false;
    if (service.scheduled_service_id) {
      linkedVisit = await database('scheduled_services')
        .where({ id: service.scheduled_service_id })
        .first('service_address_line1', 'service_address_line2', 'service_address_city',
          'service_address_zip', 'source', 'is_recurring', 'source_estimate_id', 'property_id');
      // Shared stamp → property_id → source_estimate_id resolver (codex
      // round-4 P1: server/services/service-report/visit-property-scope.js
      // — one implementation, no re-derived per-caller chain to miss a
      // leg on again). hasEvidence false (linkedVisit missing entirely, OR
      // found with no stamp/property_id/source_estimate_id at all) proves
      // nothing and falls through to the single-premises proof below,
      // exactly as before; hasEvidence true with a null key is an
      // unresolvable/unprovable link — fail closed, no card, same as the
      // per-leg checks this replaces.
      const { resolveVisitPropertyScope } = require('./visit-property-scope');
      const scope = await resolveVisitPropertyScope(linkedVisit || {}, database);
      if (scope.hasEvidence) {
        if (!scope.key) return null;
        if (!linkage.sameScopeKey(scope.key, primaryStreet)) return null;
        // Both keys carry locality, but possibly in DISJOINT fields
        // (city-only vs zip-only) — sameScopeKey's per-field wildcard
        // accepts that across cities; require one shared proof (PR r6).
        if (!scopeKeysShareLocality(scope.key, primaryStreet)) return null;
        premisesProven = true;
      }
      // A linked row that is MISSING, or carries no stamp and no
      // property/estimate linkage, proves nothing (pre-push P0). Historical
      // rows predate those linkage columns, and a permanent report token
      // can belong to a secondary property — assuming primary here
      // published the primary property's exact offer on the wrong report.
      // It falls through to the same single-premises proof the unlinked
      // branch uses.
    } else {
      const reportStreet = linkage.normalizedStampedStreet(
        service.address_line1, service.address_line2, service.city, service.zip
      );
      if (reportStreet && !linkage.sameScopeKey(reportStreet, primaryStreet)) {
        return null;
      }
      // An UNLINKED report cannot be resolved to a property at all (codex
      // #3367 PR r11 P1). service_records.scheduled_service_id is explicitly
      // nullable for historical rows whose visit could not be matched
      // unambiguously (20260427000007_service_records_scheduled_service_id),
      // and the route COALESCEs address_* from the CUSTOMER mirror whenever
      // no scheduled row joins — so the divergence check above reads the
      // primary address against itself and can only ever prove EQUAL. For a
      // single-premises account that is harmless: there is one property to
      // price. For a multi-property account it silently prices an old
      // SECONDARY-property report from the primary profile and persists that
      // price on the click, so the card must prove single-premises or
      // suppress. Unprovable = no card, the same posture the linked branches
      // above take (a throw here rides the outer catch to the same place).
    }
    // ONE gate for every path that did not prove the premises: an unlinked
    // report (address_* is the customer mirror, so it can only ever prove
    // EQUAL) and a linked row that could not be resolved are the same
    // situation — the account must have a single premises, or no card.
    if (!premisesProven) {
      if (!(await customerHasOnlyPrimaryPremises(database, customerId, customer, primaryStreet))) {
        return null;
      }
    }

    // FAIL CLOSED on ownership: a thrown catalog join means we cannot know
    // what the customer already buys, so no recommendation may render (same
    // doctrine as customer-pricing-ai's PRICING_UNAVAILABLE).
    const { loadOwnedRecurringServiceKeys, ownershipKeysForRow, loadCatalogFieldsByRowId } = require('../waveguard-existing-services');
    // requireSharedLocality (codex #3367 PR r7): a same-street recurring
    // row whose locality cannot be proven shared may be another property's
    // obligation — filterRowsToStreet THROWS for opted-in consumers, and
    // the outer try turns that into no card. The pricer's internal reload
    // stays default-scoped: if a row is unprovable this frame died here
    // first, so the reload never prices an unearned combined tier for a
    // card that renders.
    const streetScope = primaryStreet
      ? { estimateStreet: primaryStreet, customerPrimaryStreet: primaryStreet, requireSharedLocality: true }
      : null;
    const { loadComponents } = require('../plan-rate-ledger');
    const [ownedKeys, catalogById, rawPlanRateComponents] = await Promise.all([
      loadOwnedRecurringServiceKeys(database, customerId, { streetScope }),
      service.scheduled_service_id
        ? loadCatalogFieldsByRowId(database, customerId)
        : Promise.resolve(null),
      loadComponents(database, customerId),
    ]);

    // The report's OWN service identity counts as owned (prod audit
    // 2026-08-11): a recurring customer whose next visit isn't seeded yet
    // has zero upcoming rows, and without this a Quarterly Pest report would
    // offer the customer the pest plan they were just serviced under.
    // ownershipFamiliesFromText already refuses one-time and specialty
    // wording, so a cockroach cleanout still resolves no family and keeps
    // its offer-a-plan branch.
    // Catalog identity is the truth for the report's OWN row too (codex
    // #3367 PR r3): completion copies the scheduled row's TEXT label into
    // service_records.service_type, so a rodent-monitoring visit completed
    // under a stale generic 'Pest Control' label would otherwise classify
    // as owned pest and advance the ladder. Same catalog authority + FAIL
    // CLOSED posture as the ownership loader: an unreadable catalog map
    // suppresses the card rather than classifying on text alone.
    let reportIdentity = { service_type: service.service_type };
    if (service.scheduled_service_id) {
      if (!catalogById) throw new Error('report catalog identity join failed');
      reportIdentity = { ...reportIdentity, ...(catalogById.get(service.scheduled_service_id) || {}) };
    }
    // One-time visits own nothing (codex #3367 PR r6): an estimate-accept
    // or self-booked one-time under a normal recurring catalog identity is
    // not a live plan — the same one-time/lifecycle predicate the ownership
    // loader applies. Without it a lawn customer's one-time pest visit
    // would advance the ladder past pest and offer tree & shrub instead of
    // the missing recurring pest plan.
    const { isOneTimeBookingSource } = require('../self-booking-plan-sync');
    // service.is_callback covers reports with NO linked row (older
    // service_records — codex #3367 PR r7): a "Pest Control Re-Service"
    // callback is not a live plan any more than a one-time visit is.
    const reportRowIsOneTime = !!service.is_callback
      || (!!linkedVisit
        && (isOneTimeBookingSource(linkedVisit.source) || linkedVisit.is_recurring === false));
    // Ledger components load BEFORE the report-identity gate (PR r9 uses
    // them as corroboration) — their suppress/demote roles below are
    // unchanged.
    const planRateFamilies = rawPlanRateComponents
      .filter((row) => Number(row.monthly_rate) > 0)
      .map((row) => String(row.family_key || ''))
      .filter((key) => key && key !== 'unattributed');

    let reportFamilies = reportRowIsOneTime ? [] : ownershipKeysForRow(reportIdentity);
    // A report identity is not ownership by itself (codex #3367 PR r9+r10).
    // Corroboration ladder:
    //   - family in the street-scoped upcoming rows → redundant, fine;
    //   - family in the plan-rate ledger while GATE_PLAN_RATE_LEDGER is ON
    //     → authoritative billing evidence, counts (advisory rows may
    //     never advance the ladder — their suppress/demote roles below
    //     are unchanged);
    //   - otherwise, a RECENT report (within 90 days, one recurrence
    //     window) is ambiguous — the unseeded-next-visit gap and a
    //     just-cancelled plan are indistinguishable, and offering the
    //     family vs advancing past it are each wrong in one of those
    //     worlds → NO CARD (same both-answers-wrong doctrine as the
    //     locality proofs);
    //   - an OLD report is a historical record, not ownership → the
    //     family drops and the ladder may offer it again (relationship
    //     'start' unless other evidence exists).
    if (reportFamilies.length) {
      const { planRateLedgerEnabled } = require('../plan-rate-ledger');
      const ownedVocab = offerVocabulary(ownedKeys);
      const billedVocab = planRateLedgerEnabled() ? offerVocabulary(planRateFamilies) : new Set();
      // EVERY report-identity family needs corroboration (codex #3367 PR
      // r13). A non-ladder identity (mosquito, rodent monitoring) selects
      // no rung, so it was previously exempted — but it still lands in
      // reportFamilies, and ladderEvidence being non-empty is what decides
      // 'add' vs 'start'. An old mosquito report on a customer with nothing
      // active therefore made the card, the stored request subject, and the
      // staff bell all say "Add … to your plan" to a former customer who
      // has no plan. Corroboration is required either way; only the
      // CONSEQUENCE differs, below.
      const familyUncorroborated = (fam, keys) => !keys.some(
        (key) => ownedVocab.has(key) || billedVocab.has(key)
      );
      const ladderKeysFor = (fam) => [...offerVocabulary([fam])].filter((key) => OFFER_LADDER.includes(key));
      const uncorroborated = reportFamilies.filter((fam) => {
        const ladderVocab = ladderKeysFor(fam);
        return familyUncorroborated(fam, ladderVocab.length ? ladderVocab : [...offerVocabulary([fam])]);
      });
      // GUARDED_OWNERSHIP_FAMILIES (not OFFER_LADDER — P0, pre-push finding):
      // termite is no longer an offer rung, but a recent uncorroborated
      // termite report identity carries the exact same both-answers-wrong
      // ambiguity as a recent pest/lawn/tree one and must still fail the
      // card closed.
      const guardedFamilies = new Set(GUARDED_OWNERSHIP_FAMILIES);
      const guardedKeysFor = (fam) => [...offerVocabulary([fam])].filter((key) => guardedFamilies.has(key));
      // Only a GUARDED family (every GUARDED_OWNERSHIP_FAMILIES member)
      // carries the both-answers-wrong ambiguity that suppresses the whole
      // card on a recent report: it would either be offered to someone who
      // owns it or advanced past for someone who doesn't. A family outside
      // that set moves no rung, so it simply drops.
      const uncorroboratedGuarded = uncorroborated.filter((fam) => guardedKeysFor(fam).length > 0);
      if (uncorroboratedGuarded.length) {
        // ET calendar discipline (pre-push P1): service_date is a DATE —
        // compare ET calendar days, never UTC-midnight milliseconds, or
        // the suppress/offer boundary moves hours early around DST.
        // service_date is a DATE (hydrates as 'YYYY-MM-DD' or UTC-midnight
        // Date) → etCalendarDayOf reads it literally; created_at is a real
        // timestamp → etDateString converts through the ET wall clock.
        // Using the wrong one shifts the boundary a full day (pre-push P1).
        const { etDateString, etCalendarDayOf } = require('../../utils/datetime-et');
        const dayKey = service.service_date
          ? etCalendarDayOf(service.service_date)
          : (service.created_at ? etDateString(new Date(service.created_at)) : '');
        const toUtcNoonMs = (key) => {
          const [y, m, d] = key.split('-').map(Number);
          return Date.UTC(y, m - 1, d, 12);
        };
        const reportRecent = /^\d{4}-\d{2}-\d{2}$/.test(dayKey)
          && (toUtcNoonMs(etDateString()) - toUtcNoonMs(dayKey)) <= 90 * 24 * 3600 * 1000;
        if (reportRecent) return null;
      }
      // Drop EVERY uncorroborated family, ladder or not: an old identity is
      // a historical record, never current ownership, and leaving one in
      // reportFamilies is what put "add to your plan" copy on a card for a
      // customer with no plan.
      if (uncorroborated.length) {
        reportFamilies = reportFamilies.filter((fam) => !uncorroborated.includes(fam));
      }
    }
    // The catalog-enriched identity feeds the commercial gate too (codex
    // #3367 PR r5): a 'Commercial Pest Control' catalog row under stale
    // generic text with a blank property_type passed both earlier
    // commercial checks and could price a residential offer on a
    // commercial report. Same predicate the plan-sync exclusions use.
    const { isCommercialServiceRow } = require('../self-booking-plan-sync');
    if (isCommercialServiceRow(reportIdentity)) return null;

    // Plan-rate ledger evidence (codex #3367 PR r1, reworked PR r2): a
    // family carrying a live monthly rate blocks offering that family even
    // when its next visit row isn't seeded (a pest+lawn customer with only
    // the pest row seeded must not be offered lawn). But ledger rows are
    // ADVISORY while GATE_PLAN_RATE_LEDGER is off (sync failures are
    // tolerated) and are never property-scoped, so this evidence may only
    // SUPPRESS or DEMOTE — never ADVANCE the ladder. The ladder walks on
    // property-scoped ownership + report identity alone; if the picked rung
    // itself carries ledger evidence we cannot tell "owned here" from
    // "stale row / billed at another property", and either answer makes the
    // card wrong: no card. Reads via the ledger's own loadComponents (the
    // one authority; absent table = no ledger anywhere = nothing to
    // suppress). A component-read failure hits the outer try — no card;
    // the module's advisory-mode table-probe swallow (its ruled #3245
    // policy) is bounded here because the ownership reads on this same
    // connection succeeded milliseconds earlier.
    const ladderEvidence = [...ownedKeys, ...reportFamilies];

    // No recurring evidence at all → the identity-start branch: offer starts
    // the family today's report belongs to (owner matrix 2026-08-13). With
    // evidence, the ownership matrix decides. relationship below stays
    // evidence-driven, so identity-start cards always say "Start".
    const targetKey = ladderEvidence.length
      ? pickOfferTarget(ladderEvidence)
      : startFamilyForIdentity(reportIdentity);
    // Owns everything → nothing to offer; the report still shows the
    // referral card, which needs no crossSell payload.
    if (!targetKey) return null;
    if (offerVocabulary(planRateFamilies).has(targetKey)) return null;

    const evidencedOwnedKeys = [...ladderEvidence, ...planRateFamilies];

    // Best-effort seed — a failed estimate read must not kill the card, it
    // just prices without the seed (and likely degrades to the CTA). The
    // scope street is ALWAYS the primary street: the no-primary case failed
    // closed above, so every frame (ownership, profile, seed) shares one
    // property anchor.
    let propertySeed = null;
    try {
      propertySeed = await loadEstimateSeed(database, customerId, primaryStreet);
    } catch (err) {
      logger.warn(`[report-cross-sell] estimate seed skipped (code=${err?.code || 'none'})`);
    }

    // Without a lookup RESULT the price falls back to the accepted-estimate
    // seed — but a technician's verified correction (square footage,
    // hasPool) supersedes that estimate too, since the seed is older still.
    // Pricing through it publishes an exact per-application price on a fact
    // staff already fixed, so a correction on file demotes the offer to the
    // unpriced CTA (codex #3367 PR r12).
    //
    // The probe runs INDEPENDENTLY of the lookup, not inside it (pre-push
    // P0 on the first form): hooking it to a miss meant a lookup that
    // REJECTED skipped it — the pricer catches that and prices from the
    // seed anyway — and CUSTOMER_PRICING_AI_LOOKUP=false skipped it too,
    // because the wrapper was never invoked at all. Both are exactly the
    // "no lookup result, seed decides the price" case the guard exists for.
    // The wrapper now only records whether a usable result came back; a
    // successful result already has the corrections applied (getCachedLookup
    // rejects rows older than an override, and every result path folds the
    // overrides in), so it is the ABSENCE of one that needs the probe.
    let lookupProducedResult = false;
    const trackedPropertyLookup = async (address) => {
      const found = await propertyLookup(address);
      // A result the RESOLVER will reject is not a result (pre-push P0). A
      // global address/'all' verification flag makes the resolver adopt
      // nothing from the payload — and apply none of its verified
      // overrides — so pricing falls back to stored fields and the seed
      // exactly as if the lookup had missed. Skipping the corrections probe
      // there would publish an exact price on data staff already fixed.
      // Same predicate the resolver uses (lookupDescribesThisProperty), so
      // acceptance cannot drift between the two.
      if (found && !hasGlobalVerifyFlag(found.enriched || {})) lookupProducedResult = true;
      return found;
    };

    const { buildCustomerPricingResponse, addressForCustomer } = require('../customer-pricing-ai');
    const result = await buildCustomerPricingResponse({
      customer,
      prompt: OFFER_PROMPTS[targetKey],
      db: database,
      propertyLookup: trackedPropertyLookup,
      propertySeed,
      includeEngineContext,
    });

    // No lookup result — a miss, a rejected lookup, or the lookup switched
    // off entirely — means any verified correction on this address was NOT
    // applied to the price. FAIL CLOSED: an unreadable probe is not evidence
    // that no corrections exist. Self-healing either way, since a live
    // lookup folds the correction in and re-saves.
    let correctionsUnapplied = false;
    if (!lookupProducedResult) {
      try {
        const { hasVerifiedOverrides } = require('../property-lookup/lookup-cache');
        correctionsUnapplied = await hasVerifiedOverrides(addressForCustomer(customer));
      } catch (err) {
        correctionsUnapplied = true;
        logger.warn(`[report-cross-sell] verified-override probe failed, demoting to CTA (code=${err?.code || 'none'})`);
      }
    }

    // Ownership failed inside the pricer, or the prompt resolved to a
    // service the account already holds (a race with the ladder read above)
    // — both mean no card.
    if (!result || result.code === 'PRICING_UNAVAILABLE') return null;
    if ((result.alreadyIncluded || []).length) return null;

    // Commercial re-check on the RESOLVED type (codex #3367 r4): the early
    // check reads the stored column, but a blank/stale column with a trusted
    // commercial cached-lookup classification would otherwise degrade to a
    // quote CTA instead of the ruled no-card-at-all.
    if (isCommercialProperty({ propertyType: result.property?.propertyType })) return null;

    // A price may only render when the PRICED BASELINE modeled every
    // evidenced owned qualifying family (codex #3367 r8 P0 + PR r1): the
    // panel reloads ownership itself (upcoming rows, membership-gated), so
    // a family evidenced only by the report identity or the plan-rate
    // ledger — or dropped by the membership gate in the documented
    // recurring-but-tierless transition — is missing from the modeled
    // baseline, and the engine would price the offer STANDALONE instead of
    // at the combined WaveGuard tier. The ladder still advances past those
    // families; the offer just demotes to the unpriced CTA.
    const { incomplete: baselineIncomplete, unexpected: baselineUnexpected } = qualifyingBaselineMismatch(
      evidencedOwnedKeys, result.currentServiceKeys
    );

    const option = result.ok ? pickOption(result.options, targetKey) : null;
    // No zero-tree-count check here: this report path only ever targets the
    // ladder (pest, lawn — tree & shrub left it 2026-11-21). A REQUESTED
    // tree & shrub offer (My Plan list, photo triage) prices in
    // composePricedOfferBasis, which keeps that guard (pinned in
    // portal-offer.test.js).
    // A seed whose own estimate required field verification never prices
    // (codex #3367 PR r13). Conservative by design: the flag demotes even
    // when the seed only partly filled the profile, because the estimate's
    // caveat attached to the property evidence as a whole and the fill is
    // per-field — proving the flagged dimension did not reach this price
    // would need provenance the stored blob does not carry.
    const seedRequiresVerification = !!propertySeed?.requiresFieldVerification;
    const priced = optionIsPriceable(option) && !baselineIncomplete && !baselineUnexpected
      && !correctionsUnapplied && !seedRequiresVerification
      && !rodentSetupFeeUnwaived(targetKey, result.currentServiceKeys);

    const payload = {
      serviceKey: targetKey,
      label: OFFER_LABELS[targetKey],
      mode: priced ? 'priced' : 'quote_cta',
      // Server-trusted copy stance (codex #3367 PR r2): a customer with no
      // recurring ownership at all (one-time treatment, nothing seeded)
      // has no plan to "add" to — the card, CTA, and stored request
      // subject all say "Start" instead. Derived from PROPERTY-SCOPED
      // evidence only (pre-push r11 P1): a stale or other-property ledger
      // row must not flip the copy any more than the ladder. NOTE: the
      // modeled current-service inventory (result.currentServices)
      // deliberately never rides this payload — it's a public bearer-token
      // surface and the card has no use for it.
      relationship: ladderEvidence.length ? 'add' : 'start',
      // Card-only serialization (codex #3367 r7): this rides a PUBLIC
      // customer payload governed by the per-application rule, so monthly/
      // annual/plan-total figures and the panel's "$X/mo" request prose
      // never leave the server — per-application is the only price field.
      option: priced ? {
        id: option.id,
        label: option.label,
        cadence: option.cadence || '',
        perVisit: option.perVisit || null,
        waveguardTier: option.waveguardTier || null,
        confidence: option.confidence || null,
      } : null,
    };
    // Server-issued fingerprint over EVERY customer-visible field (pre-push
    // P1): the click path compares this one value instead of enumerating
    // fields, so a change to relationship, label, cadence, or tier under a
    // stable option id + price can no longer persist a snapshot the
    // customer never saw. Recomputed identically on the click path; any
    // drift 409s and the card prompts a refresh.
    // engineContext rides OUTSIDE the fingerprinted payload — it is
    // server-internal mint material, never customer-visible, and including
    // it would change the fingerprint between the read path (no context)
    // and the click path (context requested), 409ing every valid tap.
    const fingerprinted = { ...payload, fingerprint: offerFingerprint(payload) };
    if (includeEngineContext && priced && option?.engineContext) {
      // The customer row rides along so the mint persists identity/address
      // from the SAME row every pricing frame above was anchored to (the
      // mint re-reads under its lock and treats premises drift as a 409).
      // primaryStreet is the SAME normalized scope key every frame above
      // anchored to — the mint's membership snapshot must be bounded by it
      // or account-wide rows inflate the accepted tier (GitHub #3391 P1).
      // Which proof admitted this report (GitHub #3391 round): a report the
      // fallback single-premises proof admitted is only priceable while the
      // account STAYS single-premises — the mint re-runs that proof under
      // its lock, because a staff has_multi_home flip or a new
      // customer_properties row between composition and tap silently makes
      // this an exact price for possibly the wrong premises. Linkage-proven
      // reports carry their own address evidence and need no re-proof.
      fingerprinted.engineContext = {
        ...option.engineContext,
        customer,
        primaryStreet,
        premisesProof: premisesProven ? 'report_linkage' : 'single_premises',
      };
    }
    return fingerprinted;
  } catch (err) {
    // err.code only (codex #3381-lane pre-push r4): the composer's errors
    // can be PG errors quoting bound values (addresses, payload fields) —
    // same PII-in-logs posture as the referral-link route and the prewarm.
    logger.warn(`[report-cross-sell] suppressed (code=${err?.code || 'none'})`);
    return null;
  }
}

// buildPortalOffer(customerId, database) → offer payload | null.
// The portal-home variant of the report card (portal roadmap bet 2, owner
// rulings 2026-08-13): same offer matrix, same ownership authority, same
// pricing and demotion rules — shared with buildReportCrossSell above so the
// two surfaces can never disagree about what a customer may be offered.
// What differs, and why:
//   - No visit row exists, so the report-identity corroboration ladder has
//     no portal equivalent. The single-premises proof is therefore ALWAYS
//     required (the same posture the unlinked-report branch takes).
//   - No identity-start branch: with zero recurring ownership there is no
//     visit family to start, and the owner ruled recommendation cards never
//     push one-time services — an owns-nothing account simply gets no offer.
//   - relationship is always 'add' by construction (the offer only renders
//     on recurring evidence).
// Best-effort by contract: every failure path returns null — the portal
// home must never notice this feature exists.
//
// composePortalOffer is the ONE internal function both portal surfaces share
// (one-tap purchase lane, 2026-08-13): buildPortalOffer serializes its
// payload unchanged (byte-identical to the pre-refactor shape — bet 2 is
// live and the fingerprint hashes these exact fields), while
// buildPortalPurchaseBasis additionally returns the server-only pricing
// context (full picked option, pricing result, customer row) the purchase
// path needs to re-synthesize the same price. Sharing the core is what makes
// the two surfaces unable to disagree about what a customer may be offered.
// targetKey (opt-in, photo-triage lane 2026-09-25): price ONE named family
// instead of the ladder's pick. Every other gate is unchanged — ownership
// authority (fail closed), owned-family refusal, plan-rate suppression,
// alreadyIncluded, the seed/correction/baseline demotions — so a caller
// that already knows which family the customer asked about (a tree photo
// → tree & shrub) gets the same offer discipline as the portal card, never
// a parallel pricer. Ownership of the target itself → null: an owned
// family is never re-priced, ladder or not.
// throwOnError (dispatch-time rechecks, codex #4810 r8): the best-effort
// inner catches below (estimate seed, verified-override probe) must NOT
// swallow a transient failure into a demoted answer when the caller is
// deciding whether to strip a pending draft's quote — they rethrow so the
// route leaves the draft pending with a 503.
// The core runs as three cohesive stages (codex #4810 complexity round,
// 2026-09-25) — premises, target, pricing — each its own function below so
// the shared money-bearing path stays reviewable. This function is just
// their orchestration; every gate, ordering rule, and early return lives in
// its stage, unchanged.
async function readShared(sharedContext, key, loader) {
  if (sharedContext && key in sharedContext) return sharedContext[key];
  const value = await loader();
  if (sharedContext) sharedContext[key] = value;
  return value;
}

async function composePortalOffer(customerId, database, { propertyLookup = cacheOnlyPropertyLookup, targetKey: requestedTargetKey = null, optionId, throwOnError = false, sharedContext } = {}) {
  if (!customerId || !database) return null;
  if (requestedTargetKey && !OFFER_PROMPTS[requestedTargetKey]) return null;

  // No provable single premises → ownership cannot be scoped: a requested
  // family fails closed rather than reading as "nothing owned" (codex #4810
  // r12 — a multi-property customer may own it at another address).
  // Live portal offers & one-tap purchase evaluate active properties and live
  // visits only so moved customers whose old home was deactivated can still
  // add services at their current active primary home.
  const premises = await readShared(sharedContext, 'premises', () => (
    resolvePortalOfferPremises(database, customerId, { activePropertiesOnly: true })
  ));
  if (!premises) return requestedTargetKey ? unavailableBasis(requestedTargetKey) : null;
  const { customer, primaryStreet, movedFromPriorPremises } = premises;

  const target = await resolvePortalOfferTarget(database, customerId, customer, primaryStreet, requestedTargetKey, sharedContext);
  if (target.done) return target.basis;
  const { targetKey, ownedKeys, evidencedOwnedKeys } = target;

  const pricing = await resolvePortalOfferPricingResult({
    database, customerId, customer, targetKey, primaryStreet, propertyLookup, throwOnError, sharedContext, movedFromPriorPremises,
  });
  if (!pricing) return null;
  if (pricing.refusal) {
    if (!requestedTargetKey) return null;
    return pricing.refusal === 'owned'
      ? ownedBasis(targetKey, customer, ownedKeys, primaryStreet)
      : unavailableBasis(targetKey, customer, ownedKeys, primaryStreet);
  }

  return composePricedOfferBasis({
    ...pricing, targetKey, ownedKeys, evidencedOwnedKeys, customer, primaryStreet, optionId,
  });
}

// Stage 1 — premises: prove there is exactly one candidate property before
// any ownership or pricing frame is anchored to it. FAIL CLOSED without a
// provable primary premises: every downstream frame (ownership scoping,
// profile fields, the estimate seed) is anchored to the customer row's own
// address — the property the portal profile displays (select-property ⇒
// customer row = property). Returns { customer, primaryStreet } once the
// customer is live, residential, and provably single-premises, or null on
// any failure.
// unresolvedFails (buildStartOffer alone asks for it): the strict form of the
// single-premises proof. A visit whose link cannot be resolved might be at a
// second home, and it then fails the proof. The cards keep the default form.
async function resolvePortalOfferPremises(database, customerId, { unresolvedFails = false, activePropertiesOnly = false } = {}) {
  const customer = await database('customers').where({ id: customerId }).first();
  if (!customer || customer.active === false || customer.deleted_at) return null;

  // Commercial properties never get the card (same doctrine as the report:
  // the engine refuses real prices there and commercial expansion is a
  // proposal conversation). Re-checked on the lookup-resolved type below.
  const { isCommercialProperty } = require('../pricing-engine/commercial-helpers');
  if (isCommercialProperty({ propertyType: customer.property_type })) return null;

  const linkage = require('../estimate-property-linkage');
  const primaryStreet = linkage.normalizedStampedStreet(
    customer.address_line1, customer.address_line2, customer.city, customer.zip
  );
  if (!primaryStreet) return null;
  if (linkage.scopeKeyLacksLocality(primaryStreet)) return null;
  const strictSingle = await customerHasOnlyPrimaryPremises(database, customerId, customer, primaryStreet, { unresolvedFails });
  if (strictSingle) return { customer, primaryStreet, movedFromPriorPremises: false };
  if (!activePropertiesOnly) return null;
  if (!(await customerHasOnlyPrimaryPremises(database, customerId, customer, primaryStreet, { unresolvedFails, activePropertiesOnly: true }))) {
    return null;
  }
  return { customer, primaryStreet, movedFromPriorPremises: true };
}

// Moved customers (inactive prior property or historical visits at a former
// address) can retain customer-level measurements (customer_turf_profiles or
// customer.*_sqft) from their old house because those columns are not
// property-scoped. Fail closed to quote_cta whenever any unverified
// customer-level measurement is present or unreadable.
const MOVED_CUSTOMER_NUMERIC_KEYS = ['lot_sqft', 'property_sqft', 'bed_sqft', 'palm_count'];

async function checkUnverifiedMovedMeasurements(database, customerId, customer, movedFromPriorPremises, sharedContext, priorUnverified, throwOnError) {
  if (priorUnverified) return true;
  if (!movedFromPriorPremises) return false;
  if (
    customer && (
      MOVED_CUSTOMER_NUMERIC_KEYS.some((key) => customer[key] != null)
      || Boolean(customer.lawn_type)
      || (customer.property_type && customer.property_type !== 'single_family')
    )
  ) {
    return true;
  }
  try {
    const turf = await readShared(sharedContext, 'turfProfileForMovedGuard', () => (
      require('../customer-pricing-ai').loadTurfProfile(database, customerId, { strict: true })
    ));
    return Boolean(turf);
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[portal-offer] moved-home turf profile check failed, demoting to CTA (${err.message})`);
    return true;
  }
}

// Stage 2 — target: resolve owned-family authority and pick (or validate)
// the family this offer will price. Plan-rate ledger evidence is
// suppress/demote-only, never advance — identical role to the report path.
// Returns { done: true, basis } for every early exit this stage owns (a
// bare null, an 'unavailable' fail-closed answer, or an 'owned' refusal —
// the ladder path never produces the latter two), or
// { done: false, targetKey, ownedKeys, evidencedOwnedKeys } once a
// re-priceable, not-yet-owned target family is settled.
async function resolvePortalOfferTarget(database, customerId, customer, primaryStreet, requestedTargetKey, sharedContext) {
  const { ownedKeys, planRateFamilies } = await readShared(sharedContext, 'ownership', async () => {
    // FAIL CLOSED on ownership (same doctrine as customer-pricing-ai's
    // PRICING_UNAVAILABLE): a thrown catalog join means we cannot know what
    // the customer already buys, so no recommendation may render.
    const { loadOwnedRecurringServiceKeys } = require('../waveguard-existing-services');
    const streetScope = {
      estimateStreet: primaryStreet,
      customerPrimaryStreet: primaryStreet,
      requireSharedLocality: true,
    };
    const owned = await loadOwnedRecurringServiceKeys(database, customerId, { streetScope });

    // Plan-rate ledger evidence: suppress/demote only, never advance —
    // identical role to the report path. Loaded BEFORE the empty-ownership
    // return so a requested family with a live plan rate but no seeded
    // visit row still fails closed instead of reading as "nothing owned,
    // go ahead and ask for a quote" (codex #4810 r5).
    const { loadComponents } = require('../plan-rate-ledger');
    const planRates = (await loadComponents(database, customerId))
      .filter((row) => Number(row.monthly_rate) > 0)
      .map((row) => String(row.family_key || ''))
      .filter((key) => key && key !== 'unattributed');
    return { ownedKeys: owned, planRateFamilies: planRates };
  });
  if (requestedTargetKey && offerVocabulary(planRateFamilies).has(requestedTargetKey)) {
    return { done: true, basis: unavailableBasis(requestedTargetKey, customer, ownedKeys, primaryStreet) };
  }
  if (!ownedKeys.length) return { done: true, basis: null };

  // A requested family the customer already owns is never re-priced —
  // same never-re-price rule the ladder enforces by construction. Says so
  // explicitly (mode 'owned', no option) rather than a bare null, so the
  // caller can tell "already on the plan" from "cannot offer" and drop
  // its quote CTA (codex #4810 r2 P1). Never reached by the ladder path.
  if (requestedTargetKey && offerVocabulary(ownedKeys).has(requestedTargetKey)) {
    return { done: true, basis: ownedBasis(requestedTargetKey, customer, ownedKeys, primaryStreet) };
  }
  const targetKey = requestedTargetKey || pickOfferTarget(ownedKeys);
  // Owns everything → nothing to offer (owner matrix: the referral card
  // fills the slot, which needs no offer payload).
  if (!targetKey) return { done: true, basis: null };
  if (offerVocabulary(planRateFamilies).has(targetKey)) {
    // A live plan rate on the requested family is fail-closed evidence
    // the customer may already pay for it — say so (mode 'unavailable')
    // rather than a bare null, so the photo lane drops its quote CTA
    // (codex #4810 r4). The ladder path keeps returning null.
    return {
      done: true,
      basis: requestedTargetKey ? unavailableBasis(requestedTargetKey, customer, ownedKeys, primaryStreet) : null,
    };
  }

  const evidencedOwnedKeys = [...ownedKeys, ...planRateFamilies];
  return { done: false, targetKey, ownedKeys, evidencedOwnedKeys };
}

// Stage 3a — pricing lookup: run the estimator, the verified-override
// probe, and every "cannot price this" / "engine refuses this" exit.
// throwOnError (dispatch-time rechecks, codex #4810 r8): the best-effort
// inner catches below (estimate seed, verified-override probe) must NOT
// swallow a transient failure into a demoted answer when the caller is
// deciding whether to strip a pending draft's quote — they rethrow so the
// route leaves the draft pending with a 503.
// Returns { result, propertySeed, correctionsUnapplied } to hand to the
// outcome stage, or null for every fail-closed/refused exit this stage owns.
async function resolvePortalOfferPricingResult({ database, customerId, customer, targetKey, primaryStreet, propertyLookup, throwOnError, strictPriceSettings = false, sharedContext, movedFromPriorPremises }) {
  // Best-effort seed — a failed estimate read must not kill the card, it
  // just prices without the seed (and likely degrades to the CTA).
  let propertySeed = null;
  try {
    propertySeed = await readShared(sharedContext, 'propertySeed', () => (
      loadEstimateSeed(database, customerId, primaryStreet)
    ));
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[portal-offer] estimate seed skipped (${err.message})`);
  }

  // Verified-correction probe: identical to the report path — the absence
  // of a usable lookup result is what needs probing.
  let lookupProducedResult = false;
  // buildCustomerPricingResponse swallows a lookup throw into a profile-
  // only price; dispatch callers need it as an error (codex #4810 r9), so
  // it is captured here and rethrown after the pricer returns.
  let lookupError = null;
  const trackedPropertyLookup = async (address) => {
    let found;
    try {
      found = await propertyLookup(address);
    } catch (err) {
      lookupError = err;
      throw err;
    }
    if (found && !hasGlobalVerifyFlag(found.enriched || {})) lookupProducedResult = true;
    return found;
  };

  const { buildCustomerPricingResponse, addressForCustomer } = require('../customer-pricing-ai');
  const result = await buildCustomerPricingResponse({
    customer,
    prompt: OFFER_PROMPTS[targetKey],
    db: database,
    propertyLookup: trackedPropertyLookup,
    propertySeed,
    // The pricer's strict option (buildStartOffer alone asks for it): the
    // account must be free to start a plan, the price settings are loaded for
    // this one call, and a price marked for a hand check is withheld.
    strictPriceSettings,
  });

  let correctionsUnapplied = false;
  if (!lookupProducedResult) {
    try {
      const { hasVerifiedOverrides } = require('../property-lookup/lookup-cache');
      correctionsUnapplied = await hasVerifiedOverrides(addressForCustomer(customer));
    } catch (err) {
      if (throwOnError) throw err;
      correctionsUnapplied = true;
      logger.warn(`[portal-offer] verified-override probe failed, demoting to CTA (${err.message})`);
    }
  }

  if (throwOnError && lookupError) throw lookupError;
  // PRICING_UNAVAILABLE is the pricer's swallowed ownership-reader
  // failure — an outage, not an answer, for a dispatch caller.
  if (throwOnError && result?.code === 'PRICING_UNAVAILABLE') {
    throw Object.assign(new Error('pricing ownership lookup failed'), { code: 'PRICING_UNAVAILABLE' });
  }
  // Refusals that say something about OWNERSHIP are reported as such (a
  // requested-family caller must not read them as "nothing to offer" and
  // pitch — codex #4810 r12): the pricer's own ownership scope found the
  // family active (never re-priced), or its ownership reader failed.
  if (!result || result.code === 'PRICING_UNAVAILABLE') return { refusal: 'unavailable' };
  if ((result.alreadyIncluded || []).length) return { refusal: 'owned' };
  const { isCommercialProperty } = require('../pricing-engine/commercial-helpers');
  if (isCommercialProperty({ propertyType: result.property?.propertyType })) return null;

  const demoteForUnverified = await checkUnverifiedMovedMeasurements(
    database, customerId, customer, movedFromPriorPremises, sharedContext, correctionsUnapplied, throwOnError,
  );
  return { result, propertySeed, correctionsUnapplied: demoteForUnverified };
}

// Stage 3b — outcome: turn a resolved pricing result into the same payload
// shape both portal surfaces have always serialized (fingerprint hashes
// these exact fields — do not reorder or rename them). No fail-closed exits
// live here; every refusal already happened in stage 3a.
function composePricedOfferBasis({ result, propertySeed, correctionsUnapplied, targetKey, ownedKeys, evidencedOwnedKeys, customer, primaryStreet, optionId }) {
  const { incomplete: baselineIncomplete, unexpected: baselineUnexpected } = qualifyingBaselineMismatch(
    evidencedOwnedKeys, result.currentServiceKeys
  );

  const option = result.ok ? pickOption(result.options, targetKey, optionId) : null;
  const ambiguousTreeEvidence = targetKey === 'tree_shrub' && !!propertySeed?.zeroTreeCountAmbiguous;
  const seedRequiresVerification = !!propertySeed?.requiresFieldVerification;
  const priced = optionIsPriceable(option) && !baselineIncomplete && !baselineUnexpected
    && !ambiguousTreeEvidence && !correctionsUnapplied && !seedRequiresVerification
    && !rodentSetupFeeUnwaived(targetKey, result.currentServiceKeys);

  const payload = {
    serviceKey: targetKey,
    label: OFFER_LABELS[targetKey],
    mode: priced ? 'priced' : 'quote_cta',
    relationship: 'add',
    // Per-application is the ONLY price field this payload may carry —
    // same public-surface serialization rule as the report card.
    option: priced ? {
      id: option.id,
      label: option.label,
      cadence: option.cadence || '',
      perVisit: option.perVisit || null,
      waveguardTier: option.waveguardTier || null,
      confidence: option.confidence || null,
    } : null,
  };
  return {
    payload: { ...payload, fingerprint: offerFingerprint(payload) },
    // Server-only context (never serialized to the client): the FULL
    // quoted option (annual/monthly/perVisit and the engine-visible
    // fields), the pricing result (currentServiceKeys = the modeled
    // qualifying baseline), the customer row, and the seed the price used.
    option: priced ? option : null,
    result,
    customer,
    ownedKeys,
    propertySeed,
    primaryStreet,
  };
}

async function buildPortalOffer(customerId, database, opts = {}) {
  try {
    const basis = await composePortalOffer(customerId, database, opts);
    return basis ? basis.payload : null;
  } catch (err) {
    // Redacted (AGENTS PII rule): a DB/property error message can carry a
    // bound street address — log only the code, same as the report path.
    logger.warn(`[portal-offer] suppressed (code=${err?.code || 'none'})`);
    return null;
  }
}

// A REQUESTED family the customer already owns (never the ladder): never
// re-priced, and said so explicitly (mode 'owned', no option) so the caller
// can tell "already on the plan" from "cannot offer" (codex #4810 r2 P1).
function ownedBasis(targetKey, customer, ownedKeys, primaryStreet) {
  const payload = { serviceKey: targetKey, label: OFFER_LABELS[targetKey], mode: 'owned', relationship: 'owned', option: null };
  return { payload: { ...payload, fingerprint: offerFingerprint(payload) }, option: null, result: null, customer, ownedKeys, propertySeed: null, primaryStreet };
}

// Fail-closed answer for a REQUESTED family (never the ladder): the offer
// core could not establish that pitching this family is safe. No option, no
// price, no fingerprint (never customer-facing).
function unavailableBasis(targetKey, customer = null, ownedKeys = [], primaryStreet = null) {
  return {
    payload: { serviceKey: targetKey, label: OFFER_LABELS[targetKey] || targetKey, mode: 'unavailable', relationship: 'unknown', option: null },
    option: null, result: null, customer, ownedKeys, propertySeed: null, primaryStreet,
  };
}

// buildOfferForFamily(customerId, database, targetKey) → offer payload | null.
// The photo-triage lane's entry point (owner ruling 2026-09-25): the
// customer texted a photo of a specific thing, so the family is known and
// the ladder does not pick. Same composePortalOffer core, same suppression
// and demotion rules, same per-application-only payload. A family the
// customer already owns answers mode 'owned' (never re-priced); an
// unprovable premises or an ownership failure returns null — the caller
// advises instead of quoting either way.
// Answers: a priced/quote_cta offer; mode 'owned' (family on the plan);
// mode 'unavailable' (fail closed: ownership lookup threw, or a live plan
// rate sits on the family — the customer MAY already pay for it, so the
// caller must not pitch it); or null (nothing to offer: no recurring plan,
// inactive row, commercial, unprovable premises — a manual-quote
// conversation is fine).
// opts.throwOnError (dispatch-time callers, codex #4810 r7): a transient
// lookup failure must reach the caller as an ERROR so it can leave the
// draft pending for retry — converting it to 'unavailable' would read an
// outage as confirmed staleness. Creation-time callers keep the
// fail-closed 'unavailable' answer.
async function buildOfferForFamily(customerId, database, targetKey, { throwOnError = false, ...opts } = {}) {
  // Priced for the My Plan purchase list alone: unknown families here.
  if (PURCHASE_ONLY_FAMILIES.includes(targetKey)) return null;
  try {
    const basis = await composePortalOffer(customerId, database, { ...opts, targetKey, throwOnError });
    return basis ? basis.payload : null;
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[family-offer] fail closed (code=${err?.code || 'none'})`);
    return OFFER_PROMPTS[targetKey] ? unavailableBasis(targetKey).payload : null;
  }
}

// buildPortalPurchaseBasis(customerId, database) → basis | null.
// The one-tap purchase entry point: same offer machinery as buildPortalOffer
// (shared composePortalOffer core — the suppression ladder can never fork),
// opts.optionId prices one of the family's PURCHASE_CHOICES instead of the
// preferred option; any other id is ignored, and init's drift check refuses it.
// but only a PRICED offer is purchasable, and the caller additionally gets
// the server-side pricing context. Fail closed by contract: any failure or
// non-priced outcome returns null and the purchase route answers 409.
async function buildPortalPurchaseBasis(customerId, database, opts = {}) {
  try {
    const basis = await composePortalOffer(customerId, database, opts);
    if (!basis || basis.payload.mode !== 'priced' || !basis.option) return null;
    return basis;
  } catch (err) {
    // Redacted (AGENTS PII rule): same posture as the report/portal paths.
    logger.warn(`[one-tap-purchase] offer basis suppressed (code=${err?.code || 'none'})`);
    return null;
  }
}

// The start offer follows ONE visit, and that visit must be this customer's.
// Where the visit was needs no second proof: the caller then proves the
// ACCOUNT single-premises in the strict form (resolvePortalOfferPremises,
// unresolvedFails), and that proof reads every visit of the account. A stamp
// or a link that names another home fails it, and so does a link that cannot
// be resolved. The order matters: this read runs FIRST, so the proof reads
// the account after the visit is known to be on it, and a visit that joined
// the account a moment ago is among the rows the proof reads. A failed read
// throws, by buildStartOffer's contract.
async function visitIsOfCustomer(database, customerId, visitId) {
  const visit = await database('scheduled_services').where({ id: visitId, customer_id: customerId }).first('id');
  return Boolean(visit);
}

// The plan a start offer may price: the pricer's strict option prices pest
// control only (the standard pest price is the one whose settings rows it
// proves).
const START_OFFER_FAMILIES = Object.freeze(['pest_control']);
// The pricer's refusal of the account (PLAN_START_BLOCKED, the shared proof
// in plan-start-eligibility.js), as the reason this function answers.
// Each keeps its own word: the job holds a commercial or a closed account, and sends only an unproven address to
// the office to quote by hand.
const START_OFFER_REASON_OF_BLOCKER = Object.freeze({ has_plan: 'has_plan', commercial: 'commercial', not_live: 'not_live' });

// buildStartOffer(customerId, database, targetKey, { visitId }) → { option, reason }.
// The one-time job to plan offer's price (owner 2026-11-19): the standard
// plan of ONE family (START_OFFER_FAMILIES) for a customer who has NO plan.
// composePortalOffer answers null for that customer on purpose (its card ADDS
// a service to a plan), so this runs the same stages with the pricer's strict
// option (strictPriceSettings in customer-pricing-ai.js). The pricer then
// asks the shared proof whether the account may start a plan, prices on
// price settings it loads for this one call, and withholds a price that is
// marked for a hand check. Same premises proof, estimate seed and demotions
// as every other offer surface.
// `option` is the full quoted option for a priced answer, else null with the
// `reason` the app could not offer or price it:
//   'premises'   not a live, residential account that is proven
//                single-premises in the strict form (any visit at another
//                home, or with a link that cannot be resolved, fails it), or
//                the visit is not this customer's;
//   'has_plan'   the customer already holds a plan;
//   'commercial' the pricer's proof refused the account or the priced
//                property as a business (a saved record, or the property
//                lookup it resolved): no home to offer a plan to;
//   'not_live'   the pricer's proof refused the account as not live;
//   'not_priced' the home has no standard price the app may show alone.
// `visitId` is the visit the offer follows, and it is REQUIRED: it must be a
// visit of this customer (visitIsOfCustomer). The price is for the primary
// home, and the strict account proof shows that every visit of the account
// is there. WHICH visit earns an offer (a completed one-time pest job, its
// age, no later visit) is the sender's rule, not this function's: it prices
// for any visit of the customer.
// A priced answer is always the family's STANDARD plan (PREFERRED_OPTION_IDS):
// the offer names one plan, so pickOption's fallbacks (another cadence, the
// first option) are 'not_priced' here, never a price under the wrong name.
// THROWS on a failed read: the caller is a job that tries again, and an
// outage must never read as "this home cannot be priced". That covers the
// lookup (the default is the strict cache-only form of start-offer-lookup.js,
// so a failed cache read is not a miss and a failed correction read is not
// "no corrections"), the
// staff-correction probe, the proof's reads and the price settings
// (PRICING_CONFIG_UNAVAILABLE). One read does not throw: the pricer's read
// of the turf profile. The pest price uses no value of it, so a failed read
// of it cannot change the answer.
// `database` must not be a transaction: the pricer's strict option refuses
// one (it loads the price settings on the app's own connection).
async function buildStartOffer(customerId, database, targetKey, { propertyLookup = strictCacheOnlyPropertyLookup, visitId = null } = {}) {
  if (!customerId || !database || !visitId || !START_OFFER_FAMILIES.includes(targetKey)) {
    throw new Error('buildStartOffer: a customer, a database, a start offer family and the visit the offer follows are required');
  }
  // The visit first, then the account proof that reads it (visitIsOfCustomer).
  if (!(await visitIsOfCustomer(database, customerId, visitId))) return { option: null, reason: 'premises' };
  const premises = await resolvePortalOfferPremises(database, customerId, { unresolvedFails: true });
  if (!premises) return { option: null, reason: 'premises' };
  const { customer, primaryStreet } = premises;
  let pricing;
  try {
    pricing = await resolvePortalOfferPricingResult({
      database, customerId, customer, targetKey, primaryStreet, propertyLookup, throwOnError: true, strictPriceSettings: true,
    });
  } catch (err) {
    const reason = err?.code === 'PLAN_START_BLOCKED' ? START_OFFER_REASON_OF_BLOCKER[err.blocker] : null;
    if (!reason) throw err;
    return { option: null, reason };
  }
  if (!pricing || pricing.refusal) return { option: null, reason: 'not_priced' };
  // A customer who reaches the price holds no plan, so nothing is owned.
  const { option } = composePricedOfferBasis({
    ...pricing, targetKey, ownedKeys: [], evidencedOwnedKeys: [], customer, primaryStreet,
  });
  const standardPlan = option && option.id === PREFERRED_OPTION_IDS[targetKey];
  return standardPlan ? { option, reason: null } : { option: null, reason: 'not_priced' };
}

module.exports = {
  buildReportCrossSell,
  buildPortalOffer,
  buildOfferForFamily,
  buildPortalPurchaseBasis,
  buildStartOffer,
  // The two approved pushed cross-sell pillars (owner ruling 2026-11-21:
  // pest_control and lawn_care only — never push Tree & Shrub or Termite).
  OFFER_LADDER,
  // The families a customer may choose to add: the My Plan "Add a service"
  // list walks it, and a one-tap purchase accepts no family outside it.
  PURCHASE_FAMILIES,
  PURCHASE_CHOICES,
  // The cache-only lookup discipline both offer surfaces price under — the
  // one-tap purchase re-resolves the same property context through it (one
  // definition; a live lookup must never run inside a portal view).
  cacheOnlyPropertyLookup,
  // The mint re-runs this proof under its transaction lock for reports the
  // fallback branch admitted (GitHub #3391 round — see premisesProof stamp).
  customerHasOnlyPrimaryPremises,
  // The accepted-estimate property seed for a street — the plan-restart
  // mint (C4) prices under the same seed discipline as the offer surfaces,
  // so it is a real export (it stays in _private for the existing tests).
  loadEstimateSeed,
  // Test hooks: target matrix + priceability are the card's two decisions.
  _private: {
    pickOfferTarget, startFamilyForIdentity, pickOption, optionIsPriceable, offerFingerprint, OFFER_LADDER,
    GUARDED_OWNERSHIP_FAMILIES,
    rodentSetupFeeUnwaived,
    // Test hook: what the seed actually carries out of an accepted estimate
    // is the money-bearing contract here — every modifier it drops prices
    // as if the property did not have it.
    loadEstimateSeed, estimateRequiresFieldVerification, qualifyingBaselineMismatch,
  },
};
