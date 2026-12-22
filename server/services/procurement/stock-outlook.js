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
 * for an hour and is rebuilt behind the reader, sooner when stock or an order changed for any reason but a finished
 * visit (stockChangeMark). Stock itself is never cached: callers compare their own live count.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { convertInventoryQuantity, normalizeInventoryUnit, unitDefinition } = require('../inventory-units');
const { buildOrderSize, loadVerifiedPackSizes } = require('../inventory-order-sizes');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { resolveHouseMix } = require('./pest-house-mix');
const { readUpcomingDemand } = require('./weekly-buy-list');
const { buildReorderLimitSuggestions } = require('./reorder-limit-suggestions');

const LOOKAHEAD_DAYS = 7;
const MAX_AGE_MS = 60 * 60 * 1000;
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
function outlookEntry({ product, packSize, everyday, demand, onHand, onOrder, useLimit }) {
  const held = numberOrNull(product.low_stock_threshold) ?? containerLevel(product, packSize, everyday);
  const limits = [held, numberOrNull(useLimit)].filter((n) => n != null);
  return {
    unit: normalizeInventoryUnit(product.inventory_unit),
    onHand: numberOrNull(onHand === undefined ? product.inventory_on_hand : onHand),
    onOrder: onOrder || 0,
    need: demand || 0,
    lowAt: limits.length ? Math.max(...limits) : null,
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
  const useLimits = new Map(limits.products.map((row) => [String(row.productId), row.suggestedThreshold]));
  return new Map(products.map((product) => {
    const id = String(product.id);
    const { demand, onHand, onOrder } = upcoming.get(id) || {};
    return [id, outlookEntry({ product, packSize: packSizes[product.id] || null, everyday: everyday.has(id), demand, onHand, onOrder, useLimit: useLimits.get(id) })];
  }));
}

/**
 * Changes when a correction, a loss, a transfer, a receipt or an order is recorded. A finished visit's use does not count:
 * the snapshot already holds its demand. The counts are there because a slow write can commit behind a newer time.
 */
async function stockChangeMark(knex = db) {
  const latest = (table, column) => knex(table).first(knex.raw('count(*) as n'), knex.raw(`max(${column})::text as at`));
  const rows = await Promise.all([
    latest('product_inventory_movements', 'created_at').whereNot('movement_type', 'usage'),
    latest('product_restock_requests', 'updated_at'),
    latest('vendor_orders', 'updated_at'),
  ]);
  return rows.map((row) => `${row.n}@${row.at}`).join('|');
}

let held = { outlook: null, startedAt: 0, running: false, mark: null };

/**
 * The last snapshot, without waiting for a rebuild (null until the first one lands; the schedule asks again every minute).
 * One that is an hour old, or older than the last stock change, is rebuilt in the background. A failed rebuild keeps the
 * last snapshot and is tried again at the next change or hour. The mark is read before the build, so a change made during
 * it starts another.
 */
async function currentStockOutlook({ build = buildStockOutlook, readMark = stockChangeMark, nowMs = Date.now() } = {}) {
  const mark = await readMark().catch((err) => {
    logger.warn(`[stock-outlook] change check failed: ${err.message}`);
    return held.mark;
  });
  if (!held.running && (mark !== held.mark || nowMs - held.startedAt >= MAX_AGE_MS)) {
    held = { ...held, running: true, startedAt: nowMs, mark };
    Promise.resolve().then(() => build())
      .then((outlook) => { held.outlook = outlook; })
      .catch((err) => logger.warn(`[stock-outlook] not refreshed: ${err.message}`))
      .finally(() => { held.running = false; });
  }
  return held.outlook;
}

module.exports = { LOOKAHEAD_DAYS, containerLevel, outlookEntry, lowReason, buildStockOutlook, stockChangeMark, currentStockOutlook };
