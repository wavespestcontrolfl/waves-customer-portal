// Price watch (owner 2026-12-23: "check sitone orders for prices that have gone up, based on why we wwere intially
// paying"): SiteOne's price for us today against what we first paid, what we last paid, and what the rep quoted.
//
// Our signed-in prices are read on the owner's Mac (SiteOne refuses the server's browser) and saved with saveReadings;
// a rep's price sheet is saved with saveBid. Readings only: nothing here changes a catalog price, a cost or a
// customer price, buys anything or writes to a vendor.
const dbModule = require('../../models/db');
const { loadItems, itemKey, sizesIn, ouncesIn, isOneContainer } = require('./invoice-check');
const { addETDays, etDateString } = require('../../utils/datetime-et');

const TABLE = 'siteone_price_readings';
const MIN_MOVE_PCT = 0.01; // SiteOne shows whole cents of a price quoted to a tenth of one
const WRONG_ITEM_PCT = 0.4; // further apart than this is another item or another selling unit, not a price change
const ENDING_SOON_DAYS = 14;
const READING_MAX_AGE_DAYS = 35;

// "Each" on the site is "EA" on an invoice.
const UNITS = { each: 'EA', bag: 'BG', box: 'BX', case: 'CS', package: 'PK' };
const unitOf = (uom) => (uom ? UNITS[String(uom).toLowerCase()] || String(uom).toUpperCase().slice(0, 10) : null);
const cents = (n) => Math.round(Number(n) * 100) / 100;
const text = (value, max) => (value ? String(value).slice(0, max) : null);

function readingStatus(reading) {
  if (reading.status === 'missing') return 'not_sold';
  if (reading.status === 'by_request') return 'by_request';
  return reading.status === 'found' && reading.price > 0 ? 'priced' : 'no_price';
}

// A listing with several sizes names its size apart from its title. When the two differ both are kept, and nothing is compared.
function titleOf({ title, sizeText }) {
  const named = title && (!sizeText || sizeText === title || (isSingle(sizeText) && [null, ouncesIn(title)].includes(ouncesIn(sizeText)))) ? title : [title, sizeText].filter(Boolean).join(' ');
  return text(named, 300);
}

/** Saves one signed-in read. `readings`: item number -> { status, title, sizeText, price, uom } (siteone-prices-monthly/reader.js). */
async function saveReadings(readings, { conn = dbModule, now = new Date() } = {}) {
  const rows = [...readings].map(([itemNumber, reading]) => ({
    source: 'account', item_number: itemNumber, title: titleOf(reading), price: reading.price > 0 ? reading.price : null,
    uom: unitOf(reading.uom), status: readingStatus(reading), read_on: etDateString(now),
  }));
  if (rows.length) await conn(TABLE).insert(rows).onConflict().ignore();
  return rows.length;
}

/** Saves a rep's price sheet (mark-bid.js parseBidText), one row a line, with the day its prices end. */
async function saveBid(bid, { conn = dbModule } = {}) {
  const rows = bid.lines.filter((line) => line.unitPrice > 0).map((line) => ({
    source: 'quote', item_number: line.itemNumber, title: text(line.title, 300), price: line.unitPrice, uom: line.uom,
    status: line.noLongerSold ? 'not_sold' : 'priced', read_on: bid.createdOn, quote_number: bid.number, line_no: line.lineNo,
    expires_on: bid.expiresOn, note: line.note,
  }));
  if (rows.length) await conn(TABLE).insert(rows).onConflict().ignore();
  return rows.length;
}

// Newest row per item number of one source, up to today.
// `answered`: the newest that says something, leaving out a read that found no price on the page.
async function newestByItem(conn, source, today, { answered = false } = {}) {
  const rows = await conn(TABLE).where({ source }).where('read_on', '<=', today).whereNotIn('status', answered ? ['no_price'] : [])
    .orderBy([{ column: 'read_on', order: 'desc' }, { column: 'quote_number', order: 'desc' }, 'line_no'])
    .select('item_number', 'title', 'price', 'uom', 'status', 'quote_number', 'note',
      conn.raw('read_on::text as read_on'), conn.raw('expires_on::text as expires_on'));
  const newest = new Map();
  for (const row of rows) if (!newest.has(row.item_number)) newest.set(row.item_number, row);
  return newest;
}

async function siteOneItemNumbers(conn) {
  const rows = await conn('vendor_pricing').join('vendors', 'vendors.id', 'vendor_pricing.vendor_id')
    .whereRaw("LOWER(vendors.name) = 'siteone'").whereNotNull('vendor_pricing.vendor_sku').where('vendor_pricing.is_active', true)
    .select('vendor_pricing.product_id', 'vendor_pricing.vendor_sku');
  const numbers = new Map();
  for (const row of rows) numbers.set(row.product_id, [...(numbers.get(row.product_id) || []), String(row.vendor_sku).trim()]);
  return numbers;
}

