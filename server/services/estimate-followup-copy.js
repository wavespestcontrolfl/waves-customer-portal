/**
 * Per-category copy for the estimate drip (SMS + email).
 *
 * The estimate page already speaks per-category (client
 * estimate-glass-copy.js GLASS_PACKS; server SERVICE_COPY in
 * estimate-public.js) but every drip touch said "your Waves plan" no
 * matter what was quoted. This module gives the follow-up engine and the
 * estimate-delivery email the same category awareness, with copy that
 * echoes the glass packs' voice.
 *
 * Category resolution rides inferEstimateServiceLines (estimate-service-
 * lines.js) — it works from the raw estimates row the cron already holds,
 * so no extra queries. Lanes fold to: one residential lane keeps its key,
 * any commercial_* lane goes 'commercial', two-plus lanes go 'bundle',
 * nothing classifiable goes 'unknown' (property-generic copy only, the
 * same fallback rule as glassEstimateCopyFor).
 *
 * Truth scope (mirrors the glass packs — no new claims):
 * - Callbacks / money-back / no-contract lines render ONLY for the recurring
 *   residential lanes that already make those claims on the estimate page
 *   (pest, lawn, mosquito, tree & shrub, palm injection).
 * - rodent, termite (the service-lines lane folds bait AND the one-time
 *   trenching/pre-slab/Bora-Care/WDO quotes, so recurring terms can't be
 *   assumed), commercial, bundle (may contain rodent), and unknown get the
 *   terms-neutral line — the same demotion rule as glassCtaMicroForKeys.
 *
 * SMS strings stay GSM-7 (plain hyphens, straight apostrophes — an
 * em-dash flips the message to UCS-2 and doubles segments). Email strings
 * may use typographic dashes; they render as HTML.
 */

const { inferEstimateServiceLines } = require('./estimate-service-lines');
const logger = require('./logger');

const RECURRING_TERMS_BENEFIT =
  'No long-term contract, unlimited free callbacks, and a money-back guarantee.';
const LAWN_BENEFIT =
  'No long-term contract, free between-visit service calls, and a money-back guarantee.';
const TREE_SHRUB_BENEFIT =
  'No long-term contract, free between-visit service calls, and a real person answers when you reply.';
const NEUTRAL_BENEFIT =
  'Licensed and insured, satisfaction guaranteed — and a real person answers when you reply.';
// Termite and palm injection carry no guarantee of any kind (owner ruling:
// termite re-treatment requires the paid bond; palm injections are protection
// only, never a guarantee), so any estimate with a termite or palm injection
// lane, and any estimate whose lanes are unknown, gets the neutral line without
// "satisfaction guaranteed".
const NO_GUARANTEE_BENEFIT =
  'FDACS-licensed and insured, with the work documented when it’s done — and a real person answers when you reply.';
const TERMITE_LANES = new Set(['termite', 'commercial_termite_bait']);
const NO_GUARANTEE_LANES = new Set([...TERMITE_LANES, 'palm_injection']);
const RECURRING_TERMS_LANES = Object.freeze(['pest', 'lawn', 'mosquito', 'tree_shrub']);

// FAQ answers (owner-authored voice, 2026-07-21 "a few things folks
// usually ask"). Truth scope mirrors `benefit`: the no-contract and
// free-re-service answers exist ONLY on the recurring residential lanes
// that make those claims on the estimate page — everywhere else the slot
// is an empty string, and the email renderer drops empty FAQ rows, so the
// question itself disappears rather than getting a hedged non-answer.
const FAQ_START =
  'Whenever works for you. Most new customers pick a start date within 1–2 weeks.';
const FAQ_START_COMMERCIAL =
  'We schedule around your operation — reply with what works and we build the cadence from there.';
const FAQ_TERMS_RECURRING =
  'No. We don’t do commitment contracts — you can pause or cancel anytime.';
const FAQ_BETWEEN_VISITS_RECURRING =
  'Free re-service. Reply to a service reminder text and we’re back out.';
const FAQ_BETWEEN_VISITS_TREE_SHRUB =
  'Free between-visit service calls. Reply to a service reminder text and we’ll come take a look.';
const FAQ_PRICE =
  'Yes — for the quoted service, your price holds until the expiration date on your estimate. We’ll always tell you before anything changes.';

const ONE_TIME_MULTI_VISIT_HOOK =
  'Priced from your actual property — not somebody else’s.';
