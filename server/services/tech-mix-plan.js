/**
 * Stateless Field Tech Hub mix-plan, partial top-off, spreader, Tree & Shrub
 * calculators, and offline-cacheable SDS directory.
 *
 * Owner decisions (2026-11-28):
 * - Active chemical rigs: two 110-gal tanks (Tank #1 at 2.0 gal/1k, Tank #2 at 4.0 gal/1k),
 *   4-gal FlowZone backpack, and 1-gal B&G sprayer.
 * - 65-gal tank is fresh water only (eye-flush / rinse, NEVER chemical mix).
 * - Pro-Trade 2-gal handheld sprayer is retired.
 * - All mix-safety alerts are warning-only and never block finishing a visit.
 * - No forced morning water-test / calibration prompts.
 */
const { etDateString } = require('../utils/datetime-et');
const { liveStops } = require('./visit-tech-relay');
const { spreaderSetting } = require('./spreader-settings');
const mixRules = require('./product-mix-rules');

const DAY_PLAN_ORDER = "COALESCE(scheduled_services.route_order, 999), COALESCE(scheduled_services.window_start, '23:59'), scheduled_services.created_at, scheduled_services.id";

const ACTIVE_CHEMICAL_RIGS = Object.freeze([
  { id: 'tank_110_1', name: '110-gal Tank #1 (Lawn)', capacityGal: 110, carrierGalPer1000: 2.0, minTopOffFloorGal: 10, role: 'lawn' },
  { id: 'tank_110_2', name: '110-gal Tank #2 (Tree/Shrub & Heavy)', capacityGal: 110, carrierGalPer1000: 4.0, minTopOffFloorGal: 10, role: 'tree_shrub' },
  { id: 'flowzone_4_gal', name: '4-gal FlowZone Backpack', capacityGal: 4, carrierGalPer1000: 1.0, minTopOffFloorGal: 0.5, role: 'pest_exterior' },
  { id: 'bg_1_gal', name: '1-gal B&G Sprayer', capacityGal: 1, carrierGalPer1000: 1.0, minTopOffFloorGal: 0.25, role: 'pest_interior' },
]);

const WALES_MIX_STEPS = Object.freeze([
  { step: 1, code: 'PREFILL', label: 'Pre-fill tank 25–50% with clean water and start agitation.' },
  { step: 2, code: 'W', label: 'Water conditioner / defoamer first (if labeled).' },
  { step: 3, code: 'A', label: 'Agitation-first dry powders & granules (WG/WDG/WP/DF) — dissolve fully.' },
  { step: 4, code: 'L', label: 'Liquid flowables (SC / F).' },
  { step: 5, code: 'E', label: 'Emulsifiable concentrates & oils (EC/EW/Oils — after SC/solubles on Tree & Shrub).' },
  { step: 6, code: 'S', label: 'Solutions (SL) and soluble fertilizers.' },
  { step: 7, code: 'ADJ', label: 'Surfactants / wetting agents last (drop wetting agents at >= 90°F on Celsius/Certainty).' },
]);

const LEFTOVER_RINSATE_RULES = Object.freeze([
  'Spray remaining compatible mix on labeled border or target areas first.',
  'Reuse tank rinse water (rinsate) as make-up water for the next compatible batch.',
  'Never dump mix or rinsate on driveways, curbs, swales, or storm drains.',
]);

const EMERGENCY_CONTACTS = Object.freeze({
  emergency911: '911',
  poisonControl: '1-800-222-1222',
  flStateWatch: '1-800-320-0519',
  fdacsLicense: 'JB351547',
  eyeFlushSource: '65-gal fresh-water tank (never a chemical mix tank)',
});

const BED_GRANULAR_PRODUCTS = Object.freeze({
  '13-0-13': { name: 'LESCO 13-0-13', ratePer100Sqft: 0.75, capPer100Sqft: 0.75, unit: 'lb', note: '0.75 lb per 100 sq ft of bed area.' },
  '8-0-12': { name: 'LESCO 8-0-12 Palm & Ornamental', ratePer100Sqft: 1.25, capPer100Sqft: 1.25, unit: 'lb', note: 'Bed cap: 1.25 lb per 100 sq ft.' },
  'snapshot_2_5tg': { name: 'Snapshot 2.5 TG', ratePer1000Min: 2.3, ratePer1000Max: 4.6, unit: 'lb', note: '2.3 to 4.6 lb per 1,000 sq ft of bed area.' },
});

