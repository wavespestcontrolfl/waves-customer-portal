// Every saved price, every day (owner 2026-12-30: "this agent should be looking at all prices on a daily basis to make sure
// they're correct", and "You could change it if it's different"). The scheduled morning price check reads the page behind each
// saved price again (savedSpecs, on top of what it scans already) and SiteOne's prices from our signed-in reads, then
// checkSavedPrices compares them with Inventory:
//   - the same item, size and selling unit at another price: the saved price is corrected (GATE_PRICE_CORRECTIONS), by the
//     writer the Edit price form uses, with history source `price_check`;
//   - a change over 25%, a product that sets customer quotes, sold out, or not surely the same thing: only listed, on one
//     standing Inventory bell, for the owner.
// It never adds a price, changes stock, buys, or writes to a store. A store that blocks us is counted as not checked.
const dbModule = require('../../models/db');
const logger = require('../logger');
const { addETDays, etCalendarDaysUntil, etDateString } = require('../../utils/datetime-et');
const { priceCorrectionsLive } = require('../../config/feature-gates');
const { eligibleVendorPricing } = require('../vendor-pricing-eligibility');
const { quantityToOz, priceCosts, lockVendorPrice, saveVendorPrice } = require('../vendor-price-write');
const { convertToOz } = require('../product-costing');
const { raiseAdminAlertWithReopen, closeAdminAlertKeys } = require('../admin-alert-episodes');
const { composeAdminAlert } = require('../admin-alert-compose');
const { packAmount } = require('./extract');
const { isUnavailable } = require('./compare');
const { asinFromUrl } = require('./adapters/amazon-business');
const { readAtSql, ouncesIn, isOneContainer } = require('./invoice-check');
const { nameAnd } = require('./quote-alert');

const SOURCE = 'price_check';
const STATE_KEY = 'price_scan.saved_prices';
const DEDUPE_KEY = 'saved-prices-to-check';
const DONE_WHEN = 'saved_prices_agree';
const MAX_MOVE = 0.25;
const MAX_PAGES = 200; // a run; more than that take turns by day
const PAUSE_MS = 2000; // between two pages
const FIRST_DAY = new Date('2026-01-05T17:00:00Z');

const cents = (n) => Math.round(Number(n) * 100);
const money = (n) => `$${Number(n).toFixed(2)}`;
const numberOrNull = (value) => (value == null || value === '' ? null : Number(value));
const savedPriceOf = (row) => Number(row.price_amount ?? row.price);
const PRICED_BY = ['price', 'price_amount', 'quantity', 'vendor_sku', 'vendor_product_url', 'price_type', 'shipping_cost', 'tax_rate'];
const versionOf = (row) => JSON.stringify([...PRICED_BY, 'price_read_at'].map((column) => String(row[column])));
const isSiteOne = (row) => row.vendor_name.toLowerCase() === 'siteone';

// ---- what is saved ----------------------------------------------------------

const loadSaved = (conn, now) => eligibleVendorPricing(conn('vendor_pricing'), now)
  .join('vendors', 'vendors.id', 'vendor_pricing.vendor_id')
  .join('products_catalog as pc', 'pc.id', 'vendor_pricing.product_id')
  .leftJoin('price_snapshots', 'price_snapshots.id', 'vendor_pricing.latest_snapshot_id')
  .whereRaw('vendors.active IS NOT FALSE').whereRaw('pc.active IS NOT FALSE')
  .orderBy(['pc.name', 'vendor_pricing.id'])
  .select('vendor_pricing.*', 'vendors.name as vendor_name', 'pc.name as product_name', 'pc.epa_reg_number', 'pc.container_size', 'pc.unit_size_oz',
    conn.raw(`${readAtSql('vendor_pricing')} as price_read_at`));

// The pack a saved price buys: its own, or the catalog's when the row has only a placeholder. Null when neither can be read.
const PLACEHOLDER_RE = /^(?:each(?: \(1\))?|ea|1)?$/i;
function packOf(row) {
  const own = String(row.quantity || '').trim();
  const sizes = PLACEHOLDER_RE.test(own) ? [row.container_size, row.unit_size_oz && `${Number(row.unit_size_oz)} oz`] : [own];
  return sizes.find((size) => /[a-z]/i.test(size || '') && packAmount(size)) || null;
}

