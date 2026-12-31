'use strict';

/**
 * The weekly shelf count, in the 5:30 AM email (owner 2026-12-29, "build both the gaps"). Read-only, $0, no AI.
 *   - From each Monday: the products used on the most visits, listed until each one is counted that week.
 *   - After a count: how far the stock number was from the shelf. That is the only proof that stock comes off correctly.
 * A person counts: read off to Ask Waves (save_shelf_counts), or typed on the Inventory page. A count that matches the stock
 * number is saved too, as proof that it was counted. Nothing here changes stock.
 */
const logger = require('./logger');
const { isCountCorrection, countTime } = require('./inventory-count-guard');
const { allCountedAt, splitTrucks } = require('./truck-split');
const { etDateString, etParts, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { plural, groupOf } = require('./morning-ops-audit-list-checks');

const PRODUCTS = 10;
const USED_DAYS = 28;
const GAP_DAYS = 7;
// A count this close to the stock number is a good count: a jug read by eye is not exact.
const GAP_SHARE = 0.1;
const RECOUNT_MS = 60 * 60 * 1000;
const COUNT_LINK = '/admin/inventory?tab=products';

function weekStart(nowDate) {
  const sinceMonday = (etParts(nowDate).dayOfWeek + 6) % 7;
  return parseETDateTime(`${etDateString(addETDays(nowDate, -sinceMonday))}T00:00`);
}

// Ranked on the weeks before Monday, so the list stays the same all week and only gets shorter. What a visit's report says
// was used counts too: a product that never had a stock number has no stock movement, and needs its first count the most.
async function mostUsed(conn, monday) {
  const from = addETDays(monday, -USED_DAYS);
  const { rows } = await conn.raw(`
    SELECT p.id, p.name, COUNT(DISTINCT used.visit)::int AS visits
    FROM (
      SELECT m.product_id, COALESCE(m.scheduled_service_id, sr.scheduled_service_id, m.service_record_id, m.id) AS visit
      FROM product_inventory_movements m LEFT JOIN service_records sr ON sr.id = m.service_record_id
      WHERE m.movement_type = 'usage' AND m.created_at >= ? AND m.created_at < ?
        AND ${require('./inventory-operations').notUndoneSql('m')}
      UNION
      SELECT sp.product_id, COALESCE(sr.scheduled_service_id, sr.id)
      FROM service_products sp JOIN service_records sr ON sr.id = sp.service_record_id
      WHERE sr.status = 'completed' AND sr.service_date >= ? AND sr.service_date < ?
    ) used JOIN products_catalog p ON p.id = used.product_id
    WHERE p.active = true AND COALESCE(p.category, '') <> 'supplies'
    GROUP BY p.id, p.name ORDER BY visits DESC, p.name LIMIT ${PRODUCTS}`,
  [from, monday, etDateString(from), etDateString(monday)]);
  return rows;
}

async function countsSince(conn, since) {
  const { rows } = await conn.raw(`
    SELECT m.id, m.product_id, m.movement_type, m.metadata, m.created_at, m.unit, m.stock_before, m.stock_after, p.name,
      m.stock_before = 0 AND NOT EXISTS (SELECT 1 FROM product_inventory_movements e
        WHERE e.product_id = m.product_id AND e.stock_after IS NOT NULL AND (e.created_at, e.id) < (m.created_at, m.id)) AS opening
    FROM product_inventory_movements m JOIN products_catalog p ON p.id = m.product_id
    WHERE m.movement_type = 'correction' AND m.created_at >= ? ORDER BY m.created_at, m.id`, [since]);
  return rows.filter((row) => isCountCorrection(row) && countTime(row) >= since);
}

const amount = (value) => String(Number(value.toFixed(2)));

// A count typed wrong and typed again within the hour, with no use or delivery between, is one count. Any other count is
// judged on its own stock number. The first number a product ever got had no stock number to be off from.
function gapsOf(counts) {
  const gaps = [];
  const latest = new Map();
  for (const row of counts) {
    if (row.opening || row.stock_before == null || row.stock_after == null) continue;
    const [stock, shelf, at] = [Number(row.stock_before), Number(row.stock_after), row.created_at.getTime()];
    const last = latest.get(row.product_id);
    if (last && last.shelf === stock && at - last.at <= RECOUNT_MS) {
      last.ids.push(row.id);
      Object.assign(last, { shelf, at });
    } else {
      const gap = { ids: [row.id], name: row.name, unit: row.unit, stock, shelf, at };
      latest.set(row.product_id, gap);
      gaps.push(gap);
    }
  }
  return gaps;
}
const isFarOff = ({ shelf, stock }) => Math.abs(shelf - stock) > GAP_SHARE * Math.abs(stock);

const itemOf = (name, ids, title, detail) => ({
  ...groupOf(name, ids), bucket: 'adam', title, detail, dollarImpact: 0, urgent48h: false, link: COUNT_LINK,
});

// Always open: it is asked for every morning until it is counted, not only the first time.
function countItem(products, monday, trucks) {
  const week = etDateString(monday);
  return { alwaysOpen: true, ...itemOf('shelf-count', products.map((product) => `${week}-${product.id}`),
    `Weekly shelf count: ${plural(products.length, 'product')} to count`,
    `${products.map((product) => `${product.name} (${plural(product.visits, 'visit')})`).join(', ')}. `
      + `The most used in the ${USED_DAYS} days before Monday. ${trucks ? 'Count each truck in Inventory'
        : 'Tell Ask Waves what is on the shelf ("Talak, 2 jugs. Merit, 40 ounces")'}, even when the number is already right`) };
}

function gapItem(gaps, counted) {
  const close = counted - gaps.length;
  return itemOf('shelf-count-gap', gaps.flatMap((gap) => gap.ids),
    `The shelf did not match stock for ${plural(gaps.length, 'shelf count')}`,
    `${gaps.map((gap) => `${gap.name}: stock said ${amount(gap.stock)} ${gap.unit}, the shelf had ${amount(gap.shelf)}`).join('. ')}. `
      + `${close ? `${plural(close, 'other count')} matched within ${GAP_SHARE * 100}%. ` : ''}The count already corrected the number`);
}

async function checkShelfCount(conn, nowDate) {
  const monday = weekStart(nowDate);
  const gapSince = addETDays(nowDate, -GAP_DAYS);
  const products = await mostUsed(conn, monday);
  const counts = await countsSince(conn, monday < gapSince ? monday : gapSince);
  // With two trucks, once every truck is counted.
  const countedAt = new Map(await Promise.all(products.map(async ({ id }) => [id, await allCountedAt(id, conn)])));
  const toCount = products.filter(({ id }) => !(countedAt.get(id) >= monday));
  const counted = gapsOf(counts.filter((row) => countTime(row) >= gapSince));
  const gaps = counted.filter(isFarOff);
  logger.info(`[shelf-count] ${JSON.stringify({ to_count: toCount.length, counted: counted.length, far_off: gaps.length })}`);
  return { items: [...(toCount.length ? [countItem(toCount, monday, await splitTrucks(conn))] : []), ...(gaps.length ? [gapItem(gaps, counted.length)] : [])] };
}

module.exports = { checkShelfCount };
