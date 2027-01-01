// Cheaper products we do not carry (owner 2026-12-30: "you should be looking for other products that it could recommend to us
// that we don't have"). For what we bought, EPA's free database names every registration with the same ingredients. Each one's
// record is read once, a few a day, and kept in epa_registrations. One counts only with the same ingredients at the same
// strength, a like form, and a label that names most of our label's pests. Its price is then looked up on Google Shopping,
// after everything we buy and inside the same daily limit (shopping.js).
//
// It writes only epa_registrations: nothing is bought, approved, or added to the catalog or a protocol. What it finds is a line
// in the Monday note. EPA does not say whether a product is registered in Florida. The state's public look-up (NPIRS) is for
// people, 25 searches a week, and has no list to download that we found, so each line says that was not checked. The rates on a label are not in EPA's data either: two labels with one strength can
// allow different rates (Artavia 2 SC and Azoxy 2SC Select do), so each line says to read them.
const dbModule = require('../../models/db');
const logger = require('../logger');
const { priceScanNewProductsLive } = require('../../config/feature-gates');
const { addETDays } = require('../../utils/datetime-et');
const { readBounded } = require('../epa-product-label');
const { packageMeasure } = require('../product-costing');
const { epaKey } = require('./extract');
const { ON_GOOGLE, loadKnownSellers } = require('./google-sellers');

const TABLE = 'epa_registrations';
const EPA = 'https://ordspub.epa.gov/ords/pesticides/cswu';
const LISTS_KEY = 'price_scan.epa_lists'; // the day each ingredient's list was last read
const MAX_LIST_BYTES = 8 * 1024 * 1024; // the longest, 2,4-D's kind, is about 2 MB
const MAX_RECORD_BYTES = 1024 * 1024;
const LISTS_A_RUN = 10;
const READS_A_RUN = 200;
const PAUSE_MS = 250;
const MAX_MISSES = 3;
const LIST_DAYS = 30;
const LISTED_FOR_DAYS = 45;
const ASK_AGAIN_MS = 6.5 * 24 * 60 * 60 * 1000; // once a week, also when the daily run starts a little early
const PRICE_DAYS = 14;
const SAME_STRENGTH = 0.02; // as generic-check.js: 40.7% and 40.8% are one strength
const MOST_PESTS = 0.5;
const TOP_FINDS = 5;
const REGISTRATION_RE = /^[1-9]\d{0,5}-[1-9]\d{0,5}$/;
// The owner's rulings: Artavia 2 SC has no generic, Trelona is the only termite station, Advion is the roach gel.
const NO_SWAP_RE = /\bartavia\b|\btrelona\b|\badvion\b.*\b(?:cock)?roach\b/i;
const LAWN_RE = /\b(?:lawns?|turf|turfgrass|grass(?:es)?|sod)\b/i;

const words = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ---- one product, as EPA's record has it ----

const FORMS = [
  ['capsule', /microencapsulated|capsule/i], ['ready to use', /ready-to-use/i], ['aerosol', /pressurized/i], ['granular', /granular|pellet/i],
  ['powder', /wettable|water soluble pack|water dispersible|dry flowable|concentrate\/solid|soluble powder/i], ['liquid', /concentrate|emulsion|suspension/i], ['dust', /\bdust\b/i],
];
// EPA leaves the form out on newer records: then the name's own code says it.
const NAMED_FORMS = [['granular', /\bgranul\w*\b/i], ['powder', /\d\s*(?:WDG|WSG|WG|WP|DF)\b/i], ['liquid', /(?:\b|\d)(?:SC|EC|EW|TC|FL?|L)\b/i], ['dust', /\bdust\b/i]];
const formIn = (table, value) => table.find(([, re]) => re.test(value))?.[0] || null;

function formOf(formulation, names) {
  if (/\d?\bCS\b|\bmicroencap/i.test(names.join(' | '))) return 'capsule'; // EPA files some of these as a plain concentrate
  return formulation ? formIn(FORMS, formulation) || words(formulation) : formIn(NAMED_FORMS, names.join(' | '));
}

const listOf = (rows, field) => [...new Set((rows || []).map((row) => String(row?.[field] || '').trim()).filter(Boolean))];

