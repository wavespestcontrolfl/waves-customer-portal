/* global document */ // page.evaluate callbacks below run in the browser, not Node
// Base vendor adapter. A concrete adapter is just a config object (search-URL
// builder + CSS selectors); makeAdapter wraps it with the shared Playwright flow:
//
//   resolve product URL (explicit vendor.url, else search -> first result)
//     -> goto product page
//     -> scrape a snapshot (JSON-LD blocks + DOM price/title/availability/body)
//     -> hand the snapshot to the PURE extract.js parsers
//     -> return a candidate { price, currency, availability, name, quantity,
//                             source_url, text }
//
// All the messy parsing is in extract.js (unit-tested); this file is the thin
// browser I/O around it, exercised by the live proof rather than unit tests.

const {
  offerFromSnapshot,
  extractSizeToken,
  mapAvailability,
  quantityToOz,
  verifyMatch,
  epaKey,
  isOurProduct,
  packsOfSnapshot,
  withOtherPacks,
} = require('../extract');
const { isUnavailable } = require('../compare');
const { convertToOz } = require('../../product-costing');

// How many top-ranked search results to actually open + verify before giving up.
const MAX_SEARCH_CANDIDATES = 4;

// The oz-equivalent of the product we're scanning for, so the JSON-LD parser can
// pick the matching variant offer on a multi-size page. packSizeValue/Unit are
// STRUCTURED fields — convert them directly (canonical units like "fl_oz" don't
// survive being formatted into free text for quantityToOz). Mirrors verifyMatch.
function targetOzOf(product) {
  if (product.packSizeValue != null && product.packSizeUnit) {
    return convertToOz(product.packSizeValue, product.packSizeUnit);
  }
  return quantityToOz(product.quantity);
}

const DEFAULT_TIMEOUT = 20000;

// The keyword string a vendor search box gets. Prefer the vendor-facing product
// name, fall back to our canonical name.
function searchQuery(product) {
  return String(
    (product && (product.searchQuery || product.vendorProductName || product.productName || product.name)) || '',
  ).trim();
}

// Attributes that hold a value WITHOUT a text node, kept as TWO lists because the
// safe attributes differ by what's being read:
//   PRICE — content, value, and storefront price data-attributes (Magento
//     data-price-amount, BigCommerce/Keystone data-product-price-without-tax, bare
//     data-price). Often the price is an empty `<span data-price="89.99">`, so a
//     text-only read drops the candidate. NOT href: a price selector that resolves
//     to an anchor (`<a class="price" href="/p-89.html">`) would otherwise feed the
//     URL's digits to parsePriceText as a bogus $89.
//   AVAILABILITY — href, because schema.org marks stock state as a text-less
//     `<link itemprop="availability" href="https://schema.org/OutOfStock">`; alt, for a stock button that is a picture.
const PRICE_VALUE_ATTRS = ['content', 'value', 'data-price', 'data-price-amount', 'data-product-price-without-tax'];
const AVAILABILITY_VALUE_ATTRS = ['content', 'href', 'value', 'alt'];

// Read an element's value from `attrs` (in order), falling back to textContent.
// Pure + node-testable; collectSnapshot inlines the same rule for the browser
// context. `el` is anything with getAttribute / textContent.
function readValue(el, attrs) {
  if (!el) return '';
  if (el.getAttribute) {
    for (const a of attrs) {
      const v = el.getAttribute(a);
      if (v) return String(v).trim();
    }
  }
  return el.textContent ? String(el.textContent).trim() : '';
}
const priceValue = (el) => readValue(el, PRICE_VALUE_ATTRS);
const availabilityValue = (el) => readValue(el, AVAILABILITY_VALUE_ATTRS);

