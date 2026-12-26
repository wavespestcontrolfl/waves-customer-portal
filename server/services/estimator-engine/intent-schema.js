/**
 * Estimator Engine — intent schema (v1).
 *
 * The composer LLM's ONLY output is an "estimate intent": which catalog
 * services the caller asked for, expressed as pricing-engine inputs, plus
 * verbatim evidence quotes and constraint flags. The schema deliberately has
 * NO price fields — every dollar figure comes from the deterministic pricing
 * engine downstream. A composer response that fails this schema is retried
 * once with the validation errors, then the call falls to the red lane
 * (notification only, no draft).
 */

const Ajv = require('ajv');

// Engine service keys the composer may select, with the option enums the
// pricing engine actually reads (see pricing-engine/estimate-engine.js).
// Keys NOT listed here (wdo, exclusion, rodentTrapping, foam, plugging,
// topDressing, dethatching, sanitation…) are deliberately excluded from
// autonomous drafting — they are manual-scope or transaction-driven services;
// the composer must `skip` with a reason instead of guessing.
const SERVICE_OPTION_SCHEMAS = {
  pest: {
    type: 'object',
    properties: {
      // The pest pricer's cadence normalizer recognizes exactly these three
      // — a schema-valid but engine-unknown cadence (e.g. semiannual) would
      // silently price at quarterly. Unsupported cadences skip instead.
      frequency: { enum: ['monthly', 'bimonthly', 'quarterly'] },
      roachType: { enum: ['none', 'german', 'american'] },
    },
    additionalProperties: false,
  },
  oneTimePest: { type: 'object', additionalProperties: false, properties: {} },
  germanRoach: {
    type: 'object',
    properties: {
      // The cleanout pricer's tier keys. 'severe' exists as a pricer alias
      // (collapses to heavy) but stays out of the enum — one canonical word
      // per tier keeps the composer's choice auditable against the call.
      severity: { enum: ['light', 'moderate', 'heavy'] },
    },
    // priceGermanRoach silently DEFAULTS a missing/invalid severity to the
    // light (cheapest) tier — an intent without severity would green-lane a
    // guessed underquote instead of skipping. Required forces the composer
    // to establish infestation severity on the call or skip with a reason
    // (same contract as stinging/bedBug).
    required: ['severity'],
    additionalProperties: false,
  },
  lawn: {
    type: 'object',
    properties: {
      // 'paspalum' has NO pricing table — the pricer coerces it to the
      // St. Augustine table. It stays in the enum so the caller's actual
      // grass is recorded; classifyLane yellow-flags any track the pricer
      // priced as a different one, so the coercion can never green-lane.
      track: { enum: ['st_augustine', 'bahia', 'zoysia', 'bermuda', 'paspalum'] },
      // basic/4x and standard/6x are retired for new sales (2026-08-04,
      // 2026-09-24): the pricer would silently price them as enhanced, so a
      // draft naming one fails validation instead of riding on prompt text.
      tier: { enum: ['enhanced', 'premium'] },
    },
    additionalProperties: false,
  },
  oneTimeLawn: {
    type: 'object',
    properties: {
      treatmentType: { enum: ['fertilizer', 'weed', 'fungicide'] },
      // Same vocab as lawn. Without these a one-time-only intent (no lawn
      // key to fall back to) silently priced the St. Augustine table at the
      // enhanced tier regardless of what grass the caller described.
      // Optional like lawn's — absent still defaults, but a stated grass
      // now carries. paspalum coercion note on lawn.track applies here too.
      track: { enum: ['st_augustine', 'bahia', 'zoysia', 'bermuda', 'paspalum'] },
      // One-time pricing anchors on the internal 6x rate whatever tier is
      // named, so the retired recurring tiers stay harmless here.
      tier: { enum: ['basic', 'standard', 'enhanced', 'premium'] },
    },
    // Without one the pricer picks weeds: the call must say which, or the composer skips (owner 2026-12-26), as with mosquito's tier.
    required: ['treatmentType'],
    additionalProperties: false,
  },
  lawnPestControl: { type: 'object', additionalProperties: false, properties: {} },
  treeShrub: {
    type: 'object',
    properties: {
      // Caller-stated count only. treeCount drives the pricer's labor
      // minutes, per-tree material term, AND its ≥15-tree manual-review
      // gate — blocking it here made every engine treeShrub draft price
      // zero trees and skip that gate. Absent count → the pricer's
      // treeCountSource marks the line for review (draft-builder).
      // v4.7: treeCount is NON-palm trees; stated palms go to palmCount
      // (routine palm-care reserve). One plant must never land in both.
      treeCount: { type: 'integer', minimum: 1, maximum: 200 },
      // Caller-stated palms on the property — feeds the recurring
      // program's routine palm-care reserve (NOT palm_injection's
      // treated-palm count). Never guessed.
      palmCount: { type: 'integer', minimum: 1, maximum: 200 },
    },
    additionalProperties: false,
  },
  mosquito: {
    type: 'object',
    properties: { tier: { enum: ['seasonal9', 'monthly12'] } },
    // An unset tier silently priced the pricer's default program — a
    // program CHOICE (9-visit seasonal vs 12-visit monthly) the call must
    // establish or the composer must skip, same contract as germanRoach
    // severity.
    required: ['tier'],
    additionalProperties: false,
  },
  oneTimeMosquito: { type: 'object', additionalProperties: false, properties: {} },
  termite: {
    type: 'object',
    properties: {
      // Trelona-only menu (owner 2026-07-28); 'advance' is replay-only.
      system: { enum: ['trelona'] },
      monitoringTier: { enum: ['basic'] },
    },
    additionalProperties: false,
  },
  flea: {
    type: 'object',
    properties: {
      // priceFlea's only offer is the two-visit elimination package (owner
      // ruling 2026-09-03 — the single-visit knockdown is retired; the
      // composer prompt says omit offerKey). The retired value stays in the
      // enum ONLY so replayed/historical v2 output still validates
      // (extraction schema changes are additive-only — AGENTS.md); priceFlea
      // prices such a request as the package and routes it to review.
      offerKey: { enum: ['flea_knockdown_single', 'flea_elimination_two_visit'] },
      // fleaComplexity is the key the engine reads off services.flea
      // (estimate-engine's flea block); normalizeFleaComplexity silently
      // defaults anything else to 'light' (cheapest) — same
      // guessed-underquote trap as germanRoach severity, so infestation
      // complexity is REQUIRED: establish it or skip.
      fleaComplexity: { enum: ['light', 'moderate', 'heavy'] },
      // Yard/exterior treatment selection — absent silently priced
      // interior-only even when the caller described an outdoor source.
      fleaExterior: { type: 'boolean' },
    },
    required: ['fleaComplexity'],
    additionalProperties: false,
  },
  bedBug: {
    type: 'object',
    properties: {
      // CHEMICAL only. HEAT additionally requires equipment
      // (INHOUSE|SUBCONTRACT) + heatScope — an operational decision the
      // caller can't supply, and without them priceBedBugTreatment throws,
      // so a schema-valid HEAT intent could never price. Heat requests
      // skip with a reason instead (manual-scope, like termite treatment).
      method: { enum: ['CHEMICAL'] },
      rooms: { type: 'integer', minimum: 1, maximum: 12 },
      severity: { enum: ['light', 'moderate', 'heavy', 'severe'] },
      // Exactly priceBedBugTreatment's vocab — schema-valid values outside
      // it would throw during pricing.
      prepStatus: { enum: ['ready', 'partial', 'poor', 'refused'] },
      occupancyType: { enum: ['singleFamily', 'apartment', 'hotel', 'studentHousing'] },
    },
    // priceBedBugTreatment THROWS without any of these — a partial intent
    // (e.g. method only) validated fine but red-laned every eligible call
    // at pricing time. Required forces the composer to establish them on
    // the call or skip with a reason.
    required: ['method', 'rooms', 'severity', 'prepStatus', 'occupancyType'],
    additionalProperties: false,
  },
  rodentBait: { type: 'object', additionalProperties: false, properties: {} },
  stinging: {
    type: 'object',
    properties: {
      species: { enum: ['PAPER_WASP', 'YELLOW_JACKET', 'HORNET', 'HONEY_BEE'] },
      tier: { type: 'integer', minimum: 1, maximum: 3 },
      // priceStingingInsect's removal add-on vocab — a generic 'NEST' fell
      // through with removalPrice = 0 (silent underquote). RELOCATE (live
      // bee relocation) is deliberately absent: relocation is specialist,
      // out-of-scope work per the skip rules — pricing it here contradicted
      // that policy.
      removal: { enum: ['NONE', 'SMALL', 'LARGE', 'HONEYCOMB'] },
    },
    // The stinging pricer silently DEFAULTS a missing species/tier/removal
    // (paper wasp, tier 2, no removal) — an incomplete intent green-laned a
    // guessed price instead of skipping. Required forces the composer to
    // state what the call established or skip with a reason.
    required: ['species', 'tier', 'removal'],
    additionalProperties: false,
  },
  palm: {
    type: 'object',
    properties: {
      // 'nutrition' ONLY: it is the one palm treatment that prices from a
      // caller-stated count alone (fixed per-palm rate). insecticide/combo
      // are DBH/size-tiered and fungal/lethalBronzing/treeAge are
      // quote-based — facts a phone call can't establish, so those requests
      // skip with a reason (same pattern as bedBug HEAT).
      treatmentType: { enum: ['nutrition'] },
      // Caller-stated only, never guessed (treeShrub.treeCount precedent).
      // pricePalmInjection THROWS without a count — required here so an
      // incomplete intent fails validation instead of red-laning at
      // pricing time.
      palmCount: { type: 'integer', minimum: 1, maximum: 200 },
    },
    required: ['treatmentType', 'palmCount'],
    additionalProperties: false,
  },
};

