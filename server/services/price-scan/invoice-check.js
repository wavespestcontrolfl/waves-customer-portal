// Did we pay too much on a SiteOne invoice? Read-only: each invoice line is compared, per ounce or per
// piece, with the best approved delivered price for that product and with what we paid for it before.
//
// - One invoice arrives twice (siteone.com and billtrust.com) and counts once, by its number.
// - An invoice that does not add up, or prints no sales tax (its prices may include it), is not compared.
// - The price row is not always the item bought: the Taurus product carries Navigator's price. So a line is
//   matched by the listing it names, and the better price is shown under the approved generic's name.
// - Both sides are before sales tax, delivered. Each line is priced by the size it names. A case is not a piece.
// - A best price far below what we paid is more likely the wrong item or size than a saving: it is listed to
//   check and never counted as money lost.
const dbModule = require('../../models/db');
const logger = require('../logger');
const { hasAlignedAuth } = require('../email/inbox-hygiene');
const { domainFromAddress } = require('../email/spam-blocker');
const { eligibleVendorPricing } = require('../vendor-pricing-eligibility');
const { loadMatchCatalog, matchTitleInCatalog } = require('../purchase-receipts/product-matcher');
const siteOne = require('../purchase-receipts/siteone-invoices');
const { countsContainers } = require('../purchase-receipts/sweep');
const { sizeClaimMatches, sizeUnit, parseSizeNumber, sizesAgree, parseMultipack, PACK_CLAIM_RE, PLURAL_CONTAINER_RE } = require('../purchase-receipts/receipt-processor');
const { mapAvailability } = require('./extract');
const { isUnavailable } = require('./compare');
const { convertInventoryQuantity } = require('../inventory-units');
const { addETDays, etDateString, startOfETDay } = require('../../utils/datetime-et');
const { yieldToLoop } = require('../../utils/yield-to-loop');

const HISTORY_DAYS = 365; // counting today, like the booked job cost (weekly-scan.js)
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

