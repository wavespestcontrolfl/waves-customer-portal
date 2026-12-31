const db = require('../models/db');
const { etParts, etCalendarDayOf } = require('../utils/datetime-et');
const { convertInventoryQuantity } = require('./inventory-units');
const { applyV13CountCaps, v13CapEntryFor, v13CountCapFor, V13_COUNT_CAPS, V13_AMOUNT } = require('../config/lawn-v13-count-caps');
const V13_VERSION = '2026.10-v13';
const { worstPropertyCount, worstPropertyTotal } = require('../utils/property-counts');
const { resolveAddressCounty, SHARED_SERVICE_AREA_ZIPS } = require('../config/address-county');
const { SERVICE_AREA_COUNTY_ZIPS } = require('../config/county-zips');
const { yearlyChemicalSumWarnings } = require('./yearly-chemical-sum-warnings');
const { detectServiceLine } = require('./service-report/service-line-configs');

// annual_max_rate rows with match_type 'active_ingredient' are one yearly cap on an
// active ingredient shared by every product that carries it (prodiamine: 65 WDG,
// Stonewall 4FL, the Stonewall granulars). Each product has its own row, whose
// limit_value is the label cap written in THAT product's rate unit per 1,000 sq ft
// (limit_unit 'lb/1000sf/year', 'fl oz/1000sf/year'), so the products add up as
// shares of one cap with no unit conversion between formulations.
const AI_CAP = 'active_ingredient';
const AI_CAP_APPROACHING = 0.75;

// A v13 cap entry (config/lawn-v13-count-caps.js) with `yearWindow: 'rolling365'` counts its yearly COUNT over the 365 days
// ending on the day judged (that day included: the day 364 days before it is the first), not over the calendar year. Count only:
// an entry that also declares a yearly AMOUNT would be judged by calendar year, so the module refuses it at load (see below).
// Celsius WG: the label says "per year (365 days)". Certainty: the label says "per year"; Waves counts 365 days too, the
// stricter reading. An entry without the key keeps the calendar year, byte for byte. The stored product_limits rows (a legacy
// Celsius annual_max_rate, the shared active-ingredient caps) are a separate mechanism and keep the calendar year.
const ROLLING_365 = 'rolling365';
const ROLLING_DAYS = 365;
const WINDOW_WORDS = {
  calendar: { when: 'this year' },
  rolling: { when: 'in the last 365 days' },
};
const dayNumber = (day) => Math.floor(Date.parse(`${day}T12:00:00Z`) / 86400000);
const shiftDay = (day, days) => new Date((dayNumber(day) + days) * 86400000 + 43200000).toISOString().slice(0, 10);

// Every distinct set of rows a 365-day window holds, over the windows that contain `day` (the ones starting from 364 days before it
// up to the day itself). `items` carry `day` (YYYY-MM-DD). A recorded application is judged against the fullest of these sets.
function windowsAround(items, day) {
  const sets = new Map();
  const last = dayNumber(day);
  for (let start = last - ROLLING_DAYS + 1; start <= last; start += 1) {
    const inside = items.filter((item) => item.no >= start && item.no < start + ROLLING_DAYS);
    sets.set(inside.map((item) => item.index).join(','), inside);
  }
  return [...sets.values()];
}
const dated = (rows) => rows.map((row, index) => ({ row, index, no: dayNumber(etCalendarDayOf(row.application_date)) }));

// The counties of each ZIP the service-area map lists under more than one (34228 and 34243: Manatee and Sarasota; 34223 and 34224:
// Sarasota and Charlotte), as product_limits jurisdictions, read from the map itself and never assumed. Sarasota first.
const COUNTY_ORDER = ['Sarasota', 'Manatee', 'Charlotte'];
const SHARED_ZIP_COUNTIES = new Map([...SHARED_SERVICE_AREA_ZIPS].map((zip) => [zip, COUNTY_ORDER
  .filter((county) => SERVICE_AREA_COUNTY_ZIPS[county]?.includes(zip)).map((county) => `${county.toLowerCase()}_county`)]));

// City of North Port ZIPs (server/utils/zip-to-city.js): municipal turf fertilizer blackout runs April 1 through September 30,
// two months earlier than Sarasota County's June 1 through September 30 window.
const NORTH_PORT_ZIPS = new Set(['34286', '34287', '34288', '34289', '34290', '34291']);
const LANDSCAPE_SERVICE_LINES = new Set(['tree_shrub', 'palm']);
const SERVICE_CONTEXT_KEYS = ['serviceCategory', 'service_category_snapshot', 'serviceKey', 'service_key_snapshot', 'serviceType', 'service_type'];

function resolveLimitServiceLine(opts = {}) {
  const sources = [opts, opts && opts.service].filter((s) => s && typeof s === 'object');
  for (const s of sources) {
    const explicit = String(s.serviceLine || s.service_line || '').trim().toLowerCase();
    if (explicit) return explicit;
  }
  const parts = sources.flatMap((s) => SERVICE_CONTEXT_KEYS.map((key) => s[key]))
    .map((value) => String(value || '').replace(/_/g, ' ').trim())
    .filter(Boolean);
  return parts.length ? detectServiceLine(parts.join(' ')) : null;
}

function isLandscapePlantService(opts = {}) {
  return LANDSCAPE_SERVICE_LINES.has(resolveLimitServiceLine(opts));
}

function filterNitrogenBlackoutLimits(rawNitrogenLimits, opts = {}) {
  const isLandscape = isLandscapePlantService(opts);
  const hasNorthPortBlackout = rawNitrogenLimits.some(
    (limit) => limit.limit_type === 'seasonal_blackout' && limit.jurisdiction === 'north_port',
  );
  return rawNitrogenLimits.filter((limit) => {
    if (limit.limit_type !== 'seasonal_blackout') return true;
    // North Port's Apr 1-Sep 30 restriction applies to turf only; landscape plants stay under Sarasota County's Jun 1-Sep 30 window.
    if (isLandscape && limit.jurisdiction === 'north_port') return false;
    // Suppress overlapping Sarasota County Jun-Sep blackout when North Port's stricter municipal turf blackout row is present.
    if (!isLandscape && hasNorthPortBlackout && limit.jurisdiction === 'sarasota_county') return false;
    return true;
  });
}

// A rolling entry is count-only. Nothing judges a rolling yearly AMOUNT (the amount reader counts the calendar year), so an entry that
// declares both would be silently held to the wrong window: refuse it when the module loads.
function assertRollingIsCountOnly(entries) {
  for (const entry of entries) {
    if (entry.yearWindow && entry.annualAmount && entry.annualAmount.yearWindow !== entry.yearWindow) {
      throw new Error(`lawn-v13-count-caps: "${entry.name}" declares yearWindow "${entry.yearWindow}" and annualAmount; a rolling window is supported for the yearly count only. Remove one, or build the rolling amount reader first.`);
    }
  }
}
assertRollingIsCountOnly(V13_COUNT_CAPS);

function v13AmountWindow(limit, ctx, windowFor) {
  if (limit.year_window === ROLLING_365) {
    const win = windowFor(etCalendarDayOf(ctx.proposedDate), ROLLING_365);
    return { start: win.start, phrase: 'applications in the last 365 days' };
  }
  return { start: ctx.yearStart, phrase: "this year's applications" };
}

const pct = (share) => Math.round(share * 1000) / 10;
const capUnitOf = (limitUnit) => String(limitUnit || '').split('/')[0].trim();
// A recorded rate is per 1,000 sq ft in its own unit; ONLY that basis converts here
// ('fl oz/gal' and 'per acre' units are other bases and read as unsized).
function rateInUnit(amount, unit, toUnit) {
  const n = Number(amount);
  const raw = String(unit || '').trim();
  if (!(n > 0) || !raw || !toUnit) return null;
  const stripped = raw.replace(/\s*\/\s*1000\s*(sf|sq\.?\s*ft)?$/i, '');
  if (stripped.includes('/')) return null;
  return convertInventoryQuantity(n, stripped, toUnit);
}

// One ledger row as a share of its own product's cap (see AI_CAP): its recorded
// rate, else its quantity over the treated area, else the product's standard rate
// (flagged estimated). null when the row has no cap row or cannot be sized at all.
function capShare(row) {
  const cap = Number(row.limit_value);
  const unit = capUnitOf(row.limit_unit);
  if (!(cap > 0) || !unit) return null;
  const area = Number(row.area_treated_sqft);
  let rate = rateInUnit(row.application_rate, row.rate_unit, unit);
  if (rate == null && area > 0) rate = rateInUnit(Number(row.quantity_applied) / (area / 1000), row.quantity_unit, unit);
  if (rate != null) return { share: rate / cap, estimated: false };
  rate = rateInUnit(row.default_rate_per_1000, row.catalog_rate_unit, unit);
  return rate == null ? null : { share: rate / cap, estimated: true };
}

const WEIGHT_UNITS = new Set(['oz', 'ounce', 'ounces', 'lb', 'lbs', 'pound', 'pounds', 'g', 'gram', 'grams', 'kg', 'mg']);
const VOLUME_UNITS = new Set(['fl oz', 'floz', 'fl_oz', 'gal', 'gallon', 'gallons', 'qt', 'pt', 'ml', 'l', 'liter', 'liters', 'tsp', 'tbsp']);
function unitFamily(unit) {
  const key = String(unit || '').trim().toLowerCase().replace(/\./g, '');
  if (WEIGHT_UNITS.has(key)) return 'weight';
  return VOLUME_UNITS.has(key) ? 'volume' : null;
}

// A bermuda removal history row's rate per 1,000 sq ft in the cap's own unit: its recorded
// rate converted from the unit it was recorded in (0.01 lb counts as 0.16 oz); when that
// cannot convert, its quantity over the treated area. A rate or quantity that does not
// convert (another basis, another dimension, no unit, no area) is not counted as it stands:
// it counts for nothing.
// Other rows keep counting only a recorded rate, as recorded.
function bermudaRowRate(row, limit) {
  const capUnit = capUnitOf(limit.limit_unit);
  const recorded = parseFloat(row.application_rate);
  // An explicit rate that converts is used; one that cannot (oz/acre, an unknown unit) falls
  // back to the quantity over the treated area, with the same unit-family checks.
  const converted = recorded > 0 ? familyConvert(recorded, row.rate_unit, capUnit) : 0;
  if (converted > 0) return converted;
  const area = Number(row.area_treated_sqft);
  if (!(area > 0)) return 0;
  return familyConvert(Number(row.quantity_applied) / (area / 1000), row.quantity_unit, capUnit);
}

