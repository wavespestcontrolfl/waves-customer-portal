// ============================================================
// v1-legacy-mapper.js
//
// Remaps v1 generateEstimate output `{summary, lineItems, waveGuard, ...}`
// to the legacy envelope that EstimatePage consumes (`R.lawn[]`,
// `R.pestTiers[]`, `recurring.services[]`, etc).
//
// Mirrors the shape emitted by v2-legacy-mapper.js, so swapping the
// engine at the `/calculate-estimate` adapter (Session 11a) doesn't
// change what the UI receives. Deletable as a unit in Session 11b
// when EstimatePage migrates off the legacy shape.
// ============================================================

const { priceTreeShrub, assertFinitePriceFields } = require('./service-pricing');
const { TREE_SHRUB } = require('./constants');
const { isDeadRodentLine } = require('./dead-rodent-lines');
const { pricedTreeShrubPalmCount } = require('./tree-shrub-palm-priced');
const { isOfficeOnlyTreeShrubTier } = require('./retired-sale-catalog');
const { applyDiscount } = require('./discount-engine');
const { hasIncludedReentryGuarantee, includedReentryGuaranteeFields } = require('../../../shared/estimate-purchased-warranty.cjs');
const { roofStyleRowFields } = require('../estimate-roof-style-replay');
const { isMistingSelection, mistingCustomerFacts } = require('../../utils/mosquito-misting-system');
const { authoritativeEstimateResult, proposalIsAuthoritative, storedAreaAddOnRows, storedMistingRows } = require('../estimate-result-container');

const RECURRING_SERVICES = new Set([
  'pest_control', 'lawn_care', 'tree_shrub', 'palm_injection',
  'mosquito', 'termite_bait', 'rodent_bait', 'foam_recurring', 'mosquito_misting', 'bed_weed_control',
  // Commercial auto-priced recurring programs (cost-buildup pricers). A manual
  // commercial_lawn line (quoteRequired, no annual) is still possible for
  // lawn-adjacent one-time services, so the recurring svcAdd below guards on
  // .annual to only pick up the priced line.
  'commercial_lawn', 'commercial_tree_shrub', 'commercial_pest',
  'commercial_mosquito', 'commercial_termite_bait', 'commercial_rodent_bait',
]);

const ONE_TIME_SERVICES = new Set([
  'one_time_pest', 'one_time_lawn', 'one_time_mosquito',
  'top_dressing', 'dethatching', // no longer sold (owner 2026-12-26): four expired quotes still show their saved lines
  'plugging', 'trenching',
  // GATE_AREA_ADDONS: one row per add-on line (several can share an estimate).
  'area_addon',
  // Legacy explicit German roach initial from older direct engine callers.
  'german_roach_initial',
  // Auto-fired by estimate-engine when recurring pest carries roachType !== 'none'.
  // Surfaces in the customer-facing estimate's first-visit-fees stack.
  'pest_initial_roach',
  // Optional UF IFAS Lethal Bronzing lab fee pass-through paired with a palm plan.
  'palm_lethal_bronzing_lab_test',
]);

const CAP = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
const roundMoney = value => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
const finiteMoney = value => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const effectiveOneTimePrice = (li = {}) => {
  if (li.service === 'german_roach') {
    return (
      finiteMoney(li.totalAfterDiscount)
      ?? finiteMoney(li.total)
      ?? finiteMoney(li.priceAfterDiscount)
      ?? finiteMoney(li.price)
      ?? 0
    );
  }
  return (
    finiteMoney(li.priceAfterDiscount)
    ?? finiteMoney(li.totalAfterDiscount)
    ?? finiteMoney(li.price)
    ?? finiteMoney(li.total)
    ?? 0
  );
};

// Light (4x/quarterly) is retired for new sales (owner directive 2026-09-24:
// "remove quarterly tree and shrub care from the estimates and services") —
// dropped from this ladder entirely, mirroring how LAWN_TIERS.standard.hidden
// drops 6x from priceLawnCare's `tiers` array (which R.lawn reads directly
// above; T&S has no equivalent array on priceTreeShrub's single-tier output,
// so this file builds its own ladder and needs its own filter). A stored
// estimate that still selects 'light' falls back to 'standard' here on
// replay — same as a reopened 6x lawn estimate defaults to enhanced — and
// the retired-cadence requote gate (estimate-public.js) is what actually
// protects accept, not this preview ladder. priceTreeShrub itself still
// prices 'light' correctly when called explicitly (grandfathered plans).
// The 9x tier left it the same way (owner 2026-12-24): new quotes carry one 6x row.
const TREE_SHRUB_LEGACY_TIERS = ['standard'];

// What a saved office 4x row says about itself: its key (the retired-plan gate
// tells it from an old quarterly row by it), its schedule and its catalog row. It
// has no picker to stamp these at accept, so without them a bundle booked it on
// the pest cadence. A 6x row gets nothing here: the page always sends its choice back.
function officeOnlyTreeShrubRowFields(tsLI) {
  if (!isOfficeOnlyTreeShrubTier(tsLI?.tier)) return {};
  return { tier: tsLI.tier, frequency: 'quarterly', serviceKey: 'tree_shrub_quarterly' };
}

// A 4x quote saved before both programs were offered, or one staff quoted alone:
// it shows its own program and nothing else.
function officeOnlyTreeShrubRows(tsLI) {
  const label = treeShrubTierLabel(tsLI.tier);
  return [{
    pa: tsLI.perApp, v: tsLI.frequency, ann: tsLI.annual, mo: tsLI.monthly,
    // The year after the bundle or member discount: the page bills from this row when shrubs are quoted alone.
    annualAfterDiscount: tsLI.annualAfterDiscount,
    name: label, tier: tsLI.tier, selected: true, isSelected: true, recommended: false, dimmed: false,
  }];
}

function treeShrubTierLabel(tier) {
  if (tier === 'light') return 'Light';
  if (tier === 'four_x') return require('./constants').TREE_SHRUB.tiers.four_x.label;
  if (tier === 'enhanced') return 'Enhanced';
  return 'Standard';
}

function treeShrubQuoteInput(v1Result = {}, tsLI = {}) {
  const property = v1Result.property || {};
  return {
    ...property,
    bedArea: tsLI.bedArea ?? property.bedArea ?? property.estimatedBedAreaSf,
    estimatedBedAreaSf: tsLI.bedArea ?? property.estimatedBedAreaSf ?? property.bedArea,
    features: {
      ...(property.features || {}),
      access: tsLI.access || property.features?.access || property.access || 'easy',
      // No synthetic 0 (v4.6): when no count exists anywhere, leave it
      // undefined so priceTreeShrub can run its treeDensity fallback instead
      // of pricing the per-tree material term as zero trees.
      // v4.7: an INFERRED count must not be replayed as if the caller had
      // stated it — priceTreeShrub suppresses density-inferred trees when
      // palms are priced (they may be the same plants), and passing the
      // resolved number here would defeat that de-duplication and charge
      // the trees alongside the palm reserve. Omit it so the pricer
      // re-infers from treeDensity and de-dups exactly as it did for the
      // selected tier.
      treeCount: treeShrubTreeCountIsInferred(tsLI)
        ? undefined
        : (tsLI.treeCount ?? property.features?.treeCount ?? property.treeCount),
      // The palm count the selected-tier quote priced must reach the
      // alternate-tier rows too — those rows drive displayed, accepted, and
      // billed cadence changes, so a zero-palm recalculation would quote a
      // different job than the one selected.
      palmCount: tsLI.palmCount ?? property.features?.palmCount ?? property.palmCount,
    },
    palmCount: tsLI.palmCount ?? property.palmCount ?? property.palmInventory?.palmCount,
  };
}

// A density-derived count is a pricer INFERENCE, not caller-stated signal.
function treeShrubTreeCountIsInferred(tsLI = {}) {
  return tsLI.treeCountSource === 'density_estimate';
}

function roundedTreeShrubTierQuote(v1Result = {}, tsLI = {}, tier = 'standard') {
  const quote = priceTreeShrub(treeShrubQuoteInput(v1Result, tsLI), {
    tier,
    access: tsLI.access || 'easy',
    // Inferred counts stay inferred (see treeShrubQuoteInput) so the
    // pricer's palm/tree de-duplication behaves identically here.
    treeCount: treeShrubTreeCountIsInferred(tsLI) ? undefined : tsLI.treeCount,
    // Preserve the service-line palm source: palmCountSource decides
    // whether palms fold into the legacy tree terms, so passing them as a
    // property-level value instead would silently reprice the row.
    palmCount: tsLI.palmCountSource === 'service_line' ? tsLI.palmCount : undefined,
    // ...and the large palms among them, so every cadence row prices the
    // same canopies the selected row did.
    largePalmCount: tsLI.palmCountSource === 'service_line' ? tsLI.largePalmCount : undefined,
    // A lookup-sourced count nets the density trees the same way on every row.
    palmCountFromLookup: tsLI.palmCountFromLookup === true,
    // The selected line's quote-time knob snapshot governs every alternate
    // cadence row too — otherwise a post-send admin flip would reprice the
    // rows the customer can still switch to.
    knobs: tsLI.pricingKnobs,
  });
  const visits = Number(quote.frequency || 0) || null;
  const raiseAmount = tsLI.priceRaised === true && Number(tsLI.priceRaiseAmount) > 0 ? Number(tsLI.priceRaiseAmount) : 0;
  const annual = visits && raiseAmount > 0
    ? roundMoney(Math.round(quote.annual) + raiseAmount * visits)
    : Math.round(quote.annual);
  const monthly = roundMoney(annual / 12);
  return {
    pa: visits ? roundMoney(annual / visits) : quote.perApp,
    v: visits,
    ann: annual,
    mo: monthly,
  };
}

// What the priced palms add to ONE visit of the selected program: its price
// minus the same quote with no palms, both on the quote's stamped rates.
// Display only. 0 means the monthly minimum sets both prices. The field is
// left out when there is nothing true to say (no priced palms, or taking them
// out brings back density-guessed trees that cost as much).
function treeShrubPalmAddFields(v1Result, tsLI, rows) {
  if (!pricedTreeShrubPalmCount(tsLI)) return {};
  const { tier } = rows.find((row) => row.selected);
  // A price raise is the same on both sides, so it is left out.
  const line = { ...tsLI, priceRaised: false };
  const withPalms = roundedTreeShrubTierQuote(v1Result, line, tier);
  const without = roundedTreeShrubTierQuote(v1Result, { ...line, palmCount: 0, largePalmCount: 0 }, tier);
  const add = roundMoney(withPalms.pa - without.pa);
  const atMinimum = add === 0 && withPalms.ann === Math.round(TREE_SHRUB.tiers[tier].monthlyFloor * 12);
  return add > 0 || atMinimum ? { palmAddPerVisit: add } : {};
}

// A staff quote saves both programs (owner 2026-12-28), the one staff picked first, so a
// reader that takes the first row still reads the quoted program. Each row is priced the
// way a quote for that program alone is.
function fourAndSixTreeShrubRows(v1Result, tsLI) {
  const programs = tsLI.tier === 'four_x' ? ['four_x', 'standard'] : ['standard', 'four_x'];
  return programs.map((tier) => {
    const picked = tier === tsLI.tier;
    const values = picked
      ? { pa: tsLI.perApp, v: tsLI.frequency, ann: tsLI.annual, mo: tsLI.monthly }
      : roundedTreeShrubTierQuote(v1Result, tsLI, tier);
    return {
      ...values,
      annualAfterDiscount: picked ? tsLI.annualAfterDiscount : applyDiscount(values.ann, tsLI.discount),
      name: treeShrubTierLabel(tier), tier,
      selected: picked, isSelected: picked, recommended: picked && tier === 'standard', dimmed: !picked,
    };
  });
}

function treeShrubLegacyTierRows(v1Result = {}, tsLI = {}) {
  if (tsLI.offerFourAndSix === true) return fourAndSixTreeShrubRows(v1Result, tsLI);
  if (isOfficeOnlyTreeShrubTier(tsLI.tier)) return officeOnlyTreeShrubRows(tsLI);
  // priceableTier is the tier tsLI's raw pa/v/ann/mo fields ACTUALLY price —
  // only true when tsLI.tier is still on this (now standard/enhanced-only)
  // ladder. selectedTier is the DISPLAY fallback when it isn't (a replayed
  // grandfathered Light line: tsLI.tier === 'light', frequency 4, priced at
  // Light's rate) — it must NEVER also gate reusing tsLI's raw fields, or a
  // Light-priced replay would render as a "Standard" row still carrying 4
  // visits and Light's (lower) dollars under the Standard label (codex P1
  // pre-push). Falling back to 'standard' for the SELECTED flag alone
  // mirrors the lawn ladder's "no matching option" precedent; every row's
  // PRICE is always freshly computed for its own tier either way.
  const priceableTier = TREE_SHRUB_LEGACY_TIERS.includes(tsLI.tier) ? tsLI.tier : null;
  const selectedTier = priceableTier || 'standard';
  const recommendedTier = TREE_SHRUB_LEGACY_TIERS.includes(tsLI.recommendedTier)
    ? tsLI.recommendedTier
    : (tsLI.recommended ? selectedTier : selectedTier);

  return TREE_SHRUB_LEGACY_TIERS.map((tier) => {
    const values = tier === priceableTier
      ? {
          pa: tsLI.perApp,
          v: tsLI.frequency,
          ann: tsLI.annual,
          mo: tsLI.monthly,
        }
      : roundedTreeShrubTierQuote(v1Result, tsLI, tier);
    return {
      ...values,
      name: treeShrubTierLabel(tier),
      tier,
      selected: tier === selectedTier,
      isSelected: tier === selectedTier,
      recommended: tier === recommendedTier,
      dimmed: tier !== recommendedTier,
    };
  });
}

// Services whose engine line carries a PLAN-specific name in `name`
// (not `label`/`display.name`) that SERVICE_LABEL would flatten away.
// The trap-only retainer's plans differ in visit cadence (4/6/12 per
// year), so collapsing all three to one label loses the identity the
// catalog rows and completion profiles are keyed on — the same
// information-loss rule the pest_initial_roach comment below records.
// Deliberately an allowlist: a blanket `li.name` fallback would rewrite
// persisted labels for every other one-time service.
// area_addon: one service key, several add-ons (bed pre-emergent, web sweep...),
// so the row name must come from the line's own `name`.
const PLAN_LABELED_SERVICES = new Set(['trap_only_retainer', 'area_addon']);

// Identity of an area add-on row (which add-on, which tier, which catalog
// service) so a stored row can be told apart from its siblings and nothing
// downstream guesses from the display name. One application per estimate, so
// `price` is the whole charge. Empty for any other service.
const AREA_ADDON_PRICE_UNIT = 'application';
function oneTimeLineIdentityFields(li = {}) {
  const fields = {};
  if (typeof li.catalogServiceKey === 'string' && li.catalogServiceKey.trim()) {
    fields.catalogServiceKey = li.catalogServiceKey.trim();
  }
  if (li.service === 'one_time_lawn' && typeof li.treatmentType === 'string' && li.treatmentType.trim()) {
    fields.treatmentType = li.treatmentType.trim().toLowerCase();
  }
  return fields;
}

// The named fields the line has a value for, as they are.
const presentFields = (li, keys) => Object.fromEntries(keys.filter((key) => li[key]).map((key) => [key, li[key]]));

function areaAddOnFields(li = {}) {
  if (li.service !== 'area_addon') return {};
  return {
    addOnKey: li.addOnKey,
    catalogServiceKey: li.catalogServiceKey ?? null,
    addOnCategory: li.addOnCategory ?? null,
    areaSqFt: li.areaSqFt ?? null,
    tierSqFt: li.tierSqFt ?? null,
    // Only a grass-bound add-on (the Arena rate) carries its grass.
    ...(li.grassType ? { grassType: li.grassType } : {}),
    visitContext: li.visitContext,
    // Billing-unit marker: the row's whole price is one application. Every customer
    // estimate surface that shows this price reads "$X per application" (AGENTS.md).
    priceUnit: AREA_ADDON_PRICE_UNIT,
    // True on the ONE line of an own visit that carries the visit's drive allowance.
    carriesVisitDrive: li.carriesVisitDrive === true,
    // True on the ONE priced line that carries the visit's single booking-and-invoicing charge.
    carriesJobAdmin: li.carriesJobAdmin === true,
    // Engine on-site minutes (no drive): the booked visit's duration floor.
    onSiteMinutes: li.costs?.onSiteMin ?? null,
    // The price knobs this row was priced with (pricing_config area_addon_pricing at quote time): the replay of a stored
    // estimate reads them back, so a later edit of the row never re-prices a sent quote.
    ...(li.pricingKnobs ? { pricingKnobs: li.pricingKnobs } : {}),
    discountable: false,
  };
}

