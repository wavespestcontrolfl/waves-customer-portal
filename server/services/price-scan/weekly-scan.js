// Autonomous daily vendor price scan (price-scan lane; owner 2026-12-28, weekly before). The piece that makes the
// lane RUN by itself: pick the products we spent the most on over the last 12 months
// (booked job cost or SiteOne invoices) that have a SiteOne baseline, scan the public competitors
// we have adapters for (DoMyOwn / Solutions / Keystone) for a cheaper published
// per-unit price, and stage ONE price-match draft in /admin/price-match. The owner is
// emailed a copy; the SiteOne rep (Mark) gets it only when the owner sends or forwards it.
//
// Layering: this module is pure orchestration + DB. The browser I/O is injected
// (scanner.runScanMany) so the assembly + opportunity mapping stay unit-tested, and
// a missing Playwright browser degrades to a clean skip rather than a crash.

const dbModule = require('../../models/db');
const logger = require('../logger');
const { runScanMany } = require('./scanner');
const { createDraft, emailOwnerNote, retireDrafts, DRAFTS_CHANGED } = require('./price-match-draft');
const { loadPastAsks, planAsks, withYearlySaving, answerKey } = require('./asks');
const { selectAdapterKey, getAdapter } = require('./adapters/registry');
const { quantityToOz, packAmount } = require('./extract');
const { isUnavailable } = require('./compare');
const { keepPrices } = require('./keep-prices');
const { recordRun } = require('./scan-runs');
const { getVendorLoginCredentials } = require('../vendor-credentials');
const { invoiceSpendByProduct } = require('./invoice-check');
const { genericsToScan } = require('./generic-check');
const { addETDays, etCalendarDaysUntil, etDateString, etParts } = require('../../utils/datetime-et');

// A pack size is only usable if it normalizes to oz — that's exactly what verifyMatch's
// size gate and the per-unit ($/oz) comparison need. In practice vendor_pricing.quantity
// is often the catalog placeholder "Each (1)" (the real size lives in
// products_catalog.container_size / unit_size_oz; the unit is split into
// vendor_pricing.unit). It cannot be compared, so it must NOT shadow a real size column, and
// neither may a count (countPack below). Returns the trimmed string when it parses, else null.
function realPackSize(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  return quantityToOz(s) != null ? s : null;
}

// The pack of something sold by the piece, compared per trap or station when no column states a weight or a volume. SiteOne's
// own count only: a bare number or "Each (1)" is the placeholder, and so is one piece when the catalog says a pack has more.
function countPack({ siteone_quantity: listed, container_size: catalog }) {
  const label = String(listed ?? catalog ?? '').trim();
  const pack = /[a-z]/i.test(label) ? packAmount(label) : null;
  return pack && !(pack.amount === 1 && packAmount(catalog)?.amount > 1) ? label : null;
}

// How many top-spend products to scan per run. Kept modest — each product is scraped
// across every scrapable vendor, so this bounds total live page loads.
const DEFAULT_LIMIT = Number(process.env.PRICE_SCAN_MAX_PRODUCTS) || 25;
const DAILY_LIMIT = 10;
const FIRST_DAY = new Date('2026-01-05T17:00:00Z'); // days are counted from here
const RUN_MINUTE = 5 * 60 + 45; // the daily check starts at 5:45am Eastern (scheduler.js)

// What the scheduled check runs as: the day it belongs to, and whether it carries the Monday note. A rerun after midnight still
// belongs to the day before, so it checks what that day's run missed and Tuesday's own run sends no second note.
function scheduledRun(now = new Date()) {
  const { hour, minute } = etParts(now);
  const day = hour * 60 + minute < RUN_MINUTE ? addETDays(now, -1) : now;
  // The quoted prices are checked by the scheduled run only: a scan started by hand is for new prices.
  const { savedSpecs, checkSavedPrices } = require('./saved-prices');
  return {
    day, scanTheRest: require('./progress').scanTheRest, monday: etParts(day).dayOfWeek === 1, tellBrokenQuotes: require('./quote-alert').tellBrokenQuotes, searchShopping,
    savedSpecs: (db, vendors) => savedSpecs(db, vendors, { isOnHost }),
    checkSavedPrices: (db, found) => checkSavedPrices({ conn: db, found }),
  };
}

// Everything we bought from SiteOne and its approved generics, looked up on Google Shopping (shopping.js). Last, so they only
// take the searches that are left: products we do not carry with the same ingredients (new-products.js).
async function searchShopping(db, generics) {
  const { runShopping, MAX_SEARCHES } = require('./shopping');
  const siteone = await vendorByName(db, 'SiteOne');
  const bought = await selectScanProducts(db, { limit: MAX_SEARCHES, siteoneId: siteone.id });
  const loadSpend = async () => rankingSpendByProduct(db, await db('products_catalog').where('active', true).pluck('id'));
  const newOnes = await require('./new-products').toLookUp(loadSpend, { conn: db });
  return runShopping([...generics, ...bought.map(({ product }) => product), ...newOnes], { conn: db });
}