// The item a line names, without what SiteOne prints after it: "... (QGCY) UOM:EA EPA# - 53883-279", "... (Credit Reason: Damaged)".
const itemKey = (title) => compact(String(title).replace(/[\s(-]*\b(?:uom:|epa#|credit reason:).*$/i, ''));

// The listing name inside a SiteOne product link: ".../13752-navigator-sc-termiticideinsecticide-78-oz-qgcy/p/854535".
function listingKey(url) {
  const slug = (String(url || '').match(/siteone\.com\/(?:en\/)?[a-z0-9]+-([^/]+)\/p\//i) || [])[1];
  return compact(slug);
}

// ---- invoices ---------------------------------------------------------------

function invoiceLines(invoice, email) {
  const paidOn = invoice.purchasedOn || etDateString(new Date(email.received_at));
  return invoice.lines
    .filter((line) => line.quantity !== 0 && line.unitPrice)
    // A credit printed as "1 at -$249" is the return of one at $249.
    .map((line) => (line.unitPrice < 0 ? { ...line, quantity: -line.quantity, unitPrice: -line.unitPrice } : line))
    .map((line) => ({ ...line, invoice: invoice.number, paidOn }));
}

const sameUom = (a, b) => a.uom === b.uom || a.uom == null || b.uom == null; // older invoices were read without a unit
const isReturnOf = (credit, line) => itemKey(line.title) === itemKey(credit.title) && sameUom(line, credit)
  && cents(line.unitPrice) === cents(credit.unitPrice);

// A return takes its units, and the dollars credited for them, off the newest earlier purchase of the same item at the same
// price. A credit that names no purchase (a job credit) changes nothing. `lines` are in date order.
function withoutReturns(lines) {
  const kept = [];
  for (const line of lines) {
    if (line.quantity > 0) { kept.push({ ...line }); continue; }
    let left = -line.quantity;
    for (let i = kept.length - 1; i >= 0 && left > 0; i -= 1) {
      if (!isReturnOf(line, kept[i])) continue;
      const off = Math.min(left, kept[i].quantity);
      kept[i].amount = cents(kept[i].amount + line.amount * (off / -line.quantity));
      kept[i].quantity -= off;
      left -= off;
    }
  }
  return kept.filter((line) => line.quantity > 0);
}

// How usable a copy is: its numbers add up and it prints the tax, they add up, they do not.
const copyRank = (invoice) => (invoice.problem ? 0 : 1 + Number(invoice.taxed));

// One entry per invoice number: its most usable copy.
async function readInvoices(conn, now, since) {
  const emails = await siteOne.findSiteOneInvoiceEmails(since, conn);
  const trusted = emails.filter((email) => siteOne.isSiteOneInvoiceEmail(email)
    && hasAlignedAuth(email.authentication_results, domainFromAddress(email.from_address)));
  const byNumber = new Map();
  const named = trusted.flatMap((email) => siteOne.emailInvoices(email).map(({ number }) => ({ email, number })));
  for (const { email, number } of named) {
    const invoice = await siteOne.readSiteOneInvoice(email, now.getTime(), conn, number);
    if (!invoice || invoice.pending) continue;
    const held = byNumber.get(invoice.number);
    if (!held || copyRank(invoice) > copyRank(held.invoice)) byNumber.set(invoice.number, { invoice, email });
  }
  return [...byNumber.values()];
}

const yearBefore = (day) => startOfETDay(addETDays(day, 1 - HISTORY_DAYS));

/** Every purchased line since `since`, oldest first, plus the invoices that could not be compared and why. */
async function loadSiteOneLines(conn, { now = new Date(), since = yearBefore(now) } = {}) {
  const lines = [];
  const skipped = [];
  for (const { invoice, email } of await readInvoices(conn, now, since)) {
    const reason = invoice.problem || (invoice.taxed ? null : 'no_tax');
    if (reason) skipped.push({ invoice: invoice.number, reason, receivedOn: etDateString(new Date(email.received_at)) });
    else lines.push(...invoiceLines(invoice, email));
  }
  const fromDay = etDateString(since); // an invoice can be emailed after the day it was bought
  lines.sort((a, b) => a.paidOn.localeCompare(b.paidOn) || a.invoice.localeCompare(b.invoice) || a.lineNo - b.lineNo);
  return { lines: withoutReturns(lines).filter((l) => l.paidOn >= fromDay), skipped };
}

// ---- products and prices ----------------------------------------------------

// When a row's price was read. Its snapshot says so while it still holds the row's price; last_checked_at also moves on a
// stock check, and stays put when only the price was changed.
const readAtSql = (row) => `COALESCE(CASE WHEN price_snapshots.price = ${row}.price THEN price_snapshots.captured_at END,
  ${row}.last_checked_at)`;
const READ_AT_SQL = readAtSql('vendor_pricing');
const amountOf = (row) => Number(row.price_amount ?? row.price);
const itemOf = (row) => `${row.vendor_id}|${row.vendor_sku}`;

// The newest approved price and stock of each seller's item number. One number can be saved under two products (Certainty's row
// holds Sertay's number), also on a row that is switched off: an older, different price for it is out of date, and so is older stock.
async function loadNewestByItem(conn) {
  const rows = await conn('vendor_pricing').leftJoin('price_snapshots', 'price_snapshots.id', 'vendor_pricing.latest_snapshot_id')
    .whereNotNull('vendor_pricing.vendor_sku').whereIn('vendor_pricing.approval_status', ['approved', 'auto_approved'])
    .select('vendor_pricing.*')
    .orderByRaw(`${READ_AT_SQL} ASC NULLS FIRST`);
  const byStock = [...rows].sort((a, b) => new Date(a.last_checked_at || 0) - new Date(b.last_checked_at || 0)); // a stock check reads no price
  const stock = new Map(byStock.map((row) => [itemOf(row), row]));
  return new Map(rows.map((row) => [itemOf(row), { price: amountOf(row), stock: stock.get(itemOf(row)) }]));
}

// Something we can order now. The seller's own words count too: a "by request" or removed listing is not stock.
const canOrder = (row) => !isUnavailable(row) && (row.available_quantity == null || Number(row.available_quantity) > 0)
  && !isUnavailable({ availability: mapAvailability(row.availability) })
  && !/by[\s_-]*request|not[\s_-]*stocked|removed/i.test(row.availability || '');

// The newest saved price and stock of the row's item number; the row's own without a number, or when approved between the two reads.
const newestOf = (row, newest) => (row.vendor_sku && newest.get(itemOf(row))) || { price: amountOf(row), stock: row };

// Prices we could buy at today. `withSoldOut`: also what is sold out, marked so as of the day its stock was checked.
async function loadPrices(conn, now, { maxAgeDays = PRICE_MAX_AGE_DAYS, withSoldOut = false } = {}) {
  const newest = await loadNewestByItem(conn);
  const rows = (await eligibleVendorPricing(conn('vendor_pricing'), now)
    .join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
    .leftJoin('price_snapshots', 'price_snapshots.id', 'vendor_pricing.latest_snapshot_id')
    .whereRaw(`${READ_AT_SQL} >= ?`, [addETDays(now, -maxAgeDays)])
    .whereRaw('vendors.active IS NOT FALSE')
    .select('vendor_pricing.*', 'vendors.name as vendor_name')
    .select(conn.raw(`${READ_AT_SQL} as price_read_at`)))
    .filter((row) => newestOf(row, newest).price === amountOf(row))
    .map((row) => [row, [row, newestOf(row, newest).stock].find((state) => !canOrder(state))])
    .filter(([, soldOut]) => withSoldOut || !soldOut)
    .map(([row, soldOut]) => (soldOut ? { ...row, availability_status: 'out_of_stock', price_read_at: soldOut.last_checked_at || row.price_read_at } : row));
  const byProduct = new Map();
  for (const row of rows) byProduct.set(row.product_id, [...(byProduct.get(row.product_id) || []), row]);
  return byProduct;
}

async function loadListingKeys(conn, now) {
  const rows = await eligibleVendorPricing(conn('vendor_pricing'), now).join('vendors', 'vendor_pricing.vendor_id', 'vendors.id')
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
  const listed = byId.get(listingKeys.get(itemKey(title)));
  if (listed) return listed;
  const match = matchTitleInCatalog(title, catalog);
  return match.matched ? match.product : null;
}

// A saved price as it is before sales tax: SiteOne's invoice prices are.
const beforeTax = (row) => (Number(row.tax_rate) > 0 ? { ...row, tax_rate: null, landed_cost: null, landed_unit_price: null } : row);

const MAKERS = /^(?:lesco|atticus|quali|brandt|basf|syngenta|bayer|albaugh)$/;
// Does this listing name the brand itself? "LESCO Stonewall 4FL ..." is looked for as "stonewall".
function namesBrand(row, product) {
  const word = String(product.name).toLowerCase().split(/[^a-z0-9]+/).find((w) => w.length >= 4 && !MAKERS.test(w));
  return Boolean(word) && compact(row.vendor_product_url).includes(word);
}

const genericsOf = (product, generics) => generics.filter((g) => g.product_id === product.id && !g.former_name);
// The generic's own catalog product: linked, or named exactly so.
const isGenericProduct = (product, g) => product.id === g.generic_product_id || compact(product.name) === compact(g.generic_name);

// A product's own saved prices plus those saved under its approved generics' own products (`generic_name` marks them).
function pricesOf(product, prices, generics, catalog) {
  const others = genericsOf(product, generics).filter((g) => g.active).flatMap((g) => catalog.products
    .filter((p) => p.id !== product.id && isGenericProduct(p, g))
    .flatMap((p) => (prices.get(p.id) || []).map((row) => ({ ...row, generic_name: g.generic_name }))));
  return [...(prices.get(product.id) || []), ...others];
}

// What the winning price is for, and what to do about it. A generic is only something to buy when it is approved today and
// its jobs would be recorded and counted right (approved_product_generics.buy_ok). When a product has a generic that is
// not, a listing that names neither it nor the brand could be that generic.
function whatToDo(row, product, generics) {
  const known = generics.filter((g) => !g.former_name && (g.product_id === product.id || isGenericProduct(product, g)));
  const buyable = (g) => g.active && g.buy_ok;
  const generic = known.find((g) => g.generic_name === row.generic_name || isGenericProduct(product, g)
    || compact(row.vendor_product_url).includes(compact(g.generic_name)));
  if (generic) return { generic: generic.generic_name, approvedOn: generic.active ? generic.approved_on : null, action: buyable(generic) ? 'buy' : 'ask_match' };
  return { generic: null, action: known.every(buyable) || namesBrand(row, product) ? 'buy' : 'ask_match' };
}

// The best approved delivered price of a product, per ounce or per piece, or null.
function bestFor(product, rows, generics, scoreVendorRows) {
  if (!rows.length) return null;
  const { mode, pool } = scoreVendorRows(rows.map(beforeTax), product);
  const top = pool[0];
  if (!top || top.rank == null) return null;
  return {
    rate: top.rank, byOunce: mode === 'oz', vendor: top.row.vendor_name, ...whatToDo(top.row, product, generics),
    shipping: top.shipping || null, // { amount, basis } from the seller's rule or an estimate; null when the price's own row states it
    url: top.row.vendor_product_url || null, checkedOn: etDateString(new Date(top.row.price_read_at)),
  };
}

// The different sizes an item's name states, in ounces ("1 Gallon (128 fl oz)" is one).
// "Dominion 2L" and "Dylox 6.2 G" are formulation codes: an L written against its number, a G under 10. "1 L" and "30 g" are sizes.
const isCode = (claim, number, unit) => (/^l$/i.test(unit) && /\dl/i.test(claim)) || (/^g$/i.test(unit) && parseSizeNumber(number) < 10);
function sizesIn(title) {
  const sizes = [];
  const plain = String(title || '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1'); // "1,000 mL"
  for (const [claim, number, first, second] of sizeClaimMatches(plain)) {
    const unit = sizeUnit(`${first} ${second || ''}`.trim()) || sizeUnit(first);
    if (!unit || isCode(claim, number, first)) continue;
    const ounces = ['oz', 'fl_oz'].map((to) => convertInventoryQuantity(parseSizeNumber(number), unit, to)).find((oz) => oz != null);
    if (!(ounces > 0)) return [];
    if (!sizes.some((size) => sizesAgree(ounces, size))) sizes.push(cents(ounces));
  }
  return sizes;
}

// The one size a name states, or null when it states none or two.
function ouncesIn(title) {
  const sizes = sizesIn(title);
  return sizes.length === 1 ? sizes[0] : null;
}

const COUNT_RE = /\b\d+\s+[a-z]+s\b/i;
// One container a unit: not a case, and no pack or count wording ("2-Pack", "2 stations") that could mean several.
const isOneContainer = (line) => (line.uom == null || countsContainers(line.uom, line.title))
  && !parseMultipack(line.title) && !PACK_CLAIM_RE.test(line.title) && !PLURAL_CONTAINER_RE.test(line.title)
  && !(line.ounces == null && COUNT_RE.test(line.title));

// What one unit of this line would cost at the best price, unrounded. Null when the line is not one container, or its
// size cannot be put on the best price's basis.
function bestUnitPrice(line, best) {
  if (!best || !isOneContainer(line) || best.byOunce !== (line.ounces != null)) return null;
  return best.rate * (line.ounces || 1);
}

// ---- the comparison ---------------------------------------------------------

const NO_GAP = { perUnit: 0, dollars: 0, checkItem: false };
function gapOf(line, best) {
  const price = bestUnitPrice(line, best);
  const gap = price == null ? 0 : line.unitPrice - price;
  if (gap <= line.unitPrice * MIN_GAP_PCT) return NO_GAP;
  if (gap > line.unitPrice * WRONG_ITEM_PCT) return { ...NO_GAP, checkItem: true };
  return { perUnit: cents(gap), dollars: cents(line.amount - cents(price * line.quantity)), checkItem: false };
}

// Two lines sold the same way: one container each, of the same size and unit.
// A size that could not be read is only the same when the whole item name is.
const sameSize = (a, b) => (a.ounces == null && b.ounces == null ? itemKey(a.title) === itemKey(b.title) : a.ounces === b.ounces);
const sameUnit = (a, b) => (itemKey(a.title) === itemKey(b.title) && a.ounces === b.ounces && a.uom === b.uom) || (isOneContainer(a) && isOneContainer(b) && sameSize(a, b) && sameUom(a, b));
// Prices more than WRONG_ITEM_PCT apart are two different things under one name, not a price change.
const closePrice = (a, b) => Math.min(a.unitPrice, b.unitPrice) >= Math.max(a.unitPrice, b.unitPrice) * (1 - WRONG_ITEM_PCT);

const sumOf = (lines, value) => lines.reduce((sum, line) => sum + value(line), 0);

// What each purchase since SAVED_FROM saved on one item ({ on, dollars, size }), from invoices only: lower than the last price
// paid before that day.
function savedOn(lines) {
  const before = lines.filter((l) => l.paidOn < SAVED_FROM);
  return lines.filter((l) => l.paidOn >= SAVED_FROM).map((l) => {
    const old = before.filter((b) => sameUnit(b, l)).pop();
    return { on: l.paidOn, size: containerOf(l), dollars: old && closePrice(old, l) ? cents(cents(old.unitPrice * l.quantity) - l.amount) : 0 };
  }).filter((saved) => saved.dollars > 0);
}

// Too cheap to be sure it is the same thing: check it. Not cheaper than what we pay: keep buying where we do.
function actionOn(gap, best) {
  if (gap.checkItem) return 'check_item';
  return gap.perUnit > 0 ? best.action : 'keep';
}

// One product's (or one unmatched listing's) lines in date order -> what we pay now against the best and the past.
// `history` also holds the lines from before the year: the first price we paid stays the first.
function summarizeItem(key, lines, { best, product, fromDay, history }) {
  const latest = lines[lines.length - 1];
  const recent = lines.filter((l) => l.paidOn >= fromDay);
  const isAlike = (l) => l.generic === latest.generic && sameUnit(l, latest) && closePrice(l, latest);
  const alike = lines.filter(isAlike);
  const before = alike.filter((l) => l.paidOn < latest.paidOn);
  const lowest = before.reduce((low, l) => (!low || l.unitPrice <= low.unitPrice ? l : low), null);
  const overpaid = gapOf(latest, best).perUnit;
  const rise = lowest && latest.unitPrice > lowest.unitPrice * (1 + MIN_RISE_PCT) ? cents(latest.unitPrice - lowest.unitPrice) : 0;
  const paid = (l) => (l ? { price: cents(l.unitPrice), on: l.paidOn } : null);
  const bestPrice = bestUnitPrice(latest, best);
  const ofBrand = lines.filter((l) => !l.generic).pop(); // a generic of the same size may have been bought since
  return {
    key, productId: product ? product.id : null, name: product ? product.name : latest.title, title: latest.title, generic: latest.generic,
    titles: [...new Set(alike.map((l) => l.title))], uom: latest.uom || null, size: sizeKey(latest),
    latest: paid(latest), previous: paid(before[before.length - 1]), lowest: paid(lowest), first: paid(history.find(isAlike)),
    lastOfBrand: ofBrand ? { title: ofBrand.title, uom: ofBrand.uom, ounces: ofBrand.ounces, ...paid(ofBrand) } : null,
    boughtInYear: sumOf(alike, (l) => l.quantity),
    boughtInWindow: sumOf(recent, (l) => l.quantity),
    yearlySpend: cents(sumOf(lines, (l) => l.amount)),
    best: bestPrice == null ? null : {
      price: cents(bestPrice), rate: best.rate, per: best.byOunce ? 'oz' : 'each', vendor: best.vendor, generic: best.generic, shipping: best.shipping, url: best.url, checkedOn: best.checkedOn,
      action: actionOn(gapOf(latest, best), best),
    },
    checkItem: recent.some((l) => gapOf(l, best).checkItem),
    overpaidPerUnit: overpaid, risePerUnit: rise,
    yearlySaving: cents(Math.max(overpaid, rise) * sumOf(alike, (l) => l.quantity)),
    overpaidInWindow: cents(sumOf(recent, (l) => gapOf(l, best).dollars)),
  };
}

// Switching to an approved generic is a saving on the brand, so for savings the two are one item: `familyOf` says which
// one an item's savings are kept under, `boughtLast` the last day either was bought in a container.
function savedPerItem(groups, generics) {
  const brandOf = (product) => generics.find((g) => g.active && !g.former_name && g.product_id && g.product_id !== product.id
    && isGenericProduct(product, g))?.product_id || product.id;
  const [families, familyOf, lastDay] = [new Map(), new Map(), new Map()];
  for (const [key, group] of groups) {
    const family = group.product ? String(brandOf(group.product)) : key;
    familyOf.set(key, family);
    families.set(family, [...(families.get(family) || []), ...group.lines]);
    for (const line of group.lines) {
      const container = `${family} ${containerOf(line)}`;
      if (!(lastDay.get(container) >= line.paidOn)) lastDay.set(container, line.paidOn);
    }
  }
  const boughtLast = (key, line) => lastDay.get(`${familyOf.get(key)} ${containerOf(line)}`);
  const inOrder = (group) => group.sort((a, b) => a.paidOn.localeCompare(b.paidOn));
  return { familyOf, boughtLast, savedByItem: new Map([...families].map(([key, group]) => [key, savedOn(inOrder(group))])) };
}

// What one name on an invoice says: our product, the generic it names, its size and the key its lines are grouped by.
function readTitle(title, lookup) {
  const product = productOf(title, lookup);
  const item = itemKey(title);
  return {
    product, key: product ? String(product.id) : `title:${item}`, ounces: ouncesIn(title),
    generic: lookup.generics.find((g) => item.includes(compact(g.generic_name)))?.generic_name || null,
  };
}

// The same names come back on hundreds of invoices and each is held against the whole catalog, so a name is read once,
// with a pause after it for the requests that wait.
async function groupLines(lines, lookup) {
  const groups = new Map();
  const read = new Map();
  for (const line of lines) {
    if (!read.has(line.title)) {
      read.set(line.title, readTitle(line.title, lookup));
      await yieldToLoop();
    }
    const { key, product, generic, ounces } = read.get(line.title);
    if (!groups.has(key)) groups.set(key, { product, lines: [] });
    // One product can hold the brand's listing and its generic's: each keeps its own price history.
    groups.get(key).lines.push({ ...line, generic, ounces });
  }
  return groups;
}

// Tells a product's listings apart: by size and by the brand's or a generic's. A case or a pack only goes with its own name.
const containerOf = (line) => (isOneContainer(line) && line.ounces != null ? String(line.ounces) : `${itemKey(line.title)} ${line.uom}`);
const sizeKey = (line) => `${line.generic}|${containerOf(line)}`;

function bySizes(lines, keyOf) {
  const sizes = new Map();
  for (const line of lines) {
    const key = keyOf(line);
    sizes.set(key, [...(sizes.get(key) || []), line]);
  }
  return [...sizes.values()];
}

// What we could buy at today, SiteOne's price as last read signed in (find-prices.js, which needs this file first).
async function loadBuyablePrices(catalog, { conn, now }) {
  const listed = await require('./find-prices').loadListedPrices(catalog, { conn, now });
  return new Map([...listed].map(([id, rows]) => [id, rows.filter((row) => !isUnavailable(row))]).filter(([, rows]) => rows.length));
}

async function loadGenerics(conn) {
  return conn('approved_product_generics')
    .select('product_name', 'product_id', 'generic_name', 'generic_product_id', 'former_name', 'buy_ok', 'active', 'approved_on').orderBy('product_name');
}

/** Every item bought in the last year against the best and the past, with the lines behind it: one item a size.
 * `eachSize`: also the brand's listing apart from a generic's under the same product. */
async function loadItems({ conn = dbModule, now = new Date(), days = DEFAULT_WINDOW_DAYS, scoreVendorRows, eachSize = false } = {}) {
  const score = scoreVendorRows || require('../../routes/admin-inventory').scoreVendorRows;
  const since = new Date(0); // every invoice: the first price paid, and the last one before the savings started
  const [{ lines: allLines, skipped }, catalog, listingKeys, generics] = await Promise.all([
    loadSiteOneLines(conn, { now, since }), loadMatchCatalog(conn), loadListingKeys(conn, now), loadGenerics(conn),
  ]);
  const prices = await loadBuyablePrices(catalog, { conn, now });
  const byId = new Map(catalog.products.map((p) => [p.id, p]));
  const fromDay = etDateString(addETDays(now, 1 - days));
  const lookup = { catalog, listingKeys, byId, generics };
  const groups = await groupLines(allLines, lookup);
  const { savedByItem, familyOf, boughtLast } = savedPerItem(groups, generics);
  const yearStart = etDateString(yearBefore(now));
  const lines = allLines.filter((l) => l.paidOn >= yearStart);
  const found = [...groups].flatMap(([key, group]) => {
    const bought = group.lines.filter((l) => l.paidOn >= yearStart);
    if (!bought.length) return [];
    const best = group.product ? bestFor(group.product, pricesOf(group.product, prices, generics, catalog), generics, score) : null;
    const items = bySizes(bought, eachSize ? sizeKey : containerOf).map((part) => {
      const item = summarizeItem(key, part, { best, product: group.product, fromDay, history: group.lines });
      const switched = boughtLast(key, part[part.length - 1]) > item.latest.on; // to the approved generic, or back: nothing left to save
      return switched ? { ...item, yearlySaving: 0 } : item;
    });
    return items.length === 1 ? items : items.map((item) => ({ ...item, name: item.title }));
  });
  return { items: found, lines, skipped, savedByItem, familyOf, fromDay };
}

/**
 * The check behind the Price Match screen. `days` is the window the dollars are counted over; prices are always
 * compared with today's best price, so a window before a price was found counts it too.
 */
async function runInvoiceCheck(options = {}) {
  const { now = new Date() } = options;
  const { items, lines, skipped, savedByItem, familyOf, fromDay } = await loadItems(options);
  const spent = cents(sumOf(lines.filter((l) => l.paidOn >= fromDay), (l) => l.amount));
  const overpaid = cents(sumOf(items, (item) => item.overpaidInWindow));
  const worth = items.filter((i) => i.yearlySaving > 0 || i.overpaidInWindow > 0)
    .sort((a, b) => b.yearlySaving - a.yearlySaving || b.overpaidInWindow - a.overpaidInWindow);
  const top = worth.filter((i) => i.yearlySaving >= TOP_MIN_YEARLY).slice(0, TOP_LINES);
  return {
    from: fromDay, to: etDateString(now), spent, overpaid, overpaidPct: spent > 0 ? overpaid / spent : null,
    saved: cents(sumOf([...savedByItem.values()].flat(), (saved) => saved.dollars)), savedFrom: SAVED_FROM, savedByItem, familyOf,
    top, rest: worth.filter((i) => !top.includes(i)),
    checkItems: items.filter((i) => i.checkItem),
    skipped: skipped.filter((s) => s.receivedOn >= fromDay),
    items,
  };
}

/** product_id -> SiteOne invoice dollars of the last 12 months. Empty (and logged) when the invoices cannot be read. */
async function invoiceSpendByProduct(conn = dbModule, { now = new Date() } = {}) {
  try {
    const [{ lines }, catalog, listingKeys] = await Promise.all([
      loadSiteOneLines(conn, { now }), loadMatchCatalog(conn), loadListingKeys(conn, now),
    ]);
    const byId = new Map(catalog.products.map((p) => [p.id, p]));
    const spend = new Map();
    for (const { product, lines: bought } of (await groupLines(lines, { catalog, listingKeys, byId, generics: [] })).values()) {
      if (product) spend.set(product.id, cents(sumOf(bought, (l) => l.amount)));
    }
    return spend;
  } catch (err) {
    logger.error(`[price-scan] SiteOne invoice dollars could not be read, ranking on booked cost only: ${err.message}`);
    return new Map();
  }
}

module.exports = {
  runInvoiceCheck, loadItems, itemKey, sizesIn, ouncesIn, isOneContainer, invoiceSpendByProduct, loadSiteOneLines, listingKey,
  PRICE_MAX_AGE_DAYS, readAtSql, loadPrices, loadGenerics, loadListingKeys, productOf, pricesOf, whatToDo, isGenericProduct, namesBrand, beforeTax, // find-prices.js reads prices by the same rules
};