/** PURE: what we keep of EPA's record, or null when it holds none for this number. */
function factsOf(payload, registration) {
  const [item, second] = (payload?.items || []).filter((one) => one.eparegno === registration);
  if (!item || second) return null;
  const names = [...new Set([item.productname, ...listOf(item.altbrandnames, 'altbrandname')].map((name) => String(name || '').replace(/[®™]|\(r\)/gi, '').replace(/\s+/g, ' ').trim().slice(0, 200)))].filter(Boolean);
  return {
    names, active: item.product_status === 'Active' && item.cancel_flag === 'No', restricted: item.rup_yn === 'Yes',
    form: formOf(listOf(item.formulations, 'formulation').join(' / '), names),
    ingredients: (item.active_ingredients || []).map((row) => ({ pc: String(row.pc_code || ''), name: String(row.active_ing || ''), pct: Number(row.active_ing_percent) || null })),
    pests: listOf(item.pests, 'pest'), sites: listOf(item.sites, 'site'),
  };
}

const isSameStrength = (ours, theirs) => ours.length > 0 && ours.length === theirs.length && ours.every(({ pc, pct }) => {
  const other = theirs.find((one) => one.pc === pc);
  return pct > 0 && other?.pct > 0 && Math.abs(pct - other.pct) <= pct * SAME_STRENGTH;
});
const shared = (ours, theirs) => ours.filter((one) => theirs.includes(one)).length;
const isForLawns = ({ sites }) => sites.some((site) => LAWN_RE.test(site));

/** PURE: can EPA's record `theirs` stand beside `ours`? The same ingredients, strength and form, for the same pests and places. */
function isLike(ours, theirs) {
  return theirs.active && isSameStrength(ours.ingredients, theirs.ingredients) && Boolean(ours.form) && ours.form === theirs.form
    && (ours.restricted || !theirs.restricted) && (!isForLawns(ours) || isForLawns(theirs))
    && shared(ours.sites, theirs.sites) > 0 && ours.pests.length > 0 && shared(ours.pests, theirs.pests) >= ours.pests.length * MOST_PESTS;
}

// Words many makers use: a name made only of these and the chemical says nothing of whose it is.
const COMMON_RE = /^(?:insect|pest|weed|ant|roach|bug|lawn|turf|home|yard|garden|indoor|outdoor|control|killer|concentrate|granul\w*|flowable|select|professional|\w*cide|nursery|greenhouse|golf|multi|plus|post|emergent|with|technical)s?$/;
/** PURE: the first name a shop could sell it under, or null when it only has codes and chemical names. */
function saleNameOf({ names, ingredients }) {
  const chemicals = words(ingredients.map(({ name }) => name).join(' ')).split(' ');
  const isBrand = (word) => /^[a-z]{4,}$/.test(word) && !COMMON_RE.test(word) && !chemicals.some((chemical) => word.startsWith(chemical));
  return names.find((name) => words(name).split(' ').some(isBrand)) || null;
}

// ---- reading EPA, a little each day ----

const pause = () => new Promise((resolve) => { setTimeout(resolve, PAUSE_MS); });

async function readJson(path, maxBytes, read) {
  await pause();
  const payload = JSON.parse((await read(`${EPA}/${path}`, maxBytes)).toString('utf8'));
  if (!Array.isArray(payload?.items)) throw new Error('EPA gave no list');
  return payload;
}

// One EPA does not answer for is left for tomorrow, so it never holds up the rest. After a few, EPA itself is down: stop.
async function attempt(context, readOne) {
  try {
    await readOne();
    return true;
  } catch (err) {
    context.misses += 1;
    if (context.misses >= MAX_MISSES) throw err;
    return false;
  }
}

async function readRecord(registration, { conn, now, read }) {
  const facts = factsOf(await readJson(`ppls/${registration}`, MAX_RECORD_BYTES, read), registration);
  await conn(TABLE).insert({ registration, facts: JSON.stringify(facts), facts_read_at: now }).onConflict('registration').merge(['facts', 'facts_read_at']);
  return facts;
}

// Every registration EPA lists for one ingredient. A distributor's own number (three parts) is the same product as its maker's.
async function readList(pc, { conn, now, read }) {
  const { items } = await readJson(`ProductSearch/searchWithPcCode/v1/${pc}`, MAX_LIST_BYTES, read);
  const listed = [...new Set(items.filter((item) => item.registrationstatus === 'Registered').map((item) => item.eparegnumber).filter((one) => REGISTRATION_RE.test(one || '')))];
  if (!listed.length) return;
  await conn.raw(`INSERT INTO ${TABLE} (registration, listed_pcs, listed_at) SELECT r, ARRAY[?::text], ?::timestamptz FROM unnest(?::text[]) AS r
    ON CONFLICT (registration) DO UPDATE SET listed_at = EXCLUDED.listed_at,
      listed_pcs = ARRAY(SELECT DISTINCT unnest(${TABLE}.listed_pcs || EXCLUDED.listed_pcs))`, [pc, now, listed]);
}

