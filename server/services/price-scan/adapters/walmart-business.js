// Walmart Business HTTP price-scan adapter (curated /ip/<usItemId> URLs only).
//
// Pure HTTP fetch against business.walmart.com/ip/<usItemId> parsing the embedded
// __NEXT_DATA__ JSON payload (no Chromium — marked `apiOnly: true` so runScanMany
// never launches Playwright on its behalf).
//
// Deliberately curated-URL-only in v1: Walmart keyword search returns noisy
// non-chemical results (t-shirts, energy drinks, trash bags) and faces stricter
// PerimeterX bot scoring than direct item pages. A product without a curated
// Walmart URL returns null cleanly with zero network requests.
//
// Guardrails:
//   - Anchored host check (walmart.com / *.walmart.com only).
//   - Exact usItemId match (rejects Walmart redirects of dead IDs to replacements).
//   - Fail-closed condition check (explicit New only; rejects used/refurb/missing).
//   - Shipping availability checked via fulfillmentOptions[SHIPPING] before top-level.
//   - 1-strike circuit breaker on VENDOR_BLOCKED (no retries; protects IP score).
//   - Loud SHAPE_CHANGED error when __NEXT_DATA__ drops expected product fields.
//   - Records seller_name and fulfillment_type so downstream shipping + Mark drafts
//     distinguish Walmart.com from third-party marketplace sellers.

const { packToken, packOfProduct, mapAvailability } = require('../extract');
const logger = require('../../logger');

const WALMART_BASE_URL = 'https://business.walmart.com';
const MIN_INTERVAL_MS = Number(process.env.WALMART_SCAN_MIN_INTERVAL_MS) || 2100;
const HTTP_TIMEOUT_MS = Number(process.env.WALMART_SCAN_HTTP_TIMEOUT_MS) || 20000;
const BLOCK_COOLDOWN_MS = Number(process.env.WALMART_SCAN_BLOCK_COOLDOWN_MS) || 30 * 60 * 1000;
const MAX_TEXT_CHARS = 8000;

const USER_AGENT = process.env.WALMART_SCAN_USER_AGENT
  || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Note: business.walmart.com serves unquoted `id=__NEXT_DATA__` attributes in live HTML.