// SiteOne marks restricted items "(QGCY)" or "(Agency)" on one page and not on another.
const nameKey = (title) => itemKey(String(title || '').replace(/\((?:QGCY|Agency)\)/gi, ''));

const sameUnit = (a, b) => !a || !b || a === b;

// The names without their marks lose the point of "1.6 oz", so the size must agree too.
const sameName = (a, b) => nameKey(a) === nameKey(b) && ouncesIn(a) === ouncesIn(b);

// Whether two names can be one container: the same name, or neither is a pack or states two sizes and their sizes do not
// differ. The one rule for a listing against an invoice line and against a price sheet.
const isSingle = (title) => sizesIn(title).length < 2 && isOneContainer({ title, uom: null, ounces: ouncesIn(title) });
function sameContainer(a, b) {
  if (!a || !b || sameName(a, b)) return true;
  const [size, other] = [ouncesIn(a), ouncesIn(b)];
  return isSingle(a) && isSingle(b) && (size == null || other == null || size === other);
}
const SAME_START = 12;
const sameThing = (a, b) => nameKey(a).slice(0, SAME_START) === nameKey(b).slice(0, SAME_START) && sameContainer(a, b);

// Finds what we bought under a listing: by its name on our invoices, else by the item number saved on our own SiteOne row.
// That number can be another item's (Certainty's row holds Sertay's) or cover two sizes, so exactly one item must fit.
function boughtFinder(items, numbers) {
  return (reading) => {
    if (!reading.title) return null;
    const named = items.filter((item) => item.titles.some((title) => sameName(title, reading.title)));
    const sold = named.length > 1 ? named.filter((item) => sameUnit(item.uom, reading.uom)) : named; // a single and a case
    if (named.length) return sold.length === 1 ? sold[0] : null;
    const fits = items.filter((item) => (numbers.get(item.productId) || []).includes(reading.item_number)
      && item.titles.some((title) => sameThing(title, reading.title)));
    return fits.length === 1 ? fits[0] : null;
  };
}

/**
 * What to read at SiteOne: every line of a price sheet and every item bought in the last year. Invoices print no item
 * number, so an item whose number is not known yet is given by `names`, to be searched for; its reading then has it.
 */
async function itemsToRead({ conn = dbModule, now = new Date() } = {}) {
  const today = etDateString(now);
  const [{ items }, account, quotes, numbers] = await Promise.all([
    loadItems({ conn, now, eachSize: true }), newestByItem(conn, 'account', today), newestByItem(conn, 'quote', today), siteOneItemNumbers(conn),
  ]);
  const quoted = [...quotes.values()].filter((quote) => quote.status === 'priced');
  const known = [...account.values(), ...quoted];
  const numbersOf = (item) => known.filter((row) => item.titles.some((title) => sameName(title, row.title))).map((row) => row.item_number);
  const itemNumbers = [...items.flatMap((item) => [...numbersOf(item), ...(numbers.get(item.productId) || [])]), ...quoted.map((quote) => quote.item_number)];
  return { itemNumbers: [...new Set(itemNumbers.filter(Boolean))], names: items.filter((item) => !numbersOf(item).length).map((item) => item.title) };
}

// How far a price read on a day is above an earlier one ({ price, on }): null when it is not, when the two cannot be the
// same thing, or when it was read first.
function above(price, readOn, before) {
  const earlier = before?.on <= readOn ? before.price : null;
  if (!price || !earlier || price <= earlier * (1 + MIN_MOVE_PCT) || earlier < price * (1 - WRONG_ITEM_PCT)) return null;
  return cents(price - earlier);
}

function quoteOf(row, today) {
  if (!row || row.status !== 'priced') return null;
  return { title: row.title, price: cents(row.price), on: row.read_on, number: row.quote_number, expiresOn: row.expires_on, ended: Boolean(row.expires_on && row.expires_on < today), uom: row.uom };
}

const NOT_BOUGHT = { key: null, size: null, name: null, productId: null, first: null, latest: null, best: null, boughtInYear: 0 };

function endsBetween(sheet, today, soon) {
  return Boolean(sheet?.expiresOn) && sheet.expiresOn >= today && sheet.expiresOn <= soon;
}

