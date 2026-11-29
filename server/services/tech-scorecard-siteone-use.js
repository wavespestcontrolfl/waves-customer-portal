/**
 * SiteOne product-use in line scorer (Monthly Scorecard v2, PR 2 of 8).
 *
 * Owner ruling 2026-11-27 (tech-scorecard-monthly-ruling):
 *   Replaces manual owner visit audits with an automatic rolling 3-month check:
 *   compare SiteOne purchases attributed to a technician against the expected
 *   protocol product use from that technician's completed services.
 *
 * Scoring rules:
 *   - Full 100 within +/-15% of expected use; 0 at >= 40% off either way; linear in between.
 *   - Aggregate comparison is cost-weighted across products with expected protocol use and
 *     valid catalog unit costs so high-volume products (e.g. Taurus SC) carry real weight
 *     and a single small-volume container does not distort the score.
 *   - If no SiteOne buys are attributed to the technician in the window (or no completed
 *     services have protocol usage mappings), returns status 'low_volume' with score null
 *     so the monthly scorecard re-weights remaining parts instead of penalizing missing setup.
 *
 * Pure scoring functions (`evaluateProductUse`, `scoreDeviation`) are exported alongside
 * the read-only DB reader (`readSiteOneProductUse`). No writes, no routes, no gate needed.
 */
const db = require('../models/db');
const { etDateString, validCalendarDate } = require('../utils/datetime-et');
const { PERFORMED_OUTCOME_SQL, VISIT_IS_CALLBACK_SQL } = require('./callback-credit');
const { _private: { internalTestVisitSql } } = require('./completion-record-invariants');
const { convertInventoryQuantity, baseQuantityUnit } = require('./inventory-units');
const { usageAmountForArea, usageOncePerPackage } = require('./product-costing');
const { SERVICE_MAP, keyFromName } = require('./estimate-pricing-audit');
const { isLaterPackageVisit } = require('./protocol-package-stage');

const DEFAULT_FULL_BAND_PCT = 15;
const DEFAULT_ZERO_BAND_PCT = 40;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class SiteOneProductUseError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SiteOneProductUseError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new SiteOneProductUseError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireTechnician(technicianId) {
  if (typeof technicianId !== 'string' || !UUID_RE.test(technicianId)) {
    fail('INVALID_TECHNICIAN', 'technicianId must be a technician uuid');
  }
  return technicianId.toLowerCase();
}

function requireDate(value, code, label) {
  const raw = value instanceof Date && !Number.isNaN(value.getTime()) ? etDateString(value) : value;
  const ok = typeof raw === 'string' ? validCalendarDate(raw) : null;
  if (!ok) fail(code, `${label} must be a valid YYYY-MM-DD date`);
  return ok;
}

function requireWindow(window) {
  if (!isPlainObject(window)) fail('INVALID_WINDOW', 'window must be { from, to }');
  const from = requireDate(window.from, 'INVALID_WINDOW', 'window.from');
  const to = requireDate(window.to, 'INVALID_WINDOW', 'window.to');
  if (from > to) fail('INVALID_WINDOW', 'window.from must not be after window.to');
  return { from, to };
}

function divideRoundHalfUp(num, den) {
  return (num * 2n + den) / (den * 2n);
}

function toExactRational(value) {
  const str = String(value).toLowerCase();
  const [mantissa, expStr] = str.split('e');
  const exp = expStr ? Number(expStr) : 0;
  const dotIdx = mantissa.indexOf('.');
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  const digits = BigInt(dotIdx === -1 ? mantissa : mantissa.replace('.', ''));
  const netExp = exp - fracLen;
  if (netExp >= 0) return { num: digits * (10n ** BigInt(netExp)), den: 1n };
  return { num: digits, den: 10n ** BigInt(-netExp) };
}

function absDiffRational(a, b) {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  return { num: lhs >= rhs ? lhs - rhs : rhs - lhs, den: a.den * b.den };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function requireNonNegFinite(value, code, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(code, `${label} must be a non-negative finite number`);
  }
  return value;
}

