'use strict';

// ============================================================
// estimate-one-time-copy.js — customer-facing copy for ONE-TIME services
// on the estimate page (owner directive 2026-09-03: a one-time row must
// read like the recurring plan cards — what the visit involves, what the
// customer gets back, and the terms — not one sentence).
//
// One pack (estimate-one-time-copy.json), resolved SERVER-SIDE only. The
// server-rendered page reads it directly; the React page receives the
// resolved copy on the /data contract (`item.copy` per breakdown row and
// `pricing.oneTimeServiceCopy` for the Waves AI card + Ask Waves chips), so
// the two paths cannot drift. Every bullet is grounded in the matching
// wavespestcontrol.com service page or the tech protocol
// (server/config/protocols.json); guarantee terms per owner ruling
// 2026-09-03: roach cleanout + flea = 100% Waves Guarantee, one-time pest =
// 30-day callback, termite/WDO carry no guarantee line (waves-content
// termite ruling), bed bug = the website's written 30-day guarantee.
//
// A row that resolves to no key renders exactly as before (fail-safe: no
// pack entry means no new claims). Pre-slab and Bora-Care keep their
// existing dedicated hero/legacy-note copy in estimate-public.js. Pre-slab
// is a regulated certificate surface like WDO and deliberately has NO pack;
// Bora-Care's pack adds the row bullets only.
// ============================================================

const PACK = require('./estimate-one-time-copy.json');
const { areaAddOnConfig } = require('./pricing-engine/constants');
const {
  hasPurchasedTrenchingWarranty,
  PURCHASED_TRENCHING_WARRANTY_BULLET,
  hasIncludedReentryGuarantee,
  includedReentryTerms,
  optInTermiteRenewalClause,
} = require('../../shared/estimate-purchased-warranty.cjs');
const { GUARANTEE_COPY, copyAllowedInScope, serviceGuaranteeScope, withoutClaimsOutsideScope } = require('../../shared/estimate-copy-claims.cjs');

// The copy scope an option set asks for: an explicit guaranteeScope, else the
// older noGuaranteeClaims boolean (true means 'none').
function copyScope({ noGuaranteeClaims = false, guaranteeScope = null } = {}) {
  if (guaranteeScope === 'none' || guaranteeScope === 'satisfaction' || guaranteeScope === 'all') return guaranteeScope;
  return noGuaranteeClaims ? 'none' : 'all';
}
const NO_GUARANTEE_HERO = 'Review the itemized service scope and terms below. Licensed & insured.';

function searchText(item = {}) {
  return [item.service, item.offerKey, item.label, item.name, item.displayName, item.detail, item.det]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
}