// Every day checks the ten products we spend most on, and a share of the others: over four days, all of them, or
// over more when they do not fit in DEFAULT_LIMIT a run. `ranked` is biggest first.
function dayShare(ranked, now = new Date()) {
  const others = ranked.slice(DAILY_LIMIT);
  const turns = Math.max(4, Math.ceil(others.length / Math.max(1, DEFAULT_LIMIT - DAILY_LIMIT)));
  const turn = etCalendarDaysUntil(etDateString(now), FIRST_DAY) % turns;
  return [...ranked.slice(0, DAILY_LIMIT), ...others.filter((_, i) => i % turns === turn)].slice(0, DEFAULT_LIMIT);
}

// The spend a product ranks on: the material cost job costing booked for it over the last
// 12 months (owner 2026-11-20, *scan*). It replaced the hand-typed
// products_catalog.monthly_cost_estimate, which ranked a product we never applied first and
// left two we use weekly unscanned.
const SPEND_WINDOW_DAYS = 365;

// The codebase's canonical "live price" gate (see price_sync_control_layer): only
// operator-approved, active vendor_pricing rows. Critically this EXCLUDES the Hermes
// worker's `pending` rows, so an unapproved/auto-ingested URL never feeds the live
// browser and an unapproved price never becomes a SiteOne baseline.
const APPROVED_STATES = ['approved', 'auto_approved'];

// The storefronts we have a bespoke, search-capable adapter for. A vendor is only scanned
// if it's price_scraping_enabled AND resolves to one of these; everything else falls to the
// generic adapter (direct URL, no search), so it's not driven autonomously. Veseris is a
// LOGIN adapter — it additionally needs decrypted credentials attached (see LOGIN_ADAPTER_KEYS).
const SCRAPABLE_ADAPTER_KEYS = ['domyown', 'solutions', 'keystone', 'veseris', 'shopify', 'amazon', 'diypest', 'forestry', 'walmart'];

// Adapters that authenticate before scraping (account pricing). For these, the weekly scan
// decrypts the vendor's stored credentials and attaches them to the scan spec.
const LOGIN_ADAPTER_KEYS = new Set(['veseris']);

// Adapters that only run on curated product URLs (no keyword search). Exclude them
// from product specs lacking a curated URL so they never emit synthetic no_candidate
// skips that would mask real fetch_error outages in fetchFailureOf().
const CURATED_URL_ONLY_ADAPTER_KEYS = new Set(['walmart']);

const hostOf = (url) => {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch { return null; }
};
const baseHost = (h) => String(h || '').toLowerCase().replace(/^www\./, '');

// A scraped URL is only navigated if it's actually on the vendor's own host — a
// mis-mapped/foreign URL is dropped (the adapter then searches that vendor by name).
// `vendorWebsite` may be a full URL or a bare host.
function isOnHost(url, vendorWebsite) {
  const h = baseHost(hostOf(url));
  const e = baseHost(hostOf(vendorWebsite) || vendorWebsite);
  if (!h || !e) return false;
  return h === e || h.endsWith(`.${e}`);
}

// Look up a vendor row by case-insensitive name.
async function vendorByName(db, name) {
  return db('vendors').whereRaw('lower(name) = lower(?)', [name]).first();
}

// The competitor vendors to scan: price_scraping_enabled + active + backed by one of
// our bespoke adapters. DB-driven, so toggling vendors is a flag flip, not a deploy.
async function scrapableVendors(db) {
  const rows = await db('vendors')
    .where('price_scraping_enabled', true)
    .andWhere((b) => b.where('active', true).orWhereNull('active'))
    .select('id', 'name', 'website');
  return rows.filter((v) => {
    const key = selectAdapterKey({ name: v.name, url: v.website });
    if (!SCRAPABLE_ADAPTER_KEYS.includes(key)) return false;
    // An API adapter (e.g. amazon) is INERT until its credentials are configured — skip
    // it rather than burn a guaranteed-empty fetch every run before access is granted.
    // Once the env creds are set, isConfigured() flips true and Amazon joins the scan
    // automatically — no code change needed.
    const adapter = getAdapter(key);
    if (typeof adapter.isConfigured === 'function' && !adapter.isConfigured()) return false;
    return true;
  });
}