// ---- reading the pages again ------------------------------------------------

function specOf(row, { vendor, pauseMs }) {
  return {
    pauseMs,
    product: {
      product_id: row.product_id, name: row.product_name, productName: row.product_name, vendorProductName: row.product_name,
      epaReg: row.epa_reg_number || null, quantity: packOf(row), baseline: null, savedRowId: row.id, savedAs: versionOf(row),
    },
    vendors: [{ vendor_id: vendor.id, name: vendor.name, website: vendor.website || null, url: row.vendor_product_url }],
  };
}

// One page of each store in turn, so no store is asked twice in a row while another waits.
function inTurns(rows) {
  const turnOf = new Map();
  return rows.map((row) => {
    const turn = turnOf.get(row.vendor_id) || 0;
    turnOf.set(row.vendor_id, turn + 1);
    return { row, turn };
  }).sort((a, b) => a.turn - b.turn).map(({ row }) => row);
}

/** What the scan reads on top of its own list: the page of every saved price at a store it can read. Never throws. */
async function savedSpecs(conn, vendors, { now = new Date(), isOnHost }) {
  try {
    const byId = new Map(vendors.map((vendor) => [vendor.id, vendor]));
    const rows = (await loadSaved(conn, now)).filter((row) => !isSiteOne(row) && isOnHost(row.vendor_product_url, byId.get(row.vendor_id)?.website));
    const start = rows.length > MAX_PAGES ? (etCalendarDaysUntil(etDateString(now), FIRST_DAY) * MAX_PAGES) % rows.length : 0;
    const today = [...rows.slice(start), ...rows.slice(0, start)].slice(0, MAX_PAGES);
    return inTurns(today).map((row) => specOf(row, { vendor: byId.get(row.vendor_id), pauseMs: PAUSE_MS }));
  } catch (err) {
    logger.error(`[price-scan] the saved prices could not be picked: ${err.message}`);
    return [];
  }
}

// ---- what was read ----------------------------------------------------------
// An answer is null (not checked), or { price, readAt, url, problem } where a problem is why it is not surely our item, or
// { gone } when it cannot be bought there now.

const REASONS = {
  quotes: 'It sets customer quotes', big: 'The change is over 25%', off: 'Automatic corrections are off',
  item: 'The page may show another item or size', unit: 'The selling unit may differ', twoPrices: 'The page shows two prices for this size',
  seller: 'Another seller has it', agreed: 'The saved price was agreed or is an account price', size: 'The saved size is not clear', delivery: 'The saved price includes a delivery cost we cannot split off',
};
const AGREED = new Set(['contract', 'quote', 'promo']);

const pageOf = (url) => {
  try { const { hostname, pathname } = new URL(url); return `${hostname.replace(/^www\./, '')}${pathname.replace(/\/+$/, '')}`.toLowerCase(); } catch { return null; }
};
const isSamePage = (a, b) => (asinFromUrl(a) ? asinFromUrl(a) === asinFromUrl(b) : pageOf(a) != null && pageOf(a) === pageOf(b));

function isSamePack(row, quantity) {
  const [ours, theirs] = [packAmount(packOf(row)), packAmount(quantity)];
  if (!ours || !theirs || ours.per !== theirs.per) return false;
  return ours.per === 'each' ? ours.amount === theirs.amount : require('./find-prices').isSameSize(ours.amount, theirs.amount);
}

function storeProblem(row, found) {
  if (!isSamePage(row.vendor_product_url, found.source_url) || !isSamePack(row, found.quantity)) return 'item';
  if (found.competing_same_size) return 'twoPrices';
  if (require('./find-prices').otherSeller({ kept: { seller: found.seller_name }, vendor_name: row.vendor_name })) return 'seller';
  return AGREED.has(row.price_type) || (row.price_type === 'account' && found.price_type !== 'account') ? 'agreed' : null;
}