// Copy key for a one-time breakdown row, or null. The pricer's service key
// (server/services/pricing-engine/service-pricing.js) is AUTHORITATIVE:
// a recognized key maps directly, a key on the no-copy list returns null,
// and any other present key returns null too — label/detail text is only
// consulted for legacy rows that carry NO service key at all (a
// one_time_pest row whose detail mentions fleas must never inherit the
// flea package's scope or guarantee — codex pre-push P1).
const SERVICE_KEY_TO_COPY = {
  german_roach: (item) => (isCommercialGermanRoachItem(item) ? 'commercial_german_roach' : 'german_roach'),
  // Only the one-price treatment: the first-visit fee of a pest plan and a quote sold by home size keep their own text.
  pest_initial_roach: (item) => (item.pricingModel === 'cockroach_flat' ? 'cockroach_treatment' : null),
  vehicle_german_roach: 'vehicle_cockroach_treatment',
  flea_package: 'flea',
  bed_bug: 'bed_bug',
  bed_bug_chemical: 'bed_bug',
  bed_bug_heat: 'bed_bug',
  wasp: 'wasp',
  stinging_insect: 'wasp',
  stinging_insect_v2: 'wasp',
  // Only the retainer row carries the monitoring-plan pack — the setup fee
  // and extra-callback component rows stay bare (codex #3823 r1 P2).
  trap_only_retainer: 'trap_only',
  rodent_trapping: 'rodent_trapping',
  rodent_trapping_followup: 'rodent_trapping',
  rodent_exclusion: 'rodent_exclusion',
  exclusion: 'rodent_exclusion',
  exclusion_v2: 'rodent_exclusion',
  // rodent_plugging / rodent_wire_mesh price a component (N entry points,
  // measured linear feet) — never the whole-home exclusion pack (codex
  // #3823 r1 P1); they stay unresolved until they get their own copy.
  termite_foam: 'termite_foam',
  foam_drill: 'termite_foam',
  trenching: 'termite_trenching',
  termite_trenching: 'termite_trenching',
  termite_bait_installation: 'termite_bait',
  one_time_pest: 'one_time_pest',
  pest_initial_cleanout: 'one_time_pest',
  initial_pest_cleanout: 'one_time_pest',
  pest_cleanout: 'one_time_pest',
  one_time_mosquito: 'one_time_mosquito',
  one_time_lawn: 'one_time_lawn',
  rodent_inspection: 'rodent_inspection',
  rodent_sanitation: 'rodent_sanitation',
  rodent_dead_animal_removal: 'rodent_dead_animal_removal',
  rodent_dead_animal_sanitation: 'rodent_dead_animal_sanitation',
  rodent_bait_setup: 'rodent_bait_setup',
  termite_bait: 'termite_bait',
  bora_care: 'bora_care',
  boracare: 'bora_care',
  plugging: 'plugging',
  palm_injection: 'palm_injection',
  tree_shrub: 'tree_shrub_one_time',
};

// Label-only fallback for legacy rows with no service key. WDO is
// deliberately absent everywhere: a regulated FDACS certificate surface
// stays narrative-free (AGENTS.md), so it never resolves to a pack.
function copyKeyFromText(item = {}) {
  const nameText = [item.name, item.label, item.displayName].filter(Boolean).join(' ').toLowerCase();
  const text = searchText(item);
  if (nameText.includes('roach') && nameText.includes('cleanout')) return 'german_roach';
  if (/initial german roach|roach knockdown/.test(nameText)) return null;
  if (/\bflea/.test(nameText)) return 'flea';
  if (/\bbed bugs?\b/.test(nameText)) return 'bed_bug';
  if (/\bwasps?\b|\bhornets?\b|yellow ?jackets?|stinging insect/.test(nameText)) return 'wasp';
  if (/\btrap only\b/.test(text)) return 'trap_only';
  if (/\btrapping\b/.test(nameText)) return 'rodent_trapping';
  // Component rodent work (measured wire mesh, a finite number of plugs)
  // must never inherit the whole-home exclusion pack — even when the legacy
  // label also says "Exclusion" (codex #3823 r7 P1). Checked BEFORE the
  // broad exclusion match, mirroring the keyed no-copy handling above.
  if (/wire mesh|entry[- ]?point|\bplugging\b|\bplugs?\b/.test(nameText)) return null;
  if (/\bexclusion\b/.test(nameText)) return 'rodent_exclusion';
  if (/\bfoam\b/.test(nameText) && /termite|termidor/.test(text)) return 'termite_foam';
  if (/\btrench/.test(nameText)) return 'termite_trenching';
  if (/one ?time pest|initial pest cleanout|general pest cleanout/.test(nameText)) return 'one_time_pest';
  if (/one ?time mosquito/.test(nameText)) return 'one_time_mosquito';
  if (/one ?time lawn/.test(nameText)) return 'one_time_lawn';
  return null;
}

// Area add-ons (GATE_AREA_ADDONS) share one service key, so the pack key is
// the add-on's own catalog key (area_addon_<addOnKey>). An unknown add-on key
// resolves to no copy: no entry means no new claims.
function areaAddOnCopyKey(item = {}) {
  const key = areaAddOnConfig(item)?.serviceKey;
  return key && PACK[key] ? key : null;
}

