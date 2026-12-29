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
const { etDateString, etParts, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { plural, groupOf } = require('./morning-ops-audit-list-checks');

const PRODUCTS = 10;
const USED_DAYS = 28;
const GAP_DAYS = 7;
// A count this close to the stock number is a good count: a jug read by eye is not exact.
const GAP_SHARE = 0.1;
const COUNT_LINK = '/admin/inventory?tab=products';

function weekStart(nowDate) {
  const sinceMonday = (etParts(nowDate).dayOfWeek + 6) % 7;
  return parseETDateTime(`${etDateString(addETDays(nowDate, -sinceMonday))}T00:00`);
}

// Ranked on the weeks before Monday, so the list stays the same all week and only gets shorter.
async function mostUsed(conn, monday) {
  const { rows } = await conn.raw(`
    SELECT p.id, p.name, COUNT(DISTINCT COALESCE(m.scheduled_service_id, m.service_record_id, m.id))::int AS visits
    FROM product_inventory_movements m JOIN products_catalog p ON p.id = m.product_id
    WHERE m.movement_type = 'usage' AND m.created_at >= ? AND m.created_at < ?
      AND p.active = true AND COALESCE(p.category, '') <> 'supplies'
    GROUP BY p.id, p.name ORDER BY visits DESC, p.name LIMIT ${PRODUCTS}`, [addETDays(monday, -USED_DAYS), monday]);
  return rows;
}

async function countsSince(conn, since) {
  const { rows } = await conn.raw(`
    SELECT m.id, m.product_id, m.movement_type, m.metadata, m.created_at, m.unit, m.stock_before, m.stock_after, p.name
    FROM product_inventory_movements m JOIN products_catalog p ON p.id = m.product_id
    WHERE m.movement_type = 'correction' AND m.created_at >= ? ORDER BY m.created_at, m.id`, [since]);
  return rows.filter((row) => isCountCorrection(row) && countTime(row) >= since);
}

const amount = (value) => String(Number(value.toFixed(2)));

// A count typed wrong and typed again is one count: the changes add up to how far off the stock number was.
function gapsOf(counts) {
  const byProduct = new Map();
  for (const row of counts) {
    if (row.stock_before == null || row.stock_after == null) continue;
    const entry = byProduct.get(row.product_id) || { ids: [], name: row.name, off: 0 };
    entry.ids.push(row.id);
    entry.off += Number(row.stock_after) - Number(row.stock_before);
    entry.shelf = Number(row.stock_after);
    entry.unit = row.unit;
    byProduct.set(row.product_id, entry);
  }
  return [...byProduct.values()].map((entry) => ({ ...entry, stock: entry.shelf - entry.off }));
}
const isFarOff = ({ off, shelf, stock }) => Math.abs(off) > GAP_SHARE * Math.max(Math.abs(shelf), Math.abs(stock));

const itemOf = (name, ids, title, detail) => ({
  ...groupOf(name, ids), bucket: 'adam', title, detail, dollarImpact: 0, urgent48h: false, link: COUNT_LINK,
});

function countItem(products, monday) {
  const week = etDateString(monday);
  return itemOf('shelf-count', products.map((product) => `${week}-${product.id}`),
    `Weekly shelf count: ${plural(products.length, 'product')} to count`,
    `${products.map((product) => `${product.name} (${plural(product.visits, 'visit')})`).join(', ')}. `
      + `The most used in the ${USED_DAYS} days before Monday. Tell Ask Waves what is on the shelf ("Talak, 2 jugs. Merit, 40 ounces"), even when the number is already right`);
}

function gapItem(gaps, countedProducts) {
  const close = countedProducts - gaps.length;
  return itemOf('shelf-count-gap', gaps.flatMap((gap) => gap.ids),
    `The shelf did not match stock for ${plural(gaps.length, 'counted product')}`,
    `${gaps.map((gap) => `${gap.name}: stock said ${amount(gap.stock)} ${gap.unit}, the shelf had ${amount(gap.shelf)}`).join('. ')}. `
      + `${close ? `${plural(close, 'other counted product')} matched within ${GAP_SHARE * 100}%. ` : ''}The count already corrected the number`);
}

async function checkShelfCount(conn, nowDate) {
  const monday = weekStart(nowDate);
  const gapSince = addETDays(nowDate, -GAP_DAYS);
  const products = await mostUsed(conn, monday);
  const counts = await countsSince(conn, monday < gapSince ? monday : gapSince);
  const countedThisWeek = new Set(counts.filter((row) => countTime(row) >= monday).map((row) => row.product_id));
  const toCount = products.filter((product) => !countedThisWeek.has(product.id));
  const counted = gapsOf(counts.filter((row) => countTime(row) >= gapSince));
  const gaps = counted.filter(isFarOff);
  logger.info(`[shelf-count] ${JSON.stringify({ to_count: toCount.length, counted: counted.length, far_off: gaps.length })}`);
  return { items: [...(toCount.length ? [countItem(toCount, monday)] : []), ...(gaps.length ? [gapItem(gaps, counted.length)] : [])] };
}

module.exports = { checkShelfCount };