// PURE: a baseline DB row + the competitor vendor list -> { product, vendors, spend }
// for scanProduct/runScanMany. `quantity` is the pack we compare on — prefer
// SiteOne's own pack string, then catalog container_size, then numeric unit_size_oz.
// Each vendor's URL (host-validated, optional) is looked up in urlByVendorId; without
// one the adapter searches that vendor by name. `spend` is the product's booked material
// cost over the last 12 months (bookedSpendByProduct).
function toScanSpec(row, vendors = [], urlByVendorId = null, spend = 0) {
  // Prefer SiteOne's own pack, but only when it's a REAL size — "Each (1)" must fall
  // through to the structured catalog size (container_size, then unit_size_oz) instead of
  // shadowing it, otherwise the scanner can't size-match or compute $/oz.
  const siteonePack = realPackSize(row.siteone_quantity);
  const quantity = siteonePack
    || realPackSize(row.container_size)
    || (row.unit_size_oz ? `${Number(row.unit_size_oz)} oz` : null)
    || countPack(row);
  const product = {
    product_id: row.id,
    name: row.name,
    productName: row.name,
    vendorProductName: row.name, // the search query when there's no direct URL
    epaReg: row.epa_reg_number || null,
    quantity,
    baseline: {
      vendor: 'SiteOne',
      price: Number(row.siteone_price),
      quantity: siteonePack || quantity,
    },
  };
  const vlist = (vendors || [])
    .map((v) => ({
      vendor_id: v.id,
      name: v.name,
      website: v.website || null, // storefront base — the generic Shopify adapter needs it
      url: (urlByVendorId && urlByVendorId.get && urlByVendorId.get(v.id)) || null,
    }))
    .filter((v) => {
      const key = selectAdapterKey({ name: v.name, website: v.website });
      if (!CURATED_URL_ONLY_ADAPTER_KEYS.has(key)) return true;
      const adapter = getAdapter(key);
      return typeof adapter.hasUsableUrl === 'function' ? adapter.hasUsableUrl(v.url) : Boolean(v.url);
    });
  return { product, vendors: vlist, spend: Number(spend) || 0 };
}

// Each product's booked material cost over the last 12 months (the 365 ET calendar days
// ending today; a visit dated after today is not booked use yet): the product lines job costing
// wrote on each visit's job_costs row (job-costing.js calcProductsCost -> products_used
// [{ product_id, line, ... }]). Reading the booked lines keeps job costing's rules in one
// place: an inventory movement's cost first, else the application priced per unit, and no
// cost for an amount the completion refused. So the scan ranks on the same cost the job-cost
// reports show. Map product_id -> spend.
async function bookedSpendByProduct(db, productIds, { now = new Date() } = {}) {
  const spend = new Map();
  if (!productIds || !productIds.length) return spend;
  const since = etDateString(addETDays(now, 1 - SPEND_WINDOW_DAYS));
  const today = etDateString(now);
  const productOf = "line.value ->> 'product_id'";
  const rows = await db('job_costs as jc')
    // A row whose products_used is not an array (a hand-entered job cost) has no lines.
    .joinRaw("cross join lateral jsonb_array_elements(case when jsonb_typeof(jc.products_used) = 'array' then jc.products_used else '[]'::jsonb end) as line(value)")
    .where('jc.service_date', '>=', since)
    .where('jc.service_date', '<=', today)
    .whereRaw("jsonb_typeof(line.value -> 'line') = 'number'")
    .whereIn(db.raw(productOf), productIds.map(String))
    .groupByRaw(productOf)
    .select(db.raw(`${productOf} as product_id`), db.raw("sum((line.value ->> 'line')::numeric) as spend"));
  for (const r of rows) spend.set(r.product_id, Math.round(Number(r.spend) * 100) / 100);
  return spend;
}

// What a product ranks on: the larger of its booked job cost and its SiteOne invoice dollars over the last 12 months
// (owner plan 2026-12-23: rank by invoice dollars, not only booked cost). The larger, not the sum: both count the same
// purchase, once when it is bought and once when it is used.
async function rankingSpendByProduct(db, productIds) {
  const [booked, invoiced] = await Promise.all([bookedSpendByProduct(db, productIds), invoiceSpendByProduct(db)]);
  return new Map(productIds.map((id) => [id, Math.max(booked.get(id) || 0, invoiced.get(id) || 0)]));
}

// Attach decrypted login credentials to the spec vendors that use a login adapter (Veseris).
// Resolves each vendor's creds ONCE (cached by vendor_id). A vendor with no usable creds is
// left without — base.js then skips it cleanly (login_required) rather than scraping a gated,
// unpriced session. Injectable getCreds for tests.
async function attachLoginCredentials(db, specs, deps = {}) {
  const getCreds = deps.getVendorLoginCredentials || getVendorLoginCredentials;
  const cache = new Map();
  for (const spec of specs || []) {
    for (const v of (spec.vendors || [])) {
      if (!LOGIN_ADAPTER_KEYS.has(selectAdapterKey({ name: v.name, url: v.url }))) continue;
      if (!cache.has(v.vendor_id)) {
        let creds = null;
        try { creds = await getCreds(db, v.vendor_id); } catch (err) { creds = null; }
        cache.set(v.vendor_id, creds);
      }
      const creds = cache.get(v.vendor_id);
      if (creds && creds.password && (creds.username || creds.email)) v.credentials = creds;
    }
  }
}

