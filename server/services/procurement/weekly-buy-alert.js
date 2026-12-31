/**
 * procurement/weekly-buy-alert.js — the Monday buy list and its daily recheck,
 * as one admin alert (owner 2026-11-27, see weekly-buy-list.js). No gate: it writes
 * admin notifications only and orders, texts and charges nothing.
 *
 * ONE alert for everything to buy (owner 2026-12-22: "one combined alert"): a part for each technician (and for
 * unassigned visits) with something to buy or a warning, then what else is low, then the products that cannot be
 * judged (low-stock-list.js). Those last ones never raise it by themselves. dedupeKey `weekly-buy:all:<weekStart>`.
 *   - Monday 7:00 AM ET (runWeeklyBuyList): the whole Monday-Saturday week.
 *   - Tuesday-Saturday 7:00 AM ET (the same call, counted from today). A
 *     list that gained a product to buy, or more packs than the alert
 *     last stated, updates that week's alert and rings it again once. A list that
 *     only shrank or changed words updates the row quietly. An identical list does
 *     nothing. A list with nothing left to buy and no warning closes the alert.
 *   - Every run closes the alerts of earlier weeks (owner 2026-11-26: a repeat
 *     check must not ring forever).
 * A person's Done on a still-standing list stays done unless the list grows.
 */