function pluggingMetadataFields(li) {
  if (!li || li.service !== 'plugging') return {};
  return {
    ...(li.pluggingV2 === true ? { pluggingV2: true } : {}),
    ...(li.pricingKnobs && typeof li.pricingKnobs === 'object' ? { pricingKnobs: li.pricingKnobs } : {}),
    ...(Number(li.lawnSqFt) > 0 ? { lawnSqFt: Number(li.lawnSqFt) } : {}),
    ...(Number(li.trays) > 0 ? { trays: Number(li.trays) } : {}),
    ...(li.sodWarning === true ? { sodWarning: true } : {}),
  };
}

function standaloneFireAntSpecFields(li = {}) {
  const fields = {};
  if (Number(li.tierSqFt) > 0) fields.tierSqFt = Number(li.tierSqFt);
  if (li.service === 'area_addon_fire_ant_yard') {
    if (li.discountable === false) fields.discountable = false;
    if (li.visitContext) fields.visitContext = li.visitContext;
    if (li.pricingKnobs && typeof li.pricingKnobs === 'object') fields.pricingKnobs = li.pricingKnobs;
  }
  return fields;
}

function planLabelFor(li = {}) {
  return PLAN_LABELED_SERVICES.has(li.service) && li.name ? li.name : null;
}

const SERVICE_LABEL = {
  commercial_pest: 'Commercial Pest Control',
  commercial_lawn: 'Commercial Turf Treatment Program',
  commercial_tree_shrub: 'Commercial Tree & Shrub',
  commercial_mosquito: 'Commercial Mosquito',
  commercial_termite_bait: 'Commercial Termite Bait Monitoring',
  mosquito_misting: 'Mosquito Misting Service Plan',
  commercial_rodent_bait: 'Commercial Rodent Bait Stations',
  one_time_pest: 'One-Time Pest',
  one_time_lawn: 'One-Time Lawn',
  one_time_mosquito: 'One-Time Mosquito',
  top_dressing: 'Lawn Top Dressing Service',
  dethatching: 'Lawn Dethatching Service',
  plugging: 'Lawn Plugging Service',
  trenching: 'Trenching',
  bora_care: 'Bora-Care Wood Treatment Service',
  pre_slab_termiticide: 'Pre-Slab Termiticide Treatment',
  pre_slab_termidor: 'Pre-Slab Termidor',
  bed_bug_chemical: 'Bed Bug (Chemical)',
  bed_bug_heat: 'Bed Bug (Heat)',
  bed_bug: 'Bed Bug',
  powderpost_beetle: 'Powderpost Beetle Treatment Service',
  wdo: 'WDO Inspection',
  wdo_inspection: 'WDO Inspection',
  flea: 'Flea Treatment',
  flea_package: 'Flea Treatment Package',
  german_roach: 'German Roach',
  vehicle_german_roach: 'Cockroach Treatment Service (Vehicle)',
  german_roach_initial: 'German Roach Initial Service (3-Visit)',
  pest_initial_roach: 'Cockroach Treatment Service',
  stinging: 'Stinging Insect',
  // The keys the bee/wasp pricers emit (priceStingingInsect / calculateStingingPrice).
  // Without them the line kept its raw key as its name, and the customer estimate
  // page titled a beehive quote "One-Time Pest Control" (EST-2026-1312, 2026-11-19).
  stinging_insect: 'Stinging Insect',
  stinging_insect_v2: 'Stinging Insect',
  exclusion: 'Exclusion',
  rodent_trapping: 'Rodent Trapping',
  rodent_sanitation: 'Rodent Sanitation',
  rodent_dead_animal_removal: 'Dead Rodent Removal', rodent_dead_animal_sanitation: 'Dead Rodent Removal & Sanitation',
  rodent_bundle_discount: 'Rodent Bundle Discount',
  rodent_guarantee: 'Rodent Guarantee Service',
  trap_only_retainer: 'Trap-Only Monitoring Retainer',
  trap_only_setup: 'Trap-Only Setup / Inspection',
  trap_only_extra_callback: 'Trap-Only Extra Callback',
  rodent_wire_mesh: 'Rodent Wire Mesh Exclusion Service',
  rodent_bird_box: 'Roof-Entry Cover / Bird Box Service',
  foam_drill: 'Termite Foam Service',
  rodent_plugging: 'Rodent Plugging',
  termite_foam: 'Termite Foam',
  stinging_v2: 'Stinging Insect',
  exclusion_v2: 'Exclusion',
  rodent_guarantee_combo: 'Rodent Guarantee',
  mosquito_misting_system: 'Mosquito Misting System',
};

const labelFor = svc => SERVICE_LABEL[svc] || svc;

function commercialManualQuoteFields(li = {}) {
  if (!li.isCommercial && !String(li.service || '').startsWith('commercial_')) return {};
  return {
    commercialPricingMode: li.commercialPricingMode,
    isCommercial: !!li.isCommercial,
    commercialSubtype: li.commercialSubtype || null,
    originalRequestedService: li.originalRequestedService || null,
    quoteRequired: !!li.quoteRequired,
    requiresManualReview: !!li.requiresManualReview,
    autoQuoteRequiresAdminApproval: !!li.autoQuoteRequiresAdminApproval,
    manualReviewReasons: Array.isArray(li.manualReviewReasons) ? li.manualReviewReasons : [],
    taxable: li.taxable,
    taxCategory: li.taxCategory || null,
    pricingConfidence: li.pricingConfidence || null,
    reason: li.reason || null,
  };
}

function measurementMetadataFields(li = {}) {
  const fields = {};
  if (li.measurements !== undefined) fields.measurements = li.measurements;
  if (li.measurementWarnings !== undefined) fields.measurementWarnings = li.measurementWarnings;
  if (li.warnings !== undefined) fields.warnings = Array.isArray(li.warnings) ? li.warnings : [];
  if (li.footprintUsed !== undefined) fields.footprintUsed = li.footprintUsed;
  if (li.footprintSource !== undefined) fields.footprintSource = li.footprintSource;
  if (li.footprintWasDefaulted !== undefined) fields.footprintWasDefaulted = !!li.footprintWasDefaulted;
  // Flea interior size rule the row was quoted under (estimate-flea-size-replay.js reads it on replay).
  if (li.fleaSizeBasis !== undefined) fields.fleaSizeBasis = li.fleaSizeBasis;
  if (li.fleaPostedHomeSqFt !== undefined) fields.fleaPostedHomeSqFt = li.fleaPostedHomeSqFt;
  if (li.requiresMeasurement !== undefined) fields.requiresMeasurement = !!li.requiresMeasurement;
  if (li.quoteRequired !== undefined) fields.quoteRequired = !!li.quoteRequired;
  if (li.requiresManualReview !== undefined) fields.requiresManualReview = !!li.requiresManualReview;
  if (li.manualReviewReasons !== undefined) {
    fields.manualReviewReasons = Array.isArray(li.manualReviewReasons) ? li.manualReviewReasons : [];
  }
  [
    // Residential-unit bedroom band (GATE_UNIT_BAND_PRICING): pricing
    // provenance + the customer scope copy ride onto the stored/accepted row.
    'pricingBasis',
    'pricingBand',
    'pricingBandLabel',
    'bedroomCount',
    'includedScope',
    'scopeExclusions',
    'scopeNote',
    'source',
    'standalone',
    'autoFiredFromRecurringPest',
    'requestedRoachType',
    'roachType',
    'roachTypeWasDefaulted',
    'bracketPrice',
    'priceOverridden', 'priceRaised', 'priceRaisable', 'priceRaiseAmount', 'priceRaiseUnit',
    'enginePrice', 'enginePerApp', 'engineAnnual', 'engineMonthly',
    'engineTotal',
    'priceOverrideReason',
    'priceOverridable',
    'severity',
    'severitySource',
    'pricingModel',
    'legacyPricingModel',
    'noRecurringDiscount',
    'visits',
    'setupCharge',
    'total',
    'scaleKey',
    'palmCountSource',
    'palmCountWasManualOverride',
    'palmCountWasDefaulted',
    'servicePalmCountDiffersFromPropertyPalmCount',
    'basePrice',
    'estimatedPrice',
    'baseEstimatePrice',
    'rawCost',
    'timeMin',
    'laborCost',
    'materialCost',
    'cleanupLevel',
    'requestedCleanupLevel',
    'cleanupLabel',
    'cleanupMin',
    'cleanupPriceAdder',
    'debrisRemovalIncluded',
    'access',
    'accessMin',
    'grassType',
    'requestedGrassType',
    'thatchDepthInches',
    'thatchMeasurementSource',
    'probeMeasurements',
    'recommendationReason',
    'requiresManagerApproval',
    'managerApproved',
    'managerApprovalSatisfied',
    'managerApprovalReason',
    'managerApprovalOverrideReason',
    'equipmentMetadata',
  ].forEach((field) => {
    if (li[field] !== undefined) fields[field] = li[field];
  });
  if (li.inputSourceSummary !== undefined) fields.inputSourceSummary = li.inputSourceSummary;
  return fields;
}

const TERMITICIDE_METADATA_FIELDS = [
  'legacyService',
  'displayName',
  'productKey',
  'productLabel',
  'activeIngredient',
  'chemistryType',
  'positioning',
  'applicationRate',
  'requestedApplicationRate',
  'concentrationLabel',
  'trenchDepthFt',
  'trenchDepthPriceMultiplier',
  'concreteVolumePadPct',
  // The trench line's finished gallons and the concrete volume pad's share of them, an allowance beyond the applied volume
  // (pre-push audit at the sixteenth push).
  'finishedGallons',
  'concreteVolumePadGallons',
  'productSurcharge',
  'baseInstallPrice',
  'warrantyTier',
  'requestedWarrantyTier',
  'warrantyLabel',
  'warrantyAdder',
  'warrantyAdd',
  'priceBeforeWarranty',
  'labelConfirmed',
  'requiresLabelConfirmation',
  'certificateOfTreatmentRequired',
  'slabSqFt',
  'footers',
  'slabSqFtSource',
  'productOzPer10SqFt',
  'productOz',
  'units',
  'containersRequired',
  // The exact container cost the pre-slab line priced with, so a replay of the sent quote prices with it (pre-push audit at the
  // eighth push: a cost with fractional cents does not survive fullContainerProductCost / containersRequired).
  'containerCost',
  'containerOz',
  'chemicalCostPerOz',
  'allocatedProductCost',
  'productCost',
  'fullContainerProductCost',
  'rawPrice',
  'jobContext',
  'preSlabJobContext',
  'requestedJobContext',
  'contextualFloor',
  'contextualMinimumBasis',
  'floorBeforeVolumeDiscount',
  'floorAfterVolumeDiscount',
  'preSlabLargeRules',
  'largeSlabFloorApplied',
  'priceBeforeVolumeDiscount',
  'volumeDiscount',
  'volumeDiscountMultiplier',
  'priceAfterVolumeDiscount',
  'warrantyExtendedSelected',
  'warrantyExtendedPrice',
  'warrantyStatus',
  'complianceAdminCost',
  'driveCost',
  'includeDriveCost',
  'certificateOfComplianceRequired',
  'annualRenewalOffer',
  'addOns',
];

function termiticideMetadataFields(li = {}) {
  const fields = {};
  if (!['trenching', 'pre_slab_termiticide', 'pre_slab_termidor'].includes(li.service)) return fields;
  TERMITICIDE_METADATA_FIELDS.forEach((field) => {
    if (li[field] !== undefined) fields[field] = li[field];
  });
  if (fields.warningText === undefined && Array.isArray(li.warnings) && li.warnings.length > 0) {
    fields.warningText = li.warnings[0];
  }
  return fields;
}

// Bed Weed Control, the plan: a fixed price, the tier % and the minimum already in it (bed-weed-plan.js).
function bedWeedMappedExtras(line) {
  return {
    service: line.service, cadence: line.cadence, annual: line.annual, detail: line.detail, areaSqFt: line.areaSqFt, tierSqFt: line.tierSqFt ?? null,
    discountable: false, discountEligible: false, waveGuardDiscountEligible: false, countsTowardWaveGuardTier: false,
    ...(line.quoteRequired
      ? { mo: null, monthly: null, quoteRequired: true, requiresManualReview: true, manualReviewReasons: line.manualReviewReasons }
      : { perApplicationBilled: true, listPerVisit: line.listPerVisit, estimatedOnSiteMinutes: line.estimatedOnSiteMinutes, pricingKnobs: line.pricingKnobs }),
  };
}

function foamRecurringMappedExtras(foamRecLI) {
  return {
    service: 'foam_recurring',
    cadence: foamRecLI.cadence || null,
    points: Number(foamRecLI.points) > 0 ? Number(foamRecLI.points) : null,
    annual: foamRecLI.quoteRequired ? null : (Number(foamRecLI.annual) || null),
    detail: foamRecLI.detail || null,
    estimatedDurationMinutes: foamRecLI.estimatedDurationMinutes || null,
    ...(foamRecLI.quoteRequired ? {
      mo: null,
      monthly: null,
      quoteRequired: true,
      requiresManualReview: !!foamRecLI.requiresManualReview,
      manualReviewReasons: foamRecLI.manualReviewReasons || [],
    } : {}),
    ...(foamRecLI.pricingKnobs && typeof foamRecLI.pricingKnobs === 'object' ? { pricingKnobs: foamRecLI.pricingKnobs } : {}),
    discountable: false,
    discountEligible: false,
    waveGuardDiscountEligible: false,
    countsTowardWaveGuardTier: false,
  };
}

function boraCarePushFields(li = {}) {
  return {
    ...(li.atticSqFt !== undefined ? { atticSqFt: Number(li.atticSqFt) > 0 ? Number(li.atticSqFt) : null } : {}),
    ...(li.surfaceSqFt !== undefined ? { surfaceSqFt: Number(li.surfaceSqFt) > 0 ? Number(li.surfaceSqFt) : null } : {}),
    ...(li.annualRenewalOffer ? { annualRenewalOffer: li.annualRenewalOffer } : {}),
    ...(li.pricingKnobs && typeof li.pricingKnobs === 'object' ? { pricingKnobs: li.pricingKnobs } : {}),
  };
}

function foamDrillPushFields(li = {}) {
  if (li.service !== 'foam_drill') return {};
  return {
    ...(Number(li.points) > 0 ? { points: Number(li.points) } : {}),
    ...(li.pricingKnobs && typeof li.pricingKnobs === 'object' ? { pricingKnobs: li.pricingKnobs } : {}),
  };
}

function boraCareRowFields(s = {}) {
  return {
    ...(s.atticSqFt !== undefined ? { atticSqFt: s.atticSqFt } : {}),
    ...(s.surfaceSqFt !== undefined ? { surfaceSqFt: s.surfaceSqFt } : {}),
    ...(s.pricingKnobs && typeof s.pricingKnobs === 'object' ? { pricingKnobs: s.pricingKnobs } : {}),
  };
}

function termiticideDetail(li = {}, fallback = '') {
  if (li.service === 'trenching') {
    const lfDetail = li.dirtLF !== undefined && li.concreteLF !== undefined
      ? `${li.dirtLF} LF dirt + ${li.concreteLF} LF concrete`
      : fallback;
    const productDetail = [
      li.productLabel,
      li.applicationRate,
      li.trenchDepthFt ? `${li.trenchDepthFt} ft` : null,
    ].filter(Boolean).join(' | ');
    return [lfDetail, productDetail].filter(Boolean).join(' | ') || fallback;
  }
  if (li.service === 'pre_slab_termiticide' || li.service === 'pre_slab_termidor') {
    const slabDetail = li.slabSqFt ? `${Number(li.slabSqFt).toLocaleString()} sf` : fallback;
    const productDetail = [
      li.productLabel,
      li.productOz ? `${li.productOz} oz` : null,
      li.units ? `${li.units} unit${li.units === 1 ? '' : 's'}` : null,
      li.warrantyLabel || (li.warrantyExtendedSelected ? 'Extended 5-year warranty' : 'No extended warranty'),
    ].filter(Boolean).join(' | ');
    return [slabDetail, productDetail].filter(Boolean).join(' | ') || fallback;
  }
  return fallback;
}