// PURE: dedup baseline rows to one per product (caller orders by recency so the first
// row per product wins), rank by spend (then SiteOne price), take the top
// `limit`, and shape each into a scan spec. A product with no spend in the
// window is not scanned. `urlByProduct` is a Map of product_id -> Map(vendor_id -> url);
// `spendByProduct` is a Map of product_id -> spend (rankingSpendByProduct).
function assembleScanSpecs(baselineRows, urlByProduct, { limit = DEFAULT_LIMIT, day, vendors = [], spendByProduct = new Map() } = {}) {
  const byProduct = new Map();
  for (const r of baselineRows || []) if (!byProduct.has(r.id)) byProduct.set(r.id, r);
  const spendOf = (r) => Number(spendByProduct.get(r.id)) || 0;
  const ranked = [...byProduct.values()].filter((r) => spendOf(r) > 0).sort((a, b) => (
    spendOf(b) - spendOf(a)
    || (Number(b.siteone_price) || 0) - (Number(a.siteone_price) || 0)
  ));
  const specs = ranked.map((r) => toScanSpec(
    r, vendors, urlByProduct && urlByProduct.get ? urlByProduct.get(r.id) : null, spendOf(r),
  ));
  const eligible = vendors.length ? specs.filter((s) => s.vendors.length > 0) : specs;
  return day ? dayShare(eligible, day) : eligible.slice(0, Math.max(0, limit));
}

// Each scrapable vendor's APPROVED, on-host product URL: product_id -> Map(vendor_id -> url).
async function loadProductUrls(db, ids, vendors) {
  const vendorById = new Map((vendors || []).map((v) => [v.id, v]));
  const vendorIds = [...vendorById.keys()];
  const urlByProduct = new Map(); // product_id -> Map(vendor_id -> url)
  if (vendorIds.length && ids.length) {
    const rows = await db('vendor_pricing')
      .whereIn('vendor_id', vendorIds)
      .andWhere('is_active', true)
      .whereIn('approval_status', APPROVED_STATES) // never hand a pending/unapproved URL to the browser
      .whereIn('product_id', ids)
      .whereNotNull('vendor_product_url')
      .select('product_id', 'vendor_id', 'vendor_product_url');
    for (const r of rows) {
      const v = vendorById.get(r.vendor_id);
      if (!v || !isOnHost(r.vendor_product_url, v.website)) continue; // per-vendor host validation
      if (!urlByProduct.has(r.product_id)) urlByProduct.set(r.product_id, new Map());
      const pm = urlByProduct.get(r.product_id);
      if (!pm.has(r.vendor_id)) pm.set(r.vendor_id, r.vendor_product_url);
    }
  }
  return urlByProduct;
}

// The approved generics of what we bought, to be priced at the same stores. A generic is a swap, not the same product: it has no
// SiteOne price to match and never becomes an ask (`isGeneric`). Its price is only kept (keep-prices.js). As many as the owner approved: they take no product's turn.
async function selectGenericSpecs(db, { siteoneSpecs, vendors, given = {} }) {
  if (given.specs) return given.genericSpecs || []; // a run told what to scan scans just that
  try {
    const ids = await db('approved_product_generics').whereNotNull('product_id').distinct().pluck('product_id');
    const already = new Set(siteoneSpecs.map((spec) => spec.product.product_id));
    const products = (await genericsToScan(db, await rankingSpendByProduct(db, ids))).filter((product) => !already.has(product.id));
    const urls = await loadProductUrls(db, products.map((product) => product.id), vendors);
    return products.map((product) => toScanSpec(product, vendors, urls.get(product.id)))
      .map((spec) => ({ ...spec, product: { ...spec.product, baseline: null, isGeneric: true } })).filter((spec) => spec.vendors.length);
  } catch (err) {
    logger.error(`[price-scan] the generics could not be picked: ${err.message}`);
    return [];
  }
}

// The price an ask to the rep starts from is SiteOne's as we last read it signed in, not an older saved one. When the
// readings cannot be read the saved price stands.
async function withTodaysPrice(db, rows, now = new Date()) {
  try {
    const catalog = await require('../purchase-receipts/product-matcher').loadMatchCatalog(db);
    const read = await require('./find-prices').siteOneReader(catalog, { conn: db, now });
    return rows.map((row) => {
      const { price } = read({ ...row, vendor_name: 'SiteOne', price: row.siteone_price, price_read_at: row.price_read_at || 0 });
      return { ...row, siteone_price: price };
    });
  } catch (err) {
    logger.error(`[price-scan] SiteOne's own readings could not be used, saved prices stand: ${err.message}`);
    return rows;
  }
}

// Fetch the products that have an APPROVED SiteOne baseline, their booked spend + each
// scrapable vendor's APPROVED, on-host product URL, then assemble scan specs. Wrapped so
// a schema surprise degrades to an empty list (the cron logs zero rather than crashing).
async function selectScanProducts(db, { limit = DEFAULT_LIMIT, day, siteoneId, vendors = [] } = {}) {
  try {
    const baselineRows = await db('products_catalog as pc')
      .join('vendor_pricing as so', 'so.product_id', 'pc.id')
      .leftJoin('price_snapshots', 'price_snapshots.id', 'so.latest_snapshot_id')
      .where('so.vendor_id', siteoneId)
      .andWhere('so.price', '>', 0)
      .andWhere('so.is_active', true)
      .whereIn('so.approval_status', APPROVED_STATES) // never baseline off an unapproved/pending price
      .andWhere((b) => b.where('pc.active', true).orWhereNull('pc.active'))
      .select(
        'pc.id', 'pc.name', 'pc.epa_reg_number', 'pc.formulation',
        'pc.container_size', 'pc.unit_size_oz',
        'so.price as siteone_price', 'so.quantity as siteone_quantity', 'so.unit as siteone_unit',
        'so.product_id', 'so.quantity', 'so.vendor_sku', 'so.vendor_product_url', 'so.availability_status',
        db.raw(`${require('./invoice-check').readAtSql('so')} as price_read_at`),
      )
      .orderBy('so.last_checked_at', 'desc'); // most-recent SiteOne row wins the per-product dedup

    const ids = [...new Set(baselineRows.map((r) => r.id))];
    const spendByProduct = await rankingSpendByProduct(db, ids);
    const urlByProduct = await loadProductUrls(db, ids, vendors);
    return assembleScanSpecs(await withTodaysPrice(db, baselineRows), urlByProduct, { limit, day, vendors, spendByProduct });
  } catch (err) {
    logger.error(`[price-scan] product selection failed: ${err.message}`);
    return [];
  }
}