const ONE_TIME_MULTI_VISIT_INCLUDED =
  'Priced from your actual property — with every visit documented so you know exactly what was done.';

// Report-tour marketing videos (owner 2026-07-23: "videos to get potential
// customers excited about signing up"). Motion tours of the REAL report
// pages (fixture data, current UI) hosted as portal static assets; the
// email module renders an animated preview linked to the mp4. Truth scope:
// a category only gets a video of the report type its plan actually
// produces — pest/lawn/tree_shrub their own, palm injection folds into the
// tree & shrub report (its visits are documented on that report). The
// REPORT tours state the recurring-terms benefits on camera, as three
// closing cards cut word for word from RECURRING_TERMS_BENEFIT ("No
// long-term contract" / "Unlimited free callbacks" / "A money-back
// guarantee"), so ONLY packs carrying RECURRING_TERMS_BENEFIT may reference
// one — bundle/mosquito/rodent/termite/commercial/unknown get empty slots
// and the renderer drops the blocks. The APP tour (static block in the
// 20260723300000 migration, all categories) is deliberately TERMS-NEUTRAL
// on camera — its claims are app facts (visits, reschedule, reports,
// messages, payment methods and Auto Pay) and it shows no amount — so it
// stays safe for termite/commercial/bundle recipients. Any future re-cut
// that adds recurring-terms claims to the app tour must move it behind
// per-pack gating like the report tours.
//
// History: the report tours were off in emails from 2026-09-26, because
// the first cuts said "90-day money-back guarantee" on camera and the owner
// removed that promise. The files were re-cut 2026-11-22 from the current
// UI with no day count on the guarantee, no price and no star line; the
// owner watched the cuts and approved them (2026-11-22, "videos ok"). A
// later cut that changes an on-camera claim needs the owner's OK again; to
// take the report tours out of the emails, set this back to false.
const REPORT_TOUR_VIDEOS_LIVE = true;
// Held slugs keep empty slots while the switch is on.
// - Lawn: the 2026-11-22 lawn draft shows a re-entry countdown on camera, and a
//   fixed re-entry time is banned on every customer surface (AGENTS.md). Its
//   file under VIDEO_BASE is therefore still the first cut with the 90-day card.
// - Tree & Shrub (shared by palm_injection): its 2026-11-22 cut shows closing
//   cards promising "Unlimited free callbacks" and "A money-back guarantee",
//   which contradict Tree & Shrub and Palm Injection terms (owner approved
//   holding on 2026-11-30, "wording ok"). Take either slug out only in the PR
//   that ships its corrected re-cut after the owner's OK.
const REPORT_TOURS_HELD = new Set(['lawn', 'tree-shrub']);
// The cut date rides each report-tour link as a query. The static mount
// serves these files with a 1-hour max-age, so without it an email sent
// right after a re-cut could play a cached older cut. Set it to the new
// date with every report re-cut.
const REPORT_TOUR_CUT = '20261122';
const VIDEO_BASE = 'https://portal.wavespestcontrol.com/app-email/videos';