function describeMosquitoAddOns(addOns = {}, multiplier = 1) {
  const parts = [];
  const mult = Number.isFinite(Number(multiplier)) && Number(multiplier) > 0 ? Number(multiplier) : 1;
  const stationCount = Number(addOns.stationCount || 0);
  const dunkCount = Number(addOns.dunkCount || 0);
  const stationAddOn = Number(addOns.stationAddOn || 0) * mult;
  const dunkAddOn = Number(addOns.dunkAddOn || 0) * mult;
  if (stationCount > 0) parts.push(`${stationCount} mosquito station${stationCount === 1 ? '' : 's'} (+$${Math.round(stationAddOn)}/yr)`);
  if (dunkCount > 0) parts.push(`${dunkCount} Bti dunk tablet${dunkCount === 1 ? '' : 's'} (+$${Math.round(dunkAddOn)}/yr)`);
  return parts.join(' + ');
}

// The recurring-customer one-time perk rate that netted an engine line:
// the explicit field when the pricer set one, else the perk recorded in the
// line's discount block (recurring_customer_one_time_perk). 0 when none.
function perkRateOf(li = {}) {
  const explicit = Number(li.recurringCustomerDiscountRate);
  if (Number.isFinite(explicit) && explicit > 0 && explicit < 1) return explicit;
  const applied = Array.isArray(li.discount?.appliedDiscounts) ? li.discount.appliedDiscounts : [];
  if (applied.some((d) => d && d.type === 'recurring_customer_one_time_perk')) {
    const rate = Number(li.discount?.effectiveDiscount);
    if (Number.isFinite(rate) && rate > 0 && rate < 1) return rate;
  }
  return 0;
}

// Lawn $55/application minimum shown honestly (new quotes only, owner 2026-11-28): the engine line's net-minimum marker and
// replay stamp ride the mapped lawn row so the customer card can say the minimum applies.
function lawnMinimumStampFields(lawnLI) {
  if (!lawnLI) return {};
  return {
    ...(lawnLI.minimumAfterDiscountApplied ? { minimumAfterDiscountApplied: true, minimumAfterDiscountPerVisit: lawnLI.minimumAfterDiscountPerVisit } : {}),
    ...(typeof lawnLI.legacyLawnMinRaiseList === 'boolean' ? { legacyLawnMinRaiseList: lawnLI.legacyLawnMinRaiseList } : {}),
  };
}

function termiteLegacyExtras(tbLI) {
  if (!tbLI) return {};
  const mappedPlan = tbLI.plan === 'annual_protection' || tbLI.plan === 'annual_monitoring';
  return {
    plan: tbLI.plan || 'quarterly',
    ...(tbLI.stationsOwnedBy ? { stationsOwnedBy: tbLI.stationsOwnedBy } : {}),
    ...(mappedPlan ? {
      ...(tbLI.planLabel ? { planLabel: tbLI.planLabel } : {}),
      ...(tbLI.planTerms ? { planTerms: tbLI.planTerms } : {}),
      setupFee: tbLI.setup?.price ?? null,
      setupPerStation: tbLI.setup?.perStation ?? null,
      annualFee: tbLI.annualFee ?? null,
      ...(tbLI.termiteTermsApplied ? { termiteTermsApplied: tbLI.termiteTermsApplied } : {}),
      visitsPerYear: tbLI.visitsPerYear,
    } : {}),
  };
}

function termiteInstallRowFields(tbLI) {
  if (!tbLI || typeof tbLI !== 'object') return {};
  if (tbLI.monitoringOnly === true) return { monitoringOnly: true };
  const stations = Number(tbLI.stations);
  if (!(Number.isFinite(stations) && stations > 0)) return {};
  const isInstall = tbLI.ownership === 'rent' || Boolean(tbLI.installation);
  if (!isInstall) return {};
  const installMin = Number(tbLI.installEstimatedOnSiteMinutes);
  return {
    hasTermiteInstall: true,
    stations: Math.round(stations),
    ...(Number.isFinite(installMin) && installMin > 0 ? { installEstimatedOnSiteMinutes: Math.round(installMin) } : {}),
  };
}

// The quick check rides a pest visit, so only a quote with a recurring pest plan on it promises one.
function termiteServiceRowExtras(tbLI, hasPestPlan) {
  const installFields = termiteInstallRowFields(tbLI);
  if (tbLI?.plan !== 'annual_monitoring') return installFields;
  return {
    ...installFields,
    plan: 'annual_monitoring',
    annual: tbLI.annualFee ?? Math.round((tbLI.monitoring?.monthly || 0) * 12 * 100) / 100,
    stationsOwnedBy: tbLI.stationsOwnedBy || 'waves',
    detail: `Annual station protection (1 annual inspection${hasPestPlan ? ' + quick check on bundled pest visits' : ''}; signed retreatment-only PDF)`,
  };
}

function memberFreeWaspMappedFields(item) {
  if (!item || typeof item !== 'object') return {};
  return {
    ...(item.memberFreeTier1WaspApplied !== undefined ? { memberFreeTier1WaspApplied: !!item.memberFreeTier1WaspApplied } : {}),
    ...(Number.isInteger(item.memberFreeTier1WaspCap) ? { memberFreeTier1WaspCap: item.memberFreeTier1WaspCap } : {}),
    ...(Number.isInteger(item.memberFreeTier1WaspUsedThisYear) ? { memberFreeTier1WaspUsedThisYear: item.memberFreeTier1WaspUsedThisYear } : {}),
    ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(item, ['memberFreeTier1Wasp', 'legacyMemberFreeTier1Wasp']),
  };
}

function findPricedPalmLine(lineItems) {
  const anyPalm = lineItems.find((l) => l.service === 'palm_injection');
  return anyPalm && !anyPalm.quoteRequired ? anyPalm : null;
}

function palmInjectionLegacyExtras(palmLI) {
  const hasLabSelection = palmLI.labTestMode === 'pool' || palmLI.labTestMode === 'individual';
  return {
    palmPricingV2: !!palmLI.palmPricingV2,
    ...(palmLI.selectedProduct ? { selectedProduct: palmLI.selectedProduct } : {}),
    ...(hasLabSelection ? { labTestFee: Number(palmLI.labTestFee) || 0, labTestMode: palmLI.labTestMode } : {}),
  };
}

function palmQuoteRequiredMeta(li) {
  return li?.service === 'palm_injection' && typeof li.palmPricingV2 === 'boolean'
    ? { palmPricingV2: li.palmPricingV2 }
    : {};
}
function waivedLineFields(row) {
  if (!row || row.waived !== true) return {};
  return { waived: true, ...(row.waiveReason ? { waiveReason: row.waiveReason } : {}) };
}

// A free station setup still prints as a row; a rented station's $0 install does not.
const hasTermiteInstallRow = (tbLI) => (tbLI?.installation?.price || 0) > 0 || tbLI?.setup?.waived === true;

function isDisplayableSpecItem(s) {
  return !s.onProg && (s.quoteRequired || s.price > 0 || s.serviceSpecificDiscountApplied || s.memberFreeTier1WaspApplied || s.waived === true);
}

function specItemFlags(s) {
  return {
    ...(s.warrantyEligible !== undefined ? { warrantyEligible: s.warrantyEligible === true } : {}),
    ...(s.nestRemovalSelected !== undefined ? { nestRemovalSelected: s.nestRemovalSelected === true } : {}),
    ...(s.debrisRemovalIncluded !== undefined ? { debrisRemovalIncluded: s.debrisRemovalIncluded === true } : {}),
    ...(Number(s.creditableWithinDays) > 0 ? { creditableWithinDays: Number(s.creditableWithinDays) } : {}),
    ...waivedLineFields(s),
    ...(s.includesScreening !== undefined ? { includesScreening: s.includesScreening === true } : {}),
    ...includedReentryGuaranteeFields(s),
    ...(hasIncludedReentryGuarantee(s) && Number(s.wholeHomeMinimum) > 0 ? { wholeHomeMinimum: Number(s.wholeHomeMinimum) } : {}),
    ...roofStyleRowFields(s), ...require('./exclusion-pricing-v2').exclusionPricingV2RowFields(s), ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(s, ['legacySealSpotPrice', 'legacyBirdBoxPrices']),
    ...(s.includedFollowUps !== undefined ? { includedFollowUps: s.includedFollowUps } : {}),
    ...(s.includedCallbacks !== undefined ? { includedCallbacks: s.includedCallbacks } : {}),
    ...(typeof s.unlimitedCallbacks === 'boolean' ? { unlimitedCallbacks: s.unlimitedCallbacks } : {}),
    ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(s, ['legacyBedBugSubcontractFloor', 'legacyBedBugPrices1228']),
    ...(s.retainerBilling ? { retainerBilling: s.retainerBilling } : {}),
  };
}

function specItemPriceFields(s) {
  return {
    ...(!s.quoteRequired && Number.isFinite(Number(s.manualFinalOneTime))
      ? { manualFinalOneTime: Number(s.manualFinalOneTime) } : {}),
    ...(Number.isFinite(Number(s.priceBeforeDiscount))
      ? { priceBeforeDiscount: Number(s.priceBeforeDiscount) } : {}),
    ...(Number(s.recurringCustomerDiscountRate) > 0
      ? { recurringCustomerDiscountRate: Number(s.recurringCustomerDiscountRate) } : {}),
    ...(s.priceAfterDiscount !== undefined && Number.isFinite(Number(s.priceAfterDiscount))
      ? { priceAfterDiscount: Number(s.priceAfterDiscount) } : {}),
  };
}

function mapSpecItemForLegacyOneTime(s) {
  return {
    service: s.service,
    name: s.name,
    price: s.quoteRequired ? null : s.price,
    detail: s.det,
    exteriorDetail: s.exteriorDetail,
    warning: s.warning,
    warnings: s.warnings,
    quoteRequired: !!s.quoteRequired,
    reason: s.reason,
    commercialPricingMode: s.commercialPricingMode,
    isCommercial: !!s.isCommercial,
    commercialSubtype: s.commercialSubtype || null,
    originalRequestedService: s.originalRequestedService || null,
    requiresManualReview: !!s.requiresManualReview,
    autoQuoteRequiresAdminApproval: !!s.autoQuoteRequiresAdminApproval,
    manualReviewReasons: Array.isArray(s.manualReviewReasons) ? s.manualReviewReasons : [],
    taxable: s.taxable,
    taxCategory: s.taxCategory || null,
    pricingConfidence: s.pricingConfidence || null,
    requiresCustomQuote: !!s.requiresCustomQuote,
    customQuoteReason: s.customQuoteReason,
    fleaExteriorZones: s.fleaExteriorZones,
    ...specItemFlags(s),
    ...presentFields(s, ['sameDayDate', 'catalogServiceKey']),
    ...boraCareRowFields(s),
    source: s.source,
    pricingModel: s.pricingModel,
    legacyPricingModel: s.legacyPricingModel,
    visits: s.visits,
    setupCharge: s.setupCharge,
    total: s.total,
    noRecurringDiscount: s.noRecurringDiscount,
    standalone: s.standalone,
    autoFiredFromRecurringPest: s.autoFiredFromRecurringPest,
    requestedRoachType: s.requestedRoachType,
    roachType: s.roachType,
    severity: s.severity,
    measurements: s.measurements,
    measurementWarnings: s.measurementWarnings,
    requiresMeasurement: !!s.requiresMeasurement,
    inputSourceSummary: s.inputSourceSummary,
    addOns: s.addOns,
    serviceSpecificDiscountApplied: !!s.serviceSpecificDiscountApplied,
    ...memberFreeWaspMappedFields(s),
    serviceSpecificDiscounts: s.serviceSpecificDiscounts || [],
    ...specItemPriceFields(s),
    warrantyExtendedSelected: s.warrantyExtendedSelected,
    warrantyExtendedPrice: s.warrantyExtendedPrice,
    ...areaAddOnFields(s),
    ...measurementMetadataFields(s),
    ...termiticideMetadataFields(s),
    ...require('./service-duration').mappedBigJobDurationFields(s),
  };
}