function watchLine(reading, { item, quote, today, soon }) {
  const price = reading.price > 0 ? cents(reading.price) : null;
  const paid = item && sameUnit(item.uom, reading.uom) ? item : NOT_BOUGHT;
  const sheet = quote && sameUnit(quote.uom, reading.uom) && sameContainer(quote.title, reading.title) ? quote : null;
  const up = { quote: above(price, reading.read_on, sheet), first: above(price, reading.read_on, paid.first), last: above(price, reading.read_on, paid.latest) };
  const { first, latest: last, best, boughtInYear, productId } = paid;
  return {
    itemNumber: reading.item_number, key: paid.key, size: paid.size, name: item?.name || reading.title, productId, first, last, best, boughtInYear,
    price, uom: reading.uom, readOn: reading.read_on, byRequest: reading.status === 'by_request', quote: sheet, up,
    yearlyCost: cents(Math.max(...Object.values(up)) * boughtInYear),
    quoteEndsSoon: boughtInYear > 0 && endsBetween(sheet, today, soon),
  };
}

// Quoted prices of what we buy that end soon, with our price today when it was read. A reminder needs no price of today.
function endingSoon(quotes, lines, { bought, today, soon }) {
  const lineOf = new Map(lines.filter((line) => line.quoteEndsSoon).map((line) => [line.itemNumber, line]));
  return [...quotes.values()].map((row) => lineOf.get(row.item_number)
    || watchLine({ ...row, price: null, read_on: null }, { item: bought(row), quote: quoteOf(row, today), today, soon }))
    .filter((line) => line.quoteEndsSoon);
}

// What SiteOne charged or showed last for a quoted item: its newest invoice, else its newer signed-in price.
function lastSeen(sheet, { line, item }) {
  const paid = item?.latest && sameUnit(item.uom, sheet.uom) && item.latest.on >= sheet.on ? { ...item.latest, billed: true } : null;
  const shown = line?.quote && !line.byRequest && line.price ? { price: line.price, on: line.readOn, billed: false } : null;
  return paid && !(shown?.on > paid.on) ? paid : shown;
}

/** Quoted items SiteOne sells us above the rep's price, whether or not we bought them, the biggest rise first. The last price
 * seen stands at any age: a read that found none, or no read at all, does not say the quote is held again. */
function brokenQuotes(quotes, lines, { bought, today }) {
  const lineOf = new Map(lines.map((line) => [line.itemNumber, line]));
  return [...quotes.values()].flatMap((row) => {
    const sheet = quoteOf(row, today);
    if (!sheet) return [];
    const item = bought(row);
    const seen = lastSeen(sheet, { line: lineOf.get(row.item_number), item });
    const over = seen && above(seen.price, seen.on, sheet);
    return over ? [{ itemNumber: row.item_number, name: item?.name || row.title, quote: sheet, ...seen, over, boughtInYear: item?.boughtInYear || 0 }] : [];
  }).sort((a, b) => b.over / b.quote.price - a.over / a.quote.price);
}

/** What went up, and which quoted prices end soon. Items we buy come first, by what the rise costs in a year. */
async function runPriceWatch({ conn = dbModule, now = new Date(), items: loaded } = {}) {
  const today = etDateString(now);
  const [{ items }, account, quotes, numbers] = await Promise.all([
    loaded ? { items: loaded } : loadItems({ conn, now, eachSize: true }), newestByItem(conn, 'account', today, { answered: true }), newestByItem(conn, 'quote', today), siteOneItemNumbers(conn),
  ]);
  const bought = boughtFinder(items, numbers);
  const oldest = etDateString(addETDays(now, -READING_MAX_AGE_DAYS));
  const soon = etDateString(addETDays(now, ENDING_SOON_DAYS));
  const answers = [...account.values()].filter((reading) => reading.price > 0).map((reading) => ({ reading, item: bought(reading) }));
  const toLine = ({ reading, item }) => watchLine(reading, { item, quote: quoteOf(quotes.get(reading.item_number), today), today, soon });
  const priced = answers.filter(({ reading }) => reading.read_on >= oldest);
  const lines = priced.map(toLine);
  const seen = new Set(priced.filter(({ reading, item }) => item && sameUnit(item.uom, reading.uom)).map(({ item }) => item));
  const wentUp = lines.filter((line) => line.up.quote || line.up.first || line.up.last)
    .sort((a, b) => b.yearlyCost - a.yearlyCost || a.name.localeCompare(b.name));
  return {
    readOn: lines.reduce((newest, line) => (line.readOn > newest ? line.readOn : newest), '') || null,
    read: lines.length, lines, wentUp, broken: brokenQuotes(quotes, answers.map(toLine), { bought, today }), endingSoon: endingSoon(quotes, lines, { bought, today, soon }),
    notRead: items.filter((item) => !seen.has(item)).map((item) => item.name), // bought, but with no price of SiteOne's to compare
  };
}

module.exports = { runPriceWatch, itemsToRead, saveReadings, saveBid, newestByItem };
