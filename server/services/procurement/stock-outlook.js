/**
 * procurement/stock-outlook.js — when each product counts as low (owner 2026-12-22: "a combination of things":
 * future appointments, how much we use of it, and what is left). READ ONLY: it orders and writes nothing.
 *
 * Per product, in its stock unit:
 *   need / supply  what the visits booked in the next 7 days take, against stock plus what is on order. The demand is
 *                  the weekly buy list's own (weekly-buy-list readWeek: lawn plans, the pest house mix, kits).
 *   lowAt          the higher of
 *                  - the use-based limit (reorder-limit-suggestions: about 10 days of recent use, more when busy weeks vary)
 *                  - the hand-typed low_stock_threshold, else a container level: one bag (a dry pack of 10 lb or more), one
 *                    container of an everyday pest liquid (the house mix), a quarter container of anything else.
 *
 * The 7-day read plans every booked lawn visit, too heavy for each schedule card, so one snapshot serves a process
 * for an hour and is rebuilt behind the reader, sooner when any stock movement or order was recorded
 * (stockChangeMark). Stock itself is never cached: callers compare their own live count.
 */
const db = require('../../models/db');
const { convertInventoryQuantity, normalizeInventoryUnit, unitDefinition } = require('../inventory-units');
const { buildOrderSize, loadVerifiedPackSizes } = require('../inventory-order-sizes');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { resolveHouseMix } = require('./pest-house-mix');
const { readUpcomingDemand } = require('./weekly-buy-list');
const { buildReorderLimitSuggestions } = require('./reorder-limit-suggestions');
const { heldSnapshot } = require('./held-snapshot');

const LOOKAHEAD_DAYS = 7;
const BAG_MIN_LB = 10;
const SPOT_FRACTION = 0.25;

const numberOrNull = (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

// null when the container size is not on file: a guessed container would be a guessed warning.
function containerLevel(product, packSize, everyday) {
  const size = buildOrderSize(product, packSize);
  if (!size?.isPack) return null;
  // A bare "oz" can be a liquid's, so it is dry only where the pack itself is sold by the pound.
  const dry = unitDefinition(size.unit)?.dimension === 'weight' || /\blb\b/.test(size.label);
  const bag = dry && convertInventoryQuantity(size.amountPerUnit, size.unit, 'lb') >= BAG_MIN_LB;
  return everyday || bag ? size.amountPerUnit : size.amountPerUnit * SPOT_FRACTION;
}

// `onHand` is the count read together with `demand`: a visit finishing between two reads would leave its stock in and its need out.
function outlookEntry({ product, packSize, everyday, demand, onHand, onOrder, byTechnician, useLimit, dailyUse = null }) {
  const held = numberOrNull(product.low_stock_threshold) ?? containerLevel(product, packSize, everyday);
  const limits = [held, numberOrNull(useLimit)].filter((n) => n != null);
  return {
    unit: normalizeInventoryUnit(product.inventory_unit),
    onHand: numberOrNull(onHand === undefined ? product.inventory_on_hand : onHand),
    onOrder: onOrder || 0,
    need: demand || 0,
    lowAt: limits.length ? Math.max(...limits) : null,
    dailyUse,
    ...(byTechnician && { byTechnician }),
  };
}

/**
 * Why a counted product is low, or null: 'upcoming' (the next 7 days take more than there is) or 'level'.
 * The snapshot's need still includes visits finished since it was read, so it is held against the
 * snapshot's own supply: finishing a visit, or receiving what was on order, must not count its product twice. Live stock
 * above that supply (a delivery nobody had logged as ordered) counts by itself.
 */
function lowReason(entry, onHand, unit) {
  // A stock unit changed since the snapshot makes its amounts another unit's.
  if (!entry || onHand == null || entry.unit !== normalizeInventoryUnit(unit)) return null;
  if (entry.need > Math.max(onHand, (entry.onHand ?? onHand) + entry.onOrder)) return 'upcoming';
  return entry.lowAt != null && onHand <= entry.lowAt ? 'level' : null;
}

// Recent use a day: 0 when none was recorded in 8 weeks, null when it cannot be told in full.
function useOf(row) {
  if (row?.useIsPartial) return { useLimit: row.suggestedThreshold, dailyUse: null };
  return { useLimit: row?.suggestedThreshold, dailyUse: row?.dailyUse ?? (row?.status === 'no_usage' ? 0 : null) };
}

async function buildStockOutlook({ knex = db, now = new Date() } = {}) {
  const products = await knex('products_catalog').where('active', true).orderBy('category').orderBy('name').orderBy('id')
    .select('id', 'name', 'inventory_on_hand', 'inventory_unit', 'container_size', 'low_stock_threshold');
  const [packSizes, upcoming, limits] = await Promise.all([
    loadVerifiedPackSizes(knex, products.map((p) => p.id)),
    readUpcomingDemand({ knex, now, fromDate: etDateString(now), toDate: etDateString(addETDays(now, LOOKAHEAD_DAYS - 1)) }),
    // Booked lawn demand is already in `upcoming`; an empty forecast keeps this limit to recorded use.
    buildReorderLimitSuggestions({ knex, forecast: [] }),
  ]);
  const everyday = new Set(resolveHouseMix(products).matched.filter((m) => m.entry.floor).map((m) => String(m.product.id)));
  const useLimits = new Map(limits.products.map((row) => [String(row.productId), row]));
  return new Map(products.map((product) => {
    const id = String(product.id);
    const { demand, onHand, onOrder, byTechnician } = upcoming.get(id) || {};
    return [id, outlookEntry({ product, packSize: packSizes[product.id] || null, everyday: everyday.has(id), demand, onHand, onOrder, byTechnician, ...useOf(useLimits.get(id)) })];
  }));
}

/**
 * Changes when anything moves stock or an order: use on a visit too, since a tech can use more than was planned. The counts
 * are there because a slow write can commit behind a newer time.
 */
async function stockChangeMark(knex = db) {
  const latest = (table, column) => knex(table).first(knex.raw('count(*) as n'), knex.raw(`max(${column})::text as at`));
  const rows = await Promise.all([
    latest('product_inventory_movements', 'created_at'),
    latest('product_restock_requests', 'updated_at'),
    latest('vendor_orders', 'updated_at'),
  ]);
  return rows.map((row) => `${row.n}@${row.at}`).join('|');
}

const readHeld = heldSnapshot('stock-outlook');

/** The last snapshot, without waiting for a rebuild (null until the first one lands; the schedule asks again every minute). */
async function currentStockOutlook({ build = buildStockOutlook, readMark = stockChangeMark, nowMs } = {}) {
  return (await readHeld({ build, readMark, nowMs })).value;
}

/** The snapshot for a job that can wait for the first one, and must not take "not read yet" for "nothing is low". */
async function stockOutlookOnceRead({ build = buildStockOutlook, readMark = stockChangeMark } = {}) {
  const { value, running } = await readHeld({ build, readMark });
  const outlook = value || await running;
  if (!outlook) throw new Error('The booked visits could not be read');
  return outlook;
}

module.exports = { stockOutlookOnceRead, LOOKAHEAD_DAYS, containerLevel, outlookEntry, lowReason, buildStockOutlook, stockChangeMark, currentStockOutlook };
