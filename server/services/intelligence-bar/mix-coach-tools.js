/**
 * Intelligence Bar — Deterministic Chemical Mix Coach (`get_mix_coach`)
 * server/services/intelligence-bar/mix-coach-tools.js
 *
 * Wraps server/services/tech-mix-plan.js (read-only, zero AI math, zero DB
 * writes, zero paid API calls). Returns a server-built `speak` string and
 * echoed `inputs` so the voice assistant reads verified label-table math
 * verbatim instead of doing mental arithmetic.
 */
const db = require('../../models/db');
const mixPlan = require('../tech-mix-plan');
const { UUID_RE } = require('./task-context');

const RIG_BY_ID = new Map(mixPlan.ACTIVE_CHEMICAL_RIGS.map((r) => [r.id, r]));
// The fresh water tank holds 50 gal. It was on file as 65 until 2027-01-01, so that number still stops too.
const FRESH_WATER_RE = /\b(?:50|65)\b|fresh\s*water|eye\s*flush|rinse\s*tank/i;
const RETIRED_PRO_TRADE_RE = /pro[\s-]*trade|\b2[\s-]*gal/i;

function checkRigSafety(input) {
  const rigText = String(input.rig_id || input.rig || '').trim();
  const cap = Number(input.tank_capacity_gal);
  if (cap === 50 || cap === 65 || FRESH_WATER_RE.test(rigText)) {
    const msg = 'STOP: the 50-gallon tank is fresh water only for eye flush and rinse — NEVER put chemical mix in it. Use 110-gal Tank #1 (lawn), 4-gal FlowZone #2 or #3 (tree & shrub), or 1-gal B&G.';
    return {
      blocked: true,
      code: 'fresh_water_tank_only',
      error: msg,
      speak: 'Stop. The 50-gallon tank is fresh water only for eye flush and rinse. Never put chemical mix in it. Use 110-gallon Tank 1 for lawn, the 4-gallon FlowZone 2 or 3 for tree and shrub, or the 1-gallon B and G.',
      active_rigs: mixPlan.ACTIVE_CHEMICAL_RIGS,
    };
  }
  if (cap === 2 || RETIRED_PRO_TRADE_RE.test(rigText)) {
    return {
      blocked: true,
      code: 'retired_rig',
      error: 'The Pro-Trade 2-gallon handheld sprayer is retired. Use the 4-gal FlowZone backpack, 1-gal B&G, or 110-gal Tank #1/#2.',
      speak: 'The Pro-Trade 2-gallon sprayer is retired. Use the 4-gallon FlowZone backpack, the 1-gallon B and G, or 110-gallon Tank 1 or 2.',
      active_rigs: mixPlan.ACTIVE_CHEMICAL_RIGS,
    };
  }
  return null;
}

const MIX_VERDICT_RANK = { never: 3, caution: 2, unknown: 1, ok: 0 };
const verdictRank = (verdict) => MIX_VERDICT_RANK[verdict] || 0;

function formatPairWarning(pair) {
  const a = pair.productAName || pair.productAId;
  const b = pair.productBName || pair.productBId;
  const reason = pair.reason || 'Read both labels before mixing.';
  const jar = pair.jarTestRequired && !/jar test/i.test(reason) ? ' Jar test first.' : '';
  if (pair.verdict === 'never') return `STOP — do not mix ${a} and ${b}: ${reason}`;
  if (pair.verdict === 'caution') return `Caution mixing ${a} and ${b}: ${reason}${jar}`;
  if (pair.verdict === 'unknown') return `No mix rule on file for ${a} and ${b}: ${reason}`;
  if (pair.jarTestRequired) return `Jar test required for ${a} and ${b}.`;
  return null;
}