function mapV1ToLegacyShape(v1Result) {
  const R = {};
  const lineItems = v1Result.lineItems || [];
  assertFinitePriceFields(lineItems);
  const wg = v1Result.waveGuard || {};
  const summary = v1Result.summary || {};
  const isRecurringCustomer = !!(
    v1Result.isRecurringCustomer
    ?? v1Result.recurringCustomer
    ?? lineItems.some(li => (
      Number(li.recurringCustomerDiscountRate || 0) > 0
      || (li.discount?.appliedDiscounts || []).some(d => d.type === 'recurring_customer_one_time_perk')
    ))
  );

  const pestLI = lineItems.find(l => l.service === 'pest_control');
  const lawnLI = lineItems.find(l => l.service === 'lawn_care');
  const tsLI = lineItems.find(l => l.service === 'tree_shrub');
  const palmLI = findPricedPalmLine(lineItems);
  const mqLI = lineItems.find(l => l.service === 'mosquito');
  const tbLI = lineItems.find(l => l.service === 'termite_bait');
  const mmAnyLI = lineItems.find(l => l.service === 'mosquito_misting');
  const mmLI = mmAnyLI && !mmAnyLI.quoteRequired ? mmAnyLI : null;
  const tbBondLI = lineItems.find(l => l.service === 'termite_bond');
  const tbRentLI = lineItems.find(l => l.service === 'termite_station_rental');
  const rbLI = lineItems.find(l => l.service === 'rodent_bait');
  const foamRecLI = lineItems.find(l => l.service === 'foam_recurring');
  // Commercial auto-priced recurring lines (guard on .annual so a manual
  // commercial_lawn quote line is never mistaken for the priced program).
  const commLawnLI = lineItems.find(l => l.service === 'commercial_lawn' && l.annual);
  const commTsLI = lineItems.find(l => l.service === 'commercial_tree_shrub' && l.annual);
  const commPestLI = lineItems.find(l => l.service === 'commercial_pest' && l.annual);
  const commMosqLI = lineItems.find(l => l.service === 'commercial_mosquito' && l.annual);
  const commTermiteLI = lineItems.find(l => l.service === 'commercial_termite_bait' && l.annual);
  const commRodentLI = lineItems.find(l => l.service === 'commercial_rodent_bait' && l.annual);

  // Pest → R.pest, R.pestTiers
  if (pestLI) {
    // floorPa/floorAnn/floorMo: post-discount program floor for the row's
    // cadence (present only on estimates generated with enforcement on).
    // estimate-public shapeFromV1 reads these to hold the WaveGuard-discounted
    // pest price at the floor when it reprices the stored payload — without
    // them the public link re-applies the full tier percent below the floor.
    const floorFields = (t) => (Number.isFinite(Number(t?.programFloorAnnual)) ? {
      floorPa: t.programFloorPerVisit,
      floorAnn: t.programFloorAnnual,
      floorMo: t.programFloorMonthly,
    } : {});
    R.pestTiers = (pestLI.tiers || []).map(t => ({
      pa: t.perApp, apps: t.freq, ann: t.annual, mo: t.monthly,
      init: pestLI.initialFee || 0, rOG: pestLI.roachAddOn || 0,
      label: t.label, recommended: !!t.recommended, dimmed: !t.recommended,
      ...(pestLI.pricingVersion ? { pricingVersion: pestLI.pricingVersion } : {}),
      ...floorFields(t),
    }));
    const sel = (pestLI.tiers || []).find(t => t.recommended) || (pestLI.tiers || [])[0] || {};
    R.pest = {
      pa: sel.perApp ?? pestLI.perApp,
      apps: sel.freq ?? pestLI.visitsPerYear,
      ann: sel.annual ?? pestLI.annual,
      mo: sel.monthly ?? pestLI.monthly,
      init: pestLI.initialFee || 0,
      rOG: pestLI.roachAddOn || 0,
      label: sel.label || 'Quarterly',
      ...(pestLI.pricingVersion ? { pricingVersion: pestLI.pricingVersion } : {}),
      ...floorFields(sel),
      // Report-only low-margin signals (owner ruling 2026-07-17: margins
      // are surfaced, never enforced) — the estimator shows these so the
      // owner can raise a line the discount cut thin.
      belowMarginFloor: pestLI.belowMarginFloor === true,
      belowProgramFloor: pestLI.belowProgramFloor === true,
      finalMargin: pestLI.finalMargin ?? null,
      // Which one-time pest rule priced this plan (new quotes only, 2026-11-26): the mapped result drops the raw lines, so the
      // per-service stamp rides the row, and a replay of the mapped result reads it (estimate-floor-signal-replay.js).
      ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(pestLI, ['legacyOneTimePestBuffer', 'pestLargeHomeBrackets']),
      // The home-age step a plan saved before the rule carries: a one-time visit added to it anchors on the age-free rate.
      ...(Number(pestLI.pestAgeAdj) > 0 ? { pestAgeAdj: Number(pestLI.pestAgeAdj) } : {}),
    };
    // Session 11a Step 2b-3: uppercase to match v2-legacy-mapper output.
    // pestLI.roachType is lowercase (german/regular/none) per service-pricing.
    R.pestRoachMod = (pestLI.roachType || 'none').toUpperCase();
  }

  // Lawn → R.lawn, R.lawnMeta
  if (lawnLI) {
    R.lawn = (lawnLI.tiers || []).map(t => ({
      pa: t.perApp, v: t.visits, ann: t.annual, mo: t.monthly,
      name: t.label || `${t.visits}x applications/yr`,
      recommended: !!t.recommended, dimmed: !t.recommended,
      hasLandscape: t.visits >= 12,
      pricingSource: t.pricingSource,
      pricingBasis: t.pricingBasis,
      costFloorApplied: !!t.costFloorApplied,
      // Cadence-ladder lift marker (codex #3274 r4 P2): without it the
      // calculate-estimate response and the persisted result label a lifted
      // leg as market/floor-derived with no record the ladder raised it.
      cadenceLadderLiftApplied: t.cadenceLadderLiftApplied || undefined,
      // Per-tier pricing provenance: the dollar detail behind pricingSource, so
      // a stored estimate can answer "which mechanism set this price and by how
      // much" without re-running the engine against drifted config.
      prov: {
        marketMonthly: t.marketMonthly ?? null,
        marketAnnual: t.marketAnnual ?? null,
        costFloorAnnual: t.costFloorAnnual ?? null,
        programMinimumApplied: !!t.programMinimumApplied,
        programMinimumMonthly: t.programMinimumMonthly ?? null,
        // Lawn $55-after-discount minimum raised this list price (owner 2026-11-06).
        minimumAfterDiscountPerVisit: t.minimumAfterDiscountApplied ? t.minimumAfterDiscountPerVisit : null,
        bermudaSuppressionPerApp: t.bermudaSuppressionPerApp ?? null,
        margin: t.costFloorDetails && Number(t.annual) > 0
          ? Math.round((1 - ((t.costFloorDetails.reportedCost ?? t.costFloorDetails).annualCost + (Number(t.bermudaRemovalAnnualCost) || 0)) / t.annual) * 1000) / 1000
          : null,
      },
    }));
    R.lawnMeta = {
      lsf: lawnLI.lawnSqFt || 0,
      sc: 0,
      tf: 0,
      oa: 0,
      grassType: lawnLI.track,
      grassCode: lawnLI.grassCode,
      grassName: lawnLI.grassType,
      turfEstimated: lawnLI.turfEstimated,
      turfConfidence: lawnLI.turfConfidence,
      turfBasis: lawnLI.turfBasis,
      customQuoteFlag: !!lawnLI.customQuoteFlag,
      pricingBasis: lawnLI.pricingBasis,
      pricingSource: lawnLI.pricingSource,
      // Selected-tier provenance (mode/version + mechanism dollar detail).
      pricingMode: lawnLI.pricingMode || null,
      pricingVersion: lawnLI.pricingVersion || null,
      marketReference: lawnLI.marketReference || null,
      costFloorAnnual: lawnLI.costFloorAnnual ?? null,
      costFloorApplied: !!lawnLI.costFloorApplied,
      programMinimumApplied: !!lawnLI.programMinimumApplied,
      programMinimumMonthly: lawnLI.programMinimumMonthly ?? null,
      // Cadence-INDEPENDENT provenance only: the per-app adder is identical on
      // every tier, while an annual figure stamped for the generated tier goes
      // stale when the customer accepts a different cadence
      // (applySelectedLawnTierToEstimateData never rewrites lawnMeta). Annual
      // is always perApp x the accepted tier's visits.
      bermudaSuppression: lawnLI.bermudaSuppression
        ? { perApp: lawnLI.bermudaSuppression.perApp }
        : null,
      costs: lawnLI.costs || null,
      margin: lawnLI.margin ?? null,
    };
  }

  // Tree & Shrub → R.ts, R.tsMeta
  if (tsLI) {
    R.ts = treeShrubLegacyTierRows(v1Result, tsLI);
    R.tsMeta = {
      eb: tsLI.bedArea || 0,
      et: tsLI.treeCount || 0,
      // Badge only the pure-heuristic bases (lot density / fallback). The V2
      // estimator folds an operator-TYPED bed area into estimatedBedAreaSf,
      // which the adapter marks bedAreaSource:'estimated' — badging that
      // would make the FIELD VERIFY warning impossible to clear after an
      // operator override (codex P3).
      bedAreaIsEstimated: tsLI.bedAreaSource === 'lot_based' || tsLI.bedAreaSource === 'fallback',
      // Report-only low-margin signals (owner ruling 2026-07-17) — see the
      // pest mapping above.
      belowMarginFloor: tsLI.belowMarginFloor === true,
      belowProgramFloor: tsLI.belowProgramFloor === true,
      finalMargin: tsLI.finalMargin ?? null,
      // v4.7 quote-time knob snapshot. Admin V2 persists ONLY this mapped
      // envelope (no raw lineItems), so without carrying the stamp here a
      // public view/accept replay would re-price an already-sent admin
      // quote off whatever the knobs say today
      // (estimate-public#estimateTreeShrubKnobSignal reads it back).
      pricingKnobs: tsLI.pricingKnobs || null,
      // Palm inputs the replay needs to reprice the SAME job (eb/et cover
      // beds and trees only).
      palmCount: tsLI.palmCount ?? 0,
      palmCountSource: tsLI.palmCountSource || 'none',
      treeCountSource: tsLI.treeCountSource || null, ...treeShrubPalmAddFields(v1Result, tsLI, R.ts),
    };
  }

  // Palm Injection → R.injection
  let palmAnnualBeforeCredits = 0;
  let palmAnnualAfterCredits = 0;
  let palmMonthlyAfterCredits = 0;
  let palmFlatCreditAnnual = 0;
  if (palmLI) {
    palmAnnualBeforeCredits = roundMoney(palmLI.annualBeforeCredits ?? palmLI.annualBeforeDiscount ?? palmLI.annual);
    palmAnnualAfterCredits = roundMoney(palmLI.annualAfterCredits ?? palmLI.annualAfterDiscount ?? palmLI.annual);
    palmMonthlyAfterCredits = roundMoney(palmLI.monthlyAfterCredits ?? palmLI.monthlyAfterDiscount ?? (palmAnnualAfterCredits / 12));
    palmFlatCreditAnnual = roundMoney(palmLI.flatCreditAnnual ?? palmLI.discount?.flatCreditAnnual);
    const parts = [
      palmLI.treatmentLabel || 'Palm Injection',
      palmLI.palmSize ? `${palmLI.palmSize} palms` : null,
      palmLI.priceRaised === true ? null : `$${palmLI.pricePerPalm}/palm`,
      `${palmLI.appsPerYear}/yr`,
      palmLI.minimumApplied ? `$${palmLI.perVisit} visit minimum applied` : null,
    ].filter(Boolean);
    R.injection = {
      palms: palmLI.palmCount,
      ann: palmAnnualAfterCredits,
      mo: palmMonthlyAfterCredits,
      pricePerPalm: palmLI.pricePerPalm,
      appsPerYear: palmLI.appsPerYear,
      palmSize: palmLI.palmSize,
      perVisit: palmLI.perVisit,
      annualBeforeCredits: palmAnnualBeforeCredits,
      annualRounding: palmLI.annualRounding,
      minPerVisit: palmLI.minPerVisit,
      flatCreditAnnual: palmFlatCreditAnnual,
      annualAfterCredits: palmAnnualAfterCredits,
      monthlyAfterCredits: palmMonthlyAfterCredits,
      treatmentLabel: palmLI.treatmentLabel,
      ...(palmLI.scopeNote ? { scopeNote: palmLI.scopeNote } : {}),
      ...measurementMetadataFields(palmLI),
      ...palmInjectionLegacyExtras(palmLI),
      detail: parts.join(' · '),
    };
  }

  // Mosquito → R.mq, R.mqMeta
  if (mqLI) {
    const ri = Math.max(0, (mqLI.tiers || []).findIndex(t => t.tier === mqLI.tier));
    R.mq = (mqLI.tiers || []).map((t, i) => {
      const selected = !!(t.isSelected ?? t.selected);
      const recommended = !!(t.isRecommended ?? t.recommended);
      return {
        pv: t.perVisit, v: t.visits, ann: t.annual, mo: t.monthly,
        n: t.name,
        selected,
        recommended,
        isSelected: selected,
        isRecommended: recommended,
        dimmed: !selected,
        pressureRecommended: !!t.pressureRecommended,
      };
    });
    R.mqMeta = {
      pr: mqLI.pressureMultiplier || 1,
      sz: mqLI.lotCategory || 'SMALL',
      program: mqLI.tier || 'monthly',
      selectedProgram: mqLI.selectedProgram || mqLI.tier || null,
      selectedTier: mqLI.selectedTier || mqLI.tier || null,
      recommendedProgram: mqLI.recommendedProgram || null,
      recommendedTier: mqLI.recommendedTier || mqLI.recommendedProgram || null,
      tierWasForced: !!mqLI.tierWasForced,
      recommendationReasons: Array.isArray(mqLI.recommendationReasons) ? mqLI.recommendationReasons : [],
      addOns: mqLI.addOns || null,
      // Report-only low-margin signals, as on pest and tree & shrub: the estimator shows the office a note.
      finalMargin: mqLI.finalMargin,
      ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(mqLI, ['legacyMosquitoWaterFlat', 'legacyMosquitoPlanPrices', 'belowMarginFloor']),
      ri,
    };
  }

  // Termite Bait → R.tmBait
  // v1 only emits the selected system's price (trelona OR advance), so the
  // opposite system falls back to defaults matching v2-legacy-mapper.
  if (tbLI) {
    const installPrice = tbLI.installation?.price || 0;
    const monMonthly = tbLI.monitoring?.monthly || 0;
    const selectedSystem = tbLI.selectedSystem || tbLI.system || null;
    R.tmBait = {
      selectedSystem,
      system: selectedSystem,
      selectedMonitoringTier: tbLI.selectedMonitoringTier || tbLI.monitoringTier || null,
      monitoringTier: tbLI.monitoringTier || tbLI.selectedMonitoringTier || null,
      ai: selectedSystem === 'advance' ? installPrice : null,
      ti: selectedSystem === 'trelona' ? installPrice : null,
      // Bracketed station-check monthly (owner 2026-07-28): tiers are
      // retired, so both legacy fields carry the line's priced monthly, and
      // monMonthly is the canonical name the V2 results panel reads (the
      // client fallback engine emits the same field).
      monMonthly,
      bmo: monMonthly,
      pmo: monMonthly,
      perim: tbLI.perimeter || 0,
      sta: tbLI.stations || 0,
      measurements: tbLI.measurements || null,
      measurementWarnings: tbLI.measurementWarnings || [],
      requiresMeasurement: !!tbLI.requiresMeasurement,
      quoteRequired: !!tbLI.quoteRequired,
      requiresManualReview: !!tbLI.requiresManualReview,
      manualReviewReasons: tbLI.manualReviewReasons || [],
      // Bond rider (owner 2026-07-20): quote-time option snapshot + the
      // estimator's preselected term (null = no bond). The customer-facing
      // selector renders and re-prices from THESE persisted figures.
      bondOptions: tbLI.bondOptions || null,
      selectedBondTerm: (lineItems.find(l => l.service === 'termite_bond') || {}).bondTerm || null,
      // Quote-time station-cost snapshot (plan 2026-09-03 §A1). Admin V2
      // persists ONLY this mapped envelope, so without carrying the stamp
      // here a public view/accept replay would re-price an already-sent
      // install off the live constant / catalog
      // (estimate-tree-shrub-knob-replay#termiteKnobSignalForReplay reads it back).
      pricingKnobs: tbLI.pricingKnobs || null,
      materialCostSource: tbLI.materialCostSource || null,
      // Program shape: 'annual_protection' (gated full plan) or
      // 'annual_monitoring' (lightweight annual monitoring, owner 2026-12-02).
      ...termiteLegacyExtras(tbLI),
    };
  }

  // Rodent Bait → R.rodBaitMo (legacy scalar, pre-discount monthly) plus the
  // bracket fields the 2026-08-29 realignment introduced. rodBaitSize maps
  // the station allowance onto the legacy Small/Medium/Large vocabulary so
  // stored-estimate renderers keep working (≤5 → Small, ≤7 → Medium, else
  // Large); new consumers read stations/perVisit directly.
  if (rbLI) {
    R.rodBaitMo = rbLI.monthly || 0;
    const stations = Number(rbLI.stations) || 0;
    const legacySize = (rbLI.size || '').toLowerCase();
    R.rodBaitSize = stations > 0
      ? (stations <= 5 ? 'Small' : stations <= 7 ? 'Medium' : 'Large')
      : legacySize === 'small' ? 'Small' : legacySize === 'large' ? 'Large' : 'Medium';
    R.rodBait = {
      stations: stations || null,
      perVisit: Number(rbLI.perApp ?? rbLI.perVisit) || null,
      visitsPerYear: Number(rbLI.visitsPerYear) || 4,
      annual: Number(rbLI.annual) || null,
      detail: rbLI.detail || null,
    };
  }

  // Recurring services[] — pre-discount monthlies, matching v2-legacy-mapper
  // convention (see v2-legacy-mapper.js:159). Order matches v2's wg.services:
  // lawn → pest → tree_shrub → mosquito → termite_bait.
  // perTreatment + visitsPerYear are forwarded so the customer-facing estimate
  // can render per-application pricing per service.
  const hasEnlargedRecurringMember = (v1Result.lineItems || [])
    .some((item) => item && (Number(item.estimatedOnSiteMinutes) > 60 || Number(item.installEstimatedOnSiteMinutes) > 60));
  const services = [];
  const svcAdd = (name, li, extra = {}) => {
    if (!li) return;
    const mo = li.monthly || 0;
    const perTreatment = Number(li.perApp ?? li.perVisit ?? 0) || null;
    const visitsPerYear = Number(li.visitsPerYear ?? li.visits ?? li.frequency ?? 0) || null;
    // Accepted NET annuals ride along with the pre-discount figures: the
    // engine stamps annualAfterDiscount (post-WaveGuard) and
    // manualFinalAnnual (post-manual-discount) per line, and consumers that
    // must show what the customer ACCEPTED — the schedule provenance card,
    // the per-application copy — otherwise only see list prices here.
    // Presence-preserving (?? not ||): an accepted ZERO is a real value.
    const annualAfterDiscount = Number.isFinite(Number(li.annualAfterDiscount))
      ? Number(li.annualAfterDiscount) : null;
    const manualFinalAnnual = Number.isFinite(Number(li.manualFinalAnnual))
      ? Number(li.manualFinalAnnual) : null;
    const estMin = Number(li.estimatedOnSiteMinutes);
    const keepEstMin = estMin > 60 || (hasEnlargedRecurringMember && estMin > 0);
    services.push({
      name, mo, monthly: mo, perTreatment, visitsPerYear,
      ...(annualAfterDiscount != null ? { annualAfterDiscount } : {}),
      ...(manualFinalAnnual != null ? { manualFinalAnnual } : {}),
      ...(keepEstMin ? { estimatedOnSiteMinutes: Math.round(estMin) } : {}),
      ...(li.multiDay === true ? { multiDay: true } : {}),
      ...measurementMetadataFields(li), ...extra,
    });
  };
  // Name stays the canonical 'Lawn Care' even with the bermuda-suppression
  // adder: this string becomes scheduled_services.service_type on acceptance
  // and the lawn completion-profile fallback resolves by EXACT catalog name
  // (pre-push codex P1 — a synthetic name would drop completed visits into
  // the generic flow). The add-on travels as structured metadata:
  // R.lawnMeta.bermudaSuppression + per-tier prov.bermudaSuppressionPerApp.
  svcAdd('Lawn Care', lawnLI, {
    service: 'lawn_care',
    discountable: true,
    discountEligible: true,
    waveGuardDiscountEligible: true,
    waveGuardTierEligible: true,
    countsTowardWaveGuardTier: true,
    discount: {
      discountable: true,
      requestedDiscountPercent: lawnLI?.discount?.requestedDiscountPercent ?? lawnLI?.discount?.effectiveDiscount ?? 0,
      appliedDiscountPercent: lawnLI?.discount?.appliedDiscountPercent ?? lawnLI?.discount?.effectiveDiscount ?? 0,
      effectiveDiscount: lawnLI?.discount?.effectiveDiscount ?? 0,
    },
    pricingVersion: lawnLI?.pricingVersion,
    pricingSource: lawnLI?.pricingSource,
    ...lawnMinimumStampFields(lawnLI),
  });
  // pricingVersion identifies the cadence curve the pest line was priced
  // under — the public preference/floor clamps read it off the stored row
  // (unstamped rows are treated as legacy v1, so every new mapped row must
  // carry it; codex #2966 r2 P2).
  svcAdd('Pest Control', pestLI, {
    service: 'pest_control',
    pricingVersion: pestLI?.pricingVersion,
    // Bedroom-band unit quote: the interior-only scope line is customer
    // copy (owner ruling 2026-08-11 #5) — renderPage shows scopeNote on the
    // recurring row and `detail` is the no-visits fallback / JSON field.
    ...(pestLI?.scopeNote ? { detail: pestLI.scopeNote, scopeNote: pestLI.scopeNote } : {}),
  });
  svcAdd('Tree & Shrub', tsLI, { service: 'tree_shrub', ...officeOnlyTreeShrubRowFields(tsLI) });
  if (mqLI) {
    const selectedTier = (mqLI.tiers || []).find(t => t.tier === mqLI.tier)
      || (mqLI.tiers || []).find(t => t.selected || t.isSelected)
      || (mqLI.tiers || []).find(t => t.recommended)
      || null;
    const visits = selectedTier?.visits || mqLI.visits || 0;
    const selectedAnnual = Number(selectedTier?.annual || 0);
    const recurringMultiplier = selectedAnnual > 0 ? Number(mqLI.annual || selectedAnnual) / selectedAnnual : 1;
    const addOnDetail = describeMosquitoAddOns(mqLI.addOns || {}, recurringMultiplier);
    const detailParts = [
      'Mosquito program',
      visits ? `${visits} visits/yr` : null,
      addOnDetail || null,
    ].filter(Boolean);
    svcAdd('Mosquito', mqLI, {
      service: 'mosquito',
      program: mqLI.tier || null,
      displayName: selectedTier?.name || 'Mosquito',
      detail: detailParts.join(' · '),
      addOns: mqLI.addOns || null,
    });
  }
  if (tbLI && !tbLI.quoteRequired && !tbLI.requiresMeasurement) {
    const tbLegacyDiscount = tbLI.legacyTermiteBaitPercentDiscount === true;
    svcAdd('Termite Bait', tbLI, {
      service: 'termite_bait',
      ...termiteServiceRowExtras(tbLI, Boolean(pestLI)),
      countsTowardWaveGuardTier: true,
      waveGuardTierEligible: true,
      discountable: tbLegacyDiscount,
      discountEligible: tbLegacyDiscount,
      waveGuardDiscountEligible: tbLegacyDiscount,
      excludeFromPctDiscount: !tbLegacyDiscount,
      legacyTermiteBaitPercentDiscount: tbLegacyDiscount,
    });
    // Termite bond rider (owner 2026-07-20) — standalone recurring line in
    // the totals, NOT tier-counted and NOT bundle-discountable (fixed
    // warranty rate; same posture as Recurring Foam). The row name is the
    // termite_bonds lifecycle contract ("Termite Bond (N-Year Term)") and
    // the service key is the catalog row for the sold term.
    if (tbBondLI) {
      svcAdd(tbBondLI.name, tbBondLI, {
        service: `termite_bond_${tbBondLI.bondTerm}`,
        bondTerm: tbBondLI.bondTerm,
        bondYears: tbBondLI.bondYears,
        annual: Number(tbBondLI.annual) || null,
        discountable: false,
        discountEligible: false,
        waveGuardDiscountEligible: false,
        countsTowardWaveGuardTier: false,
      });
    }
    // Station rental uplift (owner 2026-07-26) — same posture as the bond
    // rider: standalone recurring line, in the totals, but never tier-counted
    // and never bundle-discountable. This is hardware cost recovery on
    // stations Waves still owns, so a WaveGuard percentage applied here would
    // discount the stations themselves rather than a margin.
    if (tbRentLI) {
      svcAdd(tbRentLI.name || 'Termite Station Rental', tbRentLI, {
        service: 'termite_station_rental',
        annual: Number(tbRentLI.annual) || null,
        detail: `${tbLI.stations} rented stations · Waves-owned`,
        retailValue: tbRentLI.retailValue,
        discountable: false,
        discountEligible: false,
        waveGuardDiscountEligible: false,
        countsTowardWaveGuardTier: false,
      });
    }
  }
  // Mosquito misting plan (GATE_MOSQUITO_MISTING; the line exists only while
  // the gate is on). Fixed monthly plan: in the recurring totals, never
  // tier-counted and never bundle-discountable. The install rides the
  // one-time items below; refills bill per visit and are not in this annual.
  if (mmLI) {
    svcAdd('Mosquito Misting Service Plan', mmLI, {
      service: 'mosquito_misting',
      annual: Number(mmLI.annual) || null,
      pricingKnobs: mmLI.pricingKnobs || null,
      // The customer-safe layout and refill facts the public estimate page and PDF print (no cost field).
      misting: mistingCustomerFacts(mmLI),
      detail: `${mmLI.nozzles} nozzles · ${mmLI.visitsPerYear} applications/yr · $${mmLI.perApp} per application · ${mmLI.refill?.label || ''} refill $${mmLI.refill?.perFill ?? ''} per refill application`,
      discountable: false,
      discountEligible: false,
      waveGuardDiscountEligible: false,
      countsTowardWaveGuardTier: false,
    });
  }
  // Rodent Bait Stations — full WaveGuard recurring line since 2026-08-29
  // (owner directive): tier-counted, tier-discounted, billed per quarterly
  // application. The recurring.rodentBaitMo scalar still rides below for
  // legacy consumers; the converter/render paths dedupe by service key, so
  // the row is the authority and the scalar is display fallback only.
  if (rbLI && !rbLI.quoteRequired) {
    svcAdd('Rodent Bait Stations', rbLI, {
      service: 'rodent_bait',
      annual: Number(rbLI.annual) || null,
      detail: rbLI.detail || null,
      // A PINNED legacy replay keeps the full legacy row shape (codex
      // #3591 r3 P0): no new-model marker/stations — a persisted recompute
      // must still read as legacy so rodentBaitLegacyReplaySignal keeps
      // pinning on every later view/accept — and the legacy discount
      // posture rides the row explicitly.
      ...(rbLI.legacyPinnedReplay === true
        ? {
          legacyPinnedReplay: true,
          discountable: false,
          discountEligible: false,
          waveGuardDiscountEligible: false,
          countsTowardWaveGuardTier: false,
          excludeFromPctDiscount: true,
        }
        : {
          stations: Number(rbLI.stations) || null,
          // Billing-unit marker — new rows bill per application; legacy
          // monthly-billed rodent rows never carry it.
          perApplicationBilled: true,
          // The eligibility posture the pricer stamped from
          // pricing_config.rodent_waveguard, persisted EXPLICITLY in both
          // directions (codex #3591 r22 P1, r46 P1): the affirmative
          // booleans must survive too, or rodentWaveguardPostureReplaySignal
          // reads null on a default-posture save and a later flag flip
          // re-prices the sent estimate.
          tierQualifier: !(rbLI.tierQualifier === false || rbLI.countsTowardWaveGuardTier === false),
          countsTowardWaveGuardTier: !(rbLI.tierQualifier === false || rbLI.countsTowardWaveGuardTier === false),
          excludeFromPctDiscount: rbLI.excludeFromPctDiscount === true || rbLI.discountable === false,
          waveGuardDiscountEligible: !(rbLI.excludeFromPctDiscount === true || rbLI.discountable === false),
          ...(rbLI.excludeFromPctDiscount === true || rbLI.discountable === false
            ? { discountable: false, discountEligible: false }
            : {}),
        }),
    });
  }
  // Recurring Foam — standalone recurring line (cadence-discounted). Stays in
  // summary.recurringAnnual* (so it's part of monthlyTotal/year totals) but does
  // NOT count toward the WaveGuard tier and is not bundle-discountable.
  if (foamRecLI) svcAdd(foamRecLI.name || 'Recurring Foam', foamRecLI, foamRecurringMappedExtras(foamRecLI));
  lineItems.filter((li) => li.service === 'bed_weed_control').forEach((li) => svcAdd(li.name, li, bedWeedMappedExtras(li)));
  // Commercial auto-priced programs — standalone recurring lines. Counted in
  // summary.recurringAnnual* (so they're in the monthly/year totals) but flat
  // (no WaveGuard tier, not bundle-discountable). Carry the engine's annual and
  // the "estimated, confirmed on site" disclaimer through to the estimate UI.
  const commAdd = (name, li, service) => {
    if (!li) return;
    svcAdd(name, li, {
      service,
      annual: Number(li.annual) || null,
      detail: li.detail || li.disclaimer || null,
      disclaimer: li.disclaimer || null,
      estimatedPricing: true,
      commercialSubtype: li.commercialSubtype || null,
      pricingConfidence: li.pricingConfidence || null,
      // Interior-service option snapshot (commercial pest only) — must survive
      // the mapper or the public page can't offer the toggle. interiorScope is
      // the sold-scope marker (present even snapshot-less) that acceptance
      // reads for the tech EXTERIOR ONLY preference.
      interiorOption: li.interiorOption || null,
      interiorScope: li.interiorScope || null,
      // Durable floor-replay provenance (codex #3432 r6 P0) — must survive
      // the mapper so a persisted armed replay keeps arming.
      ...(li.legacyFloorArmed === true ? { legacyFloorArmed: true } : {}),
      taxable: li.taxable === true,
      taxCategory: li.taxCategory || null,
      // Bracket provenance (codex #3591 r7 P1): commercial rodent lines
      // prove their 2026-08-29+ pricing through stations/pricingBasis —
      // dropping them here made rodentBaitLegacyReplaySignal read every
      // mapped commercial bracket quote as pre-realignment legacy, so the
      // FIRST recompute pinned it and suppressed the setup line. Forwarded
      // generically (other commercial lines carry their own basis).
      ...(Number(li.stations) > 0 ? { stations: Number(li.stations) } : {}),
      ...(li.pricingBasis ? { pricingBasis: li.pricingBasis } : {}),
      // Quote-time knob stamp (commercial T&S: the lot-based bed basis) —
      // Admin V2 persists only this envelope, and the replay signal reads
      // the stamp back from here (Codex #6398 r6).
      ...(li.pricingKnobs && typeof li.pricingKnobs === 'object' ? { pricingKnobs: li.pricingKnobs } : {}),
      discountable: false,
      discountEligible: false,
      waveGuardDiscountEligible: false,
      countsTowardWaveGuardTier: false,
      excludeFromPctDiscount: true,
    });
  };
  commAdd('Commercial Turf Treatment Program', commLawnLI, 'commercial_lawn');
  commAdd('Commercial Tree & Shrub', commTsLI, 'commercial_tree_shrub');
  commAdd('Commercial Pest Control', commPestLI, 'commercial_pest');
  commAdd('Commercial Mosquito', commMosqLI, 'commercial_mosquito');
  commAdd('Commercial Termite Bait Monitoring', commTermiteLI, 'commercial_termite_bait');
  commAdd('Commercial Rodent Bait Stations', commRodentLI, 'commercial_rodent_bait');

  // One-time + specialty split
  const v1OtItems = [];
  const v1SpecItems = [];
  // A commercial line with no annual price is a manual quote add-on (e.g.
  // commercial palm/plugging routed to commercial_lawn)
  // — it is NOT the priced recurring program mapped above, so it must still
  // flow through the specialty/manual path below. Only skip the priced
  // (annual > 0) commercial recurring line here.
  const isUnpricedCommercialManual = (li) =>
    String(li.service || '').startsWith('commercial_') && !(Number(li.annual) > 0);
  lineItems.forEach(li => {
    if (RECURRING_SERVICES.has(li.service) && !isUnpricedCommercialManual(li)) return;
    // Prefer the engine's own label when present (e.g. pest_initial_roach
    // emits the admin-configured display name, 'Cockroach Treatment' vs
    // 'German Cockroach Treatment' — SERVICE_LABEL flattens both to a
    // generic name and would drop the species distinction). Fall back to
    // the SERVICE_LABEL map for legacy services that don't set a label.
    const name = li.display?.name || li.label || planLabelFor(li) || labelFor(li.service);
    const quoteRequired = !!li.quoteRequired || !!li.requiresCustomQuote;
    const price = quoteRequired ? null : effectiveOneTimePrice(li);
    const detail = [
      li.detail || li.det || '',
      li.reason || '',
      li.exteriorDetail || li.display?.exteriorDetail || '',
      li.warning || '',
    ].filter(Boolean).join(' · ');
    if (ONE_TIME_SERVICES.has(li.service)) {
      const mappedDetail = termiticideDetail(li, detail);
      if (quoteRequired) {
        v1SpecItems.push({
          service: li.service,
          name,
          price: null,
          det: mappedDetail,
          quoteRequired: true,
          reason: li.reason,
          warning: li.warning || null,
          warnings: li.warnings || [],
          requiresCustomQuote: !!li.requiresCustomQuote,
          customQuoteReason: li.customQuoteReason || null,
          requiresMeasurement: !!li.requiresMeasurement,
          ...areaAddOnFields(li),
          ...pluggingMetadataFields(li),
          ...measurementMetadataFields(li),
          ...termiticideMetadataFields(li),
          ...commercialManualQuoteFields(li),
        });
        return;
      }
      // Preserve `service` on the mapped item so consumers can match by
      // canonical key (e.g. estimate-public's findInitialRoachItem) without
      // depending on display labels that may be re-translated downstream.
      const item = {
        service: li.service,
        name,
        price,
        detail: mappedDetail,
        ...oneTimeLineIdentityFields(li), ...areaAddOnFields(li), ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(li, require('./one-time-minimum').STAMPS),
        ...pluggingMetadataFields(li),
        ...measurementMetadataFields(li),
        ...termiticideMetadataFields(li),
        // Commercial identity (isCommercial / commercialPricingMode / tax
        // family) for a PRICED scoped one-time on a commercial property —
        // trenching enters here via ONE_TIME_SERVICES and lost it, so the
        // admin save's mapped result hid the line from the one-time commercial
        // stamp + copy flag (codex #3594 r4 P1). Empty for residential rows.
        ...commercialManualQuoteFields(li),
      };
      // Treatment-visit count (pest_initial_roach display config) — the
      // public estimate view reads it off the persisted item to render
      // "Includes N treatment visits" on the fee card.
      if (li.service === 'one_time_pest') {
        Object.assign(item, require('../estimate-floor-signal-replay').pickBooleanRuleStamps(li, [
          'legacyOneTimePestBuffer',
          'pestLargeHomeBrackets',
          'oneTimePestMemberPerkUnclamped',
        ]));
      }
      if (li.treatments !== undefined) item.treatments = li.treatments;
      if (li.spacing !== undefined) item.spacing = li.spacing;
      if (li.lawnType !== undefined) item.lawnType = li.lawnType;
      if (li.tierName !== undefined) item.tierName = li.tierName;
      if (li.addOns !== undefined) item.addOns = li.addOns;
      if (!quoteRequired && li.renewal !== undefined) item.renewal = li.renewal;
      if (!quoteRequired && li.renewalLabel !== undefined) item.renewalLabel = li.renewalLabel;
      if (li.serviceSpecificDiscountApplied !== undefined) item.serviceSpecificDiscountApplied = !!li.serviceSpecificDiscountApplied;
      if (li.serviceSpecificDiscounts !== undefined) item.serviceSpecificDiscounts = li.serviceSpecificDiscounts;
      // Accepted NET after a manual discount allocated to one-time work —
      // `price` above stays GROSS, so consumers showing what the customer
      // accepted need this alongside it. Zero is a real accepted value.
      if (Number.isFinite(Number(li.manualFinalOneTime))) item.manualFinalOneTime = Number(li.manualFinalOneTime);
      // FACE value before the recurring-customer (WaveGuard) one-time perk:
      // `price` is the discounted effective price, and the inspection-credit
      // promise is the quoted face, not what a member paid (codex #3521 r5
      // P0). Persisted so closeout can read it off the stored row.
      if (Number.isFinite(Number(li.priceBeforeDiscount))) item.priceBeforeDiscount = Number(li.priceBeforeDiscount);
      // The perk rate itself, so a stored row is self-describing even where a
      // reader only has the net price (codex #3521 r8 P0).
      if (perkRateOf(li) > 0) item.recurringCustomerDiscountRate = perkRateOf(li);
      Object.assign(item, require('./service-duration').mappedBigJobDurationFields(li));
      v1OtItems.push(item);
      if (li.service === 'trenching' && !quoteRequired) R.trench = true;
    } else {
      const mappedDetail = termiticideDetail(li, detail);
      v1SpecItems.push({
        service: li.service, name, price, det: mappedDetail,
        ...presentFields(li, ['catalogServiceKey', 'addOnKey', 'sameDayDate']),
        ...(Number(li.areaSqFt) > 0 ? { areaSqFt: Number(li.areaSqFt) } : {}),
        ...(Number(li.onSiteMinutes) > 0 ? { onSiteMinutes: Math.ceil(Number(li.onSiteMinutes)) } : {}),
        ...standaloneFireAntSpecFields(li),
        ...require('./service-duration').mappedBigJobDurationFields(li),
        // Accepted NET after a manual discount hit this specialty line —
        // `price` stays GROSS, same contract as the ONE_TIME_SERVICES
        // branch. Zero is a real accepted value.
        ...(Number.isFinite(Number(li.manualFinalOneTime))
          ? { manualFinalOneTime: Number(li.manualFinalOneTime) } : {}),
        // Face value before the WaveGuard one-time perk (see the ONE_TIME_
        // SERVICES branch) — rodent_inspection lands here.
        ...(Number.isFinite(Number(li.priceBeforeDiscount))
          ? { priceBeforeDiscount: Number(li.priceBeforeDiscount) } : {}),
        ...(perkRateOf(li) > 0
          ? { recurringCustomerDiscountRate: perkRateOf(li) } : {}),
        // Included-row marker survives the specialty branch too: a V2
        // exclusion section a service credit zeroed must still reach the
        // customer page / PDF as "Included" instead of being filtered as an
        // unmarked $0 row (codex #3521 r15 P1).
        ...(li.serviceSpecificDiscountApplied !== undefined
          ? { serviceSpecificDiscountApplied: !!li.serviceSpecificDiscountApplied } : {}),
        ...memberFreeWaspMappedFields(li),
        ...waivedLineFields(li),
        ...(li.serviceSpecificDiscounts !== undefined
          ? { serviceSpecificDiscounts: li.serviceSpecificDiscounts } : {}),
        ...(li.priceAfterDiscount !== undefined && Number.isFinite(Number(li.priceAfterDiscount))
          ? { priceAfterDiscount: Number(li.priceAfterDiscount) } : {}),
        onProg: !!li.includedOnProgram,
        quoteRequired,
        reason: li.reason,
        exteriorDetail: li.exteriorDetail || li.display?.exteriorDetail || '',
        warning: li.warning || null,
        warnings: li.warnings || [],
        requiresCustomQuote: !!li.requiresCustomQuote,
        customQuoteReason: li.customQuoteReason || null,
        offerKey: li.offerKey,
        billingCadence: li.billingCadence,
        visits: li.visits,
        warrantyType: li.warrantyType,
        warrantyLabel: li.warrantyLabel,
        ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(li, ['legacyBedBugSubcontractFloor', 'legacyBedBugPrices1228']),
        guaranteeScope: li.guaranteeScope,
        guaranteeStatus: li.guaranteeStatus,
        guaranteeExclusions: li.guaranteeExclusions || [],
        guaranteeWindowDaysAfterFollowUp: li.guaranteeWindowDaysAfterFollowUp,
        maxIncludedRetreats: li.maxIncludedRetreats,
        prepChecklistRequired: !!li.prepChecklistRequired,
        petSourceAttestationRequired: !!li.petSourceAttestationRequired,
        exteriorStatus: li.exteriorStatus,
        // Sold-scope flags the customer estimate's one-time copy pack keys
        // off (codex #3823 r3 P1): bed-bug warranty, purchased wasp nest
        // removal.
        ...(li.warrantyEligible !== undefined ? { warrantyEligible: li.warrantyEligible === true } : {}),
        ...(li.pricingBreakdown?.removal !== undefined || li.removal !== undefined
          ? { nestRemovalSelected: Number(li.pricingBreakdown?.removal) > 0 || !!li.removal } : {}),
        ...(li.debrisRemovalIncluded !== undefined ? { debrisRemovalIncluded: li.debrisRemovalIncluded === true } : {}),
        ...(Number(li.creditableWithinDays) > 0 ? { creditableWithinDays: Number(li.creditableWithinDays) } : {}),
        ...(li.includesScreening !== undefined ? { includesScreening: li.includesScreening === true } : {}),
        // Whole-home exclusion (GATE_EXCLUSION_WHOLE_HOME): the included 1-year re-entry guarantee.
        ...includedReentryGuaranteeFields(li),
        ...(hasIncludedReentryGuarantee(li) && Number(li.wholeHomeMinimum) > 0 ? { wholeHomeMinimum: Number(li.wholeHomeMinimum) } : {}),
        ...roofStyleRowFields(li), ...require('./exclusion-pricing-v2').exclusionPricingV2RowFields(li), ...require('../estimate-floor-signal-replay').pickBooleanRuleStamps(li, ['legacySealSpotPrice', 'legacyBirdBoxPrices']),
        // Trapping allowance the copy pack renders (owner ruling 2026-09-26;
        // codex #4932 pre-push P1 — without it a new quote read as legacy
        // unlimited callbacks).
        ...(li.includedFollowUps !== undefined ? { includedFollowUps: li.includedFollowUps } : {}),
        ...(li.includedCallbacks !== undefined ? { includedCallbacks: li.includedCallbacks } : {}),
        ...(typeof li.unlimitedCallbacks === 'boolean' ? { unlimitedCallbacks: li.unlimitedCallbacks } : {}),
        // Trap-only billing mode + Bora-Care purchased areas & quote-time knobs (codex #3823 r8 P1s).
        ...(li.retainerBilling || li.trapOnlyRetainerBilling
          ? { retainerBilling: li.retainerBilling || li.trapOnlyRetainerBilling } : {}),
        ...boraCarePushFields(li),
        // Dead Rodent Removal: the access tier and the engine's on-site minutes
        // travel with the sold row so the booking sizes its slot by the tier (45 or 90 minutes),
        // not only by the catalog default.
        ...foamDrillPushFields(li),
        ...(isDeadRodentLine(li.service)
          ? { deadAnimalTier: li.tier || null, ...(Number(li.durationMin) > 0 ? { onSiteMinutes: Number(li.durationMin) } : {}) }
          : {}),
        fleaExteriorZones: li.fleaExteriorZones || [],
        addOns: li.addOns || [],
        serviceSpecificDiscountApplied: !!li.serviceSpecificDiscountApplied,
        serviceSpecificDiscounts: li.serviceSpecificDiscounts || [],
        warrantyExtendedSelected: li.warrantyExtendedSelected,
        warrantyExtendedPrice: li.warrantyExtendedPrice,
        warrantyAdd: li.warrantyAdd,
        ...measurementMetadataFields(li),
        ...termiticideMetadataFields(li),
        ...commercialManualQuoteFields(li),
      });
    }
  });

  // Termite installation → one-time items
  let tmInstall = 0;
  if (hasTermiteInstallRow(tbLI)) {
    tmInstall = tbLI.installation.price;
    const isSetup = tbLI.installation?.kind === 'setup';
    const inst = tbLI.installation || {};
    v1OtItems.push({
      // The annual plan's one-time line is the STATION SETUP fee — same
      // one-time identity (repointed, plan §A3), different name and detail.
      service: 'termite_bait_installation',
      name: isSetup ? 'Station Setup' : `${CAP(tbLI.system)} Installation`,
      price: tmInstall,
      detail: require('./line-price-raises').termiteInstallDetailText(tbLI, isSetup),
      ...(isSetup ? { kind: 'setup', tierDiscountable: false } : {}), ...waivedLineFields(tbLI.setup),
      ...(Number(tbLI.stations) > 0 ? { stations: Number(tbLI.stations) } : {}),
      ...(Number(tbLI.installEstimatedOnSiteMinutes) > 60 ? { estimatedOnSiteMinutes: Math.round(Number(tbLI.installEstimatedOnSiteMinutes)) } : {}),
      ...(tbLI.installMultiDay === true ? { multiDay: true } : {}),
      ...measurementMetadataFields(tbLI),
      ...require('./line-price-raises').termiteInstallRaiseMappedFields(inst),
    });
  }

  // An oversize layout (above MOSQUITO_MISTING.maxNozzles) is a manual quote:
  // keep the requested work visible as an UNPRICED row (mo 0, annual null,
  // quoteRequired) so the estimate still shows what was asked for; it also
  // rides quoteRequiredItems below like every other quoteRequired line.
  if (mmAnyLI && mmAnyLI.quoteRequired) {
    svcAdd('Mosquito Misting Service Plan', mmAnyLI, {
      service: 'mosquito_misting',
      annual: null,
      detail: `${mmAnyLI.nozzles} nozzles · ${mmAnyLI.risers} risers · manual quote (above the standard layout)`,
      quoteRequired: true,
      // The stamp rides the manual-quote row too (Codex #6503 r10): a sent manual quote replays against the layout limits it
      // was judged under and cannot silently become purchasable when a live limit grows.
      pricingKnobs: mmAnyLI.pricingKnobs || null,
      requiresManualReview: !!mmAnyLI.requiresManualReview,
      manualReviewReasons: mmAnyLI.manualReviewReasons || [],
      discountable: false,
      discountEligible: false,
      waveGuardDiscountEligible: false,
      countsTowardWaveGuardTier: false,
    });
  }
  // Mosquito misting installation → one-time item (price is in year 1 via oneTimeTotal).
  if (mmLI && (mmLI.installation?.price || 0) > 0) {
    v1OtItems.push({
      service: 'mosquito_misting_installation',
      name: `${mmLI.tierLabel || 'Mosquito Misting System'} Installation`,
      price: mmLI.installation.price,
      pricingKnobs: mmLI.pricingKnobs || null,
      detail: `${mmLI.nozzles} nozzles · ${mmLI.risers} risers · ${mmLI.refill?.label || ''} refill $${mmLI.refill?.perFill ?? ''} per refill application`,
      discountable: false,
      tierDiscountable: false,
    });
  }

  // v2 convention: WaveGuard Membership ($99 initial fee) counts in
  // oneTime.total but NOT in oneTime.items[]. Match that.
  // The fee belongs only to a solo pest or solo mosquito plan (owner
  // 2026-07-10, restated 2026-10-21: "waived if they do multiple services";
  // estimate-converter's recurringMixHasMembershipFeeService, the rule the
  // page, the invoice and the accept use). The engine still prices it on the
  // pest line of a bundle, so a pest + mosquito estimate cached a $99 nobody
  // bills and stored it in onetime_total (EST-2026-1185). The writer leaves
  // it out, so no reader has to take it back out (#6438). Palm injection
  // rides outside services[] (recurring.palmInjectionMo); the public page's
  // recurringServicesWithSupplements counts it as a line, so it counts here.
  // A solo mosquito plan has no pest line, so it reads the same setup price
  // the engine puts on the pest line (PEST.initialFee, live pricing_config).
  // The page shows that fee and the accept bills it, so the stored one-time
  // and year-1 totals carry it too (they were $99 low before).
  // A result the returning-customer rule marked (returning-setup-fee-waiver waiveSetupFeeOnEngineResult,
  // GATE_RETURNING_SETUP_FEE_GAP) carries no fee: the pest line's is already zero, and the mosquito constant
  // below has no line to zero.
  const feeMixServices = palmMonthlyAfterCredits > 0 ? [...services, { service: 'palm_injection' }] : services;
  const membershipFee = v1Result.membershipSetupFeeWaived !== true
    && require('../estimate-converter').recurringMixHasMembershipFeeService(feeMixServices)
    ? (pestLI ? (pestLI.initialFee || 0) : (Number(require('./constants').PEST.initialFee) || 0))
    : 0;

  const oneTimeItemsMoney = v1OtItems.reduce((s, i) => s + (i.price || 0), 0);
  const specialtyMoney = v1SpecItems
    .filter(s => !s.onProg)
    .reduce((s, i) => s + (i.price || 0), 0);
  // The manual/custom discount is pooled (not pushed into individual line
  // prices), so the one-time slice computed by the engine is subtracted here to
  // keep the one-time total and year-1 figure in sync with summary.manualDiscount.
  const manualOneTimeDiscount = Number(summary.manualDiscount?.oneTimeAmount || 0);
  const oneTimeTotal = Math.max(
    0,
    roundMoney(oneTimeItemsMoney + specialtyMoney + membershipFee - manualOneTimeDiscount),
  );
  const quoteRequiredItems = lineItems
    .filter(li => li && (li.quoteRequired === true || li.requiresCustomQuote === true))
    .map(li => ({
      service: li.service,
      name: li.display?.name || li.label || planLabelFor(li) || labelFor(li.service),
      reason: li.reason || li.customQuoteReason || null,
      ...measurementMetadataFields(li),
      ...termiticideMetadataFields(li),
      ...commercialManualQuoteFields(li),
      ...palmQuoteRequiredMeta(li),
      quoteRequired: true,
    }));
  const quoteRequired = quoteRequiredItems.length > 0;

  const waveGuardTier = CAP(wg.tier || 'bronze');
  // Rodent bait is INSIDE the recurring totals since 2026-08-29 — it is a
  // real services row above (tier-counted, tier-discounted), so it is no
  // longer subtracted out of summary.recurringAnnual* or re-added to the
  // year totals. The scalar below (recurring.rodentBaitMo) remains for
  // legacy display consumers only.
  const rodentBaitMonthly = rbLI ? (rbLI.monthly || 0) : 0;
  const palmInjectionMonthly = palmLI ? palmMonthlyAfterCredits : 0;
  const palmInjectionAnnual = palmLI ? palmAnnualAfterCredits : 0;
  const recurringAnnualBefore = Math.max(0, Math.round(((summary.recurringAnnualBeforeDiscount || 0) - palmAnnualBeforeCredits) * 100) / 100);
  const recurringAnnual = Math.max(0, Math.round(((summary.recurringAnnualAfterDiscount || 0) - palmInjectionAnnual) * 100) / 100);
  const recurringMonthly = Math.round((recurringAnnual / 12) * 100) / 100;

  // year1: recurring year + one-time items + specialty + membership.
  // v1's summary.year1Total doesn't include membership — we fix it here
  // to match v2's year1 convention.
  const year1 = Math.round((recurringAnnual + palmInjectionAnnual + oneTimeTotal) * 100) / 100;
  const year2 = Math.round((recurringAnnual + palmInjectionAnnual) * 100) / 100;
  const year2Monthly = Math.round((year2 / 12) * 100) / 100;
  // A mixed estimate can have BOTH manual quote-required rows (e.g. commercial
  // pest) AND priced recurring rows (auto-priced commercial lawn/tree, or any
  // residential recurring line). Only suppress the recurring totals when there
  // is nothing priced to show — otherwise the priced rows render with a $0
  // total and break the admin/accept view.
  const hasPricedRecurring = services.length > 0 || rodentBaitMonthly > 0 || palmInjectionMonthly > 0;
  const suppressRecurringTotals = quoteRequired && !hasPricedRecurring;

  // Project v1 features back onto flat v2-shape keys so EstimatePage's
  // client-side modifiers fallback (which predates Session 11a and reads
  // `p.poolCage === 'YES'`, `p.shrubDensity`, etc.)
  // renders correctly without touching the engine output shape.
  const vp = v1Result.property || {};
  const vf = vp.features || {};
  const upper = v => (v ? String(v).toUpperCase() : '');
  const legacyProperty = {
    ...vp,
    pool: vf.pool ? 'YES' : 'NO',
    poolCage: vf.poolCage ? 'YES' : 'NO',
    poolCageSize: vf.poolCageSize || (vf.poolCage ? 'medium' : 'none'),
    shrubDensity: upper(vf.shrubs),
    treeDensity: upper(vf.trees),
    landscapeComplexity: upper(vf.complexity),
  };

  return {
    property: legacyProperty,
    productionDiagnostics: pestLI?.productionDiagnostics || null,
    fieldVerify: v1Result.fieldVerify || [],
    notes: v1Result.notes || [],
    // Margin visibility passthrough (owner ruling 2026-07-17): warn-only
    // manual-discount margin warnings ride the mapped response so the
    // estimator can surface "this looks low" — nothing enforces.
    marginWarnings: v1Result.marginWarnings || [],
    pricingMetadata: v1Result.pricingMetadata || v1Result.routingMetadata || null,
    routingMetadata: v1Result.routingMetadata || v1Result.pricingMetadata || null,
    urgency: { mult: 1, label: '' },
    recurringCustomer: isRecurringCustomer,
    isRecurringCustomer,
    hasRecurring: services.length > 0 || palmInjectionMonthly > 0 || rodentBaitMonthly > 0,
    hasOneTime: v1OtItems.length > 0 || v1SpecItems.some(s => !s.onProg && (s.quoteRequired || s.price > 0)),
    quoteRequired,
    quoteRequiredReason: quoteRequiredItems[0]?.reason || null,
    quoteRequiredItems,
    recurring: {
      serviceCount: wg.qualifyingCount || 0,
      tier: waveGuardTier,
      waveGuardTier,
      discount: wg.discount || 0,
      annualBeforeDiscount: suppressRecurringTotals ? 0 : recurringAnnualBefore,
      grandTotal: suppressRecurringTotals ? 0 : year2Monthly,
      monthlyTotal: suppressRecurringTotals ? 0 : recurringMonthly,
      // EXACT full recurring annual (codex P2 on #2998 round 3): the
      // persistence path's deriveTotalsFromEstimateData prefers
      // recurring.annualTotal and previously fell through to
      // round(year2/12) * 12, which drifts whenever a line's annual isn't
      // divisible by 12 (station rental: $100/yr rides as $8.33/mo →
      // $519.96 persisted vs the $520 the line items promise, and
      // conversion then bills $129.99/application instead of $130).
      annualTotal: suppressRecurringTotals ? 0 : year2,
      annualAfterDiscount: suppressRecurringTotals ? 0 : recurringAnnual,
      savings: roundMoney((summary.waveGuardSavings || 0) - palmFlatCreditAnnual),
      rodentBaitMo: rodentBaitMonthly,
      palmInjectionMo: palmInjectionMonthly,
      palmInjectionAnn: palmInjectionAnnual,
      services,
    },
    oneTime: {
      items: v1OtItems,
      specItems: v1SpecItems
        .filter(isDisplayableSpecItem)
        .map(mapSpecItemForLegacyOneTime),
      total: oneTimeTotal,
      tmInstall,
      // Kept out of items[] by legacy v2 convention, but surfaced
      // explicitly so the customer-facing estimate can render it as
      // its own line with the "waived with annual prepay" note.
      membershipFee,
      otSubtotal: oneTimeTotal - tmInstall,
    },
    totals: {
      year1: suppressRecurringTotals ? 0 : year1,
      year2: suppressRecurringTotals ? 0 : year2,
      year2mo: suppressRecurringTotals ? 0 : year2Monthly,
      manualDiscount: summary.manualDiscount || null,
      serviceSpecificDiscounts: summary.serviceSpecificDiscounts || [],
    },
    manualDiscount: summary.manualDiscount || null,
    serviceSpecificDiscounts: summary.serviceSpecificDiscounts || [],
    // Engine version rides the mapped shape so persistence can stamp
    // estimates.pricing_version with the version that actually priced the
    // estimate. The top-level v1Result.pricingVersion is a hardcoded engine
    // constant ('v4.2' — also the column default, so stamping it alone is a
    // no-op); when a lawn line priced this estimate, the lawn mechanism token
    // (e.g. LAWN_PRICING_V2_DENSE_35_FLOOR) is the version that matters.
    engineVersion: R.lawnMeta?.pricingVersion || v1Result.pricingVersion || null,
    results: R,
    specItems: v1SpecItems,
  };
}