// PURE: a scan result -> a composeMarkEmail match, or null when it isn't a real
// opportunity. createDraft re-applies the proof / per-unit / positive-savings gates,
// so this only needs to forward the winning competitor against the SiteOne baseline.
function opportunityToMatch(product, scan) {
  const opp = scan && scan.opportunity;
  if (!opp || !opp.isOpportunity || !opp.best || !opp.baseline) return null;
  const best = opp.best;
  return {
    product: product.name,
    epaReg: product.epaReg || null,
    baseline: {
      vendor: opp.baseline.vendor || 'SiteOne',
      price: Number(opp.baseline.price),
      quantity: opp.baseline.quantity,
      shipping: opp.baseline.shipping || null,
    },
    competitor: {
      vendor: best.vendor || 'competitor',
      price: Number(best.price),
      quantity: best.quantity,
      source_url: best.source_url,
      name: best.name || null,
      // DELIVERED basis the opportunity was ranked on (price + shipping). Carried so the
      // email / owner copy show the same numbers the scan decided on; an 'estimated'
      // basis stays labelled all the way to the email line.
      shipping: best.shipping || null,
      landedPrice: best.landedPrice != null ? Number(best.landedPrice) : null,
      ...(best.seller_name ? { seller_name: best.seller_name } : {}),
    },
  };
}

// Aggregate per-vendor outcomes across a batch — verified candidates vs skip reasons
// — so a 0-opportunity run is explainable ("DoMyOwn matched 3, none cheaper" vs
// "Solutions matched 0 — search isn't resolving" vs "Keystone blocked").
function tallyBreakdown(results) {
  const scans = (results || []).filter((r) => r && !r.error).map((r) => ({ verified: [], otherPacks: [], skipped: [], ...r.scan }));
  const vendors = {};
  const of = ({ vendor = 'unknown' }) => { vendors[vendor] ||= { verified: 0, skipped: {} }; return vendors[vendor]; };
  const add = (tally, key) => { tally[key] = (tally[key] || 0) + 1; };
  scans.flatMap((scan) => scan.verified).forEach((v) => add(of(v), 'verified'));
  // A product with no size of its own has its first pack in both lists: one offer, one price.
  const isListed = (scan, pack) => scan.verified.some((v) => v.source_url === pack.source_url && v.quantity === pack.quantity);
  scans.flatMap((scan) => scan.otherPacks.filter((pack) => !isListed(scan, pack))).forEach((p) => add(of(p), 'otherPacks'));
  scans.flatMap((scan) => scan.skipped).forEach((s) => add(of(s).skipped, s.reason));
  const matched = scans.filter((scan) => scan.verified.length);
  return { vendors, productsMatched: matched.length, verifiedTotal: matched.reduce((sum, scan) => sum + scan.verified.length, 0) };
}

// Heuristic: did the batch fail because the headless browser isn't available in this
// environment (no playwright package / no chromium binary)? Then it's a clean skip,
// not an error to alarm on.
function isBrowserUnavailable(err) {
  return /playwright|chromium|browser|executable|launch|ENOENT/i.test((err && err.message) || '');
}

// Skip reasons scanProduct (scanner.js) writes when the FETCH itself failed: the
// adapter threw (a closed page, a dead browser, a timeout, an HTTP error, a login
// failure). The other reasons are real vendor answers and are NOT fetch failures:
//   no_candidate  the adapter ran and found nothing (not found / no price)
//   unverified    a price came back but failed the name / EPA / size gate
//   non_usd       a price came back in another currency
//   no_proof_url  a price came back without a product URL
const FETCH_CLASS_SKIP_REASONS = Object.freeze(['fetch_error', 'shape_changed']);

// A run is degraded when at least this share of the evaluated products got no
// usable vendor answer because of fetch / browser failures.
const DEGRADED_FAILURE_SHARE = 0.5;

// Why one product ended with no usable vendor result, or null when it did get one.
//   - the whole product threw (r.error), or
//   - no vendor gave a verified entry AND every skipped reason is fetch-class
//     (a product with zero vendors, or any real "not found" answer, is not a failure).
// PURE.
function fetchFailureOf(r) {
  if (!r) return null;
  if (r.error) return { reason: 'error', detail: String((r.error && r.error.message) || r.error).slice(0, 160) };
  const scan = r.scan || {};
  const verified = scan.verified || [];
  const skipped = scan.skipped || [];
  if (verified.length || !skipped.length) return null;
  if (!skipped.every((s) => FETCH_CLASS_SKIP_REASONS.includes(s.reason))) return null;
  return { reason: 'fetch_failed', detail: String(skipped[0].detail || skipped[0].reason).slice(0, 160) };
}

