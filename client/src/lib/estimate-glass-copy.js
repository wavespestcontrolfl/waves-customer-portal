/**
 * Glass copy pack — the owner-approved copy repositioning for the estimate
 * surface (docs/design/estimate-glass-plan.md, PR B; strings verbatim from
 * the approved blueprint's COPY object in
 * docs/design/estimate-glass-blueprint.js).
 *
 * Content activation is server-driven: the /data payload's glassDefault flag
 * releases the copy per category (GATE_ESTIMATE_GLASS_CATEGORIES; unset = all).
 * The old `?glass=1` / `?glass=0` URL override was retired 2026-07-07 (owner
 * decision) — glass is the only customer theme, so the per-link escape hatch
 * back to the pre-glass page no longer exists.
 */
import { useSyncExternalStore } from 'react';
import { PLAN_TERMS_COPY, copyAllowedInScope } from '@estimate-copy-claims';
import { classifyTermiteScope, TERMITE_SCOPE } from '@estimate-termite-scope';

// Estimate glass COPY release — category-scoped server-side. NOTE: only the
// marketing COPY still rides this flag; the glass THEME is now unconditional
// on every estimate. The server sends glassDefault per eligible category and
// EstimateViewPage calls setGlassDefault() from the /data payload before the
// loaded UI renders.
//
// MODULE-GLOBAL state read during render: without a subscription, a flag
// change (e.g. token B loading glassDefault:false after token A's true — the
// global survives the key={token} remount) never schedules a re-render, so
// components paint torn glass/plain copy. setGlassDefault notifies
// subscribers; EstimateViewPage subscribes ONCE at the tree root via
// useGlassCopyActive (no memo boundaries below it), which keeps every
// descendant's glassCopyActive() read consistent.
let glassDefaultReleased = false;
const glassDefaultSubscribers = new Set();

export function setGlassDefault(on) {
  const next = on === true;
  if (next === glassDefaultReleased) return;
  glassDefaultReleased = next;
  for (const notify of [...glassDefaultSubscribers]) notify();
}

export function glassCopyActive() {
  return glassDefaultReleased;
}

export function subscribeGlassDefault(listener) {
  glassDefaultSubscribers.add(listener);
  return () => glassDefaultSubscribers.delete(listener);
}

export function useGlassCopyActive() {
  return useSyncExternalStore(subscribeGlassDefault, glassCopyActive, glassCopyActive);
}

// Commercial glass release — server-driven exactly like glassDefault above
// (cta.commercialGlass on /data). When false, commercial rows fall through to
// the residential slugs and the residential copy renders. Same module-global
// + subscriber shape as glassDefault so a token-B payload can't paint torn
// commercial/residential copy after a token-A load.
let commercialGlassReleased = false;
const commercialGlassSubscribers = new Set();

export function setCommercialGlass(on) {
  const next = on === true;
  if (next === commercialGlassReleased) return;
  commercialGlassReleased = next;
  for (const notify of [...commercialGlassSubscribers]) notify();
}

export function commercialGlassActive() {
  return commercialGlassReleased;
}

export function subscribeCommercialGlass(listener) {
  commercialGlassSubscribers.add(listener);
  return () => commercialGlassSubscribers.delete(listener);
}

export function useCommercialGlassActive() {
  return useSyncExternalStore(subscribeCommercialGlass, commercialGlassActive, commercialGlassActive);
}

// ── Service-agnostic strings ────────────────────────────────────────────────
export const GLASS_COPY = {
  ctaMain: 'Approve and pick a time',
  // The line under the approve button when it covers a recurring plan. A pest
  // card already lists the return visits and the guarantee above the button
  // (glassPestHighlights), so there the line is ctaMicroShort.
  ctaMicro: 'Cancel online anytime · Unlimited free callbacks · 90-day money-back guarantee',
  ctaMicroShort: 'Cancel online anytime',
  textButton: 'Text us — fast answers',
  setupWaivedNote: 'Pay the year up front and we waive it.',
  // Title must hold for ANY plan size (owner 2026-07-10: "both services"
  // made no sense on a 3-service plan).
  lawnOfferTitle: 'Add lawn care',
  // The Silver/10% mechanics are only true when lawn would be the SECOND
  // service; a pest + mosquito/tree/termite plan is already past Silver, so
  // multi-service estimates get the tier-agnostic body instead of a wrong
  // percentage claim.
  lawnOfferBody: 'Bundling bumps you up to WaveGuard Silver: 10% off your pest control and your lawn care, on every visit.',
  lawnOfferBodyMulti: 'Bundling lawn care bumps your whole plan to the next WaveGuard tier: a bigger discount on every service, every visit.',
};