// Does a persisted estimate carry the bermuda-suppression add-on? Checked at
// the SEND and ACCEPT boundaries: a gate-on quote saved before the gate went
// off would otherwise serve its stored v1-shaped rows without ever re-entering
// priceLawnCare, letting a disabled add-on be published/accepted/billed
// (codex #3272 r2). All three persisted carriers are checked — the replayable
// request, the raw engine inputs, and the mapped result metadata (this module
// defines that shape, which is why the detector lives here — several route
// tests jest.mock admin-estimate-persistence with partial factories, so the
// detector must not ride that module).
function estimateDataCarriesBermudaSuppression(estimateDataRaw) {
  let d = estimateDataRaw;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (_) { return false; }
  }
  if (!d || typeof d !== 'object') return false;
  return d.engineRequest?.options?.bermudaSuppression === true
    || d.engineInputs?.services?.lawn?.bermudaSuppression === true
    // The mapped envelope nests the meta at result.results.lawnMeta (the
    // `results: R` wrapper above — codex #3272 r4 caught the flat path
    // checking a level that doesn't exist); the flat variant is kept for
    // callers holding a bare R.
    || !!d.result?.results?.lawnMeta?.bermudaSuppression
    || !!d.result?.lawnMeta?.bermudaSuppression;
}

// Does the estimate's CURRENT stored result still carry the bermuda suppression add-on on
// its lawn line? Narrower than estimateDataCarriesBermudaSuppression (which also reads the
// request options, and an opt-out leaves the request option behind): only the priced result
// counts (the authoritative container, estimate-result-container.js): the mapped
// lawnMeta, a lawn tier's provenance, or the raw engine lawn line. An
// estimate with no lawn line in its result (pest only) never carries it.
// A proposal line (building line item, program or corrective work) carries the add-on only by an
// explicit marker; no authoring path sets one today, so a proposal normally carries none.
function proposalCarriesBermudaSuppression(proposal) {
  const lines = [
    ...(proposal.buildings || []).flatMap((building) => building?.lineItems || []),
    ...(proposal.programs || []), ...(proposal.correctiveWork || []),
  ];
  return lines.some((line) => line?.bermudaSuppression === true);
}

