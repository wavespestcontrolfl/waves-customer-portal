const CONFIDENCE_RANK = {
  low: 1,
  medium: 2,
  high: 3,
};

const MIN_AUTOMATION_CONFIDENCE = 'medium';
const DEFAULT_HOME_SQFT = 2000;
const DEFAULT_LOT_SQFT = 8000;
// The website quote's residential home bound (public-quote.js HOME_CAP) and its hold reason. A lead that states a bigger home is
// never priced automatically: pest keeps rising with the footprint above 5,500 sq ft (owner 2026-11-26), and the webhook body is
// unauthenticated, so a typo or a junk post (a home of 1e12 sq ft) would price a premium that overflows estimates.annual_total,
// where the flat top read $128. The draft parks for a hand price instead, as the website quote does.
const LEAD_HOME_SQFT_LIMIT = 20000;
const HOME_SIZE_ABOVE_LIMIT_REASON = 'home_size_above_public_limit';

const { generateEstimate } = require('./pricing-engine');
const { withTrustedCatalogPricing } = require('./pricing-engine/trusted-catalog-pricing');
const { mapV1ToLegacyShape } = require('./pricing-engine/v1-legacy-mapper');
const { lawnChoicesStamp } = require('./lead-lawn-draft-inputs');
const { NEW_TERMITE_BAIT_OFFER, savedTermitePlanFields } = require('./pricing-engine/new-termite-bait-offer');
const {
  unitScopeGuardrailsEnabled,
  hasPrimaryStreetNumber,
  commercialTextSignal,
} = require('./estimator-engine/unit-scope-model');
const {
  cachedLeadMeasurements,
  MEASUREMENTS_SOURCE,
  DEFAULTED_REVIEW,
  FROM_COUNTY_REVIEW,
} = require('./lead-draft-measurements');

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const str = String(value).trim();
    if (str) return str;
  }
  return '';
}

function confidenceMeetsMinimum(confidence, minimum = MIN_AUTOMATION_CONFIDENCE) {
  return (CONFIDENCE_RANK[confidence] || 0) >= (CONFIDENCE_RANK[minimum] || 0);
}

function hasConcreteServiceInterest(serviceInterest) {
  const text = firstNonEmpty(serviceInterest).toLowerCase();
  if (!text) return false;
  if (/\bconsultation\b/.test(text)) return false;
  if (/\bnot\s+sure\b/.test(text)) return false;
  if (/\b(other services?|something else)\b/.test(text)) return false;
  // The email-lead default label ('General inquiry') is a placeholder, not
  // a service — treating it as concrete both let unpriceable form leads
  // through readiness and instantly retired clarify asks at approval.
  if (/\bgeneral (inquiry|question)\b/.test(text)) return false;
  return true;
}

function numberOrNull(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const number = Number(String(value).replace(/,/g, ''));
    if (Number.isFinite(number) && number > 0) return number;
  }
  return null;
}