// Footer city line — GBP profiles (g.page short links from
// server/config/locations.js `googleReviewUrl`, `/review` suffix stripped so
// they open the profile, not the review composer).
export const GLASS_FOOTER_CITY_LINKS = [
  { label: 'Bradenton', href: 'https://g.page/r/CVRc_P5butTMEBM' },
  { label: 'Parrish', href: 'https://g.page/r/Ca-4KKoWwFacEBM' },
  { label: 'Sarasota', href: 'https://g.page/r/CRkzS6M4EpncEBM' },
  { label: 'Venice', href: 'https://g.page/r/CURA5pQ1KatBEBM' },
];

// ── Per-service packs ───────────────────────────────────────────────────────
// One pack per deriveServiceCategory value (server narrow list) + 'bundle'.
// A pack holds the page title, the example questions and, where the shared
// line does not apply, the line under the approve button.
const GLASS_PEST = {
  heroH1: '{first}, your pest control plan is ready',
  askChips: [
    'What precautions should I follow for pets and children?',
    'Can you treat inside?',
    'When am I charged?',
    'What if I still see bugs?',
  ],
};

// Termite work carries no guarantee of any kind (owner ruling: re-treatment
// needs the paid bond; the estimate drip applies the same rule server-side,
// estimate-followup-copy.js estimateMakesNoGuaranteeClaim). These are the
// page's termite slugs; the server's termite lane (estimate-service-lines.js)
// covers the same work: bait, foam, trenching, pre-slab, Bora-Care and WDO.
// Each keeps its existing micro line with the guarantee dropped, and nothing
// new is claimed.
const TERMITE_SLUGS = new Set([
  'termite_bait', 'foam_recurring', 'termite_trenching', 'pre_slab_termiticide',
  'bora_care', 'termite_foam', 'wdo_inspection',
]);
const ONE_TIME_NO_GUARANTEE_CTA_MICRO = 'Licensed & insured · Approve online in 60 seconds';
const NO_GUARANTEE_CTA_MICRO = 'Licensed & insured · No pressure — approve when you’re ready';

// Terms-neutral micro line: used whenever we cannot verify that the
// recurring contract/callback/guarantee terms apply to EVERY service the
// CTA covers (rodent plans, mixed non-termite compositions).
const NEUTRAL_CTA_MICRO = 'Licensed & insured · Satisfaction guaranteed · No pressure — approve when you’re ready';

// Commercial pack — every claim is grounded in standing owner statements or
// an already-shipped surface: interior treatment available on every visit
// (a customer-selectable priced component since owner 2026-08-17 — worded
// "available", not "included", so the claim stays true whether the customer
// keeps or removes it), tenant re-services included in the plan, tenants can
// join the portal/app for notifications, no-contract terms, and
// satellite/county-records pricing (the same methodology the residential
// facts card states). The residential-only promises (money-back guarantee, waived
// setup, "unlimited callbacks 100% guaranteed") are deliberately absent —
// they are not established commercial terms, so this pack must not inherit
// them (which is why commercial needed its own pack at all).
// No billing-method claims here (codex #3281 r2): commercial accepts run
// the MANUAL invoicing lane (commercialAcceptDepositExempt —
// 'commercial_manual_billing'), so "Auto Pay" / "cancel in the app" would
// describe a flow commercial accounts don't get. Structural terms only.
const GLASS_COMMERCIAL_CTA_MICRO = 'No long-term contract · Licensed & insured · Satisfaction guaranteed';
const GLASS_COMMERCIAL = {
  heroH1: '{first}, your commercial service plan is ready',
  askChips: [
    'What does each visit include?',
    'Do you treat inside the units?',
    'What if a tenant reports a pest?',
    'How do I cancel if I need to?',
  ],
  ctaMicro: GLASS_COMMERCIAL_CTA_MICRO,
};