function buildMixSafetySpeech(mixSafety) {
  if (!mixSafety) return [];
  const pairs = mixSafety.pairs || [];
  const lines = [...pairs]
    .sort((x, y) => verdictRank(y.verdict) - verdictRank(x.verdict))
    .map(formatPairWarning)
    .filter(Boolean);
  const joined = lines.join(' ');
  const singleProduct = pairs.length === 0;
  for (const note of mixSafety.catalogNotes || []) {
    const applicable = singleProduct || note.field === 'do_not_tank_mix_with';
    if (applicable && note.reason && !joined.includes(note.reason)) lines.push(note.reason);
  }
  if (singleProduct && (mixSafety.products || []).some((p) => p.found === false)) {
    lines.push('Product ID not found in catalog — verify labels before mixing.');
  }
  return lines;
}

const SPOKEN_WARNING_RE = /no recorded turf sq ft|Tree & Shrub stop\(s\)/i;

function summarizeRouteMixSpeak(plan, safetyLines) {
  const parts = [`Mix plan for ${plan.date}: ${plan.stopCount} stop(s).`];
  const t1 = plan.estimatedRigLoads.tank_110_1;
  const fz = plan.estimatedRigLoads.flowzone_4_gal;
  const bg = plan.estimatedRigLoads.bg_1_gal;
  if (plan.counts.lawn > 0) {
    parts.push(`Tank 1 lawn load: ${t1.gallons} gallons (${t1.fullTanks} tanks at 2 gallons per 1,000 sq ft) across ${plan.totalLawnSqft} measured sq ft.`);
  }
  if (plan.missingLawnSqftStops > 0) {
    parts.push(`${plan.missingLawnSqftStops} lawn stop(s) have no lawn size on file and are excluded from Tank 1.`);
  }
  if (plan.counts.tree_shrub > 0) {
    parts.push(`${plan.counts.tree_shrub} tree and shrub stop(s): bring FlowZone 2 or 3, never 1, and no 110-gallon tank unless it is a separately quoted tree job.`);
  }
  if (plan.counts.pest > 0) {
    parts.push(`Pest rigs: ${fz.gallons} gallons in the 4-gallon FlowZone and ${bg.gallons} gallons in the 1-gallon B and G.`);
  }
  const extraWarnings = (plan.routeWarnings || []).filter((w) => w && !SPOKEN_WARNING_RE.test(w));
  if (extraWarnings.length) parts.push(`Route warning: ${extraWarnings.join(' ')}`);
  if (safetyLines.length) parts.push(`Mix safety: ${safetyLines.join(' ')}`);
  return parts.join(' ');
}

async function runRoutePlan(input, { techId, technician }) {
  if (technician && !techId) {
    return { error: 'Technician account is not linked to a route profile.', speak: 'Your technician account is not linked to a route profile yet.' };
  }
  let resolvedTechId = techId || null;
  if (!technician && input.technician_id) {
    const reqTech = String(input.technician_id).trim();
    if (!UUID_RE.test(reqTech)) {
      return { calc: 'route_plan', error: 'technician_id must be a valid UUID.', speak: 'Provide a valid technician ID to load that route plan.' };
    }
    resolvedTechId = reqTech;
  }
  const productIds = Array.isArray(input.product_ids) ? input.product_ids : [];
  const rigId = String(input.rig_id || '').trim();
  const planArgs = { technicianId: resolvedTechId, date: input.date || null, productIds };
  const inputs = { date: null, technician_id: resolvedTechId, product_ids: productIds, scoped_to_self: Boolean(technician) };
  if (rigId) {
    planArgs.rigId = rigId;
    inputs.rig_id = rigId;
  }
  const plan = await mixPlan.buildRouteMixPlan(db, planArgs);
  inputs.date = plan.date;
  const safetyLines = buildMixSafetySpeech(plan.mixSafety);
  if (plan.sprayerCompatibility) {
    safetyLines.push(...plan.sprayerCompatibility.warnings.map((w) => w.message));
  }
  const speak = resolvedTechId
    ? summarizeRouteMixSpeak(plan, safetyLines)
    : [`No technician route was linked for ${plan.date}. Provide technician_id to load a tech's stops.`, ...safetyLines].join(' ');
  return {
    calc: 'route_plan',
    inputs,
    speak,
    date: plan.date,
    stop_count: plan.stopCount,
    counts: plan.counts,
    total_lawn_sqft: plan.totalLawnSqft,
    missing_lawn_sqft_stops: plan.missingLawnSqftStops,
    estimated_rig_loads: plan.estimatedRigLoads,
    route_warnings: plan.routeWarnings,
    mix_safety: plan.mixSafety,
    ...(plan.sprayerCompatibility ? { sprayer_compatibility: plan.sprayerCompatibility } : {}),
  };
}