function storeAnswer(row, { product, scan } = {}, now) {
  if (product && product.savedAs !== versionOf(row)) return {}; // saved again while the pages were read: that price is newer
  const [found] = scan?.verified || [];
  if (found) return isUnavailable(found) ? { gone: 'is sold out' } : { price: found.price, readAt: now, url: found.source_url, problem: storeProblem(row, found) };
  const other = (scan?.skipped || []).find(({ reason, price }) => reason === 'unverified' && price > 0);
  return other ? { price: other.price, readAt: now, url: other.source_url, problem: 'item' } : null;
}

function siteOneProblem(row, reading, lookup) {
  if (!require('./find-prices').isSameItem({ ...row, quantity: packOf(row) }, reading, lookup)) return 'item';
  if (!reading.uom && packAmount(packOf(row))?.per !== 'oz') return 'unit';
  return AGREED.has(row.price_type) ? 'agreed' : null;
}

// SiteOne may list a 30 lb bag where we save the price of a pound, or one trap where we save a box of 12. The same price per
// pound or per piece is no change, when the price is surely of one bag or trap and not of a case.
function isSameRate(row, { title, price, uom }, lookup) {
  const ours = packAmount(packOf(row));
  if (!ours || !require('./find-prices').isSameListing(row, title, lookup)) return false;
  const ounces = ouncesIn(title);
  if (!uom || !isOneContainer({ title, uom, ounces })) return false;
  const theirs = ours.per === 'each' ? 1 : ounces;
  const rate = savedPriceOf(row) / ours.amount;
  return theirs > 0 && Math.abs(price / theirs - rate) <= rate * 0.005;
}

function siteOneAnswer(row, { readingOf, lookup }, now) {
  const reading = readingOf(row);
  if (!reading || reading.read_on < etDateString(addETDays(now, -1))) return null;
  if (reading.read_on <= etDateString(new Date(row.price_read_at || 0))) return {}; // saved after it was read: nothing newer to say
  if (reading.status === 'not_sold') return { gone: 'is no longer sold' };
  if (reading.status === 'by_request') return {}; // no price is shown, so there is none to compare
  const problem = siteOneProblem(row, reading, lookup);
  if (problem === 'item' && isSameRate(row, reading, lookup)) return {};
  return { price: Number(reading.price), readAt: new Date(`${reading.read_on}T17:00:00Z`), url: row.vendor_product_url, problem };
}

// ---- what to do about it ----------------------------------------------------

// The row's price per ounce is of another size than the pack we would work the new one out with.
function isSizeUnclear(row) {
  const pack = packAmount(packOf(row));
  const stored = numberOrNull(row.normalized_unit_price);
  const ounces = pack?.per === 'oz' && stored > 0 ? convertToOz(1, row.unit_normalized || 'oz') : null;
  return ounces ? Math.abs(stored / ounces - savedPriceOf(row) / pack.amount) > (stored / ounces) * 0.02 : false;
}

// A delivery cost that is only inside a total or an estimate would be lost with the old price.
function isDeliveryInside(row) {
  if (row.shipping_cost != null) return false;
  if (row.shipping_estimate != null) return true;
  if (row.landed_unit_price == null || numberOrNull(row.tax_rate) > 0) return false;
  const isOurs = row.source_type == null || ['manual', 'manual_seed', SOURCE].includes(row.source_type);
  return !isOurs || !(Math.abs(row.landed_unit_price - row.normalized_unit_price) <= 0.0002);
}

/** Why this change waits for the owner, as a key of REASONS, or null when it may be corrected. */
function whyWait(row, { price, problem }, { quoted, live }) {
  if (quoted.has(row.product_name.trim().toLowerCase())) return 'quotes';
  if (problem) return problem;
  if (Math.abs(price - savedPriceOf(row)) > savedPriceOf(row) * MAX_MOVE) return 'big';
  if (isSizeUnclear(row)) return 'size';
  if (isDeliveryInside(row)) return 'delivery';
  return live ? null : 'off';
}

const itemOf = (row, { price = null, gone = null, reason = null, url = null }, day) => ({
  id: row.id, name: row.product_name, store: row.vendor_name, saved: savedPriceOf(row), price, gone, reason, url, on: day,
});