const SOIL_DRENCH_PRODUCTS = Object.freeze({
  merit_2f: { name: 'Merit 2F (Imidacloprid)', basis: 'dbh_or_shrub_height', treeOzPerDbhInMin: 0.1, treeOzPerDbhInMax: 0.4, shrubOzPerFtMin: 0.1, shrubOzPerFtMax: 0.2, unit: 'fl oz', note: 'Label drench band: 0.1–0.4 fl oz per inch DBH (trees) or 0.1–0.2 fl oz per ft of shrub height.' },
  zylam: { name: 'Zylam Liquid (Dinotefuran)', basis: 'dbh_or_shrub_height', treeOzPerDbhInMin: 0.1, treeOzPerDbhInMax: 0.4, shrubOzPerFtMin: 0.1, shrubOzPerFtMax: 0.2, unit: 'fl oz', note: 'Check Zylam label for pest-specific DBH / shrub height soil drench rate.' },
  sequestar: { name: 'Brandt Sequestar 6% Fe EDDHA', basis: 'bed_sqft_or_dbh', ozPer100SqftMax: 2.0, ozPerDbhIn: 2.0, unit: 'oz', note: 'Up to 2 oz per 100 sq ft of bed area, or 2 oz per inch of trunk diameter.' },
});

const round = (n, decimals = 2) => {
  const factor = 10 ** decimals;
  return Math.round(Number(n) * factor) / factor;
};

