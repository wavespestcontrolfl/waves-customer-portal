'use strict';

/**
 * Warn-only yearly chemical sum checks (owner ruling 2026-11-26: safety alerts
 * NEVER block or hide products).
 *
 * Covers three multi-product / rolling-window label caps not enforced as
 * shared active-ingredient rows in product_limits:
 *   1. Turf bifenthrin 7.9% (LESCO Crosscheck Plus EPA 10404-120 + Atticus
 *      Talak 7.9 F EPA 91234-145): 0.23 lb ai/acre/yr = 1.0 fl oz / 1,000 sq ft
 *      per calendar year, excluding structural pest / mosquito / non-turf sprays. A lawn spot or fire ant mound recorded in ounces
 *      with no area counts over the whole lawn.
 *   2. Combined sulfentrazone (Blindside 101563-327 / 279-3411 at 0.23 oz/1,000,
 *      Dismiss 101563-284 / 279-3295 at 0.2755 fl oz/1,000, Dismiss NXT
 *      101563-315 / 279-3459 at 0.35 fl oz/1,000): 0.375 lb ai/acre/yr shared
 *      turf cap across formulations, over a rolling 365 days.
 *   3. Snapshot 2.5TG (EPA 62719-175) + its generic Quali-Pro T/I 2.5 G (EPA 53883-435): 600 lb/acre = 13.774 lb / 1,000 sq ft
 *      over a rolling 365-day window across scheduled T&S, manual T&S, and
 *      area_addon_bed_pre_emergent applications.
 *
 *   4. A brand and its generic with the same active, strength and yearly label cap (samePairFamily below).
 *   5. Clothianidin on lawns (Arena 50 WDG, Arena 0.25G, Aloft LC G): 0.4 lb per acre over a rolling 365 days, read at the
 *      closeout for the office only.
 *
 * And the yearly AMOUNT of the weed-spot products (Celsius WG; Certainty and Atticus Sertay together) over 365 days: the ounces
 * recorded on the lawn against the label's yearly maximum for that lawn's size. A weed spot is recorded in gallons with no area
 * (owner 2026-12-21), so its rate per 1,000 sq ft says nothing about what the lawn took; the amount does.
 *
 * And outside pest sprays (Demand + Cyzmic, Scion, Temprid FX): the year's amounts on a home against a yearly maximum by area.
 *
 * Every finding returned by this module is a WARNING/INFO entry only; callers
 * append exclusively to `results.warnings` and never to `results.blocks`.
 */

const logger = require('./logger');
const { etCalendarDayOf } = require('../utils/datetime-et');
const { savepointScope } = require('../utils/savepoint-read');
const { convertInventoryQuantity } = require('./inventory-units');
const { worstPropertyTotal } = require('../utils/property-counts');
const { flOzAmount } = require('../../shared/taurus-concentration.cjs');
const AREA_SCOPES = require('../../shared/treatment-area-scopes.json');

const APPROACHING_SHARE = 0.75;
const ROLLING_365_DAYS = 365;
const SNAPSHOT_CAP_LB_PER_1000 = 600 / 43.56;
const SNAPSHOT_FALLBACK_LB_PER_1000 = 4.6;

const epaTokenPattern = (regs) => new RegExp(`(?:^|[^0-9])(?:${regs.map((r) => r.replace('-', '\\-')).join('|')})(?:[^0-9]|$)`, 'i');

const TURF_BIFENTHRIN_FAMILY = {
  key: 'turf_bifenthrin',
  label: 'turf bifenthrin 7.9%',
  capSummary: '1.0 fl oz/1,000 sq ft (0.23 lb ai/A/yr)',
  window: 'calendar',
  turfOnly: true,
  // A lawn spot or a fire ant mound is recorded in ounces, with no area: those ounces count over the whole lawn (owner 2027-01-01).
  spreadOverLawn: true,
  readsServiceProducts: true,
  members: [
    {
      key: 'bifenthrin_79',
      epaRegs: ['10404-120', '91234-145'],
      epaRe: epaTokenPattern(['10404-120', '91234-145']),
      nameRe: /\b(?:cross-?check\s*plus|talak\s*7\.9)\b/i,
      sqlNamePattern: '\\y(?:cross-?check\\s*plus|talak\\s*7\\.9)\\y',
      cap: 1.0,
      unit: 'fl_oz',
      useCatalogDefaultFallback: false,
      fallbackRate: null,
    },
  ],
};

const SULFENTRAZONE_FAMILY = {
  key: 'sulfentrazone',
  label: 'combined sulfentrazone (Blindside + Dismiss / Dismiss NXT)',
  capSummary: '0.375 lb ai/A/yr',
  // Sulfentrazone 4SC Select's label counts 12 months from the first application, so a December spray still counts in January.
  window: 'rolling365',
  turfOnly: false,
  readsServiceProducts: false,
  members: [
    {
      key: 'blindside',
      epaRegs: ['101563-327', '279-3411'],
      epaRe: epaTokenPattern(['101563-327', '279-3411']),
      nameRe: /\bblindside\b/i,
      sqlNamePattern: '\\yblindside\\y',
      cap: 0.23,
      unit: 'oz',
      useCatalogDefaultFallback: true,
      fallbackRate: null,
    },
    {
      key: 'dismiss_nxt',
      epaRegs: ['101563-315', '279-3459'],
      epaRe: epaTokenPattern(['101563-315', '279-3459']),
      nameRe: /\bdismiss\s*nxt\b/i,
      sqlNamePattern: '\\ydismiss\\s*nxt\\y',
      cap: 0.35,
      unit: 'fl_oz',
      useCatalogDefaultFallback: true,
      fallbackRate: null,
    },
    {
      key: 'dismiss',
      // Sulfentrazone 4SC Select (89442-36) is the same strength under the same 12 fl oz per acre limit.
      epaRegs: ['101563-284', '279-3295', '89442-36'],
      epaRe: epaTokenPattern(['101563-284', '279-3295', '89442-36']),
      nameRe: /\bdismiss\b(?!\s*nxt\b)|\bsulfentrazone\s*4\s*sc\b/i,
      sqlNamePattern: '\\y(?:dismiss|sulfentrazone\\s*4\\s*sc)\\y',
      cap: 0.2755,
      unit: 'fl_oz',
      useCatalogDefaultFallback: true,
      fallbackRate: null,
    },
  ],
};