const proposalIsItemized = (proposal) => ['buildings', 'programs', 'correctiveWork']
  .some((key) => Array.isArray(proposal?.[key]) && proposal[key].length > 0);

function estimateResultCarriesBermudaSuppression(estimateDataRaw, { pricingAuthority = null } = {}) {
  let d = estimateDataRaw;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (_) { return false; }
  }
  if (!d || typeof d !== 'object') return false;
  const positive = (value) => Number(value) > 0;
  // An enabled authored proposal is the accepted quote: the evidence comes only from the proposal,
  // and only when one of its lines explicitly carries the suppression add-on. Nothing in
  // result or engineResult (retained engine rows, not the accepted quote) is read.
  // "Authored" is normalizeProposal's own test (estimate-proposal.js): the stored proposal carries
  // itemization (building lines, programs or corrective work). An enabled proposal with none is
  // not an authored quote: the customer was shown the synthesized fallback built from the priced
  // result, so the result below is the evidence.
  if (proposalIsAuthoritative(d) && proposalIsItemized(d.proposal)) return proposalCarriesBermudaSuppression(d.proposal);
  // The current result only: when `result` exists it is authoritative and a stale engineResult
  // left behind by a revision is never read (see estimate-result-container.js).
  // The pick is the audit's own, with the audit's own "prices something" detector (required
  // here, at call time: the audit module is not a load-time dependency of the mapper).
  const current = authoritativeEstimateResult(d, {
    pricingAuthority,
    hasPricedLines: require('../estimate-pricing-audit').hasPricedLines,
  });
  if (current.results?.lawnMeta?.bermudaSuppression || current.lawnMeta?.bermudaSuppression) return true;
  const tiers = Array.isArray(current.results?.lawn) ? current.results.lawn : [];
  if (tiers.some((tier) => positive(tier?.prov?.bermudaSuppressionPerApp))) return true;
  const lines = Array.isArray(current.lineItems) ? current.lineItems : [];
  return lines.some((line) => line && line.service === 'lawn_care' && (
    !!line.bermudaSuppression || positive(line.costs?.annualBermudaRemoval)
    || (Array.isArray(line.tiers) && line.tiers.some((tier) => positive(tier?.bermudaSuppressionPerApp)))));
}


