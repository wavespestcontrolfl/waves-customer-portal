// Scanner engine: orchestrate a vendor price scan for one product. For each
// vendor it drives that vendor's adapter to fetch a candidate price, verifies
// the candidate against the product spec (verifyMatch trust gate), ranks the
// verified candidates against the SiteOne baseline (compare.findOpportunity),
// and shapes them into the items keep-prices.js stores.
//
// The Playwright I/O lives in the adapters and is injected here as
// `deps.fetchCandidate`, so this orchestration — and the proof-of-price gating —
// stay pure and unit-tested. The live browser wiring is in runScan().

const { verifyMatch, isSameProduct, bestPerSize, deriveNormalizedUnitPrice, packAmount, basisOf } = require('./extract');
const { findOpportunity, isUnavailable } = require('./compare');
const { selectAdapterKey, getAdapter } = require('./adapters/registry');

// Tags every scanner-reported price so it's distinguishable from manual / feed /
// api prices downstream. Matches the worker's SOURCE_TYPE.
const SOURCE_TYPE = 'hermes_price_report';

// A scraped price is only worth landing in the review queue / emailing to Mark
// if it carries PROOF: the vendor product URL it was read from. No URL -> no ask.
function hasProof(candidate) {
  const url = candidate && candidate.source_url;
  return typeof url === 'string' && /^https?:\/\/\S+/i.test(url.trim());
}

const vendorLabel = (vendor) => (vendor && (vendor.name || vendor.vendor_id)) || 'unknown-vendor';
const ERROR_SKIP_REASONS = Object.freeze({
  VENDOR_BLOCKED: 'blocked',
  SHAPE_CHANGED: 'shape_changed',
});