const SNAPSHOT_ROLLING_FAMILY = {
  key: 'snapshot_2_5tg',
  label: 'Snapshot 2.5TG + Quali-Pro T/I rolling 365-day mass',
  capSummary: '13.77 lb/1,000 sq ft (600 lb/A in 365 days)',
  window: 'rolling365',
  turfOnly: false,
  readsServiceProducts: true,
  members: [
    {
      key: 'snapshot',
      epaRegs: ['62719-175', '53883-435'],
      epaRe: epaTokenPattern(['62719-175', '53883-435']),
      nameRe: /\b(?:snapshot|quali-?pro\s*t\/i)\b/i,
      sqlNamePattern: '\\y(?:snapshot|quali-?pro\\s*t/i)\\y',
      cap: SNAPSHOT_CAP_LB_PER_1000,
      unit: 'lb',
      useCatalogDefaultFallback: false,
      fallbackRate: SNAPSHOT_FALLBACK_LB_PER_1000,
    },
  ],
};

// A brand and its generic: same active, same strength, same yearly cap on both labels, so their doses add up.
const samePairFamily = (key, label, { cap, unit, capSummary, window = 'calendar', turfOnly = false }, epaRegs, names) => ({
  key,
  label,
  capSummary,
  window,
  turfOnly,
  readsServiceProducts: true,
  members: [{
    key, epaRegs, epaRe: epaTokenPattern(epaRegs), nameRe: new RegExp(`\\b(?:${names})\\b`, 'i'), sqlNamePattern: `\\y(?:${names})\\y`, cap, unit,
    useCatalogDefaultFallback: true, fallbackRate: null,
  }],
});
// All three labels: 0.5 lb of chlorantraniliprole per acre a year from any product. Acelepryn and Asenra hold 1.67 lb per gallon,
// Acelepryn Xtra 0.835, so an ounce of Xtra counts half.
const chlorantraniliprole = (key, cap, epaRegs, names) => samePairFamily(key, '', { cap, unit: 'fl_oz' }, epaRegs, names).members[0];
const CHLORANTRANILIPROLE_FAMILY = {
  ...samePairFamily('chlorantraniliprole', 'Acelepryn + Asenra + Acelepryn Xtra', { capSummary: '0.5 lb ai/A a year' }, [], ''),
  members: [
    chlorantraniliprole('acelepryn_xtra', 76.6 / 43.56, ['100-1680'], 'acelepryn\\s+xtra'),
    chlorantraniliprole('acelepryn', 38.3 / 43.56, ['100-1489', '91234-365'], 'acelepryn(?!\\s+xtra)|asenra'),
  ],
};
// All three labels: 0.4 lb of clothianidin per acre a year from any product ("per year" and "per season", never a calendar year, so
// 365 days). Read 2026-12-26: Arena 50 WDG 059639-00152 (12.8 oz an acre), Arena 0.25G 059639-00157-20260612 (160 lb an acre), Aloft
// LC G 059639-00215-20151228 (160 lb an acre, printed as 3.6 lb per 1,000 sq ft, the lower of the two). Crossfire is indoors only.
// Arena 50's 0.294 is the same rounded maximum its own cap uses (config/lawn-v13-count-caps.js), so a full label year is at it, not over.
// `closeoutOnly`: read once the visit is recorded, for the office (tallyForRecord); the screens a technician sees before spraying are
// unchanged (owner 2026-12-26, open).
const clothianidin = (key, cap, unit, epaRegs, names) => samePairFamily(key, '', { cap, unit }, epaRegs, names).members[0];
const CLOTHIANIDIN_FAMILY = {
  ...samePairFamily('clothianidin', 'all clothianidin (Arena 50 WDG, Arena 0.25G, Aloft LC G)', { capSummary: '0.4 lb clothianidin per acre a year', window: 'rolling365', turfOnly: true }, [], ''),
  closeoutOnly: true,
  when: 'within 365 days',
  members: [
    // One with no readable amount counts as the old full-year rate, as its own cap counts it.
    { ...clothianidin('arena_50_wdg', 0.294, 'oz', ['59639-152'], 'arena\\s*(?:s\\.?\\s*e\\.?\\s*)?50'), unreadableRate: 0.29 },
    clothianidin('arena_025_g', 160 / 43.56, 'lb', ['59639-157', '66330-70'], 'arena\\s*0?\\.25\\s*g'),
    clothianidin('aloft_lc_g', 3.6, 'lb', ['59639-215', '66330-368'], 'aloft\\s*lc\\s*g'),
  ],
};
const GENERIC_PAIR_FAMILIES = [
  samePairFamily('mesotrione_40', 'Tenacity + Torocity', { cap: 16 / 43.56, unit: 'fl_oz', capSummary: '16 fl oz/A a year' }, ['100-1267', '91234-75'], 'tenacity|torocity'),
  samePairFamily('azoxystrobin_50_wdg', 'Heritage WDG + Azoxy 50WDG + Strobe 50WG', { cap: 160 / 43.56, unit: 'oz', capSummary: '10 lb/A a year' }, ['100-1093', '89442-35', '53883-343'], 'heritage\\s*wdg|azoxy\\s*50\\s*wdg|strobe\\s*50\\s*wg'),
  samePairFamily('fludioxonil_sc', 'Medallion SC + Fludioxonil SC', { cap: 6, unit: 'fl_oz', capSummary: '6 fl oz/1,000 sq ft a year' }, ['100-1448', '42750-255'], 'medallion\\s*sc|fludioxonil\\s*sc'),
  // SedgeHammer's label counts a 12-month period, Halo's and Empero's a season.
  samePairFamily('halosulfuron_75', 'SedgeHammer 75% + Halo 75WDG + Empero', { cap: (16 / 3) / 43.56, unit: 'oz', capSummary: '5 1/3 oz/A in 12 months', window: 'rolling365' }, ['81880-1', '89442-34', '91234-31'], 'empero(?!\\s*q)|halo\\s*75\\s*wdg|sedgehammer\\s*(?:halosulfuron-methyl\\s*)?75'),
  CHLORANTRANILIPROLE_FAMILY,
  CLOTHIANIDIN_FAMILY,
  // Lawn only: tree and shrub drenches are measured by trunk or height, and tree-shrub-neonic-ledger.js counts those.
  samePairFamily('imidacloprid_2f', 'Merit 2F + LESCO Bandit 2F + Quali-Pro Imidacloprid 2F on lawns', { cap: 25.6 / 43.56, unit: 'fl_oz', capSummary: '1.6 pt/A a year', turfOnly: true }, ['101563-60', '432-1312', '53883-514'], '(?:merit|bandit|imidacloprid)\\s*2\\s*f'),
  samePairFamily('myclobutanil_20ew', 'Gravex + Eagle 20EW + Quali-Pro Myclobutanil', { cap: 13.8, unit: 'fl_oz', capSummary: '13.8 fl oz/1,000 sq ft a year' }, ['91234-283', '62719-463', '53883-431'], 'gravex|eagle\\s*20\\s*ew|myclobutanil\\s*20\\s*ew'),
  samePairFamily('bifenazate_sc', 'Floramite + Bifenamite 2SC', { cap: 32 / 43.56, unit: 'fl_oz', capSummary: '32 fl oz/A a year' }, ['70506-537', '400-508', '42750-320'], 'floramite|bifenamite'),
  samePairFamily('trinexapac_1ec', 'Primo Maxx + T-Nex', { cap: 7, unit: 'fl_oz', capSummary: '7 fl oz/1,000 sq ft a year' }, ['100-937', '53883-353'], 'primo\\s*maxx|t-?nex'),
  samePairFamily('azoxy_propiconazole_g', 'Headway G + AzProp G Select', { cap: 19.2, unit: 'lb', capSummary: '19.2 lb/1,000 sq ft a year' }, ['100-1378', '89442-53'], 'headway\\s*g|azprop\\s*g'),
  samePairFamily('hexythiazox_1l', 'Hexygon IQ + Hexamite 1AQ', { cap: 24 / 43.56, unit: 'fl_oz', capSummary: '24 fl oz/A a year' }, ['10163-365', '89442-59'], 'hexygon\\s*iq|hexamite'),
  samePairFamily('paclobutrazol_2sc', 'Shortstop 2SC + Tide Paclo 2SC', { cap: 128 / 43.56, unit: 'fl_oz', capSummary: '1 gal/A a year' }, ['62097-34', '80697-4'], 'shortstop\\s*2\\s*sc|tide\\s*paclo'),
  samePairFamily('chlorothalonil_720', 'Manicure 6FL + Chlorothalonil 720', { cap: 768 / 43.56, unit: 'fl_oz', capSummary: '6 gal/A a year' }, ['60063-7', '53883-310'], 'manicure\\s*6\\s*fl|chlorothalonil\\s*720'),
  // Both labels: 1.125 lb of fluazifop per acre a year from any product, 72 fl oz of either.
  samePairFamily('fluazifop', 'Fusilade II + Vendra II', { cap: 72 / 43.56, unit: 'fl_oz', capSummary: '72 fl oz/A a year' }, ['100-1084', '91234-309'], 'fusilade|vendra'),
];