// Does a persisted estimate carry an area add-on treatment (GATE_AREA_ADDONS)?
// Same job as the Bermuda detector above and the same reason: a quote saved
// gate-on serves its stored rows at send / accept / pay / schedule without
// re-entering priceAreaAddOn, so the kill switch must be checked on the stored
// shape. Two kinds of evidence, read differently on purpose:
//   - replayable inputs (fail closed, like estimateDataCarriesBermudaSuppression's
//     request options): engineInputs / engineInput / inputs `.services.areaAddOns`
//     and engineRequest.options (`.services.areaAddOns` or `.areaAddOns`). A
//     recompute or an input-only replay would price the add-on again;
//   - stored rows: the add-on rows of the AUTHORITATIVE container only
//     (storedAreaAddOnRows, estimate-result-container.js; the pick
//     estimateResultCarriesBermudaSuppression uses), so the stale `engineResult`
//     a revision leaves behind never keeps a clean revision gated.
// Any non-empty areaAddOns input counts, even a malformed one: failing closed
// beats reading a shape the engine would reject anyway. `pricingAuthority` is the
// row's `pricing_authority` (a SERVER reprice makes `result` the authority even
// when it prices nothing).
function proposalCarriesAreaAddOn(proposal) {
  const lines = [
    ...(proposal.buildings || []).flatMap((building) => building?.lineItems || []),
    ...(proposal.programs || []), ...(proposal.correctiveWork || []),
  ];
  // `priceUnit: 'application'` is the marker a proposal line built from an add-on row keeps (estimate-proposal normalizeLineItem).
  return lines.some((line) => typeof line?.addOnKey === 'string' || line?.service === 'area_addon' || line?.priceUnit === AREA_ADDON_PRICE_UNIT);
}

function estimateDataCarriesAreaAddOns(estimateDataRaw, { pricingAuthority = null } = {}) {
  let d = estimateDataRaw;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (_) { return false; }
  }
  if (!d || typeof d !== 'object') return false;
  // An enabled authored proposal (itemized: the Bermuda detector's own test above) is the customer's quote. Engine inputs and
  // rows retained from the estimate it was built from are not: only a proposal line that explicitly carries an add-on counts
  // (no authoring path sets one today), so a clean proposal is neither gated nor limit-checked for an add-on it does not sell.
  if (proposalIsAuthoritative(d) && proposalIsItemized(d.proposal)) return proposalCarriesAreaAddOn(d.proposal);
  const listed = (value) => value !== undefined && value !== null
    && !(Array.isArray(value) && value.length === 0);
  const inputShapes = [d.engineInputs, d.engineInput, d.inputs, d.engineRequest?.options];
  if (inputShapes.some((shape) => shape && typeof shape === 'object'
    && (listed(shape.services?.areaAddOns) || (shape === d.engineRequest?.options && listed(shape.areaAddOns))))) {
    return true;
  }
  return storedAreaAddOnRows(d, { pricingAuthority }).length > 0;
}

// Does a persisted estimate carry the mosquito misting system (GATE_MOSQUITO_MISTING)? The engine ignores a misting key
// while the gate is off, so a stored misting quote replayed or served from its rows must be refused at the boundaries (the
// same shared refusal the area add-on uses). Evidence: replayable inputs (services.mosquitoMisting / mosquito_misting) and the
// stored plan / install rows of the authoritative container.
function proposalCarriesMisting(proposal) {
  const lines = [
    ...(proposal.buildings || []).flatMap((building) => building?.lineItems || []),
    ...(proposal.programs || []), ...(proposal.correctiveWork || []),
  ];
  const { mistingProposalIdentity } = require('../../utils/mosquito-misting-system');
  return lines.some((line) => !!mistingProposalIdentity(line));
}
function estimateDataCarriesMosquitoMisting(estimateDataRaw, { pricingAuthority = null } = {}) {
  let d = estimateDataRaw;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (_) { return false; }
  }
  if (!d || typeof d !== 'object') return false;
  if (proposalIsAuthoritative(d) && proposalIsItemized(d.proposal)) return proposalCarriesMisting(d.proposal);
  if (mistingInputSelected(d)) return true;
  return storedMistingRows(d, { pricingAuthority }).length > 0;
}
// The engine's own selection test (utils/mosquito-misting-system#isMistingSelection, imported by the engine too): `true` or a plain
// object selects the system; false, 0, '', null, a list or a string do not.
function mistingInputSelected(d) {
  return [d.engineInputs, d.engineInput, d.inputs, d.engineRequest?.options]
    .some((shape) => shape && typeof shape === 'object'
      && (isMistingSelection(shape.services?.mosquitoMisting) || isMistingSelection(shape.services?.mosquito_misting)));
}
const MOSQUITO_MISTING_GATED_CODE = 'MOSQUITO_MISTING_GATED';
const MOSQUITO_MISTING_GATED_REASON = 'mosquito_misting_disabled';
function estimateMistingGated(estimateDataRaw, options) {
  return estimateDataCarriesMosquitoMisting(estimateDataRaw, options)
    && !require('../../config/feature-gates').mosquitoMistingLive();
}