function validateBand(opts) {
  if (!isPlainObject(opts)) fail('INVALID_OPTIONS', 'opts must be an object');
  const fullBandPct = opts.fullBandPct === undefined ? DEFAULT_FULL_BAND_PCT : opts.fullBandPct;
  const zeroBandPct = opts.zeroBandPct === undefined ? DEFAULT_ZERO_BAND_PCT : opts.zeroBandPct;
  requireNonNegFinite(fullBandPct, 'INVALID_BAND', 'fullBandPct');
  requireNonNegFinite(zeroBandPct, 'INVALID_BAND', 'zeroBandPct');
  if (fullBandPct > 100) fail('INVALID_BAND', 'fullBandPct must be between 0 and 100');
  if (zeroBandPct <= fullBandPct) fail('INVALID_BAND', 'zeroBandPct must be greater than fullBandPct');
  return { fullBandPct, zeroBandPct };
}

/**
 * Exact BigInt rational scorer for |actual - expected| / expected vs [fullBandPct, zeroBandPct].
 * Returns 0..100 (2 decimals) or null when expected === 0.
 */
function scoreDeviation(actual, expected, opts = {}) {
  requireNonNegFinite(actual, 'INVALID_QTY', 'actual');
  requireNonNegFinite(expected, 'INVALID_QTY', 'expected');
  const { fullBandPct, zeroBandPct } = validateBand(opts);
  if (expected === 0) return null;

  const actualR = toExactRational(actual);
  const expectedR = toExactRational(expected);
  const diffR = absDiffRational(actualR, expectedR);
  const devNum = diffR.num * expectedR.den * 100n;
  const devDen = diffR.den * expectedR.num;
  const fullR = toExactRational(fullBandPct);
  const zeroR = toExactRational(zeroBandPct);

  if (devNum * fullR.den <= fullR.num * devDen) return 100;
  if (devNum * zeroR.den >= zeroR.num * devDen) return 0;

  const numer = 10000n * (zeroR.num * devDen - devNum * zeroR.den) * fullR.den;
  const denom = (zeroR.num * fullR.den - fullR.num * zeroR.den) * devDen;
  return Number(divideRoundHalfUp(numer, denom)) / 100;
}

function unitCostInCanonicalUnit(row) {
  const cost = Number(row.costPerUnit);
  if (!Number.isFinite(cost) || cost <= 0) return null;
  const targetUnit = row.unit;
  const costUnit = row.costUnit || targetUnit;
  if (!targetUnit || !costUnit) return null;
  // Convert 1 canonical unit into costUnit to get cost per 1 canonical unit
  const oneCanonicalInCostUnit = convertInventoryQuantity(1, baseQuantityUnit(targetUnit), baseQuantityUnit(costUnit));
  if (oneCanonicalInCostUnit == null) return null;
  return cost * oneCanonicalInCostUnit;
}

function summarizeProductRow(p) {
  const expectedQty = Number(p.expectedQty) || 0;
  const actualQty = Number(p.actualQty) || 0;
  const buyCount = Number(p.buyCount) || 0;
  const serviceCount = Number(p.serviceCount) || 0;
  const canonicalCost = unitCostInCanonicalUnit(p);
  const expectedCostRaw = canonicalCost != null ? expectedQty * canonicalCost : null;
  const actualCostRaw = canonicalCost != null ? actualQty * canonicalCost : null;
  const deviationPct = expectedQty > 0 ? round2(((actualQty - expectedQty) / expectedQty) * 100) : null;
  return {
    raw: { expectedQty, actualQty, expectedCostRaw, actualCostRaw, buyCount, serviceCount },
    display: {
      productId: p.productId,
      name: p.name || null,
      unit: p.unit || null,
      expectedQty: round2(expectedQty),
      actualQty: round2(actualQty),
      expectedCost: expectedCostRaw != null ? round2(expectedCostRaw) : null,
      actualCost: actualCostRaw != null ? round2(actualCostRaw) : null,
      deviationPct,
      buyCount,
      serviceCount,
    },
  };
}

/**
 * Pure aggregator: compares expected protocol quantities vs actual SiteOne buys per product.
 * Each item in `products` has:
 *   { productId, name, unit, costPerUnit, costUnit, expectedQty, actualQty, serviceCount, buyCount }
 */
