/**
 * The monthly web search for rebates nobody has told us about (owner 2026-12-30: "Yes, web search for brand new rebates. And we
 * need to scope out all the brands, even the ones out of not even on our inventory").
 * One Google search a brand, asked with the first weekly run of a month in DataForSEO's slow queue: $0.0006 each and never more
 * than MAX_SEARCHES, so $0.04 a month at most. The next weekly run reads the answers, which cost nothing.
 * Only a result that names the brand, says rebate (or early order, or rewards) and gives an end date still to come is added,
 * as a program whose date nobody has confirmed. The owner decides. Nothing is joined or sent.
 */
const crypto = require('crypto');
const logger = require('../logger');
const { rebateSearchLive, isEnabled } = require('../../config/feature-gates');
const { dateOnlyString, diffDateOnlyDays, addMonthsSameDay } = require('../../utils/date-only');

const MAX_SEARCHES = 66;
const STATE_KEY = 'rebates.monthly_search';
const API = '/serp/google/organic';
const SAME_WINDOW_DAYS = 45;
const OFFER_RE = /\brebates?\b|\bearly[- ]order|\brewards?\b|\badvance(?:d)? order|\bsavings\b|\bpallet (?:deal|program|promo)/i;
const TRADE_RE = /\b(?:pest|termite|rodent|insecticide|herbicide|fungicide|fertilizer|turf|lawn|landscap\w*|irrigation|sprayers?|ornamental|PMPs?)\b/i;

// Stores: what is found keeps the store's name, so its deadline counts for us without a product (rebates.js groupOf).
const STORES = [
  'SiteOne', 'Target Specialty', 'Veseris', 'Forshaw', 'Oldham Chemicals', 'Ewing', 'Heritage Landscape', 'Helena', 'Nutrien', 'DoMyOwn', 'Keystone Pest Solutions', 'Sprayer Depot',
];
// Pest makers, lawn and tree makers, then tool makers. A brand we do not buy is here on purpose.
const BRANDS = [
  ...STORES,
  'Control Solutions', 'Envu', 'BASF', 'Syngenta', 'Corteva', 'MGK', 'Zoecon', 'AMGUARD', 'Ensystex', 'Neogen', 'Liphatech', 'Bell Laboratories',
  'Rockwell Labs', 'Nisus', 'Catchmaster', 'Victor', 'JT Eaton', 'Atticus', 'Douglas Products', 'Clarke', 'Birchmeier', 'B&G Equipment',
  'Nufarm', 'PBI-Gordon', 'Albaugh', 'Quali-Pro', 'SePRO', 'Sipcam', 'Aquatrols', 'Arborjet', 'Rainbow Ecoscience', 'Mauget', 'UPL', 'Gowan',
  'Lebanon Turf', 'Andersons', 'ICL', 'Koch Turf', 'Milorganite', 'Harrell\'s', 'BioSafe', 'Brandt', 'Certis',
  'Hunter Industries', 'Rain Bird', 'K-Rain', 'Toro', 'Rachio', 'Echo', 'Stihl', 'Husqvarna', 'Exmark', 'PermaGreen', 'Steel Green',
];
const LISTED_AS = { 'Control Solutions': 'CSI', 'Heritage Landscape': 'Heritage' }; // where our list uses another name

const words = (text) => ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
const names = (text, brand) => words(text).includes(words(brand));
const compact = (text) => words(text).replace(/ /g, '');
const near = (a, b) => Boolean(a && b) && Math.abs(diffDateOnlyDays(a, b)) <= SAME_WINDOW_DAYS;

/**
 * Do we have it already? Its page, or a program of this brand that ends about then. Last year's counts only when it comes back
 * by itself (`yearly`): a one-time program that is over is off the list, so its next round is a new one.
 */
function isKnown({ brand, url, closesOn }, programs) {
  return programs.some((row) => {
    const end = dateOnlyString(row.closes_on);
    if (row.url === url && (row.yearly || !end)) return true;
    const listed = compact(`${row.name} ${row.store || ''}`);
    const sameMaker = [brand, LISTED_AS[brand]].some((name) => name && listed.includes(compact(name)));
    return sameMaker && (near(end, closesOn) || (row.yearly && near(end, addMonthsSameDay(closesOn, -12))));
  });
}

