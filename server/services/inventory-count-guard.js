/**
 * inventory-count-guard.js — keeps a physical count from being taken off twice.
 *
 * A physical count (a `correction` movement that sets or confirms the shelf
 * total) already includes every product use that happened before it. When a
 * visit done BEFORE the product's latest count is closed or back-filled
 * afterwards, taking its usage off inventory_on_hand drops the stock twice.
 * The two usage writers
 * (deductProductInventory in complete-scheduled-service.js and the
 * per-completion consumables in supplies-consumption.js) ask this module
 * whether the visit predates the latest count. If so they still write the
 * usage movement (job costing and usage forecasts keep seeing the real use)
 * but leave stock_before = stock_after and do not touch products_catalog.
 *
 * Production has no "this is a physical count" flag on a movement, so
 * isCountCorrection() reads the source and reason that the count writers
 * leave in metadata.
 */
const { etCalendarDayOf, etDateString } = require('../utils/datetime-et');

// admin_inline_stock_edit = an absolute on-hand number typed on the Inventory page (the route calls it a count).
const COUNT_SOURCES = new Set(['owner_count', 'owner_count_via_claude', 'admin_product_create', 'admin_inline_stock_edit']);
const COUNT_SOURCE_PREFIX = 'video_inventory_intake';
// Corrections that move stock for another reason. Checked first, so a stray
// setTotal or a reason that mentions "count" never makes them a count.
const NOT_COUNT_SOURCES = new Set([
  'siteone_invoice', 'amazon_delivery', 'domyown_shipment', 'gemplers_shipment',
  'homedepot_delivery', 'sprayerdepot_shipment', 'stickermule_delivery', 'tipco_delivery',
  'inventory_unit_review_fix',
  // Its undo of a held movement carries that count's time (visit-late-products.js undoStock).
  'late_products',
]);
const COUNT_REASON_RE = /\bcount\b|physical/i;
// How many recent corrections to read when looking for the newest count.
const RECENT_CORRECTIONS = 50;

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function validDate(value) {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function sourceIsCount(source, setTotal) {
  if (!source) return false;
  // A manual shelf count stores a number (including zero). Signed changes store null.
  if (source === 'admin_manual_adjustment') return Number.isFinite(setTotal) && setTotal >= 0;
  // Older Intelligence Bar totals can also be numeric text.
  if (source === 'intelligence_bar_adjust_stock') return setTotal != null && Number.isFinite(Number(setTotal));
  return COUNT_SOURCES.has(source) || source.startsWith(COUNT_SOURCE_PREFIX);
}

function isCountCorrection(movement) {
  if (!movement || movement.movement_type !== 'correction') return false;
  const meta = parseMetadata(movement.metadata);
  const source = typeof meta.source === 'string' ? meta.source : '';
  // An amount added to or taken off one truck, whatever its reason says (truck-split-changes.js).
  if (NOT_COUNT_SOURCES.has(source) || meta.truckChange) return false;
  if (validDate(meta.countedAt)) return true;
  if (sourceIsCount(source, meta.setTotal)) return true;
  return typeof meta.reason === 'string' && COUNT_REASON_RE.test(meta.reason);
}

// When the shelf was counted: metadata.countedAt when it parses, else the row's created_at.
function countTime(movement) {
  const counted = validDate(parseMetadata(movement?.metadata).countedAt);
  return counted || validDate(movement?.created_at);
}

// Whose stock a count speaks for: null for everything, else { technician id: when }. The office's count of one truck
// (truck-split-changes.js) set the total from the other trucks' own counts too, so it has those at their own times.
function trucksCounted(row, countedAt) {
  const { truckId, otherTrucksCountedAt } = parseMetadata(row.metadata);
  if (!truckId) return null;
  const others = Object.entries(otherTrucksCountedAt || {}).map(([technicianId, at]) => [technicianId, new Date(at)]);
  return { ...Object.fromEntries(others), [row.technician_id]: countedAt };
}

// Since when every truck had been counted, for a count that left nothing unexplained, else null. It speaks for a driver who had
// left by then too: what they used before it was gone from the trucks already.
function allTrucksCounted(row, trucks) {
  const { roster } = parseMetadata(row.metadata);
  return trucks && roster?.every((technicianId) => trucks[technicianId]) ? new Date(Math.min(...roster.map((technicianId) => trucks[technicianId]))) : null;
}

// The product's newest count corrections, newest first: [{ id, countedAt, trucks }].
async function recentCounts(conn, productId) {
  if (!productId) return [];
  const rows = await conn('product_inventory_movements')
    .where((q) => q.where({ product_id: productId, movement_type: 'correction' }).whereRaw("metadata->>'source' IS DISTINCT FROM 'late_products'"))
    .orderBy('created_at', 'desc')
    .limit(RECENT_CORRECTIONS)
    .select('id', 'movement_type', 'metadata', 'created_at', 'technician_id');
  return (rows || []).filter((row) => isCountCorrection(row) && countTime(row))
    .map((row) => { const trucks = trucksCounted(row, countTime(row)); return { id: row.id, countedAt: countTime(row), trucks, everyone: allTrucksCounted(row, trucks) }; });
}

// The newest of them that speaks for this technician's stock, { id, countedAt }. A count of someone else's truck says
// nothing about it, so with no technician only a count of everything, or of every truck, will do.
function countFor(counts, technicianId = null) {
  const own = counts.map(({ id, countedAt, trucks, everyone }) => ({ id, set: countedAt, countedAt: trucks ? trucks[technicianId] || everyone : countedAt }))
    .filter((count) => count.countedAt).map((count) => ({ ...count, carried: count.countedAt < count.set }));
  // A later count of another truck carries this one's time from before: a count of everything in between is newer.
  const found = own.find((count) => !count.carried || !own.some((other) => !other.carried && other.countedAt > count.countedAt));
  return found ? { id: found.id, countedAt: found.countedAt } : null;
}

// The product's newest count of everything, or null when it has never been counted.
async function latestCount(conn, productId) {
  return countFor(await recentCounts(conn, productId));
}

// The first start time the visit recorded, or null (a never-checked-in visit).
function visitStartedAt({ scheduledService, serviceRecord } = {}) {
  const candidates = [
    scheduledService?.arrived_at,
    scheduledService?.check_in_time,
    scheduledService?.actual_start_time,
    serviceRecord?.started_at,
  ];
  for (const candidate of candidates) {
    const date = validDate(candidate);
    if (date) return date;
  }
  return null;
}

// The visit's Eastern calendar day (date columns, so read literally), or null.
function visitServiceDay({ scheduledService, serviceRecord } = {}) {
  const raw = serviceRecord?.service_date || scheduledService?.scheduled_date;
  if (!raw) return null;
  const day = etCalendarDayOf(raw);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

// True when the visit was done before the count. A start time compares as an instant.
// With no start time only the calendar day is known, so the visit counts as earlier
// only when its Eastern day is strictly before the count's Eastern day.
function usedBeforeCount({ scheduledService, serviceRecord } = {}, count) {
  const countedAt = count && validDate(count.countedAt);
  if (!countedAt) return false;
  const started = visitStartedAt({ scheduledService, serviceRecord });
  if (started) return started.getTime() < countedAt.getTime();
  const day = visitServiceDay({ scheduledService, serviceRecord });
  if (!day) return false;
  return day < etDateString(countedAt);
}

// The one call the usage writers make. Returns the metadata to stamp on a
// stock-unchanged usage movement, or null for a normal deduction.
async function stockHoldFor(conn, productId, visit) {
  // A correction to a finished visit that already found its product counted since (visit-late-products.js undoStock).
  if (visit?.scheduledService?.stockHold) return visit.scheduledService.stockHold;
  const counts = await recentCounts(conn, productId);
  if (!counts.length) return null;
  // `visit` may be a function, so a writer holding only ids reads the visit's times after a count is known.
  const resolved = typeof visit === 'function' ? await visit() : visit;
  const count = countFor(counts, resolved?.scheduledService?.technician_id);
  if (!count || !usedBeforeCount(resolved, count)) return null;
  return {
    stockUnchanged: 'used_before_latest_count',
    countMovementId: count.id,
    countedAt: count.countedAt.toISOString(),
  };
}

// The visit's start fields for a writer that was handed ids, not rows.
async function loadVisit(conn, { scheduledServiceId, serviceRecordId } = {}) {
  const [scheduledService, serviceRecord] = await Promise.all([
    scheduledServiceId
      ? conn('scheduled_services').where({ id: scheduledServiceId })
        .select('arrived_at', 'check_in_time', 'actual_start_time', 'scheduled_date', 'technician_id').first()
      : null,
    serviceRecordId
      ? conn('service_records').where({ id: serviceRecordId }).select('started_at', 'service_date').first()
      : null,
  ]);
  return { scheduledService: scheduledService || null, serviceRecord: serviceRecord || null };
}

const COUNTED_USAGE_WARNING = 'This visit was done before the latest count, which already includes this use; stock was not changed.';

module.exports = {
  isCountCorrection,
  countTime,
  recentCounts,
  countFor,
  latestCount,
  visitStartedAt,
  usedBeforeCount,
  stockHoldFor,
  loadVisit,
  COUNTED_USAGE_WARNING,
};
