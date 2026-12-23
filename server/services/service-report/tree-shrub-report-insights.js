/**
 * Tree & Shrub Report V2 — insight cards (cause → effect → action).
 *
 * Combines the five visual-diagnosis categories + the landscape water context +
 * plant-group findings + the customer's concern into a small, prioritized set of
 * plain-language insights. Deterministic (no LLM) so customer copy can't drift or
 * overclaim. Mirrors lawn-report-insights.js.
 *
 * RULES (baked in):
 *  - Every issue card carries a Waves action AND either a customer action or a
 *    next-visit monitoring plan (Task 6 rule).
 *  - Never say "improving" (that needs trend data — the trend chart owns it).
 *  - Pest/disease are SIGNALS from photos, never a confirmed diagnosis
 *    ("pest-pressure signals" / "leaf-spot signals", never "infestation"/"diseased").
 *  - Landscape water context is SOFTER than lawn: beds may use spray, drip,
 *    micro-spray, bubblers, or hand watering, so never assert a whole-property
 *    watering change off one shrub group — point to coverage in that area.
 */

const { insightOverride, insightHidden } = require('./tree-shrub-tech-findings');

// Card copy for a finding only the technician raised (no photo signal behind it).
// Documentation only: the decision records an observation, never a treatment or
// program change, so no line here claims work.
const TECH_CARD_COPY = {
  pest_pressure: {
    headline: 'Pest activity your technician noted',
    whyItMatters: 'Catching pest pressure early keeps it from spreading across the planting.',
    wavesAction: 'Documented it for follow-up.',
    nextVisitPlan: 'Recheck it next visit.',
  },
  disease_leaf_spot: {
    headline: 'Leaf-spot signals your technician noted',
    whyItMatters: 'Tracking leaf-spot signals early lets us confirm the cause before it spreads.',
    wavesAction: 'Documented the areas for comparison next visit.',
    nextVisitPlan: 'Recheck these leaves next visit.',
  },
  water_stress: {
    headline: 'Water or heat stress your technician noted',
    whyItMatters: 'Stress signals tell us where the planting needs a little extra support.',
    wavesAction: 'Documented the stressed areas for comparison next visit.',
    nextVisitPlan: 'Recheck the stressed plants next visit.',
  },
  color_vigor: {
    headline: 'Foliage your technician noted',
    whyItMatters: 'Plants weaken when they can’t recover between stresses.',
    wavesAction: 'Documented it for comparison next visit.',
    nextVisitPlan: 'Recheck fullness and color next visit.',
  },
};

// Worst first. Card statuses use the tree-shrub spec vocabulary.
const STATUS_RANK = { urgent: 0, needs_attention: 1, watch: 2, stable: 3, good: 4 };

function catByKey(categories, key) {
  return (categories || []).find((c) => c.key === key) || null;
}

// The named categories the photo read flagged (watch or needs attention). The report no longer lists the
// category rows, so a card is the only place the customer reads these sentences.
function flaggedOf(categories, ...keys) {
  return (categories || []).filter((c) => c && keys.includes(c.key) && ['watch', 'needs_attention'].includes(c.status));
}

// Visual-category status (strong/healthy/watch/needs_attention/tracking) → card status.
function cardStatusFor(catStatus) {
  if (catStatus === 'needs_attention') return 'needs_attention';
  if (catStatus === 'watch') return 'watch';
  return 'stable';
}

/**
 * @param {object} input
 * @param {Array}  input.categories       buildTreeShrubVisualCategories output
 * @param {object} input.water            { status:'surplus'|'deficit'|'balanced'|..., localizedDry } | {}
 * @param {Array}  input.plantGroups      [{ key, label, status, finding }] (Phase 2; [] for now)
 * @param {string} input.customerConcern
 * @param {Array}  input.treatmentKinds   ['fungicide','insecticide','miticide','systemic','fertilizer','supplement']
 * @param {Array|null} [input.techFindings] GATE_TS_TECH_FINDINGS_COPY: the technician's frozen decisions
 *   [{ key, action, detail }]; null/undefined = gate off, cards exactly as before. A card built on a
 *   hidden finding is dropped; a confirmed one says the technician confirmed it; an edit uses the
 *   technician's text.
 * @returns {Array} prioritized TreeShrubInsightCard[]
 */