function costsOf(row, price) {
  const costs = priceCosts(price, { shippingCost: numberOrNull(row.shipping_cost), taxRate: numberOrNull(row.tax_rate), quantity: packOf(row) });
  const isRated = quantityToOz(row.quantity) > 0 || row.normalized_unit_price != null;
  const none = { unit_normalized: null, price_per_oz: null, normalized_unit_price: null, landed_unit_price: null };
  return { ...costs, ...(isRated ? {} : none), quantity: row.quantity };
}

/** Corrects one saved price under its product's lock. False when the row changed or stopped counting since it was read. */
async function correct(conn, row, { price, readAt, url }, now) {
  return conn.transaction(async (trx) => {
    const current = await lockVendorPrice(trx, row.product_id, row.vendor_id);
    const counts = current?.id === row.id && await eligibleVendorPricing(trx('vendor_pricing').where({ id: row.id }), now).first('id');
    if (!counts || PRICED_BY.some((column) => String(current[column]) !== String(row[column]))) return false;
    const offer = { price, price_amount: price, source_type: SOURCE };
    await saveVendorPrice(trx, {
      productId: row.product_id, vendorId: row.vendor_id, existing: current, columns: { ...offer, ...costsOf({ ...row, ...current }, price) }, source: SOURCE,
      snapshot: {
        ...offer, price_type: row.price_type, fetched_at: readAt, captured_at: readAt, source_url: url || null,
        metadata: { source: SOURCE, automatic: true, before: savedPriceOf(row) },
      },
    });
    return true;
  });
}

// ---- telling the owner ------------------------------------------------------

const headOf = (item) => (item.gone ? ` ${item.gone} at ${item.store}.` : ` is ${money(item.price)} at ${item.store}, saved at ${money(item.saved)}.`);
const lineOf = (item) => `${item.name}${headOf(item)}${item.reason ? ` ${REASONS[item.reason]}.` : ''}`;
const keyOf = (item) => `${item.id}:${item.gone || cents(item.price)}`;
const moveOf = (item) => (item.gone ? 0 : Math.abs(item.price - item.saved) / item.saved);

async function tell(conn, items, now) {
  if (!items.length) {
    await closeAdminAlertKeys(conn, [DEDUPE_KEY], DONE_WHEN, { now, resolution: 'Every saved price we can check is right' });
    return;
  }
  const sorted = [...items].sort((a, b) => moveOf(b) - moveOf(a) || a.name.localeCompare(b.name));
  const itemKeys = sorted.map(keyOf);
  const { headline, why, link, metadata } = composeAdminAlert({
    area: 'Inventory', action: `check ${items.length} saved ${items.length === 1 ? 'price' : 'prices'}`,
    why: nameAnd(sorted[0].name, headOf(sorted[0]), 'One product'),
    severity: 'needs-you', who: 'person', link: '/admin/inventory', subject: { type: 'check', id: DEDUPE_KEY }, doneWhen: DONE_WHEN,
  });
  await raiseAdminAlertWithReopen('inventory', headline, why, {
    dedupeKey: DEDUPE_KEY, bell: true, refreshOnDedupe: true, bumpOnRefresh: true, link, detail: sorted.map(lineOf).join('\n'),
    ringOnRefresh: (_row, held) => itemKeys.some((key) => !(held?.itemKeys || []).includes(key)),
    metadata: { ...metadata, itemKeys, count: items.length },
  });
}

async function readState(conn) {
  const row = await conn('system_settings').where({ key: STATE_KEY }).first('value');
  return row ? JSON.parse(row.value) : { items: [], notChecked: {} };
}
const saveState = (conn, state) => conn('system_settings')
  .insert({ key: STATE_KEY, value: JSON.stringify(state), category: 'price_scan', description: 'What the last daily check of the saved prices found' })
  .onConflict('key').merge(['value']);

// ---- the check --------------------------------------------------------------