// Shape one VERIFIED candidate into a /report item. Returns null when the
// candidate lacks proof, a usable price, or a vendor id — so a proofless or
// junk price can never reach the review queue. PURE.
function buildReportItem(product, candidate) {
  if (!product || !candidate) return null;
  if (!hasProof(candidate)) return null;
  // USD only — the review queue + best_price are bare USD amounts, and the
  // worker rejects non-USD anyway. Never shape a non-USD price into an item.
  if ((candidate.currency || 'USD').toUpperCase() !== 'USD') return null;
  const price = Number(candidate.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const vendorId = candidate.vendor_id || candidate.vendorId;
  if (!vendorId) return null;

  const availabilityStatus = candidate.availability || candidate.availability_status || 'unknown';
  // Only buyable prices feed the best-price approval path. An out_of_stock /
  // backorder match is real but not a price to undercut to.
  if (isUnavailable({ availability_status: availabilityStatus })) return null;

  // ONLY the scraped size — never borrow product.quantity (the expected size).
  // A name+EPA match (verifyMatch sizeKnown=false) can be a different pack;
  // borrowing the expected size would fabricate a unit price. A pack we cannot
  // read is not reported: only its total could be compared. A count ("12 count")
  // is a pack too, but has no price per ounce.
  const quantity = candidate.quantity || null;
  if (!packAmount(quantity)) return null;

  return {
    vendor_id: vendorId,
    product_id: product.product_id || product.id || null,
    vendor_sku: candidate.vendor_sku || null,
    // The proof link. Worker stores the full URL in price_snapshots.source_url.
    source_url: candidate.source_url.trim(),
    price: Math.round(price * 100) / 100,
    currency: (candidate.currency || 'USD').toUpperCase(),
    // Public scrapers report public pricing; the logged-in Veseris adapter (PR2b)
    // overrides this to 'account'.
    price_type: candidate.price_type || 'public',
    availability_status: availabilityStatus,
    quantity,
    normalized_unit_price: deriveNormalizedUnitPrice(price, quantity),
    source_type: SOURCE_TYPE,
  };
}

// The other pack sizes of a page that is this product. Only kept (keep-prices.js), for the screens that compare per ounce: the
// ask to SiteOne's rep stays one item in one size (owner 2026-12-29).
function provenPacks({ other_packs: packs = [] }, product) {
  const per = basisOf(product);
  return bestPerSize(packs.filter((pack) => hasProof(pack) && packAmount(pack.quantity)?.per === per && isSameProduct(pack, product)));
}

// Scan one product across vendors. Returns verified candidates, the
// opportunity vs the SiteOne baseline, and a skip ledger (so a silently-dropped
// vendor is always explained, never invisible).
//
//   product: { name, productName, vendorProductName?, epaReg?, packSizeValue?,
//              packSizeUnit?, quantity?, product_id?, baseline? }
//   vendors: [{ vendor_id, name?, host?, url?, searchUrl? }]
//   deps.fetchCandidate(adapter, vendor, product) -> candidate | null  (injected I/O)
async function scanProduct(product, vendors, deps = {}) {
  const fetchCandidate = deps.fetchCandidate;
  if (typeof fetchCandidate !== 'function') {
    throw new Error('scanProduct requires deps.fetchCandidate (the Playwright I/O)');
  }
  const verified = [];
  const skipped = [];
  const otherPacks = [];

  for (const vendor of vendors || []) {
    const adapter = getAdapter(selectAdapterKey(vendor));
    let candidate;
    try {
      candidate = await fetchCandidate(adapter, vendor, product);
    } catch (err) {
      // A bot check or payload shape drift is reported distinctly from transient
      // network errors so the run's breakdown flags blocks and schema drift loudly.
      const reason = (err && ERROR_SKIP_REASONS[err.code]) || 'fetch_error';
      skipped.push({ vendor: vendorLabel(vendor), reason, detail: err.message });
      continue;
    }
    if (!candidate) {
      skipped.push({ vendor: vendorLabel(vendor), reason: 'no_candidate' });
      continue;
    }
    // Drop non-USD before verification/opportunity so a CAD/EUR number can't be
    // ranked against the USD baseline and printed as a (false) opportunity.
    const currency = (candidate.currency || 'USD').toUpperCase();
    if (currency !== 'USD') {
      skipped.push({ vendor: vendorLabel(vendor), reason: 'non_usd', detail: currency });
      continue;
    }
    otherPacks.push(...provenPacks(candidate, product));
    const verdict = verifyMatch(
      {
        name: candidate.name,
        text: candidate.text,
        quantity: candidate.quantity,
        // Page had competing same-size offers -> a body-only EPA can't verify alone.
        competingOffers: candidate.competing_same_size,
      },
      product,
    );
    if (!verdict.matched) {
      skipped.push({ vendor: vendorLabel(vendor), reason: 'unverified', signals: verdict.signals, source_url: candidate.source_url, price: candidate.price });
      continue;
    }
    if (!hasProof(candidate)) {
      skipped.push({ vendor: vendorLabel(vendor), reason: 'no_proof_url' });
      continue;
    }
    verified.push({
      ...candidate,
      // vendor_id = real vendors.id (UUID) for /report — supports a DB row's
      // `.id`. The adapter slug (selectAdapterKey) is separate, never used here.
      vendor_id: candidate.vendor_id || vendor.vendor_id || vendor.id,
      vendor: candidate.vendor || vendor.name || vendor.vendor_id || vendor.id,
      verdict,
    });
  }

  const opportunity = findOpportunity(product.baseline, verified);
  return { product: product.name || product.productName || null, verified, otherPacks, skipped, opportunity };
}

// A desktop Chrome user agent whose version MATCHES the launched Chromium. A fixed stale
// "Chrome/124" string against a newer Chromium sends mismatched client hints (sec-ch-ua),
// and Solutions Pest & Lawn's WAF answers every search with 403 Forbidden for that mix
// (scan 2026-10-05: no_candidate on 20/20; same browser with a matching UA returns 200).
const FALLBACK_CHROME_MAJOR = '124';
function desktopUserAgent(browserVersion) {
  const major = (String(browserVersion || '').match(/^(\d+)\./) || [])[1] || FALLBACK_CHROME_MAJOR;
  return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) '
    + `AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// Live BATCH entry: launch ONE headless browser and scan many products through it
// (a shared context, one page per fetch), so a run doesn't pay a browser
// launch per product. Lazy-requires playwright so importing scanner.js (engine +
// pure helpers) never needs a browser — a missing browser rejects the whole batch
// once (the caller maps that to a clean skip), while a per-PRODUCT scrape failure
// is captured as { product, error } and never sinks the rest of the batch.
//   specs: [{ product, vendors }]  ->  [{ product, scan } | { product, error }]
// Does any selected vendor use a browser-backed adapter? API-only adapters
// (adapter.apiOnly, e.g. Amazon) ignore the page, so an all-API batch must NOT launch
// Chromium — otherwise a missing browser binary would abort an Amazon-only run even
// though it never needed a browser.
function specsNeedBrowser(specs) {
  return (specs || []).some((spec) => (spec.vendors || []).some((v) => {
    const adapter = getAdapter(selectAdapterKey(v));
    return !(adapter && adapter.apiOnly);
  }));
}

async function runScanMany(specs, opts = {}) {
  // Launch Chromium ONLY when a browser-backed adapter is in the batch. When present,
  // a launch failure still rejects the whole batch (caller maps to browser_unavailable)
  // exactly as before; an all-API batch skips the browser entirely.
  const needBrowser = specsNeedBrowser(specs);
  let browser = null;
  let context = null;
  if (needBrowser) {
    const { chromium } = require('playwright');
    browser = await chromium.launch({ headless: opts.headless !== false });
  }
  const results = [];
  try {
    // Create the context INSIDE the try so a newContext() failure still closes the
    // launched browser via finally (otherwise Chromium leaks across retries).
    if (browser) context = await browser.newContext({ userAgent: opts.userAgent || desktopUserAgent(browser.version()) });
    // API-only adapters (or any adapter when no browser was launched) run with a null
    // page — they make HTTP calls and never touch Chromium.
    const fetchCandidate = async (adapter, vendor, prod) => {
      if (!context || (adapter && adapter.apiOnly)) {
        return adapter.fetchCandidate(null, vendor, prod);
      }
      const page = await context.newPage();
      try {
        return await adapter.fetchCandidate(page, vendor, prod);
      } finally {
        await page.close().catch(() => {});
      }
    };
    for (const spec of specs || []) {
      if (spec.pauseMs) await new Promise((resolve) => { setTimeout(resolve, spec.pauseMs); });
      const result = await scanProduct(spec.product, spec.vendors, { fetchCandidate })
        .then((scan) => ({ product: spec.product, scan }), (error) => ({ product: spec.product, error }));
      results.push(result);
      await opts.onResult?.(spec, result); // progress.js keeps it, in case the run is cut short
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return results;
}

// Live single-product entry (the Taurus SC proof drives it). Thin wrapper over the
// batch runner so the browser I/O lives in one place.
async function runScan(product, vendors, opts = {}) {
  const [res] = await runScanMany([{ product, vendors }], opts);
  if (res && res.error) throw res.error;
  return res ? res.scan : null;
}

module.exports = {
  SOURCE_TYPE,
  runScanMany,
  specsNeedBrowser,
  hasProof,
  desktopUserAgent,
  buildReportItem,
  scanProduct,
  runScan,
};
