// Did we pay too much on a SiteOne invoice? Read-only: each invoice line is compared, per ounce or per
// piece, with the best approved delivered price for that product and with what we paid for it before.
//
// - One invoice arrives twice (siteone.com and billtrust.com) and counts once, by its number.
// - An invoice that does not add up, or prints no sales tax (its prices may include it), is not compared.
// - The price row is not always the item bought: the Taurus product carries Navigator's price. So a line is
//   matched by the listing it names, and the better price is shown under the approved generic's name.
// - A best price far below what we paid is more likely the wrong item or size than a saving: it is listed to
//   check and never counted as money lost.
const dbModule = require('../../models/db');
const logger = require('../logger');
const { hasAlignedAuth } = require('../email/inbox-hygiene');
const { domainFromAddress } = require('../email/spam-blocker');
const { eligibleVendorPricing } = require('../vendor-pricing-eligibility');
const { loadMatchCatalog, matchTitleInCatalog } = require('../purchase-receipts/product-matcher');
const siteOne = require('../purchase-receipts/siteone-invoices');
const { extractSizeToken, quantityToOz } = require('./extract');
const { addETDays, etDateString, startOfETDay } = require('../../utils/datetime-et');

const HISTORY_DAYS = 365;
const DEFAULT_WINDOW_DAYS = 30;
const PRICE_MAX_AGE_DAYS = 90; // an older saved price is not proof of what the item costs now
const MIN_GAP_PCT = 0.02;
const WRONG_ITEM_PCT = 0.4;
const MIN_RISE_PCT = 0.03;
// Savings are counted from the day the check started: what we paid last before it, against what we pay after.
const SAVED_FROM = '2026-12-24';
const TOP_LINES = 5;
const TOP_MIN_YEARLY = 50;