// One row: { corrected } | { item } for the owner | { unchecked } | {} when it is right.
async function settle(conn, row, answer, { quoted, live, now }) {
  if (!answer) return { unchecked: true };
  const day = etDateString(now);
  if (answer.gone) return isUnavailable(row) ? {} : { item: itemOf(row, answer, day) };
  const price = cents(answer.price) / 100;
  if (!(price > 0) || cents(savedPriceOf(row)) === cents(price)) return {};
  const reason = whyWait(row, { ...answer, price }, { quoted, live });
  if (reason) return { item: itemOf(row, { price, reason, url: answer.url }, day) };
  return (await correct(conn, row, { ...answer, price }, now)) ? { corrected: true } : {};
}

const countByStore = (rows) => rows.reduce((counts, row) => ({ ...counts, [row.vendor_name]: (counts[row.vendor_name] || 0) + 1 }), {});

/** Compares every saved price with what was read today. `found`: the scan's results. Never throws. */
async function checkSavedPrices({ conn = dbModule, now = new Date(), found = [] } = {}) {
  try {
    const rows = await loadSaved(conn, now);
    const catalog = await require('../purchase-receipts/product-matcher').loadMatchCatalog(conn);
    const siteOne = await require('./find-prices').siteOneReadings(catalog, { conn, now });
    const rules = { quoted: await require('../pricing-engine/db-bridge').quotedProductNames(conn), live: priceCorrectionsLive(), now };
    const scanOf = new Map(found.filter(({ product }) => product?.savedRowId).map((one) => [one.product.savedRowId, one]));
    const before = await readState(conn);
    const settled = [];
    for (const row of rows) {
      const answer = isSiteOne(row) ? siteOneAnswer(row, siteOne, now) : storeAnswer(row, scanOf.get(row.id), now);
      settled.push({ row, ...(await settle(conn, row, answer, rules)) });
    }
    const unchecked = settled.filter((one) => one.unchecked).map(({ row }) => row);
    // A price nobody could read today is still the one the owner was told about.
    const waiting = before.items.filter((item) => unchecked.some((row) => row.id === item.id && savedPriceOf(row) === item.saved));
    const items = [...settled.map((one) => one.item).filter(Boolean), ...waiting];
    const corrected = settled.filter((one) => one.corrected).length;
    await saveState(conn, { day: etDateString(now), items, notChecked: countByStore(unchecked) });
    await tell(conn, items, now);
    logger.info(`[price-scan] saved prices: ${rows.length - unchecked.length} of ${rows.length} checked, ${corrected} corrected, ${items.length} for the owner`);
    return { checked: rows.length - unchecked.length, corrected, waiting: items.length };
  } catch (err) {
    logger.error(`[price-scan] the saved prices could not be checked: ${err.message}`);
    return null;
  }
}

/** The Monday note's lines: what was corrected in the last week, and how many prices each store did not let us read. */
async function savedPriceLines({ conn = dbModule, now = new Date() } = {}) {
  try {
    const changes = await conn('price_history as h').join('vendor_pricing as vp', { 'vp.product_id': 'h.product_id', 'vp.vendor_id': 'h.vendor_id' })
      .join('vendors as v', 'v.id', 'h.vendor_id').join('products_catalog as pc', 'pc.id', 'h.product_id')
      .where('h.source', SOURCE).where('h.recorded_at', '>=', addETDays(now, -7))
      .orderBy('h.recorded_at').select('vp.id', 'pc.name', 'v.name as store', 'h.price as before', 'vp.price as after');
    const first = changes.filter((change, i) => changes.findIndex(({ id }) => id === change.id) === i);
    const { notChecked } = await readState(conn);
    const sections = [
      ['Prices corrected in Inventory:', first.map(({ name, store, before, after }) => `${name} at ${store}: ${money(before)}, now ${money(after)}`)],
      ['Saved prices we could not check:', Object.entries(notChecked).sort(([, a], [, b]) => b - a).map(([store, count]) => `${store}: ${count}`)],
    ];
    return sections.filter(([, lines]) => lines.length).flatMap(([title, lines]) => ['', title, ...lines]);
  } catch (err) {
    logger.error(`[price-scan] the saved prices could not be told about: ${err.message}`);
    return [];
  }
}

module.exports = { savedSpecs, checkSavedPrices, savedPriceLines, whyWait, packOf, DEDUPE_KEY, STATE_KEY, SOURCE };