// PURE: the products that ended with no usable vendor result, and whether that is
// enough of the run to call it degraded.
function classifyFetchFailures(results, evaluated) {
  const failedProducts = [];
  for (const r of results || []) {
    const f = fetchFailureOf(r);
    if (f) failedProducts.push({ product: (r.product && (r.product.name || r.product.productName)) || null, ...f });
  }
  const total = Number.isFinite(evaluated) && evaluated > 0 ? evaluated : (results || []).length;
  const degraded = total > 0 && failedProducts.length / total >= DEGRADED_FAILURE_SHARE;
  return { failedProducts, degraded };
}

// Watch for SIGTERM / SIGINT while a scan runs. A deploy sends SIGTERM and the
// server's own shutdown() exits the process soon after, killing Chromium under the
// scan; every remaining fetch then fails. This only OBSERVES the signal (process.once;
// it never replaces the server's shutdown handler). If nothing else listens for the
// signal, the default behavior (exit) is restored by re-raising it, so adding this
// listener can never make a script ignore Ctrl-C. dispose() removes the listeners.
function watchInterrupt(proc = process) {
  const state = { signal: null };
  const handlers = ['SIGTERM', 'SIGINT'].map((sig) => {
    const fn = () => {
      state.signal = state.signal || sig;
      if (proc.listenerCount(sig) === 0) proc.kill(proc.pid, sig);
    };
    proc.once(sig, fn);
    return [sig, fn];
  });
  return {
    get signal() { return state.signal; },
    dispose() { for (const [sig, fn] of handlers) proc.removeListener(sig, fn); },
  };
}

// The reasons runWeeklyScan returns with ok:false that mean the scan did NOT do its
// job and the cron must record a failure. browser_unavailable / vendors_missing /
// no_scrapable_vendors are environment or config states and stay clean skips.
const FAILED_SCAN_REASONS = Object.freeze(['interrupted', 'degraded', 'scan_error']);

// Shared by the daily cron, the catch-up cron and the admin manual run: call it
// inside runExclusive with the runWeeklyScan result. A failed scan throws, so
// job_health records 'failed' with a clear last_error (reason + counts) instead of
// 'success'. Returns the result when it is fine.
function throwIfScanFailed(result) {
  if (!result || result.ok !== false || !FAILED_SCAN_REASONS.includes(result.reason)) return result;
  const parts = [];
  if (Number.isFinite(result.evaluated)) parts.push(`${result.evaluated} products evaluated`);
  if (Number.isFinite(result.fetchFailed)) parts.push(`${result.fetchFailed} with fetch failures`);
  if (Number.isFinite(result.scanned)) parts.push(`${result.scanned} scanned`);
  if (result.signal) parts.push(`got ${result.signal}`);
  if (result.draftId) parts.push(`draft ${result.draftId} staged`);
  const first = result.error
    || (Array.isArray(result.failedProducts) && result.failedProducts[0] && result.failedProducts[0].detail);
  if (first) parts.push(`first error: ${String(first).slice(0, 120)}`);
  throw new Error(`price scan ${result.reason}: ${parts.join(', ')}`);
}

// Run one scan. Returns a summary; never throws. deps are injectable for tests:
//   { db, scanMany, createDraft, keepPrices, selectSpecs, scrapableVendors, vendorByName, specs,
//     genericSpecs, vendors, pastAsks, limit, selectOnly, day, monday, tellBrokenQuotes, searchShopping, savedSpecs, checkSavedPrices, scanTheRest }   (day, monday: scheduledRun)
async function runWeeklyScan(opts = {}) {
  const db = opts.db || dbModule;
  const scanMany = opts.scanMany || runScanMany;
  const create = opts.createDraft || createDraft;
  const resolveVendor = opts.vendorByName || vendorByName;
  await opts.tellBrokenQuotes?.({ conn: db });

  const siteone = await resolveVendor(db, 'SiteOne');
  if (!siteone) {
    logger.warn('[price-scan] scan skipped — SiteOne vendor row missing');
    return { ok: false, reason: 'vendors_missing', evaluated: 0 };
  }
  const vendors = opts.vendors || await (opts.scrapableVendors || scrapableVendors)(db);
  if (!vendors.length) {
    logger.warn('[price-scan] scan skipped — no scrapable competitor vendors enabled');
    return { ok: false, reason: 'no_scrapable_vendors', evaluated: 0 };
  }

  const specs = opts.specs || await (opts.selectSpecs || selectScanProducts)(db, { limit: opts.limit, day: opts.day, siteoneId: siteone.id, vendors });
  const genericSpecs = await selectGenericSpecs(db, { siteoneSpecs: specs, vendors, given: opts });

  // Verification mode: prove the selection without launching the browser.
  if (opts.selectOnly) {
    logger.info(`[price-scan] scan (select-only): ${specs.length} products x ${vendors.length} vendors (${vendors.map((v) => v.name).join(', ')})`);
    return { ok: true, selectOnly: true, evaluated: specs.length, vendors: vendors.map((v) => v.name), products: specs.map((s) => s.product.name), generics: genericSpecs.map((s) => s.product.name) };
  }
  const { savedSpecs, checkSavedPrices, scanTheRest } = { ...NO_SAVED, ...opts };
  const savedAgain = await savedSpecs(db, vendors); // needs no SiteOne price to compare with
  if (![...specs, ...genericSpecs, ...savedAgain].length) {
    logger.info('[price-scan] scan: no products with an approved SiteOne baseline to scan');
    await checkSavedPrices(db, []); // SiteOne's are read without a store page
    await noteAlone(db, opts);
    return { ok: true, evaluated: 0, scanned: 0, opportunities: 0, draftId: null, vendors: vendors.map((v) => v.name) };
  }

  // From here the browser runs. Observe SIGTERM / SIGINT for the whole scan so a deploy
  // that kills Chromium mid-run is recorded as interrupted, not as an empty success.
  const interrupt = watchInterrupt();
  try {
    return await scanAndStage({ db, scanMany, create, specs, genericSpecs, savedAgain, vendors, opts: { ...opts, checkSavedPrices, scanTheRest }, interrupt });
  } finally {
    interrupt.dispose();
  }
}