const cents = (n) => Math.round(Number(n) * 100) / 100;
const compact = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// The listing name inside a SiteOne product link: ".../13752-navigator-sc-termiticideinsecticide-78-oz-qgcy/p/854535".
function listingKey(url) {
  const slug = (String(url || '').match(/siteone\.com\/(?:en\/)?[a-z0-9]+-([^/]+)\/p\//i) || [])[1];
  return compact(slug);
}

// ---- invoices ---------------------------------------------------------------

function invoiceLines(invoice, email) {
  const paidOn = invoice.purchasedOn || etDateString(new Date(email.received_at));
  return invoice.lines
    .filter((line) => line.quantity !== 0 && line.unitPrice > 0)
    .map((line) => ({ ...line, invoice: invoice.number, paidOn }));
}

// A return ("... (Credit Reason: Damaged)") takes its units off the newest earlier purchase of the same item at the same
// price. A credit that names no purchase (a job credit) changes nothing. `lines` are in date order.
function withoutReturns(lines) {
  const kept = [];
  for (const line of lines) {
    if (line.quantity > 0) { kept.push({ ...line }); continue; }
    const key = compact(line.title.replace(/\(credit reason:.*$/i, ''));
    let left = -line.quantity;
    for (let i = kept.length - 1; i >= 0 && left > 0; i -= 1) {
      if (compact(kept[i].title) !== key || cents(kept[i].unitPrice) !== cents(line.unitPrice)) continue;
      const off = Math.min(left, kept[i].quantity);
      kept[i].quantity -= off;
      left -= off;
    }
  }
  return kept.filter((line) => line.quantity > 0);
}

// One entry per invoice number; the copy whose numbers add up wins over one whose do not.
async function readInvoices(conn, now, days) {
  const emails = await siteOne.findSiteOneInvoiceEmails(startOfETDay(addETDays(now, -days)), conn);
  const trusted = emails.filter((email) => siteOne.isSiteOneInvoiceEmail(email)
    && hasAlignedAuth(email.authentication_results, domainFromAddress(email.from_address)));
  const byNumber = new Map();
  for (const email of trusted) {
    const invoice = await siteOne.readSiteOneInvoice(email, now.getTime(), conn);
    if (!invoice || invoice.pending) continue;
    const held = byNumber.get(invoice.number);
    if (!held || (held.invoice.problem && !invoice.problem)) byNumber.set(invoice.number, { invoice, email });
  }
  return [...byNumber.values()];
}

/** Every purchased line of the last `days`, oldest first, plus the invoices that could not be compared and why. */
async function loadSiteOneLines(conn, { now = new Date(), days = HISTORY_DAYS } = {}) {
  const lines = [];
  const skipped = [];
  for (const { invoice, email } of await readInvoices(conn, now, days)) {
    const reason = invoice.problem || (invoice.taxed ? null : 'no_tax');
    if (reason) skipped.push({ invoice: invoice.number, reason, receivedOn: etDateString(new Date(email.received_at)) });
    else lines.push(...invoiceLines(invoice, email));
  }
  lines.sort((a, b) => a.paidOn.localeCompare(b.paidOn) || a.invoice.localeCompare(b.invoice) || a.lineNo - b.lineNo);
  return { lines: withoutReturns(lines), skipped };
}

// ---- products and prices ----------------------------------------------------

async function loadPrices(conn, now) {
  const rows = await eligibleVendorPricing(conn('vendor_pricing'), now)
    .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
    .where('vendor_pricing.last_checked_at', '>=', addETDays(now, -PRICE_MAX_AGE_DAYS))
    .select('vendor_pricing.*', 'vendors.name as vendor_name');
  const byProduct = new Map();
  for (const row of rows) byProduct.set(row.product_id, [...(byProduct.get(row.product_id) || []), row]);
  return byProduct;
}

async function loadListingKeys(conn) {
  const rows = await conn('vendor_pricing').join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
    .whereRaw("LOWER(vendors.name) = 'siteone'").whereNotNull('vendor_pricing.vendor_product_url')
    .select('vendor_pricing.product_id', 'vendor_pricing.vendor_product_url');
  const keys = new Map();
  for (const row of rows) {
    const key = listingKey(row.vendor_product_url);
    if (key) keys.set(key, keys.has(key) && keys.get(key) !== row.product_id ? null : row.product_id);
  }
  return keys;
}

// The product a line bought: the listing it names, else the receipt matcher's answer. Null when neither is sure.
function productOf(title, { catalog, listingKeys, byId }) {
  const listed = byId.get(listingKeys.get(compact(title)));
  if (listed) return listed;
  const match = matchTitleInCatalog(title, catalog);
  return match.matched ? match.product : null;
}

// How many ounces one invoiced unit holds, or null for a piece ("... Each").
const ouncesOf = (title) => quantityToOz(extractSizeToken(title));

// The best approved delivered price for one unit of the size bought, or null.
function bestFor(product, rows, ounces, generics, scoreVendorRows) {
  if (!rows?.length) return null;
  const { mode, pool } = scoreVendorRows(rows, product);
  const top = pool[0];
  if (!top || top.rank == null || (mode === 'oz') !== (ounces != null)) return null;
  const generic = generics.find((g) => g.product_id === product.id && !g.former_name
    && listingKey(top.row.vendor_product_url).startsWith(compact(g.generic_name)));
  return {
    price: cents(top.rank * (ounces || 1)), vendor: top.row.vendor_name, generic: generic ? generic.generic_name : null,
    url: top.row.vendor_product_url || null, checkedOn: etDateString(new Date(top.row.last_checked_at)),
  };
}

// ---- the comparison ---------------------------------------------------------

function gapOf(unitPrice, best) {
  if (!best) return { overpaid: 0, checkItem: false };
  const gap = cents(unitPrice - best.price);
  if (gap <= unitPrice * MIN_GAP_PCT) return { overpaid: 0, checkItem: false };
  return gap > unitPrice * WRONG_ITEM_PCT ? { overpaid: 0, checkItem: true } : { overpaid: gap, checkItem: false };
}

// Dollars saved since SAVED_FROM on one item, from invoices only: lower than the last price paid before that day.
function savedOn(lines) {
  const before = lines.filter((l) => l.paidOn < SAVED_FROM);
  return lines.filter((l) => l.paidOn >= SAVED_FROM).reduce((sum, l) => {
    const old = before.filter((b) => b.ounces === l.ounces).pop();
    return old ? sum + Math.max(0, old.unitPrice - l.unitPrice) * l.quantity : sum;
  }, 0);
}

// One product's (or one unmatched listing's) lines in date order -> what we pay now against the best and the past.
function summarizeItem(key, lines, { best, product, fromDay }) {
  const latest = lines[lines.length - 1];
  const recent = lines.filter((l) => l.paidOn >= fromDay);
  const before = lines.filter((l) => l.paidOn < latest.paidOn && l.ounces === latest.ounces);
  const lowest = before.reduce((low, l) => (!low || l.unitPrice <= low.unitPrice ? l : low), null);
  const previous = before[before.length - 1] || null;
  const { overpaid, checkItem } = gapOf(latest.unitPrice, best);
  const rise = lowest && latest.unitPrice > lowest.unitPrice * (1 + MIN_RISE_PCT) ? cents(latest.unitPrice - lowest.unitPrice) : 0;
  const yearlyUnits = lines.filter((l) => l.ounces === latest.ounces).reduce((sum, l) => sum + l.quantity, 0);
  const paid = (l) => (l ? { price: cents(l.unitPrice), on: l.paidOn } : null);
  return {
    key, productId: product ? product.id : null, name: product ? product.name : latest.title, title: latest.title,
    latest: paid(latest), previous: paid(previous), lowest: paid(lowest),
    boughtInWindow: recent.reduce((sum, l) => sum + l.quantity, 0),
    yearlySpend: cents(lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0)),
    saved: cents(savedOn(lines)),
    best, checkItem, overpaidPerUnit: overpaid, risePerUnit: rise,
    yearlySaving: cents(Math.max(overpaid, rise) * yearlyUnits),
    overpaidInWindow: cents(recent.reduce((sum, l) => sum + (l.ounces === latest.ounces ? gapOf(l.unitPrice, best).overpaid * l.quantity : 0), 0)),
  };
}

function groupLines(lines, lookup) {
  const groups = new Map();
  for (const line of lines) {
    const product = productOf(line.title, lookup);
    const key = product ? String(product.id) : `title:${compact(line.title)}`;
    if (!groups.has(key)) groups.set(key, { product, lines: [] });
    groups.get(key).lines.push({ ...line, ounces: ouncesOf(line.title) });
  }
  return groups;
}

async function loadGenerics(conn) {
  return conn('approved_product_generics').where({ active: true })
    .select('product_name', 'product_id', 'generic_name', 'former_name').orderBy('product_name');
}

/**
 * The check behind the Price Match screen. `days` is the window the dollars are counted over; prices are always
 * compared with today's best price, so a window before a price was found counts it too.
 */
async function runInvoiceCheck({ conn = dbModule, now = new Date(), days = DEFAULT_WINDOW_DAYS, scoreVendorRows } = {}) {
  const score = scoreVendorRows || require('../../routes/admin-inventory').scoreVendorRows;
  const [{ lines, skipped }, catalog, prices, listingKeys, generics] = await Promise.all([
    loadSiteOneLines(conn, { now }), loadMatchCatalog(conn), loadPrices(conn, now), loadListingKeys(conn), loadGenerics(conn),
  ]);
  const byId = new Map(catalog.products.map((p) => [p.id, p]));
  const fromDay = etDateString(addETDays(now, 1 - days));
  const items = [...groupLines(lines, { catalog, listingKeys, byId })].map(([key, group]) => {
    const ounces = group.lines[group.lines.length - 1].ounces;
    const best = group.product ? bestFor(group.product, prices.get(group.product.id), ounces, generics, score) : null;
    return summarizeItem(key, group.lines, { best, product: group.product, fromDay });
  });
  const spent = cents(lines.filter((l) => l.paidOn >= fromDay).reduce((sum, l) => sum + l.quantity * l.unitPrice, 0));
  const overpaid = cents(items.reduce((sum, item) => sum + item.overpaidInWindow, 0));
  const worth = items.filter((i) => i.yearlySaving > 0).sort((a, b) => b.yearlySaving - a.yearlySaving);
  const top = worth.filter((i) => i.yearlySaving >= TOP_MIN_YEARLY).slice(0, TOP_LINES);
  return {
    from: fromDay, to: etDateString(now), spent, overpaid, overpaidPct: spent > 0 ? overpaid / spent : null,
    saved: cents(items.reduce((sum, item) => sum + item.saved, 0)), savedFrom: SAVED_FROM,
    top, rest: worth.filter((i) => !top.includes(i)),
    checkItems: items.filter((i) => i.checkItem && i.boughtInWindow > 0),
    skipped: skipped.filter((s) => s.receivedOn >= fromDay),
  };
}

/** product_id -> SiteOne invoice dollars of the last 12 months. Empty (and logged) when the invoices cannot be read. */
async function invoiceSpendByProduct(conn = dbModule, { now = new Date() } = {}) {
  try {
    const [{ lines }, catalog, listingKeys] = await Promise.all([
      loadSiteOneLines(conn, { now }), loadMatchCatalog(conn), loadListingKeys(conn),
    ]);
    const byId = new Map(catalog.products.map((p) => [p.id, p]));
    const spend = new Map();
    for (const { product, lines: bought } of groupLines(lines, { catalog, listingKeys, byId }).values()) {
      if (product) spend.set(product.id, cents(bought.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0)));
    }
    return spend;
  } catch (err) {
    logger.error(`[price-scan] SiteOne invoice dollars could not be read, ranking on booked cost only: ${err.message}`);
    return new Map();
  }
}

module.exports = { runInvoiceCheck, invoiceSpendByProduct, loadSiteOneLines, listingKey };