// Convert within a unit family only: a weight against a weight cap, a volume against a
// volume cap (a gallon amount never reads as ounces of dry product).
function familyConvert(amount, unit, capUnit) {
  // A recorded rate may carry its basis ('oz/1000sf'): the family is the unit before it.
  const family = unitFamily(String(unit || '').replace(/\s*\/\s*1000\s*(sf|sq\.?\s*ft)?$/i, ''));
  if (family == null || family !== unitFamily(capUnit)) return 0;
  return rateInUnit(amount, unit, capUnit) || 0;
}

// Labels that count every product with the same active ("one application of any hexythiazox product a year"): Hexygon IQ and Hexamite.
const COUNTED_TOGETHER = [['10163-365', '89442-59']];
/** The customer's applications a count or interval limit of this product reads: its own, and those its label counts with it. */
function countedApplications(database, customerId, product) {
  const epas = COUNTED_TOGETHER.find((group) => group.includes(product.epa_reg_number));
  const query = database('property_application_history');
  if (!epas) return query.where({ customer_id: customerId, product_id: product.id });
  return query.where({ customer_id: customerId }).whereIn('product_id', database('products_catalog').whereIn('epa_reg_number', epas).select('id'));
}

// The history rows a v13 yearly amount cap counts: the product's own, or, when the cap says the label's maximum is shared
// across EPA registration number(s) (Advion 100-1483; liquid azoxystrobin+propiconazole Headway 100-1216 / Strobe Pro SC
// 53883-418 / AzProp Select 89442-41), every catalog row in that EPA set plus the product itself.
function amountHistoryProducts(query, database, product, limit) {
  const epas = Array.isArray(limit.history_epa_reg_numbers) && limit.history_epa_reg_numbers.length
    ? limit.history_epa_reg_numbers
    : (limit.history_epa_reg_number ? [limit.history_epa_reg_number] : null);
  if (!epas) return query.where('pah.product_id', product.id);
  return query.where((qb) => qb
    .where('pah.product_id', product.id)
    .orWhereIn('pah.product_id', database('products_catalog').whereIn('epa_reg_number', epas).select('id'))
    .orWhereIn('pah.epa_registration_number', epas));
}

// One earlier application as a share of a v13 yearly amount cap (the synthetic row of lawn-v13-count-caps):
// the ledger's own reading only (the recorded rate, else the quantity over the treated area), and when the
// ledger cannot size it the row's FIXED fallback rate (Arena: the old 0.29 oz, the whole year) - never the
// catalog default, which an admin can change (to the new 0.2203) and so halve what an unreadable full-rate pass counts.
function v13AmountShare(row, limit) {
  const sized = capShare({ ...row, default_rate_per_1000: null, limit_value: limit.limit_value, limit_unit: limit.limit_unit });
  if (sized) return sized;
  return { share: Number(limit.fallback_rate) / Number(limit.limit_value), estimated: true };
}

// The rate being planned, in the unit of a yearly amount per 1,000 sq ft, for a row that only warns or a read that only shows words
// (opts.onlyWords). A row that blocks a visit judges what is recorded, so it adds nothing there.
function plannedRate(limit, ctx) {
  const counts = ctx.proposed && limit.match_type === 'product' && (limit.severity === 'warning' || ctx.onlyWords) && String(limit.limit_unit).includes('/1000');
  return counts ? rateInUnit(ctx.proposed.ratePer1000, ctx.proposed.unit, capUnitOf(limit.limit_unit)) || 0 : 0;
}

// A strength in the tank ("g/gal") says nothing of the amount on 1,000 sq ft, so it adds nothing to a yearly rate.
const isPerGallon = (unit) => /\/\s*(100\s*)?gal/i.test(String(unit || ''));

// The year's total against an annual_max_rate row, and the note its message carries.
// An ordinary row judges recorded history only, each row's rate as recorded. The bermuda removal
// row counts each row in the cap's own unit (bermudaRowRate) and warns on the PROJECTED year, as
// the active-ingredient cap does: earlier sprays plus the one being planned (the staged rate) or
// recorded (the submitted rate).
function yearRateTotal(limit, history, ctx) {
  const max = Number(limit.limit_value);
  if (!isBermudaProgramRow(limit)) {
    const totalApplied = history.reduce((sum, h) => sum + (isPerGallon(h.rate_unit) ? 0 : parseFloat(h.application_rate) || 0), 0);
    const adds = plannedRate(limit, ctx);
    return { totalApplied, note: adds ? ` plus ${adds.toFixed(3)} for this application` : '', reached: totalApplied >= max * 0.95 || totalApplied + adds > max * (1 + 1e-9) };
  }
  const applied = history.reduce((sum, h) => sum + bermudaRowRate(h, limit), 0);
  const proposed = ctx.proposed ? rateInUnit(ctx.proposed.ratePer1000, ctx.proposed.unit, capUnitOf(limit.limit_unit)) : null;
  const adds = Number.isFinite(proposed) && proposed > 0 ? proposed : 0;
  return { totalApplied: applied + adds, reached: applied + adds >= max * 0.95, note: adds ? ` (${applied.toFixed(3)} recorded plus ${adds.toFixed(3)} for this application)` : '' };
}

// The refusal for a spray inside the minimum interval. The usual anchor is the LAST application,
// and the message says when the next one is allowed. A write-time bermuda check can anchor on a
// LATER recorded application (a backdated completion): then the message names that one and gives
// the latest day this spray could have been, never a forward date.
function intervalViolationMessage(product, { daysSince, minDays, lastApp, proposedDay }) {
  const day = (ms) => new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/New_York' });
  if (lastApp > proposedDay) {
    return `${product.name}: only ${daysSince} days before the next recorded app on ${day(lastApp.getTime())} (min ${minDays}). Latest allowed before it: ${day(lastApp.getTime() - minDays * 86400000)}.`;
  }
  return `${product.name}: only ${daysSince} days since last app (min ${minDays}). Next allowed: ${day(lastApp.getTime() + minDays * 86400000)}.`;
}

// What could not be counted exactly, for the end of a cap message.
function sizingNote(unsized, estimated) {
  const notes = [
    unsized ? `${unsized} earlier application${unsized === 1 ? '' : 's'} could not be sized and ${unsized === 1 ? 'was' : 'were'} not counted` : null,
    estimated ? `${estimated} sized at the product's standard rate` : null,
  ].filter(Boolean);
  return notes.length ? ` (${notes.join('; ')})` : '';
}

// product_limits rows written for the lawn bermuda removal step (migration
// 20261006190300) carry this program tag in match_value (unused on product rows). They
// apply ONLY to a caller that passes opts.program === 'bermuda_removal' (the plan's and
// the tank sheet's bermuda step check) while GATE_LAWN_BERMUDA_REMOVAL is on; every
// other caller (compliance, previsit, other plan lines, Fusilade II used elsewhere)
// ignores them. They count the treated property's history, and only the applications
// recorded as part of the step: the history ledger carries no group, and Recognition is
// always in the mix and never used elsewhere in v13, so BOTH products' annual and
// interval limits count Recognition applications.
const BERMUDA_PROGRAM = 'bermuda_removal';
// The counted product is Recognition, found by its catalog ID, never its display name:
// the id of the product on the program's tagged annual_max_rate row (the label rate
// belongs to Recognition alone), read once per call. A program with no such row counts
// the product being judged itself.
const isBermudaProgramRow = (limit) => limit.match_value === BERMUDA_PROGRAM;

// Narrows a property_application_history query to the treated property and leaves one
// visit's own ledger rows out. `table` is the history table or its alias in the query.
// A row whose property is unknown (no visit, or a visit with no property) cannot be proven
// elsewhere, so it still counts. No option, no change.
// GATE_LAWN_TROUBLE_AREAS: `place` narrows the history to one place of the lawn. A row with no place on
// record (every row before the gate, and every whole-lawn row) counts at EVERY place, so it stays in. A row
// names its places as a list (treated_places): one application on the Front and the Back counts at each.
// Ignored unless the gate is live, so a caller cannot change a gate-off read by passing one.
function scopeHistoryToTreatment(query, database, { propertyId, excludeScheduledServiceId, place } = {}, table) {
  if (place && require('../config/feature-gates').lawnTroubleAreasLive()) {
    const places = require('./lawn-trouble-areas').placesSql(table);
    query.whereRaw(`(${places} IS NULL OR ? = ANY(${places}))`, [place]);
  }
  if (propertyId) {
    // The row's treated property is the one frozen on the ledger when it was written (an address
    // correction on the visit later must not move it). A row placed elsewhere is out; a legacy row
    // with no frozen property falls back to its visit's property, and one with no property at all
    // cannot be proven elsewhere, so it still counts.
    query.where(function placedHereOrUnplaced() {
      this.whereNull(`${table}.property_id`).orWhere(`${table}.property_id`, propertyId);
    });
    query.whereNotExists(function elsewhere() {
      this.select(database.raw('1')).from('service_records as sr_scope')
        .join('scheduled_services as ss_scope', 'sr_scope.scheduled_service_id', 'ss_scope.id')
        .whereRaw('sr_scope.id = ??.service_record_id', [table])
        .whereRaw('??.property_id is null', [table])
        .whereNotNull('ss_scope.property_id')
        .whereNot('ss_scope.property_id', propertyId);
    });
  }
  if (excludeScheduledServiceId) {
    query.where(function notThisVisit() {
      this.whereNull(`${table}.service_record_id`)
        .orWhereNotIn(`${table}.service_record_id`, database('service_records').where({ scheduled_service_id: excludeScheduledServiceId }).select('id'));
    });
  }
  return query;
}

function categoryResistanceFamily(category) {
  const norm = String(category || '').trim().toLowerCase();
  if (!norm) return null;
  if (/\bfungicid/.test(norm)) return 'frac';
  if (/\bherbicid/.test(norm)) return 'hrac';
  if (/\b(?:insecticid|miticid|acaricid|termiticid|rodenticid|igr\b)/.test(norm)) return 'irac';
  return null;
}