function evaluateProductUse(products, opts = {}) {
  if (!Array.isArray(products)) fail('INVALID_PRODUCTS', 'products must be an array');
  if (!isPlainObject(opts)) fail('INVALID_OPTIONS', 'opts must be an object');

  const tracked = products.filter((p) => Number(p.expectedQty) > 0);
  if (!tracked.length) {
    return {
      status: 'low_volume',
      reason: 'no_expected_use',
      score: null,
      basis: null,
      deviationPct: null,
      totals: { expectedCost: 0, actualCost: 0, buyCount: 0, serviceCount: 0, productCount: 0 },
      products: [],
    };
  }

  const summaries = tracked.map(summarizeProductRow);
  const rows = summaries.map((s) => s.display);
  const totalBuyCount = summaries.reduce((acc, s) => acc + s.raw.buyCount, 0);
  const totalServiceCount = opts.distinctVisitCount != null
    ? opts.distinctVisitCount
    : summaries.reduce((acc, s) => acc + s.raw.serviceCount, 0);
  const costed = summaries.filter((s) => s.raw.expectedCostRaw != null && s.raw.actualCostRaw != null);
  const totalExpectedCost = costed.reduce((acc, s) => acc + s.raw.expectedCostRaw, 0);
  const totalActualCost = costed.reduce((acc, s) => acc + s.raw.actualCostRaw, 0);

  if (totalBuyCount === 0) {
    return {
      status: 'low_volume',
      reason: 'no_attributed_buys',
      score: null,
      basis: null,
      deviationPct: null,
      totals: {
        expectedCost: round2(totalExpectedCost),
        actualCost: 0,
        buyCount: 0,
        serviceCount: totalServiceCount,
        productCount: rows.length,
      },
      products: rows,
    };
  }

  if (costed.length > 0 && totalExpectedCost > 0) {
    return {
      status: 'scored',
      reason: null,
      score: scoreDeviation(totalActualCost, totalExpectedCost, opts),
      basis: 'cost_weighted',
      deviationPct: round2(((totalActualCost - totalExpectedCost) / totalExpectedCost) * 100),
      totals: {
        expectedCost: round2(totalExpectedCost),
        actualCost: round2(totalActualCost),
        buyCount: totalBuyCount,
        serviceCount: totalServiceCount,
        productCount: rows.length,
      },
      products: rows,
    };
  }

  // Fallback when catalog unit costs are absent: score unrounded quantities before display rounding
  const perProductScores = summaries
    .map((s) => scoreDeviation(s.raw.actualQty, s.raw.expectedQty, opts))
    .filter((s) => s !== null);
  const avgScore = perProductScores.length
    ? round2(perProductScores.reduce((a, b) => a + b, 0) / perProductScores.length)
    : null;
  return {
    status: avgScore == null ? 'low_volume' : 'scored',
    reason: avgScore == null ? 'no_expected_use' : null,
    score: avgScore,
    basis: avgScore == null ? null : 'unweighted_average',
    deviationPct: null,
    totals: {
      expectedCost: 0,
      actualCost: 0,
      buyCount: totalBuyCount,
      serviceCount: totalServiceCount,
      productCount: rows.length,
    },
    products: rows,
  };
}

function indexUsageRows(usageRows) {
  const byLabel = new Map();
  for (const row of usageRows) {
    const key = String(row.service_type || '').trim().toLowerCase();
    if (!key) continue;
    const list = byLabel.get(key) || [];
    list.push(row);
    byLabel.set(key, list);
  }
  return byLabel;
}

function resolveServiceKey(visit) {
  const snap = String(visit.service_key_snapshot || '').trim().toLowerCase();
  if (snap && SERVICE_MAP[snap]) return snap;
  return keyFromName(String(visit.service_type || '').trim());
}

function isLawnServiceKey(serviceKey) {
  return serviceKey === 'lawn_care' || serviceKey === 'one_time_lawn';
}