async function readLists(pcs, context) {
  const { conn, now } = context;
  const saved = await conn('system_settings').where({ key: LISTS_KEY }).first('value');
  const readOn = JSON.parse(saved?.value || '{}');
  const due = pcs.filter((pc) => !readOn[pc] || new Date(readOn[pc]) < addETDays(now, -LIST_DAYS)).slice(0, LISTS_A_RUN);
  for (const pc of due) {
    if (!(await attempt(context, () => readList(pc, context)))) continue;
    readOn[pc] = now.toISOString();
    await conn('system_settings').insert({ key: LISTS_KEY, value: JSON.stringify(readOn), category: 'price_scan', description: 'When the price check last read EPA\'s product list of each ingredient' })
      .onConflict('key').merge(['value']);
  }
}

// What we bought that EPA knows, the most bought first, with its own record when that was read.
async function loadBought(conn, spend) {
  const rows = await conn('products_catalog').where('active', true).whereNotNull('epa_reg_number').select('id', 'name', 'epa_reg_number', 'container_size', 'unit_size_oz');
  const bought = rows.map((row) => ({ ...row, registration: epaKey(row.epa_reg_number) }))
    .filter((row) => row.registration && spend.get(row.id) > 0 && !NO_SWAP_RE.test(row.name)).sort((a, b) => spend.get(b.id) - spend.get(a.id));
  const records = await conn(TABLE).whereIn('registration', bought.map((row) => row.registration)).whereNotNull('facts_read_at').select('registration', 'facts');
  const byNumber = new Map(records.map((row) => [row.registration, row.facts]));
  return bought.map((row) => ({ ...row, isRead: byNumber.has(row.registration), facts: byNumber.get(row.registration) || null }));
}

const pcsOf = ({ facts }) => (facts?.ingredients || []).map(({ pc }) => pc).filter((pc) => /^\d{6}$/.test(pc));
// EPA still lists it, under every ingredient of the product.
const listedWith = (conn, product, now) => conn(TABLE).whereRaw('listed_pcs @> ?::text[]', [pcsOf(product)]).where('listed_at', '>=', addETDays(now, -LISTED_FOR_DAYS));

/** Reads a day's share of EPA: our own products' records, their ingredients' lists, then the products on those lists. */
async function readEpa(spend, { conn, now, read, reads = READS_A_RUN }) {
  let left = reads;
  const context = { conn, now, read, misses: 0 };
  for (const { registration } of (await loadBought(conn, spend)).filter((row) => !row.isRead).slice(0, left)) {
    await attempt(context, () => readRecord(registration, context));
    left -= 1;
  }
  const bought = (await loadBought(conn, spend)).filter((product) => pcsOf(product).length);
  await readLists([...new Set(bought.flatMap(pcsOf))], context);
  for (const product of bought) {
    if (left <= 0) break;
    const unread = await listedWith(conn, product, now).whereNull('facts_read_at').orderBy('registration').limit(left).pluck('registration');
    for (const registration of unread) await attempt(context, () => readRecord(registration, context));
    left -= unread.length;
  }
  return reads - left;
}

// ---- what is like ours and not ours ----

// Two names of one product: one begins with the other ("Navigator SC", "NAVIGATOR SC TERMITICIDE/INSECTICIDE").
const isNamed = (one, other) => Boolean(one && other) && (`${one} `.startsWith(`${other} `) || `${other} `.startsWith(`${one} `));

/** Each product we bought with the registrations like it that we do not carry and the owner has not decided about. */
async function likeOurs(spend, { conn, now }) {
  const [carried, pairs] = await Promise.all([
    conn('products_catalog').select('name', 'epa_reg_number'), // also what is switched off
    conn('approved_product_generics').select('generic_name'), // on or off: he has answered about these
  ]);
  const ours = new Set(carried.map((row) => epaKey(row.epa_reg_number)));
  // By name too: a catalog row can lack its EPA number.
  const known = [...pairs.map((pair) => pair.generic_name), ...carried.map((row) => row.name)].map(words);
  const found = [];
  for (const product of (await loadBought(conn, spend)).filter((row) => pcsOf(row).length)) {
    const rows = await listedWith(conn, product, now).whereRaw("jsonb_typeof(facts) = 'object'").orderBy('registration').select('registration', 'facts', 'asked_at', 'offers', 'offers_at');
    const like = rows.filter(({ registration, facts }) => !ours.has(registration) && isLike(product.facts, facts)
      && !facts.names.some((name) => known.some((one) => isNamed(words(name), one))))
      .map((row) => ({ ...row, saleName: saleNameOf(row.facts) })).filter((row) => row.saleName);
    found.push({ product, like });
  }
  return found;
}

const idOf = (registration) => `epa:${registration}`;
const askedOn = (row) => (row.asked_at ? new Date(row.asked_at).getTime() : 0);

