'use strict';

/**
 * Do the products on service reports match what came off stock (owner 2026-12-29: "make sure inventories are pulling out
 * correctly from service reports"). Two lines of the 5:30 AM email. Read-only, $0, no AI: it never changes stock.
 *
 * missed-stock.js already lists what a completion could not take off, from what the completion saved about itself. This
 * also compares the report's own lines with the stock movements, because a report can change later: a recap replaces
 * them (pest-recap.js) and moves no stock.
 */
const logger = require('./logger');
const { listMissedStock } = require('./missed-stock');
const { recentCounts, countFor, usedBeforeCount } = require('./inventory-count-guard');
const { UNTREATED, NO_PRODUCTS_EXPECTED } = require('./real-margins');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { plural, groupOf } = require('./morning-ops-audit-list-checks');
const { notUndoneSql } = require('./inventory-operations');

const DAYS = 7;
// A visit with no product stands out only where at least 8 in 10 finished visits of that service have one.
const USUAL_DAYS = 90;
const USUAL_MIN_VISITS = 5;
const USUAL_SHARE = 0.8;
const STOCK_LINK = '/admin/inventory?tab=missed-stock';

const VISIT = `sr.id AS record_id, sr.service_date, sr.started_at, sr.service_type, ss.arrived_at, ss.check_in_time, ss.actual_start_time,
  ss.scheduled_date, ss.technician_id, TRIM(CONCAT_WS(' ', c.first_name, LEFT(c.last_name, 1))) AS customer`;
const VISIT_JOINS = `LEFT JOIN customers c ON c.id = sr.customer_id LEFT JOIN scheduled_services ss ON ss.id = sr.scheduled_service_id`;
const SAVED_LINES = `jsonb_array_elements(CASE WHEN jsonb_typeof(sr.structured_notes->'inventoryDeductions') = 'array'
  THEN sr.structured_notes->'inventoryDeductions' ELSE '[]'::jsonb END)`;

// On the report, with no stock movement on the visit and nothing saved about why.
const ADDED_LATER = `
  SELECT DISTINCT ${VISIT}, sp.product_id, sp.product_name AS product
  FROM service_records sr JOIN service_products sp ON sp.service_record_id = sr.id
  LEFT JOIN products_catalog p ON p.id = sp.product_id ${VISIT_JOINS}
  WHERE sr.service_date >= ? AND p.active IS NOT FALSE
    AND NOT EXISTS (SELECT 1 FROM product_inventory_movements m WHERE m.movement_type = 'usage' AND m.product_id = sp.product_id
      AND (m.service_record_id = sr.id OR m.scheduled_service_id = sr.scheduled_service_id) AND ${notUndoneSql('m')})
    AND NOT EXISTS (SELECT 1 FROM ${SAVED_LINES} AS line(saved) WHERE line.saved->>'productId' = sp.product_id::text)`;

// Came off as a line of the report, and the report no longer has the product.
const TAKEN_OFF_REPORT = `
  SELECT DISTINCT ${VISIT}, m.product_id, p.name AS product
  FROM service_records sr JOIN product_inventory_movements m ON m.service_record_id = sr.id
  JOIN products_catalog p ON p.id = m.product_id ${VISIT_JOINS}
  WHERE sr.service_date >= ? AND m.movement_type = 'usage' AND m.service_product_id IS NULL AND m.stock_after <> m.stock_before
    AND ${notUndoneSql('m')}
    AND EXISTS (SELECT 1 FROM ${SAVED_LINES} AS line(saved)
      WHERE line.saved->>'movementId' = m.id::text AND line.saved->>'serviceProductId' IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM service_products sp WHERE sp.service_record_id = sr.id
      AND (sp.product_id = m.product_id OR LOWER(TRIM(sp.product_name)) = LOWER(TRIM(p.name))))`;

// The line of the report a movement was for. A recap writes the lines again and clears it on the movement, so then it is read
// from what the completion saved. A movement with neither is one nobody saved: a second run of the same line.
const savedAs = (m) => `(SELECT line.saved FROM ${SAVED_LINES} AS line(saved) WHERE line.saved->>'movementId' = ${m}.id::text LIMIT 1)`;
const lineOf = (m) => `COALESCE(${m}.service_product_id::text, ${savedAs(m)}->>'serviceProductId')`;
const unsaved = (m) => `(${m}.service_product_id IS NULL AND ${savedAs(m)} IS NULL)`;

