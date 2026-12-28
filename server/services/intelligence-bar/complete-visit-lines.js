/**
 * Intelligence Bar — which visits complete_visit takes, and what each kind asks for
 * server/services/intelligence-bar/complete-visit-lines.js
 *
 * complete-visit-tools.js owns the card, the bill and the completion. A line says which visits are its own, what its Complete
 * sheet asks for, and what that sheet adds to the /complete body. Pest is the first (owner 2026-12-24). Tree & shrub and the
 * lawn re-service (owner "Yes, build the glasses plan in that order" 2026-12-28) are dark behind GATE_IB_COMPLETE_TREE_LAWN;
 * off, they are refused as any other kind of visit. Each reads the visit through its own sheet's context, so it takes no
 * visit that sheet would not.
 */
const db = require('../../models/db');

const METHOD_WORDS = {
  spot_treatment: 'spot treatment', perimeter_spray: 'perimeter spray', bait_placement: 'bait placement', granular_broadcast: 'granular broadcast',
  broadcast_spray: 'broadcast spray', foliar_spray: 'foliar spray', soil_drench: 'soil drench',
};
// The pest sheet's own areas (fast-complete-voice-fill.js PEST_SHEET_*; the unit test holds them equal).
const AREAS = ['Inside', 'Outside', 'Garage'];

const PEST = {
  serviceLine: 'pest',
  keys: new Set(['pest_general_monthly', 'pest_general_bimonthly', 'pest_general_quarterly', 'pest_general_semiannual', 'pest_re_service']),
  methods: ['spot_treatment', 'perimeter_spray', 'bait_placement', 'granular_broadcast'],
  areas: AREAS,
  read: (id) => require('../pest-recap').buildRecapContext(id),
  needsSqft: () => false,
  refuses: () => null,
  body: ({ reservice }) => ({ includePayLink: !reservice, requestReview: true }),
};

// What pest's context reads and the short sheets' contexts leave to /complete.
async function shortSheetContext(id, build) {
  const [ctx, existingRecord, away] = await Promise.all([
    build(id),
    db('service_records').where({ scheduled_service_id: id }).first('id'),
    require('../away-watch').visitInAwayWatchWindow(db, id),
  ]);
  // An Away Watch visit needs photos.
  return { ...ctx, existingRecord, eligible: ctx.eligible === true && !away };
}

const feet = (sqft) => Number(sqft).toLocaleString('en-US');
const savedSize = (what, sqft, estimated) => (sqft > 0 ? ` (the ${estimated ? 'estimated' : 'saved'} ${what} is ${feet(sqft)})` : '');

const TREE_SHRUB = {
  serviceLine: 'tree_shrub',
  keys: new Set(['tree_shrub_quarterly', 'tree_shrub_6week', 'tree_shrub_program']),
  methods: ['foliar_spray', 'soil_drench', 'granular_broadcast'],
  areas: [],
  read: (id) => shortSheetContext(id, require('../tree-shrub-fast-context').buildTreeShrubFastContext),
  // The 13-0-13 bed feed has a county cap per square foot (FastCompleteTreeShrubSheet.jsx needsBedArea).
  needsSqft: (product) => /\b13-0-13\b/.test(product.name),
  sizeHint: (ctx) => savedSize('bed size', ctx.bedSqft, ctx.bedSqftEstimated),
  // An injection is dosed per tree, and NutriRoot has questions of its own.
  refuses: (product) => (product.tsFlags?.injection || product.tsFlags?.nutriRoot ? `${product.name} needs more than an amount.` : null),
  body: ({ products, ctx }) => ({
    structuredFindings: { type: 'tree_shrub', values: rotationChecked(products, ctx) },
    includePayLink: true, requestReview: true, reviewTiming: 'auto',
  }),
};

// "Yes" only when the app could check the rotation itself, as the sheet answers it; else unanswered, never claimed.
const GROUP_FIELDS = ['irac_group', 'frac_group', 'hrac_group', 'hrac_group_secondary', 'moa_group'];
function rotationChecked(products, ctx) {
  const logged = products.filter(({ row }) => row.tsFlags?.needsIracFrac);
  const checked = !ctx.warningsUnavailable && logged.every(({ row }) => GROUP_FIELDS.some((field) => String(row[field] ?? '').trim()));
  return logged.length && checked ? { irac_frac_logged: 'Yes' } : {};
}

const LAWN_RESERVICE = {
  serviceLine: 'lawn',
  keys: new Set(['lawn_re_service']),
  methods: ['spot_treatment', 'broadcast_spray', 'granular_broadcast', 'soil_drench', 'foliar_spray', 'bait_placement'],
  areas: [],
  read: (id) => shortSheetContext(id, require('../lawn-reservice-fast-context').buildLawnReserviceFastContext),
  needsSqft: (_product, method) => require('../complete-scheduled-service').requiresSqftForReportApplication(method, 'lawn'),
  sizeHint: (ctx) => savedSize('lawn size', ctx.lawnSqft, ctx.lawnSqftEstimated),
  refuses: () => null,
  body: () => ({
    structuredFindings: { type: 'one_time_lawn_treatment', values: {} },
    includePayLink: true, requestReview: true, wrapUpReviewAsk: true,
  }),
};

const SHORT = [TREE_SHRUB, LAWN_RESERVICE];
const RESERVICE_KEYS = new Set(['pest_re_service', ...LAWN_RESERVICE.keys]);

/** The line a visit belongs to. Pest for anything not named here: its own checks refuse the rest. */
async function lineOf(id) {
  if (!require('../../config/feature-gates').ibCompleteTreeLawnLive()) return PEST;
  const { profile } = await require('../pest-recap').resolveEligibility(id, db, { strict: true });
  return SHORT.find((line) => line.keys.has(profile?.serviceKey)) || PEST;
}

module.exports = { METHOD_WORDS, AREAS, PEST, TREE_SHRUB, LAWN_RESERVICE, RESERVICE_KEYS, lineOf };