// smsHook completes the phrase "your Waves {smsHook}" so brand
// identification survives in every SMS body.
// `included` ("what your plan covers") and `process` ("how it works") are
// the substance slots (owner 2026-07-21: "better content for someone
// getting an estimate"). Every claim echoes an already-shipped estimate
// surface — the glass packs' heroSub lines and the drip's own report/app
// modules; no new guarantees, mechanics, products, or numbers. The
// termite fold covers bait AND one-time trenching/pre-slab quotes, so its
// lines stay outcome-neutral (measured + documented, never stations or
// cadence); rodent/commercial/bundle/unknown follow the same demotion
// rule as `benefit`.
const PACKS = {
  pest: {
    label: 'pest control',
    smsHook: 'pest-free home plan',
    headline: 'Your pest-free home plan is ready',
    hook: 'Your price was built from your home — lot, roofline, and entry points — not somebody else’s.',
    benefit: RECURRING_TERMS_BENEFIT,
    question: 'Wondering about pets and kids, interior treatment, or what happens if bugs come back? Reply and ask — a real person answers.',
    included: 'Exterior and interior pest protection on a recurring schedule, built around how bugs actually get into your home. And if pests show up between visits, callbacks are free and unlimited — that’s part of the plan, not an upsell.',
    process: 'Approve online, pick a time for your first visit, and your tech protects the outside and inside of your home — with a full report of what was treated and found after every visit.',
    faq: {
      start: FAQ_START,
      terms: FAQ_TERMS_RECURRING,
      betweenVisits: FAQ_BETWEEN_VISITS_RECURRING,
      price: FAQ_PRICE,
    },
    video: { slug: 'pest', caption: 'Tap to watch — what a real Waves pest control report looks like.' },
  },
  lawn: {
    label: 'lawn care',
    smsHook: 'greener-lawn program',
    headline: 'Your greener-lawn game plan is ready',
    hook: 'Your price was built from your lawn — size, turf type, and current condition — nothing generic.',
    benefit: LAWN_BENEFIT,
    question: 'Wondering when you’ll see results, or what happens with weeds? Reply and ask — a real person answers.',
    included: 'Feeding, weed control, and fungus watch on a program built for your turf type and its current condition — the applications your lawn needs, when it needs them.',
    process: 'Approve online and we schedule your first application. After every application you get a report of exactly what went down and why — and if something looks off between applications, you reply and we handle it.',
    faq: {
      start: FAQ_START,
      terms: FAQ_TERMS_RECURRING,
      betweenVisits: FAQ_BETWEEN_VISITS_RECURRING,
      price: FAQ_PRICE,
    },
    video: { slug: 'lawn', caption: 'Tap to watch — what a real Waves lawn report looks like.' },
  },
  mosquito: {
    label: 'mosquito protection',
    smsHook: 'mosquito-free backyard plan',
    headline: 'Your mosquito-free backyard plan is ready',
    hook: 'Targeted barrier protection where mosquitoes actually breed and rest on your lot — so evenings outside belong to you again.',
    benefit: RECURRING_TERMS_BENEFIT,
    question: 'Wondering how fast it works, or about pets and the pool area? Reply and ask — a real person answers.',
    included: 'Barrier treatment targeted at the spots where mosquitoes actually breed and rest on your lot — not a blanket fog and a hope.',
    process: 'Approve online, we schedule your first treatment, and your barrier stays maintained on schedule — with a report after every visit so you know exactly what was done.',
    faq: {
      start: FAQ_START,
      terms: FAQ_TERMS_RECURRING,
      betweenVisits: FAQ_BETWEEN_VISITS_RECURRING,
      price: FAQ_PRICE,
    },
  },
  tree_shrub: {
    label: 'tree & shrub care',
    smsHook: 'landscape protection plan',
    headline: 'Your landscape protection plan is ready',
    hook: 'Priced bed by bed from what’s actually planted — insects, mites, disease, and nutrition handled before problems cost you a plant.',
    benefit: TREE_SHRUB_BENEFIT,
    question: 'Wondering which trees get treated or what gets applied? Reply and ask — a real person answers.',
    included: 'Insects, mites, disease, and nutrition for the palms, trees, and shrubs you’ve invested in — professional care that catches problems before they cost you a plant.',
    process: 'Approve online and we schedule your first visit. Your landscape gets looked at bed by bed, treated for what it actually needs, and documented in your report every time.',
    faq: {
      start: FAQ_START,
      terms: FAQ_TERMS_RECURRING,
      betweenVisits: FAQ_BETWEEN_VISITS_TREE_SHRUB,
      price: FAQ_PRICE,
    },
    video: { slug: 'tree-shrub', caption: 'Tap to watch — what a real Waves tree & shrub report looks like.' },
  },
  palm_injection: {
    label: 'palm injection',
    smsHook: 'palm treatment plan',
    headline: 'Your palm treatment plan is ready',
    hook: 'Priced from your actual palms and their condition — treatment matched to what’s planted, not a generic average.',
    benefit: NO_GUARANTEE_BENEFIT,
    question: 'Wondering how injections work or when to treat? Reply and ask — a real person answers.',
    included: 'Treatment matched to your actual palms and their condition — targeted protection for the trees that anchor your landscape.',
    process: 'Approve online and we schedule your first visit — every treatment is documented in your report so you can see exactly what your palms received.',
    faq: {
      start: FAQ_START,
      terms: FAQ_TERMS_RECURRING,
      betweenVisits: '',
      price: FAQ_PRICE,
    },
    video: { slug: 'tree-shrub', caption: 'Tap to watch — what a real Waves tree & shrub report looks like.' },
  },
  rodent: {
    label: 'rodent defense',
    smsHook: 'rodent defense plan',
    headline: 'Your rodent defense plan is ready',
    hook: 'Built from your property’s actual conditions and entry risks — the plan matches the problem, not a one-size-fits-all box of traps.',
    benefit: NEUTRAL_BENEFIT,
    question: 'Wondering about trapping vs exclusion, or how long until they’re gone? Reply and ask — a real person answers.',
    included: 'A defense plan built around your property’s actual entry risks — matched to the problem you have, not a one-size-fits-all box of traps.',
    process: 'Approve online and we schedule your first visit — what we find and what we do is documented for you at every step.',
    faq: { start: FAQ_START, terms: '', betweenVisits: '', price: FAQ_PRICE },
  },
  termite: {
    label: 'termite protection',
    smsHook: 'termite protection quote',
    headline: 'Your termite protection quote is ready',
    hook: 'Measured from your home — not a ballpark — and documented when the work is done.',
    benefit: NO_GUARANTEE_BENEFIT,
    question: 'Wondering what’s covered or how long protection lasts? Reply and ask — a real person answers.',
    included: 'Protection measured from your home’s actual footprint — quoted from real measurements, not a ballpark, and documented when the work is done.',
    process: 'Approve online and we schedule the work — you get documentation of exactly what was done when it’s completed.',
    faq: { start: FAQ_START, terms: '', betweenVisits: '', price: FAQ_PRICE },
  },
  commercial: {
    label: 'commercial service',
    smsHook: 'commercial service proposal',
    headline: 'Your commercial service proposal is ready',
    hook: 'Scoped from your property and service cadence — priced for what the site actually needs.',
    benefit: NEUTRAL_BENEFIT,
    question: 'Questions about scope, cadence, or documentation? Reply here — a real person answers.',
    included: 'Service scoped to your site and your cadence — with the service documentation your business needs on file.',
    process: 'Approve the proposal and we coordinate scheduling around your operation — every service documented for your records.',
    faq: { start: FAQ_START_COMMERCIAL, terms: '', betweenVisits: '', price: FAQ_PRICE },
  },
  bundle: {
    label: 'home protection',
    smsHook: 'complete home protection plan',
    headline: 'Your complete home protection plan is ready',
    hook: 'Every service on this plan was priced from your actual property — one plan, one team accountable for all of it.',
    benefit: NEUTRAL_BENEFIT,
    question: 'Wondering what’s included or how the services work together? Reply and ask — a real person answers.',
    included: 'Every service on your plan was priced from your actual property — one plan, separate service visits on each service’s own schedule, and one team accountable for all of it.',
    process: 'Approve online once and we schedule everything — each service runs on its own right cadence, and every visit is documented in your report.',
    faq: { start: FAQ_START, terms: '', betweenVisits: '', price: FAQ_PRICE },
  },
  // One-time-only quotes (structural: no recurring dollars anywhere on the
  // estimate) carry NONE of the recurring-terms promises — #2969 built the
  // terms-neutral one-time hero for exactly this reason (30-day callback,
  // not unlimited callbacks / the money-back guarantee), and the report-tour
  // videos state the recurring terms on camera, so the video slots stay empty. Claims
  // echo the shipped one-time hero ("One visit, priced from your actual
  // property") and the unknown pack's documentation line only.
  one_time: {
    label: 'service quote',
    smsHook: 'service quote',
    headline: 'Your service quote is ready',
    hook: 'One visit, priced from your actual property — not somebody else’s.',
    benefit: NEUTRAL_BENEFIT,
    question: 'Wondering what’s included, or about pricing and scheduling? Reply and ask — a real person answers.',
    included: 'One visit, priced from your actual property — with the work documented so you know exactly what was done.',
    process: 'Approve online, pick a time, and your tech completes the treatment — documented so you know exactly what was done.',
    faq: { start: FAQ_START, terms: '', betweenVisits: '', price: FAQ_PRICE },
  },
  // Property-generic claims only, so nothing service-specific can be wrong
  // (same rule as glassEstimateCopyFor's unknown fallback). An unknown
  // estimate may be termite, so it makes no guarantee either.
  unknown: {
    label: 'service',
    smsHook: 'plan',
    headline: 'Your Waves plan is ready',
    hook: 'Your price was built from your actual property — not somebody else’s.',
    benefit: NO_GUARANTEE_BENEFIT,
    question: 'Wondering what’s included, or about pricing and scheduling? Reply and ask — a real person answers.',
    included: 'A plan priced from your actual property — with every visit documented so you always know what was done.',
    process: 'Approve online, we schedule your first visit, and you get a report after every visit.',
    faq: { start: FAQ_START, terms: '', betweenVisits: '', price: FAQ_PRICE },
  },
};