// Caps in oz of product per 1,000 sq ft in 365 days. Celsius label: "7.4 oz (210 g) of product per acre (0.17 oz or 4.8 g of product
// per 1,000 sq ft) per year (365 days)". Sulfosulfuron: 2.5 oz per acre, the figure config/lawn-v13-count-caps.js already carries.
const lawnAmountFamily = (key, cap, epaRegs, names) => ({
  key,
  basis: 'lawnAmount',
  window: 'rolling365',
  readsServiceProducts: true,
  members: [{
    key, epaRegs, epaRe: epaTokenPattern(epaRegs), nameRe: new RegExp(`\\b(?:${names})\\b`, 'i'), sqlNamePattern: `\\y(?:${names})\\y`, cap, unit: 'oz',
  }],
});
const CELSIUS_AMOUNT_FAMILY = lawnAmountFamily('celsius_lawn_amount', 0.17, ['101563-141', '432-1507'], 'celsius\\s*wg');
const SULFOSULFURON_AMOUNT_FAMILY = lawnAmountFamily('sulfosulfuron_lawn_amount', 0.0573, ['59639-226', '91234-120'], 'certainty|sertay');

// Outside pest sprays, fl oz per 1,000 sq ft in a calendar year (owner 2026-12-24). Demand's label sets its maximum for all uses;
// Cyzmic (the same active and strength), Scion and Temprid print theirs for some uses only, and Waves holds the home to it as well.
const bandAmountFamily = (key, label, cap, epaRegs, names) => ({
  ...samePairFamily(key, label, { cap, unit: 'fl_oz', capSummary: `${cap} fl oz/1,000 sq ft a year` }, epaRegs, names), basis: 'bandAmount', capName: 'yearly maximum',
});
const BAND_AMOUNT_FAMILIES = [
  bandAmountFamily('lambda_cyhalothrin_band', 'Demand CS + Cyzmic CS', 1.2, ['100-1066', '53883-389'], 'demand\\s*cs|cyzmic'),
  bandAmountFamily('scion_band', 'Scion', 1.05, ['101563-363'], 'scion'),
  bandAmountFamily('temprid_band', 'Temprid FX', 0.73, ['101563-165'], 'temprid'),
];

