/**
 * Stateless Field Tech Hub mix-plan, partial top-off, spreader, Tree & Shrub
 * calculators, and offline-cacheable SDS directory.
 *
 * Owner decisions (2026-11-28):
 * - Active chemical rigs: two 110-gal tanks (Tank #1 at 2.0 gal/1k lawn, Tank #2 at 4.0 gal/1k),
 *   4-gal FlowZone backpack, and 1-gal B&G sprayer.
 * - Tree & Shrub plan visits never use a 110-gal tank (2026-12-26): FlowZone #2 or #3, or the B&G.
 * - Termite pre-treats go out of Tank #2 with the Udor (2026-12-27), by the label's volume and not a rate per 1,000 sq ft.
 * - The 50-gal tank (on file as 65 until 2027-01-01) is fresh water only (eye-flush / rinse, NEVER chemical mix).
 * - Pro-Trade 2-gal handheld sprayer is retired.
 * - All mix-safety alerts are warning-only and never block finishing a visit.
 * - No forced morning water-test / calibration prompts.
 */
const { etDateString, validCalendarDate } = require('../utils/datetime-et');
const { liveStops } = require('./visit-tech-relay');
const { spreaderSetting, spreaderCatalog, bagWeightForProduct } = require('./spreader-settings');
const mixRules = require('./product-mix-rules');
const protocols = require('../config/protocols.json');
const { NEONIC_CAPS, SQFT_PER_ACRE } = require('../config/tree-shrub-neonic-caps');
const { surfactantWarning } = require('../../shared/surfactant-rules.cjs');

const DAY_PLAN_ORDER = "COALESCE(scheduled_services.route_order, 999), COALESCE(scheduled_services.window_start, '23:59'), scheduled_services.created_at, scheduled_services.id";

const ACTIVE_CHEMICAL_RIGS = Object.freeze([
  { id: 'tank_110_1', name: '110-gal Tank #1 (Lawn)', capacityGal: 110, carrierGalPer1000: 2.0, minTopOffFloorGal: 10, role: 'lawn' },
  { id: 'tank_110_2', name: '110-gal Tank #2 (termite pre-treats, separately quoted tree jobs)', capacityGal: 110, carrierGalPer1000: 4.0, minTopOffFloorGal: 10, role: 'tree_shrub' },
  { id: 'flowzone_4_gal', name: '4-gal FlowZone Backpack', capacityGal: 4, carrierGalPer1000: 1.0, minTopOffFloorGal: 0.5, role: 'pest_exterior' },
  { id: 'bg_1_gal', name: '1-gal B&G Sprayer', capacityGal: 1, carrierGalPer1000: 1.0, minTopOffFloorGal: 0.25, role: 'pest_interior' },
]);

const WALES_MIX_STEPS = Object.freeze([
  { step: 1, code: 'PREFILL', label: 'Pre-fill tank 25–50% with clean water and start agitation.' },
  { step: 2, code: 'W', label: 'Water conditioner / defoamer first (if labeled).' },
  { step: 3, code: 'A', label: 'Agitation-first dry powders & granules (WG/WDG/WP/DF) — dissolve fully.' },
  { step: 4, code: 'L', label: 'Liquid flowables (SC / F).' },
  { step: 5, code: 'S', label: 'Solutions (SL) and soluble fertilizers / micros.' },
  { step: 6, code: 'E', label: 'Emulsifiable concentrates & spray oils (EC/EW/Oils — after SC and solubles).' },
  { step: 7, code: 'ADJ', label: 'Surfactants / wetting agents last (drop wetting agents at >= 90°F on Celsius/Certainty).' },
]);

const TREE_SHRUB_MIXING_ORDER = Object.freeze(
  Array.isArray(protocols.tree_shrub?.mixing_order) ? protocols.tree_shrub.mixing_order : []
);

const LEFTOVER_RINSATE_RULES = Object.freeze([
  'Spray remaining compatible mix on labeled border or target areas first.',
  'Reuse tank rinse water (rinsate) as make-up water for the next compatible batch.',
  'Never dump mix or rinsate on driveways, curbs, swales, or storm drains.',
]);