// Structural one-time-only detection defers to the same predicate the
// estimate page uses. Lazy call-time require: the route module is heavy and
// requiring it at module init from a service risks an init-order cycle; the
// totals fallback keeps the demotion truthful if the export ever moves.
// Fail-open to one-time demotion is wrong (it would strip honest recurring
// claims from plan estimates), so both legs answer only from real signals.
function estimateIsOneTimeOnly(estimate) {
  let estData = {};
  try {
    const raw = estimate?.estimate_data;
    estData = typeof raw === 'string' ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw : {});
  } catch { estData = {}; }
  try {
     
    const { isStructuralOneTimeOnlyEstimate } = require('../routes/estimate-public');
    if (typeof isStructuralOneTimeOnlyEstimate === 'function') {
      return isStructuralOneTimeOnlyEstimate(estData, estimate || {}) === true;
    }
  } catch { /* fall through to the totals check */ }
  const monthly = Number(estimate?.monthly_total) || 0;
  const annual = Number(estimate?.annual_total) || 0;
  const onetime = Number(estimate?.onetime_total) || 0;
  return monthly <= 0 && annual <= 0 && onetime > 0;
}

// Classifiable lane keys, or null when inference fails. Copy is decoration,
// never a blocker — an unclassifiable estimate just gets the
// property-generic pack.
function laneKeysFor(estimate) {
  try {
    const lines = inferEstimateServiceLines(estimate || {});
    return [...new Set(
      (lines || []).map((l) => l?.key).filter((k) => k && k !== 'unknown'),
    )];
  } catch (e) {
    logger.warn(`[estimate-followup-copy] service-line inference failed: ${e.message}`);
    return null;
  }
}