/** PURE: the program a search result names, or null. */
function programIn(item, brand, today, catalog = []) {
  const { parseDateRange } = require('../procurement/siteone-programs-check');
  const { matchProducts } = require('../procurement/siteone-deals-digest');
  const text = [item.title, item.description].filter(Boolean).join('. ');
  if (item.type !== 'organic' || !/^https?:/.test(item.url) || !names(text, brand) || !OFFER_RE.test(text) || !TRADE_RE.test(text)) return null;
  const { start, end } = parseDateRange(text) || {};
  if (!end || end < today || end > addMonthsSameDay(today, 18)) return null;
  const title = item.title.split(/\s[|–—-]\s/).find((part) => OFFER_RE.test(part)) || item.title;
  return { brand, name: (names(title, brand) ? title : `${brand} ${title}`).trim().slice(0, 200), url: item.url.slice(0, 1000), opensOn: start, closesOn: end, products: matchProducts(text, catalog, { catalog }) };
}

async function add(found, { conn, now }) {
  let added = 0;
  for (const one of found) {
    const programs = await conn('rebate_programs').select('name', 'store', 'url', 'closes_on', 'yearly');
    if (isKnown(one, programs)) continue;
    const slug = `search:${crypto.createHash('sha256').update(words(one.brand) + one.closesOn).digest('hex').slice(0, 32)}`;
    const rows = await conn('rebate_programs').insert({
      slug, name: one.name, url: one.url, opens_on: one.opensOn, closes_on: one.closesOn, window_at: now, yearly: false, source: 'search', store: STORES.includes(one.brand) ? one.brand : null, products: JSON.stringify(one.products),
    }).onConflict('slug').ignore().returning('id');
    added += rows.length;
  }
  return added;
}

const readState = async (conn) => JSON.parse((await conn('system_settings').where({ key: STATE_KEY }).first('value'))?.value || '{}');
const saveState = (conn, state) => conn('system_settings')
  .insert({ key: STATE_KEY, value: JSON.stringify(state), category: 'price_scan', description: 'The month the rebate search last asked, and the answers still to read' })
  .onConflict('key').merge(['value']);

/** Reads what the last run asked for. An answer that is not there yet is tried again until the next month's search. */
async function readAnswers({ asked = [] }, { client, conn, now, today }) {
  const catalog = asked.length ? await conn('products_catalog').where({ active: true }).pluck('name') : [];
  const waiting = [];
  let added = 0;
  for (const task of asked) {
    const result = (await client.request(`${API}/task_get/regular/${task.id}`, null))?.tasks?.[0]?.result?.[0];
    if (!result) { waiting.push(task); continue; }
    added += await add((result.items || []).map((item) => programIn(item, task.brand, today, catalog)).filter(Boolean), { conn, now });
  }
  return { waiting, added };
}

/** Once a month: the month is claimed before the searches are sent, and they are never sent twice, because each is paid for. */
async function ask({ client, conn, today }) {
  const month = today.slice(0, 7);
  const year = today.slice(0, 4);
  await saveState(conn, { month, asked: [] });
  const tasks = BRANDS.slice(0, MAX_SEARCHES).map((brand) => ({
    keyword: `"${brand}" professional rebate OR "early order" OR rewards program ${year}`, location_code: 2840, language_code: 'en', depth: 10, resolve_poisoned_results: false, tag: brand,
  }));
  const answer = await client.request(`${API}/task_post`, tasks, 1);
  const asked = (answer?.tasks || []).filter(({ status_code: code }) => code === 20100).map(({ id, data }) => ({ id, brand: data.tag }));
  await saveState(conn, { month, asked });
  return asked.length;
}

async function searchForRebates({ conn, now, today, client = require('../seo/dataforseo') }) {
  // Without the last two the searches are never sent, so the month must not be claimed.
  if (!rebateSearchLive() || !client.configured || !isEnabled('seoIntelligence')) return null;
  const state = await readState(conn);
  const { waiting, added } = await readAnswers(state, { client, conn, now, today });
  const due = !state.month || state.month < today.slice(0, 7);
  if (!due) await saveState(conn, { ...state, asked: waiting });
  const asked = due ? await ask({ client, conn, today }) : 0;
  logger.info(`[rebates] web search: ${added} programs added, ${waiting.length} answers not ready, ${asked} searches asked`);
  return { added, asked };
}

module.exports = { searchForRebates, programIn, BRANDS, MAX_SEARCHES };