const FAMILIES = [TURF_BIFENTHRIN_FAMILY, SULFENTRAZONE_FAMILY, SNAPSHOT_ROLLING_FAMILY, ...GENERIC_PAIR_FAMILIES, CELSIUS_AMOUNT_FAMILY, SULFOSULFURON_AMOUNT_FAMILY, ...BAND_AMOUNT_FAMILIES];

const NON_TURF_METHOD_RE = /\b(?:perimeter|crack|crevice|interior|dust|bait|mist|fog|trench|sub[- ]?slab|pre[- ]?slab|inject|injection|void)\b/i;
const TURF_CONTEXT_RE = /\b(?:lawn|turf|grass|sod|chinch|armyworm|army\s+worm|lawn\s+insect|fire\s+ant\s+yard)\b/i;
const NON_TURF_CONTEXT_RE = /\b(?:pest\s+control|pest|mosquito|termite|termiticide|wdo|rodent|wildlife|bee|wasp|flea|tick|bed\s*bug|cockroach|roach|tree\s*(?:&|\s)\s*shrub|palm|general\s+pest|quarterly|bi-?monthly|monthly)\b/i;
const PER_GALLON_UNIT_RE = /\/\s*(?:100\s*)?gal(?:lon)?s?$/i;

const pct = (share) => Math.round(share * 1000) / 10;
const normalizeWords = (parts) => parts.map((v) => String(v || '').replace(/_/g, ' ').trim()).filter(Boolean).join(' ');

function matchMember(family, candidate) {
  if (!candidate) return null;
  const epa = String(candidate.epa_reg_number || candidate.epa_registration_number || candidate.sp_epa_reg_number || '').trim();
  if (epa) {
    const byEpa = family.members.find((m) => m.epaRe.test(epa));
    if (byEpa) return byEpa;
  }
  const name = String(candidate.name || candidate.product_name || candidate.sp_product_name || '').trim();
  if (!name) return null;
  return family.members.find((m) => m.nameRe.test(name)) || null;
}

function matchChemicalSumFamily(product) {
  for (const family of FAMILIES) {
    const member = matchMember(family, product);
    if (member) return { family, member };
  }
  return null;
}

function isNonTurfCheckContext(opts = {}) {
  if (!opts) return false;
  if (opts.nonTurf === true) return true;
  const combined = normalizeWords([opts.serviceLine, opts.serviceCategory, opts.serviceKey, opts.serviceType]);
  // A lawn spot is entered by the gallon too.
  if (TURF_CONTEXT_RE.test(combined)) return false;
  if (opts.proposed && PER_GALLON_UNIT_RE.test(String(opts.proposed.unit ?? opts.proposed.rateUnit ?? '').trim())) return true;
  if (!combined) return false;
  return NON_TURF_CONTEXT_RE.test(combined);
}

function isNonTurfApplicationRow(row) {
  // A lawn add-on recorded on a pest visit went on the lawn.
  if (TURF_CONTEXT_RE.test(normalizeWords([row.area_addon_key]))) return false;
  const method = normalizeWords([row.application_method, row.sp_application_method]);
  if (method && NON_TURF_METHOD_RE.test(method)) return true;
  const svcText = normalizeWords([
    row.service_category_snapshot,
    row.service_line,
    row.service_key_snapshot,
    row.ss_service_type,
    row.sr_service_type,
  ]);
  // A lawn visit's weed or insect spot is recorded by the gallon too (its strength), and still went on the lawn.
  if (TURF_CONTEXT_RE.test(svcText)) return false;
  if (NON_TURF_CONTEXT_RE.test(svcText)) return true;
  return PER_GALLON_UNIT_RE.test(String(row.rate_unit || '').trim()) && areaSqftOf(row) == null;
}

function per1000Rate(amount, unit, toUnit) {
  const n = Number(amount);
  const raw = String(unit || '').trim();
  if (!(n > 0) || !raw || !toUnit) return null;
  const stripped = raw.replace(/\s*\/\s*1,?000\s*(?:sf|sq\.?\s*ft|ft2)?$/i, '');
  if (stripped.includes('/')) return null;
  return convertInventoryQuantity(n, stripped, toUnit);
}

