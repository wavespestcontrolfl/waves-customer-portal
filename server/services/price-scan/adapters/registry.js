// Adapter selection by vendor host / name. selectAdapterKey is PURE and has no
// dependency on the browser adapter modules, so it stays unit-testable on its
// own; getAdapter lazy-requires the concrete module only when actually scanning.
// (shopify-hosts is a zero-dependency allowlist, not a browser adapter — importing
// it keeps that purity while sharing ONE Shopify allowlist with the adapter.)
const { isApprovedShopifyHost } = require('./shopify-hosts');

// `hosts` (optional) ANCHORS an entry to a parsed hostname: when present, a vendor whose
// location fields (host/url/website) parse to a hostname routes here only if that hostname is
// one of `hosts` or a subdomain — so diypestcontrol.com.evil.com is NOT sent to the DIY Pest
// adapter on the strength of a substring. The `test` regex then only matters for a vendor
// given as a bare display name with no location at all.
const HOST_MAP = [
  { test: /domyown\.com|domyown/i, key: 'domyown' },
  { test: /solutionsstores\.com|solutions\s*pest|solutionsstores/i, key: 'solutions' },
  { test: /keystonepestsolutions|keystone\s*pest|keystone/i, key: 'keystone' },
  { test: /veseris\.com|veseris/i, key: 'veseris' },
  { test: /diy[\s-]*pest[\s-]*control/i, key: 'diypest', hosts: ['diypestcontrol.com'] },
  { test: /forestry[\s-]*distributing/i, key: 'forestry', hosts: ['forestrydistributing.com'] },
];

// Amazon hosts. Anchored to a PARSED hostname (like Shopify) — not a raw substring — so a
// vendor with website notamazon.com or amazon.com.evil.com can't be misrouted to the Amazon
// adapter. Just amazon.com (its subdomains — www.amazon.com, business.amazon.com — match via
// the dot-suffix rule); the vendor row + curated product URLs all live on amazon.com, so
// isOnHost in weekly-scan validates curated URLs correctly. The API host (na.business-api)
// is fixed in the adapter and never used for routing.
const AMAZON_HOSTS = ['amazon.com'];
function isAmazonVendor(vendor) {
  return [vendor.host, vendor.url, vendor.website].some((src) => {
    const h = hostOf(src);
    return !!h && AMAZON_HOSTS.some((b) => h === b || h.endsWith(`.${b}`));
  });
}

// Walmart Business hosts — anchored to parsed hostname (exact or dot-suffix) so
// walmart.com.mx, walmart.ca, notwalmart.com, or walmart.com.evil.com never route here.
const WALMART_HOSTS = ['walmart.com'];
function isWalmartVendor(vendor) {
  return [vendor.host, vendor.url, vendor.website].some((src) => {
    const h = hostOf(src);
    return !!h && WALMART_HOSTS.some((b) => h === b || h.endsWith(`.${b}`));
  });
}

// The parsed hostname of a vendor-supplied location string (accepts a scheme-less host by
// assuming https), or '' if unparseable. Used to anchor Shopify routing to a real host
// rather than a substring of operator-editable text.
function hostOf(src) {
  const s = String(src || '').trim();
  if (!s) return '';
  try { return new URL(s).hostname.toLowerCase(); } catch (e) { /* maybe scheme-less */ }
  try { return new URL(`https://${s}`).hostname.toLowerCase(); } catch (e) { return ''; }
}

// A vendor is a Shopify store only when one of its LOCATION fields parses to an allowlisted
// host. Anchored to the parsed hostname (not a raw substring of host/url/website/name) so a
// userinfo/suffix spoof — chemicalwarehouse.com@127.0.0.1, chemicalwarehouse.com.evil.com —
// is NOT routed to the Shopify scraper (which would navigate that origin). The adapter's
// baseOrigin fail-closes on the same allowlist too; this is the matching first layer. The
// vendor `name` is intentionally excluded — a display name must never select a scraper that
// navigates a URL.
function isShopifyVendor(vendor) {
  return [vendor.host, vendor.url, vendor.website].some((src) => {
    const h = hostOf(src);
    return !!h && isApprovedShopifyHost(h);
  });
}

function selectHostAnchoredAdapter(vendor) {
  if (isShopifyVendor(vendor)) return 'shopify';
  if (isAmazonVendor(vendor)) return 'amazon';
  if (isWalmartVendor(vendor)) return 'walmart';
  return null;
}

// vendor: { name?, host?, url?, website? }
function selectAdapterKey(vendor = {}) {
  const anchored = selectHostAnchoredAdapter(vendor);
  if (anchored) return anchored;
  const hay = `${vendor.host || ''} ${vendor.url || ''} ${vendor.website || ''} ${vendor.name || ''}`.trim();
  if (!hay) return 'generic';
  const locationHosts = [vendor.host, vendor.url, vendor.website].map(hostOf).filter(Boolean);
  for (const { test, key, hosts } of HOST_MAP) {
    if (hosts) {
      // Anchored entry: a parsed location host decides (exact / dot-suffix only); the name
      // regex is consulted only when the vendor has no location host at all.
      const hit = locationHosts.length
        ? locationHosts.some((h) => hosts.some((b) => h === b || h.endsWith(`.${b}`)))
        : test.test(String(vendor.name || ''));
      if (hit) return key;
      continue;
    }
    if (test.test(hay)) return key;
  }
  return 'generic';
}

// Lazy so requiring the registry (and selectAdapterKey) never pulls in the
// Playwright-shaped adapter modules.
const ADAPTER_LOADERS = {
  domyown: () => require('./domyown'),
  solutions: () => require('./solutions'),
  keystone: () => require('./keystone'),
  veseris: () => require('./veseris'), // B2B login adapter (account pricing)
  diypest: () => require('./diypest'), // Magento 2 + Klevu search (free shipping)
  forestry: () => require('./forestry'), // nopCommerce grouped products (paid freight)
  shopify: () => require('./shopify'), // generic Shopify storefront (base URL from vendor.website)
  amazon: () => require('./amazon-business'), // Amazon Business Product Search API (no browser)
  walmart: () => require('./walmart-business'), // Walmart Business curated /ip/ HTTP adapter (no browser)
  generic: () => require('./generic'),
};

function getAdapter(key) {
  const load = ADAPTER_LOADERS[key] || ADAPTER_LOADERS.generic;
  return load();
}

module.exports = { selectAdapterKey, getAdapter, HOST_MAP };