// One own visit holds every add-on on the estimate: only the line that carries
// the visit's drive is "its own visit"; the others are done on that same visit.
// A row stored before carriesVisitDrive existed has no flag and keeps the
// own-visit wording.
function areaAddOnVisitCopy(item = {}) {
  if (item.visitContext === 'sameTripAddOn') return 'Priced for the same visit as your other booked service';
  return item.carriesVisitDrive === false
    ? 'Done on the same visit as your other add-on treatments'
    : 'Priced as its own visit';
}

// Fills the tier and the visit context into an area add-on's bullets. A row
// with no tier drops the bullet that names the area rather than print a blank.
// Bullets of every other service carry no placeholder and come back unchanged.
function fillAreaAddOnLines(lines = [], item = {}) {
  const tier = Number(item.tierSqFt);
  const area = tier > 0 ? `${tier.toLocaleString('en-US')} sq ft` : null;
  const visit = areaAddOnVisitCopy(item);
  return lines
    .filter((line) => area || !line.includes('{Area}'))
    .map((line) => line.replace('{Area}', area || '').replace('{Visit}', visit));
}

const COMMERCIAL_GERMAN_ROACH_PACK = {
  headline: 'Commercial Kitchen German Roach Cleanout (4 Visits)',
  outcome: 'Four-visit commercial kitchen cleanout targeting harborage, equipment voids, and breeding zones. Requires an active monthly commercial pest plan.',
  includes: [
    '4 structured cleanout visits targeting commercial kitchen harborage and equipment voids',
    'Non-repellent crack-and-crevice treatment, insect growth regulator (IGR), and commercial gel bait rotation',
    'Active monthly commercial pest plan required for ongoing kitchen protection',
  ],
  terms: 'Requires an active monthly commercial pest plan.',
  hero: {
    eyebrow: 'Commercial Kitchen Cleanout',
    h1: '{Visits}-Visit Commercial German Roach Cleanout',
    sub: 'Structured 4-visit commercial kitchen eradication program sized to your facility square footage. Requires an active monthly commercial pest plan.',
  },
  aiTitle: 'How This Commercial Cleanout Is Priced',
  aiBody: 'Pricing is based on verified commercial building square footage and covers all four structured cleanout visits. Ongoing monthly commercial pest service is required to keep kitchen harborage clear.',
  askChips: ['What prep is needed before visit 1?', 'How are the 4 visits spaced?', 'How does the monthly commercial plan work?'],
};

function isCommercialGermanRoachItem(item = {}) {
  return item.isCommercial === true || item.commercialPricingMode === 'auto_estimate';
}

function oneTimeCopyKeyFor(item = {}) {
  if (!item || typeof item !== 'object') return null;
  if (item.kind === 'discount' || item.kind === 'included' || item.quoteRequired === true || item.kind === 'quote_required') return null;
  const service = String(item.service || '').toLowerCase().trim();
  if (service === 'area_addon') return areaAddOnCopyKey(item);
  if (service) {
    const entry = SERVICE_KEY_TO_COPY[service] || null;
    const mapped = typeof entry === 'function' ? entry(item) : entry;
    if (mapped === 'plugging' && item.pluggingV2 === true) return 'plugging_v2';
    return mapped;
  }
  const fromText = copyKeyFromText(item);
  if (fromText === 'german_roach' && isCommercialGermanRoachItem(item)) return 'commercial_german_roach';
  return fromText;
}

function visitWord(n) {
  const words = { 1: 'One', 2: 'Two', 3: 'Three', 4: 'Four' };
  return words[n] || String(n);
}

function fillVisits(str, visits) {
  if (!str) return str;
  const n = Number(visits) || 0;
  return String(str)
    .replace(/\{Visits\}/g, n > 0 ? visitWord(n) : 'Multiple')
    .replace(/\{visits\}/g, n > 0 ? `${visitWord(n).toLowerCase()} visits` : 'multiple visits');
}