// The sellers that really answered this run, by product: a price we could compare with SiteOne's, or sold out. Anything
// else (a failed fetch, a blocked page, no price or size found) says nothing, so an open ask from that seller stays.
function answeredSellers(results) {
  return new Set(results.flatMap(({ product, scan }) => {
    const { baseline, ranked = [] } = scan?.opportunity || {};
    const answers = [...(baseline?.landedPerUnit != null ? ranked : []), ...(scan?.verified || []).filter((entry) => isUnavailable(entry))];
    return answers.map((entry) => answerKey(product?.name, entry.vendor));
  }));
}

// Stage this run's list as THE open draft, replacing the one still waiting. Nothing new worth asking and nothing
// outdated on it: nothing changes.
async function stageAsks({ db, create, matches, results, pastAsks, note }) {
  const past = pastAsks || await loadPastAsks(db);
  const { duplicates, top, rest, retire } = planAsks(matches, past, answeredSellers(results));
  const openIds = past.open.map((draft) => draft.id);
  if (retire) await retireDrafts(db, openIds);
  if (!top.length) {
    logger.info('[price-scan] scan: no new ask worth staging (already asked, or under $50 a year)');
    return { duplicates, draftId: null, includedCount: 0 };
  }
  const row = await create(db, top, { rest, note, replaces: openIds });
  return { duplicates, draftId: row ? row.id : null, includedCount: row ? row.included_count : 0 };
}

// A draft sent or dismissed while the list was planned: plan once more from what is true now.
async function stageAsksOnce(args) {
  try {
    return await stageAsks(args);
  } catch (err) {
    if (err.code !== DRAFTS_CHANGED) throw err;
    return stageAsks({ ...args, pastAsks: null });
  }
}

// What we overpaid, what went up and the owner's list (my-list.js). A scan never fails because the note could not be made.
async function loadNote(db, opts) {
  if (!opts.monday) return [];
  try {
    return await (opts.mondayNote || require('./my-list').mondayNote)({ conn: db });
  } catch (err) {
    logger.error(`[price-scan] the Monday note could not be made: ${err.message}`);
    return [];
  }
}

// One Monday email: the note rides on the new list, or goes alone when there is none. Only Monday's scheduled run has it
// (`opts.monday`), and not when it failed: that one is run again.
async function stageWithNote({ db, create, matches, results, opts, failure }) {
  const note = failure ? [] : await loadNote(db, opts);
  const staged = await stageAsksOnce({ db, create, matches, results, pastAsks: opts.pastAsks, note });
  if (!staged.draftId) await (opts.emailNote || emailOwnerNote)(note);
  return staged;
}

// A week with nothing to search still has invoices and a list to tell about.
async function noteAlone(db, opts) {
  await (opts.emailNote || emailOwnerNote)(await loadNote(db, opts));
}

// What the run found: per-vendor diagnostics, which make a 0-opportunity run interpretable, and the proven prices, kept for later.
async function whatWasFound(db, results, opts) {
  const { productsMatched, verifiedTotal, vendors: vendorBreakdown } = tallyBreakdown(results);
  const pricesKept = await (opts.keepPrices || keepPrices)(results, { conn: db });
  await (opts.recordRun || recordRun)(vendorBreakdown, { conn: db });
  await opts.checkSavedPrices(db, results);
  await opts.searchShopping?.(db, results.map(({ product }) => product).filter((product) => product?.isGeneric));
  return { productsMatched, verifiedTotal, vendorBreakdown, pricesKept };
}

// Only the scheduled run reads the saved prices again, and carries on where an earlier run of its day stopped (scheduledRun).
const NO_SAVED = {
  savedSpecs: async () => [], checkSavedPrices: async () => null,
  scanTheRest: (specs, { scanMany, scanOptions }) => scanMany(specs, scanOptions),
};