const EMERGENCY_CONTACTS = Object.freeze({
  emergency911: '911',
  poisonControl: '1-800-222-1222',
  flStateWatch: '1-800-320-0519',
  nationalResponseCenter: '1-800-424-8802',
  wavesOffice: '(941) 297-5749',
  wavesOfficeTel: 'tel:+19412975749',
  fdacsLicense: 'JB351547',
  eyeFlushSource: 'Fresh-water tank or nearest hose spigot (never a mix tank)',
});

function resolveFieldLeadContact() {
  const raw = process.env.ADAM_PHONE || process.env.OWNER_PHONE || '';
  const digits = String(raw).replace(/\D/g, '').slice(-10);
  if (digits.length !== 10) {
    return { fieldLeadName: 'Adam', fieldLeadPhone: null, fieldLeadTel: null };
  }
  return {
    fieldLeadName: 'Adam',
    fieldLeadPhone: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
    fieldLeadTel: `tel:+1${digits}`,
  };
}

const SAFARI_CAP = NEONIC_CAPS.flatMap((cap) => cap.products).find((entry) => entry.shortName === 'Safari');

const BED_GRANULAR_PRODUCTS = Object.freeze({
  '13-0-13': { name: 'LESCO 13-0-13', ratePer100Sqft: 0.75, capPer100Sqft: 0.75, unit: 'lb', note: '0.75 lb per 100 sq ft of bed area.' },
  '8-0-12': { name: 'LESCO 8-0-12 Palm & Ornamental', ratePer100Sqft: 1.25, capPer100Sqft: 1.25, unit: 'lb', note: 'Bed cap: 1.25 lb per 100 sq ft.' },
  'snapshot_2_5tg': { name: 'Snapshot 2.5 TG', ratePer1000Min: 2.3, ratePer1000Max: 4.6, unit: 'lb', note: '2.3 to 4.6 lb per 1,000 sq ft of bed area.' },
});

const SOIL_DRENCH_PRODUCTS = Object.freeze({
  merit_2f: {
    name: 'Merit 2F (Imidacloprid)',
    basis: 'dbh_or_shrub_height',
    ozPerUnitMin: 0.1,
    ozPerUnitMax: 0.2,
    unit: 'fl oz',
    note: '0.1–0.2 fl oz per inch DBH (trees) or per ft of shrub height. Armored scales & listed borers: 0.2 fl oz/in or ft. Trees >=15 in DBH have separate borer directions.',
  },
  zylam: {
    name: 'Zylam Liquid (Dinotefuran)',
    basis: 'shrub_sago_height_only',
    shrubOzPerFtMin: 0.18,
    shrubOzPerFtMax: 0.4,
    unit: 'fl oz',
    note: 'Single shrubs and sagos ONLY (never hedges). Dose strictly by plant height (0.18–0.4 fl oz/ft; sago from soil to frond tip) — never by trunk diameter.',
  },
  safari: {
    name: 'Safari 20 SG (Dinotefuran)',
    basis: 'dbh_or_shrub_height',
    gramsPerFtMin: 3,
    gramsPerFtMax: 6,
    gramsPerDbhInMin: 3,
    gramsPerDbhInMax: 12,
    bigTrunkIn: 24,
    gramsPerBigDbhInMin: 6,
    gramsPerLevelTsp: 2.4,
    unit: 'g',
    note: 'Backup when Zylam is not on hand. Shrubs and sagos: 3–6 g per ft of height (1¼–2½ level tsp). Trees and palms: 3–12 g per inch DBH (1¼–5 level tsp); 24 in DBH or larger: 6–12 g (2½–5 level tsp). Yearly limit 28.1 g per 1,000 sq ft of beds, shared with Zylam.',
  },
  sequestar: {
    name: 'Brandt Sequestar 6% Fe EDDHA',
    basis: 'bed_sqft_or_dbh',
    ozPer100SqftMax: 2.0,
    ozPerDbhIn: 2.0,
    unit: 'oz',
    note: 'Small shrubs: 2 oz each. Large shrubs/trees: up to 2 oz per inch DBH. Beds: up to 2 oz per 100 sq ft.',
  },
});

