/**
 * procurement/siteone-order-pages.js — reads our orders on siteone.com, in the office Mac's buyer Chrome (owner 2027-01-01).
 *
 * LOOK ONLY. It opens the account's order list and an order's own page by address and reads their text. It clicks nothing, types
 * nothing and has no address of the cart or the checkout. A page that is not the one asked for, is signed out or asks for anything
 * stops the read: nothing is guessed from it.
 */
const { openPageInOwnerChrome, assertSignedIn } = require('./adapters/siteone-cdp');
const { validCalendarDate } = require('../../utils/datetime-et');

const BASE = 'https://www.siteone.com';
const NAV_TIMEOUT = 45000;
const TEXT_TRIES = 15;
const TRY_MS = 1000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const ORDER = /^M\d{6,12}$/;
const LONG_DATE = /^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/;
const MONEY = /^\$([\d,]+\.\d{2})$/;
const UNIT_PRICE = /^\$[\d,]+(\.\d+)? \/ \S+$/;
const AFTER_ITEM = new Set(['Buy Again', 'Request a Quote', 'Add to Cart']);

const linesOf = (text) => String(text || '').split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
const cents = (line) => { const found = MONEY.exec(line || ''); return found ? Math.round(Number(found[1].replace(/,/g, '')) * 100) : null; };
const isoDay = (year, month, day) => validCalendarDate(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`) || null;
function longDate(line) {
  const [, month, day, year] = LONG_DATE.exec(line || '') || [];
  return month && MONTHS.includes(month) ? isoDay(year, MONTHS.indexOf(month) + 1, day) : null;
}
const unreadable = (what) => new Error(`SiteOne ${what} could not be read`);

// One order's lines: its number, sometimes a PO and an invoice number, then the day, the total, the status, how it is handed over and the branch.
function listedOrder([number, ...rest]) {
  const at = rest.findIndex(longDate);
  const [day, total, status, , branch] = at < 0 ? [] : rest.slice(at);
  const totalCents = cents(total);
  if (!day || totalCents === null || !/^[A-Za-z][A-Za-z /-]{2,39}$/.test(status || '')) return null;
  return { number, placedOn: longDate(day), totalCents, status, branchStoreId: /^\d{1,6}$/.test(branch || '') ? branch : null };
}

/** The orders on the list page, newest first: { number, placedOn, totalCents, status, branchStoreId }. One that cannot be read is left out and told. */
function parseOrderList(text, account, onSkipped = () => {}) {
  const lines = linesOf(text);
  if (!lines.some((line) => new RegExp(`^Ship-to ?: ?${account}\\b`).test(line))) throw unreadable('order list (not our account)');
  const starts = lines.flatMap((line, index) => (ORDER.test(line) ? [index] : []));
  const orders = starts.flatMap((start, index) => {
    const order = listedOrder(lines.slice(start, starts[index + 1]));
    if (!order) onSkipped(unreadable(`row ${lines[start]}`));
    return order || [];
  });
  if (!orders.length) throw unreadable('order list');
  return orders;
}

const after = (lines, label) => { const at = lines.indexOf(label); return at < 0 ? null : lines[at + 1] || null; };

// Each product: item number, name, a line about stock, `$9.00 / EA`, how many, its total.
function itemsOf(lines) {
  const from = lines.indexOf('BUY AGAIN') + 1;
  const to = lines.indexOf('Payment Method', from);
  const shown = lines.slice(from, to < 0 ? 0 : to).filter((line) => !AFTER_ITEM.has(line));
  const items = [];
  let start = 0;
  shown.forEach((line, index) => {
    if (!UNIT_PRICE.test(line)) return;
    items.push({ sku: shown[start], title: shown[start + 1].replace(/\.{3,}$/, '').trim(), quantity: Number(shown[index + 1]) });
    start = index + 3;
  });
  const whole = items.length && start === shown.length && items.every(({ sku, title, quantity }) => /^[\w-]{3,30}$/.test(sku) && title && quantity >= 0);
  return whole ? items : null;
}

/** An order's own page: { items, poNumber, pickupOn }. Throws when it is another order's, or its products are not read. */
function parseOrder(text, number) {
  const lines = linesOf(text);
  if (!lines.includes(`Order # ${number}`)) throw unreadable(`order ${number}`);
  const items = itemsOf(lines);
  if (!items) throw unreadable(`order ${number}'s products`);
  const po = after(lines, 'P.O. NUMBER');
  const [, month, day, year] = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(after(lines, 'Date & Time:') || '') || [];
  return { items, poNumber: po && po !== 'NA' ? po.slice(0, 60) : null, pickupOn: year ? isoDay(year, month, day) : null };
}

async function textAt(page, path, ready, { tryMs = TRY_MS } = {}) {
  const response = await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
  if (response && response.status() >= 400) throw new Error(`SiteOne answered ${response.status()}`);
  for (let tries = 0; tries < TEXT_TRIES; tries += 1) {
    await page.waitForTimeout(tryMs);
    await assertSignedIn({ page });
    const text = await page.locator('body').innerText();
    if (ready.test(text)) return text;
  }
  throw unreadable('page');
}

// The list's own links to one order, never another address.
function pathFor(links, account, number) {
  const own = `/en/my-account/order/${account}_US/${number.slice(1)}-`;
  const url = links.map((href) => { try { return new URL(href, BASE); } catch { return null; } }).find((one) => one?.origin === BASE && one.pathname.startsWith(own));
  return url ? `${url.pathname}${url.search}` : null;
}

async function readOne(page, { account, links, number, tryMs }) {
  const path = pathFor(links, account, number);
  if (!path) throw unreadable(`link to ${number}`);
  return parseOrder(await textAt(page, path, /Payment Method/, { tryMs }), number);
}

/**
 * The newest orders on the account, and the pages of those `wants(orders)` names. An order whose page is not read keeps `details`
 * null and the others are still answered. Returns [{ ...order, details }].
 */
async function readOrderPages({ env = process.env, wants, connect, tryMs, onSkipped = () => {} }) {
  const account = String(env.SITEONE_APPROVED_ACCOUNT || '').trim();
  if (!/^\d{4,12}$/.test(account)) throw new Error('SITEONE_APPROVED_ACCOUNT is not set');
  const { browser, page } = await openPageInOwnerChrome(env, connect);
  try {
    const orders = parseOrderList(await textAt(page, `/en/my-account/orders/${account}_US`, /\bM\d{6,12}\b/, { tryMs }), account, onSkipped);
    const links = await page.locator('a[href]').evaluateAll((found) => found.map((link) => link.getAttribute('href')));
    const details = new Map();
    for (const number of await wants(orders)) {
      // Signed out is run-level: the rest would be too.
      details.set(number, await readOne(page, { account, links, number, tryMs }).catch((err) => { if (err.runLevel) throw err; onSkipped(err); return null; }));
    }
    return orders.map((order) => ({ ...order, details: details.get(order.number) || null }));
  } finally {
    await page.close().catch(() => {});
    await browser.close().catch(() => {}); // only our connection: the Chrome stays open
  }
}

module.exports = { parseOrderList, parseOrder, readOrderPages };