function positiveNum(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseTopOffInputs({
  currentGal = 0,
  targetGal = 0,
  ratePer1000 = 0,
  carrierGalPer1000 = 2.0,
  tankCapacityGal = 110,
  oldConcentrationFactor = 1.0,
} = {}) {
  const cur = positiveNum(currentGal);
  const tgt = positiveNum(targetGal);
  const rate = positiveNum(ratePer1000);
  const carrier = positiveNum(carrierGalPer1000);
  const cap = positiveNum(tankCapacityGal) || 110;
  const oldFactor = positiveNum(oldConcentrationFactor);

  if (cur === null || tgt === null || rate === null || !carrier) {
    return { error: 'Enter valid gallons, product rate, and carrier gallons per 1,000 sq ft.' };
  }
  if (tgt <= cur) {
    return { error: 'Target gallons must be greater than gallons currently in the tank.' };
  }
  if (tgt > cap) {
    return { error: `Target gallons (${tgt}) exceeds tank capacity (${cap} gal).` };
  }
  return { cur, tgt, rate, carrier, cap, effectiveOldFactor: oldFactor === null ? 1.0 : oldFactor };
}

/**
 * Partial-tank top-off calculator.
 * Doses ONLY the fresh water added (targetGal - currentGal) so techs never double-dose.
 * Warns if existing mix is hotter than target (oldConcentrationFactor * currentGal > targetGal)
 * or if remaining volume is below the 10-gal floor on a 110-gal rig.
 */
function calculatePartialTopOff(params = {}) {
  const parsed = parseTopOffInputs(params);
  if (parsed.error) return parsed;

  const { cur, tgt, rate, carrier, cap, effectiveOldFactor } = parsed;
  const rateUnit = params.rateUnit || 'fl oz';
  const waterToAddGal = round(tgt - cur, 2);
  const warnings = [];
  const oldMixHotter = effectiveOldFactor * cur > tgt + 1e-6;

  if (oldMixHotter) {
    warnings.push('Existing mix is hotter than target concentration. Add clean water only or spray out remaining mix first.');
  }
  if (cap >= 100 && cur > 0 && cur < 10) {
    warnings.push('Tank is below the 10-gal agitation floor on a 110-gal rig — spray out remaining mix on labeled border areas before mixing a fresh batch.');
  }

  return {
    currentGal: cur,
    targetGal: tgt,
    waterToAddGal,
    productToAdd: oldMixHotter ? 0 : round((rate / carrier) * waterToAddGal, 2),
    rateUnit,
    coverageSqft: Math.round((tgt / carrier) * 1000),
    oldMixHotter,
    warnings,
    rinsateRules: LEFTOVER_RINSATE_RULES,
  };
}

/**
 * Lawn granular spreader calculator: whole 50-lb bags + LESCO rotary setting.
 */
function calculateLawnSpreader({ totalSqft = 0, productName = 'LESCO 10-0-22', rateLbPer1000 = 0, bagWeightLb = 50 } = {}) {
  const sqft = positiveNum(totalSqft);
  const rate = positiveNum(rateLbPer1000);
  const bagLb = positiveNum(bagWeightLb) || 50;
  if (!sqft || !rate) return { error: 'Enter total lawn sq ft and lb per 1,000 sq ft.' };

  const totalLb = round((sqft / 1000) * rate, 2);
  const wholeBags = Math.ceil(totalLb / bagLb);
  const setting = spreaderSetting({ names: [productName], lbPer1000: rate });

  return {
    productName,
    totalSqft: Math.round(sqft),
    rateLbPer1000: rate,
    totalLb,
    bagWeightLb: bagLb,
    wholeBags,
    spreader: setting,
  };
}

/**
 * Tree & Shrub Palm Canopy calculator: width * width / 105 lb of 8-0-12.
 */
function calculatePalmCanopy({ canopyWidthFt = 0 } = {}) {
  const w = positiveNum(canopyWidthFt);
  if (!w) return { error: 'Enter palm canopy width in feet.' };
  const amountLb = round((w * w) / 105, 2);
  return {
    product: 'LESCO 8-0-12 Palm & Ornamental',
    canopyWidthFt: w,
    amountLb,
    formula: 'canopy width × canopy width ÷ 105',
  };
}

/**
 * Tree & Shrub Bed Granular calculator: 13-0-13, 8-0-12, Snapshot 2.5 TG.
 */
function calculateBedGranular({ bedSqft = 0, productKey = '13-0-13' } = {}) {
  const sqft = positiveNum(bedSqft);
  const spec = BED_GRANULAR_PRODUCTS[productKey];
  if (!sqft || !spec) return { error: 'Enter bed sq ft and a valid bed granular product.' };

  if (spec.ratePer100Sqft) {
    const amountLb = round((sqft / 100) * spec.ratePer100Sqft, 2);
    return { productKey, product: spec.name, bedSqft: Math.round(sqft), amountLb, amountLbMax: amountLb, unit: spec.unit, note: spec.note };
  }
  const amountLb = round((sqft / 1000) * spec.ratePer1000Min, 2);
  const amountLbMax = round((sqft / 1000) * spec.ratePer1000Max, 2);
  return { productKey, product: spec.name, bedSqft: Math.round(sqft), amountLb, amountLbMax, unit: spec.unit, note: spec.note };
}

/**
 * Tree & Shrub Soil Drench calculator: Merit 2F, Zylam, Sequestar.
 */
function calculateSoilDrench({ productKey = 'merit_2f', treeDbhIn = 0, shrubHeightFt = 0, bedSqft = 0 } = {}) {
  const spec = SOIL_DRENCH_PRODUCTS[productKey];
  if (!spec) return { error: 'Pick Merit 2F, Zylam, or Sequestar.' };

  if (productKey === 'sequestar') {
    const dbh = positiveNum(treeDbhIn) || 0;
    const sqft = positiveNum(bedSqft) || 0;
    if (!dbh && !sqft) return { error: 'Enter trunk diameter (in) or bed sq ft for Sequestar.' };
    const amount = dbh ? round(dbh * spec.ozPerDbhIn, 2) : round((sqft / 100) * spec.ozPer100SqftMax, 2);
    return { productKey, product: spec.name, amount, amountMax: amount, unit: spec.unit, note: spec.note };
  }

  const dbh = positiveNum(treeDbhIn) || 0;
  const height = positiveNum(shrubHeightFt) || 0;
  if (!dbh && !height) return { error: 'Enter tree trunk diameter (DBH in) or shrub height (ft).' };

  const minAmt = dbh ? round(dbh * spec.treeOzPerDbhInMin, 2) : round(height * spec.shrubOzPerFtMin, 2);
  const maxAmt = dbh ? round(dbh * spec.treeOzPerDbhInMax, 2) : round(height * spec.shrubOzPerFtMax, 2);
  return { productKey, product: spec.name, amount: minAmt, amountMax: maxAmt, unit: spec.unit, note: spec.note };
}

function classifyStopKind(serviceType) {
  const s = String(serviceType || '').toLowerCase();
  if (/lawn|turf|weed|fert|chinch|fungus|sedg/.test(s)) return 'lawn';
  if (/tree|shrub|ornamental|palm/.test(s)) return 'tree_shrub';
  if (/mosquito/.test(s)) return 'mosquito';
  if (/termite|wdo|pre-?treat|slab/.test(s)) return 'termite';
  return 'pest';
}

function parseDateParam(rawDate) {
  if (!rawDate) return etDateString(new Date());
  const text = String(rawDate).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

/**
 * Stateless morning route mix summary for a technician's own stops on `date`.
 * Reads today's live stops, sums turf/pest workload across Waves' active chemical rigs,
 * and checks mix safety for any requested productIds (warning-only).
 */
async function buildRouteMixPlan(conn, { technicianId, date = null, productIds = [] } = {}) {
  const targetDate = parseDateParam(date);
  if (!targetDate) {
    const err = new Error('date must be YYYY-MM-DD');
    err.statusCode = 400;
    throw err;
  }

  let stops = [];
  if (technicianId) {
    const query = conn('scheduled_services')
      .leftJoin('customers', 'customers.id', 'scheduled_services.customer_id')
      .where('scheduled_services.technician_id', technicianId)
      .where('scheduled_services.scheduled_date', targetDate)
      .whereNotNull('scheduled_services.customer_id');

    const rows = await liveStops(query, conn, 'scheduled_services.')
      .orderByRaw(DAY_PLAN_ORDER)
      .select(
        'scheduled_services.id',
        'scheduled_services.service_type',
        'scheduled_services.status',
        'scheduled_services.window_start',
        'customers.lawn_sqft',
        'customers.lot_sqft',
        'customers.city'
      );
    stops = Array.isArray(rows) ? rows : [];
  }

  const counts = { lawn: 0, tree_shrub: 0, pest: 0, mosquito: 0, termite: 0 };
  let totalLawnSqft = 0;
  let northPortStops = 0;

  for (const stop of stops) {
    const kind = classifyStopKind(stop.service_type);
    counts[kind] += 1;
    if (kind === 'lawn') {
      totalLawnSqft += Number(stop.lawn_sqft || stop.lot_sqft || 0);
    }
    if (/north\s*port/i.test(String(stop.city || ''))) northPortStops += 1;
  }

  const tank1Gal = round((totalLawnSqft / 1000) * 2.0, 1);
  const tank2Gal = round((totalLawnSqft / 1000) * 4.0, 1);
  const pestFlowZoneGal = round(counts.pest * 1.5, 1);
  const pestBgGal = round(counts.pest * 0.25, 2);

  let mixSafety = null;
  const cleanIds = [...new Set((productIds || []).map((v) => String(v || '').trim()).filter(Boolean))];
  if (cleanIds.length >= 2) {
    mixSafety = await mixRules.checkMix(cleanIds);
  }

  const routeWarnings = [];
  if (northPortStops > 0 && counts.lawn > 0) {
    routeWarnings.push(`${northPortStops} North Port stop(s) on today's route — check Apr 1–Sep 30 nitrogen/phosphorus fertilizer blackout rules.`);
  }

  return {
    date: targetDate,
    stopCount: stops.length,
    counts,
    totalLawnSqft: Math.round(totalLawnSqft),
    estimatedRigLoads: {
      tank_110_1: { gallons: tank1Gal, fullTanks: round(tank1Gal / 110, 2), carrierGalPer1000: 2.0 },
      tank_110_2: { gallons: tank2Gal, fullTanks: round(tank2Gal / 110, 2), carrierGalPer1000: 4.0 },
      flowzone_4_gal: { gallons: pestFlowZoneGal, fills: Math.ceil(pestFlowZoneGal / 4) || 0 },
      bg_1_gal: { gallons: pestBgGal, fills: Math.ceil(pestBgGal / 1) || 0 },
    },
    activeRigs: ACTIVE_CHEMICAL_RIGS,
    walesOrder: WALES_MIX_STEPS,
    rinsateRules: LEFTOVER_RINSATE_RULES,
    routeWarnings,
    mixSafety,
    calculators: {
      bedGranularProducts: BED_GRANULAR_PRODUCTS,
      soilDrenchProducts: SOIL_DRENCH_PRODUCTS,
    },
  };
}

/**
 * Offline-cacheable active chemical SDS & First Aid directory for tech phones.
 */
async function buildSdsIndex(conn) {
  const rows = await conn('products_catalog')
    .where({ active: true })
    .orderBy('name', 'asc')
    .select('id', 'name', 'category', 'active_ingredient', 'epa_reg_number', 'signal_word', 'sds_url', 'label_url');

  const list = Array.isArray(rows) ? rows : [];
  const products = list.map((row) => ({
    id: row.id,
    name: row.name,
    category: row.category || null,
    activeIngredient: row.active_ingredient || null,
    epaRegNumber: row.epa_reg_number || null,
    signalWord: row.signal_word || null,
    sdsUrl: row.sds_url || null,
    labelUrl: row.label_url || null,
    hasLocalSds: Boolean(row.sds_url && String(row.sds_url).startsWith('/')),
  }));

  return {
    generatedAt: new Date().toISOString(),
    count: products.length,
    emergency: EMERGENCY_CONTACTS,
    products,
  };
}

module.exports = {
  ACTIVE_CHEMICAL_RIGS,
  WALES_MIX_STEPS,
  LEFTOVER_RINSATE_RULES,
  EMERGENCY_CONTACTS,
  BED_GRANULAR_PRODUCTS,
  SOIL_DRENCH_PRODUCTS,
  calculatePartialTopOff,
  calculateLawnSpreader,
  calculatePalmCanopy,
  calculateBedGranular,
  calculateSoilDrench,
  buildRouteMixPlan,
  buildSdsIndex,
  parseDateParam,
};