const round = (n, decimals = 2) => {
  const factor = 10 ** decimals;
  return Math.round(Number(n) * factor) / factor;
};

const floorTenth = (n) => Math.floor(Number(n) * 10 + 1e-9) / 10;

function positiveNum(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseOldConcentration(raw) {
  if (raw === undefined) return { value: 1.0 };
  if (raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { error: 'Enter a valid numeric oldConcentrationFactor (use 0 for clean water, or omit for 1.0).' };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    return { error: 'Enter a valid numeric oldConcentrationFactor (use 0 for clean water, or omit for 1.0).' };
  }
  return { value: n };
}

function parseTopOffInputs({
  currentGal = 0,
  targetGal = 0,
  ratePer1000 = 0,
  carrierGalPer1000 = 2.0,
  tankCapacityGal = 110,
  oldConcentrationFactor,
} = {}) {
  const cur = positiveNum(currentGal);
  const tgt = positiveNum(targetGal);
  const rate = positiveNum(ratePer1000);
  const carrier = positiveNum(carrierGalPer1000);
  const cap = positiveNum(tankCapacityGal) || 110;
  const oldParsed = parseOldConcentration(oldConcentrationFactor);

  if (oldParsed.error) return oldParsed;
  if (cur === null || tgt === null || rate === null || !carrier) {
    return { error: 'Enter valid gallons, product rate, and carrier gallons per 1,000 sq ft.' };
  }
  if (tgt <= cur) {
    return { error: 'Target gallons must be greater than gallons currently in the tank.' };
  }
  if (tgt > cap) {
    return { error: `Target gallons (${tgt}) exceeds tank capacity (${cap} gal).` };
  }
  return { cur, tgt, rate, carrier, cap, effectiveOldFactor: oldParsed.value };
}

/**
 * Partial-tank top-off calculator.
 * Accounts for existing concentration: deficitGal = max(0, targetGal - oldConcentrationFactor * currentGal).
 * Never adds product if existing tank already holds the full target dose or more.
 */
function calculatePartialTopOff(params = {}) {
  const parsed = parseTopOffInputs(params);
  if (parsed.error) return parsed;

  const { cur, tgt, rate, carrier, cap, effectiveOldFactor } = parsed;
  const rateUnit = params.rateUnit || 'fl oz';
  const waterToAddGal = round(tgt - cur, 2);
  const effectiveExistingGal = effectiveOldFactor * cur;
  const deficitGal = Math.max(0, tgt - effectiveExistingGal);
  const warnings = [];
  const targetUnreachable = effectiveExistingGal > tgt + 1e-6;
  const oldMixHotter = effectiveExistingGal >= tgt - 1e-6;

  if (targetUnreachable) {
    warnings.push('Existing mix is hotter than target concentration. Target dilution is unreachable at this fill — add clean water to a higher volume or spray out remaining mix first.');
  } else if (oldMixHotter && cur > 0) {
    warnings.push('Existing tank already holds the full target product dose. Add clean water only (0 product).');
  }
  if (cap >= 100 && cur > 0 && cur < 10) {
    warnings.push('Tank is below the 10-gal agitation floor on a 110-gal rig — spray out remaining mix on labeled border areas before mixing a fresh batch.');
  }

  return {
    currentGal: cur,
    targetGal: tgt,
    waterToAddGal,
    deficitGal: round(deficitGal, 2),
    productToAdd: round((rate / carrier) * deficitGal, 2),
    rateUnit,
    coverageSqft: targetUnreachable ? null : Math.round((tgt / carrier) * 1000),
    targetUnreachable,
    oldMixHotter,
    warnings,
    rinsateRules: LEFTOVER_RINSATE_RULES,
  };
}

/**
 * Lawn granular spreader calculator: real net bag weights (3-50 lb), whole bags, leftover lb + LESCO rotary setting.
 */
function calculateLawnSpreader({ totalSqft = 0, productName = 'LESCO 10-0-22', rateLbPer1000 = 0, bagWeightLb = null } = {}) {
  const sqft = positiveNum(totalSqft);
  const rate = positiveNum(rateLbPer1000);
  const bagLb = positiveNum(bagWeightLb) || bagWeightForProduct(productName);
  if (!sqft || !rate) return { error: 'Enter total lawn sq ft and lb per 1,000 sq ft.' };

  const totalLb = round((sqft / 1000) * rate, 2);
  const wholeBags = Math.ceil(totalLb / bagLb);
  const leftoverLb = round(wholeBags * bagLb - totalLb, 2);
  const setting = spreaderSetting({ names: [productName], lbPer1000: rate });

  return {
    productName,
    totalSqft: Math.round(sqft),
    rateLbPer1000: rate,
    totalLb,
    bagWeightLb: bagLb,
    wholeBags,
    leftoverLb,
    spreader: setting,
  };
}

/**
 * Tree & Shrub Palm Canopy calculator: width * width / 105 lb, rounded DOWN to one decimal
 * (matches Waves palm canopy chart: 6=0.3, 8=0.6, 10=0.9, 12=1.3, 14=1.8, 16=2.4, 18=3.0, 20=3.8).
 * Uses scheduled product (LESCO 0-0-16 #510513 for summer/blackout, LESCO 8-0-12 #511542 otherwise).
 */
function calculatePalmCanopy({ canopyWidthFt = 0, season = null, product = null } = {}) {
  const w = positiveNum(canopyWidthFt);
  if (!w) return { error: 'Enter palm canopy width in feet.' };
  const amountLb = floorTenth((w * w) / 105);
  const isSummer = String(season || '').toLowerCase() === 'summer';
  const selectedProduct = product
    || (isSummer ? 'LESCO 0-0-16 #510513 (Summer / Blackout)' : null);
  return {
    product: selectedProduct,
    canopyWidthFt: w,
    amountLb,
    formula: 'canopy width × canopy width ÷ 105 (rounded down to 0.1 lb)',
    note: 'Use LESCO 8-0-12 #511542 in non-blackout windows or LESCO 0-0-16 #510513 for summer / blackout feeding. Never pile at trunk; keep 10 ft from water.',
  };
}

/**
 * Tree & Shrub Bed Granular calculator: 13-0-13, 8-0-12, Snapshot 2.5 TG.
 */
function calculateBedGranular({ bedSqft = 0, productKey = '13-0-13' } = {}) {
  const sqft = positiveNum(bedSqft);
  const key = typeof productKey === 'string' ? productKey.trim() : '';
  const spec = Object.hasOwn(BED_GRANULAR_PRODUCTS, key) ? BED_GRANULAR_PRODUCTS[key] : null;
  if (!sqft || !spec) return { error: 'Enter bed sq ft and a valid bed granular product.' };

  if (spec.ratePer100Sqft) {
    const amountLb = round((sqft / 100) * spec.ratePer100Sqft, 2);
    return { productKey: key, product: spec.name, bedSqft: Math.round(sqft), amountLb, amountLbMax: amountLb, unit: spec.unit, note: spec.note };
  }
  const amountLb = round((sqft / 1000) * spec.ratePer1000Min, 2);
  const amountLbMax = round((sqft / 1000) * spec.ratePer1000Max, 2);
  return { productKey: key, product: spec.name, bedSqft: Math.round(sqft), amountLb, amountLbMax, unit: spec.unit, note: spec.note };
}

function calculateMeritDrench(spec, treeDbhIn, shrubHeightFt) {
  const dbh = positiveNum(treeDbhIn) || 0;
  const height = positiveNum(shrubHeightFt) || 0;
  if (!dbh && !height) return { error: 'Enter tree trunk diameter (DBH in) or shrub height (ft).' };
  const units = dbh || height;
  const warnings = dbh >= 15 ? ['Trees >=15 in DBH have separate borer directions on the Merit 2F label.'] : [];
  return {
    productKey: 'merit_2f',
    product: spec.name,
    amount: round(units * spec.ozPerUnitMin, 2),
    amountMax: round(units * spec.ozPerUnitMax, 2),
    unit: spec.unit,
    warnings,
    note: spec.note,
  };
}

function calculateZylamDrench(spec, treeDbhIn, shrubHeightFt) {
  const dbh = positiveNum(treeDbhIn) || 0;
  const height = positiveNum(shrubHeightFt) || 0;
  if (dbh > 0) {
    return { error: 'Zylam soil drench is for single shrubs and sagos dosed by height (0.18–0.4 fl oz/ft) — never by trunk diameter (3–5x overdose).' };
  }
  if (!height) return { error: 'Enter shrub or sago height in feet (soil to frond tip for sagos). Single plants only — never hedges.' };
  return {
    productKey: 'zylam',
    product: spec.name,
    amount: round(height * spec.shrubOzPerFtMin, 2),
    amountMax: round(height * spec.shrubOzPerFtMax, 2),
    unit: spec.unit,
    warnings: ['Single shrubs and sagos only (never hedges). Mix in at least 1 qt water per ft of height on moist soil.'],
    note: spec.note,
  };
}

/**
 * Safari 20 SG: grams by trunk (trees, palms) or height (shrubs, sagos). With the bed area given, it
 * warns when even the lowest dose is over the label's yearly amount for those beds.
 */
function calculateSafariDrench(spec, { treeDbhIn, shrubHeightFt, bedSqft }) {
  const dbh = positiveNum(treeDbhIn) || 0;
  const height = positiveNum(shrubHeightFt) || 0;
  if (!dbh && !height) return { error: 'Enter tree or palm trunk diameter (DBH in), or shrub or sago height (ft).' };
  const trunkMin = dbh >= spec.bigTrunkIn ? spec.gramsPerBigDbhInMin : spec.gramsPerDbhInMin;
  const amount = round(dbh ? dbh * trunkMin : height * spec.gramsPerFtMin, 1);
  const amountMax = round(dbh ? dbh * spec.gramsPerDbhInMax : height * spec.gramsPerFtMax, 1);
  const yearly = round((SAFARI_CAP.perAcreYear * (positiveNum(bedSqft) || 0)) / SQFT_PER_ACRE, 1);
  const warnings = [yearly
    ? `The label allows ${yearly} g a year on these beds, less any Safari or Zylam already used.`
    : 'Check the bed area: the label allows 28.1 g per 1,000 sq ft a year, shared with Zylam.'];
  if (yearly && amount > yearly) warnings.unshift('Do not apply: the lowest dose is over the yearly limit for these beds.');
  return {
    productKey: 'safari',
    product: spec.name,
    amount,
    amountMax,
    unit: spec.unit,
    teaspoons: [round(amount / spec.gramsPerLevelTsp, 1), round(amountMax / spec.gramsPerLevelTsp, 1)],
    warnings,
    note: spec.note,
  };
}

function calculateSequestarDrench(spec, treeDbhIn, bedSqft) {
  const dbh = positiveNum(treeDbhIn) || 0;
  const sqft = positiveNum(bedSqft) || 0;
  if (!dbh && !sqft) return { error: 'Enter trunk diameter (in) or bed sq ft for Sequestar.' };
  const amount = dbh ? round(dbh * spec.ozPerDbhIn, 2) : round((sqft / 100) * spec.ozPer100SqftMax, 2);
  return { productKey: 'sequestar', product: spec.name, amount, amountMax: amount, unit: spec.unit, warnings: [], note: spec.note };
}

/**
 * Tree & Shrub Soil Drench calculator: Merit 2F, Zylam, Safari, Sequestar.
 */
function calculateSoilDrench({ productKey = 'merit_2f', treeDbhIn = 0, shrubHeightFt = 0, bedSqft = 0 } = {}) {
  const key = typeof productKey === 'string' ? productKey.trim() : '';
  const spec = Object.hasOwn(SOIL_DRENCH_PRODUCTS, key) ? SOIL_DRENCH_PRODUCTS[key] : null;
  if (!spec) return { error: 'Pick Merit 2F, Zylam, Safari, or Sequestar.' };
  if (key === 'merit_2f') return calculateMeritDrench(spec, treeDbhIn, shrubHeightFt);
  if (key === 'zylam') return calculateZylamDrench(spec, treeDbhIn, shrubHeightFt);
  if (key === 'safari') return calculateSafariDrench(spec, { treeDbhIn, shrubHeightFt, bedSqft });
  return calculateSequestarDrench(spec, treeDbhIn, bedSqft);
}

function classifyStopKind(serviceType) {
  const s = String(serviceType || '').toLowerCase();
  if (/assessment|inspect|consult|walkthrough|estimate/.test(s)) return 'other';
  if (/tree|shrub|ornamental|palm/.test(s)) return 'tree_shrub';
  if (/lawn|turf|weed|fert|chinch|fungus|sedg/.test(s)) return 'lawn';
  if (/mosquito/.test(s)) return 'mosquito';
  if (/termite|wdo|pre-?treat|slab/.test(s)) return 'termite';
  if (/pest|roach|cockroach|flea|bed\s*bug|ant|spider|wasp|hornet|bee|silverfish|tick/.test(s)) return 'pest';
  return 'other';
}

function parseDateParam(rawDate) {
  if (!rawDate) return etDateString(new Date());
  const text = String(rawDate).trim();
  return validCalendarDate(text) ? text : null;
}

function normAddr(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function stopMatchesPrimaryProperty(stop) {
  const svcAddr = normAddr(stop.service_address_line1);
  if (!svcAddr) return true;
  const custAddr = normAddr(stop.customer_address_line1);
  return Boolean(custAddr && svcAddr === custAddr);
}

function buildStopServiceLines(stops) {
  const map = {};
  for (const stop of stops || []) {
    const kind = classifyStopKind(stop.service_type);
    if (kind === 'other') continue;
    if (stop.id) {
      map[String(stop.id)] = kind;
      map[`row:${stop.id}`] = kind;
    }
    if (stop.visit_id && !map[`visit:${stop.visit_id}`]) {
      map[`visit:${stop.visit_id}`] = kind;
    }
  }
  return map;
}

function summarizeStops(stops) {
  const counts = { lawn: 0, tree_shrub: 0, pest: 0, mosquito: 0, termite: 0, other: 0 };
  let totalLawnSqft = 0;
  let missingLawnSqftStops = 0;
  let northPortLawnStops = 0;

  for (const stop of stops) {
    const kind = classifyStopKind(stop.service_type);
    counts[kind] += 1;
    if (kind === 'lawn') {
      const sqft = stopMatchesPrimaryProperty(stop) ? Number(stop.turf_lawn_sqft || 0) : 0;
      if (sqft > 0) totalLawnSqft += sqft;
      else missingLawnSqftStops += 1;
      if (/north\s*port/i.test(String(stop.service_city || stop.city || ''))) northPortLawnStops += 1;
    }
  }
  return { counts, totalLawnSqft, missingLawnSqftStops, northPortLawnStops };
}

function buildRouteWarnings({ counts, missingLawnSqftStops, northPortLawnStops }) {
  const warnings = [];
  if (northPortLawnStops > 0) {
    warnings.push(`${northPortLawnStops} North Port lawn stop(s) on today's route — check Apr 1–Sep 30 nitrogen/phosphorus fertilizer blackout rules.`);
  }
  if (missingLawnSqftStops > 0) {
    warnings.push(`${missingLawnSqftStops} lawn stop(s) have no recorded turf sq ft — Tank #1 load excludes unmeasured lawns.`);
  }
  if (counts.tree_shrub > 0) {
    warnings.push(`${counts.tree_shrub} Tree & Shrub stop(s) scheduled — bring FlowZone #2 or #3 (never #1), no 110-gal tank unless it is a separately quoted tree job.`);
  }
  return warnings;
}

const NON_SELECTIVE_RE = /\b(roundup|quik\s*pro|ranger\s*pro|glyphosate|diquat)\b/i;
const FUSILADE_RE = /\bfusilade\b|fluazifop/i;
const VENDRA_RE = /\bvendra\b/i;
const RECOGNITION_RE = /\brecognition\b/i;

const productText = (p) => `${p?.name || ''} ${p?.active_ingredient || ''}`;
const isHerbicideProduct = (p) => /\bherbicide\b/i.test(String(p?.category || '')) || NON_SELECTIVE_RE.test(productText(p));

function summarizeTankProducts(products) {
  const list = Array.isArray(products) ? products.filter(Boolean) : [];
  return {
    hasNonSelective: list.some((p) => NON_SELECTIVE_RE.test(productText(p))),
    hasHerbicide: list.some(isHerbicideProduct),
    hasVendra: list.some((p) => VENDRA_RE.test(productText(p))),
    hasFusilade: list.some((p) => FUSILADE_RE.test(productText(p)) && !VENDRA_RE.test(productText(p))),
    hasRecognition: list.some((p) => RECOGNITION_RE.test(String(p.name || ''))),
    surfactantLine: list.map((p) => surfactantWarning(p, list)).find(Boolean) || null,
  };
}

const NON_HERBICIDE_ROLES = new Set(['tree_shrub', 'pest_exterior', 'pest_interior']);

const SPRAYER_WARNING_CHECKS = [
  {
    code: 'non_selective_sprayer_mismatch',
    when: (rig, f) => f.hasNonSelective && rig && rig.role !== 'non_selective',
    message: (rig) => `Non-selective herbicide does not belong in ${rig.name} — use a dedicated non-selective sprayer only.`,
  },
  {
    code: 'herbicide_in_non_herbicide_rig',
    when: (rig, f) => f.hasHerbicide && rig && NON_HERBICIDE_ROLES.has(rig.role),
    message: (rig) => `Herbicide selected for ${rig.name} — never put herbicides in pest, interior, or tree/shrub tanks.`,
  },
  {
    code: 'fusilade_without_recognition',
    when: (rig, f) => f.hasFusilade && !f.hasRecognition && rig?.role === 'lawn',
    message: () => 'Fusilade II without Recognition injures St. Augustine. Mix only with Recognition in a dedicated sprayer.',
  },
  {
    // The same active as Fusilade II, but its label has no St. Augustine use, so Recognition does not make it right for a lawn.
    code: 'vendra_beds_only',
    when: (rig, f) => f.hasVendra && rig?.role === 'lawn',
    message: () => 'Vendra II is for landscape beds only. Its label has no St. Augustine lawn use, with or without Recognition.',
  },
  {
    code: 'surfactant',
    when: (_rig, f) => Boolean(f.surfactantLine),
    message: (_rig, f) => f.surfactantLine,
  },
];

/**
 * Warning-only sprayer-mismatch and tank-mix compatibility check for active
 * Waves chemical rigs (never blocks job completion; owner ruling 2026-11-26).
 */
function checkSprayerCompatibility(rigId, products = []) {
  const rig = ACTIVE_CHEMICAL_RIGS.find((r) => r.id === rigId) || null;
  const flags = summarizeTankProducts(products);
  const warnings = SPRAYER_WARNING_CHECKS
    .filter((check) => check.when(rig, flags))
    .map((check) => ({ code: check.code, severity: 'warning', message: check.message(rig, flags) }));
  return { ok: warnings.length === 0, rigId: rigId || null, rigName: rig?.name || null, warnings };
}

async function loadSprayerCompatibility(conn, rigId, cleanIds) {
  if (!rigId || !cleanIds.length || typeof conn !== 'function') return null;
  const selected = await conn('products_catalog').whereIn('id', cleanIds).select('id', 'name', 'category', 'active_ingredient').catch(() => []);
  return checkSprayerCompatibility(rigId, selected);
}

/**
 * Stateless morning route mix summary for a technician's own stops on `date`.
 * Reads today's live stops and active customer_turf_profiles.lawn_sqft,
 * sizes Tank #1 strictly from measured lawn stops (T&S stops use no tank),
 * and checks mix safety for any requested productIds (warning-only).
 */
async function buildRouteMixPlan(conn, { technicianId, date = null, productIds = [], rigId = null } = {}) {
  const targetDate = parseDateParam(date);
  if (!targetDate) {
    const err = new Error('date must be a valid calendar date (YYYY-MM-DD)');
    err.statusCode = 400;
    throw err;
  }

  let stops = [];
  if (technicianId) {
    const query = conn('scheduled_services')
      .leftJoin('customers', 'customers.id', 'scheduled_services.customer_id')
      .leftJoin('customer_turf_profiles as ctp', function activeTurfJoin() {
        this.on('ctp.customer_id', '=', 'scheduled_services.customer_id')
          .andOnVal('ctp.active', '=', true);
      })
      .where('scheduled_services.technician_id', technicianId)
      .where('scheduled_services.scheduled_date', targetDate)
      .whereNotNull('scheduled_services.customer_id');

    const rows = await liveStops(query, conn, 'scheduled_services.')
      .orderByRaw(DAY_PLAN_ORDER)
      .select(
        'scheduled_services.id',
        'scheduled_services.visit_id',
        'scheduled_services.service_type',
        'scheduled_services.status',
        'scheduled_services.window_start',
        'scheduled_services.service_address_line1',
        'scheduled_services.service_address_city as service_city',
        'ctp.lawn_sqft as turf_lawn_sqft',
        'customers.address_line1 as customer_address_line1',
        'customers.city'
      );
    stops = Array.isArray(rows) ? rows : [];
  }

  const summary = summarizeStops(stops);
  const tank1Gal = round((summary.totalLawnSqft / 1000) * 2.0, 1);
  const pestFlowZoneGal = round(summary.counts.pest * 1.5, 1);
  const pestBgGal = round(summary.counts.pest * 0.25, 2);

  let mixSafety = null;
  const cleanIds = [...new Set((productIds || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))];
  const maxCheck = Number(mixRules.MAX_CHECK) || 10;
  if (cleanIds.length > maxCheck) {
    const err = new Error(`Pick at most ${maxCheck} products for a mix check.`);
    err.statusCode = 400;
    throw err;
  }
  if (cleanIds.length >= 2) {
    mixSafety = await mixRules.checkMix(cleanIds);
  }
  const sprayerCompatibility = await loadSprayerCompatibility(conn, rigId, cleanIds);

  return {
    date: targetDate,
    stopCount: stops.length,
    stopServiceLines: buildStopServiceLines(stops),
    counts: summary.counts,
    totalLawnSqft: Math.round(summary.totalLawnSqft),
    missingLawnSqftStops: summary.missingLawnSqftStops,
    estimatedRigLoads: {
      tank_110_1: { gallons: tank1Gal, fullTanks: round(tank1Gal / 110, 2), carrierGalPer1000: 2.0 },
      tank_110_2: { gallons: null, fullTanks: null, carrierGalPer1000: 4.0 },
      flowzone_4_gal: { gallons: pestFlowZoneGal, fills: Math.ceil(pestFlowZoneGal / 4) || 0 },
      bg_1_gal: { gallons: pestBgGal, fills: Math.ceil(pestBgGal / 1) || 0 },
    },
    activeRigs: ACTIVE_CHEMICAL_RIGS,
    walesOrder: WALES_MIX_STEPS,
    treeShrubMixingOrder: TREE_SHRUB_MIXING_ORDER,
    rinsateRules: LEFTOVER_RINSATE_RULES,
    routeWarnings: buildRouteWarnings(summary),
    mixSafety,
    ...(sprayerCompatibility ? { sprayerCompatibility } : {}),
    calculators: {
      bedGranularProducts: BED_GRANULAR_PRODUCTS,
      soilDrenchProducts: SOIL_DRENCH_PRODUCTS,
      spreaderCatalog: spreaderCatalog(),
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
    .select('id', 'name', 'category', 'active_ingredient', 'epa_reg_number', 'signal_word', 'sds_url', 'label_url', 'tech_selectable', 'inventory_on_hand');

  // One hidden from technicians stays while it has a safety sheet or stock: someone may need it in an emergency.
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row.tech_selectable !== false || row.sds_url || Number(row.inventory_on_hand) > 0);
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
    missingSdsCount: products.filter((p) => !p.sdsUrl).length,
    emergency: {
      ...EMERGENCY_CONTACTS,
      ...resolveFieldLeadContact(),
    },
    products,
  };
}

module.exports = {
  ACTIVE_CHEMICAL_RIGS,
  WALES_MIX_STEPS,
  TREE_SHRUB_MIXING_ORDER,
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
  checkSprayerCompatibility,
  buildSdsIndex,
  parseDateParam,
};