// Runs IN THE BROWSER (page.evaluate). Must be self-contained — it only sees the
// `sel` argument, never Node scope. Collects every signal the parsers might use.
function collectSnapshot(sel) {
  // Prefer value-bearing attributes before textContent, but read DIFFERENT
  // attributes for price vs availability (see the Node-side PRICE_VALUE_ATTRS /
  // AVAILABILITY_VALUE_ATTRS — these inlined copies MUST stay in sync; that's what
  // the unit test guards). PRICE never reads href (a price anchor's
  // `/p-89.html` would parse as $89); AVAILABILITY reads href because schema.org
  // uses `<link itemprop="availability" href=".../OutOfStock">` with no text.
  // (Inlined — collectSnapshot runs in page.evaluate and can't see Node scope.)
  const PRICE_VALUE_ATTRS = ['content', 'value', 'data-price', 'data-price-amount', 'data-product-price-without-tax'];
  const AVAILABILITY_VALUE_ATTRS = ['content', 'href', 'value', 'alt'];
  const readValue = (el, attrs) => {
    if (!el) return '';
    if (el.getAttribute) {
      for (const a of attrs) {
        const v = el.getAttribute(a);
        if (v) return String(v).trim();
      }
    }
    return el.textContent ? el.textContent.trim() : '';
  };
  const allText = (selectors, attrs) => (selectors || [])
    .flatMap((s) => Array.from(document.querySelectorAll(s)))
    .map((el) => readValue(el, attrs))
    .filter(Boolean);

  const jsonLd = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
    .map((s) => s.textContent || '')
    .filter(Boolean);

  const title = readValue(document.querySelector(sel.titleSelector || 'h1'), PRICE_VALUE_ATTRS)
    || (document.title || '').trim();

  const priceTexts = allText(sel.priceSelectors && sel.priceSelectors.length
    ? sel.priceSelectors
    : ['[itemprop="price"]', '.price', '.product-price', '.our-price'], PRICE_VALUE_ATTRS);

  // Collect ALL availability-selector matches, not just the first — a grouped
  // selector (Keystone's includes a generic BigCommerce field used for SKU/brand
  // rows before the stock row) would otherwise miss an out-of-stock signal.
  // Joined with a separator so mapAvailability's out-of-stock/backorder precedence
  // catches "Out of Stock" wherever it appears, without forming a false phrase
  // across element boundaries.
  const availabilityText = sel.availabilitySelector
    ? allText([sel.availabilitySelector], AVAILABILITY_VALUE_ATTRS).join(' | ')
    : '';

  // A bounded slice of body text so extract.js can hunt for an EPA reg number
  // without serializing the entire page back to Node.
  const body = (document.body && document.body.innerText) || '';

  // One-line text of an element (whitespace collapsed), '' for no element.
  const squash = (el) => (el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '');
  const OUT_OF_STOCK_RE = /out of stock|sold out|unavailable|backorder/i;

  // Size-explicit VARIANT sources, tried in order, first one that yields variants wins. Each
  // returns [{ size, price, availabilityRaw }] and is opt-in via its own selector option, so a
  // store only pays for the source it configured. All self-contained (page.evaluate).

  // Magento jsonConfig (sel.magentoVariants): each purchasable child carries its own size
  // label + price, which the page-level JSON-LD/title omit. Pulls `optionPrices` (price per
  // child); the size label comes from `optionPrices[id].size` or, as a fallback, from
  // `attributes[*].options[].label` via the `index` child->option map.
  const findOptionConfig = (root) => {
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      if (cur && typeof cur === 'object') {
        if (cur.optionPrices && typeof cur.optionPrices === 'object') return cur;
        Object.keys(cur).forEach((k) => stack.push(cur[k]));
      }
    }
    return null;
  };
  // Per-child stock: Magento lists salable children as salable[attrId][optionId] =
  // [productIds]. A child is in stock iff its own id appears under its option. null when the
  // config carries no salable map (unknown), true/false otherwise — so a sold-out target size
  // is reported out_of_stock, NOT promoted from page-level text.
  const salableOf = (cfg, pid) => {
    const idx = cfg.salable && cfg.index && cfg.index[pid];
    if (!idx) return null;
    return Object.keys(idx).some((aid) => {
      const arr = cfg.salable[aid] && cfg.salable[aid][idx[aid]];
      return Array.isArray(arr) && arr.map(String).indexOf(String(pid)) !== -1;
    });
  };
  const magentoSizeOf = (cfg, pid) => {
    const own = cfg.optionPrices[pid] && cfg.optionPrices[pid].size;
    const idx = cfg.attributes && cfg.index && cfg.index[pid];
    if (own || !idx) return own;
    const labels = Object.keys(cfg.attributes).map((aid) => ((cfg.attributes[aid] && cfg.attributes[aid].options) || [])
      .find((o) => String(o.id) === String(idx[aid])));
    const hit = labels.find((o) => o && o.label);
    return hit ? hit.label : own;
  };
  const fromMagento = () => {
    if (!sel.magentoVariants) return [];
    const scripts = document.querySelectorAll('script[type="text/x-magento-init"], script[type="application/json"]');
    for (const s of scripts) {
      let cfg = null;
      try { cfg = findOptionConfig(JSON.parse(s.textContent || '')); } catch (e) { cfg = null; }
      const out = cfg ? Object.keys(cfg.optionPrices).map((pid) => {
        const op = cfg.optionPrices[pid];
        const price = op && op.finalPrice && op.finalPrice.amount;
        const size = magentoSizeOf(cfg, pid);
        if (price == null || size == null || !String(size).trim()) return null;
        const salable = salableOf(cfg, pid);
        return { size: String(size), price: Number(price), availabilityRaw: salable == null ? null : (salable ? 'InStock' : 'OutOfStock') };
      }).filter(Boolean) : [];
      if (out.length) return out;
    }
    return [];
  };

  // Per-size ROWS in the page DOM (sel.variantRows: { line, name, price }): storefronts like
  // Forestry Distributing (nopCommerce grouped product) list each size as a "product variant"
  // line whose name carries the size ("Bifen I/T Insecticide, 1 Pt.") and whose price sits in
  // a schema.org price element.
  const fromRows = () => {
    const vr = sel.variantRows;
    if (!vr || !vr.line) return [];
    return Array.from(document.querySelectorAll(vr.line)).slice(0, 24).map((line) => {
      const nameText = squash(vr.name && line.querySelector(vr.name));
      const priceEl = vr.price && line.querySelector(vr.price);
      const price = Number(String(readValue(priceEl, PRICE_VALUE_ATTRS)).replace(/[^0-9.]/g, ''));
      if (!nameText || !Number.isFinite(price) || price <= 0) return null;
      return { size: nameText, price, availabilityRaw: OUT_OF_STOCK_RE.test(squash(line)) ? 'OutOfStock' : null };
    }).filter(Boolean);
  };

  let variants = [];
  for (const source of [fromMagento, fromRows]) {
    variants = source();
    if (variants.length) break;
  }

  // Option-card variants (opt-in via adapter optionCardSelector): storefronts like DoMyOwn
  // render each size as a card "<label> (<size>) $<price>". Collect the raw card text only;
  // extract.variantsFromOptionCards (pure, Node-side) parses size+price from it.
  const optionCardTexts = !sel.optionCardSelector ? []
    : Array.from(document.querySelectorAll(sel.optionCardSelector)).map(squash).filter(Boolean).slice(0, 24);

  // A spec-table cell (opt-in via adapter sizeHintSelector) that states the pack size when
  // the product title does not (DIY Pest Control: title "QP Bifenthrin I/T 7.9% F
  // Insecticide", spec row "Packaging: 1 Gallon , Quali-Pro (Mfg. Number: ...)").
  const sizeHint = squash(sel.sizeHintSelector && document.querySelector(sel.sizeHintSelector)).slice(0, 80);

  return { jsonLd, title, priceTexts, availabilityText, bodyText: body.slice(0, 4000), variants, optionCardTexts, sizeHint };
}

