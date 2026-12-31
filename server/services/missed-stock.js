/**
 * missed-stock.js — product lines of finished visits that did not come off stock (owner 2026-12-24: "a lot of these don't have
 * tie-ins", then "go ahead" to a list of what was missed and why).
 *
 * Reads what each completion already saved about its own lines (structured_notes.inventoryDeductions, written by
 * complete-scheduled-service.js). A miss leaves the list once the product is counted after the visit: that count already
 * includes the use, by the same rule the deduction itself follows (inventory-count-guard.js). Reads only.
 */
const db = require('../models/db');
const { recentCounts, countFor, usedBeforeCount } = require('./inventory-count-guard');
const { addETDays, etCalendarDayOf, etDateString } = require('../utils/datetime-et');

const DAYS = 30;
const MISSED = ['not_deducted', 'not_deducted_implausible'];
const LINE_LIMIT = 500;

// Why the line stayed on the shelf, from the saved deduction. `inventoryUnit` is on it only once a conversion was tried.
function missReason(deduction) {
  if (deduction.status === 'not_deducted_implausible') return 'too_large';
  if (!(Number(deduction.amount) > 0) || !deduction.amountUnit) return 'no_amount';
  return deduction.inventoryUnit ? 'unit' : 'never_counted';
}

function missedLines(conn, since) {
  return conn('service_records as sr')
    .joinRaw(`CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sr.structured_notes->'inventoryDeductions') = 'array'
      THEN sr.structured_notes->'inventoryDeductions' ELSE '[]'::jsonb END) AS line(deduction)`)
    .join('products_catalog as p', conn.raw('p.id::text'), conn.raw("line.deduction->>'productId'"))
    .leftJoin('customers as c', 'c.id', 'sr.customer_id')
    .leftJoin('scheduled_services as ss', 'ss.id', 'sr.scheduled_service_id')
    .where('sr.service_date', '>=', since)
    .where('p.active', true)
    .whereRaw("line.deduction->>'status' = ANY(?)", [MISSED])
    .orderBy([{ column: 'sr.service_date', order: 'desc' }, { column: 'sr.id' }])
    .select('sr.id as record_id', 'sr.service_date', 'sr.started_at', 'sr.service_type', 'c.first_name', 'c.last_name',
      'ss.arrived_at', 'ss.check_in_time', 'ss.actual_start_time', 'ss.scheduled_date', 'ss.technician_id',
      'p.id as product_id', 'p.name as product_name', 'p.inventory_unit', 'line.deduction');
}

const visitOf = (row) => ({
  recordId: row.record_id,
  date: etCalendarDayOf(row.service_date),
  customer: [row.first_name, row.last_name].filter(Boolean).join(' ') || null,
  service: row.service_type || null,
  amount: row.deduction.amount ?? null,
  unit: row.deduction.amountUnit || null,
  reason: missReason(row.deduction),
});

async function listMissedStock({ conn = db, now = new Date() } = {}) {
  const missed = await missedLines(conn, etDateString(addETDays(now, -DAYS)));
  const productIds = [...new Set(missed.map((row) => row.product_id))];
  const counts = new Map(await Promise.all(productIds.map(async (id) => [id, await recentCounts(conn, id)])));
  // Capped only after counted visits are out, so they never hide an older miss that is still open.
  const open = missed.filter((row) => !usedBeforeCount({ scheduledService: row, serviceRecord: row }, countFor(counts.get(row.product_id), row.technician_id)));
  const products = new Map();
  for (const row of open.slice(0, LINE_LIMIT)) {
    if (!products.has(row.product_id)) {
      products.set(row.product_id, { productId: row.product_id, name: row.product_name, stockUnit: row.inventory_unit || null, visits: [] });
    }
    products.get(row.product_id).visits.push(visitOf(row));
  }
  return { days: DAYS, truncated: open.length > LINE_LIMIT, products: [...products.values()].sort((a, b) => b.visits.length - a.visits.length) };
}

module.exports = { listMissedStock };
