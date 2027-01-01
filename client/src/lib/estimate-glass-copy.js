/**
 * Glass copy pack — the owner-approved copy repositioning for the estimate
 * surface (docs/archive/estimate-glass-plan.md, PR B; strings verbatim from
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
import { etDateString } from './timezone';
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
  ctaMain: 'Approve my plan and schedule',
  ctaBook: 'Book my first visit',
  ctaMicro: 'Cancel online anytime · Unlimited free callbacks · 90-day money-back guarantee',
  askTitle: 'Still deciding? Ask anything — instant answers',
  askExcerpt: 'Ask about pricing, treatments, scheduling, pets, kids, or what happens after approval — straight answers in seconds.',
  schedExcerpt: 'Our soonest openings — and if we’re already on your street that day, snag it and skip the line.',
  appTitle: 'Stop waiting around for service windows — watch your tech drive to your door, live',
  appExcerpt: 'Where’s the tech? Check your phone. What did we treat? Check your phone. Live GPS, photo reports, alerts you control.',
  appHouseholdLine: 'One login for the whole household — everyone in the loop, nobody playing messenger.',
  reviewsTitle: 'See why your neighbors switched to Waves',
  reviewsExcerpt: 'Real Google reviews — unedited, unfiltered, from people whose backyards look like yours.',
  textButton: 'Text us — fast answers',
  setupWaivedNote: 'Pay the year up front and we waive it — instantly.',
  // Title must hold for ANY plan size (owner 2026-07-10: "both services"
  // made no sense on a 3-service plan) — the discount applies plan-wide.
  lawnOfferTitle: 'Add Lawn Care — save on every service',
  // The Silver/10% mechanics are only true when lawn would be the SECOND
  // service; a pest + mosquito/tree/termite plan is already past Silver, so
  // multi-service estimates get the tier-agnostic body instead of a wrong
  // percentage claim.
  lawnOfferBody: 'Bundling bumps you up to WaveGuard Silver: 10% off your pest control AND your lawn care, on every visit.',
  lawnOfferBodyMulti: 'Bundling lawn care bumps your whole plan to the next WaveGuard tier — a bigger discount on every service, every visit.',
  lawnOfferButton: 'Add Lawn Care — unlock 10% off',
  lawnOfferButtonMulti: 'Add Lawn Care — unlock the next tier',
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
// Every factual claim is grounded in an already-shipped surface: the
// SERVICE_COPY baseline (estimate-copy.js), PriceCard's default guarantee
// line (all single-service categories), or GuaranteeStrip (all estimates).
// The voice repositioning changes TONE only — no new guarantees, products,
// or numbers are introduced here.
const GLASS_PEST = {
  heroH1: 'Hello {first}, your pest-free {city} plan is ready!',
  heroSub: 'We can start protecting your home as soon as {date}. Your plan includes exterior/interior pest protection, unlimited free callbacks, and a 90-day money-back guarantee \u2014 so you\u2019re not paying and praying the bugs stay gone in {city}.',
  eyebrow: 'Your pest-free home plan',
  aiTitle: 'Your price was built from your {city} home — not somebody else’s',
  aiBody: 'We didn’t guess. We measured your home, lot, roofline, and access points so your plan fits your actual property — not a generic average.',
  askChips: [
    'What precautions should I follow for pets and children?',
    'Can you treat inside?',
    'When am I charged?',
    'What if I still see bugs?',
  ],
};

// One-time project quotes have different terms than recurring plans (no
// cancel-anytime framing, no callback promise), so their micro line sticks
// to claims GuaranteeStrip already makes on every estimate. The license
// NUMBER itself is deliberately not repeated here — GuaranteeStrip renders
// the configured one (estimate.licenseNumber) in the same viewport, and a
// hardcoded copy would drift if the config changes.
const ONE_TIME_CTA_MICRO = 'Licensed & insured · Satisfaction guaranteed · Approve online in 60 seconds';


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
// aiBody claims). The residential-only promises (money-back guarantee, waived
// setup, "unlimited callbacks 100% guaranteed") are deliberately absent —
// they are not established commercial terms, so this pack must not inherit
// them (which is why commercial needed its own pack at all).
// No billing-method claims here (codex #3281 r2): commercial accepts run
// the MANUAL invoicing lane (commercialAcceptDepositExempt —
// 'commercial_manual_billing'), so "Auto Pay" / "cancel in the app" would
// describe a flow commercial accounts don't get. Structural terms only.
const GLASS_COMMERCIAL_CTA_MICRO = 'No long-term contract · Licensed & insured · Satisfaction guaranteed';
const GLASS_COMMERCIAL = {
  heroH1: 'Hello {first}, your commercial service plan is ready!',
  heroSub: 'Priced from your property’s actual specs — recurring exterior protection with interior service available on every visit, tenant-reported pests handled between visits, and no long-term contract.',
  eyebrow: 'Your commercial service plan',
  aiTitle: 'Your price was built from your property — not somebody else’s',
  aiBody: 'We measured your building, lot, and grounds from satellite imagery and county property records before pricing this plan — the price fits your actual property, not a generic average.',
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
  heroH1: 'Hello {first}, your commercial service plan is ready!',
  heroSub: 'Prepared for your property — the services, pricing, and terms below show exactly what’s included.',
  eyebrow: 'Your commercial service plan',
  aiTitle: 'This plan was prepared for your property',
  aiBody: 'The services and pricing in this plan were scoped to your property specifically — not a generic average.',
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
    heroH1: 'Hello {first}, your greener-lawn game plan is ready!',
    heroSub: 'Built for your actual turf — feeding, weed control, and fungus watch on a program that fits your lawn, backed by our 90-day money-back guarantee.',
    eyebrow: 'Your custom lawn program',
    // Lawn CTA terms drop "Unlimited free callbacks" (owner copy ruling
    // 2026-08-04): the shared default's callback claim sits directly under
    // the 6x/9x/12x tier cards and implies every cadence delivers the same
    // outcome — a lawn service call diagnoses and spot-treats a covered
    // issue; it cannot replay the applications a lower tier didn't buy.
    // Mixed pest+lawn bundles demote to the neutral line via the existing
    // distinct-micros rule in glassCtaMicroForKeys.
    ctaMicro: 'Cancel online anytime · Free between-visit service calls · 90-day money-back guarantee',
    aiTitle: 'Your price was built from your lawn — not somebody else’s',
    aiBody: 'We reviewed your lawn size, turf type, and current condition before pricing this program — your lawn, your price, nothing generic.',
    askChips: [
      'When will I see results?',
      'What about weeds?',
      'What precautions should I follow for pets and children?',
      'When do visits start?',
    ],
  },
  mosquito: {
    heroH1: 'Hello {first}, your mosquito-free backyard plan is ready!',
    heroSub: 'Targeted barrier protection where mosquitoes actually breed and rest — so evenings outside belong to you again, not the bugs.',
    eyebrow: 'Your mosquito protection plan',
    aiTitle: 'Priced from your actual lot — not a guess',
    aiBody: 'We reviewed your lot, vegetation, and mosquito resting zones before pricing this plan — treatment goes where the pressure actually is.',
    askChips: [
      'How fast does it work?',
      'What precautions should I follow for pets and children?',
      'What about my pool area?',
      'When does the season start?',
    ],
  },
  // The misting SYSTEM plan (GATE_MOSQUITO_MISTING): an install, then a monthly service. Hero, eyebrow and Waves AI card are the
  // owner-approved wording (2026-10-30, items B and E); the chips reuse the barrier pack's questions that hold for a system. The
  // CTA line is not set here: it stays the shared default the plan showed before (the owner approved no change to it).
  mosquito_misting: {
    heroH1: 'Hello {first}, your misting system estimate is ready!',
    heroSub: 'We install your misting system, then service it every month.',
    eyebrow: 'Your misting system plan',
    aiTitle: 'Priced from your system layout',
    aiBody: 'Your price is set by your system size and your nozzle and riser count.',
    askChips: [
      'How long does each visit last?',
      'What precautions should I follow for pets and children?',
      'What about my pool area?',
    ],
  },
  // Bed Weed Control, the plan (owner 2027-01-01). The words say what the protocol does: spray every visit, granules on three.
  bed_weed_control: {
    heroH1: 'Hello {first}, your bed weed control plan is ready!',
    heroSub: 'We treat the weeds in your landscape beds 6 times a year.',
    eyebrow: 'Your bed weed control plan',
    aiTitle: 'Priced from the size of your beds',
    aiBody: 'Your price is set by the size of your landscape beds.',
    askChips: [
      'What precautions should I follow for pets and children?',
      'How often do you come out?',
      'When am I charged?',
    ],
    ctaMicro: NO_GUARANTEE_CTA_MICRO,
  },
  tree_shrub: {
    heroH1: 'Hello {first}, your landscape protection plan is ready!',
    heroSub: 'Professional care for the palms, trees, and shrubs you’ve invested in — insects, mites, disease, and nutrition handled before problems cost you a plant.',
    eyebrow: 'Your tree & shrub program',
    // Tree & shrub service details explicitly note no company can guarantee
    // plant health: keep cancel-anytime + between-visit service calls without
    // inheriting the pest unlimited-callbacks / money-back guarantee line.
    ctaMicro: 'Cancel online anytime · Free between-visit service calls',
    aiTitle: 'Priced from your actual landscape — bed by bed',
    aiBody: 'We reviewed your beds, trees, and treatment needs before pricing this program — care matched to what’s actually planted.',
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
    heroH1: 'Hello {first}, your palm injection quote is ready!',
    heroSub: 'Trunk injections dosed per palm from the diagnosis — protection tailored to your palms, documented in writing on every visit.',
    eyebrow: 'Your palm injection plan',
    aiTitle: 'Dosed per palm — never a flat guess',
    aiBody: 'We reviewed the palm species, count, and diagnosis before pricing this service — priced per palm, not an average.',
    askChips: [
      'Which palms get injected?',
      'How often are injections done?',
      'Is lab testing needed first?',
      'When am I charged?',
    ],
    ctaMicro: NO_GUARANTEE_CTA_MICRO,
  },
  termite_bait: {
    heroH1: 'Hello {first}, your termite defense plan is ready!',
    heroSub: 'Bait stations standing guard around your home’s perimeter, monitored and documented — protection that’s working while you’re not thinking about it.',
    eyebrow: 'Your termite defense plan',
    aiTitle: 'Your price was built from your home’s actual perimeter',
    aiBody: 'We measured your home and its termite perimeter before pricing this protection — station coverage matched to your footprint.',
    askChips: [
      'What’s monitored?',
      'How often are stations checked?',
      'Who looks after the stations?',
      'What about active termites?',
    ],
    ctaMicro: NO_GUARANTEE_CTA_MICRO,
  },
  foam_recurring: {
    heroH1: 'Hello {first}, your recurring foam treatment plan is ready!',
    heroSub: 'Targeted drill-and-foam treatment at the points that matter, on a schedule that keeps the pressure down — documented every visit.',
    eyebrow: 'Your foam treatment plan',
    aiTitle: 'Scoped from your actual treatment points',
    aiBody: 'We reviewed the drill points and treatment areas before pricing this recurring plan — you’re paying for your home’s scope, not a flat guess.',
    askChips: [
      'What does each visit cover?',
      'How often do you come out?',
      'Can I prepay annually?',
      'What about active termites?',
    ],
    ctaMicro: NO_GUARANTEE_CTA_MICRO,
  },
  termite_trenching: {
    heroH1: 'Hello {first}, your termite barrier quote is ready!',
    heroSub: 'A full liquid barrier around your home — measured from your actual linear footage, applied by licensed pros, documented when it’s done.',
    eyebrow: 'Your termite barrier quote',
    aiTitle: 'Measured from your home — not a ballpark',
    aiBody: 'We mapped the trenching path and measured the exact linear footage behind this quote — the price fits your foundation, not an average one.',
    askChips: [
      'How long does the barrier last?',
      'Do you drill the concrete or driveway?',
      'What product is used?',
      'What’s covered?',
    ],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  pre_slab_termiticide: {
    heroH1: 'Hello {first}, your pre-slab termite treatment quote is ready!',
    heroSub: 'Treat the soil right before the slab pours — measured area, professional product, and documentation for your records.',
    eyebrow: 'Your pre-slab treatment quote',
    aiTitle: 'Priced from the measured treatment area',
    aiBody: 'This quote comes from the measured treatment area, the selected product, and your warranty option — nothing padded, nothing guessed.',
    askChips: [],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  bora_care: {
    heroH1: 'Hello {first}, your Bora-Care wood treatment quote is ready!',
    heroSub: 'Borate protection for the wood itself — measured from your actual treatment areas, applied once, defending long after we leave.',
    eyebrow: 'Your wood treatment quote',
    aiTitle: 'Priced from your measured treatment areas',
    aiBody: 'We priced this from the measured attic and surface areas and the product application rate — your square footage, your price.',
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
    heroH1: 'Hello {first}, your rodent defense plan is ready!',
    heroSub: 'Built for YOUR rodent situation — priced from your property’s actual conditions, with every visit documented, not a one-size-fits-all box of traps.',
    eyebrow: 'Your rodent defense plan',
    aiTitle: 'Built from your home’s actual entry risks',
    aiBody: 'We reviewed the conditions and entry risks driving rodent pressure at your property before pricing this plan — the plan matches the problem.',
    askChips: [
      'Trapping vs exclusion?',
      'Do I need sanitation?',
      'Is the inspection fee credited?',
      'How long until they’re gone?',
    ],
    ctaMicro: NEUTRAL_CTA_MICRO,
  },
  wdo_inspection: {
    heroH1: 'Hello {first}, your WDO inspection quote is ready!',
    heroSub: 'A property-specific wood-destroying organism inspection with the required Florida report after the inspection is completed.',
    eyebrow: 'Your WDO inspection quote',
    aiTitle: 'Prepared for the property shown on this estimate',
    aiBody: 'The inspection and reporting scope shown here applies to this property; it is not a pest-control treatment plan.',
    askChips: [],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  termite_foam: {
    heroH1: 'Hello {first}, your termite foam treatment quote is ready!',
    heroSub: 'A localized foam treatment for the identified termite treatment area, priced as one-time work.',
    eyebrow: 'Your targeted termite treatment quote',
    aiTitle: 'Prepared for the targeted treatment area',
    aiBody: 'This quote covers localized termite foam treatment, not recurring pest control or a whole-home liquid barrier.',
    askChips: ['Where will the foam be applied?', 'What does this treatment cover?', 'What precautions should I follow for this application?', 'How do I schedule the treatment?'],
    ctaMicro: ONE_TIME_NO_GUARANTEE_CTA_MICRO,
  },
  trap_only: {
    heroH1: 'Hello {first}, your trap-only monitoring plan is ready!',
    heroSub: 'Initial setup and inspection are shown separately from the ongoing monitoring cadence, so you can see exactly how the plan is structured.',
    eyebrow: 'Your trap-only monitoring plan',
    aiTitle: 'Built around the monitoring cadence selected for this property',
    aiBody: 'The priced lines separate setup, scheduled monitoring, and any additional callback allowance included in the plan.',
    askChips: ['What is included in setup?', 'How often are traps checked?', 'What happens if I need an extra callback?', 'How is the monitoring plan billed?'],
    ctaMicro: NEUTRAL_CTA_MICRO,
  },
  bundle: {
    heroH1: 'Hello {first}, your complete home protection plan is ready!',
    heroSub: 'Every service on this plan was priced from your actual property — one plan, one team accountable for all of it.',
    eyebrow: 'Your custom Waves plan',
    aiTitle: 'Your price was built from your property — not somebody else’s',
    aiBody: 'We reviewed your home, lot, and every service on this plan before pricing it — nothing here is generic.',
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

// One-time-only estimates carry different terms than recurring plans — no
// recurring callback promise, no money-back guarantee (the one-time
// price card states its own 30-day callback period). The category packs
// above all speak recurring-plan language ("unlimited free callbacks",
// "money-back guarantee"), so a one-time-only estimate overlays a
// terms-neutral hero (owner directive 2026-07-23). Every claim here is
// already shipped: "Licensed & insured · Satisfaction guaranteed" is the
// ONE_TIME_CTA_MICRO / GuaranteeStrip line, and the property-priced claim
// is the packs' own aiBody. AI copy, chips, and CTA micro stay the
// category pack's — only the hero promises change.
const GLASS_ONE_TIME_HERO = {
  heroH1: 'Hello {first}, your {city} service quote is ready!',
  heroSub: 'One visit, priced from your actual property — approve online and pick a day that works. Licensed & insured, satisfaction guaranteed.',
};
// Review-gated one-time quotes (cta.reviewBeforeBooking — e.g. priced
// termite trenching) can't self-book or accept online, so the "approve
// online and pick a day" clause would contradict the enforced review gate
// (codex P2 on #2969 r3) — they get the neutral confirm-with-you line.
const GLASS_ONE_TIME_HERO_REVIEW = {
  heroH1: GLASS_ONE_TIME_HERO.heroH1,
  heroSub: 'One visit, priced from your actual property — our team reviews it and confirms scheduling with you. Licensed & insured, satisfaction guaranteed.',
};
// The same heroes without the guarantee, for an estimate the server marks
// noGuaranteeClaims (a termite lane, or lanes it can't classify).
const GLASS_ONE_TIME_HERO_NO_GUARANTEE = {
  heroH1: GLASS_ONE_TIME_HERO.heroH1,
  heroSub: 'One visit, priced from your actual property — approve online and pick a day that works. Licensed & insured.',
};
const GLASS_ONE_TIME_HERO_REVIEW_NO_GUARANTEE = {
  heroH1: GLASS_ONE_TIME_HERO.heroH1,
  heroSub: 'One visit, priced from your actual property — our team reviews it and confirms scheduling with you. Licensed & insured.',
};

// A recurring estimate the server marks noGuaranteeClaims keeps its pack but
// never its guarantee: a hero subline that promises one (the pest pack's
// "unlimited free callbacks, and a money-back guarantee", lawn's "backed by
// our money-back guarantee", or a one-time service's callback/re-treatment
// promise) falls back to the bundle pack's subline, which claims only that
// the plan was priced from the property.

export function copyHasPlanTermsClaim(text) {
  return PLAN_TERMS_COPY.test(String(text || ''));
}

export function glassPackWithoutGuarantee(pack, scope = 'none') {
  if (!pack || scope === 'all') return pack;
  // Every field the page renders from a pack, not only the hero subline: a
  // string the scope does not allow (heroSub, eyebrow, the Waves AI card's
  // aiTitle and aiBody) falls back to the bundle pack's own field, and such
  // an ask chip is dropped. 'satisfaction' keeps "satisfaction guaranteed".
  // ctaMicro has its own path (glassCtaMicroForKeys).
  const neutral = GLASS_PACKS.bundle;
  let changed = false;
  const out = { ...pack };
  for (const [key, value] of Object.entries(pack)) {
    if (key === 'ctaMicro') continue;
    if (typeof value === 'string' && !copyAllowedInScope(value, scope)) {
      out[key] = copyAllowedInScope(neutral[key], scope) ? (neutral[key] ?? null) : null;
      changed = true;
    } else if (Array.isArray(value) && value.some((item) => !copyAllowedInScope(item, scope))) {
      out[key] = value.filter((item) => copyAllowedInScope(item, scope));
      changed = true;
    }
  }
  return changed ? out : pack;
}

export function glassOneTimeHeroOverlay(pack, { reviewBeforeBooking = false, preserveServiceHero = false, noGuarantee = false } = {}) {
  if (!glassCopyActive()) return null;
  if (preserveServiceHero && pack) return pack;
  const hero = noGuarantee
    ? (reviewBeforeBooking ? GLASS_ONE_TIME_HERO_REVIEW_NO_GUARANTEE : GLASS_ONE_TIME_HERO_NO_GUARANTEE)
    : (reviewBeforeBooking ? GLASS_ONE_TIME_HERO_REVIEW : GLASS_ONE_TIME_HERO);
  return { ...(pack || GLASS_PACKS.bundle), ...hero };
}

// One-time-only service hero (server contract pricing.oneTimeServiceCopy —
// roach cleanout, flea, wasp, bed bug, …) names the service actually quoted.
// It rides the page whether or not the category's glass COPY is released:
// the server-rendered page applies it unconditionally, so with glass off
// React must too (codex #3823 deferred P2) — a pack is synthesized from the
// service hero alone. A review-gated quote keeps the base pack's
// confirm-with-you subline (a pack subline may promise "approve online and
// pick a day" — codex #3823 pre-push P1); with no base pack the renderer's
// default subline stands.
export function glassPackWithOneTimeHero(basePack, oneTimeServiceCopy, { reviewBeforeBooking = false } = {}) {
  const hero = oneTimeServiceCopy?.hero;
  if (!hero) return basePack;
  return {
    ...(basePack || {}),
    eyebrow: hero.eyebrow,
    heroH1: hero.h1,
    heroSub: reviewBeforeBooking ? (basePack?.heroSub ?? null) : hero.sub,
  };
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
  ['bed_weed_control', /^bed[\s_-]*weed[\s_-]*control\b/],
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
  bed_weed_control: [
    'Every visit, we spray the weeds that are up. They stay standing while they die.',
    'On 3 of the 6 visits, we also put down granules that stop new weeds',
    'Each treatment is in your service report',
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

// ── Per-day value line ──────────────────────────────────────────────────────
// Recomputed per billing cadence with a cadence-matched comparison tail
// (price × periods / 365 — PriceCard's existing dayPrice math already yields
// exactly this, so only the wording changes).
export const GLASS_DAY_LINES = {
  quarterly: 'That’s about {amount}/day — less than a gas-station drink for year-round protection.',
  bi_monthly: 'That’s about {amount}/day — less than your morning coffee for year-round protection.',
  monthly: 'That’s about {amount}/day — a rounding error on the grocery bill, for always-on protection.',
};

// Per-day lines for the other recurring programs — one line per service (the
// comparison anchors the value, so it's service-matched rather than
// cadence-matched like pest). Keys mirror PriceCard's serviceKey() slugs;
// each value fans out to every billing cadence PriceCard can render.
const GLASS_SERVICE_DAY_LINES = {
  lawn_care: 'That’s about {amount}/day — a fraction of what re-sodding costs, for turf that’s handled all year.',
  mosquito: 'That’s about {amount}/day — less than a can of repellent, for a backyard you actually get to use.',
  tree_shrub: 'That’s about {amount}/day — less than replacing one dead shrub, to keep the whole landscape thriving.',
  bed_weed_control: 'That’s about {amount}/day for this plan.',
  termite_bait: 'That’s about {amount}/day — pennies next to what termite damage costs to repair, for protection that never clocks out.',
  palm_injection: 'That’s about {amount}/day — less than one replacement palm, to keep the ones you have healthy.',
  rodent_bait: 'That’s about {amount}/day for round-the-clock rodent monitoring.',
  foam_recurring: 'That’s about {amount}/day for targeted termite treatment that keeps the pressure down.',
  // Commercial pest (slug active once commercial glass is released): the
  // residential fallback said "home protection" on a business property.
  commercial_pest: 'That’s about {amount}/day for always-on protection for your business.',
};

const DAY_LINE_CADENCE_KEYS = ['quarterly', 'bi_monthly', 'monthly'];

// Day-line pack for a price section. Pest keeps its cadence-matched trio;
// other services expand their single line across the cadence keys; unknown
// keys return null so PriceCard falls back to the server-provided wording.
export function glassDayLinesFor(sectionServiceKey) {
  if (sectionServiceKey === 'pest_control') return GLASS_DAY_LINES;
  const line = GLASS_SERVICE_DAY_LINES[sectionServiceKey];
  if (!line) return null;
  return Object.fromEntries(DAY_LINE_CADENCE_KEYS.map((key) => [key, line]));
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

// ── Scheduler header qualifier ──────────────────────────────────────────────
// "Lock in your spot — openings as soon as {today|tomorrow|this week}" from
// the REAL first open slot (plan directive: dynamic, never a static claim).
// Returns null when there are no slots to make the claim from.
// Slot dates are ET wall-clock (lib/timezone.js: scheduling is ET, never
// browser-local), so "today" is measured against the ET calendar — a
// customer browsing from another timezone still sees the right label.
export function glassSchedQualifier(firstSlotYmd) {
  if (!firstSlotYmd) return null;
  const slotUtc = Date.parse(`${firstSlotYmd}T12:00:00Z`);
  const todayUtc = Date.parse(`${etDateString()}T12:00:00Z`);
  if (Number.isNaN(slotUtc) || Number.isNaN(todayUtc)) return null;
  const days = Math.round((slotUtc - todayUtc) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days <= 7) return 'this week';
  return null;
}

export function glassSchedTitle(qualifier) {
  return qualifier ? `Lock in your spot — openings as soon as ${qualifier}` : null;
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