// Find the first product link on a search-results page. Returns an absolute URL
// or null. Runs the selector in the browser, resolves relative hrefs via the
// page's own location.
async function firstProductLink(page, config) {
  const sels = config.productLinkSelectors && config.productLinkSelectors.length
    ? config.productLinkSelectors
    : ['a.product-link', '.product-item a', '.product a'];
  return page.evaluate((selectors) => {
    for (const s of selectors) {
      const a = document.querySelector(s);
      if (a && a.href) return a.href;
    }
    return null;
  }, sels);
}

// Tokens to match a product against a result slug: alphanumeric, >=2 chars, with
// consecutive single letters merged so a slashed formulation code like "I/T" -> "it".
function searchTokens(product) {
  const s = (product && (product.searchQuery || product.vendorProductName || product.productName || product.name)) || '';
  const raw = String(s).toLowerCase().match(/[a-z0-9]+/g) || [];
  const merged = [];
  let run = '';
  for (const t of raw) {
    if (t.length === 1 && /[a-z]/.test(t)) { run += t; continue; } // merge consecutive single LETTERS (I/T -> it); never digits, so "2,4-D" stays 2,4,d
    if (run) { merged.push(run); run = ''; }
    merged.push(t);
  }
  if (run) merged.push(run);
  return [...new Set(merged.filter((t) => t.length >= 2))];
}

// Chemical-class words that appear in many product names but DON'T distinguish one
// product from another of the same brand (every Bifen is an "insecticide"), and which
// vendors often drop from the slug. Excluded from scoring so they can't tip a tie to
// the wrong variant; the brand token below still does the real gating.
const GENERIC_NAME_TOKENS = new Set([
  'insecticide', 'insecticides', 'termiticide', 'herbicide', 'herbicides',
  'fungicide', 'fungicides', 'miticide', 'pesticide', 'rodenticide', 'nematicide', 'fertilizer',
]);