function areaForVisit(visit, serviceKey) {
  const areaField = serviceKey && SERVICE_MAP[serviceKey] ? SERVICE_MAP[serviceKey].areaField : 'homeSqFt';
  if (areaField === 'lotSqFt') return Number(visit.lot_sqft || 0);
  if (areaField === 'bedArea') return Number(visit.bed_sqft || 0);
  if (areaField === 'lawnSqFt') return Number(visit.lawn_sqft || 0);
  return Number(visit.home_sqft || 0);
}

/**
 * Resolve a non-lawn visit's catalog service name / service key to its service_product_usage rows:
 * 1) exact lowercase match, 2) trailing " Service" stripped, 3) SERVICE_MAP[key].serviceTypes.
 */
function resolveUsageRowsForVisit(visit, usageByLabel) {
  const serviceKey = resolveServiceKey(visit);
  if (isLawnServiceKey(serviceKey)) return [];

  const rawName = String(visit.service_type || '').trim();
  const exact = usageByLabel.get(rawName.toLowerCase());
  if (exact) return exact;

  const stripped = rawName.replace(/\s+service$/i, '').trim().toLowerCase();
  if (stripped && stripped !== rawName.toLowerCase()) {
    const strippedMatch = usageByLabel.get(stripped);
    if (strippedMatch) return strippedMatch;
  }

  const mapEntry = serviceKey ? SERVICE_MAP[serviceKey] : null;
  if (!mapEntry) return [];
  for (const label of mapEntry.serviceTypes) {
    const found = usageByLabel.get(String(label).toLowerCase());
    if (found) return found;
  }
  return [];
}

function indexLawnProtocolProducts(rows) {
  const byPinned = new Map();
  const byActive = new Map();
  for (const row of rows) {
    const pKey = String(row.protocol_key || '').toLowerCase();
    const wKey = String(row.window_key || '').toLowerCase();
    if (row.version != null) {
      const pinnedKey = `${pKey}::v${row.version}::${wKey}`;
      const list = byPinned.get(pinnedKey) || [];
      list.push(row);
      byPinned.set(pinnedKey, list);
    }
    if (String(row.status || '').toLowerCase() === 'active') {
      const activeKey = `${pKey}::${wKey}`;
      const list = byActive.get(activeKey) || [];
      list.push(row);
      byActive.set(activeKey, list);
    }
  }
  return { byPinned, byActive };
}

function lookupLawnWindowProducts(visit, lawnIndex) {
  const pKey = String(visit.lawn_protocol_key || '').toLowerCase();
  const wKey = String(visit.lawn_protocol_window_key || '').toLowerCase();
  if (visit.lawn_protocol_version != null) {
    return lawnIndex.byPinned.get(`${pKey}::v${visit.lawn_protocol_version}::${wKey}`) || [];
  }
  return lawnIndex.byActive.get(`${pKey}::${wKey}`) || [];
}

async function isPackageFollowupVisit(visit, conn) {
  if (visit.followup_source_service_id) return true;
  if (!visit.scheduled_service_id || visit.recurring_ongoing !== false) return false;
  return isLaterPackageVisit(conn, {
    id: visit.scheduled_service_id,
    recurring_parent_id: visit.recurring_parent_id,
    recurring_ongoing: visit.recurring_ongoing,
  });
}

function accumulateExpectedProduct(byProduct, distinctVisits, visitKey, row, visitUsage, usageUnit) {
  if (!(visitUsage > 0)) return;
  const pid = String(row.product_id);
  const existing = byProduct.get(pid);
  const canonicalUnit = existing?.unit || row.inventory_unit || usageUnit;
  const converted = convertInventoryQuantity(visitUsage, baseQuantityUnit(usageUnit), baseQuantityUnit(canonicalUnit));
  if (converted == null) return;
  if (visitKey) distinctVisits.add(String(visitKey));
  const entry = existing || {
    productId: pid,
    name: row.product_name,
    unit: canonicalUnit,
    costPerUnit: row.cost_per_unit,
    costUnit: row.cost_unit,
    expectedQty: 0,
    actualQty: 0,
    serviceCount: 0,
    buyCount: 0,
  };
  entry.expectedQty += converted;
  entry.serviceCount += 1;
  byProduct.set(pid, entry);
}