function copyCategoryForEstimate(estimate, keys = laneKeysFor(estimate)) {
  if (!keys || !keys.length) return 'unknown';
  if (keys.some((k) => k.startsWith('commercial_'))) return 'commercial';
  // One-time-only wins over every service-keyed pack: a one-time pest or
  // lawn quote must never inherit the recurring-terms benefit, FAQ answers,
  // or report-tour video those packs carry (estimator audit 2026-07-24).
  if (estimateIsOneTimeOnly(estimate)) return 'one_time';
  if (keys.length > 1) return 'bundle';
  return PACKS[keys[0]] ? keys[0] : 'unknown';
}

function packForEstimate(estimate) {
  return PACKS[copyCategoryForEstimate(estimate)];
}

const MULTI_VISIT_ONE_TIME_KEYS = new Set(['german_roach', 'flea', 'bed_bug', 'rodent_trapping']);
const MULTI_VISIT_ONE_TIME_RX = /german[\s_-]*roach|\broach[\s_-]+cleanout\b|\bflea(?:s|[\s_-]|\b)|\bbed[\s_-]*bugs?\b|\brodent[\s_-]*trapping\b/i;

function parseEstimateDataSafe(estimate) {
  const raw = estimate?.estimate_data;
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function collectOneTimeRowsForCopy(estData) {
  if (!estData || typeof estData !== 'object') return [];
  const rows = [];
  const push = (arr, filter) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (item && typeof item === 'object' && (!filter || filter(item))) rows.push(item);
    }
  };
  const notRecurring = (item) => item.recurring !== true && item.frequency !== 'recurring';
  for (const root of [estData.result, estData.engineResult, estData.results, estData]) {
    if (!root || typeof root !== 'object') continue;
    push(root.oneTime?.items);
    push(root.oneTime?.specItems);
    push(root.specItems);
    push(root.lineItems, notRecurring);
  }
  const proposal = estData.proposal;
  if (proposal && typeof proposal === 'object') {
    for (const building of (Array.isArray(proposal.buildings) ? proposal.buildings : [])) {
      push(building?.lineItems, (li) => li.frequency === 'one_time');
    }
    push(proposal.correctiveWork);
  }
  return rows;
}

function itemIsMultiVisitOneTime(item) {
  if (item.kind === 'discount' || item.kind === 'included' || item.quoteRequired === true || item.kind === 'quote_required') return false;
  try {
    const { oneTimeCopyKeyFor } = require('./estimate-one-time-copy');
    const copyKey = oneTimeCopyKeyFor(item);
    if (copyKey) return MULTI_VISIT_ONE_TIME_KEYS.has(copyKey);
  } catch { /* fall through to text fallback */ }
  const text = [item.service, item.offerKey, item.label, item.name, item.displayName, item.description]
    .filter(Boolean)
    .join(' ');
  return MULTI_VISIT_ONE_TIME_RX.test(text);
}