// Terms-neutral commercial pack (codex #3281 r3) — the commercial identity
// is confirmed but the PEST pack's promises are not: authored proposals
// (operator-entered terms govern, and may state a commitment or per-visit
// interior billing the pest hero would contradict) and the non-pest
// commercial subtypes (lawn/tree/mosquito/termite/rodent never carry the
// interior-treatment or tenant-re-service promises). Every string here is
// claim-free: no scope, contract, or pricing-methodology assertions — the
// line items and authored terms speak for themselves.
const GLASS_COMMERCIAL_NEUTRAL = {
  heroH1: '{first}, your commercial service plan is ready',
  askChips: [
    'What does each visit include?',
    'How often are visits?',
    'How was this priced?',
    'How do I get started?',
  ],
  ctaMicro: 'Licensed & insured · Satisfaction guaranteed',
};

const GLASS_PACKS = {
  pest_control: GLASS_PEST,
  commercial: GLASS_COMMERCIAL,
  commercial_neutral: GLASS_COMMERCIAL_NEUTRAL,
  lawn_care: {
    heroH1: '{first}, your lawn care plan is ready',
    // Lawn CTA terms drop "Unlimited free callbacks" (owner copy ruling
    // 2026-08-04): the shared default's callback claim sits directly under
    // the 6x/9x/12x tier cards and implies every cadence delivers the same
    // outcome — a lawn service call diagnoses and spot-treats a covered
    // issue; it cannot replay the applications a lower tier didn't buy.
    // Mixed pest+lawn bundles demote to the neutral line via the existing
    // distinct-micros rule in glassCtaMicroForKeys.
    ctaMicro: 'Cancel online anytime · Free between-visit service calls · 90-day money-back guarantee',
    askChips: [
      'When will I see results?',
      'What about weeds?',
      'What precautions should I follow for pets and children?',
      'When do visits start?',
    ],
  },
  mosquito: {
    heroH1: '{first}, your mosquito control plan is ready',
    askChips: [
      'How fast does it work?',
      'What precautions should I follow for pets and children?',
      'What about my pool area?',
      'When does the season start?',
    ],
  },
  // The misting SYSTEM plan (GATE_MOSQUITO_MISTING): an install, then a monthly service. The chips reuse the barrier pack's questions that hold for a system. The
  // CTA line is not set here: it stays the shared default the plan showed before (the owner approved no change to it).
  mosquito_misting: {
    heroH1: '{first}, your misting system estimate is ready',
    askChips: [
      'How long does each visit last?',
      'What precautions should I follow for pets and children?',
      'What about my pool area?',
    ],
  },
  tree_shrub: {
    heroH1: '{first}, your tree and shrub plan is ready',
    // Tree & shrub service details explicitly note no company can guarantee
    // plant health: keep cancel-anytime + between-visit service calls without
    // inheriting the pest unlimited-callbacks / money-back guarantee line.
    ctaMicro: 'Cancel online anytime · Free between-visit service calls',
    askChips: [
      'Which trees get treated?',
      'What gets applied?',
      'When do visits start?',
      'Can I prepay annually?',
    ],
  },
  // Palm injections carry no guarantee (protocols.json: "Protection, never a
  // cure, never a guarantee") — keep a dedicated neutral pack so palm quotes
  // never inherit the pest money-back guarantee or fallback bundle copy.
  palm_injection: {
    heroH1: '{first}, your palm injection quote is ready',
    askChips: [
      'Which palms get injected?',
      'How often are injections done?',
      'Is lab testing needed first?',
      'When am I charged?',
    ],
    ctaMicro: NO_GUARANTEE_CTA_MICRO,
  },
  termite_bait: {
    heroH1: '{first}, your termite protection plan is ready',
    askChips: [
      'What’s monitored?',
      'How often are stations checked?',
      'Who looks after the stations?',
      'What about active termites?',
    ],
    ctaMicro: NO_GUARANTEE_CTA_MICRO,
  },
  foam_recurring: {
    heroH1: '{first}, your foam treatment plan is ready',
    askChips: [
      'What does each visit cover?',
      'How often do you come out?',
      'Can I prepay annually?',
      'What about active termites?',
    ],
    ctaMicro: NO_GUARANTEE_CTA_MICRO,
  },
  termite_trenching: {
    heroH1: '{first}, your termite barrier quote is ready',
    askChips: [
      'How long does the barrier last?',
      'Do you drill the concrete or driveway?',
      'What product is used?',
      'What’s covered?',
    ],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  pre_slab_termiticide: {
    heroH1: '{first}, your pre-slab termite treatment quote is ready',
    askChips: [],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  bora_care: {
    heroH1: '{first}, your Bora-Care wood treatment quote is ready',
    askChips: [
      'What does Bora-Care treat?',
      'What precautions should I follow with Bora-Care around pets and children?',
      'How long does it last?',
      'When should this be done?',
    ],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  // Scope-neutral on purpose: this category covers everything from
  // bait-station-only monitoring plans to full trapping + exclusion
  // remediation, so the hero must not promise removal or exclusion work —
  // the priced line items state what's actually included.
  rodent: {
    heroH1: '{first}, your rodent control plan is ready',
    askChips: [
      'Trapping vs exclusion?',
      'Do I need sanitation?',
      'Is the inspection fee credited?',
      'How long until they’re gone?',
    ],
    ctaMicro: NEUTRAL_CTA_MICRO,
  },
  wdo_inspection: {
    heroH1: '{first}, your WDO inspection quote is ready',
    askChips: [],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  termite_foam: {
    heroH1: '{first}, your termite foam treatment quote is ready',
    askChips: ['Where will the foam be applied?', 'What does this treatment cover?', 'What precautions should I follow for this application?', 'How do I schedule the treatment?'],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  trap_only: {
    heroH1: '{first}, your trap monitoring plan is ready',
    askChips: ['What is included in setup?', 'How often are traps checked?', 'What happens if I need an extra callback?', 'How is the monitoring plan billed?'],
    ctaMicro: NEUTRAL_CTA_MICRO,
  },
  bundle: {
    heroH1: '{first}, your Waves plan is ready',
    askChips: [
      'What’s included in this plan?',
      'How do the services work together?',
      'What precautions should I follow for pets and children?',
      'When am I charged?',
    ],
  },
};

export function glassEstimateCopyFor(serviceCategory) {
  if (!glassCopyActive()) return null;
  // Unknown/unclassified categories get the bundle pack — property-generic
  // claims only, so nothing service-specific can be wrong.
  return GLASS_PACKS[serviceCategory] || GLASS_PACKS.bundle;
}

// A one-time-only estimate is a quote for one job, not a plan. The packs name
// a recurring plan, so their title is replaced unless the pack is for the
// one-time service itself.
const GLASS_ONE_TIME_HEADLINE = '{first}, your service quote is ready';

// Drops the example questions an estimate's guarantee scope does not allow.
// ctaMicro has its own path (glassCtaMicroForKeys); the title claims nothing.
export function glassPackWithoutGuarantee(pack, scope = 'none') {
  if (!pack?.askChips || pack.askChips.every((chip) => copyAllowedInScope(chip, scope))) return pack;
  return { ...pack, askChips: pack.askChips.filter((chip) => copyAllowedInScope(chip, scope)) };
}

export function glassOneTimeHeroOverlay(pack, { preserveServiceHero = false } = {}) {
  if (!glassCopyActive()) return null;
  if (preserveServiceHero && pack) return pack;
  return { ...(pack || GLASS_PACKS.bundle), heroH1: GLASS_ONE_TIME_HEADLINE };
}

// One-time-only service title (server contract pricing.oneTimeServiceCopy:
// roach cleanout, flea, wasp, bed bug, …) names the service actually quoted.
// It rides the page whether or not the category's glass COPY is released:
// the server-rendered page applies it unconditionally, so with glass off
// React must too (codex #3823 deferred P2). The server's title keeps its
// older greeting for that page; this page drops the "Hello" and the "!".
export function glassPackWithOneTimeHero(basePack, oneTimeServiceCopy) {
  const h1 = oneTimeServiceCopy?.hero?.h1;
  if (!h1) return basePack;
  return { ...(basePack || {}), heroH1: String(h1).replace(/^Hello \{first\}, /, '{first}, ').replace(/!$/, '') };
}

// CTA micro line under the primary booking CTA. Recurring plans keep the
// service-agnostic recurring terms (contract/callbacks/guarantee — all
// already shipped on pest+lawn); packs override where those terms don't
// apply (one-time projects, rodent remediation).
export function glassCtaMicroFor(serviceCategory) {
  // Row/section slugs (PriceCard serviceKey) and page categories
  // (deriveServiceCategory) name rodent differently — fold them together.
  // Commercial row slugs (commercial_pest) fold to the commercial pack the
  // same way, so an auto-priced commercial CTA never advertises the
  // residential contract/callback/guarantee terms.
  const category = serviceCategory === 'rodent_bait' ? 'rodent'
    : serviceCategory === 'commercial_pest' ? 'commercial'
    : serviceCategory;
  const pack = GLASS_PACKS[category];
  return pack?.ctaMicro || GLASS_COPY.ctaMicro;
}

// Micro line for a CTA that covers MULTIPLE services (combined bundle CTA,
// or a synthetic unsplit-bundle section resolved via its memberKeys). The
// recurring terms line renders only when every covered service carries
// those terms; any override (rodent) or unresolvable key (synthetic
// 'bundle' with unknown composition) demotes to the terms-neutral line —
// a split rodent+lawn bundle must not advertise callback terms the rodent
// copy deliberately avoids (codex rd2).
//
// A CTA that covers termite work, or a service the page can't classify (it
// might be termite), never carries a guarantee: the same rule as the
// server's estimateMakesNoGuaranteeClaim.
export function glassCtaMicroForKeys(keys, { noGuarantee = false, scope = null } = {}) {
  const resolved = scope || (noGuarantee ? 'none' : 'all');
  if (resolved === 'none') return NO_GUARANTEE_CTA_MICRO;
  const micro = ctaMicroForKeyList(keys);
  if (resolved === 'all' || copyAllowedInScope(micro, resolved)) return micro;
  // A rodent or commercial service on the estimate: the approve line keeps
  // only "satisfaction guaranteed", never recurring plan terms.
  return NEUTRAL_CTA_MICRO;
}

function ctaMicroForKeyList(keys) {
  const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
  if (!list.length) return NO_GUARANTEE_CTA_MICRO;
  const slugs = list.map((key) => glassServiceSlug(String(key)));
  if (slugs.includes(null)) return NO_GUARANTEE_CTA_MICRO;
  const distinct = [...new Set(slugs.map((slug) => glassCtaMicroFor(slug)))];
  if (distinct.length === 1) return distinct[0];
  return slugs.some((slug) => TERMITE_SLUGS.has(slug) || slug === 'palm_injection') ? NO_GUARANTEE_CTA_MICRO : NEUTRAL_CTA_MICRO;
}

// Section-key → glass slug. Same substring vocabulary as PriceCard's
// serviceKey(), with two deliberate differences: 'pest' is checked FIRST
// (matching the server's recurringServiceKey semantics, where lawn_pest_*
// resolves to pest), and no match returns null instead of defaulting to
// pest_control — the server can emit synthetic section keys (e.g. the
// unsplittable multi-service 'bundle' section) that must NOT inherit
// pest copy, so callers keep the server-provided wording on null.
const EARLY_TERMITE_SLUG_BY_SCOPE = Object.freeze({
  [TERMITE_SCOPE.WDO]: 'wdo_inspection',
  [TERMITE_SCOPE.PRE_SLAB]: 'pre_slab_termiticide',
});
const TERMITE_SLUG_BY_SCOPE = Object.freeze({
  ...EARLY_TERMITE_SLUG_BY_SCOPE,
  [TERMITE_SCOPE.FOAM]: 'termite_foam',
  [TERMITE_SCOPE.RECURRING_FOAM]: 'foam_recurring',
  [TERMITE_SCOPE.TERMITE]: 'termite_bait',
});
// Same rule as the server's isMistingSystemIdentity (server/utils/mosquito-misting-system.js): the exact key shape, or "misting
// system" / "misting service plan" in a label. Bare "mosquito misting" is the barrier program's own wording and never matches.
const MISTING_SYSTEM_SLUG_PATTERN = /^\s*mosquito_misting(?:_[a-z0-9_]+)?\s*$|\bmisting[\s_-]+(?:systems?|service[\s_-]+plans?)\b/;
const PRIMARY_GLASS_SLUGS = Object.freeze([
  ['pest_control', /pest/],
  ['lawn_care', /lawn/],
  ['mosquito', /mosquito/],
  ['tree_shrub', /tree|shrub/],
]);
export function glassServiceSlug(keyOrLabel) {
  const raw = String(keyOrLabel || '').toLowerCase();
  const termiteScope = classifyTermiteScope(raw);
  // WDO/pre-slab certificate rows and explicitly named termite foam retain
  // their established early precedence. Product-only/historical foam names
  // still respect the primary pest/lawn/mosquito/tree ordering below.
  const earlyTermiteSlug = EARLY_TERMITE_SLUG_BY_SCOPE[termiteScope];
  if (earlyTermiteSlug) return earlyTermiteSlug;
  if (raw.includes('trap_only') || raw.includes('trap-only')) return 'trap_only';
  // A label that itself says termite and foam takes the termite-foam slug
  // here, its pre-existing non-adjacent rule ("Termite Treatment (Foam)").
  // Termidor-only foam names still respect the primary ordering below and
  // reach 'termite_foam' through TERMITE_SLUG_BY_SCOPE.
  if (raw.includes('termite') && raw.includes('foam')) return 'termite_foam';
  // Commercial PEST rows (commercial_pest keys / "Commercial Pest Control"
  // labels) get their own stack — but ONLY once the server has released
  // commercial glass (cta.commercialGlass → setCommercialGlass). Scoped to
  // pest deliberately: commercial_lawn / _tree_shrub / _mosquito /
  // _termite_bait / _rodent_bait keep their existing service slugs (codex
  // #3281 r1 — mapping every commercial row here promised pest-specific
  // interior/tenant terms on non-pest commercial plans). While the gate is
  // off this falls through to the residential slugs, exactly today's
  // behavior.
  if (commercialGlassReleased && raw.includes('commercial') && raw.includes('pest')) return 'commercial_pest';
  // The misting system plan is its own service: it must not read as the barrier mosquito program ('mosquito' is in its key and
  // label). Bare "misting" (the barrier program's own cycle copy) never matches.
  if (MISTING_SYSTEM_SLUG_PATTERN.test(raw)) return 'mosquito_misting';
  const primarySlug = PRIMARY_GLASS_SLUGS.find(([, pattern]) => pattern.test(raw))?.[0];
  if (primarySlug) return primarySlug;
  const termiteSlug = TERMITE_SLUG_BY_SCOPE[termiteScope];
  if (termiteSlug) return termiteSlug;
  if (raw.includes('palm')) return 'palm_injection';
  if (raw.includes('rodent') || raw.includes('bait station')) return 'rodent_bait';
  return null;
}

// ── Technical offer stack (pest) ────────────────────────────────────────────
// The bullets replacing the three-line pest inclusion list. The perimeter
// bullet states the real visit count when the plan carries one; the setup
// bullet renders only when the estimate actually carries a waivable setup
// fee (existing-customer pest estimates have neither the fee nor the
// annual-prepay option, so advertising the waiver there would be false).
export function glassPestInclusions(visitsPerYear, includeSetupBullet = false) {
  const visits = Number(visitsPerYear) > 0 ? Number(visitsPerYear) : 4;
  const bullets = [
    'Premium non-repellent + repellent solutions, matched to the target pest',
    `Protected ${visits}× a year — full perimeter, entry points, eaves & harborage zones, every visit`,
    'Interior treatment on your first visit, then whenever you ask — no awkward upsell, no surprise charge',
    'If pests come back, so do we — unlimited free callbacks, 100% guaranteed',
    '90-day money-back guarantee — if we can’t solve a covered problem, we refund your last service payment',
    'No contract, no cancellation fee — cancel online in three steps, no phone call',
  ];
  if (includeSetupBullet) {
    bullets.push('$99 setup disappears with annual billing — waived instantly');
  }
  return bullets;
}

const PEST_CADENCE_WORDS = { quarterly: 'every quarter', bi_monthly: 'every two months', monthly: 'every month' };

// What a recurring pest plan includes, in three lines above the approve
// button. Same facts as the full list above: outside every visit, inside on
// the first visit and then whenever the customer asks. Return visits and the
// guarantee are recurring plan terms: they need the full guarantee scope.
export function glassPestHighlights(cadenceKey, scope = 'all') {
  const every = PEST_CADENCE_WORDS[cadenceKey] || 'every visit';
  const treatment = `Outside treatment ${every}, inside whenever you ask`;
  return scope === 'all'
    ? [treatment, 'Free return visits if pests come back', '90-day money-back guarantee']
    : [treatment];
}

// ── Technical offer stacks (non-pest rows) ──────────────────────────────────
// Commercial interior bullet + its exterior-only replacement: with the
// selector set to exterior-only, "available on every visit" would contradict
// the sold scope (the tech is instructed EXTERIOR ONLY), so the swapped
// bullet states the real path back — the office and a reprice (codex #3432
// r8). glassRowInclusions performs the swap off opts.interiorSelected.
const COMMERCIAL_PEST_INTERIOR_BULLET = 'Interior treatment available on every visit — priced from your building, no surprise fees';
const COMMERCIAL_PEST_EXTERIOR_ONLY_BULLET = 'Exterior-only program — interior service can be added through our office, priced from your building';

// Glass rewrites of PriceCard's SERVICE_INCLUSIONS, keyed by the same
// serviceKey() slugs. Same facts as the baseline lists (what each program
// actually does) plus guarantee lines already shipped elsewhere on the page
// (GuaranteeStrip on the report pages) — tone changes, claims don't.
const GLASS_SERVICE_INCLUSIONS = {
  lawn_care: [
    'Seasonal treatments matched to YOUR turf and program — never a one-size-fits-all spray',
    'Weed, fungus, and chinch-bug pressure checked every visit — caught early, not after the brown patch',
    'Every treatment documented and carried forward — your lawn’s history drives the next visit',
    // Guarantee + no-contract bullets trimmed (owner 2026-09-02): the approve
    // CTA's micro line under the lawn card states both, so they read twice.
  ],
  mosquito: [
    'Barrier treatment where mosquitoes actually rest — shaded foliage and harborage, not a fog-and-go',
    'Standing-water and breeding-pressure checks every visit — we cut the problem at its source',
    'Weather-aware timing so treatments work instead of washing away',
    '90-day money-back guarantee — if we can’t solve a covered problem, we refund your last service payment',
    'No contract, no cancellation fee — cancel online anytime',
  ],
  // Owner-approved misting plan bullets (2026-10-30, item C), then the same generic guarantee and cancel lines the barrier list ends with.
  mosquito_misting: [
    'Every month, we check the tank, the timer, the tubing and the spray from each nozzle.',
    'Every third visit, we clean every nozzle and replace the filter.',
    'Only Waves technicians refill the tank, and the cabinet stays locked.',
    '90-day money-back guarantee — if we can’t solve a covered problem, we refund your last service payment',
    'No contract, no cancellation fee — cancel online anytime',
  ],
  tree_shrub: [
    'Ornamentals inspected at every visit — insect, mite, and disease pressure caught before it costs you a plant',
    'Seasonal plant-health treatments matched to what’s actually planted',
    'Observations carried forward — your landscape’s health history in one place',
    'No contract, no cancellation fee — cancel online anytime',
  ],
  termite_bait: [
    'Bait stations on duty around your home’s perimeter — termites work around the clock, so do the stations',
    'Every station check documented — you see the evidence, not just a bill',
    'Annual termite inspection support included',
    'No long-term contract — protection you keep because it’s working',
  ],
  palm_injection: [
    'Palm health and canopy checked at every service',
    'Nutrition and pest-pressure support dosed per palm — not per averages',
    'Decline or recovery tracked visit to visit, in writing',
  ],
  rodent_bait: [
    'Exterior bait stations monitored and documented every visit',
    'Activity tracked so you can SEE the pressure drop',
    'Entry-point observations flagged before they become invasions',
  ],
  foam_recurring: [
    'Targeted drill-and-foam treatment at active termite points — not blanket spraying',
    'Recurring coverage on your selected cadence — pressure stays down because we keep showing up',
    'Every treatment documented and carried forward',
  ],
  // Commercial stack — same grounding rule as the GLASS_COMMERCIAL pack:
  // owner-stated terms and shipped-app facts only, no residential guarantee
  // claims. "Products applied" is what the service report already documents.
  commercial_pest: [
    'Recurring exterior treatment — foundation, entry points, and grounds on your scheduled cadence',
    COMMERCIAL_PEST_INTERIOR_BULLET,
    'Tenant-reported pests handled between visits — re-service requests are included in the plan',
    'Tenants can be added to the Waves app for arrival alerts and service reports',
    'Every visit documented — time on site, areas treated, and products applied',
    'No long-term contract — stay because it works, not because you\u2019re locked in',
  ],
};

// Row-level inclusions under glass: pest keeps its visit-count-aware stack;
// every other service gets its glass rewrite; unknown keys fall back to
// null so PriceCard keeps the baseline SERVICE_INCLUSIONS list (fail-safe:
// no glass list means no new claims).
export function glassRowInclusions(rowServiceKey, visitsPerYear, includeSetupBullet = false) {
  if (rowServiceKey === 'pest_control') {
    return glassPestInclusions(visitsPerYear, includeSetupBullet);
  }
  return GLASS_SERVICE_INCLUSIONS[rowServiceKey] || null;
}

// Scope-aware commercial inclusions (codex #3432 r8 + r9): on an explicit
// exterior-only selection, ANY interior-claiming bullet must give way to the
// office-reprice line — applied by PriceCard AFTER stack selection so it
// covers every gate combination (commercial glass stack, the residential
// pest stack when cta.commercialGlass is false,
// and the baseline non-glass list). Only interiorSelected === false on a
// commercial pest row transforms; anything else returns the stack untouched.
export function applyCommercialExteriorScope(items, isCommercialPestRow, interiorSelected) {
  if (!isCommercialPestRow || interiorSelected !== false || !Array.isArray(items)) return items;
  const out = [];
  let swapped = false;
  for (const line of items) {
    if (/interior/i.test(String(line))) {
      if (!swapped) { out.push(COMMERCIAL_PEST_EXTERIOR_ONLY_BULLET); swapped = true; }
      // Additional interior-claiming lines collapse into the single swap.
    } else {
      out.push(line);
    }
  }
  return out;
}

// Palm-care inclusion bullet text for a Tree & Shrub row/card carrying a
// positive palm count (owner 2026-09-24: palms are priced inside T&S via the
// routine palm-care reserve — no separate line item, no new fee, just an
// extra bullet). Pure; null for zero/absent/invalid counts. Shared by both
// the row-list appender below and PriceCard's ROWLESS single-service T&S
// card (an engine-backed split section has no perServiceTreatments row to
// append a list bullet to — see frequency.palmCount).
export function treeShrubPalmBulletText(palmCount) {
  const n = Number(palmCount);
  if (!Number.isInteger(n) || n <= 0) return null;
  return `Includes care for your ${n} palm${n === 1 ? '' : 's'} — slow-release palm fertilizer, plus insect treatment when needed`;
}

// Palm-care inclusion bullet for a Tree & Shrub row carrying a positive
// service-line palm count. Pure and additive: called by PriceCard AFTER the
// glass/baseline inclusion list is chosen, so it never mutates the shared
// GLASS_SERVICE_INCLUSIONS / SERVICE_INCLUSIONS arrays. Zero/absent/invalid
// count returns items unchanged (byte-identical list).
export function withTreeShrubPalmBullet(items, palmCount) {
  const bullet = treeShrubPalmBulletText(palmCount);
  if (!Array.isArray(items) || !bullet) return items;
  return [...items, bullet];
}

// ── Tier display ────────────────────────────────────────────────────────────
// Every tier shows its real name. Recurring pest control (quarterly /
// bi-monthly / monthly) IS the WaveGuard Bronze plan — that's the product's
// name, so the badge says "WaveGuard Bronze" (owner directive 2026-07-11;
// reverses the earlier "Home Protection" softening, which read as a different
// product). Callers render "WaveGuard {result}", so a label that already
// carries the prefix is normalized to the bare tier name.
export function glassTierDisplay(tierLabel) {
  const raw = String(tierLabel || '').replace(/^WaveGuard\s+/i, '');
  return raw.toLowerCase() === 'bronze' ? 'Bronze' : tierLabel;
}

// ── Slot-search summary rewrite ─────────────────────────────────────────────
// The find-slots summary opens on a negative ("No route near you that day
// yet, but here are N open times for …"). Under glass it leads with what IS
// available; a morning/afternoon/evening/weekend qualifier from the
// customer's own search phrasing is folded in when present.
export function glassRewriteSlotSummary(summary, query = '') {
  const text = String(summary || '');
  // The server uses singular grammar for one result ("here is 1 open time"),
  // so match both forms — a one-slot day is the case that most needs the
  // positive framing.
  const m = text.match(/^No route near you that day yet, but here (?:are|is) (\d+) open times? for ([A-Za-z]+),? (.+?)\.?$/);
  if (!m) return summary;
  const times = `open time${m[1] === '1' ? '' : 's'}`;
  const qualifier = String(query).match(/\b(morning|afternoon|evening|weekend)\b/i);
  return qualifier
    ? `${m[1]} ${times} for ${m[2]} ${qualifier[1].toLowerCase()} (${m[3]}) — pick what works:`
    : `${m[1]} ${times} for ${m[2]}, ${m[3]} — pick what works:`;
}