async function scanAndStage({ db, scanMany, create, specs, genericSpecs, savedAgain, vendors, opts, interrupt }) {
  // Decrypt + attach login credentials for any login-adapter vendors (Veseris account pricing).
  await (opts.attachLoginCredentials || attachLoginCredentials)(db, [...specs, ...genericSpecs, ...savedAgain], opts);

  let found;
  try {
    found = await opts.scanTheRest([...specs, ...genericSpecs, ...savedAgain], {
      scanMany, conn: db, day: opts.day, scanOptions: { headless: true },
      isFailed: ({ reason }) => FETCH_CLASS_SKIP_REASONS.includes(reason),
      isStopping: () => Boolean(interrupt.signal), // the browser may close under a page
    });
  } catch (err) {
    await opts.checkSavedPrices(db, []); // SiteOne's are read without this browser
    if (interrupt.signal) {
      logger.error(`[price-scan] scan interrupted by ${interrupt.signal}: ${err.message}`);
      return { ok: false, reason: 'interrupted', signal: interrupt.signal, evaluated: specs.length, error: err.message };
    }
    const reason = isBrowserUnavailable(err) ? 'browser_unavailable' : 'scan_error';
    logger[reason === 'browser_unavailable' ? 'warn' : 'error'](`[price-scan] scan aborted (${reason}): ${err.message}`);
    return reason === 'scan_error'
      ? { ok: false, reason, evaluated: specs.length, error: String(err.message).slice(0, 200) }
      : { ok: false, reason, evaluated: specs.length };
  }

  const results = found.filter(({ product }) => !product?.isGeneric && !product?.savedRowId); // a page read again is no ask
  const summary = { evaluated: specs.length, generics: genericSpecs.length, scanned: 0, opportunities: 0, errors: 0, duplicates: 0 };
  const matches = [];
  const spendOf = new Map(specs.map((spec) => [spec.product.name, spec.spend]));
  for (const r of results) {
    if (r.error) {
      summary.errors += 1;
      logger.warn(`[price-scan] scan failed for ${r.product && r.product.name}: ${r.error.message}`);
      continue;
    }
    summary.scanned += 1;
    const match = opportunityToMatch(r.product, r.scan);
    if (match) { matches.push(withYearlySaving(match, spendOf.get(match.product))); summary.opportunities += 1; }
  }

  Object.assign(summary, await whatWasFound(db, found, opts));

  // Was this a real scan? A run the process signal cut short, or one where half the
  // products got no usable vendor answer because the fetches failed, is a failed run
  // even though scanMany returned. Fresh matches are still staged below.
  // The products and their generics each count for themselves: one group that went well does not hide that the other failed.
  const reads = [classifyFetchFailures(results, specs.length), classifyFetchFailures(found.filter((r) => r.product?.isGeneric), genericSpecs.length)];
  const failedProducts = reads.flatMap((read) => read.failedProducts);
  const degraded = reads.some((read) => read.degraded);
  summary.fetchFailed = failedProducts.length;
  const failure = interrupt.signal ? 'interrupted' : (degraded ? 'degraded' : null);

  const { duplicates, draftId, includedCount } = await stageWithNote({ db, create, matches, results, opts, failure });
  summary.duplicates = duplicates;
  logger.info(`[price-scan] scan: ${summary.evaluated} eval, ${summary.scanned} scanned, ${summary.productsMatched} matched, ${summary.opportunities} opps, ${summary.duplicates} dup, ${summary.errors} err, ${summary.fetchFailed} fetch-failed, ${summary.pricesKept} prices kept -> draft ${draftId || 'none'} (${includedCount} items)${failure ? ` [${failure}${interrupt.signal ? ` by ${interrupt.signal}` : ''}]` : ''}; per-vendor=${JSON.stringify(summary.vendorBreakdown)}`);
  if (failure) {
    return { ok: false, reason: failure, ...(interrupt.signal ? { signal: interrupt.signal } : {}), ...summary, draftId, includedCount, failedProducts };
  }
  return { ok: true, ...summary, draftId, includedCount };
}

module.exports = {
  runWeeklyScan,
  dayShare,
  scheduledRun,
  selectScanProducts,
  selectGenericSpecs,
  assembleScanSpecs,
  toScanSpec,
  bookedSpendByProduct,
  rankingSpendByProduct,
  SPEND_WINDOW_DAYS,
  opportunityToMatch,
  tallyBreakdown,
  isBrowserUnavailable,
  fetchFailureOf,
  classifyFetchFailures,
  watchInterrupt,
  throwIfScanFailed,
  FETCH_CLASS_SKIP_REASONS,
  FAILED_SCAN_REASONS,
  DEGRADED_FAILURE_SHARE,
  isOnHost,
  attachLoginCredentials,
  LOGIN_ADAPTER_KEYS,
  scrapableVendors,
  vendorByName,
  SCRAPABLE_ADAPTER_KEYS,
  APPROVED_STATES,
  DEFAULT_LIMIT,
};