// Alphanumeric segments of a product URL path, as a Set for EXACT-segment matching
// (so "sc" matches a "sc" segment, not a substring of "celsius"). Strips the storefront
// product-id suffix (DoMyOwn "...-p-12345.html") + extension first, so an id digit can't
// masquerade as pack-size evidence (a "5 lb" token matching the "5" of "-p-5"); the
// `-p-<id>` pattern is DoMyOwn-specific, so the strip is a harmless no-op elsewhere.
function slugSegments(href) {
  let path = String(href);
  try { path = new URL(href).pathname; } catch { /* relative/garbage — match as-is */ }
  path = path.replace(/\.html?$/i, '').replace(/-p-\d+$/i, '');
  return new Set(path.toLowerCase().match(/[a-z0-9]+/g) || []);
}

// PURE: RANK the result links by how well their URL slug matches the product, best
// first — a ranking, NOT a gate. Modern storefront search is a relevance-ranked widget
// (a "Taurus SC" search lists Talstar above Taurus), so the caller opens the top few in
// turn and lets verifyMatch (EPA / formulation / size) be the sole authority. A
// brand-token (first >=3-char name token) hit is a heavy boost so the exact product
// ranks first and the fast path verifies immediately; the most distinctive name +
// pack-size tokens then order the rest ("bifen-it" over "bifen-xts", the size-specific
// page over the generic one). Crucially, non-brand links are KEPT (ranked last), not
// discarded — a generic-equivalent listing with a DIFFERENT brand but the SAME EPA reg
// is exactly what verifyMatch is meant to accept, so it must still reach verification.
// Returns [] only for an empty input.
function rankedMatchingLinks(hrefs, product) {
  const list = (hrefs || []).filter(Boolean);
  if (!list.length) return [];
  const nameToks = searchTokens(product);
  if (!nameToks.length) return list.slice(0, 1); // no product context -> legacy first-link
  const brand = nameToks.find((t) => t.length >= 3) || nameToks[0];
  const scoreToks = nameToks.filter((t) => !GENERIC_NAME_TOKENS.has(t));
  // Keep numeric size tokens of ANY length (a single-digit pack like "5 lb" or the
  // "2"/"5" of "2.5 gal" is the differentiator between size variants); only single
  // LETTERS are dropped as noise.
  const sizeToks = [...new Set((String((product && product.quantity) || '').toLowerCase().match(/[a-z0-9]+/g) || [])
    .filter((t) => !nameToks.includes(t) && (t.length >= 2 || /\d/.test(t))))];
  const BRAND_BOOST = 1000; // brand-matched links always rank above non-brand ones
  const scored = [];
  for (const href of list) {
    const seg = slugSegments(href);
    const score = (seg.has(brand) ? BRAND_BOOST : 0)
      + scoreToks.reduce((n, t) => n + (seg.has(t) ? 1 : 0), 0)
      + sizeToks.reduce((n, t) => n + (seg.has(t) ? 1 : 0), 0);
    scored.push({ href, score });
  }
  // Stable sort by score desc — preserves widget order for ties (e.g. same-brand
  // variants we can't tell apart by slug, like Talstar P vs Talstar XTRA; or the
  // non-brand tail where an EPA-equivalent may sit).
  return scored.map((s, i) => ({ ...s, i })).sort((a, b) => (b.score - a.score) || (a.i - b.i)).map((s) => s.href);
}

// The single best slug match (the head of the ranked list), or null.
function bestMatchingLink(hrefs, product) {
  return rankedMatchingLinks(hrefs, product)[0] || null;
}

// PURE: the result links the caller should open + verify, in order. Normally the top
// `cap` ranked links. But when those are ALL brand matches and a non-brand link exists
// further down, APPEND the top non-brand link as one EXTRA candidate (budget cap+1)
// rather than replacing the last brand page — dropping a brand variant could lose the
// real size/EPA match (e.g. a Talstar-P-style variant whose distinguishing token isn't
// in the slug). The loop tries the brand matches first and only opens this extra if
// none of them verify, so a same-EPA generic equivalent still gets a shot at no cost to
// the brand candidates. Only done for products with a valid EPA reg — a different-brand
// page can be accepted solely on EPA + size, so for a non-EPA product (fertilizer/
// adjuvant) a non-brand link can never verify and isn't worth opening.
function selectSearchCandidates(hrefs, product, cap = MAX_SEARCH_CANDIDATES) {
  const ranked = rankedMatchingLinks(hrefs, product);
  if (ranked.length <= cap) return ranked;
  const picked = ranked.slice(0, cap);
  if (!epaKey(product && product.epaReg)) return picked;
  const nameToks = searchTokens(product);
  const brand = nameToks.find((t) => t.length >= 3) || nameToks[0];
  const isBrand = (href) => !!brand && slugSegments(href).has(brand);
  if (picked.every(isBrand)) {
    const topNonBrand = ranked.find((href) => !isBrand(href));
    if (topNonBrand && !picked.includes(topNonBrand)) picked.push(topNonBrand); // extra slot, not a swap
  }
  return picked;
}

