const db = require('../models/db');
const logger = require('./logger');
const { savepointRead } = require('../utils/savepoint-read');
const { etDateString, etParts, etCalendarDayOf, etCalendarDaysUntil } = require('../utils/datetime-et');
const { MANATEE_ZIPS, SARASOTA_ZIPS, CHARLOTTE_ZIPS } = require('../config/county-zips');
const applicationLimits = require('./application-limits');
const { grassTypeLabel } = require('./lawn-grass-context');
const { detectServiceCategory } = require('../utils/service-normalizer');
const { TERMINAL_VISIT_STATUSES } = require('./property-role-proposals');
const { sprayedGallonsOf, estimatedAreaIds } = require('./lawn-weed-mix');
const { capIdMap, withEntryCaps, V13_AMOUNT } = require('../config/lawn-v13-count-caps');

// service_records.conditions is jsonb (object via pg) but tolerate a raw
// JSON string — the writer must never throw on a malformed capture.
function parseConditionsObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function lookupCatalogByLiteralName(k, productName) {
  const needle = String(productName || '').trim();
  if (!needle) return null;
  const escaped = needle.replace(/[\\%_]/g, '\\$&');
  const candidate = await k('products_catalog').where('name', 'ilike', `%${escaped}%`).first();
  return candidate && String(candidate.name || '').toLowerCase().includes(needle.toLowerCase()) ? candidate : null;
}

// Wind record proof for the DACS export, read off the visit's saved weather
// (service_records.conditions): the model reading's instant as an ET wall time
// "YYYY-MM-DD h:mm AM/PM" (the capture time when the record predates
// reading_at), and the wind direction label. Null when the visit has no saved
// weather or a field is missing; never a guess.
function etReadingLabel(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  const p = etParts(date);
  const two = (n) => String(n).padStart(2, '0');
  return `${p.year}-${two(p.month)}-${two(p.day)} ${p.hour % 12 || 12}:${two(p.minute)} ${p.hour < 12 ? 'AM' : 'PM'}`;
}

function windRecordFields(rawConditions) {
  const conditions = parseConditionsObject(rawConditions);
  return {
    windReadingTime: etReadingLabel(conditions?.reading_at) || etReadingLabel(conditions?.captured_at),
    windDirection: conditions?.wind_dir || null,
  };
}

function finiteOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nonBlank(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed || null;
}

