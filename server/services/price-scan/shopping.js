// Google Shopping in the daily price check: who else sells what we buy, at any store (owner 2026-12-30: "you can add a Google
// shopping search"). One paid search a product a day through DataForSEO at $0.001, never more than MAX_SEARCHES. The slow queue
// costs half and answers within the hour, so each run reads what the last one asked for, then asks again.
//
// What it finds is a lead, not proof: Google gives a title, a price and a seller, not the seller's page or an EPA number. It is
// kept like the other prices the check finds (keep-prices.js), always with its seller named, so "Find a better price" shows it
// and never calls it the best (find-prices.js otherSeller).
const dbModule = require('../../models/db');
const logger = require('../logger');
const { priceScanShoppingLive } = require('../../config/feature-gates');
const { etDateString } = require('../../utils/datetime-et');
const { packToken, packOfProduct, isSameProduct } = require('./extract');
const { rankCandidates } = require('./compare');
const { keepPrices } = require('./keep-prices');
const { markAsked, keepNewPrices } = require('./new-products');

const STORE = 'Google Shopping';
const MAX_SEARCHES = 240;
const TASKS_A_CALL = 100;
const KEPT_A_PRODUCT = 5;
const ASKED_KEY = 'price_scan.shopping_asked_on';
const TAG = 'price-scan:';
const API = '/merchant/google/products';
const RESALE_RE = /\b(?:ebay|etsy|mercari|poshmark|facebook)\b/i; // may be old stock, opened, or not for sale in Florida

function deliveryOf({ delivery_info: info }) {
  const amount = info?.delivery_price?.current;
  if (amount != null) return { amount, basis: 'flat' };
  return /^free (?:delivery|shipping)\b(?!.*\bover\b)/i.test(info?.delivery_message || '') ? { amount: 0, basis: 'free' } : null;
}

function candidateOf(item, vendor, per) {
  const { title, seller, price, currency } = item;
  const quantity = packToken(title, per);
  if (!title || !seller || !quantity || !(price > 0) || item.price_multiplier || RESALE_RE.test(seller)) return null;
  return {
    name: title, seller_name: seller, price, currency, quantity, availability: 'unknown', vendor_id: vendor.id, vendor: STORE, shipping: deliveryOf(item),
    source_url: `https://www.google.com/search?udm=28&q=${encodeURIComponent(`${title} ${seller}`)}`,
  };
}

/** PURE: the cheapest listings of this product in a results page, delivered, per ounce or per piece. */
function offersOf(items, product, vendor) {
  const { per = 'oz' } = packOfProduct(product) || {};
  const flat = (items || []).flatMap((item) => (Array.isArray(item.items) ? item.items : [item]));
  const ours = flat.map((item) => candidateOf(item, vendor, per)).filter((one) => one && isSameProduct(one, product));
  return rankCandidates(ours, { per }).slice(0, KEPT_A_PRODUCT);
}

const resultsIn = (answer) => (answer?.tasks || []).flatMap((task) => (task.result || []).map((result) => ({ ...result, tag: result.tag || task.data?.tag })));

async function readAnswers(products, vendor, { client, conn, now }) {
  const byId = new Map(products.map((product) => [product.product_id, product]));
  const ready = resultsIn(await client.request(`${API}/tasks_ready`, null)).filter(({ tag }) => byId.has(String(tag || '').replace(TAG, '')));
  const found = [];
  for (const { id, tag } of ready.slice(0, MAX_SEARCHES)) {
    const product = byId.get(tag.replace(TAG, ''));
    const [page] = resultsIn(await client.request(`${API}/task_get/advanced/${id}`, null));
    found.push({ product, scan: { verified: offersOf(page?.items, product, vendor) } });
  }
  // A product we do not carry (new-products.js) has no catalog row: its prices are kept with its EPA record.
  const kept = await keepPrices(found.filter(({ product }) => !product.isNew), { conn, now });
  return { read: found.length, kept: kept + await keepNewPrices(found.filter(({ product }) => product.isNew), { conn, now }) };
}

// Once a day, also when the check runs again: a search is paid for.
async function claimDay(conn, day) {
  const claimed = await conn('system_settings').insert({ key: ASKED_KEY, value: day, category: 'price_scan', description: 'The last day the price check asked Google Shopping' })
    .onConflict('key').merge(['value']).where('system_settings.value', '<', day).returning('key');
  return claimed.length > 0;
}

async function ask(products, { client, conn, now }) {
  const wanted = [...new Map(products.filter((product) => product.askToday !== false).map((product) => [product.product_id, product])).values()].slice(0, MAX_SEARCHES); // a generic can be bought from SiteOne too
  if (!client.configured || !wanted.length || !(await claimDay(conn, etDateString(now)))) return 0;
  const tasks = wanted.map((product) => ({ keyword: product.keyword || product.name, location_code: 2840, language_code: 'en', tag: `${TAG}${product.product_id}` }));
  await markAsked(wanted, { conn, now }); // before they are sent: one that may be billed is not asked again tomorrow
  let asked = 0;
  for (let i = 0; i < tasks.length; i += TASKS_A_CALL) {
    const answer = await client.request(`${API}/task_post`, tasks.slice(i, i + TASKS_A_CALL), 1); // never sent twice: it may be billed
    asked += (answer?.tasks || []).filter(({ status_code: code }) => code === 20100).length;
  }
  return asked;
}

/** Reads the last answers and asks today's searches. Never throws: the price check goes on without it. */
async function runShopping(products, { conn = dbModule, now = new Date(), client = require('../seo/dataforseo') } = {}) {
  if (!priceScanShoppingLive()) return null;
  try {
    const vendor = await conn('vendors').whereRaw('LOWER(name) = LOWER(?)', [STORE]).first('id');
    if (!vendor) return null;
    const { read, kept } = await readAnswers(products, vendor, { client, conn, now });
    const asked = await ask(products, { client, conn, now });
    logger.info(`[price-scan] Google Shopping: ${read} answers read, ${kept} prices kept, ${asked} searches asked`);
    return { read, kept, asked };
  } catch (err) {
    logger.error(`[price-scan] Google Shopping was skipped: ${err.message}`);
    return null;
  }
}

module.exports = { runShopping, offersOf, STORE, MAX_SEARCHES };