const ALLOWED_SERVICE_KEYS = Object.keys(SERVICE_OPTION_SCHEMAS);

const COMMERCIAL_RISK_TYPE_VALUES = [
  'office_low', 'retail_standard', 'hoa_common_area', 'warehouse_distribution',
  'restaurant_food', 'healthcare_childcare', 'hotel_resort', 'multifamily',
];

const INTENT_SCHEMA = {
  type: 'object',
  properties: {
    decision: { enum: ['draft', 'skip'] },
    skip_reason: { type: ['string', 'null'] },
    // Machine-readable skip class (GATE_ESTIMATOR_SCOPE_GUARDS prompt
    // addendum): lets the red lane distinguish "ask the customer to
    // clarify" skips from "there is nothing to clarify" skips (out-of-scope
    // work, non-quotes, existing-job coordination). Optional — the ungated
    // prompt never emits it.
    skip_category: {
      enum: ['out_of_scope', 'not_a_quote', 'existing_job', 'ambiguous', 'needs_human_scoping', null],
    },
    customer_name: { type: ['string', 'null'] },
    customer_phone: { type: ['string', 'null'] },
    customer_email: { type: ['string', 'null'] },
    address: { type: ['string', 'null'] },
    category: { enum: ['RESIDENTIAL', 'COMMERCIAL'] },
    is_commercial: { type: 'boolean' },
    commercial_risk_type: { enum: [...COMMERCIAL_RISK_TYPE_VALUES, null] },
    commercial_subtype: { type: ['string', 'null'] },
    services: {
      type: 'object',
      properties: SERVICE_OPTION_SCHEMAS,
      additionalProperties: false,
      minProperties: 0,
    },
    service_interest_label: { type: ['string', 'null'] },
    evidence: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        properties: {
          decision: { type: 'string' },
          // An empty/trivial quote would satisfy the coverage count while
          // giving the operator nothing to verify.
          quote: { type: 'string', minLength: 12 },
          speaker: { enum: ['caller', 'agent'] },
        },
        required: ['decision', 'quote'],
        additionalProperties: false,
      },
    },
    constraint_flags: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        properties: {
          flag: { type: 'string' },
          note: { type: 'string' },
          quote: { type: ['string', 'null'] },
        },
        required: ['flag', 'note'],
        additionalProperties: false,
      },
    },
    uncertainties: { type: 'array', maxItems: 10, items: { type: 'string' } },
    confidence: { enum: ['high', 'medium', 'low'] },
    // Caller-stated bedroom count of the dwelling UNIT (studio = 0) —
    // GATE_UNIT_BAND_PRICING prompt addendum. The bedroom-band pricer's
    // basis on the SMS-thread path (no call extraction there) and how a
    // clarify reply "it's a 2 bedroom" reaches pricing. Optional; the
    // ungated prompt never emits it. Never inferred from sqft or rent.
    unit_bedroom_count: { type: ['integer', 'null'], minimum: 0, maximum: 20 },
  },
  required: ['decision', 'category', 'is_commercial', 'services', 'evidence', 'confidence'],
  additionalProperties: false,
  // A draft with no supporting quotes defeats the operator-verification
  // design (the notes' evidence section is the 10-second review path) — a
  // schema-valid `evidence: []` draft must fail and trigger the repair retry.
  // category and is_commercial must also AGREE: pricing branches on
  // is_commercial while persistence/downstream flows read category, so a
  // contradictory pair would store a commercial price as residential.
  allOf: [
    {
      if: { properties: { decision: { const: 'draft' } } },
      then: { properties: { evidence: { type: 'array', minItems: 1 } } },
    },
    {
      if: { properties: { is_commercial: { const: true } } },
      then: { properties: { category: { const: 'COMMERCIAL' } } },
      else: { properties: { category: { const: 'RESIDENTIAL' } } },
    },
  ],
};

const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
const validateIntentFn = ajv.compile(INTENT_SCHEMA);

// Returns { valid, errors } — errors formatted for the repair-retry prompt.
function validateIntent(intent) {
  const valid = validateIntentFn(intent);
  return {
    valid,
    errors: valid ? [] : (validateIntentFn.errors || []).map(
      (e) => `${e.instancePath || '(root)'} ${e.message}`,
    ),
  };
}

module.exports = {
  INTENT_SCHEMA,
  ALLOWED_SERVICE_KEYS,
  SERVICE_OPTION_SCHEMAS,
  COMMERCIAL_RISK_TYPE_VALUES,
  validateIntent,
};