function formatSiteAddress(row, prefix = '') {
  if (!row) return null;
  const line1 = nonBlank(row[`${prefix}address_line1`]);
  const line2 = nonBlank(row[`${prefix}address_line2`]);
  const street = [line1, line2].filter(Boolean).join(' ') || null;
  const parts = [
    street,
    nonBlank(row[`${prefix}city`]),
    nonBlank(row[`${prefix}state`]),
    nonBlank(row[`${prefix}zip`]),
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

function resolveSnapshotProductName(row) {
  return nonBlank(row?.product_name_snapshot)
    || nonBlank(row?.sp_product_name)
    || nonBlank(row?.product_name);
}

function resolveSnapshotSiteAddress(row) {
  const frozen = nonBlank(row?.site_address_snapshot);
  if (frozen) return frozen;
  // When pah.property_id is frozen on the ledger row, never fall through to
  // the current scheduled property or customer primary address if that property
  // row was deleted — misattributing an application to another property violates
  // FDACS site integrity.
  if (row?.property_id) return formatSiteAddress(row, 'pah_') || '';
  return formatSiteAddress(row, 'ss_') || formatSiteAddress(row, '') || '';
}

async function detectSnapshotColumns(k) {
  if (!k?.schema?.hasColumn) return { hasName: false, hasAddr: false, cache: new Map() };
  try {
    const [hasName, hasAddr] = await Promise.all([
      k.schema.hasColumn('property_application_history', 'product_name_snapshot'),
      k.schema.hasColumn('property_application_history', 'site_address_snapshot'),
    ]);
    return { hasName: Boolean(hasName), hasAddr: Boolean(hasAddr), cache: new Map() };
  } catch {
    return { hasName: false, hasAddr: false, cache: new Map() };
  }
}

async function loadSiteAddressSnapshot(k, { propertyId, customerId, cache }) {
  const key = `${propertyId || ''}:${customerId || ''}`;
  if (cache.has(key)) return cache.get(key);
  let resolved = null;
  if (propertyId) {
    const prop = await savepointRead(k, (kk) => kk('customer_properties')
      .where({ id: propertyId })
      .first('address_line1', 'address_line2', 'city', 'state', 'zip')).catch(() => null);
    resolved = formatSiteAddress(prop);
  }
  if (!resolved && !propertyId && customerId) {
    const cust = await savepointRead(k, (kk) => kk('customers')
      .where({ id: customerId })
      .first('address_line1', 'address_line2', 'city', 'state', 'zip')).catch(() => null);
    resolved = formatSiteAddress(cust);
  }
  cache.set(key, resolved);
  return resolved;
}

async function buildSnapshotFields(k, snapshotCols, { sp, catalog, propertyId, customerId }) {
  const fields = {};
  if (snapshotCols.hasName) fields.product_name_snapshot = nonBlank(sp.product_name) || nonBlank(catalog?.name);
  if (snapshotCols.hasAddr) fields.site_address_snapshot = await loadSiteAddressSnapshot(k, { propertyId, customerId, cache: snapshotCols.cache });
  return fields;
}

function quantityFieldsFor(sp) {
  const quantityApplied = finiteOrNull(sp.total_amount);
  return { quantity_applied: quantityApplied, quantity_unit: quantityApplied != null ? nonBlank(sp.amount_unit) : null };
}

// "Partly cloudy 84F 71% RH" — fits the varchar(30) column. NULL when the
// capture has nothing useful; never a guessed value.
function weatherSummaryLabel(conditions) {
  if (!conditions) return null;
  const parts = [];
  if (conditions.sky) parts.push(String(conditions.sky));
  const temp = finiteOrNull(conditions.temp_f);
  if (temp != null) parts.push(`${Math.round(temp)}F`);
  const humidity = finiteOrNull(conditions.humidity_pct);
  if (humidity != null) parts.push(`${Math.round(humidity)}% RH`);
  return parts.length ? parts.join(' ').slice(0, 30) : null;
}

// service_products.targets is text[] of tech-selected pest keys. Join them
// verbatim (underscores humanized to spaces — presentational only, never a
// mapping guess); empty/missing → NULL. A blank target_pest beats a wrong
// one in a state-auditable ledger.
function targetPestFromTargets(targets) {
  const list = Array.isArray(targets) ? targets : [];
  const cleaned = list
    .map((t) => String(t || '').trim().replace(/_/g, ' '))
    .filter(Boolean);
  return cleaned.length ? cleaned.join(', ').slice(0, 200) : null;
}

// Only trust an explicit sqft measurement — never convert linear_ft or
// other units into square feet.
function areaTreatedSqft(sp) {
  if (String(sp.area_unit || '').toLowerCase() !== 'sqft') return null;
  const n = finiteOrNull(sp.area_value);
  return n != null && n > 0 ? Math.round(n) : null;
}

// An application that puts NITROGEN down: a fertilizer whose catalog name
// carries an N-P-K with N > 0 (or names urea/ammonium/nitrogen) — the SAME
// test the blackout rule itself applies (application-limits
// isNitrogenFertilizer) — a legacy 'lawn' row, or an active ingredient that
// names nitrogen. A 0-0-25 potassium product is filed as fertilizer but is
// exactly what the June–September blackout tells technicians to use
// instead, so it never counts. The category is compared case-insensitively:
// older history rows copied "Fertilizer" from the catalog before categories
// were lowercased.
const { worstPropertyCount } = require('../utils/property-counts');

// The treated property of a ledger row: the one frozen on the row when it was written; a legacy row
// without one falls back to its visit's property (null = unplaced, counted at every property).
const placeOnTheLedgerProperty = (rows) => rows.map((row) => ({ ...row, treated_property_id: row.property_id || row.visit_property_id || null }));


// Every product_limits row (hard ones only when asked) with the product name, as the summaries read
// it. While GATE_LAWN_V13 is on the v13 yearly caps are applied by product id, the way application-limits
// enforces them: a stored product row is lowered and made hard_block (in memory), and a capped product
// with no stored row joins as a synthetic hard_block row. Gate off: the rows exactly as stored.
async function limitRowsWithV13Caps({ hardOnly = false } = {}) {
  const rows = await db('product_limits')
    .leftJoin('products_catalog', 'product_limits.product_id', 'products_catalog.id')
    .select('product_limits.*', 'products_catalog.name as product_name');
  const withCaps = await applyV13ToRows(rows);
  // The hard-only filter comes AFTER the caps: a stored warning row under a v13 cap is a hard cap.
  return hardOnly ? withCaps.filter((limit) => limit.severity === 'hard_block') : withCaps;
}

const isCountRow = (limit) => limit.limit_type === 'annual_max_apps' && (limit.match_type || 'product') === 'product';

async function applyV13ToRows(rows) {
  if (require('../config/feature-gates').lawnV13Live?.() !== true) return rows;
  const capIds = await capIdMap(db);
  // A capped product's stored rows go through withEntryCaps TOGETHER, so every limit it returns is reported once:
  // the count (a stored row lowered, else a synthetic one), the minimum interval and the yearly amount.
  const result = rows.filter((limit) => !capIds.has(String(limit.product_id)));
  for (const [id, entry] of capIds) {
    const stored = rows.filter((limit) => String(limit.product_id) === id);
    // `year_window` marks the product-level COUNT row only: the rolling window is a count rule. The stored yearly-rate row, the minimum
    // interval and the blackouts are judged by their own enforcement (the calendar year, the ledger back to the last application).
    result.push(...withEntryCaps(entry, stored, id).map((limit) => ({ product_name: entry.name, ...(isCountRow(limit) ? { year_window: entry.yearWindow || null } : {}), ...limit })));
  }
  return result;
}

// For each product, the largest per-lawn count any one customer has this year, computed in SQL:
// applications grouped by customer + effective property (the property frozen on the ledger row, a
// legacy row's visit property), unplaced rows (no property at all) added to the customer's busiest
// property, the maximum over customers. Same reading as worstPropertyCount, without pulling rows.
// Each product answers with that count, one customer who holds it and how many customers share it.
async function busiestLawnByProduct(productIds, yearStart) {
  if (!productIds.length) return new Map();
  const result = await db.raw(`
    WITH per_lawn AS (
      SELECT pah.product_id, pah.customer_id,
             COALESCE(pah.property_id, ss_prop.property_id) AS lawn, COUNT(*)::int AS n
        FROM property_application_history pah
        LEFT JOIN service_records sr_prop ON sr_prop.id = pah.service_record_id
        LEFT JOIN scheduled_services ss_prop ON ss_prop.id = sr_prop.scheduled_service_id
       WHERE pah.product_id = ANY(?::uuid[])
         AND pah.application_date >= ?
         AND pah.retracted_at IS NULL
       GROUP BY pah.product_id, pah.customer_id, COALESCE(pah.property_id, ss_prop.property_id)
    ), per_customer AS (
      SELECT product_id, customer_id,
             COALESCE(SUM(n) FILTER (WHERE lawn IS NULL), 0) + COALESCE(MAX(n) FILTER (WHERE lawn IS NOT NULL), 0) AS worst
        FROM per_lawn GROUP BY product_id, customer_id
    )
    SELECT DISTINCT ON (product_id) product_id, worst::int AS busiest, customer_id,
           (COUNT(*) OVER (PARTITION BY product_id, worst))::int AS customers
      FROM per_customer ORDER BY product_id, worst DESC, customer_id`,
  [productIds.map(String), yearStart]);
  return new Map(result.rows.map((row) => [String(row.product_id), { count: Number(row.busiest), customerId: row.customer_id || null, customers: Number(row.customers) || 0 }]));
}

// The applications a limit counts: its product's (or shared EPA family for a v13_amount cap), its MOA group's, or every nitrogen one.
function matchingApplications(limit, apps) {
  if (limit.match_type === V13_AMOUNT && (limit.history_epa_reg_number || limit.history_epa_reg_numbers?.length)) {
    const epas = limit.history_epa_reg_numbers?.length ? limit.history_epa_reg_numbers : [limit.history_epa_reg_number];
    return apps.filter((a) => a.product_id === limit.product_id
      || (a.product_epa_reg_number && epas.includes(String(a.product_epa_reg_number).trim()))
      || (a.epa_registration_number && epas.includes(String(a.epa_registration_number).trim())));
  }
  if ((limit.match_type === 'product' || limit.match_type === V13_AMOUNT) && limit.product_id) return apps.filter((a) => a.product_id === limit.product_id);
  if (limit.match_type === 'moa_group') return apps.filter((a) => a.moa_group === limit.match_value);
  if (limit.match_type === 'nitrogen') return apps.filter(isNitrogenApplication);
  return [];
}

// Is a seasonal blackout in force today for this customer's county? Incomplete windows (nullable
// endpoints) are skipped, as application-limits does. Compared as ET calendar MM-DD, not UTC dates
// (blackouts are legal dates); pg `date` columns arrive as JS Date objects, so normalize first. An
// ordinance applies to the customers of the place it names ('all' or unset: everyone). `jurisdictions`
// is every place whose ban covers the customer: North Port ahead of its county, both counties of a shared ZIP.
function blackoutInForce(limit, today, jurisdictions) {
  if (limit.limit_type !== 'seasonal_blackout' || !limit.season_start || !limit.season_end) return false;
  const mmdd = (s) => etCalendarDayOf(s).slice(5, 10);
  const startMMDD = mmdd(limit.season_start);
  const endMMDD = mmdd(limit.season_end);
  const todayMMDD = today.slice(5, 10);
  const inRange = startMMDD <= endMMDD
    ? todayMMDD >= startMMDD && todayMMDD <= endMMDD
    : todayMMDD >= startMMDD || todayMMDD <= endMMDD; // window wraps year boundary
  const j = limit.jurisdiction;
  return inRange && (!j || j === 'all' || jurisdictions.includes(j));
}

// One limit's status and current usage. A yearly count is per lawn (the treated property), the way
// application-limits enforces it: the busiest property, plus any application that cannot be placed at one.
function limitStatus(limit, matchingApps, { today, jurisdictions }) {
  if (limit.limit_type === 'annual_max_apps') {
    const current = worstPropertyCount(matchingApps);
    if (current >= limit.limit_value) return { status: 'exceeded', current };
    return { status: current >= limit.limit_value - 1 ? 'warning' : 'ok', current };
  }
  if (limit.limit_type === 'seasonal_blackout') {
    return { status: blackoutInForce(limit, today, jurisdictions) ? 'blackout_active' : 'ok', current: matchingApps.length };
  }
  // A rule this page has no evaluator for (rotation, consecutive use, a yearly rate that is not a v13 or
  // ingredient cap): the planning and closeout checks judge it. Here it reads "not evaluated", never "ok".
  return { status: 'not_evaluated', current: null };
}

function isNitrogenApplication(app = {}) {
  const category = String(app.category || '').trim().toLowerCase();
  if (category === 'lawn') return true;
  if (String(app.active_ingredient || '').toLowerCase().includes('nitrogen')) return true;
  return applicationLimits.isNitrogenFertilizer({ category, product_name: app.product_name });
}

// Nitrogen applications since a day, by customer id, in one read.
async function nitrogenAppsByCustomer(customerIds, since) {
  const counts = new Map();
  if (!customerIds.length) return counts;
  const rows = await db('property_application_history')
    .whereIn('property_application_history.customer_id', customerIds)
    .where('property_application_history.application_date', '>=', since)
    .whereNull('property_application_history.retracted_at')
    .where(function nitrogenCandidates() {
      this.whereRaw("lower(property_application_history.category) in ('fertilizer', 'lawn')")
        .orWhere('property_application_history.active_ingredient', 'ilike', '%nitrogen%');
    })
    .leftJoin('products_catalog', 'property_application_history.product_id', 'products_catalog.id')
    .select('property_application_history.customer_id', 'property_application_history.category', 'property_application_history.active_ingredient', 'products_catalog.name as product_name');
  for (const row of rows.filter(isNitrogenApplication)) {
    counts.set(String(row.customer_id), (counts.get(String(row.customer_id)) || 0) + 1);
  }
  return counts;
}

// The latest application date, by product id, before this year, for the products with a product-level
// minimum-interval row and no application yet this year.
async function lastApplicationBeforeYear(customerId, yearStart, limits, apps) {
  const thisYear = new Set(apps.map((app) => String(app.product_id)));
  const ids = [...new Set(limits.filter(isIntervalRow).map((limit) => String(limit.product_id)))].filter((id) => !thisYear.has(id));
  if (!ids.length) return new Map();
  const rows = await db('property_application_history')
    .where({ customer_id: customerId }).whereIn('product_id', ids).where('application_date', '<', yearStart).whereNull('retracted_at')
    .groupBy('product_id').select('product_id').max('application_date as last_date');
  return new Map(rows.map((row) => [String(row.product_id), row.last_date]));
}

const isIntervalRow = (limit) => limit.limit_type === 'min_interval_days' && (limit.match_type || 'product') === 'product' && limit.product_id;
const isAmountRow = (limit) => limit.limit_type === 'annual_max_rate' && limit.match_type === V13_AMOUNT && limit.product_id;
// A violation outranks an approaching reading, which outranks ok: `current` is rounded to 0.1%, so usage alone cannot order lawns.
const checkRank = (check) => (check.violated ? 2 : (check.approaching ? 1 : 0));

// The lawns an ingredient cap is judged on: the customer's current properties plus every effective property the ledger holds for the
// ingredient this year (a deleted property's id survives on its ledger rows: property_application_history.property_id has no
// foreign key). The effective property is the one the per-lawn readers resolve: the id frozen on the row, else its visit's property
// (busiestLawnByProduct, placeOnTheLedgerProperty). Sorted, so the order is stable.
async function lawnScopesFor(customerId, yearStart, ingredientKeys) {
  const current = await db('customer_properties').where({ customer_id: customerId }).pluck('id');
  const like = ingredientKeys.map((key) => `%${String(key).trim().replace(/[\\%_]/g, '\\$&')}%`); // as evaluateActiveIngredientCap matches
  const ledger = await db('property_application_history as pah')
    .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
    .leftJoin('service_records as sr_prop', 'pah.service_record_id', 'sr_prop.id')
    .leftJoin('scheduled_services as ss_prop', 'sr_prop.scheduled_service_id', 'ss_prop.id')
    .where('pah.customer_id', customerId)
    .where('pah.application_date', '>=', yearStart)
    .whereNull('pah.retracted_at')
    .whereRaw('COALESCE(pah.property_id, ss_prop.property_id) IS NOT NULL')
    .where(function sharesIngredient() {
      for (const pattern of like) this.orWhereRaw('pc.active_ingredient ILIKE ?', [pattern]).orWhereRaw('pah.active_ingredient ILIKE ?', [pattern]);
    })
    .distinct(db.raw('COALESCE(pah.property_id, ss_prop.property_id) as lawn'))
    .then((rows) => rows.map((row) => row.lawn));
  return [...new Set([...current, ...ledger].map(String))].sort();
}

// A stored yearly amount shared by every product with one active ingredient (prodiamine, Dylox 6.2 G's trichlorfon).
const isIngredientCapRow = (limit) => limit.limit_type === 'annual_max_rate' && limit.match_type === 'active_ingredient' && limit.match_value;

// One limit's status and usage as the compliance page shows it. A yearly count and a blackout read as
// limitStatus does. The v13 minimum interval and yearly amount reuse application-limits' own evaluators (the
// ones the plan and the closeout run), judged per lawn the way they are:
//   interval  current = days since the customer's latest application of the product (the worst lawn is the
//             one treated most recently), exceeded inside the minimum, ok at it;
//   amount    current = oz per 1,000 sq ft already used this year on the busiest lawn, exceeded at the cap,
//             warning from 75% of it;
//   ingredient cap (annual_max_rate, match_type active_ingredient) reuses evaluateActiveIngredientCap, the evaluator checkLimits
//             runs, so this page agrees with it: every product with that ingredient this year as a share of the cap, judged per
//             lawn (see lawnScopesFor; the worst lawn decides: violated before approaching before ok, then the larger usage;
//             one lawn or none known reads the customer's whole ledger), current = the share used in this row's unit,
//             exceeded at the cap, warning from 75% of it.
async function limitStatusFor(limit, matchingApps, { today, jurisdictions, customerId, yearStart, lastBefore, propertyIds }) {
  const product = { id: limit.product_id, name: limit.product_name };
  if (isIntervalRow(limit)) {
    const latest = matchingApps.map((app) => etCalendarDayOf(app.application_date)).sort().pop()
      || (lastBefore.get(String(limit.product_id)) ? etCalendarDayOf(lastBefore.get(String(limit.product_id))) : null);
    if (!latest) return { status: 'ok', current: null };
    const check = await applicationLimits.evaluateLimit(limit, [], [], `${today}T12:00:00Z`, product, db, { lastApplication: { application_date: latest } });
    return { status: check.violated ? 'exceeded' : 'ok', current: check.current ?? null };
  }
  if (isAmountRow(limit)) {
    const check = await applicationLimits.evaluateV13AmountCap(limit, product, { customerId, yearStart, proposedDate: `${today}T12:00:00Z` }, db);
    return { status: check.violated ? 'exceeded' : (check.approaching ? 'warning' : 'ok'), current: check.amountUsed };
  }
  if (isIngredientCapRow(limit)) {
    const scopes = propertyIds && propertyIds.length > 1 ? propertyIds : [undefined];
    let worst = null;
    for (const propertyId of scopes) {
      const check = await applicationLimits.evaluateActiveIngredientCap(limit, product, { customerId, yearStart, propertyId, proposedDate: `${today}T12:00:00Z` }, db);
      if (!worst || checkRank(check) > checkRank(worst) || (checkRank(check) === checkRank(worst) && Number(check.current) > Number(worst.current))) worst = check;
    }
    const used = Math.round((Number(worst.current) / 100) * Number(limit.limit_value) * 10000) / 10000;
    return { status: worst.violated ? 'exceeded' : (worst.approaching ? 'warning' : 'ok'), current: used };
  }
  return limitStatus(limit, matchingApps, { today, jurisdictions });
}

const changedFields = (before, after) => Object.fromEntries(Object.entries(after).filter(([key, value]) => !before || String(before[key] ?? '') !== String(value ?? '')));

// The ledger row of a product line, locked: the one linked to it, else the application of that product a recap left unlinked.
async function applicationRowOf(sp, trx) {
  const rows = () => trx('property_application_history').forUpdate();
  const own = await rows().where({ service_product_id: sp.id }).first();
  if (own || !sp.product_id) return own;
  return rows().where({ service_record_id: sp.service_record_id, product_id: sp.product_id })
    .whereNull('service_product_id').whereRaw("COALESCE(area_addon_key, '') = ?", [sp.area_addon_key || '']).first();
}

// What a ledger row says about how the product went down, read from its product record: the only columns a correction changes.
// Quantity actually applied lives in total_amount/amount_unit on service_products (no rate_unit fallback).
function ledgerLineFields(sp) {
  return {
    ...quantityFieldsFor(sp),
    application_rate: sp.application_rate || null,
    rate_unit: sp.rate_unit || null,
    application_method: sp.application_method || null,
    target_pest: targetPestFromTargets(sp.targets),
    area_treated_sqft: areaTreatedSqft(sp),
    application_site: sp.application_area || null,
  };
}

const ComplianceService = {

  /**
   * `was`: the line before a correction; only what the correction changed is written, so a fact only this row still has stays (a pest
   * recap rewrites its lines without them). None = a line put back: all of it is written.
   * A product line corrected, or put back, after its visit was finished: its one ledger row is updated in place (who applied it, the
   * license, the day and the address stay as first recorded) and stands again if it had been retracted. Returns the row as it was,
   * or null when the application has no row yet (createComplianceRecords writes it).
   */
  async syncComplianceRecord(serviceProduct, { trx, was = null }) {
    const before = await applicationRowOf(serviceProduct, trx);
    if (!before) return null;
    await trx('property_application_history').where({ id: before.id }).update({
      ...changedFields(was && ledgerLineFields(was), ledgerLineFields(serviceProduct)),
      // Put back somewhere not recorded: not where it was before.
      ...(was ? {} : { treated_place: null, treated_places: null }),
      ...require('./lawn-trouble-areas').ledgerPlace(serviceProduct),
      service_product_id: serviceProduct.id,
      retracted_at: null,
      retraction_reason: null,
    });
    return before;
  },

  /** A product line taken off a finished visit: its ledger row stays, retracted. Returns the row as it was, or null. */
  async retractComplianceRecord(serviceProduct, { trx, reason }) {
    const row = await applicationRowOf(serviceProduct, trx);
    if (!row || row.retracted_at) return null;
    await trx('property_application_history').where({ id: row.id }).update({ retracted_at: new Date(), retraction_reason: reason });
    return row;
  },

  /**
   * After service completion, create property_application_history records
   * from service_products — enriched with products_catalog data.
   *
   * Single source of truth for the FDACS application-record ledger: the
   * live V2 completion (admin-dispatch :serviceId/complete) calls it INSIDE
   * the completion transaction (pass { trx }), the legacy admin-schedule
   * status flip calls it fire-and-forget with no trx.
   *
   * Idempotent: each ledger row carries service_product_id (unique index,
   * migration 20260705000401) plus the stable-identity partial unique on
   * (service_record_id, product_id) (migration 20260705000402), and the
   * insert is catch-all ON CONFLICT DO NOTHING — so retries,
   * double-completions, backfill re-runs, and even product-row replacement
   * (pest-recap re-commit deletes + re-inserts service_products, SET-NULLing
   * the link) never duplicate a ledgered application. Rows written before
   * the link column existed have NULL there — for those, dedupe falls back
   * to the resolved catalog product per record.
   */
  async createComplianceRecords(serviceRecordId, { trx } = {}) {
    const k = trx || db;

    const sr = await k('service_records')
      .where({ id: serviceRecordId })
      .first();
    if (!sr) throw new Error('Service record not found');

    const products = await k('service_products')
      .where({ service_record_id: serviceRecordId });
    if (!products.length) return [];

    const tech = sr.technician_id
      ? await k('technicians').where({ id: sr.technician_id }).first()
      : null;

    // The treated property, frozen on the ledger at this moment: a later address correction on the
    // visit must not move the application to another lawn (per-lawn caps read this column). A record
    // with no visit, or a visit with no property, stays unplaced (NULL).
    const visit = sr.scheduled_service_id
      ? await k('scheduled_services').where({ id: sr.scheduled_service_id }).first('property_id')
      : null;
    const treatedPropertyId = visit?.property_id || null;
    // GATE_LAWN_TROUBLE_AREAS: a PLACED application (the product record carries a treated_place) whose visit has no property link is frozen on
    // the property the property-area flow resolves for the visit (lawn-trouble-areas propertyOf), read once; unresolved stays unplaced (NULL).
    // Every other row keeps exactly the property it had.
    let placedLookup = null;
    const placedProperty = () => {
      // On the completion's transaction this read sits in a savepoint of its own: a failure leaves the row unplaced and aborts nothing.
      placedLookup = placedLookup || savepointRead(k, async (kk) => {
        const row = sr.scheduled_service_id ? await kk('scheduled_services').where({ id: sr.scheduled_service_id }).first() : null;
        return row ? require('./lawn-trouble-areas').propertyOf(kk, row) : null;
      }).catch(() => null);
      return placedLookup;
    };

    const existingRows = await k('property_application_history').where({ service_record_id: serviceRecordId }).select('service_product_id', 'product_id');
    let ledgerKeepsAddOn = false;
    if (products.some((sp) => sp.area_addon_key)) {
      try { ledgerKeepsAddOn = !!(await k.schema.hasColumn('property_application_history', 'area_addon_key')); } catch { ledgerKeepsAddOn = false; }
    }
    const snapshotCols = await detectSnapshotColumns(k);
    const ledgeredServiceProductIds = new Set(existingRows.map((r) => r.service_product_id).filter(Boolean));
    const legacyLedgeredProductIds = new Set(existingRows.filter((r) => !r.service_product_id).map((r) => r.product_id).filter(Boolean));
    const hasUnidentifiedLegacyRow = existingRows.some((r) => !r.service_product_id && !r.product_id);

    // Weather at application time — captured on the service_record by the
    // completion route (fetchApplicationConditions → FAWN / Open-Meteo).
    const conditions = parseConditionsObject(sr.conditions);

    const records = [];
    for (const sp of products) {
      if (ledgeredServiceProductIds.has(sp.id)) continue;

      // Look up product catalog for EPA / active ingredient / MOA
      let catalog = null;
      if (sp.product_id) {
        catalog = await k('products_catalog').where({ id: sp.product_id }).first();
      } else if (sp.product_name) {
        catalog = await lookupCatalogByLiteralName(k, sp.product_name);
      }

      const productId = catalog?.id || sp.product_id || null;
      if (productId && legacyLedgeredProductIds.has(productId)) continue;
      if (!productId && hasUnidentifiedLegacyRow) continue;

      const resolvedPropertyId = sp.treated_place && !treatedPropertyId ? await placedProperty() : treatedPropertyId;
      const snapshotFields = await buildSnapshotFields(k, snapshotCols, { sp, catalog, propertyId: resolvedPropertyId, customerId: sr.customer_id });

      const record = {
        customer_id: sr.customer_id,
        service_record_id: serviceRecordId,
        service_product_id: sp.id,
        property_id: resolvedPropertyId,
        product_id: productId,
        technician_id: sr.technician_id,
        application_date: sr.service_date || etDateString(),
        ...ledgerLineFields(sp),
        active_ingredient: catalog?.active_ingredient || sp.active_ingredient || null,
        moa_group: catalog?.moa_group || sp.moa_group || null,
        category: sp.product_category || catalog?.category || null,
        epa_registration_number: catalog?.epa_registration_number || catalog?.epa_reg_number
          || sp.epa_reg_number || null,
        weather_conditions: weatherSummaryLabel(conditions),
        wind_speed_mph: finiteOrNull(conditions?.wind_mph) != null
          ? Math.round(finiteOrNull(conditions?.wind_mph))
          : null,
        soil_temp_f: finiteOrNull(conditions?.soil_temp_f) ?? finiteOrNull(sr.soil_temp),
        restricted_use: catalog?.restricted_use || false,
        applicator_license: tech?.fl_applicator_license || null,
        notes: sp.notes || null,
        // GATE_LAWN_TROUBLE_AREAS: the place a spot treatment went, frozen on the ledger beside its property. Present only when
        // the product record carries one (the completion writes it while the gate is live), so every other row inserts as before.
        ...require('./lawn-trouble-areas').ledgerPlace(sp),
        ...(ledgerKeepsAddOn && sp.area_addon_key ? { area_addon_key: sp.area_addon_key } : {}),
        ...snapshotFields,
      };

      // Catch-all DO NOTHING (no conflict target): a race can conflict on
      // EITHER unique index — the exact product-row link
      // (service_product_id, migration ...000401) or the stable identity
      // (service_record_id, product_id, migration ...000402). The second
      // matters when service_products rows get replaced (pest-recap
      // re-commit deletes + re-inserts them, SET-NULLing the ledger link):
      // the replacement row has a new id, so only the stable identity can
      // stop a concurrent writer double-ledgering the same application.
      const inserted = await k('property_application_history')
        .insert(record)
        .onConflict()
        .ignore()
        .returning('*');
      if (inserted.length) records.push(inserted[0]);
    }

    logger.info(`[compliance] Created ${records.length} application records for service ${serviceRecordId}`);
    return records;
  },

  /**
   * Paginated application history with filters.
   */
  async getApplications({ startDate, endDate, technicianId, customerId, productName, limit = 50, offset = 0 } = {}) {
    let query = db('property_application_history as pah')
      .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
      .leftJoin('service_products as sp', 'pah.service_product_id', 'sp.id')
      .leftJoin('customers as c', 'pah.customer_id', 'c.id')
      .leftJoin('technicians as t', 'pah.technician_id', 't.id')
      .leftJoin('service_records as sr', 'pah.service_record_id', 'sr.id')
      .leftJoin('scheduled_services as ss', 'sr.scheduled_service_id', 'ss.id')
      .leftJoin('customer_properties as cp_pah', 'pah.property_id', 'cp_pah.id')
      .leftJoin('customer_properties as cp_ss', 'ss.property_id', 'cp_ss.id')
      // Retracted rows (recap deselection corrections) are excluded from
      // all compliance reporting — the row survives for audit only.
      .whereNull('pah.retracted_at')
      .select(
        'pah.*',
        'pc.name as product_name',
        'sp.product_name as sp_product_name',
        'cp_pah.address_line1 as pah_address_line1', 'cp_pah.address_line2 as pah_address_line2', 'cp_pah.city as pah_city', 'cp_pah.state as pah_state', 'cp_pah.zip as pah_zip',
        'cp_ss.address_line1 as ss_address_line1', 'cp_ss.address_line2 as ss_address_line2', 'cp_ss.city as ss_city', 'cp_ss.state as ss_state', 'cp_ss.zip as ss_zip',
        'c.first_name', 'c.last_name', 'c.address_line1', 'c.address_line2', 'c.city', 'c.state', 'c.zip',
        't.name as tech_name'
      );

    if (startDate) query = query.where('pah.application_date', '>=', startDate);
    if (endDate) query = query.where('pah.application_date', '<=', endDate);
    if (technicianId) query = query.where('pah.technician_id', technicianId);
    if (customerId) query = query.where('pah.customer_id', customerId);
    if (productName) {
      const pattern = `%${productName}%`;
      query = query.where(function matchProductName() {
        this.where('pah.product_name_snapshot', 'ilike', pattern)
          .orWhere('sp.product_name', 'ilike', pattern)
          .orWhere('pc.name', 'ilike', pattern);
      });
    }

    // Count
    const countQuery = query.clone().clearSelect().clearOrder().count('* as count').first();
    const { count } = await countQuery;

    // The id breaks ties: a day holds many applications, and pages must not repeat or skip rows.
    const rows = await query.orderBy('pah.application_date', 'desc').orderBy('pah.id', 'desc').limit(limit).offset(offset);

    return {
      applications: rows.map(r => ({
        id: r.id,
        applicationDate: r.application_date,
        productName: resolveSnapshotProductName(r) || 'Unknown',
        activeIngredient: r.active_ingredient,
        moaGroup: r.moa_group,
        epaRegNumber: r.epa_registration_number,
        applicationMethod: r.application_method,
        applicationRate: r.application_rate,
        rateUnit: r.rate_unit,
        quantityApplied: r.quantity_applied,
        quantityUnit: r.quantity_unit,
        areaTreated: r.area_treated_sqft,
        restrictedUse: r.restricted_use,
        applicatorLicense: r.applicator_license,
        customerName: r.first_name ? `${r.first_name} ${r.last_name}` : null,
        customerId: r.customer_id,
        address: r.property_id
          ? ([nonBlank(r.pah_address_line1), nonBlank(r.pah_address_line2)].filter(Boolean).join(' ') || null)
          : ([nonBlank(r.ss_address_line1), nonBlank(r.ss_address_line2)].filter(Boolean).join(' ')
            || [nonBlank(r.address_line1), nonBlank(r.address_line2)].filter(Boolean).join(' ') || null),
        city: r.property_id ? nonBlank(r.pah_city) : (nonBlank(r.ss_city) || r.city),
        zip: r.property_id ? nonBlank(r.pah_zip) : (nonBlank(r.ss_zip) || r.zip),
        siteAddress: resolveSnapshotSiteAddress(r) || null,
        techName: r.tech_name,
        notes: r.notes,
      })),
      total: parseInt(count),
      limit,
      offset,
    };
  },

  /**
   * FL DACS structured compliance report.
   */
  async getDacsReport(startDate, endDate) {
    const start = startDate || `${etParts().year}-01-01`;
    const end = endDate || etDateString();

    const rows = await db('property_application_history as pah')
      .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
      .leftJoin('service_products as sp', 'pah.service_product_id', 'sp.id')
      .leftJoin('customers as c', 'pah.customer_id', 'c.id')
      .leftJoin('technicians as t', 'pah.technician_id', 't.id')
      // The visit's saved weather, for the wind record columns.
      .leftJoin('service_records as sr', 'pah.service_record_id', 'sr.id')
      .leftJoin('scheduled_services as ss', 'sr.scheduled_service_id', 'ss.id')
      .leftJoin('customer_properties as cp_pah', 'pah.property_id', 'cp_pah.id')
      .leftJoin('customer_properties as cp_ss', 'ss.property_id', 'cp_ss.id')
      .where('pah.application_date', '>=', start)
      .where('pah.application_date', '<=', end)
      // Retracted rows (recap deselection corrections) never reach the
      // DACS export (codex P1 r11).
      .whereNull('pah.retracted_at')
      .select(
        'pah.*',
        'pc.name as product_name',
        'sp.product_name as sp_product_name',
        'cp_pah.address_line1 as pah_address_line1', 'cp_pah.address_line2 as pah_address_line2', 'cp_pah.city as pah_city', 'cp_pah.state as pah_state', 'cp_pah.zip as pah_zip',
        'cp_ss.address_line1 as ss_address_line1', 'cp_ss.address_line2 as ss_address_line2', 'cp_ss.city as ss_city', 'cp_ss.state as ss_state', 'cp_ss.zip as ss_zip',
        'c.first_name', 'c.last_name', 'c.address_line1', 'c.address_line2', 'c.city', 'c.state', 'c.zip',
        't.name as tech_name', 't.fl_applicator_license as tech_license',
        'sr.conditions as sr_conditions', 'sr.structured_notes as sr_structured_notes'
      )
      .orderBy('pah.application_date', 'asc');

    const totalApplications = rows.length;
    const resolvedNames = rows.map(resolveSnapshotProductName);
    const uniqueProducts = [...new Set(resolvedNames.filter(Boolean))];
    const restrictedUseCount = rows.filter(r => r.restricted_use).length;

    return {
      dateRange: { start, end },
      summary: { totalApplications, uniqueProducts: uniqueProducts.length, restrictedUseCount },
      applications: rows.map((r, idx) => ({
        date: r.application_date,
        applicatorName: r.tech_name,
        applicatorLicense: r.applicator_license || r.tech_license,
        customerName: r.first_name ? `${r.first_name} ${r.last_name}` : '',
        siteAddress: resolveSnapshotSiteAddress(r),
        productName: resolvedNames[idx],
        epaRegNumber: r.epa_registration_number,
        activeIngredient: r.active_ingredient,
        applicationRate: r.application_rate,
        rateUnit: r.rate_unit,
        quantityApplied: r.quantity_applied,
        quantityUnit: r.quantity_unit,
        areaTreated: r.area_treated_sqft,
        applicationMethod: r.application_method,
        targetPest: r.target_pest,
        restrictedUse: r.restricted_use ? 'Yes' : 'No',
        // Site + application-conditions fields the corrected writer now
        // captures. Appended after the original fields (append-only order,
        // mirrored in the CSV) so nothing scripting against the report by
        // position breaks.
        applicationSite: r.application_site,
        weatherConditions: r.weather_conditions,
        windSpeedMph: r.wind_speed_mph,
        soilTempF: r.soil_temp_f,
        // Wind record proof, appended after the fields above for the same reason.
        ...windRecordFields(r.sr_conditions),
        // A weed spot is measured in gallons sprayed, not area: its area stays blank and the gallons say how much went down.
        gallonsSprayed: r.area_treated_sqft == null ? sprayedGallonsOf(r.sr_structured_notes, r.product_id) : null,
        // Worked out from the amount or the gallons at the normal rate, not measured.
        areaEstimated: r.area_treated_sqft != null && estimatedAreaIds(r.sr_structured_notes).has(String(r.product_id).toLowerCase()) ? 'Yes' : null,
      })),
    };
  },

  /**
   * Export DACS-required CSV string.
   */
  async exportDacsCSV(startDate, endDate) {
    const report = await this.getDacsReport(startDate, endDate);
    const headers = [
      'Application Date', 'Applicator Name', 'Applicator License', 'Customer Name',
      'Site Address', 'Product Name', 'EPA Reg Number', 'Active Ingredient',
      'Application Rate', 'Rate Unit', 'Quantity Applied', 'Quantity Unit',
      'Area Treated (sqft)', 'Application Method', 'Target Pest', 'Restricted Use',
      // Appended columns only — existing column order is a compatibility
      // surface for anything scripting against the CSV.
      'Application Site', 'Weather Conditions', 'Wind Speed (mph)', 'Soil Temp (F)',
      'Wind Reading Time (ET)', 'Wind Direction', 'Gallons Sprayed', 'Area Estimated',
    ];

    const escape = (val) => {
      if (val == null) return '';
      const s = String(val);
      return s.includes(',') || s.includes('"') || s.includes('\n')
        ? `"${s.replace(/"/g, '""')}"`
        : s;
    };

    const lines = [headers.join(',')];
    for (const a of report.applications) {
      lines.push([
        a.date, a.applicatorName, a.applicatorLicense, a.customerName,
        a.siteAddress, a.productName, a.epaRegNumber, a.activeIngredient,
        a.applicationRate, a.rateUnit, a.quantityApplied, a.quantityUnit,
        a.areaTreated, a.applicationMethod, a.targetPest, a.restrictedUse,
        a.applicationSite, a.weatherConditions, a.windSpeedMph, a.soilTempF,
        a.windReadingTime, a.windDirection, a.gallonsSprayed, a.areaEstimated,
      ].map(escape).join(','));
    }

    return lines.join('\n');
  },

  /**
   * Check product limits for a customer (Celsius 2-app cap, nitrogen blackout, etc.)
   */
  async getProductLimits(customerId) {
    const customer = await db('customers').where({ id: customerId }).first();
    if (!customer) throw new Error('Customer not found');

    const yearStart = `${etParts().year}-01-01`;
    const today = etDateString();
    // ZIP is nullable — fall back to the same city classification
    // application-limits uses so the two surfaces never disagree.
    const customerCounty = inferCountyFromZipInternal(customer.zip) || applicationLimits.getCounty(customer);
    // Plus every place the planning check and the nitrogen list read for this customer: without them a
    // North Port ban (April 1, before the county's) or a shared ZIP's second county read "ok" here.
    const jurisdictions = [...new Set([customerCounty, ...applicationLimits.getJurisdictions(customer)])];

    // Get all applications since a day for the customer
    // treated_property_id: the property the application's visit was booked at, by the same
    // join application-limits scopes its history with (null = the row cannot be placed).
    const appsSince = (since) => db('property_application_history')
      .where({ 'property_application_history.customer_id': customerId })
      .where('property_application_history.application_date', '>=', since)
      .whereNull('property_application_history.retracted_at')
      .leftJoin('products_catalog', 'property_application_history.product_id', 'products_catalog.id')
      .leftJoin('service_records as sr_prop', 'property_application_history.service_record_id', 'sr_prop.id')
      .leftJoin('scheduled_services as ss_prop', 'sr_prop.scheduled_service_id', 'ss_prop.id')
      .select('property_application_history.*', 'products_catalog.name as product_name', 'products_catalog.epa_reg_number as product_epa_reg_number', 'ss_prop.property_id as visit_property_id')
      .then(placeOnTheLedgerProperty);
    const apps = await appsSince(yearStart);

    // Get all product limits, the v13 caps applied while the gate is on.
    const limits = await limitRowsWithV13Caps();
    // The limits of a rolling-365 product count the last 365 days, not the calendar year (application-limits ROLLING_365).
    const rollingApps = limits.some((limit) => limit.year_window) ? await appsSince(applicationLimits.windowFor(today, 'rolling365').start) : apps;

    // A product's minimum interval looks back past New Year (a December application holds a February one), so
    // the latest earlier application of the products with an interval row and none this year is read in one query.
    const lastBefore = await lastApplicationBeforeYear(customerId, yearStart, limits, apps);
    // The ingredient caps are judged per lawn: the customer's properties and the lawns their ledger holds, read only when such a limit exists.
    const ingredientKeys = [...new Set(limits.filter(isIngredientCapRow).map((limit) => limit.match_value))];
    const propertyIds = ingredientKeys.length ? await lawnScopesFor(customerId, yearStart, ingredientKeys) : [];

    const results = [];
    for (const limit of limits) {
      const { status, current } = await limitStatusFor(limit, matchingApplications(limit, limit.year_window ? rollingApps : apps), { today, jurisdictions, customerId, yearStart, lastBefore, propertyIds });

      results.push({
        limitId: limit.id,
        productId: limit.product_id,
        productName: limit.product_name || null,
        matchType: limit.match_type,
        matchValue: limit.match_value || null,
        limitType: limit.limit_type,
        limitValue: limit.limit_value,
        limitUnit: limit.limit_unit || null,
        rollingYear: Boolean(limit.year_window),
        currentUsage: current,
        status,
        severity: limit.severity,
        description: limit.description,
        jurisdiction: limit.jurisdiction,
      });
    }

    return {
      customerId,
      customerName: `${customer.first_name} ${customer.last_name}`,
      limits: results,
    };
  },

  /**
   * Nitrogen blackout status for every customer with an open lawn visit.
   */
  async getNitrogenStatus() {
    const today = etDateString();
    const { year } = etParts();

    // Get nitrogen blackout limits
    const blackouts = await db('product_limits')
      .where({ match_type: 'nitrogen', limit_type: 'seasonal_blackout' });

    // pg `date` columns deserialize as JS Date objects — normalize first.
    const mmdd = (s) => etCalendarDayOf(s).slice(5, 10);
    const todayMMDD = today.slice(5, 10);
    const activeBlackouts = blackouts.filter(b => {
      if (!b.season_start || !b.season_end) return false; // incomplete window
      const startMMDD = mmdd(b.season_start);
      const endMMDD = mmdd(b.season_end);
      return startMMDD <= endMMDD
        ? todayMMDD >= startMMDD && todayMMDD <= endMMDD
        : todayMMDD >= startMMDD || todayMMDD <= endMMDD;
    });

    // A lawn customer has an open lawn visit from today on, recurring or one-time. customers.active is
    // not read: it lags the schedule. The shared classifier decides "lawn", so a turf program counts too.
    const openVisits = await db('scheduled_services')
      .where('scheduled_date', '>=', today)
      .whereNotIn('status', TERMINAL_VISIT_STATUSES)
      .distinct('customer_id', 'service_type');
    const lawnIds = new Set(openVisits
      .filter((visit) => detectServiceCategory(visit.service_type) === 'lawn')
      .map((visit) => visit.customer_id));

    // One turf profile per customer (idx_ctp_customer_unique).
    const lawnCustomers = await db('customers')
      .leftJoin('customer_turf_profiles as turf', function activeProfile() {
        this.on('turf.customer_id', 'customers.id').andOnVal('turf.active', true);
      })
      .whereNull('customers.deleted_at')
      .whereIn('customers.id', [...lawnIds])
      .orderBy('customers.last_name')
      .orderBy('customers.first_name')
      .select('customers.id', 'customers.first_name', 'customers.last_name', 'customers.city', 'customers.zip', 'customers.lawn_type', 'turf.grass_type');

    const nitrogenApps = await nitrogenAppsByCustomer(lawnCustomers.map((c) => c.id), `${year}-01-01`);
    const statuses = lawnCustomers.map((c) => {
      // Every place whose ban applies: North Port starts April 1, before its county, and a shared ZIP lists two counties.
      const jurisdictions = applicationLimits.getJurisdictions(c);
      return {
        customerId: c.id,
        customerName: `${c.first_name} ${c.last_name}`,
        city: c.city,
        zip: c.zip,
        jurisdictions,
        lawnType: grassTypeLabel(c.grass_type || c.lawn_type) || 'Not set',
        blackoutActive: activeBlackouts.some((b) => jurisdictions.includes(b.jurisdiction)),
        nitrogenAppsYTD: nitrogenApps.get(String(c.id)) || 0,
      };
    });

    return {
      blackoutPeriods: blackouts.map(b => ({
        jurisdiction: b.jurisdiction,
        start: b.season_start ? etCalendarDayOf(b.season_start) : null,
        end: b.season_end ? etCalendarDayOf(b.season_end) : null,
        description: b.description,
      })),
      customers: statuses,
      activeBlackoutCount: activeBlackouts.length,
    };
  },

  /**
   * Dashboard overview stats.
   */
  async getDashboard() {
    const yearStart = `${etParts().year}-01-01`;
    const today = etDateString();

    const [appCount] = await db('property_application_history')
      .where('application_date', '>=', yearStart)
      .whereNull('retracted_at')
      .count('* as count');

    const [productCount] = await db('property_application_history')
      .where('application_date', '>=', yearStart)
      .whereNull('retracted_at')
      .countDistinct('product_id as count');

    const [restrictedCount] = await db('property_application_history')
      .where('application_date', '>=', yearStart)
      .whereNull('retracted_at')
      .where({ restricted_use: true })
      .count('* as count');

    // Warnings: check product limits that are approaching or exceeded
    const limits = await limitRowsWithV13Caps({ hardOnly: true });
    // annual_max_apps is a per-lawn cap: each customer's busiest lawn, never the company-wide total of
    // the product. One grouped query for every capped product; no application row reaches Node.
    const capped = limits.filter((limit) => limit.limit_type === 'annual_max_apps' && limit.product_id);
    // A rolling-365 product counts the last 365 days (application-limits ROLLING_365), the rest the calendar year.
    const idsOf = (rolling) => capped.filter((limit) => !!limit.year_window === rolling).map((limit) => limit.product_id);
    const busiest = new Map([
      ...await busiestLawnByProduct(idsOf(false), yearStart),
      ...await busiestLawnByProduct(idsOf(true), applicationLimits.windowFor(today, 'rolling365').start),
    ]);
    // A product needs a look when some lawn has used it and stands at its cap or one short of it. One never
    // applied is left out: with a cap of one, "0 of 1" would hold the number above zero all year.
    const warnings = capped
      .map((limit) => ({ limit, worst: busiest.get(String(limit.product_id)) }))
      .filter(({ limit, worst }) => worst && worst.count >= 1 && worst.count >= Number(limit.limit_value) - 1)
      .map(({ limit, worst }) => ({
        productId: limit.product_id, productName: limit.product_name || null, applied: worst.count, cap: Number(limit.limit_value),
        rollingYear: Boolean(limit.year_window), customerId: worst.customerId, customerName: null, customerCount: worst.customers,
      }))
      .sort((a, b) => (b.applied - b.cap) - (a.applied - a.cap) || String(a.productName).localeCompare(String(b.productName)));
    // Who it is: the name of one customer at that count (the others are a number), so the row can be acted on.
    const warnedIds = [...new Set(warnings.map((row) => row.customerId).filter(Boolean))];
    const warnedCustomers = warnedIds.length ? await db('customers').whereIn('id', warnedIds).select('id', 'first_name', 'last_name') : [];
    const nameOf = new Map(warnedCustomers.map((c) => [String(c.id), [c.first_name, c.last_name].filter(Boolean).join(' ')]));
    for (const row of warnings) row.customerName = nameOf.get(String(row.customerId)) || null;

    // Tech license status
    const techs = await db('technicians')
      .whereNotNull('fl_applicator_license')
      .select('id', 'name', 'fl_applicator_license', 'license_expiry');
    // Same ET calendar rule as the Licenses tab (routes/admin-compliance-v2.js):
    // the expiry day itself is still valid, so it counts as expiring soon.
    const expiringLicenses = techs.filter(t => {
      if (!t.license_expiry) return false;
      const daysLeft = etCalendarDaysUntil(t.license_expiry);
      return daysLeft >= 0 && daysLeft <= 90;
    });

    // Recent applications
    const recentApps = await db('property_application_history as pah')
      .leftJoin('products_catalog as pc', 'pah.product_id', 'pc.id')
      .leftJoin('service_products as sp', 'pah.service_product_id', 'sp.id')
      .leftJoin('customers as c', 'pah.customer_id', 'c.id')
      .leftJoin('technicians as t', 'pah.technician_id', 't.id')
      .whereNull('pah.retracted_at')
      // The name as the Applications tab reads it: the one frozen on the row, so a custom product is not blank.
      .select('pah.id', 'pah.application_date', 'pah.product_name_snapshot', 'pc.name as product_name', 'sp.product_name as sp_product_name',
        'c.first_name', 'c.last_name', 't.name as tech_name')
      .orderBy('pah.application_date', 'desc')
      .orderBy('pah.id', 'desc')
      .limit(10);

    return {
      ytdApplications: parseInt(appCount.count),
      uniqueProducts: parseInt(productCount.count),
      warningCount: warnings.length,
      warnings,
      restrictedUseApps: parseInt(restrictedCount.count),
      licensedTechs: techs.length,
      expiringLicenses: expiringLicenses.length,
      recentApplications: recentApps.map(r => ({
        id: r.id,
        date: r.application_date,
        product: resolveSnapshotProductName(r) || null,
        customer: r.first_name ? `${r.first_name} ${r.last_name}` : null,
        tech: r.tech_name,
      })),
    };
  },
};

// Internal helper for ZIP-to-county mapping. Compliance covers only the three
// counties Waves operates in and returns the '<county>_county' form; it shares
// the ZIP sets with tax-calculator via config/county-zips.js (LEE/COLLIER there
// are tax-only and intentionally not referenced here).
function inferCountyFromZipInternal(zip) {
  if (!zip) return null;
  const z = String(zip).substring(0, 5);

  if (MANATEE_ZIPS.includes(z)) return 'manatee_county';
  if (SARASOTA_ZIPS.includes(z)) return 'sarasota_county';
  if (CHARLOTTE_ZIPS.includes(z)) return 'charlotte_county';
  return null;
}

module.exports = ComplianceService;
// Exported for testing — verifies ZIP→county inference is unchanged after the
// shared-array extraction.
module.exports.inferCountyFromZipInternal = inferCountyFromZipInternal;
module.exports.worstPropertyCount = worstPropertyCount;
module.exports.limitRowsWithV13Caps = limitRowsWithV13Caps;
module.exports.limitStatusFor = limitStatusFor;
module.exports.lawnScopesFor = lawnScopesFor;
module.exports.isNitrogenApplication = isNitrogenApplication;