// Visit count for a row: the persisted field, else the "— N Visit Program"
// tail a legacy roach label carries (codex #3823 pre-push P1 — stored rows
// predate the visits field).
function rowVisits(item = {}) {
  const stored = Number(item.visits) || (item.pricingModel === 'cockroach_flat' ? Number(item.treatments) || 0 : 0);
  if (stored > 0) return stored;
  const label = [item.name, item.label, item.displayName, item.detail, item.det].filter(Boolean).join(' ');
  const m = /\b(\d+|one|two|three|four)\s*[- ]?visit/i.exec(label);
  if (!m) return 0;
  const words = { one: 1, two: 2, three: 3, four: 4 };
  return Number(m[1]) || words[m[1].toLowerCase()] || 0;
}

// calculateStingingPrice() prices from nest count/type, location, urgency,
// and after-hours only — no aggressiveness, height, or removal inputs — so
// its rows get the v2 provenance/hero wording (codex #3823 r7 P2).
function isStingingV2(item = {}) {
  return String(item.service || '').toLowerCase() === 'stinging_insect_v2';
}

// Trap-only retainer billing mode: the persisted flag (carried through the
// legacy mapper), else the pricer's own row text ("Monthly, 12-month
// agreement" / "Annual prepaid"); unknown → null (generic terms).
function trapOnlyBilling(item = {}) {
  const flag = String(item.retainerBilling || item.trapOnlyRetainerBilling || '').toLowerCase();
  if (flag === 'monthly' || flag === 'annual') return flag;
  const text = searchText(item);
  if (/12 month agreement|per month|\/month/.test(text)) return 'monthly';
  if (/annual prepaid|\/year/.test(text)) return 'annual';
  return null;
}

// Bora-Care purchased area: the pricer persists atticSqFt (null on a
// surface-only job) and surfaceSqFt (null on an attic-only job).
function boraCareScope(item = {}) {
  const attic = Number(item.atticSqFt) > 0;
  const surface = Number(item.surfaceSqFt) > 0;
  if (attic && surface) return 'both';
  if (attic) return 'attic';
  if (surface) return 'surface';
  return 'unknown';
}

function bedBugMethod(item = {}) {
  const text = searchText(item);
  if (/\bhybrid\b/.test(text)) return 'hybrid';
  if (/\bheat\b/.test(text)) return 'heat';
  if (/\bchemical\b|\bliquid\b/.test(text)) return 'chemical';
  return 'default';
}