// The same amount of one product off twice on one visit: for one line of the report, by two closings, or as a line and
// again with the yard sign. Two lines of one report may each use the same amount, so those are left out.
const TAKEN_TWICE = `
  SELECT DISTINCT ${VISIT}, m.product_id, p.name AS product
  FROM service_records sr JOIN product_inventory_movements m ON m.service_record_id = sr.id
  JOIN product_inventory_movements again ON again.scheduled_service_id = m.scheduled_service_id AND again.product_id = m.product_id
    AND again.quantity = m.quantity AND again.id <> m.id
  JOIN products_catalog p ON p.id = m.product_id ${VISIT_JOINS}
  WHERE sr.service_date >= ? AND m.movement_type = 'usage' AND again.movement_type = 'usage'
    AND m.stock_after <> m.stock_before AND again.stock_after <> again.stock_before
    AND (again.created_at, again.id) > (m.created_at, m.id) AND ${notUndoneSql('m')} AND ${notUndoneSql('again')}
    AND (${lineOf('again')} = ${lineOf('m')} OR ${unsaved('again')} OR ${unsaved('m')} OR again.service_record_id <> m.service_record_id
      OR COALESCE(again.metadata->>'source' = 'completion_consumable', false) <> COALESCE(m.metadata->>'source' = 'completion_consumable', false))`;

const NO_PRODUCT = `
  WITH finished AS (
    SELECT sr.id, sr.service_type, sr.service_date, EXISTS (SELECT 1 FROM service_products sp WHERE sp.service_record_id = sr.id) AS has_product
    FROM service_records sr WHERE sr.service_date >= ? AND sr.status = 'completed' AND NOT ${UNTREATED}
  ), usual AS (
    SELECT service_type FROM finished GROUP BY service_type
    HAVING COUNT(*) >= ${USUAL_MIN_VISITS} AND AVG(has_product::int) >= ${USUAL_SHARE}
  )
  SELECT ${VISIT} FROM finished f JOIN usual USING (service_type) JOIN service_records sr ON sr.id = f.id ${VISIT_JOINS}
  WHERE NOT f.has_product AND f.service_date >= ? ORDER BY sr.service_date DESC, sr.id`;

// A count made after the visit, of everything or of that technician's truck, already has the right total: nothing left to fix.
async function stillOff(conn, rows) {
  const ids = [...new Set(rows.map((row) => row.product_id).filter(Boolean))];
  const counts = new Map(await Promise.all(ids.map(async (id) => [id, await recentCounts(conn, id)])));
  return rows.filter((row) => !usedBeforeCount({ scheduledService: row, serviceRecord: row }, countFor(counts.get(row.product_id) || [], row.technician_id)));
}

const linesOf = async (conn, sql, since, finding) => (await stillOff(conn, (await conn.raw(sql, [since])).rows))
  .map((row) => ({ finding, id: `${finding}-${row.record_id}-${row.product_id || row.product}`, text: `${row.product} (${row.customer})` }));

async function missedLines(conn, nowDate) {
  const { products } = await listMissedStock({ conn, now: nowDate });
  return products.flatMap(({ productId, visits }) => visits.map((visit) => ({ id: `missed-${visit.recordId}-${productId}` })));
}

// Every one is named: no screen lists them, and the email counts them all as shown. The Missed tab lists its own.
function stockItem(findings, missed) {
  const lines = [...findings, ...missed];
  const kinds = [...new Set(findings.map((line) => line.finding))]
    .map((kind) => `${kind}: ${findings.filter((line) => line.finding === kind).map((line) => line.text).join(', ')}`);
  if (missed.length) kinds.push(`Did not come off when the visit was closed: ${missed.length}, listed in Inventory under Missed`);
  return {
    ...groupOf('report-stock', lines.map((line) => line.id)),
    bucket: 'adam',
    title: `Stock is off for ${plural(lines.length, 'product line')} of service reports`,
    detail: `${kinds.join('. ')}. Count the product in Inventory to put it right`,
    dollarImpact: 0,
    urgent48h: false,
    link: STOCK_LINK,
  };
}

function noProductItem(visits) {
  return {
    ...groupOf('report-no-product', visits.map((visit) => visit.record_id)),
    bucket: 'office',
    title: `${plural(visits.length, 'finished visit')} with no product on the report`,
    detail: `${visits.map((visit) => `${visit.customer} (${visit.service_type})`).join(', ')}. Visits like these nearly always have one`,
    dollarImpact: 0,
    urgent48h: false,
    link: '/admin/dispatch',
  };
}

async function checkReportStock(conn, nowDate) {
  const since = etDateString(addETDays(nowDate, -DAYS));
  const twice = await linesOf(conn, TAKEN_TWICE, since, 'Came off twice');
  const added = await linesOf(conn, ADDED_LATER, since, 'On the report but never came off');
  const removed = await linesOf(conn, TAKEN_OFF_REPORT, since, 'Came off but no longer on the report');
  const missed = await missedLines(conn, nowDate);
  const usualSince = etDateString(addETDays(nowDate, -USUAL_DAYS));
  const noProduct = (await conn.raw(NO_PRODUCT, [usualSince, since])).rows.filter((row) => !NO_PRODUCTS_EXPECTED.test(row.service_type || ''));
  // Counts only: no names in the log.
  logger.info(`[report-stock] ${JSON.stringify({ twice: twice.length, added: added.length, removed: removed.length, missed: missed.length, no_product: noProduct.length })}`);
  const findings = [...twice, ...added, ...removed];
  return { items: [...(findings.length || missed.length ? [stockItem(findings, missed)] : []), ...(noProduct.length ? [noProductItem(noProduct)] : [])] };
}

module.exports = { checkReportStock };