function runTopOff(input) {
  const safety = checkRigSafety(input);
  if (safety) return safety;
  const rig = input.rig_id ? RIG_BY_ID.get(String(input.rig_id).trim()) : null;
  const params = {
    currentGal: input.current_gal,
    targetGal: input.target_gal,
    ratePer1000: input.rate_per_1000,
    rateUnit: input.rate_unit || 'fl oz',
    carrierGalPer1000: input.carrier_gal_per_1000 ?? (rig ? rig.carrierGalPer1000 : 2.0),
    tankCapacityGal: input.tank_capacity_gal ?? (rig ? rig.capacityGal : 110),
    oldConcentrationFactor: input.old_concentration_factor,
  };
  const out = mixPlan.calculatePartialTopOff(params);
  if (out.error) return { calc: 'top_off', error: out.error, speak: out.error };
  // A small sprayer's own figure is the pest one; a shrub mix worked out at it would be four times too strong. Said before the amount.
  const pestOnly = /^pest_/.test(rig?.role) && input.carrier_gal_per_1000 == null
    ? 'Pest mix only, 1 gallon per 1,000 sq ft. For tree and shrub, ask again at 4 gallons per 1,000 sq ft. ' : '';
  const warnText = out.warnings.length ? ` Warning: ${out.warnings.join(' ')}` : '';
  const speak = out.targetUnreachable
    ? `Stop. Target dilution is unreachable at ${out.targetGal} gallons because the existing mix is hotter than target.${warnText}`
    : `${pestOnly}Top off from ${out.currentGal} to ${out.targetGal} gallons: add ${out.waterToAddGal} gallons of clean water and ${out.productToAdd} ${out.rateUnit} of product. Covers ${out.coverageSqft} sq ft.${warnText}`;
  return { calc: 'top_off', inputs: { rig_id: rig ? rig.id : null, ...params }, speak, result: out };
}

function runSpreader(input) {
  const params = {
    totalSqft: input.total_sqft,
    productName: input.product_name || 'LESCO 10-0-22',
    rateLbPer1000: input.rate_lb_per_1000,
    bagWeightLb: input.bag_weight_lb || 50,
  };
  const out = mixPlan.calculateLawnSpreader(params);
  if (out.error) return { calc: 'spreader', error: out.error, speak: out.error };
  const dial = (out.spreader && out.spreader.text) || 'Weigh test the spreader before applying.';
  const speak = `${out.productName} for ${out.totalSqft} sq ft at ${out.rateLbPer1000} lb per 1,000: ${out.totalLb} lb total, ${out.wholeBags} ${out.bagWeightLb}-pound bag(s). ${dial}`;
  return { calc: 'spreader', inputs: params, speak, result: out };
}

function runPalmCanopy(input) {
  const params = { canopyWidthFt: input.canopy_width_ft, season: input.season || null, product: input.product_name || null };
  const out = mixPlan.calculatePalmCanopy(params);
  if (out.error) return { calc: 'palm_canopy', error: out.error, speak: out.error };
  const prod = out.product || 'scheduled palm fertilizer';
  const speak = `Palm canopy ${out.canopyWidthFt} feet: apply ${out.amountLb} lb of ${prod}. Never pile at the trunk and keep 10 feet from water.`;
  return { calc: 'palm_canopy', inputs: params, speak, result: out };
}