// Collect every candidate result link from the page (deduped, in document order).
async function collectResultLinks(page, config) {
  const sels = config.productLinkSelectors && config.productLinkSelectors.length
    ? config.productLinkSelectors
    : ['a.product-link', '.product-item a', '.product a'];
  return page.evaluate((selectors) => {
    const seen = new Set();
    const out = [];
    for (const s of selectors) {
      for (const a of document.querySelectorAll(s)) {
        if (a && a.href && !seen.has(a.href)) { seen.add(a.href); out.push(a.href); }
      }
    }
    return out;
  }, sels);
}

// PURE: when the page title carries no pack size but the adapter's spec cell did, append the
// spec text to the title so the downstream size gate (JSON-LD single-offer check) and the
// quantity read can tie the price to that pack. A title that already states a size is left
// alone. Mutates and returns the snapshot.
function applySizeHint(snapshot) {
  if (snapshot && snapshot.sizeHint && !extractSizeToken(snapshot.title)) {
    snapshot.title = `${snapshot.title || ''} ${snapshot.sizeHint}`.trim();
  }
  return snapshot;
}

// ---- Bot-check (Cloudflare challenge) detection ------------------------------------------
// Some vendors (DoMyOwn, Keystone) answer the headless scan with Cloudflare's "Just a moment"
// check. We only DETECT it, report it as VENDOR_BLOCKED and stop early; nothing here tries to
// get past it.
const BOT_CHECK_BREAKER_LIMIT = 2; // blocks for one adapter in one browser context before we stop loading pages

// Runs in the browser: the few page signals the Node-side matcher needs (field names are
// prefixed so a snapshot-shaped object can never be mistaken for these).
function readBotCheckSignals() {
  const body = document.body ? (document.body.innerText || '') : '';
  return {
    botCheckTitle: document.title || '',
    botCheckBody: body.slice(0, 4000),
    botCheckForm: !!document.querySelector('#challenge-form, #cf-challenge-running, .cf-browser-verification'),
  };
}

// PURE: do these page signals look like a Cloudflare challenge page?
function isBotCheckSignals(sig) {
  if (!sig || typeof sig !== 'object') return false;
  if (/^\s*just a moment/i.test(String(sig.botCheckTitle || ''))) return true;
  if (/performing security verification|verify you are human/i.test(String(sig.botCheckBody || ''))) return true;
  return sig.botCheckForm === true;
}

function vendorBlockedError(label) {
  const err = new Error(`${label} blocked the scan with a bot check (Cloudflare)`);
  err.code = 'VENDOR_BLOCKED';
  return err;
}