// Resolved row copy for a one-time breakdown row:
//   { key, outcome, includes: [...], assurance|null, terms }
// `includes` carries the assurance as its last bullet when present, so the
// renderers list it exactly like the recurring card's guarantee bullet.
// Rodent trapping rows priced under unlimited callbacks (before the owner
// ruling of 2026-09-26) carry unlimitedCallbacks:true / an 'unlimited'
// allowance, or predate those fields: their saved estimate keeps the
// open-ended trap-check wording. A row with a finite allowance renders
// exactly that saved count (1 under the current rule, which the Pricing
// Logic validator pins).
function trappingSavedChecks(item = {}) {
  if (item.unlimitedCallbacks === true) return null;
  const allowance = item.includedFollowUps ?? item.includedCallbacks;
  if (allowance === '' || allowance == null) return null;
  const n = Number(allowance);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function isLegacyUnlimitedTrapping(item = {}) {
  return trappingSavedChecks(item) == null;
}

const CHECK_WORDS = ['no', 'one', 'two', 'three', 'four', 'five'];
function fillTrapChecks(text, checks) {
  if (typeof text !== 'string') return text;
  const n = checks ?? 1;
  const word = CHECK_WORDS[n] || String(n);
  return text
    .replace('{Checks}', `${n} trap-check visit${n === 1 ? '' : 's'}`)
    .replace('{checks}', `${word} trap check${n === 1 ? '' : 's'}`);
}

// A whole-home exclusion row (GATE_EXCLUSION_WHOLE_HOME) includes the 1-year re-entry guarantee in
// its price. The bullet and the renewal terms ride ONLY a row whose own flag says so (fail closed);
// like a purchased trenching warranty, they survive a guarantee scope.
function includedReentryCopy(key, item, entry) {
  if (key !== 'rodent_exclusion' || !hasIncludedReentryGuarantee(item)) return { lines: [], terms: null };
  return { lines: [entry.reentryBullet], terms: includedReentryTerms(item) };
}

function withOptInTermiteRenewalTerms(key, item, terms) {
  if (key !== 'bora_care' && key !== 'termite_trenching') return terms;
  const clause = optInTermiteRenewalClause(item);
  if (!clause) return terms;
  return terms ? `${terms} ${clause}` : clause;
}

function resolveOneTimeServiceCopy(item = {}, options = {}) {
  const scope = copyScope(options);
  const key = oneTimeCopyKeyFor(item);
  if (!key) return null;
  if (key === 'commercial_german_roach') {
    return {
      key: 'commercial_german_roach',
      headline: COMMERCIAL_GERMAN_ROACH_PACK.headline,
      outcome: COMMERCIAL_GERMAN_ROACH_PACK.outcome,
      summary: COMMERCIAL_GERMAN_ROACH_PACK.outcome,
      includes: [...COMMERCIAL_GERMAN_ROACH_PACK.includes],
      terms: COMMERCIAL_GERMAN_ROACH_PACK.terms,
    };
  }
  const entry = PACK[key];
  if (!entry) return null;
  const visits = rowVisits(item);
  const includes = [...(entry.includes || [])];
  if (entry.includesByVisits) {
    const variant = entry.includesByVisits[String(visits)] || entry.includesByVisits.default || [];
    includes.push(...variant);
  }
  if (entry.includesByMethod) {
    const variant = entry.includesByMethod[bedBugMethod(item)] || entry.includesByMethod.default || [];
    // Method bullet leads the list (it is the treatment itself).
    includes.unshift(...variant);
  }
  // Sold-scope adjustments (codex #3823 r1): copy must never promise
  // scope or a guarantee the priced row does not carry.
  let outcome = entry.outcome;
  let assurance = entry.assurance || null;
  let terms = entry.terms || null;
  let lines = includes;
  if (key === 'flea') {
    const exteriorPriced = ['priced', 'requires_confirmation'].includes(String(item.exteriorStatus || ''));
    if (!exteriorPriced) {
      lines = lines.filter((line) => line !== entry.yardBullet);
      outcome = entry.outcomeInteriorOnly || outcome;
    }
    // Fail closed: the guarantee line rides ONLY a row that carries the
    // conditional-retreat warranty; a missing/unknown warrantyType (legacy
    // row) gets no promise (codex pre-push P1). A row that also persists
    // the pricer's retreat window (guaranteeWindowDaysAfterFollowUp +
    // maxIncludedRetreats) states the exact terms; otherwise the generic
    // line makes no numeric promise.
    if (String(item.warrantyType || '').toLowerCase() !== 'conditional_retreat') {
      assurance = null;
    } else {
      const days = Number(item.guaranteeWindowDaysAfterFollowUp) || 0;
      const retreats = Number(item.maxIncludedRetreats) || 0;
      if (days > 0 && retreats > 0 && entry.assuranceWindow) {
        assurance = entry.assuranceWindow
          .replace('{retreats}', retreats === 1 ? 'one free retreat' : `${visitWord(retreats).toLowerCase()} free retreats`)
          .replace('{days}', String(days));
      }
    }
  }
  // Bed bug: the guarantee line rides a priced (warranty-eligible) result
  // only — quote-required rows fail closed (owner ruling 2026-09-03).
  if (key === 'bed_bug' && item.warrantyEligible !== true) {
    assurance = null;
  }
  // Raw pricer rows carry the removal price under pricingBreakdown/removal;
  // normalized rows carry the derived flag — accept either.
  const nestRemovalSelected = item.nestRemovalSelected === true
    || Number(item?.pricingBreakdown?.removal) > 0 || !!item.removal;
  if (key === 'wasp' && !nestRemovalSelected) {
    // The stinging-v2 pricer (calculateStingingPrice) has no removal
    // input at all, so its rows never offer removal as an add-on (codex
    // #3823 r7 P2); the legacy wasp/stinging pricers do.
    const noRemoval = isStingingV2(item) ? entry.noRemovalBulletV2 : entry.noRemovalBullet;
    lines = lines.map((line) => (line === entry.removalBullet ? noRemoval : line));
    outcome = entry.outcomeNoRemoval || outcome;
  }
  // Fail closed: the colony-transfer claim rides ONLY a row whose chemistry
  // is known to be non-repellent; missing chemistry gets the barrier wording.
  if (key === 'termite_trenching' && String(item.chemistryType || '') !== 'non_repellent') {
    outcome = entry.outcomeRepellent || outcome;
  }
  // Trenching: the warranty-period inspection bullet rides a sold warranty
  // tier only (repellent products default to 'none') — codex #3823 r3 P1.
  const purchasedTrenchingWarranty = key === 'termite_trenching' && hasPurchasedTrenchingWarranty(item);
  if (key === 'termite_trenching' && !purchasedTrenchingWarranty) {
    lines = lines.filter((line) => line !== PURCHASED_TRENCHING_WARRANTY_BULLET);
  }
  lines = fillAreaAddOnLines(lines, item);
  // Unit-band one-time pest (GATE_UNIT_BAND_PRICING) is interior-only —
  // the row's includedScope says so and its scopeNote already lists the
  // exclusions, so the exterior-perimeter bullet is swapped for the
  // interior-unit bullet (codex #3823 r6 P1).
  if (key === 'one_time_pest' && /^interior_/.test(String(item.includedScope || ''))) {
    lines = lines.map((line) => (line === entry.exteriorBullet ? entry.interiorUnitBullet : line));
  }
  // Exclusion: vent screening is a priced option — the bullet rides only a
  // row that says it was included (codex #3823 r5 P1).
  if (key === 'rodent_exclusion' && item.includesScreening !== true) {
    lines = lines.filter((line) => line !== entry.screeningBullet);
  }
  const reentry = includedReentryCopy(key, item, entry);
  lines = [...lines, ...reentry.lines];
  if (reentry.terms) terms = reentry.terms;
  // Trap-only: the monthly plan is a 12-month agreement — the terms must
  // say so (codex #3823 r8 P1); annual is prepaid; unknown keeps generic.
  if (key === 'trap_only') {
    const billing = trapOnlyBilling(item);
    if (billing === 'monthly') terms = entry.termsMonthly || terms;
    else if (billing === 'annual') terms = entry.termsAnnual || terms;
  }
  // Bora-Care: the wood bullet follows the measured area — a surface-only
  // quote never promises attic framing (codex #3823 r8 P1); a row with no
  // measurements gets location-neutral wording.
  if (key === 'bora_care') {
    const scope = boraCareScope(item);
    const bullet = scope === 'both' ? entry.woodBullet
      : scope === 'attic' ? entry.woodBulletAttic
        : scope === 'surface' ? entry.woodBulletSurface
          : entry.woodBulletNeutral;
    lines = lines.map((line) => (line === entry.woodBullet ? bullet : line));
  }
  if (key === 'rodent_trapping') {
    if (isLegacyUnlimitedTrapping(item)) {
      outcome = entry.outcomeLegacy || outcome;
      lines = lines.map((line) => (line === entry.checksBullet ? entry.checksBulletLegacy : line));
    } else {
      const checks = trappingSavedChecks(item);
      lines = lines.map((line) => (line === entry.checksBullet ? fillTrapChecks(line, checks) : line));
    }
  }
  // Rodent inspection: the fee credit carries the row's configured window
  // (creditableWithinDays); no window on the row ⇒ no credit promise.
  if (key === 'rodent_inspection') {
    const days = Number(item.creditableWithinDays) || 0;
    if (days > 0 && entry.creditBullet) lines.push(entry.creditBullet.replace('{creditDays}', String(days)));
  }
  // A row's normal assurance cannot override the estimate's guarantee scope
  // (for example, stale pest pricing beside authored termite work, or a
  // commercial job). Keep the sold visit scope and payment terms while
  // removing the promises the scope does not allow ('satisfaction' keeps
  // "satisfaction guaranteed", 'none' keeps no guarantee claim).
  if (scope !== 'all') {
    if (scope === 'none' || !copyAllowedInScope(assurance, scope)) assurance = null;
    if (!copyAllowedInScope(outcome, scope)) outcome = entry.outcomeNoGuarantee || outcome;
    if (!copyAllowedInScope(outcome, scope)) outcome = 'Your service follows the written scope and terms in this estimate.';
    const retainedLines = [...(purchasedTrenchingWarranty ? [PURCHASED_TRENCHING_WARRANTY_BULLET] : []), ...reentry.lines];
    lines = lines.filter((line) => retainedLines.includes(line) || copyAllowedInScope(line, scope));
    if (!reentry.terms && !copyAllowedInScope(terms, scope)) terms = withoutClaimsOutsideScope(terms, scope) || 'Your written service scope and terms apply.';
  }
  return {
    key,
    outcome: fillVisits(outcome, visits),
    includes: lines.map((line) => fillVisits(line, visits)).concat(assurance ? [assurance] : []),
    assurance,
    terms: withOptInTermiteRenewalTerms(key, item, terms),
  };
}

// Page-level copy for a ONE-TIME-ONLY estimate — hero eyebrow/headline/
// subline, and (where the pack carries them) the Waves AI card + Ask Waves
// chips. The billable rows must all resolve to ONE key (mixed one-time
// quotes keep the category-derived copy). Returns
//   { key, hero: { eyebrow, h1, sub }, aiTitle?, aiBody?, askChips } or null.
// Hero strings keep {first}/{city} for the renderer; {Visits} is filled
// here from the row's visit count.
function oneTimeOnlyIntelligenceCopy(items = [], options = {}) {
  const scope = copyScope(options);
  // Raw (un-normalized) rows carry no `kind` — a member-discount row is a
  // negative price, and an adjustment row is never a service. Included
  // (service-credit) and quote-required rows ARE services: they resolve to
  // null below, so their presence makes the quote mixed and the page keeps
  // the generic copy (codex pre-push P1 — fail closed).
  // A POSITIVE one_time_adjustment is the normalizer's residual "Other
  // one-time services" charge — a billable row the quote must treat as a
  // second (unknown) service, so it fails the single-key rule below and
  // the page keeps the generic copy (codex #3823 r8 P0). Only a
  // non-positive adjustment (a discount) is ignored.
  const rows = (Array.isArray(items) ? items : []).filter((item) => item
    && item.kind !== 'discount'
    && !(String(item.service || '').toLowerCase() === 'one_time_adjustment' && !(Number(item.amount ?? item.price) > 0))
    && !(Number(item.amount ?? item.price) < 0));
  if (!rows.length) return null;
  const keys = new Set(rows.map(oneTimeCopyKeyFor));
  if (keys.size !== 1) return null;
  const [key] = [...keys];
  const entry = key === 'commercial_german_roach' ? COMMERCIAL_GERMAN_ROACH_PACK : (key ? PACK[key] : null);
  if (!entry || !entry.hero) return null;
  // Scope from EVERY row of the key, never an arbitrary first row (codex
  // pre-push P1): the largest visit count, and exterior priced if any row
  // says so.
  const visits = rows.reduce((max, row) => Math.max(max, rowVisits(row)), 0);
  // Flea hero subline follows the priced scope: exterior only when priced
  // (codex pre-push P1). The follow-up is always built in — flea is sold
  // only as the two-visit package (owner ruling 2026-09-03).
  const fleaExteriorPriced = rows.some((row) => ['priced', 'requires_confirmation'].includes(String(row.exteriorStatus || '')));
  const stingingV2 = key === 'wasp' && rows.some(isStingingV2);
  let heroSub = entry.hero.sub;
  if (key === 'flea') {
    heroSub = heroSub.replace('{Scope}', fleaExteriorPriced ? 'Interior and yard' : 'Interior');
  } else if (stingingV2) {
    heroSub = entry.hero.subV2 || heroSub;
  } else if (key === 'bora_care') {
    const scopes = new Set(rows.map(boraCareScope));
    const areas = scopes.has('both') || (scopes.has('attic') && scopes.has('surface')) ? 'attic and surface areas'
      : scopes.has('attic') ? 'attic framing'
        : scopes.has('surface') ? 'wood surfaces'
          : 'treatment area';
    heroSub = heroSub.replace('{Areas}', areas);
  }
  const legacyTrapping = key === 'rodent_trapping' && rows.some(isLegacyUnlimitedTrapping);
  if (legacyTrapping) heroSub = entry.hero.subLegacy || heroSub;
  // Finite allowances: the smallest saved count on the quote (never promise
  // more checks than any trapping row carries).
  const savedChecks = key === 'rodent_trapping' && !legacyTrapping
    ? Math.min(...rows.map(trappingSavedChecks))
    : null;
  const aiBody = stingingV2 ? (entry.aiBodyV2 || entry.aiBody)
    : legacyTrapping ? (entry.aiBodyLegacy || entry.aiBody) : fillTrapChecks(entry.aiBody, savedChecks);
  return {
    key,
    hero: {
      eyebrow: entry.hero.eyebrow,
      h1: fillVisits(entry.hero.h1, visits),
      sub: copyAllowedInScope(heroSub, scope) ? fillVisits(heroSub, visits) : NO_GUARANTEE_HERO,
    },
    ...(entry.aiTitle ? {
      aiTitle: entry.aiTitle,
      aiBody: copyAllowedInScope(aiBody, scope) ? aiBody : 'The priced lines below show the written scope and terms for this service.',
    } : {}),
    askChips: (Array.isArray(entry.askChips) ? entry.askChips : []).filter((chip) => copyAllowedInScope(chip, scope)),
  };
}

// Keys whose pricer expands ONE logical job into several rows (the V2
// exclusion pricer stamps wire-mesh / minimum / inspection-fee rows all
// rodent_exclusion): the first row carries the pack, the component rows
// stay bare. Every other key is one row = one purchased job — an estimate
// can legitimately carry two one_time_lawn treatments (weed + lawn pest),
// and each keeps its copy (codex #3823 r9 P2).
const COMPONENT_EXPANSION_KEYS = new Set(['rodent_exclusion']);

// Row copies for a breakdown, aligned by index; included (service-credit)
// rows never carry copy. Both render paths use this so they cannot diverge
// (codex #3823 r3 P2s). Each row states its own terms: the row's termsScope
// stamp within the estimate's scope (serviceGuaranteeScope).
function resolveOneTimeRowCopies(rows = [], options = {}) {
  const seen = new Set();
  const scope = copyScope(options);
  return (Array.isArray(rows) ? rows : []).map((row) => {
    if (!row || row.serviceSpecificDiscountApplied === true || row.kind === 'included') return null;
    const copy = resolveOneTimeServiceCopy(row, { guaranteeScope: serviceGuaranteeScope(scope, row.termsScope) });
    if (!copy) return null;
    if (COMPONENT_EXPANSION_KEYS.has(copy.key)) {
      if (seen.has(copy.key)) return null;
      seen.add(copy.key);
    }
    return copy;
  });
}

module.exports = {
  ONE_TIME_SERVICE_COPY: PACK,
  GUARANTEE_COPY,
  resolveOneTimeRowCopies,
  oneTimeCopyKeyFor,
  resolveOneTimeServiceCopy,
  oneTimeOnlyIntelligenceCopy,
  rowVisits,
};