/**
 * Read-only DB query: computes expected protocol use from completed non-callback visits
 * and compares it against SiteOne restock movements attributed to `technicianId`
 * within the ET calendar window `{ from, to }` (typically a rolling 3-month window).
 */
async function readSiteOneProductUse(rawTechnicianId, window, opts = {}, conn = db) {
  const technicianId = requireTechnician(rawTechnicianId);
  const { from, to } = requireWindow(window);

  // 1. Canonical completed record per visit FIRST, then filter by technician, date, and performed non-callback
  const visitRows = (await conn.raw(
    `WITH canonical_records AS (
       SELECT DISTINCT ON (COALESCE(sr.scheduled_service_id::text, sr.id::text))
              sr.*,
              COALESCE(sr.scheduled_service_id::text, sr.id::text) AS visit_key
         FROM service_records sr
        WHERE sr.status = 'completed'
        ORDER BY COALESCE(sr.scheduled_service_id::text, sr.id::text), sr.created_at DESC, sr.id DESC
     )
     SELECT cr.visit_key,
            ss.id AS scheduled_service_id,
            COALESCE(ss.service_type, cr.service_type) AS service_type,
            ss.service_key_snapshot,
            ss.followup_source_service_id,
            ss.recurring_parent_id,
            ss.recurring_ongoing,
            ss.lawn_protocol_key,
            ss.lawn_protocol_version,
            ss.lawn_protocol_window_key,
            COALESCE(cp.property_sqft, cp_prim.property_sqft, 0) AS home_sqft,
            COALESCE(cp.lot_sqft, cp_prim.lot_sqft, 0) AS lot_sqft,
            COALESCE(cp.bed_sqft, cp_prim.bed_sqft, 0) AS bed_sqft,
            CASE
              WHEN ss.property_id IS NULL OR cp.is_primary IS TRUE
                THEN COALESCE(ctp.lawn_sqft, cp.property_sqft, cp_prim.property_sqft, 0)
              ELSE COALESCE(cp.property_sqft, 0)
            END AS lawn_sqft
       FROM canonical_records cr
       LEFT JOIN scheduled_services ss ON ss.id = cr.scheduled_service_id
       LEFT JOIN customer_properties cp ON cp.id = ss.property_id AND cp.customer_id = cr.customer_id
       LEFT JOIN customer_properties cp_prim
         ON ss.property_id IS NULL
        AND cp_prim.customer_id = cr.customer_id
        AND cp_prim.is_primary IS TRUE
        AND cp_prim.active IS TRUE
       LEFT JOIN customer_turf_profiles ctp ON ctp.customer_id = cr.customer_id
      WHERE cr.technician_id = ?
        AND NOT ${VISIT_IS_CALLBACK_SQL('cr')}
        AND ${PERFORMED_OUTCOME_SQL('cr')}
        AND NOT (${internalTestVisitSql('cr')})
        AND cr.service_date >= ?::date AND cr.service_date <= ?::date`,
    [technicianId, from, to],
  )).rows;

  // 2. Non-lawn service-to-product protocol mappings
  const usageRows = (await conn.raw(
    `SELECT spu.service_type,
            spu.product_id,
            pc.name AS product_name,
            pc.inventory_unit,
            pc.cost_per_unit,
            pc.cost_unit,
            spu.usage_amount,
            spu.usage_unit,
            spu.usage_per_1000sf,
            spu.notes
       FROM service_product_usage spu
       JOIN products_catalog pc ON pc.id = spu.product_id
      WHERE (spu.usage_amount IS NOT NULL AND spu.usage_amount > 0)
         OR (spu.usage_per_1000sf IS NOT NULL AND spu.usage_per_1000sf > 0)`,
  )).rows;

  // 2b. Protocol-window products for lawn visits (pinned version regardless of active/staged status)
  const hasLawnWindowVisits = visitRows.some((v) => v.lawn_protocol_key && v.lawn_protocol_window_key);
  const lawnProtocolRows = hasLawnWindowVisits
    ? (await conn.raw(
      `SELECT lp.protocol_key,
              lp.version,
              lp.status,
              lpw.window_key,
              lpp.product_id,
              pc.name AS product_name,
              pc.inventory_unit,
              pc.cost_per_unit,
              pc.cost_unit,
              lpp.rate_per_1000,
              lpp.rate_unit
         FROM lawn_protocol_products lpp
         JOIN lawn_protocol_windows lpw ON lpw.id = lpp.lawn_protocol_window_id
         JOIN lawn_protocols lp ON lp.id = lpw.lawn_protocol_id
         JOIN products_catalog pc ON pc.id = lpp.product_id
        WHERE lpp.default_in_plan IS TRUE
          AND lpp.product_id IS NOT NULL
          AND lpp.rate_per_1000 IS NOT NULL AND lpp.rate_per_1000 > 0`,
    )).rows
    : [];

  // 3. SiteOne restock movements attributed to this technician in the same ET window
  const buyRows = (await conn.raw(
    `SELECT m.product_id,
            m.unit,
            SUM(ABS(m.quantity))::numeric AS bought_qty,
            COUNT(*)::int AS buy_count
       FROM product_inventory_movements m
       LEFT JOIN purchase_receipt_lines prl ON prl.movement_id = m.id
      WHERE m.technician_id = ?
        AND m.movement_type = 'restock'
        AND m.product_id IS NOT NULL
        AND (
          m.metadata->>'source' = 'siteone_invoice'
          OR prl.vendor = 'siteone'
        )
        AND (m.created_at AT TIME ZONE 'America/New_York')::date >= ?::date
        AND (m.created_at AT TIME ZONE 'America/New_York')::date <= ?::date
      GROUP BY m.product_id, m.unit`,
    [technicianId, from, to],
  )).rows;

  const usageByLabel = indexUsageRows(usageRows);
  const lawnIndex = indexLawnProtocolProducts(lawnProtocolRows);
  const byProduct = new Map();
  const distinctVisits = new Set();

  for (const visit of visitRows) {
    const serviceKey = resolveServiceKey(visit);
    const areaSqFt = areaForVisit(visit, serviceKey);
    if (isLawnServiceKey(serviceKey)) {
      if (!visit.lawn_protocol_key || !visit.lawn_protocol_window_key || !(areaSqFt > 0)) continue;
      for (const row of lookupLawnWindowProducts(visit, lawnIndex)) {
        const visitUsage = (Number(row.rate_per_1000) * areaSqFt) / 1000;
        accumulateExpectedProduct(byProduct, distinctVisits, visit.visit_key, row, visitUsage, row.rate_unit);
      }
      continue;
    }
    const mappings = resolveUsageRowsForVisit(visit, usageByLabel);
    const hasOncePerPackage = mappings.some((row) => usageOncePerPackage(row));
    const isFollowup = hasOncePerPackage ? await isPackageFollowupVisit(visit, conn) : false;
    for (const row of mappings) {
      if (isFollowup && usageOncePerPackage(row)) continue;
      const visitUsage = usageAmountForArea(row, areaSqFt);
      accumulateExpectedProduct(byProduct, distinctVisits, visit.visit_key, row, visitUsage, row.usage_unit);
    }
  }

  for (const row of buyRows) {
    const pid = String(row.product_id);
    const entry = byProduct.get(pid);
    if (!entry) continue;
    const converted = convertInventoryQuantity(Number(row.bought_qty), baseQuantityUnit(row.unit), baseQuantityUnit(entry.unit));
    if (converted == null) continue;
    entry.actualQty += converted;
    entry.buyCount += Number(row.buy_count);
  }

  return {
    technicianId,
    window: { from, to },
    ...evaluateProductUse(Array.from(byProduct.values()), {
      ...opts,
      ...(distinctVisits.size > 0 ? { distinctVisitCount: distinctVisits.size } : {}),
    }),
  };
}

module.exports = {
  SiteOneProductUseError,
  DEFAULT_FULL_BAND_PCT,
  DEFAULT_ZERO_BAND_PCT,
  scoreDeviation,
  evaluateProductUse,
  resolveUsageRowsForVisit,
  readSiteOneProductUse,
};