// Landed on the vendor's own host at a URL that is not the search-results path = the search
// redirected straight to a product page (a single exact hit). PURE.
function landedOnProductUrl(landedUrl, searchUrl) {
  try {
    const landed = new URL(String(landedUrl));
    const search = new URL(String(searchUrl));
    const host = (h) => h.toLowerCase().replace(/^www\./, '');
    if (host(landed.hostname) !== host(search.hostname)) return false;
    if (landed.pathname === '/' || landed.pathname === search.pathname) return false;
    if (/\/catalogsearch\//i.test(landed.pathname)) return false;
    return true;
  } catch (e) {
    return false;
  }
}

// The shorter retry query: the first two whitespace tokens of the full one.
function shortSearchQuery(product) {
  return searchQuery(product).split(/\s+/).filter(Boolean).slice(0, 2).join(' ');
}

// How good one scraped candidate is, lower = better (fetchCandidate keeps the first page at
// the best tier and returns a tier-0 page at once). PURE apart from verifyMatch.
//   IDEAL       verified, buyable, and EPA-confirmed (or the product has no EPA to confirm)
//   BUYABLE     verified and buyable, EPA not confirmed — a single-letter formulation suffix
//               the slug can't encode (catalog "Talstar P" vs page "Talstar Professional")
//               lets a sibling like "Talstar XTRA" pass name+size on brand overlap alone
//   UNBUYABLE   verified but out of stock / backorder (compare drops it, so any buyable
//               match must beat it, even one found later)
//   UNVERIFIED  a priced page that did not confirm (a precise 'unverified' skip)
const CANDIDATE_TIER = Object.freeze({ IDEAL: 0, BUYABLE: 1, UNBUYABLE: 2, OTHER_SIZES: 3, UNVERIFIED: 4, NONE: 5 });
function candidateTier(cand, product) {
  const verdict = verifyMatch(
    { name: cand.name, text: cand.text, quantity: cand.quantity, competingOffers: cand.competing_same_size },
    product,
  );
  if (!verdict.matched) return isOurProduct(cand, product) ? CANDIDATE_TIER.OTHER_SIZES : CANDIDATE_TIER.UNVERIFIED;
  if (isUnavailable(cand)) return CANDIDATE_TIER.UNBUYABLE;
  const epaOk = !(product && product.epaReg) || verdict.signals.epa;
  return epaOk ? CANDIDATE_TIER.IDEAL : CANDIDATE_TIER.BUYABLE;
}

// Which vendor a candidate is from: the vendors.id it is saved under, and the name people read.
const vendorIds = (vendor) => ({ vendor_id: vendor.vendor_id || vendor.id, vendor: vendor.name || vendor.vendor_id || vendor.id });

function makeAdapter(config) {
  const timeout = config.timeout || DEFAULT_TIMEOUT;
  const tidySnapshot = config.tidySnapshot || ((snapshot) => snapshot); // a store's own clean-up of what was read

  // Open ONE product URL, snapshot it, and shape a candidate (or null if no usable
  // priced offer at the target size). domcontentloaded (NOT networkidle — ad chatter
  // never settles); an optional short settle lets client-rendered prices paint.
  async function scrapeCandidate(page, vendor, product, url) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    await assertNotBotChecked(page, vendor);
    if (config.settleMs) await page.waitForTimeout(config.settleMs);
    // Option cards render client-side (e.g. DoMyOwn product-cards.js) — wait for them
    // before snapshotting, else the size+price variants aren't in the DOM yet.
    if (config.optionCardSelector) {
      await page.waitForSelector(config.optionCardSelector, { timeout: config.optionCardWaitMs || 12000 }).catch(() => {});
    }
    const sel = {
      titleSelector: config.titleSelector,
      priceSelectors: config.priceSelectors,
      availabilitySelector: config.availabilitySelector,
      magentoVariants: !!config.magentoVariants, // capture per-variant size+price (Magento jsonConfig)
      optionCardSelector: config.optionCardSelector || null, // capture option-card size+price text (DoMyOwn)
      variantRows: config.variantRows, // capture DOM size rows (Forestry Distributing)
      sizeHintSelector: config.sizeHintSelector, // spec-table pack size when the title omits it (DIY Pest)
    };
    const snapshot = applySizeHint(tidySnapshot(await page.evaluate(collectSnapshot, sel)));

    // Size-aware JSON-LD first; DOM fallback only when JSON-LD carried no offers
    // (offerFromSnapshot enforces the size gate so a default variant can't be
    // reported as the requested pack).
    const offer = offerFromSnapshot(snapshot, { targetOz: targetOzOf(product) });
    // source_url is the PROOF link: where the price was read. vendor_id is the real vendors.id (UUID), NOT the adapter slug.
    const about = {
      source_url: page.url(), text: snapshot.bodyText || null, price_type: config.priceType || 'public',
      ...vendorIds(vendor),
    };
    const packs = packsOfSnapshot(snapshot)
      .map(({ competingSameSize, ...pack }) => ({ ...pack, ...about, name: pack.name || snapshot.title, competing_same_size: competingSameSize }));
    if (!offer || offer.price == null) return withOtherPacks(null, packs);

    // When JSON-LD priced the offer but didn't state availability, fall back to the
    // DOM availability text — otherwise a sold-out page reports 'unknown' (which
    // compare does NOT exclude) and can rank as a savings opportunity. EXCEPT for a
    // variant-derived offer: on a multi-variant page the DOM text is the default
    // selection's stock, not the matched child's, so its availability must come only
    // from the per-child salable map (or stay honestly 'unknown') — never page-level.
    let availability = offer.availability || 'unknown';
    if (availability === 'unknown' && snapshot.availabilityText && !offer.fromVariant) {
      availability = mapAvailability(snapshot.availabilityText);
    }

    const name = offer.name || snapshot.title || null;
    // A variant-matched offer already knows its exact pack (offer.quantity = the variant's
    // size label); trust it over re-parsing the product name/title.
    const quantity = offer.quantity
      || (config.quantityFrom && config.quantityFrom(name, snapshot))
      || extractSizeToken(name)
      || extractSizeToken(snapshot.title);

    return withOtherPacks({
      price: offer.price,
      currency: offer.currency || 'USD',
      availability, name, quantity,
      // Several same-size JSON-LD offers, the winner chosen by price: a page-body EPA alone then verifies nothing,
      // as it might belong to another product on the page.
      competing_same_size: !!offer.competingSameSize,
      ...about,
    }, packs);
  }

  const vendorLabelOf = (vendor) => (vendor && vendor.name) || config.key;

  // Per-run breaker, kept on the browser context like the login state: after
  // BOT_CHECK_BREAKER_LIMIT blocks for this adapter, later products fail at once without
  // loading a page (a blocked vendor would otherwise cost a page load, and for DoMyOwn a
  // 9 s search wait, for every product in the run).
  function blockState(page) {
    if (!page || typeof page.context !== 'function') return null;
    const ctx = page.context();
    if (!ctx) return null;
    ctx.__priceScanBlocked = ctx.__priceScanBlocked || new Map();
    return ctx.__priceScanBlocked;
  }
  function assertBreakerClosed(page, vendor) {
    const state = blockState(page);
    if (state && (state.get(config.key) || 0) >= BOT_CHECK_BREAKER_LIMIT) throw vendorBlockedError(vendorLabelOf(vendor));
  }
  async function assertNotBotChecked(page, vendor) {
    let sig = null;
    try {
      sig = await page.evaluate(readBotCheckSignals);
    } catch (e) {
      return; // a page that cannot be read is the normal fetch path's problem, not a bot check
    }
    if (!isBotCheckSignals(sig)) return;
    const state = blockState(page);
    if (state) state.set(config.key, (state.get(config.key) || 0) + 1);
    throw vendorBlockedError(vendorLabelOf(vendor));
  }

  // One search round trip: load the results page, then either report that it redirected to a
  // product page (opt-in) or collect the result links. Returns { landedUrl, links }.
  async function searchOnce(page, vendor, product) {
    const searchUrl = config.buildSearchUrl ? config.buildSearchUrl(product, vendor) : null;
    if (!searchUrl) return null;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout });
    await assertNotBotChecked(page, vendor);
    // OPT-IN: a single exact hit redirects straight to the product page. Check BEFORE the
    // result-link wait (it would burn the whole wait) and before collecting links (a product
    // page carries related-product links that are not search results).
    if (config.searchMayLandOnProduct && typeof page.url === 'function') {
      const here = page.url();
      if ((config.isProductUrl || landedOnProductUrl)(here, searchUrl)) return { landedUrl: here, links: [] };
    }
    // OPT-IN wait: only adapters whose results are injected by a client-side widget set
    // searchWaitMs (DoMyOwn's Reflektion search). For server-rendered adapters the
    // results are already in the DOM, so we must NOT block here — otherwise a no-match
    // (or a stale search path) burns the full timeout per product, adding minutes to a
    // serial multi-product run. waitForSelector returns as soon as a link appears, so a
    // successful dynamic search is still fast; only a genuine no-match waits it out.
    if (config.searchWaitMs) {
      // Wait for ANY configured link selector (comma-joined = CSS "or"): a store whose search
      // sometimes lands on a server-rendered listing instead of the widget (DIY Pest) must not
      // burn the full wait when its links are already there.
      const waitSel = (config.productLinkSelectors && config.productLinkSelectors.length)
        ? config.productLinkSelectors.join(', ')
        : 'a.product-link';
      await page.waitForSelector(waitSel, { timeout: config.searchWaitMs }).catch(() => {});
    }
    return { landedUrl: null, links: await collectResultLinks(page, config) };
  }

  // Log in ONCE per browser context for adapters that need authentication (e.g. Veseris
  // account pricing). runScanMany shares one context across all product pages, so the
  // login cookies persist — we authenticate on the first product and reuse the session for
  // the rest. A failed login is cached too, so we don't re-attempt it for every product.
  async function ensureAuthenticated(page, vendor) {
    if (!config.authenticate) return;
    const ctx = page.context();
    ctx.__priceScanAuth = ctx.__priceScanAuth || { ok: new Set(), failed: new Map() };
    if (ctx.__priceScanAuth.ok.has(config.key)) return;
    if (ctx.__priceScanAuth.failed.has(config.key)) throw ctx.__priceScanAuth.failed.get(config.key);
    const creds = vendor && vendor.credentials;
    if (!creds || !creds.password || !(creds.username || creds.email)) {
      const err = new Error(`${config.key}: login credentials required but none provided`);
      ctx.__priceScanAuth.failed.set(config.key, err);
      throw err;
    }
    try {
      await config.authenticate(page, creds, { timeout });
      ctx.__priceScanAuth.ok.add(config.key);
    } catch (err) {
      ctx.__priceScanAuth.failed.set(config.key, err); // cache so other products skip fast
      throw err;
    }
  }

  // The ranked product URLs to try for a search-backed vendor. The full catalog name goes
  // first; an adapter with shortQueryFallback also tries the first two words ONCE when the
  // full name finds nothing (skipped when that IS the full name). A search that lands
  // straight on a product page (searchMayLandOnProduct) yields just that page.
  async function candidateUrls(page, vendor, product) {
    const queries = [product];
    const shortQ = config.shortQueryFallback ? shortSearchQuery(product) : null;
    if (shortQ && shortQ !== searchQuery(product)) queries.push({ ...product, searchQuery: shortQ });
    const cap = config.maxSearchCandidates || MAX_SEARCH_CANDIDATES;
    for (const query of queries) {
      const found = await searchOnce(page, vendor, query);
      if (!found) return [];
      if (found.landedUrl) return [found.landedUrl];
      const picked = selectSearchCandidates(found.links, product, cap);
      if (picked.length) return picked;
    }
    return [];
  }

  async function fetchCandidate(page, vendor, product) {
    assertBreakerClosed(page, vendor);
    await ensureAuthenticated(page, vendor);
    // Direct URL (explicit vendor.url or a builder) — one shot.
    const directUrl = vendor.url || (config.buildProductUrl && config.buildProductUrl(product, vendor));
    if (directUrl) return scrapeCandidate(page, vendor, product, directUrl);

    // Search is fuzzy + relevance-ranked, and slug heuristics can't always tell
    // same-brand variants apart (Talstar P vs Talstar XTRA). So open the top-ranked
    // results in turn and let verifyMatch (EPA / formulation / size) pick the real
    // one — the first tier-0 page wins at once, else the best tier seen (first wins a tie).
    let best = null;
    let bestTier = CANDIDATE_TIER.NONE;
    let candidateError = null; // a per-candidate nav/scrape failure, surfaced only if nothing verifies
    for (const url of await candidateUrls(page, vendor, product)) {
      let cand;
      try {
        cand = await scrapeCandidate(page, vendor, product, url);
      } catch (err) {
        if (err && err.code === 'VENDOR_BLOCKED') throw err; // a bot check ends the product at once
        // A transient nav timeout / scrape failure on ONE candidate must not abort the
        // product — the real match is often the very next link (the search is fuzzy and
        // relevance-ranked). Remember the error so an all-fail run still reports
        // fetch_error, but keep trying the remaining candidates.
        candidateError = err;
        continue;
      }
      if (!cand) continue;
      const tier = candidateTier(cand, product);
      if (tier === CANDIDATE_TIER.IDEAL) return cand;
      if (tier < bestTier) { best = cand; bestTier = tier; }
    }
    // If NOTHING verified and a candidate threw, surface that error as a precise
    // 'fetch_error': the scan was INCOMPLETE (the candidate that timed out might have
    // been the real match), so we must not let a priced-but-unverified page report a
    // clean 'unverified' — that reads as "found it, no match here, don't retry" when the
    // truth is "a fetch failed, retry". Only a verified match suppresses the error.
    if (bestTier >= CANDIDATE_TIER.OTHER_SIZES && candidateError) throw candidateError;
    // A verified match wins; else the best priced page is a precise 'unverified' skip
    // (we did reach a page, it just didn't confirm).
    return best;
  }

  return { key: config.key, config, fetchCandidate };
}

module.exports = {
  makeAdapter, vendorIds, candidateTier, CANDIDATE_TIER, collectSnapshot, applySizeHint, firstProductLink, rankedMatchingLinks, selectSearchCandidates, bestMatchingLink, searchTokens,
  searchQuery, targetOzOf, readBotCheckSignals, isBotCheckSignals, landedOnProductUrl, shortSearchQuery, BOT_CHECK_BREAKER_LIMIT, priceValue, availabilityValue, PRICE_VALUE_ATTRS, AVAILABILITY_VALUE_ATTRS, DEFAULT_TIMEOUT,
};