function inputObjectHasMultiVisit(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return ['germanRoach', 'flea', 'bedBug', 'rodentTrapping'].some((key) => {
    const val = obj[key];
    return val === true || (Boolean(val) && typeof val === 'object' && val.enabled !== false);
  });
}

function estimateIsMultiVisitOneTime(estimate) {
  const estData = parseEstimateDataSafe(estimate);
  const rows = collectOneTimeRowsForCopy(estData);
  if (rows.length > 0) return rows.some(itemIsMultiVisitOneTime);
  const inputContainers = [estData?.inputs, estData?.inputs?.services, estData?.services]
    .filter((obj) => obj && typeof obj === 'object' && Object.keys(obj).length > 0);
  if (inputContainers.length > 0) return inputContainers.some(inputObjectHasMultiVisit);
  return MULTI_VISIT_ONE_TIME_RX.test(String(estimate?.service_interest || ''));
}

/**
 * Email payload variables for the estimate templates. Every key is always
 * present (the unknown pack backstops), so template blocks that reference
 * them never render with holes.
 */
function followupEmailVars(estimate) {
  const keys = laneKeysFor(estimate);
  const category = copyCategoryForEstimate(estimate, keys);
  const pack = PACKS[category];
  // A termite or palm-injection lane drops the guarantee under ANY pack:
  // one-time trenching / pre-slab / Bora-Care / palm quotes fold to `one_time`,
  // mixed quotes to `bundle`, bait monitoring to `commercial`, and all three
  // otherwise carry "satisfaction guaranteed".
  const noGuarantee = (keys || []).some((k) => NO_GUARANTEE_LANES.has(k));
  const multiVisitOneTime = category === 'one_time' && estimateIsMultiVisitOneTime(estimate);
  const video = REPORT_TOUR_VIDEOS_LIVE && pack.video && !REPORT_TOURS_HELD.has(pack.video.slug) ? pack.video : null;
  return {
    service_label: pack.label,
    category_headline: pack.headline,
    category_hook: multiVisitOneTime ? ONE_TIME_MULTI_VISIT_HOOK : pack.hook,
    category_benefit: noGuarantee ? NO_GUARANTEE_BENEFIT : pack.benefit,
    category_question: pack.question,
    category_included: multiVisitOneTime ? ONE_TIME_MULTI_VISIT_INCLUDED : pack.included,
    category_process: pack.process,
    faq_start: pack.faq.start,
    faq_terms: pack.faq.terms,
    faq_between_visits: pack.faq.betweenVisits,
    faq_price: pack.faq.price,
    // Video slots are empty strings off-scope (or while the tours are
    // retired) — the email image/small_note blocks drop on blank
    // src/content, so the module vanishes cleanly.
    report_video_preview: video ? `${VIDEO_BASE}/waves-${video.slug}-tour-preview.gif?v=${REPORT_TOUR_CUT}` : '',
    report_video_url: video ? `${VIDEO_BASE}/waves-${video.slug}-tour.mp4?v=${REPORT_TOUR_CUT}` : '',
    report_video_caption: video ? video.caption : '',
  };
}

/**
 * The `{service_hook}` variable for the drip SMS templates — completes
 * "your Waves {service_hook}". Always non-empty.
 */
function followupSmsHook(estimate) {
  return packForEstimate(estimate).smsHook;
}

module.exports = {
  RECURRING_TERMS_LANES,
  TERMITE_LANES,
  copyCategoryForEstimate,
  followupEmailVars,
  followupSmsHook,
  _private: {
    PACKS,
    RECURRING_TERMS_BENEFIT,
    LAWN_BENEFIT,
    TREE_SHRUB_BENEFIT,
    NEUTRAL_BENEFIT,
    NO_GUARANTEE_BENEFIT,
    ONE_TIME_MULTI_VISIT_HOOK,
    ONE_TIME_MULTI_VISIT_INCLUDED,
    REPORT_TOUR_VIDEOS_LIVE,
    REPORT_TOURS_HELD,
    REPORT_TOUR_CUT,
    estimateIsMultiVisitOneTime,
  },
};