function normalizeMoaCode(rawPart, family = null) {
  const cleaned = String(rawPart || '')
    .replace(/\b(?:IRAC|FRAC|HRAC|MOA|GROUP|GROUPS|GRP)\b/gi, '')
    .replace(/[:#-]/g, ' ')
    .trim()
    .toUpperCase();
  if (!cleaned) return null;
  // Reject non-codes ("N/A", "Unknown", prose) while accepting standard IRAC/FRAC/HRAC codes
  // like "3A", "4A", "28", "11", "M5", "BM01", "P01", "U12", "UN", "UNB".
  const match = cleaned.match(/^(?:(\d{1,2})([A-F])?|([A-Z]{1,2}\d{1,2}[A-Z]?)|(UN[A-Z]?))$/);
  if (!match) return null;
  if (match[1]) {
    const num = match[1];
    const sub = match[2] || (family === 'irac' && num === '3' ? 'A' : '');
    return `${num}${sub}`;
  }
  return match[3] || match[4] || null;
}

function parseMoaGroups(raw, { family = null } = {}) {
  if (!raw) return [];
  const cleaned = String(raw).replace(/\([^)]*\)/g, ' ');
  const parts = cleaned.split(/[+,;/&]|(?:\band\b)/i);
  const out = [];
  for (const part of parts) {
    const explicitFamily = /\bIRAC\b/i.test(part) ? 'irac'
      : (/\bFRAC\b/i.test(part) ? 'frac' : (/\bHRAC\b/i.test(part) ? 'hrac' : family));
    const token = normalizeMoaCode(part, explicitFamily);
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
}

function moaGroupsOverlap(a, b, { family = null } = {}) {
  const setA = parseMoaGroups(a, { family });
  if (!setA.length) return false;
  const setB = new Set(parseMoaGroups(b, { family }));
  return setA.some((token) => setB.has(token));
}

const RESISTANCE_FAMILY_PREFIX_RE = /\b(IRAC|FRAC|HRAC)\b/i;

function inferRecordFallbackMoaFamily(record) {
  const catFamily = categoryResistanceFamily(record.category || record.product_category);
  if (catFamily) return catFamily;
  const present = [
    record.irac_group && 'irac',
    record.frac_group && 'frac',
    (record.hrac_group || record.hrac_group_secondary) && 'hrac',
  ].filter(Boolean);
  return present.length === 1 ? present[0] : 'moa';
}

function extractTypedMoaTokens(record) {
  if (!record || typeof record !== 'object') return [];
  const fallback = inferRecordFallbackMoaFamily(record);
  const isHistoryRow = 'catalog_moa_group' in record || 'service_record_id' in record || 'application_date' in record;
  const recordedSources = [[fallback, record.moa_group]];
  const catalogSources = [
    ['irac', record.irac_group],
    ['frac', record.frac_group],
    ['hrac', record.hrac_group],
    ['hrac', record.hrac_group_secondary],
    [fallback, record.catalog_moa_group],
  ];
  const collect = (list) => {
    const seen = new Map();
    for (const [baseFamily, field] of list) {
      if (!field) continue;
      const rawStr = String(field);
      const prefixMatch = baseFamily === 'moa' && rawStr.match(RESISTANCE_FAMILY_PREFIX_RE);
      const inferred = prefixMatch ? prefixMatch[1].toLowerCase() : baseFamily;
      for (const code of parseMoaGroups(rawStr, { family: inferred === 'moa' ? null : inferred })) {
        const key = `${inferred}:${code}`;
        if (!seen.has(key)) seen.set(key, { family: inferred, code, key });
      }
    }
    return [...seen.values()];
  };
  if (isHistoryRow) {
    const recorded = collect(recordedSources);
    return recorded.length ? recorded : collect(catalogSources);
  }
  return collect([...catalogSources, ...recordedSources]);
}

function extractMoaTokens(record, targetFamily = null) {
  const typed = extractTypedMoaTokens(record);
  const filtered = targetFamily
    ? typed.filter((t) => t.family === targetFamily || t.family === 'moa')
    : typed;
  const out = [];
  for (const t of filtered) {
    if (!out.includes(t.code)) out.push(t.code);
  }
  return out;
}

function productResistanceFamily(product) {
  const fromCat = categoryResistanceFamily(product?.category);
  if (fromCat) return fromCat;
  if (product?.irac_group) return 'irac';
  if (product?.frac_group) return 'frac';
  if (product?.hrac_group || product?.hrac_group_secondary) return 'hrac';
  const fromPrefix = String(product?.moa_group || '').match(RESISTANCE_FAMILY_PREFIX_RE);
  return fromPrefix ? fromPrefix[1].toLowerCase() : null;
}

function normalizeMoaServiceLine(line, serviceType) {
  const raw = String(line || '').trim().toLowerCase();
  if (raw) return raw === 'lawn_care' ? 'lawn' : raw;
  if (!serviceType) return null;
  const detected = detectServiceLine(serviceType);
  return detected === 'lawn_care' ? 'lawn' : (detected || null);
}

function resolveOptsMoaServiceLine(opts) {
  const resolved = resolveLimitServiceLine(opts);
  return resolved === 'lawn_care' ? 'lawn' : (resolved || null);
}

async function loadMoaHistory(database, customerId, product, proposedDate, opts) {
  const targetFamily = productResistanceFamily(product);
  if (!extractMoaTokens(product, targetFamily).length) return [];
  const query = database('property_application_history as pah')
    .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
    .leftJoin('service_records as sr_moa', 'pah.service_record_id', 'sr_moa.id')
    .leftJoin('scheduled_services as ss_moa', 'sr_moa.scheduled_service_id', 'ss_moa.id')
    .where('pah.customer_id', customerId)
    .where(function hasAnyMoa() {
      this.whereNotNull('pah.moa_group')
        .orWhereNotNull('pc.moa_group')
        .orWhereNotNull('pc.irac_group')
        .orWhereNotNull('pc.frac_group')
        .orWhereNotNull('pc.hrac_group')
        .orWhereNotNull('pc.hrac_group_secondary');
    })
    .where('pah.application_date', '<=', etCalendarDayOf(proposedDate))
    .whereNull('pah.retracted_at');
  const familySqlFilter = targetFamily === 'irac'
    ? { re: '\\y(insecticid|miticid|acaricid|termiticid|rodenticid|igr\\y)', typedCols: ['pc.irac_group'] }
    : targetFamily === 'frac'
      ? { re: '\\yfungicid', typedCols: ['pc.frac_group'] }
      : targetFamily === 'hrac'
        ? { re: '\\yherbicid', typedCols: ['pc.hrac_group', 'pc.hrac_group_secondary'] }
        : null;
  if (familySqlFilter) {
    query.where(function matchFamilyCategory() {
      this.whereRaw('LOWER(COALESCE(pah.category, pc.category)) ~* ?', [familySqlFilter.re])
        .orWhere(function uncategorizedLegacy() {
          this.whereNull('pah.category').whereNull('pc.category');
        });
      for (const col of familySqlFilter.typedCols) this.orWhereNotNull(col);
    });
  } else if (product.category) {
    const normalizedCategory = String(product.category).trim().toLowerCase();
    query.where(function matchCategory() {
      this.whereRaw('LOWER(COALESCE(pah.category, pc.category)) = ?', [normalizedCategory])
        .orWhere(function uncategorizedLegacy() {
          this.whereNull('pah.category').whereNull('pc.category');
        });
    });
  }
  // Lawn-wide MOA rotation contract: honor propertyId + excludeScheduledServiceId,
  // never narrow by opts.place (front/back trouble areas share property MOA rotation).
  scopeHistoryToTreatment(query, database, {
    propertyId: opts?.propertyId,
    excludeScheduledServiceId: opts?.excludeScheduledServiceId,
  }, 'pah');
  return query
    .orderBy('pah.application_date', 'desc')
    .orderBy('pah.created_at', 'desc')
    .orderBy('pah.id', 'desc')
    .select(
      'pah.id', 'pah.moa_group', 'pah.application_date', 'pah.created_at',
      'pah.service_record_id', 'pah.product_id', 'pah.category', 'pah.property_id',
      'pc.category as product_category', 'pc.moa_group as catalog_moa_group',
      'pc.irac_group', 'pc.frac_group', 'pc.hrac_group', 'pc.hrac_group_secondary',
      'ss_moa.property_id as visit_property_id', 'sr_moa.service_line as visit_service_line',
      'sr_moa.service_type as visit_service_type',
    );
}

async function loadMoaLimits(database, product) {
  const family = productResistanceFamily(product);
  const productTokens = new Set(extractMoaTokens(product, family));
  if (!productTokens.size) return [];
  const rows = await database('product_limits').where({ match_type: 'moa_group' });
  return rows.filter((row) => {
    const rowFamilyMatch = String(row.match_value || '').match(RESISTANCE_FAMILY_PREFIX_RE);
    const rowFamily = rowFamilyMatch ? rowFamilyMatch[1].toLowerCase() : null;
    if (family && rowFamily && rowFamily !== family) return false;
    return parseMoaGroups(row.match_value, { family: rowFamily || family }).some((tok) => productTokens.has(tok));
  });
}

function rowProvesFamilyForReset(row, targetFamily) {
  const rowCatFamily = categoryResistanceFamily(row?.category || row?.product_category);
  if (targetFamily) {
    if (rowCatFamily) return rowCatFamily === targetFamily;
    if (targetFamily === 'irac') return Boolean(row?.irac_group);
    if (targetFamily === 'frac') return Boolean(row?.frac_group);
    if (targetFamily === 'hrac') return Boolean(row?.hrac_group || row?.hrac_group_secondary);
    return false;
  }
  return Boolean(rowCatFamily);
}

function rowTokensForFamily(row, targetFamily) {
  const rowCatFamily = categoryResistanceFamily(row?.category || row?.product_category);
  if (targetFamily && rowCatFamily && rowCatFamily !== targetFamily) return [];
  // Uncategorized legacy rows with `moa_group` (family 'moa') still count on the
  // safe side, while contradicting typed columns (e.g. hrac_group on a frac check)
  // are excluded by extractMoaTokens(row, targetFamily).
  return extractMoaTokens(row, targetFamily);
}

function groupMoaHistoryByVisit(moaHistory, targetFamily = null) {
  const visits = [];
  const indexByKey = new Map();
  for (const app of moaHistory || []) {
    const day = etCalendarDayOf(app.application_date) || String(app.application_date || '');
    const propKey = treatedPropertyOfRow(app) || 'unplaced';
    const key = app.service_record_id ? `sr:${app.service_record_id}` : `day:${day}:prop:${propKey}`;
    const tokens = rowTokensForFamily(app, targetFamily);
    const existingIdx = indexByKey.get(key);
    if (existingIdx != null) {
      for (const tok of tokens) visits[existingIdx].tokens.add(tok);
      visits[existingIdx].rows.push(app);
    } else {
      indexByKey.set(key, visits.length);
      visits.push({ key, tokens: new Set(tokens), rows: [app] });
    }
  }
  return visits;
}

function treatedPropertyOfRow(row) {
  const id = row?.treated_property_id ?? row?.property_id ?? row?.visit_property_id ?? null;
  return id == null || id === '' ? null : String(id);
}

function visitProvesPropertyRotation(visit, propertyId, targetLine, targetFamily) {
  if (!visit.tokens.size) return false;
  return visit.rows.some((row) => {
    if (propertyId && treatedPropertyOfRow(row) !== String(propertyId)) return false;
    if (!rowProvesFamilyForReset(row, targetFamily)) return false;
    if (!rowTokensForFamily(row, targetFamily).length) return false;
    if (!targetLine) return true;
    return normalizeMoaServiceLine(row.visit_service_line, row.visit_service_type) === targetLine;
  });
}

function resolveMoaTargetTokens(limit, product, targetFamily = null) {
  const limitTokens = limit.match_type === 'moa_group' && limit.match_value
    ? parseMoaGroups(limit.match_value, { family: targetFamily })
    : [];
  const prodTokens = extractMoaTokens(product, targetFamily);
  if (limitTokens.length && prodTokens.length) {
    const shared = limitTokens.filter((tok) => prodTokens.includes(tok));
    if (shared.length) return shared;
  }
  return limitTokens.length ? limitTokens : prodTokens;
}

function countTokenStreakForLine(visits, token, propertyId, targetLine, targetFamily) {
  let consecutive = 0;
  for (const visit of visits) {
    if (visit.tokens.has(token)) {
      const lineMatch = !targetLine || visit.rows.some((r) => {
        const line = normalizeMoaServiceLine(r.visit_service_line, r.visit_service_type);
        return !line || line === targetLine;
      });
      if (lineMatch) consecutive += 1;
    } else if (visitProvesPropertyRotation(visit, propertyId, targetLine, targetFamily)) {
      break;
    }
  }
  return consecutive;
}

function countTokenStreakForProperty(visits, token, propertyId, explicitLine, targetFamily) {
  if (explicitLine) return countTokenStreakForLine(visits, token, propertyId, explicitLine, targetFamily);
  const lines = new Set();
  for (const visit of visits) {
    for (const row of visit.rows) {
      const line = normalizeMoaServiceLine(row.visit_service_line, row.visit_service_type);
      if (line) lines.add(line);
    }
  }
  if (!lines.size) return countTokenStreakForLine(visits, token, propertyId, null, targetFamily);
  let best = 0;
  for (const line of lines) {
    const scoped = visits.filter((v) => v.rows.some((r) => {
      const rl = normalizeMoaServiceLine(r.visit_service_line, r.visit_service_type);
      return rl === null || rl === line;
    }));
    best = Math.max(best, countTokenStreakForLine(scoped, token, propertyId, line, targetFamily));
  }
  return best;
}

function countTokenStreak(visits, token, propertyId, explicitLine, targetFamily) {
  if (propertyId) return countTokenStreakForProperty(visits, token, propertyId, explicitLine, targetFamily);
  const propertyIds = new Set();
  for (const visit of visits) {
    for (const row of visit.rows) {
      const pid = treatedPropertyOfRow(row);
      if (pid) propertyIds.add(pid);
    }
  }
  if (!propertyIds.size) return countTokenStreakForProperty(visits, token, null, explicitLine, targetFamily);
  let best = 0;
  for (const pid of propertyIds) {
    const scoped = visits.filter((v) => v.rows.some((r) => {
      const rpid = treatedPropertyOfRow(r);
      return rpid === null || rpid === pid;
    }));
    best = Math.max(best, countTokenStreakForProperty(scoped, token, pid, explicitLine, targetFamily));
  }
  return best;
}

function formatMoaTargetLabel(limit, tokens) {
  const limitTokens = limit.match_type === 'moa_group' && limit.match_value ? parseMoaGroups(limit.match_value) : [];
  if (tokens.length === 1 && limitTokens.length === 1 && limit.match_type === 'moa_group' && limit.match_value) {
    return limit.match_value;
  }
  return tokens.map((tok) => `Group ${tok}`).join(', ');
}

function evaluateMoaRotation(limit, limitValue, moaHistory, product, opts = {}) {
  const targetFamily = productResistanceFamily(product);
  const targetTokens = resolveMoaTargetTokens(limit, product, targetFamily);
  const max = limitValue;
  if (!targetTokens.length) return { violated: false, current: 0, max };
  const visits = groupMoaHistoryByVisit(moaHistory, targetFamily);
  const propertyId = opts?.propertyId || null;
  const explicitLine = resolveOptsMoaServiceLine(opts);
  const streaks = targetTokens.map((token) => ({
    token,
    count: countTokenStreak(visits, token, propertyId, explicitLine, targetFamily),
  }));
  const violated = streaks.filter((s) => s.count >= max);
  if (violated.length) {
    const worst = Math.max(...violated.map((s) => s.count));
    const label = formatMoaTargetLabel(limit, violated.map((s) => s.token));
    return {
      violated: true,
      message: `MOA rotation due: ${worst} consecutive ${label}.`,
      moaGroup: label,
      current: worst,
      max,
    };
  }
  const approaching = streaks.filter((s) => s.count >= max - 1);
  if (approaching.length) {
    const worst = Math.max(...approaching.map((s) => s.count));
    const label = formatMoaTargetLabel(limit, approaching.map((s) => s.token));
    return {
      approaching: true,
      message: `${label}: ${worst}/${max} consecutive. Rotate after next use.`,
      moaGroup: label,
      current: worst,
      max,
    };
  }
  const highest = Math.max(...streaks.map((s) => s.count));
  return { violated: false, current: highest, max };
}

class ApplicationLimitChecker {
  // opts.proposed ({ ratePer1000, unit }) is the application being planned: a yearly
  // cap shared across formulations counts it with the season's earlier ones. A
  // caller that reads AFTER the application was ledgered (completion, the compliance
  // page) passes none, so the application is never counted twice.
  // opts.proposal (true) marks a PROPOSAL check that names no dose (POST /api/admin/compliance/check-limits): a v13 yearly
  // amount cap then counts the program's dose for the product with the season's earlier applications. A status-only read
  // (the compliance page, a read after the ledger write) passes neither and adds nothing.
  // opts.excludeScheduledServiceId leaves that visit's own ledger rows out of the product
  // history and the shared cap, for a plan rebuilt after the visit completed. opts.propertyId
  // limits both to the treated property (no property: every property of the customer).
  // Both read applications up to the proposed ET day only.
  // opts.proposedRow (GATE_LAWN_TROUBLE_AREAS, with opts.proposal) is the row being completed, as a ledger row would hold it:
  // { application_rate, rate_unit, quantity_applied, quantity_unit, area_treated_sqft }. A v13 yearly amount cap then counts that
  // row exactly as the closeout audit will count it once recorded (see evaluateV13AmountCap).
  // opts.place (GATE_LAWN_TROUBLE_AREAS; a place id of lawn-trouble-areas.js) judges the product's own history, its yearly
  // count and its minimum interval (and the v13 yearly amount) at that PLACE of the lawn: the rows placed elsewhere on the
  // lawn are left out, a row with no place on record still counts. The shared active-ingredient cap, the MOA rotation and
  // every limit that is not about this product's own applications stay lawn-wide.
  async checkLimits(customerId, productId, proposedDate = new Date(), database = db, opts = {}) {
    const product = await database('products_catalog').where({ id: productId }).first();
    if (!product) return { allowed: true, warnings: [], blocks: [] };

    // `uses`: every limit judged, with how much of it is used, whether or not it was reached (the job card's yearly use).
    const results = { allowed: true, warnings: [], blocks: [], uses: [] };
    const customer = await database('customers').where({ id: customerId }).first();
    const jurisdictions = this.getJurisdictions(customer);
    const yearStart = this.getYearStart(proposedDate);

    // Product-specific history
    // Retracted rows (recap deselection corrections) never count toward
    // application limits.
    // Applications on or before the day judged, as the shared cap reads them: a backdated
    // completion is not held against an application that had not happened yet. The treated
    // property and the visit being planned scope this history exactly as they scope the shared
    // cap below; a caller that passes neither reads the customer's whole history.
    const priorApplications = () => scopeHistoryToTreatment(countedApplications(database, customerId, product)
      .where('application_date', '<=', etCalendarDayOf(proposedDate))
      .whereNull('retracted_at'), database, opts, 'property_application_history')
      .orderBy('application_date', 'desc');
    const history = await priorApplications().where('application_date', '>=', yearStart);
    // The window the product's own yearly count and v13 yearly amount cover (the calendar year, or a rolling 365 days).
    const window = await this.countWindow(database, product, proposedDate);
    const countHistory = window.rolling ? await priorApplications().where('application_date', '>=', window.start) : history;

    // Chronological property+category MOA history up to proposedDate (unfiltered by target moa_group
    // so intervening rotations properly reset consecutive streaks).
    const moaHistory = await loadMoaHistory(database, customerId, product, proposedDate, opts);

    // Get applicable limits
    // The v13 program's own count cap (Celsius: 2) while GATE_LAWN_V13 is on; the stored row is the legacy value.
    const productLimits = await applyV13CountCaps(database, product, await database('product_limits').where({ product_id: productId }), productId);
    const moaLimits = await loadMoaLimits(database, product);
    const rawNitrogenLimits = this.isNitrogenFertilizer(product)
      ? await database('product_limits').where({ match_type: 'nitrogen' }).where(function () {
          this.whereNull('jurisdiction').orWhereIn('jurisdiction', [...jurisdictions, 'all']);
        }) : [];
    const nitrogenLimits = filterNitrogenBlackoutLimits(rawNitrogenLimits, opts);

    // Bermuda removal rows: inert unless the gate is on (gate off, every result is the
    // one before the rows existed); when on, their history is the treated property's.
    const bermudaLive = require('../config/feature-gates').lawnBermudaRemovalLive?.() === true;
    const allLimits = [...productLimits, ...moaLimits, ...nitrogenLimits]
      .filter((limit) => !isBermudaProgramRow(limit) || (bermudaLive && opts.program === BERMUDA_PROGRAM));
    // The rows judged on the product's own history (every row but a bermuda removal row).
    const ownLimits = allLimits.filter((limit) => !isBermudaProgramRow(limit));
    // A minimum interval spans the new year (a December application and a February one are 50
    // days apart): it reads the latest earlier application whatever its calendar year. This
    // year's newest row is that application when there is one; only an empty year looks back.
    const needsInterval = ownLimits.some((limit) => limit.limit_type === 'min_interval_days');
    const lastApplication = history[0] || (needsInterval ? await priorApplications().first() : null);

    // A yearly count is per lawn. With a treated property the history is already that property's; a
    // caller with none (the compliance page, the legacy check-limits route) is judged on the busiest
    // property of the customer, never on the sum across properties.
    const needsAnnual = ownLimits.some((limit) => limit.limit_type === 'annual_max_apps');
    const annualCount = needsAnnual ? await this.annualCountFor(database, countHistory, opts) : history.length;

    const own = { limitHistory: history, counted: { lastApplication, annualCount } };
    const bermudaCtx = { customerId, productId, yearStart, proposedDate, ...opts };
    for (const limit of allLimits) {
      // A bermuda removal row is judged on the step's own history, never the product's own rows.
      const { limitHistory, counted } = isBermudaProgramRow(limit) ? await this.bermudaLimitInputs(database, limit, bermudaCtx) : own;
      const check = await this.evaluateLimit(limit, limitHistory, moaHistory, proposedDate, product, database, { customerId, yearStart, window, ...counted, ...opts });
      results.uses.push({ type: limit.limit_type, limit: Number(limit.limit_value), current: check.current, max: check.max, violated: check.violated === true, when: window.when });

      if (check.violated) {
        const entry = {
          type: limit.limit_type,
          matchType: limit.match_type || null,
          matchValue: limit.match_value || null,
          ...(check.moaGroup ? { moaGroup: check.moaGroup } : {}),
          message: check.message,
          description: limit.description,
          current: check.current,
          max: check.max,
        };
        if (limit.severity === 'hard_block') {
          results.blocks.push(entry);
          results.allowed = false;
        } else {
          results.warnings.push({ ...entry, severity: limit.severity });
        }
      } else if (check.approaching) {
        results.warnings.push({ type: limit.limit_type, severity: 'info', message: check.message, current: check.current, max: check.max });
      }
    }

    // Multi-product and rolling yearly chemical sums (turf bifenthrin, combined sulfentrazone,
    // Snapshot 2.5TG rolling 365-day mass): strictly warn-only, never blocks (owner 2026-11-26).
    results.warnings.push(...await yearlyChemicalSumWarnings({
      product, customerId, proposedDate, database, opts, scopeHistoryToTreatment, sizingNote, shiftDay,
    }));

    return results;
  }

  // The season history for a bermuda removal limit: Recognition applications (the step's
  // marker, for both products), the treated property's rows plus rows with an unknown
  // property (no property: the whole customer), leaving out the visit being planned or
  // rebuilt.
  // What one bermuda removal limit row is judged on: the step's own history this year (read once
  // per check, kept on `ctx`), its length as the yearly count, and its newest row as the last
  // application. The interval spans the new year like every other interval: with no spray yet
  // this year it reads the latest earlier one (a late-December spray still holds an early-January one).
  async bermudaLimitInputs(database, limit, ctx) {
    if (!ctx.history) ctx.history = await this.propertyHistory(database, ctx);
    // A WRITE (ctx.wholeYear: a completion about to record the spray) is judged against the
    // nearest spray on either side, so a backdated completion cannot land inside 42 days of a
    // later recorded spray. A plan reads only what came before its date.
    if (ctx.wholeYear && limit.limit_type === 'min_interval_days') {
      return { limitHistory: ctx.history, counted: { annualCount: ctx.history.length, lastApplication: await this.propertyNearestApplication(database, ctx) } };
    }
    const needsPrior = !ctx.history.length && limit.limit_type === 'min_interval_days';
    const lastApplication = needsPrior ? await this.propertyLastApplication(database, ctx) : (ctx.history[0] || null);
    return { limitHistory: ctx.history, counted: { annualCount: ctx.history.length, lastApplication } };
  }

  // The bermuda removal spray nearest to the date judged, before or after it, or null.
  async propertyNearestApplication(database, ctx) {
    const query = (await this.bermudaHistoryQuery(database, ctx))();
    return (await query.select('pah.*')
      .orderByRaw('abs(pah.application_date - ?::date) asc', [etCalendarDayOf(ctx.proposedDate)]).first()) || null;
  }

  async propertyHistory(database, ctx) {
    return (await this.bermudaHistoryQuery(database, ctx))().where('pah.application_date', '>=', ctx.yearStart)
      .where('pah.application_date', '<=', `${String(ctx.yearStart).slice(0, 4)}-12-31`)
      .select('pah.*').orderBy('pah.application_date', 'desc');
  }

  // The latest bermuda removal spray on or before the date judged, whatever its calendar year (the
  // minimum interval spans the new year), or null.
  async propertyLastApplication(database, ctx) {
    return (await (await this.bermudaHistoryQuery(database, ctx))().select('pah.*').orderBy('pah.application_date', 'desc').first()) || null;
  }

  // A builder of the query for Recognition applications (the step's marker, for both products) of
  // the treated property. It resolves to a FUNCTION: a query builder returned from an async method
  // would run when awaited.
  async bermudaHistoryQuery(database, { customerId, productId, proposedDate, propertyId, excludeScheduledServiceId, wholeYear = false }) {
    const rateRow = await database('product_limits').where({ match_value: BERMUDA_PROGRAM, limit_type: 'annual_max_rate' }).first('product_id');
    return () => {
      const query = database('property_application_history as pah')
        .where({ 'pah.customer_id': customerId, 'pah.product_id': rateRow?.product_id || productId })
        .whereNull('pah.retracted_at');
      // A plan reads sprays on or before the date judged, as the active-ingredient cap does: a
      // plan rebuilt for April is not withheld by a June spray that had not happened yet. A
      // write (wholeYear) reads both sides of its date.
      if (!wholeYear) query.where('pah.application_date', '<=', etCalendarDayOf(proposedDate));
      scopeHistoryToTreatment(query, database, { propertyId, excludeScheduledServiceId }, 'pah');
      return query;
    };
  }

  async evaluateLimit(limit, history, moaHistory, proposedDate, product, database = db, ctx = {}) {
    // product_limits.limit_value is a pg decimal — node-pg returns it as a
    // STRING ('14.0000'); coerce once so `< minDays + 7` etc. stay numeric.
    const limitValue = limit.limit_value == null ? null : Number(limit.limit_value);
    switch (limit.limit_type) {
      case 'annual_max_apps': return this.evaluateAnnualCount(limitValue, history, product, ctx);

      case 'min_interval_days': {
        const last = ctx.lastApplication || history[0];
        if (!last) return { violated: false };
        // pg `date` columns arrive as JS Date objects (no type parser is
        // configured) — normalize to YYYY-MM-DD before building the anchor.
        // Both operands are ET calendar days anchored at noon UTC so the
        // interval is whole days regardless of the proposed instant's clock.
        const lastApp = new Date(etCalendarDayOf(last.application_date) + 'T12:00:00Z');
        // proposedDate may itself be a hydrated pg DATE (admin-dispatch passes
        // svc.scheduled_date) — etCalendarDayOf keeps its literal calendar day.
        const proposedDay = new Date(etCalendarDayOf(proposedDate) + 'T12:00:00Z');
        // Whole days between the two, whichever came first (a write-time bermuda check may read a LATER spray).
        const daysSince = Math.floor(Math.abs(proposedDay - lastApp) / 86400000);
        const minDays = limitValue;
        if (daysSince < minDays) return { violated: true, message: intervalViolationMessage(product, { daysSince, minDays, lastApp, proposedDay }), current: daysSince, max: minDays };
        if (daysSince < minDays + 7) return { approaching: true, message: `${product.name}: ${daysSince} days since last app (min ${minDays}). Just cleared.`, current: daysSince, max: minDays };
        return { violated: false, current: daysSince, max: minDays };
      }

      case 'annual_max_rate': {
        if (limit.match_type === AI_CAP) return this.evaluateActiveIngredientCap(limit, product, { ...ctx, proposedDate }, database);
        if (limit.match_type === V13_AMOUNT) return this.evaluateV13AmountCap(limit, product, { ...ctx, proposedDate }, database);
        const { totalApplied, note, reached } = yearRateTotal(limit, history, ctx);
        const maxRate = limitValue;
        if (reached) {
          return { violated: true, message: `${product.name}: cumulative ${totalApplied.toFixed(3)} ${limit.limit_unit}${note} approaching/exceeding max ${maxRate}.`, current: totalApplied, max: maxRate };
        }
        return { violated: false, current: totalApplied, max: maxRate };
      }

      case 'seasonal_blackout': {
        if (!limit.season_start || !limit.season_end) return { violated: false };
        // Compare ET calendar days (YYYY-MM-DD), not Date objects — blackout
        // windows are legal calendar dates, not absolute timestamps.
        // proposedDate may be a hydrated pg DATE (UTC midnight) — keep its
        // literal calendar day rather than shifting to the prior ET day.
        const proposedYMD = etCalendarDayOf(proposedDate);
        // season_start/season_end are pg `date` columns → JS Date objects;
        // String(date).slice(5, 10) yields "Jun 0", never a MM-DD.
        const startMMDD = etCalendarDayOf(limit.season_start).slice(5, 10);
        const endMMDD = etCalendarDayOf(limit.season_end).slice(5, 10);
        const proposedMMDD = proposedYMD.slice(5, 10);
        const wraps = startMMDD > endMMDD;
        const inRange = wraps
          ? (proposedMMDD >= startMMDD || proposedMMDD <= endMMDD)
          : (proposedMMDD >= startMMDD && proposedMMDD <= endMMDD);
        if (inRange) {
          const startLabel = `${startMMDD.slice(0, 2)}/${startMMDD.slice(3)}`;
          const endLabel = `${endMMDD.slice(0, 2)}/${endMMDD.slice(3)}`;
          return { violated: true, message: `BLACKOUT: ${(limit.jurisdiction || '').replace(/_/g, ' ')} restricts nitrogen ${startLabel} — ${endLabel}. Use iron/potassium only.`, current: 'in_blackout', max: 'none' };
        }
        // Approaching-window check: compute days-until using ET calendar math.
        const proposedYear = Number(proposedYMD.slice(0, 4));
        const startYear = proposedMMDD <= startMMDD ? proposedYear : proposedYear + 1;
        const startDate = new Date(`${startYear}-${startMMDD}T12:00:00Z`);
        const proposedAnchor = new Date(`${proposedYMD}T12:00:00Z`);
        const daysUntil = Math.floor((startDate - proposedAnchor) / 86400000);
        if (daysUntil > 0 && daysUntil <= 14) return { approaching: true, message: `Nitrogen blackout starts in ${daysUntil} days. May be last nitrogen window.`, current: daysUntil, max: 0 };
        return { violated: false };
      }

      case 'consecutive_use_max':
      case 'moa_rotation_max':
        return evaluateMoaRotation(limit, limitValue, moaHistory, product, ctx);

      default: return { violated: false };
    }
  }

  // The yearly count of a product's own applications (calendar year, or the rolling 365 days of its v13 cap entry; see windowOf).
  evaluateAnnualCount(max, history, product, ctx) {
    const count = ctx.annualCount ?? history.length;
    const { when } = this.windowOf(ctx);
    if (count >= max) return { violated: true, message: `${product.name}: ${count}/${max} applications ${when} — LIMIT REACHED.`, current: count, max };
    if (count >= max - 1) return { approaching: true, message: `${product.name}: ${count}/${max} ${when} — this would be the LAST allowed.`, current: count, max };
    return { violated: false, current: count, max };
  }

  // The window a product's yearly count and amount cover, for a judged day: { start, rolling, when, of }. The calendar year of the day,
  // unless the product's v13 cap entry says `yearWindow: 'rolling365'` (see ROLLING_365). Gate off: the calendar year.
  async countWindow(database, product, day) {
    const entry = await v13CapEntryFor(database, product.id, product.name);
    return this.windowFor(etCalendarDayOf(day), entry && (entry.yearWindow || entry.annualAmount?.yearWindow));
  }

  // The same window for a reader that has a product NAME and no product row (the portal's Celsius count): the cap entry of that name
  // while GATE_LAWN_V13 is live, else the calendar year.
  windowForName(name, day) {
    const entry = require('../config/feature-gates').lawnV13Live?.() === true ? v13CountCapFor(name) : null;
    return this.windowFor(day, entry && entry.yearWindow);
  }

  windowFor(day, yearWindow) {
    const rolling = yearWindow === ROLLING_365;
    return { rolling, start: rolling ? shiftDay(day, 1 - ROLLING_DAYS) : `${day.slice(0, 4)}-01-01`, ...WINDOW_WORDS[rolling ? 'rolling' : 'calendar'] };
  }

  // A caller's window (ctx.window), else the calendar year.
  windowOf(ctx) {
    return ctx.window || WINDOW_WORDS.calendar;
  }

  // The season's applications of every product that shares this limit's active
  // ingredient, each as a share of its own product's cap, plus the application
  // being planned. An application that cannot be sized from its recorded rate or
  // quantity counts at its product's standard rate; one with no cap row for its
  // product is named, never counted as nothing.
  async evaluateActiveIngredientCap(limit, product, ctx, database = db) {
    const key = String(limit.match_value || '').trim();
    const like = `%${key.replace(/[\\%_]/g, '\\$&')}%`; // anywhere in the text: a mix may list it second
    const query = database('property_application_history as pah')
      .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
      .leftJoin('product_limits as pl', function joinCapRow() {
        this.on('pl.product_id', 'pah.product_id')
          .andOnVal('pl.match_type', AI_CAP).andOnVal('pl.match_value', key).andOnVal('pl.limit_type', 'annual_max_rate');
      })
      .where('pah.customer_id', ctx.customerId)
      .where('pah.application_date', '>=', ctx.yearStart)
      // Applications on or before the date judged: a backdated January completion is not
      // counted against October's application, which had not happened yet.
      .where('pah.application_date', '<=', etCalendarDayOf(ctx.proposedDate))
      .whereNull('pah.retracted_at')
      .where(function sharesIngredient() {
        this.whereRaw('pc.active_ingredient ILIKE ?', [like]).orWhereRaw('pah.active_ingredient ILIKE ?', [like]);
      })
      .select('pah.application_rate', 'pah.rate_unit', 'pah.quantity_applied', 'pah.quantity_unit', 'pah.area_treated_sqft',
        'pl.limit_value', 'pl.limit_unit', 'pc.default_rate_per_1000', 'pc.rate_unit as catalog_rate_unit');
    // The treated property (the one frozen on the ledger row, a legacy row's visit property as the
    // fallback) and the visit being planned: the same scope every other per-lawn reader uses.
    scopeHistoryToTreatment(query, database, { propertyId: ctx.propertyId, excludeScheduledServiceId: ctx.excludeScheduledServiceId }, 'pah');
    const history = await query;

    let used = 0;
    let unsized = 0;
    let estimated = 0;
    for (const row of history) {
      const sized = capShare(row);
      if (!sized) { unsized += 1; continue; }
      used += sized.share;
      if (sized.estimated) estimated += 1;
    }

    const proposed = ctx.proposed
      ? rateInUnit(ctx.proposed.ratePer1000, ctx.proposed.unit, capUnitOf(limit.limit_unit)) / Number(limit.limit_value)
      : 0;
    const adds = Number.isFinite(proposed) && proposed > 0 ? proposed : 0;
    const total = used + adds;
    const detail = sizingNote(unsized, estimated);
    const label = `${product.name}: ${key} across all products this year is ${pct(used)}% of the yearly label cap`;
    const withThis = adds ? `; this application brings it to ${pct(total)}%` : '';
    if (used >= 1 || total > 1 + 1e-9) {
      return { violated: true, message: `${label}${withThis} — ${used >= 1 ? 'LIMIT REACHED' : 'THIS APPLICATION WOULD EXCEED IT'}${detail}.`, current: pct(used), max: 100 };
    }
    // Approaching is the projected season (earlier applications plus the one being planned).
    if (total >= AI_CAP_APPROACHING || unsized) {
      return { approaching: true, message: `${label}${withThis}${detail}.`, current: pct(used), max: 100 };
    }
    return { violated: false, current: pct(used), max: 100 };
  }

  // The program's dose of a product, by product id: the highest rate any staged v13 protocol row states for it (the plan's
  // own rows; Arena 0.2203 oz). { ratePer1000: null } when no row states one: the caller counts the cap's fallback rate.
  async programDose(database, productId) {
    const row = await database('lawn_protocol_products as p')
      .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
      .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id')
      .where({ 'p.product_id': productId, 'l.version': V13_VERSION })
      .where('p.rate_per_1000', '>', 0)
      .orderBy('p.rate_per_1000', 'desc')
      .first('p.rate_per_1000', 'p.rate_unit');
    return row ? { ratePer1000: Number(row.rate_per_1000), unit: row.rate_unit } : { ratePer1000: null, unit: null };
  }

  // The v13 yearly AMOUNT cap on one product (Arena: 0.294 oz per 1,000 sq ft, GATE_LAWN_V13): the lawn's
  // recorded applications of this product this year, each as a share of the cap (an unreadable one counts
  // at the cap row's fallback rate), plus the application being planned. Per 1,000 sq ft of the treated
  // area, as the shared active-ingredient cap reads it: a spot is its recorded rate, not scaled to its area.
  async evaluateV13AmountCap(limit, product, ctx, database = db) {
    const win = v13AmountWindow(limit, ctx, (d, w) => this.windowFor(d, w));
    const query = amountHistoryProducts(database('property_application_history as pah')
      .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
      .where('pah.customer_id', ctx.customerId), database, product, limit)
      .where('pah.application_date', '>=', win.start)
      .where('pah.application_date', '<=', etCalendarDayOf(ctx.proposedDate))
      .whereNull('pah.retracted_at')
      .select('pah.application_rate', 'pah.rate_unit', 'pah.quantity_applied', 'pah.quantity_unit', 'pah.area_treated_sqft',
        'pah.property_id', 'pah.service_record_id', 'pc.default_rate_per_1000', 'pc.rate_unit as catalog_rate_unit');
    scopeHistoryToTreatment(query, database, { propertyId: ctx.propertyId, excludeScheduledServiceId: ctx.excludeScheduledServiceId, place: ctx.place }, 'pah');
    const { share: used, estimated } = await this.lawnAmountShare(database, await query, limit, { propertyId: ctx.propertyId });
    const cap = Number(limit.limit_value);
    const amountUsed = Math.round(used * cap * 10000) / 10000;
    // The application being planned. A named dose is read in the cap's unit (`unit`, or `rateUnit` as the plan rows spell it). A
    // proposal (opts.proposal: the compliance route, the plan's selected products) whose dose is missing or unreadable counts the
    // program's own dose for the product, by product id, from ANY staged v13 window (Arena 0.2203 oz even in October, a month
    // that has no Arena row), and failing that the fixed fallback rate: a proposal never reads as fitting when it does not.
    // A status read (the compliance page, a read after the ledger write) names no dose, is no proposal, and adds nothing.
    const capUnit = capUnitOf(limit.limit_unit);
    const readable = (dose) => {
      const size = dose ? rateInUnit(dose.ratePer1000, dose.unit ?? dose.rateUnit, capUnit) : null;
      return size > 0 ? size : null;
    };
    // GATE_LAWN_TROUBLE_AREAS: the /complete preflight names the row it is about to record (`proposedRow`: the rate, the typed quantity
    // and the row's own spot area, as the ledger will hold them). It is sized by v13AmountShare, the very function that sizes a recorded
    // ledger row for the closeout audit (the recorded rate when readable, else the quantity over the treated area, else the cap row's
    // FIXED fallback rate), so the preflight and the audit can never disagree on a row: a quantity with no spot area counts the same
    // fallback in both. A proposal with no row (the plan's selected products, the sheet's reads, the compliance route) has no dose
    // entered yet, so it counts the program's dose, then the same fixed fallback.
    const rowShare = ctx.proposedRow ? v13AmountShare(ctx.proposedRow, limit) : null;
    let dose = readable(ctx.proposed);
    if (dose == null && ctx.proposal && !rowShare) dose = readable(await this.programDose(database, product.id));
    const adds = rowShare ? rowShare.share : (dose != null ? dose / cap : ((ctx.proposed || ctx.proposal) ? Number(limit.fallback_rate) / cap : 0));
    const total = used + adds;
    const detail = estimated ? ` (${estimated} earlier application${estimated === 1 ? '' : 's'} sized at the standard rate)` : '';
    const label = `${product.name}: ${win.phrase} on the lawn total ${pct(used)}% of the yearly label amount (${limit.limit_value} ${capUnitOf(limit.limit_unit)} per 1,000 sq ft)`;
    const withThis = adds ? `; this application brings it to ${pct(total)}%` : '';
    if (used >= 1 - 1e-9 || total > 1 + 1e-9) {
      return { violated: true, message: `${label}${withThis} — ${used >= 1 - 1e-9 ? 'LIMIT REACHED' : 'THIS APPLICATION WOULD EXCEED IT'}${detail}.`, current: pct(used), max: 100, amountUsed };
    }
    if (total >= AI_CAP_APPROACHING) return { approaching: true, message: `${label}${withThis}${detail}.`, current: pct(used), max: 100, amountUsed };
    return { violated: false, current: pct(used), max: 100, amountUsed };
  }

  async getPropertyComplianceStatus(customerId) {
    const customer = await db('customers').where({ id: customerId }).first();
    const county = this.getCounty(customer);
    const yearStart = this.getYearStart(new Date());
    const today = etCalendarDayOf(new Date());

    // Read from the EARLIER of January 1 and the rolling window's start (the rolling start is before January 1 for most of the year, but
    // on 30 and 31 December of a leap year it is 1 or 2 January), then judge each product over its own window: the calendar year, or
    // the 365 days of a rolling product (countWindow). The totals and the nitrogen budget below stay on the calendar year.
    const rollingStart = this.windowFor(today, ROLLING_365).start;
    const loaded = await db('property_application_history')
      .where({ customer_id: customerId }).where('application_date', '>=', rollingStart < yearStart ? rollingStart : yearStart)
      .whereNull('property_application_history.retracted_at')
      .leftJoin('products_catalog', 'property_application_history.product_id', 'products_catalog.id')
      .select('property_application_history.*', 'products_catalog.name as product_name')
      .orderBy('application_date', 'desc');
    const applications = loaded.filter((app) => etCalendarDayOf(app.application_date) >= yearStart);

    const byProduct = {};
    for (const app of loaded) {
      if (!byProduct[app.product_id]) byProduct[app.product_id] = { name: app.product_name, apps: [] };
      byProduct[app.product_id].apps.push(app);
    }

    const status = { products: [], warnings: 0, blocks: 0, county, totalApplications: applications.length };
    for (const [productId, data] of Object.entries(byProduct)) {
      const { start } = await this.countWindow(db, { id: productId, name: data.name }, today);
      const inWindow = data.apps.filter((app) => etCalendarDayOf(app.application_date) >= start);
      if (!inWindow.length) continue;
      const check = await this.checkLimits(customerId, productId);
      status.products.push({ productId, productName: data.name, applicationsThisYear: inWindow.length, lastApplied: inWindow[0]?.application_date, limits: check });
      status.warnings += check.warnings.length;
      status.blocks += check.blocks.length;
    }

    // Nitrogen budget
    const nitrogenApps = applications.filter(a => this.isNitrogenFertilizer(a));
    const totalN = nitrogenApps.reduce((sum, a) => {
      const npk = (a.product_name || '').match(/(\d+)-(\d+)-(\d+)/);
      const nPct = npk ? parseInt(npk[1]) / 100 : 0;
      return sum + ((parseFloat(a.quantity_applied) || 0) * nPct);
    }, 0);

    status.nitrogenBudget = {
      applied: Math.round(totalN * 100) / 100,
      limit: 4.0, remaining: Math.round((4.0 - totalN) * 100) / 100,
      unit: 'lb N/1000sf', county,
      inBlackout: this.isInBlackout(new Date(), county, customer),
    };

    return status;
  }

  // The county a customer's nitrogen rules come from, as the product_limits jurisdiction string; 'all' when none can be told.
  getCounty(customer) {
    return this.getCounties(customer)[0] || 'all';
  }

  // Every county whose nitrogen rules apply to a customer (a straddling place lists both, so the stricter of the two applies). The ZIP
  // decides whenever it is one the repo knows, because it is the more precise datum; the city name is the fallback when it is not:
  //  1. a ZIP the service-area map lists under two counties: exactly those two, read from the map (34228 and 34243: Sarasota and
  //     Manatee; 34223 and 34224: Sarasota and Charlotte);
  //  2. a ZIP in one county (config/address-county.js, the table the watering rules use): that county, whatever the city says;
  //  3. no usable ZIP: the eleven cities this function always mapped, Longboat Key (Manatee and Sarasota), then the whole-county
  //     cities of the repo table (Punta Gorda and Port Charlotte: Charlotte; Anna Maria, Holmes Beach, Bradenton Beach, Myakka City:
  //     Manatee; Siesta Key: Sarasota);
  //  4. nothing found: [] (getCounty answers 'all', no county rule applies).
  getCounties(customer) {
    if (!customer) return [];
    const zip = String(customer.zip || '').trim().slice(0, 5);
    const byZip = SHARED_ZIP_COUNTIES.get(zip) || [resolveAddressCounty({ zip })].filter(Boolean).map((county) => `${county.toLowerCase()}_county`);
    return byZip.length ? byZip : this.countiesOfCity(String(customer.city || '').trim().toLowerCase());
  }

  countiesOfCity(city) {
    if (['bradenton', 'lakewood ranch', 'parrish', 'palmetto', 'ellenton'].includes(city)) return ['manatee_county'];
    if (['sarasota', 'venice', 'nokomis', 'osprey', 'north port', 'englewood'].includes(city)) return ['sarasota_county'];
    if (city === 'longboat key') return ['sarasota_county', 'manatee_county'];
    const county = resolveAddressCounty({ city });
    return county ? [`${county.toLowerCase()}_county`] : [];
  }

  isNorthPortCustomer(customer) {
    if (!customer) return false;
    const zip = String(customer.zip || '').trim().slice(0, 5);
    if (zip) {
      if (NORTH_PORT_ZIPS.has(zip)) return true;
      if (SHARED_ZIP_COUNTIES.has(zip) || resolveAddressCounty({ zip })) return false;
    }
    const city = String(customer.city || '').trim().toLowerCase().replace(/^city of\s+/, '');
    return city === 'north port';
  }

  getJurisdictions(customer) {
    const counties = this.getCounties(customer);
    return this.isNorthPortCustomer(customer) ? ['north_port', ...counties] : counties;
  }

  isNitrogenFertilizer(product) {
    const cat = (product.category || '').toLowerCase();
    if (cat !== 'fertilizer') return false;
    const name = (product.name || product.product_name || '').toLowerCase();
    const npk = name.match(/(\d+)-(\d+)-(\d+)/);
    if (npk && parseInt(npk[1]) > 0) return true;
    if (name.includes('urea') || name.includes('ammonium') || name.includes('nitrogen')) return true;
    return false;
  }

  isInBlackout(date, county, customer = null, opts = {}) {
    const month = etParts(date).month; // 1-12 (ET calendar month)
    if (!isLandscapePlantService(opts) && (county === 'north_port' || (customer && this.isNorthPortCustomer(customer)))) {
      return month >= 4 && month <= 9; // April-Sept inclusive (City of North Port turf blackout)
    }
    if (county !== 'sarasota_county' && county !== 'manatee_county' && county !== 'charlotte_county') return false;
    return month >= 6 && month <= 9;   // June-Sept inclusive — was UTC month 5-8
  }

  // Accepts a true instant or a hydrated pg DATE — etCalendarDayOf keeps a
  // UTC-midnight Jan 1 as Jan 1 (etParts would read it as Dec 31 ET).
  // The per-lawn yearly count of already-loaded history rows (see checkLimits).
  async annualCountFor(database, history, opts = {}) {
    if (opts.propertyId || history.length < 2) return history.length;
    return worstPropertyCount(await this.placeOnProperty(database, history));
  }

  // The rows with `treated_property_id`: the property frozen on the ledger row; a legacy row without one
  // falls back to its visit's property; null = it cannot be placed (counted at every property).
  async placeOnProperty(database, history) {
    const legacyRecordIds = [...new Set(history.filter((row) => !row.property_id).map((row) => row.service_record_id).filter(Boolean))];
    const placed = legacyRecordIds.length
      ? await database('service_records as sr_prop')
        .leftJoin('scheduled_services as ss_prop', 'sr_prop.scheduled_service_id', 'ss_prop.id')
        .whereIn('sr_prop.id', legacyRecordIds).select('sr_prop.id as record_id', 'ss_prop.property_id')
      : [];
    const propertyOf = new Map((placed || []).map((row) => [String(row.record_id), row.property_id]));
    return history.map((row) => ({
      ...row,
      treated_property_id: row.property_id || (row.service_record_id ? propertyOf.get(String(row.service_record_id)) || null : null),
    }));
  }

  // The v13 yearly amount of already-loaded history rows, as a share of the cap, per lawn: with a treated
  // property the rows are already that property's (summed); a caller with none (the compliance page, the
  // legacy check-limits route) is judged on the busiest property of the customer, never the sum across
  // properties. Rows that cannot be sized count at the cap row's fallback rate.
  async lawnAmountShare(database, rows, limit, { propertyId } = {}) {
    const sized = rows.map((row) => v13AmountShare(row, limit));
    const estimated = sized.filter((entry) => entry.estimated).length;
    if (propertyId || rows.length < 2) return { share: sized.reduce((sum, entry) => sum + entry.share, 0), estimated };
    const placed = await this.placeOnProperty(database, rows);
    return { share: worstPropertyTotal(placed.map((row, index) => ({ treated_property_id: row.treated_property_id, share: sized[index].share })), (entry) => entry.share), estimated };
  }

  // The closeout audit of one recorded application, whatever order the visits were recorded in
  // (a backdated closeout included). It judges the product-level hard_block count limits on the
  // service date and returns EVERY violated one:
  //   annual_max_apps  the other applications of the product in the whole calendar year of the date
  //                    (before AND after it) already fill the cap;
  //   min_interval_days the nearest application on EACH side of the date, in any calendar year, is
  //                    closer than the minimum.
  // Scoped to the treated property, the visit's own ledger rows left out, retracted rows ignored.
  async auditHardCountLimits(customerId, productId, serviceDate, database = db, opts = {}) {
    const product = await database('products_catalog').where({ id: productId }).first();
    if (!product) return [];
    const limits = (await applyV13CountCaps(database, product, await database('product_limits')
      .where({ product_id: productId, match_type: 'product' })
      .whereIn('limit_type', ['annual_max_apps', 'min_interval_days']), productId))
      // A bermuda removal row is the step's own limit (judged by the step's check, on the step's
      // history): the generic closeout audit never reads it, so Fusilade II used alone for bed or
      // border work is not reported against the step's 2 a year or 42 days.
      .filter((limit) => limit.severity === 'hard_block' && !isBermudaProgramRow(limit));
    if (!limits.length) return [];
    const day = etCalendarDayOf(serviceDate);
    const others = () => scopeHistoryToTreatment(countedApplications(database, customerId, product)
      .whereNull('retracted_at'), database, opts, 'property_application_history');
    const window = await this.countWindow(database, product, day);
    const violations = [];
    for (const limit of limits) {
      const max = Number(limit.limit_value);
      let violation;
      if (limit.limit_type === 'annual_max_apps') violation = await this.auditAnnualCount(others, product, day, max, window, await this.ownApplicationsBeyondFirst(database, customerId, product, opts));
      else if (limit.match_type === V13_AMOUNT) violation = await this.auditAmount(database, customerId, product, day, limit, opts);
      else violation = await this.auditInterval(others, product, day, max, await this.ownApplicationsBeyondFirst(database, customerId, product, opts));
      if (violation) violations.push({ ...violation, limitId: limit.id, description: limit.description });
    }
    return violations;
  }

  // The other applications of the product on the visit being audited, beyond the first: a visit that recorded the product twice
  // (a Tree & Shrub host row and an area add-on row of the same product) made two applications, and the audit judges the
  // visit's FIRST as the one the others are compared with. 0 for a visit with one row, and when no visit is named.
  // Keyed on the DATA, never on the area add-on sale gate: a visit booked while the gate was on is completed and audited
  // after it is turned off, and its second application must still count. A caller that already knows the visit has no add-on
  // row says so (`addOnRows: false`) and the audit reads nothing extra.
  async ownApplicationsBeyondFirst(database, customerId, product, opts = {}) {
    if (!opts.excludeScheduledServiceId || opts.addOnRows === false) return 0;
    const row = await countedApplications(database, customerId, product).whereNull('retracted_at')
      .whereIn('service_record_id', database('service_records').where({ scheduled_service_id: opts.excludeScheduledServiceId }).select('id'))
      .count('* as n').first();
    return Math.max(0, Number(row && row.n) - 1) || 0;
  }

  // A rolling-365 product (see ROLLING_365): the recorded application is flagged when ANY 365-day window that contains its day already
  // holds `max` other applications (so this one would be the max + 1th inside that window). Windows reach 364 days either side.
  // `ownBeyondFirst`: this visit's own applications of the product beyond its first (see ownApplicationsBeyondFirst).
  async auditRollingCount(others, product, day, max, ownBeyondFirst = 0) {
    const rows = await others().where('application_date', '>=', shiftDay(day, 1 - ROLLING_DAYS)).where('application_date', '<=', shiftDay(day, ROLLING_DAYS - 1)).select('id', 'application_date');
    const fullest = Math.max(0, ...windowsAround(dated(rows), day).map((set) => set.length)) + ownBeyondFirst;
    if (fullest < max) return null;
    return { type: 'annual_max_apps', message: `${product.name}: ${fullest}/${max} other applications within 365 days of ${day} — LIMIT REACHED.`, current: fullest, max };
  }

  async auditAnnualCount(others, product, day, max, window = this.windowFor(day, null), ownBeyondFirst = 0) {
    if (window.rolling) return this.auditRollingCount(others, product, day, max, ownBeyondFirst);
    const year = day.slice(0, 4);
    const rows = await others().where('application_date', '>=', `${year}-01-01`).where('application_date', '<=', `${year}-12-31`).select('id');
    const used = rows.length + ownBeyondFirst;
    if (used < max) return null;
    return { type: 'annual_max_apps', message: `${product.name}: ${used}/${max} other applications in ${year} — LIMIT REACHED.`, current: used, max };
  }

  async auditRollingAmount(database, customerId, product, day, limit, opts = {}) {
    const start = shiftDay(day, 1 - ROLLING_DAYS);
    const end = shiftDay(day, ROLLING_DAYS - 1);
    const rangeRows = (query) => amountHistoryProducts(query.where({ 'pah.customer_id': customerId }), database, product, limit).whereNull('pah.retracted_at')
      .where('pah.application_date', '>=', start).where('pah.application_date', '<=', end)
      .select('pah.application_date', 'pah.application_rate', 'pah.rate_unit', 'pah.quantity_applied', 'pah.quantity_unit', 'pah.area_treated_sqft', 'pah.property_id', 'pah.service_record_id',
        'pc.default_rate_per_1000', 'pc.rate_unit as catalog_rate_unit');
    const base = () => database('property_application_history as pah').leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id');
    const others = await scopeHistoryToTreatment(rangeRows(base()), database, opts, 'pah');
    const own = opts.excludeScheduledServiceId
      ? await scopeHistoryToTreatment(rangeRows(base()), database, { propertyId: opts.propertyId, place: opts.place }, 'pah')
        .whereIn('pah.service_record_id', database('service_records').where({ scheduled_service_id: opts.excludeScheduledServiceId }).select('id'))
      : [];
    let worstUsed = 0;
    let worstTotal = 0;
    for (const set of windowsAround(dated(others), day)) {
      const slice = set.map((item) => item.row);
      const { share: used } = await this.lawnAmountShare(database, slice, limit, { propertyId: opts.propertyId });
      const { share: total } = await this.lawnAmountShare(database, [...slice, ...own], limit, { propertyId: opts.propertyId });
      if (used > worstUsed) worstUsed = used;
      if (total > worstTotal) worstTotal = total;
    }
    if (worstTotal <= 1 + 1e-9 && worstUsed < 1 - 1e-9) return null;
    return { type: 'annual_max_rate', message: `${product.name}: ${pct(worstTotal)}% of the yearly label amount within 365 days of ${day} — LIMIT EXCEEDED.`, current: pct(worstTotal), max: 100 };
  }

  // The yearly amount: every other application of the product in the calendar year of the date (or any rolling 365-day
  // window containing the date when limit.year_window === 'rolling365') plus this visit's own recorded ones must fit
  // the cap. A visit with no ledger rows of its own adds nothing (only the others filling the cap is flagged).
  async auditAmount(database, customerId, product, day, limit, opts = {}) {
    if (limit.year_window === ROLLING_365) return this.auditRollingAmount(database, customerId, product, day, limit, opts);
    const year = day.slice(0, 4);
    const yearRows = (query) => amountHistoryProducts(query.where({ 'pah.customer_id': customerId }), database, product, limit).whereNull('pah.retracted_at')
      .where('pah.application_date', '>=', `${year}-01-01`).where('pah.application_date', '<=', `${year}-12-31`)
      .select('pah.application_rate', 'pah.rate_unit', 'pah.quantity_applied', 'pah.quantity_unit', 'pah.area_treated_sqft', 'pah.property_id', 'pah.service_record_id',
        'pc.default_rate_per_1000', 'pc.rate_unit as catalog_rate_unit');
    const base = () => database('property_application_history as pah').leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id');
    const others = await scopeHistoryToTreatment(yearRows(base()), database, opts, 'pah');
    const own = opts.excludeScheduledServiceId
      ? await scopeHistoryToTreatment(yearRows(base()), database, { propertyId: opts.propertyId, place: opts.place }, 'pah')
        .whereIn('pah.service_record_id', database('service_records').where({ scheduled_service_id: opts.excludeScheduledServiceId }).select('id'))
      : [];
    // Per lawn: with no treated property the busiest property of the customer is judged (this visit's rows count where it was done).
    const { share: used } = await this.lawnAmountShare(database, others, limit, { propertyId: opts.propertyId });
    const { share: total } = await this.lawnAmountShare(database, [...others, ...own], limit, { propertyId: opts.propertyId });
    if (total <= 1 + 1e-9 && used < 1 - 1e-9) return null;
    return { type: 'annual_max_rate', message: `${product.name}: ${pct(total)}% of the yearly label amount in ${year} — LIMIT EXCEEDED.`, current: pct(total), max: 100 };
  }

  // `ownBeyondFirst`: a second application of the product on this same visit (a host row plus an add-on row) is a
  // zero-day gap, whatever the other visits say.
  async auditInterval(others, product, day, min, ownBeyondFirst = 0) {
    if (ownBeyondFirst > 0 && min > 0) {
      return { type: 'min_interval_days', message: `${product.name}: applied ${ownBeyondFirst + 1} times on this visit (min ${min} days between applications).`, current: 0, max: min };
    }
    const before = await others().where('application_date', '<=', day).orderBy('application_date', 'desc').first('application_date');
    const after = await others().where('application_date', '>', day).orderBy('application_date', 'asc').first('application_date');
    const anchor = new Date(`${day}T12:00:00Z`);
    const gaps = [before, after].filter(Boolean)
      .map((row) => Math.abs(Math.round((anchor - new Date(`${etCalendarDayOf(row.application_date)}T12:00:00Z`)) / 86400000)));
    if (!gaps.length || Math.min(...gaps) >= min) return null;
    const nearest = Math.min(...gaps);
    return { type: 'min_interval_days', message: `${product.name}: only ${nearest} days from another application (min ${min}).`, current: nearest, max: min };
  }

  // The treated-property scope of a history query, for readers outside this class (the area add-on yearly limits
  // count the same rows the closeout audit counts). See scopeHistoryToTreatment.
  scopeHistoryToTreatment(query, database, opts, table) { return scopeHistoryToTreatment(query, database, opts, table); }

  getYearStart(date) { return `${etCalendarDayOf(date).slice(0, 4)}-01-01`; }
}

module.exports = new ApplicationLimitChecker();
module.exports.parseMoaGroups = parseMoaGroups;
module.exports.moaGroupsOverlap = moaGroupsOverlap;
module.exports.evaluateMoaRotation = evaluateMoaRotation;
// What one bermuda removal row counts toward the label-rate cap (0 = nothing): the completion
// check asks it before the row is written (lawn-bermuda-removal.js bermudaAreaViolation).
module.exports.bermudaRowRate = bermudaRowRate;
// 'weight', 'volume' or null for a unit, its per-1,000 sq ft basis ('oz/1000sf') set aside.
module.exports.measureFamily = (unit) => unitFamily(String(unit || '').replace(/\s*\/\s*1000\s*(sf|sq\.?\s*ft)?$/i, '').replace(/_/g, ' '));
module.exports.assertRollingIsCountOnly = assertRollingIsCountOnly;
module.exports.scopeHistoryToTreatment = scopeHistoryToTreatment;