function areaSqftOf(row) {
  const direct = Number(row.area_treated_sqft);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const spArea = Number(row.sp_area_value);
  const spUnit = String(row.sp_area_unit || '').toLowerCase().replace(/[\s.]/g, '');
  if (Number.isFinite(spArea) && spArea > 0 && ['sqft', 'sf', 'ft2'].includes(spUnit)) return spArea;
  return null;
}

function sizeRowForMember(row, member) {
  let rate = per1000Rate(row.application_rate, row.rate_unit, member.unit);
  const area = areaSqftOf(row);
  if (rate == null && area > 0) {
    rate = per1000Rate(Number(row.quantity_applied) / (area / 1000), row.quantity_unit, member.unit);
  }
  if (rate == null && area > 0) {
    rate = per1000Rate(Number(row.sp_total_amount) / (area / 1000), row.sp_amount_unit, member.unit);
  }
  if (rate != null) return { share: rate / member.cap, estimated: false };

  if (member.useCatalogDefaultFallback) {
    const def = member.unreadableRate ?? per1000Rate(row.default_rate_per_1000, row.catalog_rate_unit, member.unit);
    if (def != null) return { share: def / member.cap, estimated: true };
  }
  if (member.fallbackRate != null) {
    const hasMass = per1000Rate(row.quantity_applied, row.quantity_unit, member.unit) != null
      || per1000Rate(row.sp_total_amount, row.sp_amount_unit, member.unit) != null;
    if (hasMass) return { share: member.fallbackRate / member.cap, estimated: true };
  }
  return null;
}

function proposedShareFor(member, opts = {}) {
  if (opts.proposedRow) {
    const sized = sizeRowForMember(opts.proposedRow, member);
    return sized ? sized.share : 0;
  }
  if (!opts.proposed) return 0;
  const rate = per1000Rate(opts.proposed.ratePer1000, opts.proposed.unit ?? opts.proposed.rateUnit, member.unit);
  return rate != null && rate > 0 ? rate / member.cap : 0;
}

async function hasServiceProductsTable(database) {
  if (typeof database?.raw !== 'function') return false;
  const res = await database.raw("SELECT to_regclass('service_products') IS NOT NULL AS ok");
  if (!Array.isArray(res?.rows)) return true;
  return res.rows[0]?.ok === true;
}

function sqlFamilyFilter(qb, family, includeServiceProducts) {
  const epaList = family.members.flatMap((m) => m.epaRegs);
  const epaRegex = `(^|[^0-9])(${epaList.map((r) => r.replace('-', '\\-')).join('|')})([^0-9]|$)`;
  const nameRegex = family.members.map((m) => m.sqlNamePattern).join('|');
  qb.where(function matchFamilyRows() {
    this.whereRaw('pc.epa_reg_number ~* ?', [epaRegex])
      .orWhereRaw('pah.epa_registration_number ~* ?', [epaRegex])
      .orWhereRaw('pc.name ~* ?', [nameRegex]);
    if (includeServiceProducts) {
      this.orWhereRaw('sp.epa_reg_number ~* ?', [epaRegex])
        .orWhereRaw('sp.product_name ~* ?', [nameRegex]);
    }
  });
}