const { createHash } = require('crypto');
const { composeAdminAlert, breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { buildWeeklyBuyList, totalsOf } = require('./weekly-buy-list');
const { buildLowStock } = require('./low-stock-list');
const { addSaleWaits, saleToWatch, waitText, watchText } = require('./sale-days');

const CATEGORY = 'system';
const KEY_PREFIX = 'weekly-buy:';
const LINK = '/admin/schedule?cart=1'; // opens the cart over the schedule
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const MISSING_SHOWN = 12;

const keyFor = (weekStart) => `${KEY_PREFIX}all:${weekStart}`;
const monthDay = (ymd) => { const [, m, d] = ymd.split('-').map(Number); return `${MONTHS[m - 1]} ${d}`; };
// Display only: amounts keep full precision everywhere else. Small amounts (a tank mix in gallons) show 4 places.
const num = (n) => String(Number(Number(n).toFixed(Number(n) < 1 ? 4 : 2)));
const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const plural = (n, one, many) => (n === 1 ? one : many);
const hasContent = (group) => group.items.length > 0 || group.warnings.length > 0;
const inWords = (item) => ({ ...item, unit: String(item.unit || '').replace(/_/g, ' ') });
const moveText = ({ move, unit, shortQty }) => {
  if (!move) return '';
  if (move.untilOrder) return `, ${move.from} has ${num(move.spare)} ${unit} to spare until it comes`;
  if (move.quantity < shortQty) return `, ${move.from} has ${num(move.spare)} ${unit} to spare, which leaves ${num(shortQty - move.quantity)} ${unit} short`;
  return `, or move ${num(move.quantity)} ${unit} from ${move.from}, who has ${num(move.spare)} to spare`;
};
// What there is for one list: `noTruck` is stock no truck was named for, "already ordered" is bought and not yet received.
const stockText = (item) => [
  `need ${num(item.needQty)} ${item.unit}`, `${item.truck ? 'on the truck' : 'on hand'} ${num(item.onHand)} ${item.unit}`,
  item.noTruck > 0 && `on no truck ${num(item.noTruck)} ${item.unit}`, item.onOrder > 0 && `already ordered ${num(item.onOrder)} ${item.unit}`,
].filter(Boolean).join(', ');
const coveredLine = (item) => `${item.name}: nothing to buy (${stockText(item)})`;

function dealSuffix(deal) {
  if (!deal) return '';
  const ends = deal.endsAt ? `, ends ${deal.endsAt}` : '';
  if (deal.kind === 'deal_email') {
    const src = deal.vendorName || 'vendor email';
    return ` — Deal: ${src}${deal.subject ? ` (${deal.subject})` : ''}${ends}`;
  }
  const unitSuffix = deal.plusShipping ? ' + shipping/hazmat' : ' delivered';
  const price = deal.deliveredPerUnit != null && deal.unit ? ` $${deal.deliveredPerUnit}/${deal.unit}${unitSuffix}` : ' active promo';
  return ` — Deal:${deal.vendorName ? ` ${deal.vendorName}` : ''}${price}${ends}`;
}

// Every number says its unit and where it comes from: need and on hand in the stock unit, "already ordered" (bought,
// not yet received), packs in the pack label, and the vendor the pack and price are from.
function itemLine(item) {
  const stock = item.why || stockText(item);
  const from = item.vendorName ? ` from ${item.vendorName}` : '';
  const deal = moveText(item) + (dealSuffix(item.activeDeal) || (item.waitFor ? ` — ${waitText(item.waitFor)}` : ''));
  if (item.packs === 0) return `HOLD ${item.name}: short ${num(item.shortQty)} ${item.unit} (${stock}); N/P fertilizer blackout, not bought${deal}`;
  const branch = item.otherBranch ? ', price not from the store\'s branch' : '';
  if (item.packs == null) return `${item.name}: buy about ${num(item.shortQty)} ${item.unit}, no pack or price on file${from}${branch} (${stock})${deal}`;
  const spare = item.reasons.includes('spare_floor') ? ', includes one extra pack so one pack of it is left after the week' : '';
  return `${item.packs} x ${item.packLabel || 'pack'} ${item.name}${from}${item.plusShipping ? ', plus shipping' : ''}${branch} (${stock}${spare})${deal}`;
}

// Every part with something to say, each with its heading: the technicians, the visits with none, what else is low.
function partsOf(list) {
  const named = [
    ...list.technicians.map((group) => ({ ...group, heading: `For ${group.technicianName}` })),
    { ...list.unassigned, heading: 'For visits with no technician' },
    ...(list.lowStock ? [{ ...list.lowStock, heading: 'Also low', low: true }] : []),
  ];
  return named.filter((part) => hasContent(part) || part.covered?.length);
}

// One product on two technicians' lists is one product to buy: its packs add up when they are the same pack.
function sumItems(items) {
  const byId = new Map();
  for (const item of items) {
    const was = byId.get(String(item.productId));
    const samePack = was && was.packs != null && item.packs != null && was.packLabel === item.packLabel;
    byId.set(String(item.productId), was ? {
      ...was, packs: samePack ? was.packs + item.packs : null, packLabel: samePack ? was.packLabel : null, shortQty: was.shortQty + item.shortQty,
    } : item);
  }
  return [...byId.values()];
}

// The whole list as one: what the alert's sentence counts and what the next recheck compares with.
function wholeOf(list) {
  const parts = partsOf(list);
  const stores = [...new Set(parts.filter((part) => !part.low && hasContent(part)).map((part) => part.supplyStore))];
  return {
    ...totalsOf(parts.flatMap((part) => part.items)),
    parts, items: sumItems(parts.flatMap((part) => part.items)), warnings: parts.flatMap((part) => part.warnings),
    supplyStore: stores.length === 1 ? stores[0] : null, missing: list.missing || [],
  };
}

function missingLines(missing) {
  if (!missing.length) return [];
  const more = missing.length - MISSING_SHOWN;
  return ['', 'Missing details, so these can run low without a warning (fix in Inventory):',
    ...missing.slice(0, MISSING_SHOWN).map((m) => `- ${m.name}: no ${m.lacks.join(', no ')}`), ...(more > 0 ? [`and ${more} more`] : [])];
}

// A sale about a week off or on now, said once, when there is something to buy.
function saleLines(whole, list) {
  const toBuy = buyLines(whole);
  const sale = toBuy.length && list.saleDay ? saleToWatch(new Date(list.saleDay), toBuy.map((item) => item.vendorName)) : null;
  return sale ? ['', watchText(sale)] : [];
}

function detailFor(whole, list) {
  return [
    `Week: ${monthDay(list.weekStart)} to ${monthDay(list.weekEnd)}${list.fromDate > list.weekStart ? `, counted from ${monthDay(list.fromDate)}` : ''}`,
    ...whole.parts.flatMap((part) => ['', part.heading, ...partLines(part)]),
    ...saleLines(whole, list),
    ...missingLines(whole.missing),
  ].join('\n');
}

function partLines(group) {
  const lines = [
    ...(group.low ? [] : [`Preferred store: ${group.supplyStore || 'not set'} (each line names the vendor its pack and price come from)`]),
    ...group.items.map(inWords).map(itemLine),
    ...(group.covered || []).map(inWords).map(coveredLine),
  ];
  if (group.estTotalCents != null || group.unpricedLines) lines.push(`Estimated total: ${totalText(group)}`);
  // List-wide warnings are already on every group they affect (weekly-buy-list.js warnGroups).
  if (group.notes.length) lines.push('Notes:', ...group.notes.map((n) => `- ${n}`));
  if (group.warnings.length) lines.push('Check:', ...group.warnings.map((w) => `- ${w}`));
  return lines;
}

// A lines-to-buy count that leaves out the fertilizer-blackout holds: a held line is not bought.
const buyLines = (group) => group.items.filter((i) => i.packs !== 0);
const heldLines = (group) => group.items.filter((i) => i.packs === 0);

// The total, and what it leaves out: lines to buy with no price make the estimate partial.
function costParts(group) {
  const open = group.unpricedLines;
  return {
    total: group.estTotalCents == null ? null : `${money(group.estTotalCents)}${group.shippingLines ? ' plus shipping' : ''}`,
    gap: open ? `${open} ${plural(open, 'line has', 'lines have')} no price, so the total leaves ${plural(open, 'it', 'them')} out` : null,
  };
}
const totalText = (group) => { const { total, gap } = costParts(group); return [total, gap].filter(Boolean).join('; '); };

// One sentence, 110 characters at most: what to buy, where and about what cost; or, with nothing to buy, what to check.
function whyFor(group) {
  const n = buyLines(group).length;
  const held = heldLines(group).length;
  const w = group.warnings.length;
  const store = group.supplyStore && !breaksAlertRules(group.supplyStore) ? group.supplyStore : null;
  const parts = [];
  const { total, gap } = costParts(group);
  if (n) parts.push([`${n} ${plural(n, 'product', 'products')} to buy${store ? `, preferred store ${store}` : ''}`, total && `about ${total}`, gap && `${group.unpricedLines} unpriced`].filter(Boolean).join(', '));
  if (held) parts.push(`${held} held for the fertilizer blackout`);
  if (w) parts.push(`${w} ${plural(w, 'warning', 'warnings')} to check`);
  const m = group.missing?.length;
  if (m) parts.push(`${m} missing details`);
  const cut = cutAtWord(parts.join('; '), MAX_WHY_CHARS - 1);
  return cut.endsWith('…') ? cut : `${cut}.`;
}

function specFor(group, list) {
  const key = keyFor(list.weekStart);
  const action = `${buyLines(group).length ? 'buy' : 'check'} supplies, week of ${monthDay(list.weekStart)}`;
  return {
    key,
    spec: { area: 'Inventory', action, why: whyFor(group), severity: 'needs-you', link: LINK, subject: { type: 'check', id: key }, doneWhen: 'supplies_bought', who: 'person' },
  };
}

// What the alert states per product, for the next recheck to compare with.
const stated = (group) => group.items.map((i) => ({ productId: i.productId, packs: i.packs, packLabel: i.packLabel, shortQty: i.shortQty }));

// Everything the alert says, so a corrected store, pack label, price or note refreshes its text quietly. The
// "counted from" day moves every day and is left out; growth (below) is the only reason to ring again.
const signatureOf = (group, list) => JSON.stringify([
  stated(group), specFor(group, list).spec, detailFor(group, { ...list, fromDate: list.weekStart }),
]);

// True when the list has a product to buy that the alert did not state, or more of one. Packs are compared with
// packs only when both sides are whole packs of the same size; otherwise the short amount in stock units decides,
// so a pack that became known or unknown with the same demand neither rings nor hides real growth.
function growth(group, priorItems) {
  // A held line was never stated as a purchase: when it becomes one, that is a new product to buy.
  const before = new Map((priorItems || []).filter((i) => i.packs !== 0).map((i) => [String(i.productId), i]));
  return stated({ items: buyLines(group) }).some((now) => {
    const was = before.get(String(now.productId));
    if (!was) return true;
    const samePacks = now.packs != null && was.packs != null && (now.packLabel ?? null) === (was.packLabel ?? null);
    return samePacks ? now.packs > was.packs : now.shortQty > was.shortQty + 1e-9;
  });
}

// The standing row for a key, newest first, with what it last stated.
function defaultIo(knex) {
  const episodes = require('../admin-alert-episodes');
  return {
    openKeys: (prefix) => episodes.openAdminAlertKeys(knex, prefix),
    close: (keys, reason, resolution) => episodes.closeAdminAlertKeys(knex, keys, reason, { resolution }),
    async standing(key) {
      const row = await knex('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [key])
        .orderBy('created_at', 'desc').first('done_at', 'metadata');
      if (!row) return null;
      const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
      return { open: row.done_at == null, cleared: meta.autoCleared === true, weeklyBuy: meta.weeklyBuy || null };
    },
  };
}

async function raiseList({ group, list, io, notify }) {
  const { key, spec } = specFor(group, list);
  const standing = await io.standing(key);
  // A row this module closed itself (nothing was short) states nothing: a comeback is growth.
  const known = standing && !standing.cleared ? standing : null;
  const prior = known?.weeklyBuy || null;
  const signature = signatureOf(group, list);
  const grew = growth(group, prior?.items);
  if (known && !grew && (!known.open || prior?.signature === signature)) return 'unchanged';
  const composed = composeAdminAlert(spec);
  const row = await notify(CATEGORY, composed.headline, composed.why, {
    bell: true,
    dedupeKey: key,
    // The writer compares the display text only; a change the text does not show (a shortage growing inside the rounding, a
    // product swapped for another with the same name) is in the signature, so the signature's hash is the version.
    dedupeVersion: createHash('sha256').update(signature).digest('hex').slice(0, 24),
    refreshOnDedupe: true,
    ringOnRefresh: () => grew,
    detail: detailFor(group, list),
    link: composed.link,
    metadata: { ...composed.metadata, weeklyBuy: { weekStart: list.weekStart, signature, items: stated(group) } },
  });
  if (!row) throw new Error(`weekly buy list alert not persisted (${key})`);
  return known ? (grew ? 'rang_again' : 'refreshed') : 'raised';
}

/**
 * Raise, refresh or close the week's alert so it matches `list`.
 * Returns the count per outcome; throws after the pass when the alert did not land.
 */
async function syncWeeklyBuyAlerts({ list, io, notify }) {
  const result = { raised: 0, rang_again: 0, refreshed: 0, unchanged: 0, closed: 0 };
  const key = keyFor(list.weekStart);
  const group = wholeOf(list);
  const live = group.parts.length > 0;
  let failed = null;
  if (live) {
    try {
      result[await raiseList({ group, list, io, notify })] += 1;
    } catch (err) {
      failed = `${key}: ${err.message}`;
    }
  }
  const standing = await io.openKeys(KEY_PREFIX);
  const over = standing.filter((k) => !k.endsWith(`:${list.weekStart}`));
  const spent = standing.filter((k) => k.endsWith(`:${list.weekStart}`) && !(live && k === key));
  if (over.length) result.closed += Number(await io.close(over, 'week_over', 'Cleared: that week is over')) || 0;
  // This week's old alerts stay up until the one that replaces them has landed.
  if (spent.length && !failed) result.closed += Number(await io.close(spent, 'count_zero', live ? 'Cleared: now part of the one buy list' : 'Cleared: nothing is short for this week now')) || 0;
  if (failed) throw Object.assign(new Error(`Weekly buy list: ${failed}`), { result });
  return result;
}

// The alert writer on the SAME connection pool (or transaction) the run reads and closes through, never the global
// one: raiseAdminAlertWithReopen takes the connection as `trx`, so one transaction per alert on this knex, or the
// caller's own transaction when it holds one (its errors then belong to the caller). The supply snapshot of
// buildWeeklyBuyList is closed before any alert is written; it is never the write connection.
function raiseOn(knex) {
  const episodes = require('../admin-alert-episodes');
  const raise = (trx, category, title, body, opts) => episodes.raiseAdminAlertWithReopen(category, title, body, { ...opts, trx });
  return (category, title, body, opts) => (knex.isTransaction
    ? raise(knex, category, title, body, opts)
    : knex.transaction((trx) => raise(trx, category, title, body, opts)));
}

// The week's list with what else is low and what cannot be judged.
async function buildBuyList({ knex, now }) {
  const list = await buildWeeklyBuyList({ knex, now });
  const low = await buildLowStock({ knex, now, list });
  await addSaleWaits(low.candidates, { knex, now });
  return { ...list, ...low, saleDay: now.toISOString() };
}

/**
 * Monday-Saturday 7:00 AM ET. buildWeeklyBuyList counts from today (never before
 * Monday), so Monday is the whole week and a later day is the recheck: the sync
 * rings only on growth, so the same call serves both.
 */
async function runWeeklyBuyList({ knex = require('../../models/db'), now = new Date(), notify, io, list } = {}) {
  const built = list || await buildBuyList({ knex, now });
  const sink = notify || raiseOn(knex);
  return { weekStart: built.weekStart, ...(await syncWeeklyBuyAlerts({ list: built, io: io || defaultIo(knex), notify: sink })) };
}

module.exports = { buildBuyList, runWeeklyBuyList, wholeOf, specFor, detailFor, whyFor, growth, raiseOn };