const NEXT_DATA_RE = /<script[^>]*\bid=(?:["'])?__NEXT_DATA__(?:["'])?[^>]*>([\s\S]*?)<\/script>/i;
const BLOCKED_URL_RE = /\/blocked(?:[/?#]|$)/i;
const BLOCKED_BODY_RE = /robot or human|perimeterx|px-captcha|verify you are human|press\s*(?:&|&amp;|and)\s*hold/i;
const BLOCKED_STATUSES = new Set([403, 412, 429, 503]);

// Per-process throttle + 1-strike circuit breaker (resets automatically after cooldown
// between daily runs; resetState() exported for unit tests).
let nextAllowedAt = 0;
let blockedUntil = 0;
function resetState() {
  nextAllowedAt = 0;
  blockedUntil = 0;
}

function isWalmartHost(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase();
    return host === 'walmart.com' || host.endsWith('.walmart.com');
  } catch {
    return false;
  }
}

const SELLER_SELECTOR_PARAMS = new Set(['sellerid', 'selectedsellerid', 'offerid']);
// Extract the numeric usItemId from a curated Walmart /ip/ product URL, or null.
// Rejects URLs carrying seller/offer selectors (sellerId/selectedSellerId/offerId)
// so rebuilding the canonical /ip/<id> URL never attributes another seller's price.
function itemIdFromUrl(url) {
  if (!isWalmartHost(url)) return null;
  try {
    const parsed = new URL(String(url));
    for (const k of parsed.searchParams.keys()) {
      if (SELLER_SELECTOR_PARAMS.has(k.toLowerCase())) return null;
    }
    const m = parsed.pathname.match(/^\/ip\/(?:[^/]+\/)?(\d{5,15})\/?$/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function vendorBlockedError(detail) {
  const err = new Error(`Walmart Business blocked the scan (${detail})`);
  err.code = 'VENDOR_BLOCKED';
  return err;
}

function shapeChangedError(detail) {
  const err = new Error(`Walmart Business payload shape changed (${detail})`);
  err.code = 'SHAPE_CHANGED';
  return err;
}

async function throttle(deps = {}) {
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const wait = nextAllowedAt - now();
  if (wait > 0) await sleep(wait);
  nextAllowedAt = (deps.now || Date.now)() + MIN_INTERVAL_MS;
}

async function fetchWithDeadline(url, init, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const timeoutMs = Number(deps.timeoutMs) || HTTP_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`walmart http timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: ac.signal });
    const finalUrl = String((res && res.url) || url);
    if (BLOCKED_URL_RE.test(finalUrl) || res.status === 404 || BLOCKED_STATUSES.has(res.status) || !res.ok) {
      if (res && res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
      return { status: res.status, ok: !!res.ok, finalUrl, html: null };
    }
    const html = await res.text();
    return { status: res.status, ok: true, finalUrl, html };
  } finally {
    clearTimeout(timer);
  }
}

function extractNextData(html) {
  const m = String(html || '').match(NEXT_DATA_RE);
  if (!m || !m[1]) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function stripHtml(raw) {
  return String(raw || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Fail-closed condition check: only explicit New inventory may be compared against
// SiteOne's new pricing. Returns 'new' | 'non_new' | 'missing'.
function classifyCondition(product) {
  if (!product || typeof product !== 'object') return 'missing';
  if (product.isConditionNew === false) return 'non_new';
  const raw = product.conditionType || product.condition;
  if (raw != null && String(raw).trim() !== '') {
    const s = String(raw).trim().toLowerCase();
    if (/used|refurb|renew|pre[\s-]?owned|open[\s-]?box|restor|recondition|collectible|other|unknown/.test(s)) {
      return 'non_new';
    }
    if (s === 'new' || s.startsWith('new')) return 'new';
    return 'non_new';
  }
  if (product.isConditionNew === true) return 'new';
  return 'missing';
}

// Shipping availability takes precedence over top-level availabilityStatus so an
// in-store pickup-only item cannot be ranked as shippable to the shop. When
// fulfillmentOptions is present with only non-SHIPPING methods (e.g. PICKUP/DELIVERY),
// treat the listing as not shippable ('out_of_stock') rather than inheriting IN_STOCK.
function resolveAvailability(product) {
  if (Array.isArray(product && product.fulfillmentOptions)) {
    const shipping = product.fulfillmentOptions.find((o) => o && String(o.type || '').toUpperCase() === 'SHIPPING');
    if (!shipping) return 'out_of_stock';
    if (shipping.availabilityStatus) return mapAvailability(shipping.availabilityStatus);
  }
  return mapAvailability(product && product.availabilityStatus);
}

const SPECIAL_FREIGHT_RE = /(?:^|[\s_-])(?:hazmat|hazardous|oversize[d]?|ltl|freight)(?:$|[\s_-])/i;
const NEGATIVE_SPEC_VALUE_RE = /^(?:no|false|none|n\/a|0|non-?hazmat|not\s+(?:hazardous|applicable))$/i;
function isSpecialFreight(product, idml) {
  if (!product || typeof product !== 'object') return true;
  if (product.isHazmat || product.hazmat || product.isFreight) return true;
  const opts = Array.isArray(product.fulfillmentOptions) ? product.fulfillmentOptions : [];
  const shipping = opts.find((o) => o && String(o.type || '').toUpperCase() === 'SHIPPING');
  if (!shipping) return true;
  const specs = idml && Array.isArray(idml.specifications) ? idml.specifications : [];
  const activeSpecs = specs
    .filter((s) => s && !NEGATIVE_SPEC_VALUE_RE.test(String(s.value || '').trim()))
    .map((s) => `${s.name || ''} ${s.value || ''}`);
  const signals = [
    product.fulfillmentType,
    product.shippingOption && product.shippingOption.shipMethod,
    shipping.fulfillmentType,
    shipping.shipMethod,
    ...activeSpecs,
  ];
  return signals.some((v) => v && SPECIAL_FREIGHT_RE.test(String(v)));
}

function resolveSellerName(product) {
  const raw = (product && (product.sellerDisplayName || product.sellerName)) || '';
  const cleaned = String(raw).trim();
  return cleaned || null;
}

function resolvePrice(product) {
  const cur = product && product.priceInfo && product.priceInfo.currentPrice;
  if (!cur || typeof cur !== 'object') return null;
  const amount = Number(cur.price);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const currency = String(cur.currencyUnit || 'USD').trim().toUpperCase() || 'USD';
  return { amount: Math.round(amount * 100) / 100, currency };
}

function canonicalProofUrl(product, usItemId) {
  const c = String((product && product.canonicalUrl) || '').trim();
  if (c.startsWith('/ip/') && !c.startsWith('//')) {
    try {
      const u = new URL(c, WALMART_BASE_URL);
      if (u.origin === WALMART_BASE_URL && u.pathname.startsWith('/ip/') && u.pathname.endsWith(`/${usItemId}`)) {
        return `${WALMART_BASE_URL}${u.pathname}`;
      }
    } catch { /* fall through to safe canonical path */ }
  }
  return `${WALMART_BASE_URL}/ip/${usItemId}`;
}

const SPEC_SIZE_NAME_RE = /^(?:size|net\s+content|volume|container\s+size|product\s+size|package\s+size|weight|net\s+weight)$/i;
function extractSizeFromSpecs(idml, per) {
  const specs = idml && Array.isArray(idml.specifications) ? idml.specifications : [];
  for (const spec of specs) {
    if (!spec || !SPEC_SIZE_NAME_RE.test(String(spec.name || '').trim())) continue;
    const tok = packToken(spec.value, per);
    if (tok) return tok;
  }
  return null;
}

function buildVerificationText(product, idml) {
  const parts = [product.name, product.brand, product.shortDescription];
  const specs = idml && Array.isArray(idml.specifications) ? idml.specifications : [];
  if (idml && idml.shortDescription) parts.push(stripHtml(idml.shortDescription));
  if (idml && idml.longDescription) parts.push(stripHtml(idml.longDescription));
  for (const spec of specs) {
    if (spec && (spec.name || spec.value)) parts.push(`${spec.name || ''}: ${spec.value || ''}`);
  }
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS);
}

function unwrapProductNode(nextData) {
  const pageProps = nextData && nextData.props && nextData.props.pageProps;
  if (pageProps && pageProps.statusCode === 404) return { missing: true };
  const initialData = pageProps && pageProps.initialData;
  if (!initialData || typeof initialData !== 'object') {
    throw vendorBlockedError('missing initialData in __NEXT_DATA__');
  }
  const data = initialData.data;
  if (!data || typeof data !== 'object') {
    throw vendorBlockedError('missing data block in __NEXT_DATA__');
  }
  const product = data.product;
  if (!product || typeof product !== 'object') {
    if (initialData.status === 404 || data.status === 404) return { missing: true };
    throw vendorBlockedError('missing product in __NEXT_DATA__');
  }
  return { missing: false, product, idml: data.idml || null };
}

function validateProductIdentityAndCondition(product, requestedItemId) {
  // Walmart redirects dead item IDs to replacement items — require exact ID match.
  const returnedId = product.usItemId != null ? String(product.usItemId).trim() : '';
  if (!returnedId) throw shapeChangedError('missing product.usItemId');
  if (returnedId !== String(requestedItemId)) return null;

  const name = typeof product.name === 'string' ? product.name.trim() : '';
  const hasPriceNode = !!(product.priceInfo && typeof product.priceInfo === 'object');
  if (!name || !hasPriceNode) {
    throw shapeChangedError(`missing ${!name ? 'product.name' : 'product.priceInfo'} for item ${returnedId}`);
  }
  const conditionState = classifyCondition(product);
  if (conditionState === 'missing') {
    throw shapeChangedError(`missing condition fields for item ${returnedId}`);
  }
  if (conditionState === 'non_new') return null;
  return { returnedId, name };
}

// Parse one __NEXT_DATA__ payload into a scanner candidate, null (legitimate drop),
// or throw VENDOR_BLOCKED / SHAPE_CHANGED when the response indicates blocking or drift.
function parseProductPayload(nextData, requestedItemId, vendor, per = 'oz') {
  const unwrapped = unwrapProductNode(nextData);
  if (unwrapped.missing) return null;

  const { product, idml } = unwrapped;
  const validated = validateProductIdentityAndCondition(product, requestedItemId);
  if (!validated) return null;

  const priced = resolvePrice(product);
  if (!priced) return null;

  const text = buildVerificationText(product, idml);
  return {
    price: priced.amount,
    currency: priced.currency,
    availability: resolveAvailability(product),
    name: validated.name,
    // Read pack size ONLY from title or structured size specs — never free-form
    // description text (where dilution instructions like "mix with 1 gal water"
    // would fabricate the wrong container size).
    quantity: packToken(validated.name, per) || extractSizeFromSpecs(idml, per),
    text,
    source_url: canonicalProofUrl(product, validated.returnedId),
    vendor_sku: validated.returnedId,
    price_type: 'public',
    seller_name: resolveSellerName(product),
    fulfillment_type: product.fulfillmentType ? String(product.fulfillmentType).trim() : null,
    special_freight: isSpecialFreight(product, idml),
    vendor_id: (vendor && (vendor.vendor_id || vendor.id)) || null,
    vendor: (vendor && vendor.name) || 'Walmart Business',
  };
}

async function fetchItemPage(itemId, deps = {}) {
  const now = deps.now || Date.now;
  if (now() < blockedUntil) {
    throw vendorBlockedError('circuit breaker open after prior block');
  }

  await throttle(deps);
  const url = `${WALMART_BASE_URL}/ip/${encodeURIComponent(itemId)}`;
  const res = await fetchWithDeadline(url, {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  }, deps);

  if (BLOCKED_URL_RE.test(res.finalUrl)) {
    blockedUntil = now() + BLOCK_COOLDOWN_MS;
    throw vendorBlockedError(`HTTP ${res.status} /blocked`);
  }
  if (res.status === 404) return null;
  if (BLOCKED_STATUSES.has(res.status)) {
    blockedUntil = now() + BLOCK_COOLDOWN_MS;
    throw vendorBlockedError(`HTTP ${res.status}`);
  }
  if (!res.ok) {
    throw new Error(`walmart http ${res.status}`);
  }

  // Parse __NEXT_DATA__ BEFORE scanning HTML for bot-challenge strings: real
  // Walmart 200 product pages embed PerimeterX JS beacons even when unblocked.
  const nextData = extractNextData(res.html);
  if (nextData) return nextData;

  blockedUntil = now() + BLOCK_COOLDOWN_MS;
  throw vendorBlockedError(BLOCKED_BODY_RE.test(res.html) ? 'bot challenge page' : 'missing __NEXT_DATA__ payload');
}

// Fetch one curated Walmart Business product page and return a candidate in the
// shared scanner shape, or null when no curated URL exists or item is not usable.
async function fetchCandidate(page, vendor, product, opts = {}) {
  const deps = opts.walmartDeps || {};
  const itemId = itemIdFromUrl(vendor && vendor.url);
  if (!itemId) return null; // curated /ip/<id> URLs only — no keyword search in v1

  const nextData = await fetchItemPage(itemId, deps);
  if (!nextData) return null;

  try {
    return parseProductPayload(nextData, itemId, vendor, packOfProduct(product)?.per);
  } catch (err) {
    if (err && err.code === 'VENDOR_BLOCKED') {
      const now = deps.now || Date.now;
      blockedUntil = now() + BLOCK_COOLDOWN_MS;
    } else if (err && err.code === 'SHAPE_CHANGED') {
      logger.warn(`[price-scan] ${err.message}`);
    }
    throw err;
  }
}

module.exports = {
  key: 'walmart',
  config: { key: 'walmart', priceType: 'public' },
  apiOnly: true, // pure HTTP adapter — runScanMany must not launch Chromium for it
  fetchCandidate,
  // exposed for unit tests
  isWalmartHost,
  itemIdFromUrl,
  hasUsableUrl: (url) => Boolean(itemIdFromUrl(url)),
  extractNextData,
  classifyCondition,
  resolveAvailability,
  isSpecialFreight,
  resolveSellerName,
  resolvePrice,
  canonicalProofUrl,
  parseProductPayload,
  resetState,
  BLOCK_COOLDOWN_MS,
};