function runBedGranular(input) {
  const params = { bedSqft: input.bed_sqft, productKey: input.product_key || '13-0-13' };
  const out = mixPlan.calculateBedGranular(params);
  if (out.error) return { calc: 'bed_granular', error: out.error, speak: out.error };
  const range = out.amountLb === out.amountLbMax ? `${out.amountLb} ${out.unit}` : `${out.amountLb} to ${out.amountLbMax} ${out.unit}`;
  const speak = `${out.product} for ${out.bedSqft} sq ft of beds: apply ${range}.`;
  return { calc: 'bed_granular', inputs: params, speak, result: out };
}

function runSoilDrench(input) {
  const params = {
    productKey: input.product_key || 'merit_2f',
    treeDbhIn: input.tree_dbh_in || 0,
    shrubHeightFt: input.shrub_height_ft || 0,
    bedSqft: input.bed_sqft || 0,
  };
  const out = mixPlan.calculateSoilDrench(params);
  if (out.error) return { calc: 'soil_drench', error: out.error, speak: out.error };
  const range = out.amount === out.amountMax ? `${out.amount} ${out.unit}` : `${out.amount} to ${out.amountMax} ${out.unit}`;
  const warnText = out.warnings.length ? ` Warning: ${out.warnings.join(' ')}` : '';
  const spoons = out.teaspoons ? `, or ${out.teaspoons[0]} to ${out.teaspoons[1]} level teaspoons` : '';
  const speak = `${out.product} soil drench: ${range}${spoons}.${warnText}`;
  return { calc: 'soil_drench', inputs: params, speak, result: out };
}

function runRigsAndOrder(input) {
  const safety = checkRigSafety(input);
  if (safety) return safety;
  const speak = 'Active chemical rigs: 110-gallon Tank 1 for lawn at 2 gallons per 1,000, 110-gallon Tank 2 for termite pre-treats at the label volume and for separately quoted tree jobs at 4 gallons per 1,000, 4-gallon FlowZone backpack, and 1-gallon B and G. Tree and shrub visits use FlowZone 2 or 3, never a 110-gallon tank. The 50-gallon tank is fresh water only. Follow WALES mix order: pre-fill water, conditioner, dry powders, flowables, solutions, emulsifiable concentrates, then surfactants last.';
  return {
    calc: 'rigs_and_order',
    inputs: {},
    speak,
    active_rigs: mixPlan.ACTIVE_CHEMICAL_RIGS,
    wales_order: mixPlan.WALES_MIX_STEPS,
    tree_shrub_mixing_order: mixPlan.TREE_SHRUB_MIXING_ORDER,
    rinsate_rules: mixPlan.LEFTOVER_RINSATE_RULES,
    emergency: mixPlan.EMERGENCY_CONTACTS,
  };
}

const CALC_HANDLERS = {
  route_plan: runRoutePlan,
  top_off: runTopOff,
  spreader: runSpreader,
  palm_canopy: runPalmCanopy,
  bed_granular: runBedGranular,
  soil_drench: runSoilDrench,
  rigs_and_order: runRigsAndOrder,
};

async function getMixCoach(input = {}, { techId = null, technician = false } = {}) {
  const calc = String(input.calc || 'route_plan').trim().toLowerCase();
  const fn = Object.hasOwn(CALC_HANDLERS, calc) ? CALC_HANDLERS[calc] : null;
  if (!fn) {
    return {
      error: `Unknown mix coach calc "${calc}". Use route_plan, top_off, spreader, palm_canopy, bed_granular, soil_drench, or rigs_and_order.`,
    };
  }
  try {
    return await fn(input, { techId, technician });
  } catch (err) {
    if (err && err.statusCode === 400) return { calc, error: err.message, speak: err.message };
    throw err;
  }
}

module.exports = { getMixCoach };