// Lowercased, alnum-only service text — except punctuation collapses to a
// ' . ' clause marker instead of vanishing, so negation lookback can stop at
// clause boundaries: in "no lawn, pest quarterly" the negation must not
// cross the comma and swallow pest.
function normalizedServiceClauses(serviceInterest) {
  return firstNonEmpty(serviceInterest)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[,;.:!?()/\n\r]+/g, ' . ')
    .replace(/[^a-z0-9.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Negation tokens. The positive idioms "not only …"/"not just …" are NOT
// negations — "not only pest but lawn care" asks for both services.
const NEGATION_WORD = /\b(?:no|not|without|never|skip|except|cancel|dont|don t|do not|doesnt|doesn t|does not)\b(?!\s+(?:only|just|to mention)\b)/g;
// CONTRASTIVE conjunctions end a negation's reach: "no lawn but pest"
// still selects pest. Plain "and" does NOT reset — "no lawn and mosquito"
// is a coordinated negated list, and treating "and" as a reset would quote
// the second service the customer explicitly declined. The cost is that
// "no lawn and pest please" parks for manual review instead of quoting
// pest — the safe failure direction.
const NEGATION_RESET = /\b(?:but|however|plus)\b/;

// True when the pattern matches somewhere in the text WITHOUT a negation
// governing it. A negation governs from its token to the END of its clause
// ("I do not currently have any interest in mosquito service" negates
// mosquito however many words intervene) unless a scope-resetting
// conjunction appears between the negation and the mention. "pest, no lawn"
// selects pest only; "no pest, lawn care" selects lawn only. The safe
// failure direction is over-negation: a dropped service leads to an
// unsupported/manual-review park, never a wrong auto-quote.
function hasUnnegatedMention(text, pattern) {
  for (const clause of text.split(' . ')) {
    const re = new RegExp(pattern.source, 'g');
    let match;
    while ((match = re.exec(clause)) !== null) {
      const before = clause.slice(0, match.index);
      let lastNegationEnd = -1;
      const negRe = new RegExp(NEGATION_WORD.source, 'g');
      let neg;
      while ((neg = negRe.exec(before)) !== null) lastNegationEnd = neg.index + neg[0].length;
      const governed = lastNegationEnd >= 0
        && !NEGATION_RESET.test(before.slice(lastNegationEnd));
      if (!governed) return true;
      if (re.lastIndex === match.index) re.lastIndex += 1;
    }
  }
  return false;
}

function isOneTimeServiceText(text) {
  return /\bone time\b/.test(text) || /\bone[- ]?time\b/.test(text);
}

function isRecurringServiceText(text) {
  return /\b(recurring|ongoing|monthly|bi monthly|bimonthly|quarterly|semiannual|semi annual)\b/.test(text);
}

function pestFrequencyFromText(text) {
  if (/\bmonthly\b/.test(text) && !/\bbi monthly\b|\bbimonthly\b/.test(text)) return 'monthly';
  if (/\bbi monthly\b|\bbimonthly\b/.test(text)) return 'bimonthly';
  if (/\bsemiannual\b|\bsemi annual\b/.test(text)) return 'semiannual';
  return 'quarterly';
}

// "shrubs" after a location word ("mosquito control around shrubs") says where
// another service happens, not that the lead wants plant care.
// A plant-care verb before the preposition ("fertilization on my shrubs") is
// still plant care, so it is matched before the location exclusion applies.
const TREE_SHRUB_INTEREST = /\btree and shrub\b|\b(?:fertiliz\w*|care)\s(?:for|on|of|to)\s(?:the\s|my\s|our\s)?(?:(?:trees?|palms?) and )?(?:shrubs?|ornamentals?)\b|(?<!\b(?:around|near|in|inside|under|by|from|on|behind|beside|along)\s(?:the\s|my\s|our\s)?(?:(?:trees?|palms?) and )?)\b(?:shrubs?|ornamentals?)\b/;

// Interest text that names work automation never prices, so the lead parks
// for manual scoping instead of drafting a partial or wrong quote.
function interestManualScopeReason(text, wants) {
  if (wants(/\baeration\b|\bplugging\b|\blawn plug\b|\bcore plug\b/)) {
    return 'lawn_aeration_plugging_requires_manual_scope';
  }
  // German cockroach infestations require cleanout/initial-roach scoping, never plain general pest pricing.
  if (wants(/\bgerman\s+(?:cock)?roach(?:es)?\b/)) {
    return 'german_roach_requires_manual_scope';
  }
  // Bees and hornets require species-specific removal/relocation scoping rather than paper-wasp defaults.
  if (wants(/\b(?:carpenter\s+bees?|honey\s*bees?|bees?|hornets?)\b/)) {
    return 'stinging_species_requires_manual_scope';
  }
  if (!wants(TREE_SHRUB_INTEREST)) return null;
  // Trimming, pruning and removal OF the plants is arborist work the T&S
  // program does not price. Phrase-level and negation-aware, so "wasp nest
  // removal, plus shrub care" drafts and "no shrub trimming" is not a request.
  const PLANT = '(?:tree|shrub|palm|plant|hedge|ornamental)s?';
  const WORK = '(?:trim\\w*|prun\\w*|remov\\w*|cut\\w*)';
  if (wants(new RegExp(`\\b${PLANT}\\s+${WORK}\\b|\\b${WORK}\\s+(?:\\w+\\s+){0,2}${PLANT}\\b|\\b${PLANT}\\s+(?:\\w+\\s+){0,3}(?:removed|trimmed|pruned|cut)\\b`))) {
    return 'tree_shrub_trimming_or_removal_requires_manual_scope';
  }
  // The only T&S draft is the recurring Standard program. Cadence comes from
  // the clause that names it; a lone cadence clause right after it
  // ("shrub care (one-time)" normalizes to its own clause) belongs to it.
  const clauses = text.split(' . ');
  const plantClauses = clauses
    .map((clause, i) => (TREE_SHRUB_INTEREST.test(clause)
      ? `${clause} ${/^one time( only| treatment| service| visit)?[ .]*$/.test(clauses[i + 1] || '') ? clauses[i + 1] : ''}`
      : null))
    .filter(Boolean);
  if (plantClauses.some(isOneTimeServiceText)) {
    return 'tree_shrub_one_time_requires_manual_scope';
  }
  // Palm injection / nutrition is a separate catalog program; drafting T&S
  // alone would quietly drop it.
  if (wants(/\bpalm (tree )?(injections?|nutrition)\b|\binject\w*/)) {
    return 'palm_injection_requires_manual_scope';
  }
  return null;
}

// Tree & Shrub: the same `treeShrub` service the keyed path
// (public-services-menu tree_shrub_program) and the engine's default tier use.
// Narrow on purpose: palms alone are NOT a trigger. A lead never states a
// palm count, so the line asks the pricer to route a zero-palm result to
// review (palm_count_unverified); the marker below records the defaults.
function addTreeShrubService(wants, services, review) {
  if (!wants(TREE_SHRUB_INTEREST)) return;
  services.treeShrub = { tier: 'standard', palmCountUnverified: true };
  review.push('tree_shrub_defaults_used');
}

const LAWN_FERT_PATTERN = /(?<!\b(?:shrub|shrubs|tree|trees|palm|palms|ornamental|ornamentals)\s)\bfertilization\b(?!\s(?:for|on|of|to)\s(?:the\s|my\s|our\s)?(?:shrubs?|trees?|palms?|ornamentals?)\b)/;
const LAWN_EXPLICIT_SERVICE_PATTERN = new RegExp(`\\blawn\\s+(?:care|service|program|treatment|plan|maintenance|pest)\\b|${LAWN_FERT_PATTERN.source}|\\bweeds?\\b`);
const LAWN_LOCATION_ONLY_PATTERN = /\b(?:in|on|around|throughout)\s+(?:(?:the|my|our|a)\s+)?(?:(?:front|back|side|rear)\s+)?lawn\b/;

// The website's one-time lawn question ("What Does Your Lawn Need?", owner 2026-12-26) names the pick in the interest label:
// Lawn Weed Control, Lawn Fertilization, Lawn Insect Control or Lawn Fungus Control. Text that names none of them has no treatment
// (owner 2026-12-26: "leave the treatment blank on unclear leads"): the draft gets no price and the office picks one.
const LAWN_TREATMENT_NOT_PICKED = 'lawn_treatment_not_picked';
function oneTimeLawnTreatment(text, wants) {
  if (/\bfertilization\b/.test(text)) return 'fertilizer';
  if (wants(/\blawn insects?\b/)) return 'pest';
  if (wants(/\blawn fungus\b/)) return 'fungicide';
  return wants(/\bweeds?\b/) ? 'weed' : null;
}

function applyLawnServiceInterest(services, review, { text, pestWanted, oneTime, recurring, wants }) {
  const wantsExplicitLawn = wants(LAWN_EXPLICIT_SERVICE_PATTERN);
  if (!wantsExplicitLawn && !wants(/\blawn\b/)) return;
  // "One-time treatment for ants in my lawn" names where the pest is, not a
  // separate lawn fertilization/care service.
  if (pestWanted && !wantsExplicitLawn && LAWN_LOCATION_ONLY_PATTERN.test(text)) return;
  if (wants(/\blawn pest\b/)) {
    services.lawnPestControl = {};
    review.push('lawn_pest_control_defaulted');
    return;
  }
  if (oneTime || (!pestWanted && !recurring && wants(/\bweeds?\b/))) {
    const treatmentType = oneTimeLawnTreatment(text, wants);
    services.oneTimeLawn = treatmentType ? { treatmentType } : {};
    return;
  }
  services.lawn = { track: 'st_augustine', tier: 'enhanced' };
}

// Whether the mapped services can be priced as they stand. `hold` names, on the lead's row, what the office has to pick first.
function mappedSupport(services) {
  if (!Object.keys(services).length) return { supported: false, unsupportedReason: 'service_not_mapped_for_automation' };
  if (services.oneTimeLawn && !services.oneTimeLawn.treatmentType) {
    return { supported: false, unsupportedReason: LAWN_TREATMENT_NOT_PICKED, hold: { quoteRequiredReason: LAWN_TREATMENT_NOT_PICKED } };
  }
  return { supported: true, unsupportedReason: null };
}

function mapServiceInterestToEstimateServices(serviceInterest) {
  // "Tree & Shrub Pest Control" is the plant program's own name, not a
  // second request for household pest control.
  const text = normalizedServiceClauses(serviceInterest)
    .replace(/\b(?:(?:tree and )?shrub|ornamental)s? (?:pest )?(?:control|care|program|service)s?\b/g, 'tree and shrub');
  const services = {};
  const review = [];

  if (!text) {
    return { services, supported: false, unsupportedReason: 'missing_service_interest', review };
  }

  const oneTime = isOneTimeServiceText(text);
  const recurring = isRecurringServiceText(text);
  // Service DETECTION is negation-aware ("pest, no lawn" must not select
  // lawn); cadence/modifier words (one time, quarterly, monitoring…) stay
  // plain matches — they qualify a selected service, they don't select one.
  const wants = (pattern) => hasUnnegatedMention(text, pattern);

  const manualScopeReason = interestManualScopeReason(text, wants);
  if (manualScopeReason) {
    return { services, supported: false, unsupportedReason: manualScopeReason, review };
  }

  // "One-time lawn pest control" is one lawn treatment, not a house pest visit beside it.
  const pestWanted = wants(/(?<!\bone time lawn )\bpest\b|\bants?\b|\bcockroach(?:es)?\b|\broach(?:es)?\b/);
  if (pestWanted) {
    if (oneTime) {
      services.oneTimePest = {};
    } else {
      services.pest = { frequency: pestFrequencyFromText(text) };
    }
  }

  applyLawnServiceInterest(services, review, { text, pestWanted, oneTime, recurring, wants });

  if (wants(/\bmosquitoe?s?\b/)) {
    if (oneTime) {
      services.oneTimeMosquito = {};
    } else {
      services.mosquito = { tier: 'monthly12' };
    }
  }

  if (wants(/\btermites?\b/)) {
    if (/\bmonitoring\b|\bprotection\b|\bbait\b/.test(text) || recurring) {
      services.termite = { ...NEW_TERMITE_BAIT_OFFER };
    } else {
      return {
        services,
        supported: false,
        unsupportedReason: 'termite_treatment_requires_manual_scope',
        review,
      };
    }
  }

  addTreeShrubService(wants, services, review);

  if (wants(/\bfleas?\b|\bticks?\b/)) {
    services.flea = {};
    review.push('flea_treatment_defaulted');
  }

  if (wants(/\bwasps?\b|\byellow\s*jackets?\b|\bstinging\b/)) {
    const species = wants(/\byellow\s*jackets?\b/) ? 'YELLOW_JACKET' : 'PAPER_WASP';
    services.stinging = { species, tier: 2, removal: 'NONE' };
    review.push('stinging_insect_defaults_used');
  }

  if (wants(/\bbed bugs?\b|\bbedbugs?\b/)) {
    services.bedBug = {
      method: 'CHEMICAL',
      rooms: 2,
      severity: 'moderate',
      prepStatus: 'ready',
      // Must be a real pricing-engine enum (singleFamily/apartment/hotel/
      // studentHousing) — the old 'residential' failed assertEnum and killed
      // EVERY automated bed-bug lead at generation. Residential web leads
      // default to the base singleFamily multiplier; the review flag below
      // already parks bed-bug drafts for a human pass.
      occupancyType: 'singleFamily',
    };
    review.push('bed_bug_defaults_used');
  }

  if (wants(/\brodents?\b|\brats?\b|\bmouse\b|\bmice\b/)) {
    if (/\bbait\b|\bstation\b/.test(text)) {
      services.rodentBait = {};
    } else {
      return {
        services,
        supported: false,
        unsupportedReason: 'rodent_remediation_requires_manual_scope',
        review,
      };
    }
  }

  // Semiannual isn't a cadence the catalog offers on any recurring line
  // (pest: monthly/bimonthly/quarterly; mosquito: monthly tiers). The engine
  // would silently coerce it — pest to quarterly — and quote a cadence the
  // customer never asked for, so the request parks for manual scoping.
  const recurringSelected = Object.keys(services).some((key) => !/^oneTime/.test(key));
  if (recurringSelected && /\bsemiannual\b|\bsemi annual\b/.test(text)) {
    return {
      services,
      supported: false,
      unsupportedReason: 'semiannual_cadence_requires_manual_scope',
      review,
    };
  }

  return { services, ...mappedSupport(services), review };
}

function explicitFormBool(value) {
  if (value === true) return true;
  if (value === false) return false;
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'yes' || text === 'true') return true;
  if (text === 'no' || text === 'false') return false;
  return null;
}

const VALID_POOL_CAGE_SIZES = new Set(['small', 'medium', 'large', 'oversized']);

function countyCagePayload(countyFeatures) {
  return {
    poolCage: true,
    ...(countyFeatures?.poolCageSize ? { poolCageSize: countyFeatures.poolCageSize } : {}),
    ...(countyFeatures?.poolCageReview === true ? { poolCageReview: true } : {}),
  };
}

function bodyCagePayload(bodySize) {
  const twoSizesOn = require('../config/feature-gates').cageTwoSizesLive?.() === true;
  if (!twoSizesOn) return { poolCage: true, poolCageSize: bodySize };
  if (bodySize === 'oversized') return { poolCage: true, poolCageSize: 'large', poolCageReview: true };
  return {
    poolCage: true,
    poolCageSize: bodySize === 'large' ? 'large' : 'medium',
  };
}

function resolvePoolCageFeature(body, countyFeatures) {
  const explicitCage = explicitFormBool(body.poolCage ?? body.pool_cage);
  const poolCage = explicitCage !== null ? explicitCage : Boolean(countyFeatures?.poolCage);
  if (!poolCage) return { poolCage: false };
  // County-assessed cage area wins for size and large-cage review holds (mirrors
  // public-quote.js): a visitor tapping "Standard/Medium" must never clear a
  // measured large-cage hold.
  if (Number(countyFeatures?.poolCageSqft) > 0 && countyFeatures?.poolCageSize) {
    return countyCagePayload(countyFeatures);
  }
  const rawBodySize = firstNonEmpty(body.poolCageSize, body.pool_cage_size).toLowerCase();
  if (VALID_POOL_CAGE_SIZES.has(rawBodySize)) return bodyCagePayload(rawBodySize);
  return countyCagePayload(countyFeatures);
}

function filterPestPhotoFacts(body, photoFacts) {
  if (!photoFacts || typeof photoFacts !== 'object') return null;
  const out = { ...photoFacts };
  if (firstNonEmpty(body.shrubDensity, body.shrubs)) delete out.shrubs;
  if (firstNonEmpty(body.landscapeComplexity, body.complexity)) delete out.complexity;
  if (explicitFormBool(body.nearWater ?? body.near_water) !== null) delete out.nearWater;
  return Object.keys(out).length ? out : null;
}

function resolveLeadFeatures(body, county) {
  const cf = county?.features || null;
  const cage = resolvePoolCageFeature(body, cf);
  const explicitPool = explicitFormBool(body.pool);
  const explicitWater = explicitFormBool(body.nearWater ?? body.near_water);
  return {
    pool: explicitPool !== null ? explicitPool : Boolean(cf?.pool || cage.poolCage),
    ...cage,
    ...(cf?.attachedGarage === true ? { attachedGarage: true } : {}),
    shrubs: firstNonEmpty(body.shrubDensity, body.shrubs, cf?.shrubs).toLowerCase() || undefined,
    trees: firstNonEmpty(body.treeDensity, body.trees).toLowerCase() || undefined,
    complexity: firstNonEmpty(body.landscapeComplexity, body.complexity, cf?.complexity).toLowerCase() || undefined,
    nearWater: explicitWater !== null ? explicitWater : Boolean(cf?.nearWater),
  };
}

function isVerifiedZeroTurf(county) {
  const turf = county?.turf;
  return Boolean(turf && (turf.turfKnownZero === true || Number(turf.estimatedTurfSf) === 0));
}

function countyTurfEngineFields(county) {
  const turf = county?.turf;
  if (!turf) return {};
  if (isVerifiedZeroTurf(county)) {
    return {
      lawnSqFt: 0,
      estimatedTurfSf: 0,
      turfSource: turf.turfSource || null,
      turfCappedToParcel: false,
    };
  }
  if (!(Number(turf.estimatedTurfSf) > 0)) return {};
  return {
    estimatedTurfSf: Number(turf.estimatedTurfSf),
    turfSource: turf.turfSource || null,
    turfCappedToParcel: turf.turfCappedToParcel === true,
  };
}

function resolvedSummaryFeatures(countyFeatures, resolvedFeatures) {
  if (!countyFeatures && !resolvedFeatures?.poolCage) return null;
  const out = { ...(countyFeatures || {}) };
  if (resolvedFeatures?.poolCage === false) {
    delete out.poolCage;
    delete out.poolCageSize;
    delete out.poolCageSqft;
    delete out.poolCageReview;
  } else if (resolvedFeatures?.poolCage === true) {
    out.poolCage = true;
    if (resolvedFeatures.poolCageSize) out.poolCageSize = resolvedFeatures.poolCageSize;
    if (resolvedFeatures.poolCageReview === true) out.poolCageReview = true;
    else delete out.poolCageReview;
  }
  if (resolvedFeatures?.pool === false) delete out.pool;
  return Object.keys(out).length ? out : null;
}

function countyMeasurementsSummary(county, resolvedFeatures = null) {
  const features = resolvedSummaryFeatures(county.features, resolvedFeatures);
  return {
    source: MEASUREMENTS_SOURCE,
    homeSqFt: county.homeSqFt,
    lotSqFt: county.lotSqFt,
    ...(county.stories ? { stories: county.stories } : {}),
    ...(county.propertyType ? { propertyType: county.propertyType } : {}),
    ...(features ? { features } : {}),
    ...(isVerifiedZeroTurf(county)
      ? { estimatedTurfSf: 0, turfSource: county.turf?.turfSource || null }
      : county.turf?.estimatedTurfSf > 0
        ? { estimatedTurfSf: county.turf.estimatedTurfSf, turfSource: county.turf.turfSource || null }
        : {}),
  };
}

function buildLeadEngineInput({ intake = {}, customer = {}, body = {}, services = {}, measurements = null } = {}) {
  // customers.property_sqft is TREATED LAWN AREA by schema contract (initial_schema 20260401000001), never the home size, so it is
  // not read here: a 2,000 sq ft house with 20,000 sq ft of lawn was priced as a 20,000 sq ft building. Pest keeps rising with the
  // footprint above 5,500 sq ft (owner 2026-11-26), so that wrong size is no longer hidden by a flat top.
  const statedHomeSqFt = numberOrNull(
    body.homeSqFt,
    body.home_sqft,
    body.squareFootage,
    body.square_footage,
    customer.home_sqft
  );
  const statedLotSqFt = numberOrNull(
    body.lotSqFt,
    body.lot_sqft,
    body.lotSize,
    body.lot_size,
    customer.lot_sqft
  );
  // County-assessed sizes (lead-draft-measurements.js) stand in only for a
  // lead that gave neither figure: a stated figure is never replaced by a
  // county one or mixed with one.
  const county = !statedHomeSqFt && !statedLotSqFt && measurements?.homeSqFt && measurements?.lotSqFt
    ? measurements
    : null;
  // A stated home above the residential bound parks the draft (see LEAD_HOME_SQFT_LIMIT). The size kept for staff is bounded at ten
  // times the limit, as on the website quote, so the provisional figure stays a number a column can hold.
  const homeSizeAboveLimit = !!statedHomeSqFt && statedHomeSqFt > LEAD_HOME_SQFT_LIMIT;
  const homeSqFt = (homeSizeAboveLimit ? Math.min(statedHomeSqFt, LEAD_HOME_SQFT_LIMIT * 10) : statedHomeSqFt) || county?.homeSqFt || null;
  const lotSqFt = statedLotSqFt || county?.lotSqFt || null;
  // The story count: the lead's or the customer row's own, else the county record's own count when that record gave the home size
  // (a county count is never mixed with a stated size). A count is a number or a numeric string from 1 to 3 (1.5 is a split
  // level); 12, true, [2] or text is no count. Pest prices on the footprint (living area over the stories). Above the 5,500 sq ft
  // table that sets the price, so a big home with no known count is not priced as one floor: storiesSource 'default' puts the
  // engine's own stories_estimated review on the line and the draft waits for a person (the phone price tool asks the caller).
  // Only a draft that prices a footprint pest line (recurring or one-time pest) takes the mark. Termite bait reads the same source
  // for a staff note, and this module parks a draft on any line note, so a bait-only draft is left as it was.
  const { statedStoryCount } = require('./voice-agent/story-count');
  const stories = [body.stories, customer.stories, county?.stories].map(statedStoryCount).find((count) => count !== null) || null;
  const storiesUnknownAboveTable = !stories && !!(services.pest || services.oneTimePest)
    && (homeSqFt || 0) > Number(require('./pricing-engine/constants').PEST.aboveTableStartSqFt);
  const review = [];
  if (!homeSqFt || !lotSqFt) review.push(DEFAULTED_REVIEW);
  if (homeSizeAboveLimit) review.push(HOME_SIZE_ABOVE_LIMIT_REASON);
  // A review reason like any other: the auto-send lane parks the draft
  // until LEAD_ESTIMATE_AUTO_SEND_ALLOWED_REVIEW_REASONS names it.
  if (county) review.push(FROM_COUNTY_REVIEW);
  // Verified zero turf on a lawn request (recurring, one-time, or lawn pest)
  // must park for staff review: the engine treats lawnSqFt=0 as its smallest
  // bracket rather than "no lawn to treat".
  if (isVerifiedZeroTurf(measurements) && (services.lawn || services.oneTimeLawn || services.lawnPestControl)) {
    review.push('zero_turf_verified');
  }
  // Gate ON: an unresolved type stays literal 'unknown' — the pricing
  // engine's own normalizer prices it at the neutral default AND stamps
  // propertyTypeWasDefaulted/invalid_property_type warnings, so the default
  // is observable instead of masquerading as a classified single-family
  // (owner ruling 2026-08-11). A SUPPLIED type gets the same vocabulary
  // check as the engine path (codex r2 P1): 'Condo'/'Apartment'/arbitrary
  // strings are truthy but the pest normalizer silently defaults them —
  // without the marker such a draft stayed 'generated' with no review
  // reason at default single-family pricing.
  const resolvedPropertyType = body.propertyType || body.property_type || customer.property_type || measurements?.propertyType || null;
  if (unitScopeGuardrailsEnabled()) {
    if (!resolvedPropertyType) {
      review.push('property_type_unresolved');
    } else {
      try {
        const { normalizePestPropertyType } = require('./pricing-engine/service-pricing');
        if (normalizePestPropertyType(resolvedPropertyType).propertyTypeWasDefaulted) {
          review.push('property_type_unresolved');
        }
      } catch { /* fail-open: normalizer unavailable keeps today's behavior */ }
    }
  }
  const pestPhotoFacts = filterPestPhotoFacts(body, measurements?.pestPhotoFacts);

  return {
    input: {
      homeSqFt: homeSqFt || DEFAULT_HOME_SQFT,
      lotSqFt: lotSqFt || DEFAULT_LOT_SQFT,
      // Assert lot provenance: true only when a REAL lot was supplied, false when
      // we fell back to DEFAULT_LOT_SQFT. Commercial mosquito reads this and stays
      // a manual quote rather than auto-pricing off the synthetic 8,000 default
      // (harmless for residential, which ignores it).
      lotSizeMeasured: !!lotSqFt,
      // The lead webhook has no server-side property lookup: homeSqFt and
      // stories arrive on an unauthenticated body, so the Tree & Shrub
      // open-parcel bed basis has NO trusted footprint here. The pricer
      // parks a lot-inferred T&S line under
      // open_parcel_basis_unconfirmed_footprint instead of auto-sending a
      // bed shrunk by an inflated homeSqFt (Codex #6398 security r15; same
      // contract as the public quote).
      treeShrubFootprintTrusted: false,
      stories: stories || 1,
      ...(storiesUnknownAboveTable ? { storiesSource: 'default' } : {}),
      ...countyTurfEngineFields(measurements),
      propertyType: resolvedPropertyType || (unitScopeGuardrailsEnabled() ? 'unknown' : 'Single Family'),
      category: body.category || null,
      isCommercial: false,
      features: resolveLeadFeatures(body, measurements),
      ...(pestPhotoFacts ? { pestPhotoFacts } : {}),
      firstFloor: { ...measurements }.firstFloor,
      services,
      leadSource: 'lead_webhook',
      address: leadDraftAddress({ intake, customer }),
    },
    review,
    homeSizeAboveLimit,
    // 'lead': the form or the customer row gave a size; 'county_assessed':
    // both from the county record; 'default': neither, so both defaults.
    sizeSource: county ? MEASUREMENTS_SOURCE : (statedHomeSqFt || statedLotSqFt ? 'lead' : 'default'),
  };
}

function leadDraftAddress({ intake = {}, customer = {} } = {}) {
  return intake.fullAddress || customer.address || customer.address_line1 || null;
}

function rodentEligibilityFreeze(item = {}) {
  if (String(item?.service || '').toLowerCase() !== 'rodent_bait') return {};
  // EXPLICIT posture booleans for new-model rows (codex #3591 r45 local
  // P0): the default qualifying/discountable posture must survive the
  // mirror too, or the replay signal reads null and a later flag flip
  // re-prices the sent quote. Legacy rows keep the negative-only stamps.
  const newModel = item.perApplicationBilled === true || Number(item.stations) > 0 || item.pricingBasis === 'RODENT_BAIT_BRACKET';
  const nonQualifying = item.tierQualifier === false || item.countsTowardWaveGuardTier === false;
  const pctExcluded = item.excludeFromPctDiscount === true || item.discountable === false || item.waveGuardDiscountEligible === false;
  if (newModel) {
    return {
      tierQualifier: !nonQualifying,
      countsTowardWaveGuardTier: !nonQualifying,
      excludeFromPctDiscount: pctExcluded,
      waveGuardDiscountEligible: !pctExcluded,
      ...(pctExcluded ? { discountable: false, discountEligible: false } : {}),
    };
  }
  return {
    ...(nonQualifying ? { tierQualifier: false, countsTowardWaveGuardTier: false } : {}),
    ...(item.excludeFromPctDiscount === true || item.discountable === false
      ? { excludeFromPctDiscount: true, discountable: false, waveGuardDiscountEligible: false, discountEligible: false }
      : {}),
  };
}

function compactLineItem(item = {}) {
  const isRodentTrapping = String(item?.service || '').toLowerCase() === 'rodent_trapping';
  return {
    service: item.service,
    name: item.name || item.label || item.displayName,
    // Which price rules priced this line (the 2026-11-26 fixes): the saved-estimate reader replays under them.
    ...(typeof item.legacyPricingRules === 'boolean' ? { legacyPricingRules: item.legacyPricingRules } : {}),
    ...(typeof item.legacyTwoStoryRoof === 'boolean' ? { legacyTwoStoryRoof: item.legacyTwoStoryRoof } : {}),
    ...(typeof item.legacyWdoFlat === 'boolean' ? { legacyWdoFlat: item.legacyWdoFlat } : {}),
    ...(typeof item.legacyOneTimePestBuffer === 'boolean' ? { legacyOneTimePestBuffer: item.legacyOneTimePestBuffer } : {}),
    ...(typeof item.legacyPestAboveTable === 'boolean' ? { legacyPestAboveTable: item.legacyPestAboveTable } : {}),
    ...(typeof item.legacyWholeHomeSizing === 'boolean' ? { legacyWholeHomeSizing: item.legacyWholeHomeSizing } : {}),
    ...(typeof item.legacyLawnOneLane === 'boolean' ? { legacyLawnOneLane: item.legacyLawnOneLane } : {}),
    ...(typeof item.legacySpecialty1126 === 'boolean' ? { legacySpecialty1126: item.legacySpecialty1126 } : {}),
    ...require('./estimate-floor-signal-replay').pickBooleanRuleStamps(item, ['legacyTermiteBaitPercentDiscount', 'legacyLawnMinRaiseList', 'legacyBahiaLawnPrice', 'legacyMosquitoWaterFlat', 'legacyMosquitoPlanPrices', 'legacySealSpotPrice', 'legacyBirdBoxPrices', ...require('./pricing-engine/one-time-minimum').STAMPS, 'legacyBedBugSubcontractFloor', 'legacyBedBugPrices1228', 'pestLargeHomeBrackets', 'oneTimePestMemberPerkUnclamped', 'memberFreeTier1Wasp', 'legacyMemberFreeTier1Wasp']),
    annual: item.annualAfterDiscount ?? item.annual ?? null,
    monthly: item.monthlyAfterDiscount ?? item.monthly ?? null,
    price: item.priceAfterDiscount ?? item.price ?? null,
    total: item.totalAfterDiscount ?? item.total ?? null,
    // Gross + cost provenance for the send-time pricing audit (codex
    // pre-push P1, mirroring the quote-wizard projection): the engine's
    // own *BeforeDiscount fields are the true gross, manualFinal* are the
    // customer-paid net witnesses, and costs/installation/bedArea are the
    // audit's only cost authority for commercial/hybrid/T&S rows.
    annualBeforeDiscount: item.annualBeforeDiscount ?? item.annual ?? null,
    monthlyBeforeDiscount: item.monthlyBeforeDiscount ?? item.monthly ?? null,
    priceBeforeDiscount: item.priceBeforeDiscount ?? item.price ?? null,
    totalBeforeDiscount: item.totalBeforeDiscount ?? item.total ?? null,
    manualFinalAnnual: item.manualFinalAnnual ?? null,
    manualFinalOneTime: item.manualFinalOneTime ?? null,
    recurringCustomerDiscountRate: item.recurringCustomerDiscountRate ?? null,
    costs: item.costs ?? null,
    installation: item.installation ?? null,
    bedArea: item.bedArea ?? null,
    initialFee: item.initialFee ?? null,
    perApp: item.perApp ?? null,
    // Cadence + COGS inputs for the send-time pricing audit (codex
    // pre-push P1, same contract as the quote-wizard mirror): without the
    // numeric count a seasonal mosquito draft audits at the 12-visit
    // default, and without program/addOns its station/dunk COGS is lost.
    visitsPerYear: item.visitsPerYear ?? null,
    visits: item.visits ?? null,
    // Sold-scope flags the estimate's one-time copy pack reads (flea
    // retreat terms + yard scope) — GH codex #3845 r1 P2.
    warrantyType: item.warrantyType ?? null,
    guaranteeWindowDaysAfterFollowUp: item.guaranteeWindowDaysAfterFollowUp ?? null,
    maxIncludedRetreats: item.maxIncludedRetreats ?? null,
    exteriorStatus: item.exteriorStatus ?? null,
    // The flea size rule this row was quoted under: the replay (estimate-flea-size-replay) treats a flea row without it as quoted before 2026-11-26.
    ...(item.fleaSizeBasis ? { fleaSizeBasis: item.fleaSizeBasis, footprintUsed: item.footprintUsed ?? null, footprintSource: item.footprintSource ?? null, ...(item.fleaPostedHomeSqFt ? { fleaPostedHomeSqFt: item.fleaPostedHomeSqFt } : {}) } : {}),
    perVisit: item.perVisit ?? null,
    appsPerYear: item.appsPerYear ?? null,
    tier: item.tier ?? null,
    program: item.program ?? item.selectedProgram ?? item.tier ?? null,
    addOns: item.addOns ?? null,
    frequency: item.frequency ?? item.visitsPerYear ?? null,
    // Recurring foam carries an operator-chosen cadence + tier labor duration;
    // keep them so accept/render/booking present the sold cadence and reserve a
    // long-enough slot instead of defaulting to quarterly / the generic window.
    cadence: item.cadence ?? null,
    estimatedDurationMinutes: item.estimatedDurationMinutes ?? null,
    // Curve stamp for the version-aware pest floors: the public preference/
    // accept reconstruction treats an unstamped line as legacy v1, which
    // would clamp a v2 automated draft's opt-outs at the lower v1 floor
    // (codex #2966 r6 P1 — same contract as the quote-wizard mirror).
    pricingVersion: item.pricingVersion ?? undefined,
    ...pestAgeAdjField(item),
    // Rodent bait new-model provenance (codex #3591 r9 P0): the saved-
    // estimate replay treats a rodent row WITHOUT these as a pre-realignment
    // legacy plan (pinned monthly, no tier count, no %). Every compact
    // persisted shape must carry them — same contract as the quote-wizard
    // mirror (public-quote.js) and the wizard draft mirror (estimate-public).
    perApplicationBilled: item.perApplicationBilled === true ? true : undefined,
    stations: Number(item.stations) > 0 ? Number(item.stations) : undefined,
    pricingBasis: item.pricingBasis ?? undefined,
    ...savedTermitePlanFields(item),
    ...savedLawnSizeFields(item),
    // A generated lead draft is persisted directly and its engine input is
    // nested under automation, so the public replay path cannot reconstruct
    // trapping scope from that input. Keep the finite allowance on the saved
    // trapping row itself; older rows without these fields intentionally retain
    // the legacy open-ended copy. Scope these fields to trapping so every other
    // one-time row keeps its existing wire shape.
    ...(isRodentTrapping ? {
      includedFollowUps: item.includedFollowUps,
      includedCallbacks: item.includedCallbacks,
      unlimitedCallbacks: item.unlimitedCallbacks,
      additionalCheckPrice: item.additionalCheckPrice,
    } : {}),
    // The rodent row's LIVE eligibility posture at generation (codex #3591
    // r23 P1): a draft generated with tier_qualifier off / the % exclusion
    // on must keep reading that way when viewed or accepted later, never be
    // reinterpreted under whatever policy is live then.
    ...rodentEligibilityFreeze(item),
    quoteRequired: item.quoteRequired || item.requiresManualReview || item.requiresMeasurement || false,
    reason: item.reason || item.manualReviewReason || item.manualReviewReasons?.[0] || null,
  };
}

// The lawn size this line was priced on: accepting the quote fills it in for a customer who has none (lawn-size-sync).
function savedLawnSizeFields({ service, lawnSqFt, turfBasis, turfEstimated }) {
  return service === 'lawn_care' && turfBasis ? { lawnSqFt, turfBasis, turfEstimated } : {};
}

// The lawn minimum this quote was priced under. Without it a later read takes the quote as older than the minimum.
function lawnMinimumMetadataStamp({ lawnMinimumPerVisitAfterDiscount: minimum }) {
  return Number.isFinite(minimum) ? { lawnMinimumPerVisitAfterDiscount: minimum } : {};
}

function year1PrepayMetadataStamp(meta) {
  return meta && meta.year1PrepayNoPercent === true ? { year1PrepayNoPercent: true } : {};
}

function lineRequiresReview(line = {}) {
  return !!(
    line.quoteRequired ||
    line.requiresManualReview ||
    line.requiresMeasurement ||
    (Array.isArray(line.manualReviewReasons) && line.manualReviewReasons.length)
  );
}

// Keyed lead (C2): the draft is priced from the canonical service_key →
// engine request, never from the label — a label-derived mapping priced
// mosquito_seasonal as monthly, lawn_care_monthly as the 9-visit tier and
// flea_tick as the two-visit package (GH codex #3585). A selectable key with
// no instant request is quote-on-request: no automated draft. The static map
// is not the eligibility authority: `instant` is the LIVE catalog verdict
// (publicSelectableService — cadence drift, termite rental gate) captured
// at intake, and it fails closed — a keyed lead without a verified instant
// verdict is quote-on-request, exactly like /api/public/quote/calculate.
function mapServiceKeyToEstimateServices(serviceKey, { instant = null } = {}) {
  const { quoteServicesForKey } = require('./public-services-menu');
  const services = instant === true ? quoteServicesForKey(serviceKey) : null;
  if (!services) return { services: {}, supported: false, unsupportedReason: 'quote_on_request', review: [] };
  return { services, supported: true, unsupportedReason: null, review: [] };
}

function resolveQuoteRequiredReason({ homeSizeAboveLimit, zeroTurfLawn, manualQuoteLines, typeUnresolved, fieldVerifyRequired, parkingFieldVerifyFlags }) {
  if (homeSizeAboveLimit) return HOME_SIZE_ABOVE_LIMIT_REASON;
  if (zeroTurfLawn) return 'zero_turf_verified';
  const lineReason = manualQuoteLines[0]?.reason || manualQuoteLines[0]?.manualReviewReasons?.[0];
  if (lineReason) return lineReason;
  if (typeUnresolved) return 'property_type_unresolved';
  if (fieldVerifyRequired) return parkingFieldVerifyFlags[0];
  return null;
}

function pestFloorMetadataStamps(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const floorPerVisit = Number(meta.pestProgramFloorPerVisit);
  return {
    ...(typeof meta.pestProgramFloorArmed === 'boolean' ? { pestProgramFloorArmed: meta.pestProgramFloorArmed } : {}),
    ...(Number.isFinite(floorPerVisit) && floorPerVisit > 0 ? { pestProgramFloorPerVisit: floorPerVisit } : {}),
  };
}

function provisionalTotalsForEstimate(estimate) {
  const s = (estimate && estimate.summary) || {};
  return {
    monthly: Number(s.recurringMonthlyAfterDiscount || 0),
    annual: Number(s.recurringAnnualAfterDiscount || 0),
    // installationTotal: the station setup on a termite bait quote, upfront money the engine reports on its own.
    oneTimeTotal: Number(s.oneTimeTotal || 0) + Number(s.specialtyTotal || 0) + Number(s.installationTotal || 0),
  };
}

function pestAgeAdjField(item) {
  return Number.isFinite(Number(item?.pestAgeAdj)) ? { pestAgeAdj: Number(item.pestAgeAdj) } : {};
}

function compactLeadPricingCoreFlags(estimate) {
  return {
    legacyPricingRules: estimate.pricingMetadata.legacyPricingRules,
    ...(typeof estimate.pricingMetadata.legacyTwoStoryRoof === 'boolean' ? { legacyTwoStoryRoof: estimate.pricingMetadata.legacyTwoStoryRoof } : {}),
    ...(typeof estimate.pricingMetadata.legacyWdoFlat === 'boolean' ? { legacyWdoFlat: estimate.pricingMetadata.legacyWdoFlat } : {}),
    ...(typeof estimate.pricingMetadata.legacyOneTimePestBuffer === 'boolean' ? { legacyOneTimePestBuffer: estimate.pricingMetadata.legacyOneTimePestBuffer } : {}),
    ...(typeof estimate.pricingMetadata.legacyPestAboveTable === 'boolean' ? { legacyPestAboveTable: estimate.pricingMetadata.legacyPestAboveTable } : {}),
  };
}

function compactLeadPricingExtraFlags(estimate) {
  return {
    ...(typeof estimate.pricingMetadata.legacyWholeHomeSizing === 'boolean' ? { legacyWholeHomeSizing: estimate.pricingMetadata.legacyWholeHomeSizing } : {}),
    ...(typeof estimate.pricingMetadata.legacyLawnOneLane === 'boolean' ? { legacyLawnOneLane: estimate.pricingMetadata.legacyLawnOneLane } : {}),
    ...(typeof estimate.pricingMetadata.legacySpecialty1126 === 'boolean' ? { legacySpecialty1126: estimate.pricingMetadata.legacySpecialty1126 } : {}),
    ...require('./estimate-floor-signal-replay').pickBooleanRuleStamps(estimate.pricingMetadata, [
      'legacyTermiteBaitPercentDiscount', 'legacyLawnMinRaiseList', 'legacyBahiaLawnPrice', 'legacyMosquitoWaterFlat', 'legacyMosquitoPlanPrices', 'legacySealSpotPrice', 'legacyBirdBoxPrices', ...require('./pricing-engine/one-time-minimum').STAMPS,
      'legacyBedBugSubcontractFloor', 'legacyBedBugPrices1228', 'memberFreeTier1Wasp', 'legacyMemberFreeTier1Wasp',
    ]),
  };
}

function compactLeadPricingMetadata(estimate) {
  if (typeof estimate?.pricingMetadata?.legacyPricingRules !== 'boolean') return {};
  return {
    pricingMetadata: {
      ...compactLeadPricingCoreFlags(estimate),
      ...compactLeadPricingExtraFlags(estimate),
      ...pestFloorMetadataStamps(estimate.pricingMetadata),
      ...year1PrepayMetadataStamp(estimate.pricingMetadata),
      ...lawnMinimumMetadataStamp(estimate.pricingMetadata),
    },
  };
}

function buildLeadEstimateDataBody({
  services: draftServices,
  estimate: draftEstimate,
  monthly: draftMonthly,
  annual: draftAnnual,
  oneTimeTotal: draftOneTime,
  quoteRequired: draftQuoteRequired,
  quoteRequiredReason,
  manualQuoteLines: draftManualLines,
}) {
  return {
    services: draftServices,
    monthly: draftMonthly,
    annual: draftAnnual,
    oneTimeTotal: draftOneTime,
    isOneTimeOnly: !draftMonthly && !draftAnnual && draftOneTime > 0,
    quoteRequired: draftQuoteRequired,
    quoteRequiredReason,
    manualQuoteLines: draftManualLines.map(compactLineItem),
    engineResult: {
      summary: draftEstimate?.summary || {},
      ...compactLeadPricingMetadata(draftEstimate),
      lineItems: (draftEstimate?.lineItems || []).map(compactLineItem),
      waveGuard: draftEstimate?.waveGuard || null,
    },
  };
}

// Every visit count we sell shows on the customer's page (owner 2026-12-30: "all application should show").
// Website quarterly pest alone keeps its saved request (#10233). Every other priced plan made only of these
// services saves the same `result` a staff quote does, which the page already reads into its choices. The page always
// opens on quarterly pest, so a request priced on another pest count keeps the one count it was priced on. Lawn
// alone reads its choices from the request (lead-lawn-draft-inputs.js); beside another service they are stamped.
const VISIT_CHOICE_SERVICES = new Set(['pest_control', 'lawn_care', 'tree_shrub', 'mosquito', 'termite_bait']);

function visitChoiceFields(args) {
  const engineInputs = soloResidentialPestLadderInputs(args);
  if (engineInputs) return { engineInputs };
  const { engineInput, estimate, parked } = args;
  const lines = estimate.lineItems;
  if (parked || engineInput.input.isCommercial === true || engineInput.input.unitBandPricing) return {};
  if (!lines.every((line) => VISIT_CHOICE_SERVICES.has(line.service)) || (lines.length === 1 && ['termite_bait', 'lawn_care'].includes(lines[0].service))) return {};
  const pest = lines.find((line) => line.service === 'pest_control');
  if (pest && Number(pest.visitsPerYear) !== 4) return {};
  const { catalogPricing: _catalogPricing, ...input } = engineInput.input;
  const result = mapV1ToLegacyShape(estimate);
  return {
    engineInputs: pest
      ? { ...input, services: { ...input.services, pest: { ...input.services.pest, version: pest.pricingVersion } } }
      : input,
    result,
    ...(lines.some((line) => line.service === 'lawn_care')
      ? { lawnChoices: lawnChoicesStamp(result, lines.map(compactLineItem), provisionalTotalsForEstimate(estimate)) } : {}),
  };
}

function soloPestLineForLadder(estimate) {
  const items = Array.isArray(estimate?.lineItems) ? estimate.lineItems : [];
  if (items.length !== 1) return null;
  const line = items[0];
  if (!line || line.service !== 'pest_control') return null;
  if (line.quoteRequired === true || line.requiresManualReview === true) return null;
  if (Number(line.visitsPerYear) !== 4 || !(Number(line.perApp) > 0) || !(Number(line.annual) > 0)) return null;
  return (line.pricingVersion === 'v2' || line.pricingVersion === 'v1') ? line : null;
}

function soloQuarterlyPestSpec(mappedServices) {
  if (!mappedServices || typeof mappedServices !== 'object' || Array.isArray(mappedServices)) return null;
  const keys = Object.keys(mappedServices);
  if (keys.length !== 1 || keys[0] !== 'pest') return null;
  const pestSpec = mappedServices.pest;
  if (!pestSpec || typeof pestSpec !== 'object') return null;
  const freq = String(pestSpec.frequency || '').trim().toLowerCase();
  return (!freq || freq === 'quarterly') ? pestSpec : null;
}

function soloResidentialPestLadderInputs({ engineInput, mappedServices, estimate, parked, quoteRequired, leadSource }) {
  if (leadSource !== 'lead_webhook' || parked || quoteRequired) return null;
  const input = engineInput && engineInput.input;
  if (!input || input.isCommercial === true || input.unitBandPricing) return null;
  const pestSpec = soloQuarterlyPestSpec(mappedServices);
  if (!pestSpec) return null;
  const pestLine = soloPestLineForLadder(estimate);
  if (!pestLine) return null;
  return {
    ...input,
    services: {
      pest: {
        ...pestSpec,
        frequency: 'quarterly',
        version: pestLine.pricingVersion,
      },
    },
  };
}

// `measurements`: county-assessed { homeSqFt, lotSqFt } or null, read by the
// caller (the webhook reads the cache before its phone lock; the background
// lookup passes its own; lead-draft-measurements.js). Left undefined, the
// build reads the lookup cache itself (free; null while
// GATE_LEAD_DRAFT_PROPERTY_LOOKUP is off).
async function buildAutomatedLeadDraftEstimate({ intake = {}, customer = {}, body = {}, readiness = {}, measurements, leadSource = 'lead_webhook' } = {}) {
  const serviceInterest = firstNonEmpty(readiness.serviceInterest, intake.serviceInterest, customer.service_interest);
  const serviceKey = readiness.serviceKey || null;
  // A key that was submitted but never verified (catalog read failed, or not
  // publicly selectable) parks instead of degrading to label inference: the
  // whole point of the key is that the label alone can name the wrong product.
  const mapped = readiness.serviceKeyUnverified
    ? { services: {}, supported: false, unsupportedReason: 'quote_on_request', review: ['Submitted service key could not be verified against the catalog'] }
    : serviceKey
      ? mapServiceKeyToEstimateServices(serviceKey, { instant: readiness.serviceKeyInstant })
      : mapServiceInterestToEstimateServices(serviceInterest);
  const automation = {
    status: 'not_generated',
    generated: false,
    source: 'lead_webhook_automation',
    readiness,
    serviceInterest: serviceInterest || null,
    services: mapped.services,
    review: [...(mapped.review || [])],
    unsupportedReason: mapped.unsupportedReason, ...mapped.hold,
  };

  if (!readiness.ready) {
    automation.status = 'blocked';
    return { automation, estimateData: { automation: { leadEstimateAutomation: readiness, draftEstimateAutomation: automation } } };
  }

  if (!mapped.supported) {
    automation.status = 'manual_review_required';
    return { automation, estimateData: { automation: { leadEstimateAutomation: readiness, draftEstimateAutomation: automation } } };
  }

  const county = measurements !== undefined
    ? measurements
    : await cachedLeadMeasurements(leadDraftAddress({ intake, customer }));
  const engineInput = buildLeadEngineInput({ intake, customer, body, services: mapped.services, measurements: county });
  automation.review.push(...engineInput.review);
  automation.sizeSource = engineInput.sizeSource;
  // The intake record (readiness) flagged the missing size before the
  // county answered; on a county-sized draft that flag names the county
  // size instead, so staff never read "default size" on a real one.
  let gateRecord = readiness;
  if (engineInput.sizeSource === MEASUREMENTS_SOURCE) {
    automation.measurements = countyMeasurementsSummary(county, engineInput.input.features);
    gateRecord = {
      ...readiness,
      review: [...new Set((readiness.review || []).map((reason) => (reason === DEFAULTED_REVIEW ? FROM_COUNTY_REVIEW : reason)))],
    };
    automation.readiness = gateRecord;
  }
  // Persist the reproducible business inputs only. catalogPricing remains a
  // transient server-owned overlay and is frozen into the generated line's
  // pricing witnesses below, never into a replayable client-visible input.
  automation.engineInput = engineInput.input;

  try {
    // This draft is a pricing authority of its own: it is saved immediately,
    // and its engine input lives below automation.draftEstimateAutomation rather
    // than on the public replay path. Read catalog pricing at this boundary so
    // another process's admin edit cannot leave a newly saved trapping draft on
    // this process's 60-second singleton value.
    const trustedInput = await withTrustedCatalogPricing(engineInput.input);
    const estimate = generateEstimate(trustedInput);
    const manualQuoteLines = (estimate?.lineItems || []).filter(lineRequiresReview);
    // A stated home above the residential bound or a lawn request on verified
    // zero turf is a hand price: saved totals stay zero and never auto-send.
    const zeroTurfLawn = automation.review.includes('zero_turf_verified');
    const quoteRequired = manualQuoteLines.length > 0 || engineInput.homeSizeAboveLimit || zeroTurfLawn;
    const { monthly, annual, oneTimeTotal } = provisionalTotalsForEstimate(quoteRequired ? null : estimate);

    // Gate ON: an unresolved/defaulted property type PARKS the draft
    // (manual_review_required, never auto-sendable 'generated') — the
    // review marker alone changed nothing about the status, so a draft
    // priced on the silent single-family default could still auto-send
    // (codex r2 P1). Totals stay visible as provisional amounts; only the
    // status/generated flags park.
    const typeUnresolved = unitScopeGuardrailsEnabled()
      && automation.review.includes('property_type_unresolved');
    // Estimate-level field-verify flags park the draft too: turf-priced line
    // items other than lawn carry no review marker on the lot-fallback path,
    // so a guessed turf price could auto-send unreviewed (estimator-engine
    // audit 2026-08-30). Parking keys on the flags that MEAN verify-before-
    // customer-ready — TURF_CAPPED_TO_PARCEL is an informational provenance
    // clamp on an otherwise-trusted vision measurement and does not park
    // (codex P1: a blanket length check parked MEDIUM-graded turf).
    const fieldVerifyFlags = Array.isArray(estimate?.fieldVerify) ? estimate.fieldVerify : [];
    const parkingFieldVerifyFlags = fieldVerifyFlags.filter((flag) => flag !== 'TURF_CAPPED_TO_PARCEL');
    const fieldVerifyRequired = parkingFieldVerifyFlags.length > 0;
    const parked = quoteRequired || typeUnresolved || fieldVerifyRequired;
    automation.status = parked ? 'manual_review_required' : 'generated';
    automation.generated = !parked;
    automation.quoteRequired = quoteRequired;
    automation.fieldVerify = fieldVerifyFlags;
    // The zeroed monthly/annual contract stands for quoteRequired drafts
    // (nothing customer-facing may show a number), but the reviewer still
    // wants the engine's calculated figures — stamp them as explicitly
    // provisional so a parked lawn draft doesn't lose its $/mo to the
    // review queue (codex P2).
    if (parked) automation.provisionalTotals = provisionalTotalsForEstimate(estimate);
    // The size bound and verified zero-turf hold name the hold first: a line's own review reason on that draft is the lesser fact.
    automation.quoteRequiredReason = resolveQuoteRequiredReason({
      homeSizeAboveLimit: engineInput.homeSizeAboveLimit,
      zeroTurfLawn,
      manualQuoteLines,
      typeUnresolved,
      fieldVerifyRequired,
      parkingFieldVerifyFlags,
    });

    const buildEstimateDataBody = (args) => buildLeadEstimateDataBody({
      ...args,
      quoteRequiredReason: automation.quoteRequiredReason,
    });
    const standaloneResult = {
      automation,
      monthly,
      annual,
      oneTimeTotal,
      quoteRequired,
      showOneTimeOption: false,
      estimateData: {
        ...buildEstimateDataBody({
          services: mapped.services,
          estimate,
          monthly,
          annual,
          oneTimeTotal,
          quoteRequired,
          manualQuoteLines,
        }),
        ...visitChoiceFields({ engineInput, mappedServices: mapped.services, estimate, parked, quoteRequired, leadSource }),
        automation: {
          leadEstimateAutomation: gateRecord,
          draftEstimateAutomation: automation,
        },
      },
    };
    return require('./lead-onetime-pest-option').maybeUpgradeLeadOneTimePestDraft(standaloneResult, {
      leadSource,
      mapped,
      readiness: gateRecord,
      gateRecord,
      serviceInterest,
      intake,
      customer,
      body,
      engineInput,
      estimate,
      parked,
      quoteRequired,
      automation,
      helpers: {
        normalizedServiceClauses,
        hasUnnegatedMention,
        structuredCommercialSignal,
        lineRequiresReview,
        soloResidentialPestLadderInputs,
        buildEstimateDataBody,
      },
    });
  } catch (error) {
    automation.status = 'generation_failed';
    automation.error = error.message;
    return {
      automation,
      estimateData: {
        automation: {
          leadEstimateAutomation: gateRecord,
          draftEstimateAutomation: automation,
        },
      },
    };
  }
}

function normalizeAddressPieces({ intake = {}, customer = {} } = {}) {
  const normalizedAddress = intake.normalizedAddress || {};
  const line1 = firstNonEmpty(
    normalizedAddress.line1,
    intake.address,
    customer.address_line1,
    customer.address
  );
  const fullAddress = firstNonEmpty(
    normalizedAddress.fullAddress,
    intake.fullAddress,
    line1
  );
  const city = firstNonEmpty(normalizedAddress.city, customer.city);
  const state = firstNonEmpty(normalizedAddress.state, customer.state);
  const zip = firstNonEmpty(normalizedAddress.zip, customer.zip);
  return { line1, fullAddress, city, state, zip };
}

// STRUCTURED commercial signals on the submission itself — a form can say
// so outright (isCommercial / category / commercial subtype) while its
// service label and prose stay generic, and buildLeadEngineInput hardcodes
// isCommercial:false, so the draft stayed generated and auto-sendable at
// residential pricing (codex r44 P1).
// The repo's accepted truthy vocabulary for form booleans — 'true'/'1'/'on'
// arrive as often as 'yes', and missing them let such a submission continue
// through residential automation (codex r45 P1).
const TRUTHY_FORM_VALUES = new Set(['true', 'yes', '1', 'on', 'y', 'commercial']);

function structuredCommercialSignal(source = {}) {
  if (source.isCommercial === true) return true;
  if (TRUTHY_FORM_VALUES.has(String(source.isCommercial ?? '').trim().toLowerCase())) return true;
  if (TRUTHY_FORM_VALUES.has(String(source.is_commercial ?? '').trim().toLowerCase())) return true;
  if (String(source.category || '').trim().toUpperCase() === 'COMMERCIAL') return true;
  const subtype = String(source.commercialSubtype || source.commercial_subtype || '').trim().toLowerCase();
  return !!subtype && subtype !== 'none' && subtype !== 'null';
}

function evaluateLeadEstimateAutomationReadiness({
  intake = {},
  customer = {},
  body = {},
  phone,
  serviceInterest,
  minimumConfidence = MIN_AUTOMATION_CONFIDENCE,
} = {}) {
  const address = normalizeAddressPieces({ intake, customer });
  const resolvedPhone = firstNonEmpty(phone, intake.rawPhone, customer.phone);
  const resolvedServiceInterest = firstNonEmpty(serviceInterest, intake.serviceInterest, customer.service_interest);
  const missing = [];
  const review = [];

  if (!resolvedPhone) missing.push('phone');
  if (!address.line1 || !/\d/.test(address.line1)) missing.push('street_address');
  if (!hasConcreteServiceInterest(resolvedServiceInterest)) missing.push('specific_service');
  if (unitScopeGuardrailsEnabled()) {
    // Any-digit passes ordinal street NAMES ("62nd Avenue East, Unit 7" —
    // the shape that silently produced no lookup and a wrong-category
    // draft on a live lead). A quotable address needs a PRIMARY street
    // number; without one the automation blocks instead of pricing a
    // property it can't ground (owner ruling 2026-08-11). Reported as
    // 'street_address' — the clarify-ask allowlist (ASKABLE_MISSING in
    // estimate-clarify-asks.js) only asks for that vocabulary, and the
    // right recovery IS an address ask; a bespoke 'street_number' item
    // blocked pricing but never asked (codex r2 P1). The review marker
    // keeps the failure segmentable.
    if (address.line1 && /\d/.test(address.line1) && !hasPrimaryStreetNumber(address.line1)) {
      missing.push('street_address');
      review.push('street_number_missing');
    }
    // A residential-intake lead whose own words describe a commercial
    // premises ("brand-new industrial building… office and warehouse") is a
    // category conflict: reclassifying + scoping the suite is operator
    // work, never an auto-priced residential draft. An EXPLICIT commercial
    // service selection ("Commercial Pest Control") is the same conflict
    // stated outright — checked independently of the premises-phrase regex,
    // which deliberately doesn't match bare service labels (codex r2 P1).
    const prose = [intake.message, intake.notes, resolvedServiceInterest]
      .filter(Boolean).join(' ');
    if (commercialTextSignal(prose)
      || /\bcommercial\b/i.test(resolvedServiceInterest || '')
      // A form that states it outright — checked on the raw body AND the
      // intake, since callers pass one or the other (codex r44 P1).
      || structuredCommercialSignal(body)
      || structuredCommercialSignal(intake)) {
      missing.push('commercial_category_conflict');
      review.push('commercial_signal_on_residential_intake');
    }
  }

  if (!address.city && !address.zip) review.push('city_or_zip_missing');
  if (!firstNonEmpty(intake.email, customer.email)) review.push('email_missing_sms_only');
  // The home size only: the customer row's property_sqft is treated lawn area (see buildLeadEngineInput), not a home measurement.
  // A size the form itself states (the raw body) is deliberately NOT read here, as on main: the intake record never carried one, so
  // this reason is already on every lead whose records hold no home size, and a draft that carries it is never auto-sent. Reading
  // the body here would make a draft priced on a form-typed size eligible for the automatic send: a send-policy change, not part
  // of a price change.
  if (!numberOrNull(customer.home_sqft, intake.homeSqFt, intake.squareFootage)) {
    review.push('property_measurements_defaulted');
  }

  let confidence = 'high';
  if (review.length > 0) confidence = 'medium';
  if (missing.length > 0) confidence = 'low';

  const ready = missing.length === 0 && confidenceMeetsMinimum(confidence, minimumConfidence);
  const status = ready ? 'ready' : 'blocked';

  return {
    status,
    ready,
    confidence,
    minimumConfidence,
    missing,
    review,
    serviceInterest: resolvedServiceInterest || null,
    address: {
      line1: address.line1 || null,
      city: address.city || null,
      state: address.state || null,
      zip: address.zip || null,
    },
  };
}

function automationNote(readiness) {
  if (!readiness || typeof readiness !== 'object') return 'Automation gate: unavailable.';
  const bits = [
    `Automation gate: ${readiness.status}`,
    `confidence=${readiness.confidence}`,
    `minimum=${readiness.minimumConfidence}`,
  ];
  if (readiness.missing?.length) bits.push(`missing=${readiness.missing.join(',')}`);
  if (readiness.review?.length) bits.push(`review=${readiness.review.join(',')}`);
  return `${bits.join(' | ')}.`;
}

module.exports = {
  MIN_AUTOMATION_CONFIDENCE,
  buildAutomatedLeadDraftEstimate,
  confidenceMeetsMinimum,
  evaluateLeadEstimateAutomationReadiness,
  automationNote,
  hasConcreteServiceInterest,
  mapServiceInterestToEstimateServices,
  LAWN_TREATMENT_NOT_PICKED,
  mapServiceKeyToEstimateServices,
  compactLineItem,
};