function buildTreeShrubInsightCards({
  categories = [],
  water = {},
  plantGroups = [],
  customerConcern = '',
  treatmentKinds = [],
  techFindings = null,
} = {}) {
  const cards = [];
  const has = (kind) => Array.isArray(treatmentKinds) && treatmentKinds.includes(kind);

  // ── Pest-pressure SIGNALS (never a confirmed pest) ─────────────────────────────
  const pest = catByKey(categories, 'pest_activity');
  if (pest && (pest.status === 'watch' || pest.status === 'needs_attention')) {
    const confirmed = pest.confidence === 'tech_confirmed';
    cards.push({
      category: 'pest_pressure',
      status: cardStatusFor(pest.status),
      confidence: confirmed ? 'tech_confirmed' : 'ai_supported',
      headline: pest.status === 'needs_attention'
        ? 'Pest-pressure signals to stay ahead of'
        : 'Light pest-pressure signals to monitor',
      whatWeSaw: confirmed
        ? 'Visible pest activity on some foliage, confirmed during the visit.'
        : 'Visible pest-pressure signals on some foliage (chewing, stippling, or residue).',
      whyItMatters: 'Catching pest pressure early keeps it from spreading across the planting.',
      // 'systemic' = classifyProduct's insect-family systemics (Merit/Safari
      // etc.) — without it a systemic insecticide application read
      // "Documented the area" while the treatment card listed the product
      // (audit 2026-07-18, found extending the diagnosis-row gate).
      wavesAction: has('insecticide') || has('miticide') || has('systemic')
        ? 'Treated the affected foliage today and built follow-up monitoring into the plan.'
        : 'Documented the area and will continue protective monitoring.',
      nextVisitPlan: 'Recheck the affected foliage next visit to confirm the signals are easing.',
    });
  }

  // ── Disease / leaf-spot SIGNALS (never a confirmed disease) ────────────────────
  const disease = catByKey(categories, 'disease_leaf_spot');
  if (disease && (disease.status === 'watch' || disease.status === 'needs_attention')) {
    const confirmed = disease.confidence === 'tech_confirmed';
    cards.push({
      category: 'disease_leaf_spot',
      status: cardStatusFor(disease.status),
      confidence: confirmed ? 'tech_confirmed' : 'ai_supported',
      headline: 'A few leaf-spot signals to monitor',
      whatWeSaw: 'Some leaf-spot or disease-like signals on the foliage that we want to keep an eye on.',
      whyItMatters: 'Tracking leaf-spot signals early lets us confirm the cause before it spreads.',
      wavesAction: has('fungicide')
        ? 'Applied a protective treatment and documented the areas for comparison next visit.'
        : 'Documented the areas for comparison next visit.',
      nextVisitPlan: 'Recheck these leaves next visit to confirm what is driving the signals.',
    });
  }

  // ── Landscape water / heat stress (softer than lawn) ───────────────────────────
  const waterCat = catByKey(categories, 'water_heat_mechanical_stress');
  if (water && water.status === 'surplus') {
    cards.push({
      category: 'water_stress',
      status: 'watch',
      confidence: 'area_estimated',
      headline: 'The beds may be staying a little wet',
      whatWeSaw: [
        'Wet-bed clues with the weekly water running above what the planting needs.',
        ...flaggedOf(categories, 'water_heat_mechanical_stress').map((c) => c.customerExplanation),
      ].join(' '),
      whyItMatters: 'Staying too wet can drive leaf spot and root stress in landscape beds.',
      wavesAction: 'Documented the moisture and noted it for the next visit.',
      customerAction: 'Ease back on irrigation in that area and let us know if it stays soggy.',
    });
  } else if (water && (water.status === 'deficit' || water.localizedDry)) {
    const localized = !!water.localizedDry;
    cards.push({
      category: 'water_stress',
      status: 'watch',
      confidence: 'area_estimated',
      headline: localized ? 'Water coverage in one area is worth a check' : 'One shrub area is running a little dry',
      whatWeSaw: localized
        ? 'Visible dry-stress signals in one shrub area even though the property got rain this week.'
        : 'Dry-stress signals on the foliage with weekly water below what the planting needs.',
      whyItMatters: localized
        ? 'That pattern usually points to coverage in that specific bed rather than the whole property needing more water.'
        : 'Under-watered shrubs show heat and dry stress faster and can drop leaves.',
      wavesAction: 'Flagged the area and will recheck coverage there next visit.',
      customerAction: localized
        ? 'Check that the irrigation reaches that bed evenly rather than watering the whole property more.'
        : 'Add a little water support to that area if it stays dry.',
    });
  } else if (waterCat && (waterCat.status === 'watch' || waterCat.status === 'needs_attention')) {
    cards.push({
      category: 'water_stress',
      status: cardStatusFor(waterCat.status),
      confidence: 'monitoring',
      headline: 'Some water, heat, or pruning stress to watch',
      whatWeSaw: 'Dry margins, wilt, or pruning stress on some of the plants.',
      whyItMatters: 'Stress signals tell us where the planting needs a little extra support.',
      wavesAction: 'Documented the stressed areas and will monitor them on future visits.',
      nextVisitPlan: 'Recheck the stressed plants next visit.',
    });
  }

  // ── Color & vigor recovery ─────────────────────────────────────────────────────
  const weak = flaggedOf(categories, 'foliage_fullness', 'leaf_color_vigor');
  if (weak.length) {
    cards.push({
      category: 'color_vigor',
      status: 'watch',
      confidence: 'ai_supported',
      headline: 'Some thin or off-color foliage',
      whatWeSaw: weak.map((c) => c.customerExplanation).join(' '),
      whyItMatters: 'Plants weaken when they can’t recover between stresses.',
      wavesAction: has('fertilizer') || has('supplement') || has('systemic')
        ? 'Fed the plants to support color and new growth.'
        : 'Documented the areas for comparison next visit.',
      nextVisitPlan: 'Recheck fullness and color next visit.',
    });
  }

  // ── Plant-group findings (Phase 2 — one card per non-healthy group) ────────────
  for (const group of Array.isArray(plantGroups) ? plantGroups : []) {
    if (!group || !group.label) continue;
    const gstatus = group.status === 'needs_attention' ? 'needs_attention' : group.status === 'watch' ? 'watch' : null;
    if (!gstatus) continue;
    cards.push({
      category: 'plant_group',
      status: gstatus,
      confidence: group.confirmedByTech ? 'tech_confirmed' : 'ai_supported',
      headline: `${group.label}: ${gstatus === 'needs_attention' ? 'needs a closer look' : 'one item to watch'}`,
      whatWeSaw: group.finding || 'We noted something worth monitoring in this area.',
      whyItMatters: 'Tracking issues by plant group lets us treat the right area, not the whole property.',
      // Only claim a treatment when one actually happened this visit — an
      // inspection-only visit must not report "Treated this area today".
      wavesAction: group.wavesAction || (treatmentKinds.length
        ? 'Treated this area today and will continue monitoring it.'
        : 'Inspected this area today and will continue monitoring it.'),
      nextVisitPlan: 'Recheck this area next visit.',
    });
  }

  // ── Customer concern (acknowledge, never confirm a cause) ──────────────────────
  if (String(customerConcern || '').trim()) {
    cards.push({
      category: 'customer_concern',
      status: 'watch',
      confidence: 'tech_confirmed',
      headline: 'We looked into what you flagged',
      whatWeSaw: `You mentioned: “${String(customerConcern).trim()}”. We checked it during the visit.`,
      whyItMatters: 'We want what you noticed tracked on the report, not lost.',
      wavesAction: 'Noted it on this visit and built any follow-up into the plan.',
      nextVisitPlan: 'Follow up on it next visit.',
    });
  }

  // ── Technician-confirmed / edited findings with no card of their own ──────────
  // A confirmed or edited finding on a category the photo read scored clean has
  // no signal card, but it is a real finding: it gets a card in the technician's
  // words, and with it the whole-landscape reassurance below cannot appear.
  if (Array.isArray(techFindings) && techFindings.length) {
    for (const category of Object.keys(TECH_CARD_COPY)) {
      if (cards.some((card) => card.category === category)) continue;
      const said = insightOverride(category, techFindings);
      if (!said) continue;
      cards.push({
        category,
        status: 'watch',
        confidence: 'tech_confirmed',
        ...TECH_CARD_COPY[category],
        whatWeSaw: said,
      });
    }
  }

  // ── Reassurance when nothing needs attention ───────────────────────────────────
  // A hidden/unscored category cannot support whole-landscape reassurance.
  if (!cards.length && categories.length && categories.every((category) => category && category.status !== 'tracking')) {
    cards.push({
      category: 'overall',
      status: 'good',
      confidence: 'ai_supported',
      headline: 'Your landscape plants are in good shape',
      whatWeSaw: 'Foliage, color, and pest pressure all look healthy today.',
      whyItMatters: 'Your plants are responding well to the protective program.',
      // "Completed today's scheduled treatment" only when something was
      // actually applied — an inspection-only visit must not contradict the
      // inspection-only peaceOfMind line above it (codex P2 #2824 r3).
      wavesAction: treatmentKinds.length
        ? (has('fertilizer') || has('systemic')
          ? 'Completed today’s scheduled treatment and documented the visit.'
          : 'Completed today’s scheduled treatment and continued preventive monitoring.')
        : 'Completed a full inspection today and documented the visit.',
      nextVisitPlan: 'Keep the program steady and keep monitoring each visit.',
    });
  }

  // Technician decisions (gate on): drop a card built on a hidden finding, and
  // let a confirmed / edited finding speak in the technician's voice.
  if (Array.isArray(techFindings) && techFindings.length) {
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      // A shared card (color + fullness) survives a hide on one finding when the
      // other carries a confirmation or edit; insightHidden knows that.
      if (insightHidden(cards[i].category, techFindings)) { cards.splice(i, 1); continue; }
      const said = insightOverride(cards[i].category, techFindings);
      if (said) {
        cards[i].whatWeSaw = said;
        cards[i].confidence = 'tech_confirmed';
      }
    }
  }

  // Priority: worst status first, then a stable category order.
  const CAT_ORDER = ['pest_pressure', 'disease_leaf_spot', 'water_stress', 'color_vigor', 'plant_group', 'customer_concern', 'treatment', 'overall'];
  cards.sort((a, b) => {
    const r = (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3);
    if (r) return r;
    return CAT_ORDER.indexOf(a.category) - CAT_ORDER.indexOf(b.category);
  });
  cards.forEach((c, i) => { c.priority = i + 1; });
  return cards;
}

module.exports = { buildTreeShrubInsightCards };