/** Notes which new products are searched for now, so those left out when the day's searches run out go first tomorrow. */
async function markAsked(products, { conn, now }) {
  const asked = products.filter((product) => product.isNew).map((product) => product.epaReg);
  if (asked.length) await conn(TABLE).whereIn('registration', asked).update({ asked_at: now });
}

/** Reads today's share of EPA and returns what to look up on Google Shopping, for shopping.js. Never throws. */
async function toLookUp(loadSpend, { conn = dbModule, now = new Date(), read = readBounded, reads } = {}) {
  if (!priceScanNewProductsLive()) return [];
  let spend;
  try {
    spend = await loadSpend();
    const count = await readEpa(spend, { conn, now, read, reads });
    logger.info(`[price-scan] new products: ${count} EPA records read`);
  } catch (err) {
    logger.warn(`[price-scan] new products: today's EPA read stopped, the rest waits for tomorrow: ${err.message}`);
  }
  if (!spend) return [];
  try {
    const like = (await likeOurs(spend, { conn, now })).flatMap((one) => one.like).sort((a, b) => askedOn(a) - askedOn(b));
    return like.map(({ registration, saleName, facts, ...row }) => ({
      product_id: idOf(registration), name: saleName, productName: saleName, epaReg: registration, isNew: true,
      keyword: `${saleName} ${facts.ingredients[0].name}`.toLowerCase(), askToday: askedOn(row) < now.getTime() - ASK_AGAIN_MS,
    }));
  } catch (err) {
    logger.error(`[price-scan] new products were skipped: ${err.message}`);
    return [];
  }
}

/** Keeps what Google Shopping answered about a new product, beside its EPA record: never a price of ours. */
async function keepNewPrices(results, { conn = dbModule, now = new Date() } = {}) {
  let kept = 0;
  for (const { product, scan } of results) {
    const offers = scan.verified.map((offer) => ({
      delivered: offer.landedPrice, pack: offer.quantity, store: `${offer.seller_name}${ON_GOOGLE}`, rate: offer.landedPerUnit, per: offer.per, estimated: offer.shipping.basis === 'estimated',
    }));
    await conn(TABLE).where({ registration: product.epaReg }).update({ offers: JSON.stringify(offers), offers_at: now });
    kept += offers.length;
  }
  return kept;
}

/**
 * The cheapest new product for each one we bought, where it costs less delivered per ounce than the best price we have. One
 * strength on both sides, so an ounce does the same work. `priceOf(productId)`: that best price; `isCheaper`: find-prices.js's.
 */
async function cheaperThanOurs(spend, { conn, now, priceOf, isCheaper }) {
  const finds = [];
  const isKnownSeller = await loadKnownSellers(conn);
  for (const { product, like } of await likeOurs(spend, { conn, now })) {
    const price = priceOf(product.id);
    const offers = like.filter((row) => row.offers && new Date(row.offers_at) >= addETDays(now, -PRICE_DAYS))
      .flatMap((row) => row.offers.map((offer) => ({ ...offer, row, measure: packageMeasure({ container_size: offer.pack }) })));
    const [best] = offers.filter((offer) => isCheaper(offer, price)).sort((a, b) => a.rate - b.rate);
    if (!best) continue;
    const { row: { facts, registration, saleName }, delivered, pack, store, rate, per, estimated } = best;
    finds.push({
      product: product.name, found: saleName, registration, price, foundPrice: { delivered, pack, store, rate, per, estimated, checkSeller: !isKnownSeller(store.replace(ON_GOOGLE, '')) }, lessPct: 1 - best.rate / price.rate,
      same: facts.ingredients.map(({ name, pct }) => `${name} ${pct}%`).join(' + '), form: facts.form,
      pests: [shared(product.facts.pests, facts.pests), product.facts.pests.length], places: [shared(product.facts.sites, facts.sites), product.facts.sites.length],
      yearly: spend.get(product.id) * (1 - best.rate / price.rate),
    });
  }
  return finds.sort((a, b) => b.yearly - a.yearly).slice(0, TOP_FINDS);
}

/** What the Monday note names. Never throws: the rest of the note goes on without it. */
async function findNewProducts(spend, { conn = dbModule, now = new Date(), priceOf, isCheaper }) {
  if (!priceScanNewProductsLive()) return [];
  try {
    return await cheaperThanOurs(spend, { conn, now, priceOf, isCheaper });
  } catch (err) {
    logger.error(`[price-scan] new products are not in the note: ${err.message}`);
    return [];
  }
}

module.exports = { toLookUp, markAsked, keepNewPrices, findNewProducts, likeOurs, factsOf, isLike, saleNameOf };