async function loadFamilyHistory({ family, customerId, startDay, endDay, database, opts, scopeHistoryToTreatment }) {
  const includeServiceProducts = family.readsServiceProducts && await hasServiceProductsTable(database);
  const selectCols = [
    'pah.id',
    'pah.property_id',
    'pah.service_record_id',
    'pah.application_date',
    'pah.application_rate',
    'pah.rate_unit',
    'pah.quantity_applied',
    'pah.quantity_unit',
    'pah.area_treated_sqft',
    'pah.application_method',
    'pah.epa_registration_number',
    'pc.name',
    'pc.epa_reg_number',
    'pc.default_rate_per_1000',
    'pc.rate_unit as catalog_rate_unit',
    'sr.service_type as sr_service_type',
    'sr.service_line',
    'ss.property_id as visit_property_id',
    'ss.service_type as ss_service_type',
    'ss.service_key_snapshot',
    'ss.service_category_snapshot',
    ...(family.closeoutOnly ? ['pah.treated_place', 'pah.treated_places', 'pah.area_addon_key'] : []),
  ];
  const query = database('property_application_history as pah')
    .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
    .leftJoin('service_records as sr', 'sr.id', 'pah.service_record_id')
    .leftJoin('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .where('pah.customer_id', customerId)
    .where('pah.application_date', '>=', startDay)
    .where('pah.application_date', '<=', endDay)
    .whereNull('pah.retracted_at');
  if (includeServiceProducts) {
    query.leftJoin('service_products as sp', 'sp.id', 'pah.service_product_id');
    selectCols.push(
      'sp.product_name as sp_product_name',
      'sp.epa_reg_number as sp_epa_reg_number',
      'sp.application_method as sp_application_method',
      'sp.application_area as sp_application_area',
      'sp.total_amount as sp_total_amount',
      'sp.amount_unit as sp_amount_unit',
      'sp.area_value as sp_area_value',
      'sp.area_unit as sp_area_unit',
    );
  }
  query.select(selectCols);
  sqlFamilyFilter(query, family, includeServiceProducts);
  scopeHistoryToTreatment(query, database, {
    propertyId: opts.propertyId,
    excludeScheduledServiceId: opts.excludeScheduledServiceId,
  }, 'pah');
  return query;
}

// An amount with no rate and no area, over the lawn's own size.
function overLawn(row, member, lawnSqft) {
  const flOz = lawnSqft > 0 ? recordedFlOz(row) : null;
  return flOz > 0 ? { share: flOz / (lawnSqft / 1000) / member.cap, estimated: false } : null;
}

function tallyShares(rows, family, propertyId, lawn = null) {
  const entries = [];
  let unsized = 0;
  let estimated = 0;
  for (const row of rows) {
    if (family.turfOnly && isNonTurfApplicationRow(row)) continue;
    const member = matchMember(family, row);
    if (!member) continue;
    const sized = sizeRowForMember(row, member) || (family.spreadOverLawn && overLawn(row, member, lawn?.sqft));
    if (!sized) {
      unsized += 1;
      continue;
    }
    if (sized.estimated) estimated += 1;
    entries.push({
      treated_property_id: row.property_id || row.visit_property_id || null,
      share: sized.share,
    });
  }
  const used = propertyId || entries.length < 2
    ? entries.reduce((sum, entry) => sum + entry.share, 0)
    : worstPropertyTotal(entries, (entry) => entry.share);
  return { used, unsized, estimated };
}

// A recorded visit is judged on the day its rows carry; an overdue one is later than its scheduled date.
const judgedDay = ({ closeout }, proposedDate) => etCalendarDayOf(closeout?.day || proposedDate);

// The days of history a check on `day` reads. A `closeoutOnly` family reads the year after it as well (see tallyForRecord).
function historyDays(family, day, shiftDay) {
  if (family.window !== 'rolling365') return { startDay: `${day.slice(0, 4)}-01-01`, lastDay: day };
  return { startDay: shiftDay(day, 1 - ROLLING_365_DAYS), lastDay: family.closeoutOnly ? shiftDay(day, ROLLING_365_DAYS - 1) : day };
}

// A `closeoutOnly` family is judged for one recorded visit (`closeout`: its record's id and day), on the fullest 365 days that hold
// it, whatever order the visits were entered in: the ones ending on its day or on a later spray. Counted at each place the visit
// treated: rows recorded at different places are not added together, and a row with no place counts at every place. A visit whose
// own rows did not go on the lawn has nothing to judge. A visit with no property of its own is judged at the one its rows carry.
function tallyForRecord(history, family, propertyId, { recordId, day }, shiftDay) {
  const { placesOfRecord } = require('./lawn-trouble-areas');
  const own = history.filter((row) => String(row.service_record_id) === String(recordId) && !isNonTurfApplicationRow(row));
  if (!own.length) return tallyShares([], family, propertyId);
  const home = propertyId || own[0].property_id;
  const rows = history.filter((row) => !home || [home, null, undefined].includes(row.property_id || row.visit_property_id));
  const whole = own.some((row) => !placesOfRecord(row).length);
  const places = [...new Set((whole ? rows : own).flatMap(placesOfRecord))];
  const dayOf = (row) => etCalendarDayOf(row.application_date);
  const ends = [...new Set([day, ...rows.map(dayOf).filter((later) => later > day)])];
  const inWindow = (end) => rows.filter((row) => dayOf(row) <= end && dayOf(row) >= shiftDay(end, 1 - ROLLING_365_DAYS));
  const at = (place) => (row) => { const treated = placesOfRecord(row); return !place || !treated.length || treated.includes(place); };
  const tallies = ends.flatMap((end) => (places.length ? places : [null]).map((place) => tallyShares(inWindow(end).filter(at(place)), family, home)));
  return tallies.reduce((most, tally) => (tally.used > most.used ? tally : most));
}

function buildSumWarning({ family, product, used, adds, unsized, estimated, sizingNote }) {
  const total = used + adds;
  const over = used >= 1 - 1e-9 || total > 1 + 1e-9;
  const approaching = total >= APPROACHING_SHARE || unsized > 0;
  if (!over && !approaching) return null;

  const when = family.when || (family.window === 'rolling365' ? 'in the last 365 days' : 'this calendar year');
  const detail = sizingNote(unsized, estimated);
  const withThis = adds > 0 ? `; this application brings it to ${pct(total)}%` : '';
  const base = `${product.name}: ${family.label} ${when} is ${pct(used)}% of the ${family.capName || 'label cap'} (${family.capSummary})${withThis}`;
  if (over) {
    const status = used >= 1 - 1e-9 ? 'LIMIT REACHED' : 'THIS APPLICATION WOULD EXCEED IT';
    return {
      type: 'yearly_chemical_sum',
      matchType: 'chemical_family',
      matchValue: family.key,
      severity: 'warning',
      productName: product.name,
      message: `${base} — ${status}${detail} (warning only).`,
      description: `${family.label}: ${family.capSummary}`,
      current: pct(used),
      max: 100,
    };
  }
  return {
    type: 'yearly_chemical_sum',
    matchType: 'chemical_family',
    matchValue: family.key,
    severity: 'info',
    message: `${base}${detail}.`,
    description: `${family.label}: ${family.capSummary}`,
    current: pct(used),
    max: 100,
  };
}

// The treated property and its lawn size, or null when no size is on file for it. The turf profile is the customer's, so its size is
// the primary property's; a caller with no property is judged on the primary one. A failed read skips the check, never the caller.
async function lawnOf(database, customerId, propertyId) {
  try {
    return await savepointScope(database, async (k) => {
      const property = await k('customer_properties').where({ customer_id: customerId, ...(propertyId ? { id: propertyId } : { is_primary: true }) }).first('id', 'is_primary');
      if (property ? property.is_primary !== true : propertyId) return null;
      const profile = await k('customer_turf_profiles').where({ customer_id: customerId, active: true }).first('lawn_sqft');
      const sqft = Number(profile?.lawn_sqft);
      return sqft > 0 ? { sqft, propertyId: property?.id || null } : null;
    });
  } catch (err) {
    logger.warn(`[yearly-sum] lawn size unavailable: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

// The same, read once for a visit: `reads` is the Map its caller keeps for all of the visit's products.
function lawnOnce(database, customerId, { propertyId, lawnReads: reads = new Map() }) {
  const key = propertyId || null;
  if (!reads.has(key)) reads.set(key, lawnOf(database, customerId, propertyId));
  return reads.get(key);
}

// Whether a family's history holds an amount with no size of its own, which is spread over the lawn. Only then is the lawn's size read.
const needsLawn = (rows, family) => !!family.spreadOverLawn && rows.some((row) => {
  const member = matchMember(family, row);
  return !!member && !sizeRowForMember(row, member);
});

// A row's recorded amount in ounces, or null. The visit's own product row is read first: a corrected amount is written there.
function recordedOunces(row) {
  for (const [amount, unit] of [[row.sp_total_amount, row.sp_amount_unit], [row.quantity_applied, row.quantity_unit]]) {
    const oz = Number(amount) > 0 && unit ? convertInventoryQuantity(Number(amount), unit, 'oz') : null;
    if (oz > 0) return { oz, said: `${Number(amount)} ${String(unit).replace(/_/g, ' ')}` };
  }
  return null;
}

// Amounts are recorded to 0.001 oz, so two exact label passes on a small lawn can read a hair over the year's maximum.
const RECORDING_TOLERANCE = 1.005;
const GRAMS_PER_OZ = 28.3495;
const grams = (oz) => `${Number((oz * GRAMS_PER_OZ).toFixed(1)).toLocaleString('en-US')} g`;
const shortDay = (day) => new Date(`${etCalendarDayOf(day)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/**
 * The year's recorded amount on one lawn against the label's maximum for its size. An entry that alone passes the whole year's maximum
 * still counts, and is named with its date, so the reader can tell a wrong entry from a lawn that really took that much.
 */
function lawnAmountWarning({ family, member, product, rows, sqft }) {
  const max = member.cap * (sqft / 1000);
  const entries = rows.filter((row) => matchMember(family, row)).map((row) => ({ day: row.application_date, ...recordedOunces(row) }));
  const sized = entries.filter((entry) => entry.oz > 0);
  const used = sized.reduce((sum, entry) => sum + entry.oz, 0);
  const share = used / max;
  if (share < APPROACHING_SHARE) return null;

  const over = share > RECORDING_TOLERANCE;
  const odd = sized.filter((entry) => entry.oz > max * RECORDING_TOLERANCE);
  const unsized = entries.length - sized.length;
  const message = [
    `${product.name}: ${grams(used)} recorded on this lawn in the last 365 days. The label allows ${grams(max)} a year on ${Math.round(sqft).toLocaleString('en-US')} sq ft${over ? ', so it is over the yearly limit' : ''}.`,
    odd.length ? `Check ${odd.map((entry) => `${entry.said} on ${shortDay(entry.day)}`).join(' and ')}: ${odd.length > 1 ? 'each is ' : ''}more than a full year's amount in one entry.` : '',
    unsized ? `${unsized} with no amount recorded ${unsized === 1 ? 'is' : 'are'} not counted.` : '',
    'Warning only.',
  ].filter(Boolean).join(' ');
  return {
    type: 'yearly_chemical_sum',
    matchType: 'chemical_family',
    matchValue: family.key,
    severity: over ? 'warning' : 'info',
    productName: product.name,
    message,
    description: `${product.name}: no more than ${member.cap} oz per 1,000 sq ft in 365 days (label).`,
    current: pct(share),
    max: 100,
  };
}

const BAND_FT = 6;
const INDOOR_METHOD_RE = /\b(?:crack|crevice|interior|void|bait)\b/i;
const INDOOR_AREAS = new Set(AREA_SCOPES.interior.map((area) => area.toLowerCase()));

// Indoor work by its method, or spot work whose every recorded area is indoors ("Kitchen, Interior entry points"). A spray around
// the home is outside whatever else was ticked.
function isIndoorWork(row) {
  const method = normalizeWords([row.application_method, row.sp_application_method]);
  if (INDOOR_METHOD_RE.test(method)) return true;
  const areas = String(row.sp_application_area || '').toLowerCase().split(',').map((area) => area.trim()).filter(Boolean);
  return !/perimeter/i.test(method) && areas.length > 0 && areas.every((area) => INDOOR_AREAS.has(area));
}

// The feet saved for each of the customer's homes. A failed read leaves only the feet each visit recorded.
async function homeFeetOf(database, customerId) {
  try {
    const rows = await savepointScope(database, (k) => k('customer_properties').where({ customer_id: customerId }).select('id', 'linear_ft_perimeter'));
    return new Map(rows.map((row) => [String(row.id), Number(row.linear_ft_perimeter) || 0]));
  } catch (err) {
    logger.warn(`[yearly-sum] home feet unavailable: ${err?.code || err?.name || 'Error'}`);
    return new Map();
  }
}

// The sq ft an outside spray's amount went on: the feet that visit recorded, a broadcast's own area, else the home's whole band
// (a nest or a doorway is spread over the home). Null when none is known.
function bandSqftOf(row, homeFeet) {
  const linear = /^linear[\s._]*(?:ft|feet)$/i.test(String(row.sp_area_unit || '').trim()) ? Number(row.sp_area_value) : 0;
  if (linear > 0) return linear * BAND_FT;
  const broadcast = /broadcast/i.test(normalizeWords([row.application_method, row.sp_application_method])) ? areaSqftOf(row) : null;
  return broadcast || (homeFeet > 0 ? homeFeet * BAND_FT : null);
}

// The visit's own product row is read first: a corrected amount is written there.
const recordedFlOz = (row) => flOzAmount(row.sp_total_amount, row.sp_amount_unit) || flOzAmount(row.quantity_applied, row.quantity_unit);

/** The year's outside sprays of one family on a home, as a share of its yearly maximum for the area. Quiet below three quarters. */
async function bandAmountWarning({ database, customerId, family, product, rows, propertyId, sizingNote }) {
  const feetById = await homeFeetOf(database, customerId);
  const outside = rows.filter((row) => matchMember(family, row) && !isIndoorWork(row));
  const entries = outside.map((row) => {
    const home = row.property_id || row.visit_property_id || propertyId || null;
    const sqft = bandSqftOf(row, feetById.get(String(home)));
    const flOz = recordedFlOz(row);
    return { treated_property_id: home, share: flOz && sqft ? flOz / (sqft / 1000) / matchMember(family, row).cap : null };
  });
  const sized = entries.filter((entry) => entry.share != null);
  const used = propertyId || sized.length < 2 ? sized.reduce((sum, entry) => sum + entry.share, 0) : worstPropertyTotal(sized, (entry) => entry.share);
  if (used < APPROACHING_SHARE) return null;
  return buildSumWarning({ family, product, used, adds: 0, unsized: entries.length - sized.length, estimated: 0, sizingNote });
}

/**
 * Evaluate warn-only yearly chemical sum rules for `product`.
 * Returns an array of warning/info entries (never blocks).
 */
async function yearlyChemicalSumWarnings({
  product, customerId, proposedDate, database, opts = {},
  scopeHistoryToTreatment, sizingNote, shiftDay,
}) {
  const matched = matchChemicalSumFamily(product);
  if (!matched) return [];
  const { family, member } = matched;
  // A closeout-only family looks at the recorded rows themselves, so a lawn add-on on a pest visit counts.
  if (family.closeoutOnly ? !opts.closeout : family.turfOnly && isNonTurfCheckContext(opts)) return [];

  const endDay = judgedDay(opts, proposedDate);
  const { startDay, lastDay } = historyDays(family, endDay, shiftDay);

  const lawn = family.basis === 'lawnAmount' ? await lawnOnce(database, customerId, opts) : null;
  if (family.basis === 'lawnAmount' && !lawn) return [];
  const rows = await loadFamilyHistory({
    family, customerId, startDay, endDay: lastDay, database, scopeHistoryToTreatment, opts: lawn ? { ...opts, propertyId: lawn.propertyId } : opts,
  });
  if (lawn) return [lawnAmountWarning({ family, member, product, rows, sqft: lawn.sqft })].filter(Boolean);
  if (family.basis === 'bandAmount') {
    return [await bandAmountWarning({ database, customerId, family, product, rows, propertyId: opts.propertyId, sizingNote })].filter(Boolean);
  }
  const { used, unsized, estimated } = family.closeoutOnly
    ? tallyForRecord(rows, family, opts.propertyId, { recordId: opts.closeout.recordId, day: endDay }, shiftDay)
    : tallyShares(rows, family, opts.propertyId, needsLawn(rows, family) ? await lawnOnce(database, customerId, opts) : null);
  const adds = proposedShareFor(member, opts);
  return [buildSumWarning({ family, product, used, adds, unsized, estimated, sizingNote })].filter(Boolean);
}

/**
 * Extract warn-only advisory lines from checkLimits() warnings for completion
 * responses (deduped per chemical family; never blocks). `over`: past the maximum by at least 0.1% as shown,
 * not just at it or off by a rounded entry (what the office hears of).
 */
function extractYearlySumAdvisoryLines(warnings = [], reported = new Set()) {
  const out = [];
  for (const w of warnings || []) {
    if (w.type !== 'yearly_chemical_sum' || w.severity !== 'warning') continue;
    const key = w.matchValue || w.message;
    if (reported.has(key)) continue;
    reported.add(key);
    out.push({ code: 'application_limit_yearly_chemical_sum', message: w.message, family: key, productName: w.productName, over: w.current > 100 });
  }
  return out;
}

module.exports = {
  yearlyChemicalSumWarnings,
  extractYearlySumAdvisoryLines,
  matchChemicalSumFamily,
  isNonTurfCheckContext,
  isNonTurfApplicationRow,
  TURF_BIFENTHRIN_FAMILY,
  SULFENTRAZONE_FAMILY,
  SNAPSHOT_ROLLING_FAMILY,
  CELSIUS_AMOUNT_FAMILY,
  SULFOSULFURON_AMOUNT_FAMILY,
  SNAPSHOT_CAP_LB_PER_1000,
  SNAPSHOT_FALLBACK_LB_PER_1000,
};