// Does the stored estimate carry a PRICED misting system? The plan row, the install item, the raw engine line or a selected
// input count; an unpriced quote-required-only row (an oversize layout) does not. When stored rows exist they decide
// (an input left behind beside an all-unpriced result does not count).
function estimateDataCarriesPricedMisting(estimateDataRaw, { pricingAuthority = null } = {}) {
  let d = estimateDataRaw;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (_) { return false; }
  }
  if (!d || typeof d !== 'object') return false;
  if (proposalIsAuthoritative(d) && proposalIsItemized(d.proposal)) {
    const lines = [
      ...(d.proposal.buildings || []).flatMap((building) => building?.lineItems || []),
      ...(d.proposal.programs || []), ...(d.proposal.correctiveWork || []),
    ];
    const { mistingProposalIdentity } = require('../../utils/mosquito-misting-system');
    const numberOf = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    // Priced = carries a billable amount (a line's unitPrice / amount, a program's pricePerApplication), WHATEVER the
    // quoteRequired flag says: the editors keep that flag after staff enters a price, and computeProposalTotals bills the
    // amount regardless (pre-push audit P0), so the amount alone decides.
    return lines.some((line) => !!mistingProposalIdentity(line)
      && (numberOf(line.unitPrice) > 0 || numberOf(line.amount) > 0 || numberOf(line.pricePerApplication) > 0));
  }
  const rows = storedMistingRows(d, { pricingAuthority });
  // A stored row is priced when it is not a manual quote OR it carries an amount anyway (same amount-first rule).
  const numberOf = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const rowPriced = (row) => row.quoteRequired !== true
    || numberOf(row.price) > 0 || numberOf(row.monthly ?? row.mo) > 0 || numberOf(row.annual) > 0
    || numberOf(row.installation && row.installation.price) > 0;
  if (rows.length) return rows.some(rowPriced);
  return mistingInputSelected(d);
}
// ACCEPTANCE of a priced misting estimate is blocked, fail closed, even with the gate ON, until misting PR 2 ships the
// conversion (series seeding cadence, the install on the acceptance invoice, refill billing, catalog rows). View and staff
// send stay allowed; accept / reserve / slots / card intents / manual acceptance / deposit recording are blocked.
const MOSQUITO_MISTING_ACCEPT_PENDING_CODE = 'MOSQUITO_MISTING_ACCEPT_PENDING';
const MOSQUITO_MISTING_ACCEPT_PENDING_REASON = 'mosquito_misting_conversion_pending';
const MOSQUITO_MISTING_ACCEPT_PENDING_STAFF_MESSAGE = 'This estimate includes a mosquito misting system. Online acceptance and scheduling for misting plans are not built yet (misting PR 2); book the design visit and the install by hand.';
function estimateMistingAcceptBlocked(estimateDataRaw, options) {
  if (!estimateDataCarriesPricedMisting(estimateDataRaw, options)) return false;
  return !require('../../config/feature-gates').mosquitoMistingLive()
    || !require('./constants').MOSQUITO_MISTING_CONVERSION_READY;
}

// FAIL CLOSED on the install (misting PR 2a): when the stored quote carries a PRICED misting plan (a priced plan row or raw engine line
// in the authoritative container, or a priced plan line of an authored proposal) but the installation amount cannot be read from
// the same stored data (frozenMistingInstall resolves nothing), acceptance would create the plan and bill no install. It is refused
// instead, so staff re-send the estimate and the install is frozen. An engineInputs-only estimate (no stored rows) is not refused
// here: the accept path replays the engine and carries the install into the accepted data (withSupplementedRecurringServices).
// An unpriced / oversize (quote-required) misting row is not a priced plan.
const MOSQUITO_MISTING_INSTALL_UNRESOLVED_CODE = 'MOSQUITO_MISTING_INSTALL_UNRESOLVED';
const MOSQUITO_MISTING_INSTALL_UNRESOLVED_REASON = 'mosquito_misting_install_unresolved';
const MOSQUITO_MISTING_INSTALL_UNRESOLVED_STAFF_MESSAGE = 'This estimate\'s misting installation amount cannot be read from the stored quote; re-send the estimate so the install is frozen before accepting.';
function estimateMistingInstallUnresolved(estimateDataRaw, options) {
  let d = estimateDataRaw;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (_) { return false; }
  }
  if (!d || typeof d !== 'object') return false;
  if (!estimateDataCarriesPricedMisting(d, options)) return false;
  const { mistingProposalIdentity } = require('../../utils/mosquito-misting-system');
  const numberOf = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  let pricedPlan;
  if (proposalIsAuthoritative(d) && proposalIsItemized(d.proposal)) {
    const lines = [
      ...(d.proposal.buildings || []).flatMap((building) => building?.lineItems || []),
      ...(d.proposal.programs || []), ...(d.proposal.correctiveWork || []),
    ];
    pricedPlan = lines.some((line) => mistingProposalIdentity(line) === 'mosquito_misting'
      && (numberOf(line.unitPrice) > 0 || numberOf(line.amount) > 0 || numberOf(line.pricePerApplication) > 0));
  } else {
    const rows = storedMistingRows(d, { pricingAuthority: options && options.pricingAuthority });
    pricedPlan = rows.some((row) => String(row.service || '').toLowerCase() === 'mosquito_misting' && row.quoteRequired !== true);
  }
  if (!pricedPlan) return false;
  return !require('../estimate-converter').frozenMistingInstall(d, { pricingAuthority: options && options.pricingAuthority });
}

// The persisted-boundary guard for area add-ons, shared by every route and
// service that already guards the Bermuda add-on: true when the stored estimate
// carries an add-on AND GATE_AREA_ADDONS is off (read at call time; unset =
// kill). The caller fails closed with AREA_ADDONS_GATED in the status family
// its Bermuda guard uses at that boundary.
const AREA_ADDONS_GATED_CODE = 'AREA_ADDONS_GATED';
const TURF_PRICING_V2_AREA_ADDON_KEYS = new Set(['fire_ant_yard', 'web_sweep']);
function isTurfV2ProposalAddOn(line) {
  return TURF_PRICING_V2_AREA_ADDON_KEYS.has(line?.addOnKey)
    || (!line?.addOnKey && (line?.service === 'area_addon_fire_ant_yard' || line?.service === 'area_addon_web_sweep'));
}
function areaAddOnsOnlyTurfV2(estimateDataRaw, { pricingAuthority = null } = {}) {
  const d = parseEstimateJson(estimateDataRaw);
  if (!d) return false;
  if (proposalIsAuthoritative(d) && proposalIsItemized(d.proposal)) {
    const lines = [
      ...(d.proposal.buildings || []).flatMap((b) => b?.lineItems || []),
      ...(d.proposal.programs || []), ...(d.proposal.correctiveWork || []),
    ].filter((l) => typeof l?.addOnKey === 'string' || l?.service === 'area_addon' || l?.priceUnit === AREA_ADDON_PRICE_UNIT);
    return lines.length > 0 && lines.every(isTurfV2ProposalAddOn);
  }
  const lists = [d.engineInputs, d.engineInput, d.inputs, d.engineRequest?.options]
    .filter((s) => s && typeof s === 'object')
    .flatMap((s) => [s.services?.areaAddOns, s === d.engineRequest?.options ? s.areaAddOns : undefined])
    .filter((v) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0));
  if (lists.some((v) => !Array.isArray(v) || v.some((e) => !TURF_PRICING_V2_AREA_ADDON_KEYS.has(e?.key)))) return false;
  const rows = storedAreaAddOnRows(d, { pricingAuthority });
  return (lists.length > 0 || rows.length > 0) && rows.every((r) => TURF_PRICING_V2_AREA_ADDON_KEYS.has(r.addOnKey));
}
function estimateAreaAddOnsGated(estimateDataRaw, options) {
  if (!estimateDataCarriesAreaAddOns(estimateDataRaw, options)) return false;
  const gates = require('../../config/feature-gates');
  if (gates.gateEnvValue('GATE_AREA_ADDONS')) return false;
  return !(gates.turfPricingV2Live?.() === true && areaAddOnsOnlyTurfV2(estimateDataRaw, options));
}
// Staff-facing message ("sending", "accepting", "booking from it"...).
function areaAddOnsGatedStaffMessage(action) {
  return `This estimate includes an area add-on treatment, which is currently disabled (GATE_AREA_ADDONS). Re-enable the gate or rebuild the estimate without the add-on before ${action}.`;
}
// The staff-facing refusal for a stored estimate whose gated add-on is switched off: the
// bermudagrass-suppression add-on first, then an area add-on. { code, message } or null; `action`
// completes "...before <action>." ("sending", "accepting", "booking from it").
const NEW_SERVICES_V1_KEYS = new Set(['area_addon_fire_ant_yard', 'tick_control']);
function parseEstimateJson(raw) {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw : null;
  try { const p = JSON.parse(raw); return p && typeof p === 'object' ? p : null; } catch { return null; }
}
function estimateNewServicesV1Gated(estimateDataRaw, options) {
  const gates = require('../../config/feature-gates');
  if (gates.estimatorNewServicesV1Live?.() === true) return false;
  const data = parseEstimateJson(estimateDataRaw);
  if (!data) return false;
  const container = require('../estimate-result-container');
  const proposal = container.proposalIsAuthoritative(data) ? data.proposal : null;
  const buildingLines = (proposal?.buildings || []).flatMap((b) => b?.lineItems || []);
  const proposalRows = proposal
    ? [proposal.lineItems, buildingLines, proposal.programs, proposal.correctiveWork].filter(Array.isArray).flat()
    : [];
  const auth = proposalRows.length > 0 ? null : (container.storedEstimateContainer(data, options) || {});
  const rows = proposalRows.length > 0
    ? proposalRows
    : [auth.oneTime?.items, auth.oneTime?.specItems, auth.specItems, auth.results?.oneTime?.items, auth.results?.oneTime?.specItems, auth.lineItems].filter(Array.isArray).flat();
  const turfV2Live = gates.turfPricingV2Live?.() === true;
  return rows.some((r) => r && r.service !== 'area_addon' && NEW_SERVICES_V1_KEYS.has(r.service)
    && !(turfV2Live && r.service === 'area_addon_fire_ant_yard'));
}

function gatedAddOnStaffRefusal(estimateDataRaw, action, options) {
  if (estimateDataCarriesBermudaSuppression(estimateDataRaw)
    && !require('../../config/feature-gates').gateEnvValue('GATE_BERMUDA_SUPPRESSION')) {
    return {
      code: 'BERMUDA_SUPPRESSION_GATED',
      message: `This estimate includes the bermudagrass-suppression add-on, which is currently disabled (GATE_BERMUDA_SUPPRESSION). Re-enable the gate or rebuild the estimate without the add-on before ${action}.`,
    };
  }
  if (estimateMistingGated(estimateDataRaw, options)) {
    return {
      code: MOSQUITO_MISTING_GATED_CODE,
      reason: MOSQUITO_MISTING_GATED_REASON,
      message: `This estimate includes a mosquito misting system, which is currently disabled (GATE_MOSQUITO_MISTING). Re-enable the gate or rebuild the estimate without it before ${action}.`,
    };
  }
  if (!(options && options.allowAcceptPending) && estimateMistingAcceptBlocked(estimateDataRaw, options)) {
    return {
      code: MOSQUITO_MISTING_ACCEPT_PENDING_CODE,
      reason: MOSQUITO_MISTING_ACCEPT_PENDING_REASON,
      message: MOSQUITO_MISTING_ACCEPT_PENDING_STAFF_MESSAGE,
    };
  }
  if (!(options && options.allowAcceptPending) && estimateMistingInstallUnresolved(estimateDataRaw, options)) {
    return {
      code: MOSQUITO_MISTING_INSTALL_UNRESOLVED_CODE,
      reason: MOSQUITO_MISTING_INSTALL_UNRESOLVED_REASON,
      message: MOSQUITO_MISTING_INSTALL_UNRESOLVED_STAFF_MESSAGE,
    };
  }
  if (estimateNewServicesV1Gated(estimateDataRaw, options)) {
    return {
      code: 'ESTIMATOR_NEW_SERVICES_DISABLED',
      message: `This estimate includes Fire Ant or Tick Control, which is currently disabled (GATE_ESTIMATOR_NEW_SERVICES_V1). Re-enable the gate or rebuild the estimate without it before ${action}.`,
    };
  }
  return estimateAreaAddOnsGated(estimateDataRaw, options)
    ? { code: AREA_ADDONS_GATED_CODE, message: areaAddOnsGatedStaffMessage(action) } : null;
}
// Why a stored estimate is never suggested for annual prepay because of the add-ons it carries
// ('estimate carries a gated add-on' | 'estimate carries an area add-on'), or null.
function annualPrepayBlockingAddOnReason(estimateDataRaw, options) {
  if (estimateDataCarriesBermudaSuppression(estimateDataRaw)
    && !require('../../config/feature-gates').gateEnvValue('GATE_BERMUDA_SUPPRESSION')) return 'estimate carries a gated add-on';
  return estimateDataCarriesAreaAddOns(estimateDataRaw, options) ? 'estimate carries an area add-on' : null;
}
// Customer-facing message (same wording the Bermuda refusal uses).
const AREA_ADDONS_GATED_CUSTOMER_MESSAGE = 'This estimate includes an option that is temporarily unavailable. Please contact our office and we will refresh your quote.';
// The customer-facing refusal for a stored estimate whose gated add-on is switched off:
// { error, code } (the 409 body) or null. The bermudagrass-suppression add-on first, then an area add-on.
function gatedAddOnCustomerRefusal(estimateDataRaw, options) {
  if (estimateDataCarriesBermudaSuppression(estimateDataRaw)
    && !require('../../config/feature-gates').gateEnvValue('GATE_BERMUDA_SUPPRESSION')) {
    return { error: AREA_ADDONS_GATED_CUSTOMER_MESSAGE, code: 'BERMUDA_SUPPRESSION_GATED' };
  }
  if (estimateMistingGated(estimateDataRaw, options)) {
    return { error: AREA_ADDONS_GATED_CUSTOMER_MESSAGE, code: MOSQUITO_MISTING_GATED_CODE, reason: MOSQUITO_MISTING_GATED_REASON };
  }
  if (!(options && options.allowAcceptPending) && estimateMistingAcceptBlocked(estimateDataRaw, options)) {
    return { error: AREA_ADDONS_GATED_CUSTOMER_MESSAGE, code: MOSQUITO_MISTING_ACCEPT_PENDING_CODE, reason: MOSQUITO_MISTING_ACCEPT_PENDING_REASON };
  }
  if (!(options && options.allowAcceptPending) && estimateMistingInstallUnresolved(estimateDataRaw, options)) {
    return { error: AREA_ADDONS_GATED_CUSTOMER_MESSAGE, code: MOSQUITO_MISTING_INSTALL_UNRESOLVED_CODE, reason: MOSQUITO_MISTING_INSTALL_UNRESOLVED_REASON };
  }
  if (estimateNewServicesV1Gated(estimateDataRaw, options)) {
    return { error: AREA_ADDONS_GATED_CUSTOMER_MESSAGE, code: 'ESTIMATOR_NEW_SERVICES_DISABLED' };
  }
  return estimateAreaAddOnsGated(estimateDataRaw, options)
    ? { error: AREA_ADDONS_GATED_CUSTOMER_MESSAGE, code: AREA_ADDONS_GATED_CODE } : null;
}

// Accepted area add-ons are scheduled and invoiced by the one-time accept
// (one appointment carrying the service mix, the one-time total as its price).
// A recurring-mode accept converts the recurring plan only and has no step that
// books a sold one-time add-on, so it is refused instead of taking the plan and
// dropping the add-on (owner ruling 2026-10-08: one application per estimate;
// recurring add-ons are a later PR). Staff-facing text lives in the log line of
// the refusing route; the customer sees the office hand-off.
const AREA_ADDONS_ONE_TIME_ONLY_CODE = 'AREA_ADDONS_ONE_TIME_ACCEPT_ONLY';
const AREA_ADDONS_ONE_TIME_ONLY_CUSTOMER_MESSAGE = 'This estimate includes add-on treatments that our office schedules with you directly. Please contact our office to finish booking.';

module.exports = {
  presentFields,
  mapV1ToLegacyShape,
  RECURRING_SERVICES,
  estimateDataCarriesBermudaSuppression,
  estimateResultCarriesBermudaSuppression,
  estimateDataCarriesAreaAddOns,
  estimateAreaAddOnsGated,
  estimateDataCarriesMosquitoMisting,
  estimateMistingGated,
  estimateMistingAcceptBlocked,
  estimateMistingInstallUnresolved,
  estimateDataCarriesPricedMisting,
  MOSQUITO_MISTING_INSTALL_UNRESOLVED_CODE,
  MOSQUITO_MISTING_INSTALL_UNRESOLVED_REASON,
  MOSQUITO_MISTING_ACCEPT_PENDING_CODE,
  MOSQUITO_MISTING_ACCEPT_PENDING_REASON,
  MOSQUITO_MISTING_GATED_CODE,
  MOSQUITO_MISTING_GATED_REASON,
  areaAddOnsGatedStaffMessage,
  gatedAddOnStaffRefusal,
  gatedAddOnCustomerRefusal,
  annualPrepayBlockingAddOnReason,
  AREA_ADDONS_GATED_CODE,
  AREA_ADDONS_GATED_CUSTOMER_MESSAGE,
  AREA_ADDONS_ONE_TIME_ONLY_CODE,
  AREA_ADDONS_ONE_TIME_ONLY_CUSTOMER_MESSAGE,
  AREA_ADDON_PRICE_UNIT,
  treeShrubLegacyTierRows,
};
