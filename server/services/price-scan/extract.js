// Pure parsing + match-verification helpers for the vendor price scanner.
// Everything here is deterministic and unit-tested — no network, no DB, no
// browser. The adapters (PR2) pull raw strings off the page with Playwright and
// hand them to these functions, so the messy parsing logic stays testable.

const { convertToOz, countUnitsCompatible, parsePackCount, parsePackSize } = require('../product-costing');
const { analysesIn } = require('../../utils/fertilizer-analysis');

// Scraped pack sizes are messy ("78 oz jug", "18 lb pail", "1/2 gal",
// "4 x 30 g"), so normalize through product-costing's robust parsePackSize
// rather than the bare-number normalizeQuantityToOz. Shares the exact
// oz-equivalent basis as the inventory pipeline. Returns null for count-based /
// unparseable packs (bait stations, traps) — never 0.
function quantityToOz(quantity) {
  const pack = parsePackSize(quantity);
  if (!pack) return null;
  const oz = convertToOz(pack.amount, pack.unit);
  return oz == null ? null : Math.round(oz * 100) / 100;
}

// What one pack holds, on the only two bases a price is compared on: ounces, or pieces when it states no size ("12 count",
// "10 stations"). { per: 'oz' | 'each', amount }, or null. A case or box of unknown content is neither. The count words are
// product-costing's, so "Find a better price" (scoreVendorRows) counts a pack the same way.
function packAmount(quantity) {
  const ounces = quantityToOz(quantity);
  if (ounces > 0) return { per: 'oz', amount: ounces };
  const pack = parsePackCount(quantity);
  return pack && countUnitsCompatible(pack.unit, 'each') ? { per: 'each', amount: pack.count } : null;
}
const amountOf = (quantity) => packAmount(quantity)?.amount ?? null;

// The words a kept price uses for stock.
const AVAILABILITY = ['in_stock', 'limited', 'out_of_stock', 'backorder', 'unknown'];

// Map a schema.org availability URL/token OR free DOM text to our enum.
function mapAvailability(value) {
  const s = String(value || '').toLowerCase();
  if (!s) return 'unknown';
  // Out-of-stock first — including negated "in stock"/"available" phrasing
  // ("not in stock", "not currently available") that would otherwise fall
  // through to the positive in-stock match below and be read as available.
  if (/out[\s_-]?of[\s_-]?stock|outofstock|sold[\s_-]?out|unavailable|discontinued|not[\s_-]+(currently[\s_-]+)?(in[\s_-]?stock|available)|no[\s_-]+(longer[\s_-]+(available|in[\s_-]?stock)|stock)|temporarily[\s_-]+out/.test(s)) return 'out_of_stock';
  if (/back[\s_-]?order|backorder|pre[\s_-]?order|preorder/.test(s)) return 'backorder';
  if (/limited[\s_-]?availability|limitedavailability|low[\s_-]?stock|only\s+\d+\s+left/.test(s)) return 'limited';
  if (/in[\s_-]?stock|instock/.test(s)) return 'in_stock';
  return 'unknown';
}

// Match the single price token in a string, or null. Holds ALL the strictness
// rules (ranges, percentages, promo badges, unit prices, pack sizes, empties)
// shared by parsePriceText and parsePriceTextCents below.
function matchPriceToken(text) {
  if (text == null) return null;
  const s = String(text).trim();
  if (!s) return null;
  // Reject discount badges ("Save 20%", "20% off") — a percentage is not a price,
  // and a DOM priceTexts array often lists the badge before the real price.
  if (/\d\s*%/.test(s)) return null;
  // Reject per-unit / unit-price snippets ("$1.22 / oz", "$1.22 per lb", "each").
  // A DOM list can show the unit price before the package price; we want the
  // package price (normalization divides by size again), so skip these.
  if (/\beach\b/i.test(s)) return null;
  if (/(?:\/|\bper\b)\s*(?:fl\.?\s*oz|ounce|oz|gallon|gal|quart|qt|pint|pt|pound|lb|liter|litre|ml|kg|gram|unit)\b/i.test(s)) return null;
  // Reject promo / reference badges ("Save $20", "$20 off", "Free shipping over
  // $50", "Was $99") — these carry a dollar amount that isn't the package price
  // and can appear before it in a DOM priceTexts list.
  if (/\b(?:save|off|discount|rebate|coupon|clearance|shipping|free|was|starting|from)\b/i.test(s)) return null;
  // Reject any bare pack-size label ("78 oz", "78 ounces", "18 lbs",
  // "2 gallons", "1,000 mL", "4 x 30 g") — a DOM list can show a size/variant
  // label before the real price, and a size is not a price. parsePackSize covers
  // every singular/plural/multipack/fraction form a hand regex would miss; a true
  // price ("$95.00") has no unit, so it parses to null and passes through. Commas
  // are stripped first so "1,000 mL" is seen as 1000 mL, not 0.
  if (parsePackSize(s.replace(/,/g, '').replace(/\./g, ' '))) return null;
  // Numbers, allowing thousands separators: "1,234.50" is one token.
  const numbers = s.match(/\d[\d,]*(?:\.\d+)?/g);
  if (!numbers || numbers.length !== 1) return null; // 0 = no price, >1 = range/ambiguous
  return numbers[0];
}

// Parse a price string into a positive number, or null. Strict: rejects ranges,
// "call for price", empty, non-positive, and percentages. "$1,234.50" -> 1234.5.
function parsePriceText(text) {
  const token = matchPriceToken(text);
  if (token == null) return null;
  const n = Number(token.replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

// Money-path variant (backlink manager plan §5): integer cents derived from the
// MATCHED DECIMAL TOKEN as a string, never via binary floats — Math.round(n*100)
// mis-rounds values like 10.075 because the original digits are already lost.
// Same rejection rules as parsePriceText; additionally, a token with more than
// two fractional digits returns null BEFORE any Number conversion (the caller
// parks a price-entry card instead of guessing). "USD 95" -> 9500.
function parsePriceTextCents(text) {
  const token = matchPriceToken(text);
  if (token == null) return null;
  const [dollars, fraction = ''] = token.replace(/,/g, '').split('.');
  if (fraction.length > 2) return null;
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0') || '0');
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  return cents;
}

// Pull a usable price out of one JSON-LD Offer/AggregateOffer node.
function offerPrice(offer) {
  if (!offer || typeof offer !== 'object') return null;
  const raw = offer.price
    ?? offer.lowPrice
    ?? (offer.priceSpecification && offer.priceSpecification.price);
  if (raw == null) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
  }
  // A string price carrying a non-USD currency marker ("CA$95", "EUR 95") is
  // rejected — collectJsonLdOffers defaults a missing priceCurrency to USD, so
  // this would otherwise be ranked/reported as USD past the non-USD guards.
  if (hasNonUsdCurrency(String(raw))) return null;
  // String prices go through the strict single-token parser, so an ambiguous
  // range like "$95.00-99" or "89-95" is rejected instead of being mashed into
  // a bogus number by stripping the separators.
  return parsePriceText(raw);
}

// Parse one JSON-LD block, tolerating the raw control characters (unescaped
// newlines/tabs inside description strings) that real vendor markup ships and
// strict JSON.parse rejects. Returns null if it's genuinely unparseable.
function safeJsonParse(raw) {
  try { return JSON.parse(raw); } catch {
    try { return JSON.parse(String(raw).replace(/[\u0000-\u001F]+/g, ' ')); } catch { return null; }
  }
}

// Collect EVERY priced offer across all JSON-LD blocks as
// { price, currency, availabilityRaw, name }. The name prefers the per-offer
// name (which carries the variant size on a multi-size page, e.g.
// "Taurus SC Termiticide 78 oz."), falling back to the product node's name.
function collectJsonLdOffers(jsonLdStrings) {
  const blocks = Array.isArray(jsonLdStrings) ? jsonLdStrings : [jsonLdStrings];
  const offers = [];
  for (const raw of blocks) {
    const parsed = safeJsonParse(raw);
    if (!parsed) continue;
    const nodes = [];
    const walk = (n) => {
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n && typeof n === 'object') {
        nodes.push(n);
        // Product JSON-LD is commonly nested under @graph or WebPage.mainEntity.
        if (Array.isArray(n['@graph'])) n['@graph'].forEach(walk);
        if (n.mainEntity) walk(n.mainEntity);
      }
    };
    walk(parsed);
    for (const node of nodes) {
      const nodeType = node['@type'];
      let list;
      if (node.offers) {
        list = Array.isArray(node.offers) ? node.offers : [node.offers];
      } else if (nodeType === 'Offer' || nodeType === 'AggregateOffer' || offerPrice(node) != null) {
        // The node IS a top-level / @graph Offer (price + itemOffered), not a
        // Product wrapping an offers array.
        list = [node];
      } else {
        continue;
      }
      const nodeName = typeof node.name === 'string' ? node.name
        : (typeof node.title === 'string' ? node.title : null);
      // Expand an AggregateOffer that wraps concrete variant offers in a nested
      // `offers` array — those carry the per-variant name/size/price. Keep the
      // aggregate's own lowPrice only if none of its nested offers are priced.
      const flat = [];
      for (const o of list) {
        if (o && o['@type'] === 'AggregateOffer' && o.offers) {
          const nested = Array.isArray(o.offers) ? o.offers : [o.offers];
          // Children that omit priceCurrency / availability inherit the
          // aggregate's — so a CAD parent isn't read as USD, and a sold-out
          // aggregate's children aren't emitted as 'unknown' (which compare
          // keeps eligible).
          const parentCur = o.priceCurrency || (o.priceSpecification && o.priceSpecification.priceCurrency) || null;
          const parentAvail = o.availability || o.availabilityStatus || null;
          for (const n of nested) {
            if (!n) { flat.push(n); continue; }
            const child = { ...n };
            // A child's OWN declaration may live in priceSpecification; only a
            // child with no declaration at all inherits the parent's, and a
            // parent/child CONFLICT (USD aggregate, CAD variant) is flagged
            // so the child's currency is never attested as explicit.
            const childCur = child.priceCurrency || (child.priceSpecification && child.priceSpecification.priceCurrency) || null;
            if (parentCur && !childCur) child.priceCurrency = parentCur;
            else if (parentCur && childCur && String(parentCur).toUpperCase() !== String(childCur).toUpperCase()) child.__currencyConflict = true;
            if (parentAvail && !child.availability && !child.availabilityStatus) child.availability = parentAvail;
            flat.push(child);
          }
          if (offerPrice(o) != null && !nested.some((n) => offerPrice(n) != null)) flat.push(o);
        } else {
          flat.push(o);
        }
      }
      for (const o of flat) {
        const price = offerPrice(o);
        if (price == null) continue;
        // Prefer the offer's own name (variant size), then its itemOffered.name
        // (top-level Offer pages), then the product node's name.
        const offerName = (typeof o.name === 'string' && o.name)
          || (o.itemOffered && typeof o.itemOffered.name === 'string' && o.itemOffered.name)
          || null;
        offers.push({
          price,
          currency: o.priceCurrency
            || (o.priceSpecification && o.priceSpecification.priceCurrency)
            || 'USD',
          availabilityRaw: o.availability || o.availabilityStatus || null,
          // name = display name (offer's own / itemOffered, else product node).
          // ownName = ONLY the per-offer size evidence — a nameless offer must
          // NOT inherit the product node's size, or every nameless/AggregateOffer
          // price would appear to match the requested pack size.
          name: offerName || nodeName,
          ownName: offerName,
          // AggregateOffer.lowPrice is a cheapest-variant price, not proof of any
          // one pack size — flagged so a size-specific scan won't accept it.
          aggregate: o['@type'] === 'AggregateOffer' || (o.price == null && o.lowPrice != null),
          // Whether the markup DECLARED the currency (vs the USD default
          // above) — a consumer proving a currency claim must not accept the
          // default as evidence.
          // …and never when the offer contradicts ITSELF (priceCurrency USD
          // beside priceSpecification.priceCurrency CAD) — the direct field
          // is still reported above, but nothing may attest it.
          explicitCurrency: !o.__currencyConflict
            && !(o.priceCurrency && o.priceSpecification && o.priceSpecification.priceCurrency
              && String(o.priceCurrency).toUpperCase() !== String(o.priceSpecification.priceCurrency).toUpperCase())
            && !!(o.priceCurrency || (o.priceSpecification && o.priceSpecification.priceCurrency)),
        });
      }
    }
  }
  return offers;
}

// Drop offers that are exact copies of an earlier one: same numeric price, currency,
// availability (schema.org http/https spellings map to the same value), display name,
// own name, aggregate flag and currency attestation. Two offers that differ in ANY of
// these stay separate. PURE; keeps first-seen order.
function dedupeExactOffers(offers) {
  const seen = new Set();
  const out = [];
  for (const o of offers || []) {
    const key = JSON.stringify([
      Number(o.price),
      String(o.currency || 'USD').toUpperCase(),
      mapAvailability(o.availabilityRaw),
      o.name == null ? null : o.name,
      o.ownName == null ? null : o.ownName,
      !!o.aggregate,
      !!o.explicitCurrency,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(o);
  }
  return out;
}

// Buyability rank for choosing among same-pool offers: a limited-stock price is
// still purchasable and must beat a sold-out one; backorder is unbuyable like
// out_of_stock (lower than 'unknown', so an unknown buyable offer wins over it).
const AVAIL_RANK = { in_stock: 3, limited: 2, unknown: 1, backorder: 0, out_of_stock: 0 };

// Choose one offer from a pool: highest buyability, then CHEAPEST among equals
// (so a sale price beats MSRP, not just whichever the page listed first).
function pickBestOffer(pool) {
  let best = null;
  let bestRank = -1;
  for (const o of pool) {
    const availability = mapAvailability(o.availabilityRaw);
    const rank = AVAIL_RANK[availability] ?? 1;
    const better = !best || rank > bestRank || (rank === bestRank && o.price < best.price);
    if (better) {
      best = { price: o.price, currency: o.currency || 'USD', availability, name: o.name };
      bestRank = rank;
    }
  }
  return best;
}

// Is this pack the one a scan looks for: the same basis and, for ounces, within a few percent. A count is exact.
const COUNT_TOLERANCE = 1e-9;
function isTargetPack(quantity, { target, sizeTolerance = 0.05 }) {
  const pack = packAmount(quantity);
  if (!pack || pack.per !== target.per) return false;
  return Math.abs(pack.amount - target.amount) / target.amount <= (target.per === 'each' ? COUNT_TOLERANCE : sizeTolerance);
}

// Find the best Product/Offer across raw JSON-LD <script> strings and return
// { price, currency, availability, name } or null.
//   opts.target: size-specific scan (packAmount of the pack we want). Match ONLY on per-offer size evidence
//   (ownName). On a multi-offer page, a nameless/AggregateOffer price can't be
//   attributed to a size, so we never guess — if nothing substantiates the
//   target size we return null rather than pairing a wrong-size price with the
//   requested quantity. A single offer is the product itself, so its display
//   name (which may come from the product node) is allowed as size evidence.
// Within the chosen pool, prefers an in-stock priced offer over an out-of-stock.
function extractJsonLdOffer(jsonLdStrings, opts = {}) {
  // Collapse exact duplicates first: a storefront that prints the same Product block twice
  // (Veseris, 2026-10) is ONE offer, not two competing ones. collectJsonLdOffers itself
  // stays raw so its other callers keep seeing every block.
  const offers = dedupeExactOffers(collectJsonLdOffers(jsonLdStrings));
  if (!offers.length) return null;

  if (opts.target) {
    const matchesTarget = (sizeText) => isTargetPack(packToken(sizeText, opts.target.per), opts);
    // Trustworthy variant matches: the offer's OWN name parses to the size.
    let pool = offers.filter((o) => o.ownName && matchesTarget(o.ownName));
    if (!pool.length && offers.length === 1) {
      // Single CONCRETE offer = the whole product. Accept it when the size is
      // substantiated by the offer's display name OR the page TITLE (opts.title) — some
      // storefronts use a separate URL per size (Veseris: ".../primo-maxx-...-1-gal"),
      // where the lone offer is nameless but the title states the size, so that price IS
      // tied to the requested pack. A name+title with NO size still can't be tied (don't
      // guess); an AggregateOffer lowPrice is never accepted this way; price must be > 0.
      const only = offers[0];
      const sized = matchesTarget(only.name) || (opts.title && matchesTarget(opts.title));
      if (!only.aggregate && sized && Number(only.price) > 0) pool = offers;
    }
    if (!pool.length) return null;
    const best = pickBestOffer(pool);
    // Flag when the page had MORE THAN ONE same-size offer: the winner was chosen
    // by price among them, so a page-body EPA can't be assumed to belong to it
    // (verifyMatch then requires the name to corroborate a body-only EPA).
    return best && { ...best, competingSameSize: pool.length > 1 };
  }

  return pickBestOffer(offers);
}

// Pull the first pack-size-looking token ("78 oz", "2.5 gal", "1/2 gal",
// "18 lb") out of a free product title, for the quantity field. Returns the raw
// substring (final parse happens via quantityToOz) or null. Longer unit spellings
// are listed first so "gallon" isn't clipped to "gal". Bare single-letter g / l
// are intentionally excluded — pesticide names are full of formulation codes
// ("Dominion 2L", "2G granular", "4F") that would misread as 2 liters / 2 grams.
const SIZE_UNITS = 'fl\\.?\\s*oz|ounce|oz|gallon|gal|quart|qt|pint|pt|pound|lb|liter|litre|ml|kg|gram';
// Multi-pack first: "4 x 78 oz", "4x30g", "2 x 2.5 gal". Returned whole ("4 x 78
// oz") so quantityToOz -> parsePackSize applies the multiplier (a 4 x 78 oz CASE
// is 312 oz, NOT a single 78 oz — critical so a case can't match a single-size
// scan). Bare g/l are allowed HERE because the "N x M unit" shape disambiguates
// them from formulation codes ("Dominion 2L", "2G").
// Numeric tokens allow a thousands comma ("1,000 mL") — stripped on the way out
// so parsePackSize sees "1000 mL", not a regex match starting at "000 mL".
const MULTIPACK_RE = new RegExp(`(\\d[\\d,]*)\\s*x\\s*(\\d[\\d,]*(?:\\.\\d+)?(?:\\s*\\/\\s*\\d+)?)\\s*(${SIZE_UNITS}|gram|g|l)s?\\b`, 'i');
// Container multipack: "4 tubes / 30 grams", "4 tubes x 30 grams", "2 bottles / 1 gal" -> count x size.
// parsePackSize already reads this "N <container> / M unit" form; the token must
// keep the container word so the count survives (else it collapses to "30 g").
const CONTAINER_MULTIPACK_RE = new RegExp(`(\\d+)\\s+[a-z]+\\s*(?:\\/|\\bx\\b)\\s*(\\d[\\d,]*(?:\\.\\d+)?(?:\\s*\\/\\s*\\d+)?)\\s*(${SIZE_UNITS}|gram|g|l)s?\\b`, 'i');
// Parse "30", "2.5", or a fraction "1/2" into a number (or null).
const numericAmount = (s) => {
  const t = String(s).replace(/[\s,]/g, '');
  const f = t.match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
  if (f) { const d = Number(f[2]); return d ? Number(f[1]) / d : null; }
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
// Mixed number: "2 1/2 gal" -> 2.5 gal. Matched whole before the fraction
// fallback, which would otherwise read just the "1/2 gal" tail (0.5 gal).
const MIXED_RE = new RegExp(`(\\d+)\\s+(\\d+\\s*\\/\\s*\\d+)\\s*(${SIZE_UNITS})s?\\b`, 'i');
const SIZE_UNIT_RE = new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?(?:\\s*\\/\\s*\\d+)?)\\s*(${SIZE_UNITS})s?\\b`, 'i');
// Normalize a captured unit: drop the dot in "fl. oz" and collapse spaces, so
// parsePackSize (which only knows alpha/space units) can resolve it.
const cleanUnit = (u) => String(u).replace(/\./g, '').replace(/\s+/g, ' ').trim();
const cleanNum = (n) => String(n).replace(/[\s,]/g, '');
// Two ways stores write a size that would read as another one: ".226 oz" (not 226 oz) and "1 oz/box of 10" (ten, not one).
const POINT_FIRST_RE = /(^|[\s(:-])\.(?=\d)/g;
const BOX_OF_RE = new RegExp(`(?:(\\d+)\\s+(?=\\d+\\s*\\/))?(\\d[\\d,]*(?:\\.\\d+)?(?:\\s*\\/\\s*\\d+)?)\\s*(${SIZE_UNITS})s?\\s*\\/\\s*(?:box|case|pack)\\s+of\\s+(\\d+)\\b`, 'i');
const plainSizes = (text) => String(text || '').replace(POINT_FIRST_RE, (_, lead) => `${lead}0.`).replace(BOX_OF_RE, (_, whole, amount, unit, count) => `${count} x ${Number(whole || 0) + numericAmount(amount)} ${unit}`);
function extractSizeToken(text) {
  const s = plainSizes(text);
  const mp = s.match(MULTIPACK_RE);
  if (mp) return `${cleanNum(mp[1])} x ${cleanNum(mp[2])} ${cleanUnit(mp[3])}`.trim();
  const cm = s.match(CONTAINER_MULTIPACK_RE);
  if (cm) {
    // Compute count x per-unit here (handles a fractional per-unit "1/2") rather
    // than hand parsePackSize "N container / M unit", which misreads a fraction.
    const count = Number(cleanNum(cm[1]));
    const per = numericAmount(cm[2]);
    if (count > 0 && per != null) {
      return `${Math.round(count * per * 1e6) / 1e6} ${cleanUnit(cm[3])}`.trim();
    }
  }
  const mx = s.match(MIXED_RE);
  if (mx) return `${mx[1]} ${mx[2].replace(/\s+/g, '')} ${cleanUnit(mx[3])}`.trim();
  const m = s.match(SIZE_UNIT_RE);
  if (!m) return null;
  return `${cleanNum(m[1])} ${cleanUnit(m[2])}`.trim();
}

// ---- Packs counted in pieces: traps, stations, glue boards, briquets, dunks ----
// The number must not end a code or a decimal ("M12 Pack", "0.60 each") or be a price.
const PIECES = '(?<![\\w$./]|\\d-)(\\d[\\d,]*)';
const BOX = '(?:case|cs|box|bx|carton|bag|pack|package|pkg|set)';
const COUNT_RES = [
  new RegExp(`${PIECES}[\\s-]*(?:count|ct|pack|pk|pcs?|pieces?|each|ea)\\b`, 'gi'), // "12 Pack", "72-ct"
  new RegExp(`\\b${BOX}\\s*(?:of|\\/)\\s*(\\d[\\d,]*)\\b(?!\\.\\d|\\s*(?:${SIZE_UNITS})s?\\b)`, 'gi'), // "Case of 12", "box/12"
  new RegExp(`${PIECES}\\s*(?:\\/|per\\b)\\s*${BOX}\\b`, 'gi'), // "16/case", "72 per case"
  new RegExp(`(?<!\\b(?:with|w\\/|holds|fits|covers|treats|includes|including|plus|and|for|to|of)\\s*)${PIECES}\\s+(?:stations|cartridges|traps|boards|blocks|briquets|briquettes|dunks|tablets|stakes|refills|placements)\\b`, 'gi'), // "10 stations"
];
const ONE_RE = /(?<!\d\s?)\beach\b|\bsold (?:individually|singly)\b|\(single\)|\bsingle (?:trap|station|unit|piece|board|cartridge)\b/i;
// Several packs of several pieces: "2 x 12 count", "6 packs of 12". The title does not say what one price buys.
const PACKS_OF_PACKS_RE = /\d\s*x\s*\d[\d,]*[\s-]*(?:count|ct|pack|pk|pcs?|pieces?)\b|\b(?:packs|cases|boxes|cartons)\b/i;

// How many pieces a store title says one pack holds, as "12 count", or null: none stated, two that differ, or the count of a
// measured multipack ("pack of 4 x 30 g"). A title that states no count is never taken for one piece unless it says so.
function extractCountToken(text) {
  const s = String(text || '');
  if (PACKS_OF_PACKS_RE.test(s) || MULTIPACK_RE.test(s) || CONTAINER_MULTIPACK_RE.test(s)) return null;
  const counts = COUNT_RES.flatMap((re) => [...s.matchAll(re)].map((m) => Number(cleanNum(m[1]))));
  const [count, ...others] = [...new Set([...counts, ...(ONE_RE.test(s) ? [1] : [])])];
  return count > 0 && !others.length ? `${count} count` : null;
}

// The pack a text states, read the way our product is sold: `per` is its basis (packAmount). A weight in the title of
// something we buy by the piece is not its pack, and a count never stands in for ounces.
const packToken = (text, per) => (per === 'each' ? extractCountToken(text) : extractSizeToken(text));

// A non-USD currency marker: a non-$ symbol, a 3-letter ISO code (not USD), or a
// letter-prefixed dollar (C$, CA$, AU$ …; US$ / bare $ stay USD).
function hasNonUsdCurrency(s) {
  return /[€£¥₹₩₪₫₴฿]/.test(s)
    || /\b(?:EUR|GBP|CAD|AUD|JPY|CNY|CHF|MXN|NZD|HKD|SEK|NOK|DKK|BRL|INR|RUB|ZAR)\b/i.test(s)
    || /\b(?:C|CA|A|AU|NZ|HK|MX|R|S)\$/i.test(s);
}

// DOM fallback when JSON-LD has no price. `snapshot` is a small object the
// adapter builds via page.evaluate: { priceTexts: [], title, availabilityText }.
// DOM prices are assumed USD, so a text carrying a non-USD currency is skipped
// (it would otherwise be queued as a USD price, bypassing the scanner's guard).
function extractDomPrice(snapshot = {}) {
  const texts = Array.isArray(snapshot.priceTexts) ? snapshot.priceTexts : [];
  let price = null;
  for (const t of texts) {
    if (hasNonUsdCurrency(t)) continue;
    const p = parsePriceText(t);
    if (p != null) { price = p; break; }
  }
  if (price == null) return null;
  return {
    price,
    currency: 'USD',
    availability: mapAvailability(snapshot.availabilityText),
    name: typeof snapshot.title === 'string' ? snapshot.title : null,
  };
}

// Some storefronts list each purchasable VARIANT with its own size label + price
// (Magento jsonConfig), while the page-level JSON-LD Offer/title carry no size — so the
// size-gated JSON-LD path abandons the whole multi-variant page even though the size IS
// stated, just elsewhere. Variant labels vary ("Pack (4x30gm)", "8 Ounce"); normalize the
// gram abbreviation "gm"/"gms" -> "gram" so the size parser recognizes it. It must become
// "gram", NOT bare "g": extractSizeToken intentionally rejects a lone "g" on a SINGLE-size
// label (pesticide formulation codes like "Dominion 2L", "2G"), so "30 gm" -> "30g" would
// be dropped, while "30 gram" parses. (Scoped here so the tuned extractSizeToken stays
// untouched; the multipack path accepts "g" too, but "gram" is correct for both.)
function normalizeSizeLabel(label) {
  return String(label == null ? '' : label).replace(/(\d)\s*gms?\b/gi, '$1 gram');
}

// Some storefronts render each purchasable size as an option "card" whose text is
// "<label> (<size>) $<price>" — e.g. "jug (2.5 gal) $299.98", "box (4 x 30g tubes) $26.98"
// (DoMyOwn). Parse the parenthesized size + the price into the same {size, price,
// availabilityRaw} shape pickVariantOffer consumes. A card flagged sold out -> OutOfStock.
// Pure + unit-tested; the adapter only collects the raw card texts in the browser.
function variantsFromOptionCards(texts) {
  const out = [];
  for (const raw of texts || []) {
    const t = String(raw == null ? '' : raw);
    const sizeM = t.match(/\(([^)]+)\)/);
    const priceM = t.match(/\$\s*([\d,]+(?:\.\d+)?)/);
    if (!sizeM || !priceM) continue;
    const price = Number(priceM[1].replace(/,/g, ''));
    if (!Number.isFinite(price) || price <= 0) continue;
    const availabilityRaw = /out of stock|sold out|unavailable|backorder/i.test(t) ? 'OutOfStock' : null;
    out.push({ size: sizeM[1].trim(), price, availabilityRaw });
  }
  return out;
}

// Pick the variant whose stated size matches the requested pack. These size-explicit
// variants are AUTHORITATIVE (each price is tied to a size), so we match exactly and
// never guess a different one. `variants`: [{ size, price, availabilityRaw? }]. Among
// same-size variants, prefer in-stock then cheapest (mirrors pickBestOffer). Returns a
// { price, currency, availability, quantity, competingSameSize } offer or null when our
// size isn't offered.
function pickVariantOffer(variants, opts = {}) {
  if (!Array.isArray(variants) || !opts.target) return null;
  const pool = [];
  for (const v of variants) {
    const price = Number(v && v.price);
    if (!Number.isFinite(price) || price <= 0) continue;
    // Store the CANONICAL size token as the quantity, not the raw label: downstream
    // verifyMatch and the $/oz calc re-parse this string with quantityToOz, which (unlike
    // extractSizeToken) doesn't normalize a space-less multipack — quantityToOz("Pack
    // (4x30gm)")=1.06 (drops the 4x) but quantityToOz("4 x 30 g")=4.23. extractSizeToken
    // yields that canonical "4 x 30 g", so persist it to keep matching + pricing consistent.
    const token = packToken(normalizeSizeLabel(v && v.size), opts.target.per);
    if (!isTargetPack(token, opts)) continue;
    pool.push({ price, availabilityRaw: (v && v.availabilityRaw) || null, size: token, id: (v && v.id != null) ? v.id : null, shipping: v.shipping });
  }
  const rankOf = ({ availability }) => AVAIL_RANK[availability] ?? 1;
  const [best] = pool.map((o) => ({ ...o, availability: mapAvailability(o.availabilityRaw) })).sort((a, b) => rankOf(b) - rankOf(a) || a.price - b.price);
  if (!best) return null;
  // competingSameSize: more than one variant of our exact size (winner chosen by price),
  // so a page-body EPA can't be assumed to belong to it — same semantics as the JSON-LD path.
  // fromVariant: marks this as variant-derived so callers never promote PAGE-level stock
  // text onto it (its availability is per-child, from the salable map, or honestly unknown).
  // variantId: the source variant's id (when the caller supplied one), so an adapter can build a proof URL of the PRICED
  // variant, not the page default. null for variant sources that have no id (Magento/option-card).
  return { price: best.price, currency: 'USD', availability: best.availability, quantity: best.size, variantId: best.id, shipping: best.shipping, competingSameSize: pool.length > 1, fromVariant: true };
}

// Size-explicit variants come either from a structured config (Magento jsonConfig ->
// snapshot.variants) or from option-card text (DoMyOwn -> snapshot.optionCardTexts).
const sizedVariants = ({ variants, optionCardTexts }) => (Array.isArray(variants) && variants.length ? variants : variantsFromOptionCards(optionCardTexts));

// Only the same size is one pack here: 24 oz and 25 oz are two.
const SAME_PACK = 0.005;
const isSamePack = (a, b) => Math.abs(a - b) / b <= SAME_PACK;
const sizeOf = (text, per) => packToken(normalizeSizeLabel(text), per);
const distinctSizes = (labels, per) => labels.map((label) => amountOf(sizeOf(label, per))).filter(Boolean)
  .reduce((sizes, size) => (sizes.some((known) => isSamePack(size, known)) ? sizes : [...sizes, size]), []);

// A page's offer in every pack size it states, one per size. We buy on cost per ounce (owner 2026-12-29), so a bigger or
// smaller pack is worth keeping too.
const packsOfVariants = (variants, per = 'oz') => distinctSizes((variants || []).map(({ size }) => size), per)
  .map((amount) => pickVariantOffer(variants, { target: { per, amount }, sizeTolerance: SAME_PACK })).filter(Boolean);

// The same from a scraped page: its size rows, else what its structured offers or its one shown price prove. Several offers
// can be several products, so each name keeps its own price and the page's EPA number proves none of them. A page with one
// price is read as when we look for the size it states.
function packsOfSnapshot(snapshot, per = 'oz') {
  const variants = sizedVariants(snapshot);
  if (variants.length) return packsOfVariants(variants, per);
  const offers = dedupeExactOffers(collectJsonLdOffers(snapshot.jsonLd || []));
  if (offers.length > 1 || offers[0]?.aggregate) return packsOfOffers(offers, per);
  const amountIn = (text) => amountOf(sizeOf(text, per));
  const amount = [offers[0]?.ownName, offers[0]?.name, snapshot.title].map(amountIn).find(Boolean);
  const offer = amount && offerFromSnapshot(snapshot, { target: { per, amount }, sizeTolerance: SAME_PACK });
  return offer ? [{ ...offer, quantity: sizeOf([offer.name, snapshot.title].find(amountIn), per), competingSameSize: false }] : [];
}

function packsOfOffers(offers, per) {
  const named = offers.filter(({ aggregate, currency, ownName }) => !aggregate && String(currency).toUpperCase() === 'USD' && sizeOf(ownName, per));
  return [...new Set(named.map(({ ownName }) => ownName))]
    .map((name) => pickBestOffer(named.filter(({ ownName }) => ownName === name)))
    .map((offer) => ({ ...offer, quantity: sizeOf(offer.name, per), competingSameSize: true }));
}

// One pack for each size, the one to buy: in stock first, then the lowest price.
function bestPerSize(packs) {
  const rankOf = ({ availability }) => AVAIL_RANK[availability] ?? 1;
  const sorted = [...packs].sort((a, b) => rankOf(b) - rankOf(a) || a.price - b.price);
  return sorted.filter((pack, i) => sorted.findIndex(({ quantity }) => isSamePack(amountOf(quantity), amountOf(pack.quantity))) === i);
}

// A page's candidate with its other packs beside it. A page without our size (no candidate) still gives its packs: it is then no match itself.
function withOtherPacks(candidate, packs) {
  const others = candidate ? packs.filter((pack) => !isSamePack(amountOf(pack.quantity), amountOf(candidate.quantity) || Infinity)) : packs;
  return others.length ? { ...(candidate || others[0]), other_packs: others } : candidate;
}

// Pick the offer from a scraped snapshot { jsonLd, priceTexts, title,
// availabilityText, variants }. Size-explicit VARIANTS first (authoritative per-size
// pricing), then size-aware JSON-LD, then a DOM price ONLY when the JSON-LD carried NO
// offers at all. If JSON-LD HAD offers but none substantiate opts.target, return null —
// the structured data is authoritative and simply doesn't list our size, so a DOM price
// (almost always a different / default variant) must not be reported as the requested pack.
function offerFromSnapshot(snapshot = {}, opts = {}) {
  const jsonLd = snapshot.jsonLd || [];

  const variants = sizedVariants(snapshot);

  // Variant-explicit offers win on a size-specific scan: a multi-variant page whose
  // JSON-LD/title omit the size is no longer abandoned. If no variant matches our size we
  // fall THROUGH to the (conservative) JSON-LD/DOM path rather than returning null, so a
  // flaky/empty variant scrape can't suppress a legitimate single-offer match.
  const variant = pickVariantOffer(variants, opts);
  if (variant) {
    variant.name = (typeof snapshot.title === 'string' && snapshot.title) || null;
    // Do NOT promote page-level availabilityText onto a variant: on a multi-variant page
    // that text is the default selection's stock, not the matched child's. Per-child
    // availability already came from the variant source (jsonConfig salable map, or the
    // option card's own sold-out text).
    return variant;
  }

  // Pass the page title so a single nameless offer on a per-size URL (Veseris) can be tied
  // to the target size by the title.
  const ldOffer = extractJsonLdOffer(jsonLd, { ...opts, title: snapshot.title });
  if (ldOffer) {
    // When structured data priced the offer but omitted availability, fall back
    // to the DOM availability text — otherwise a page whose DOM says out of
    // stock / backorder stays 'unknown', which compare keeps eligible and could
    // crown as the winning savings opportunity. Explicit JSON-LD availability
    // is left as-is.
    if (ldOffer.availability === 'unknown' && snapshot.availabilityText) {
      const domAvail = mapAvailability(snapshot.availabilityText);
      if (domAvail !== 'unknown') ldOffer.availability = domAvail;
    }
    return ldOffer;
  }
  if (collectJsonLdOffers(jsonLd).length > 0) return null;
  const dom = extractDomPrice(snapshot);
  if (!dom) return null;
  // A DOM price can't be tied to a specific variant. On a size-specific scan,
  // only trust it when the page TITLE substantiates the target size — otherwise
  // a default / "starting at" price for another variant could be reported as the
  // requested pack. (The same size gate the JSON-LD path applies.)
  return opts.target && !isTargetPack(packToken(dom.name, opts.target.per), opts) ? null : dom;
}

// What one ounce or one piece of a pack costs, unrounded: { per, rate }, or null when the pack cannot be read.
function unitRate(price, quantity) {
  const pack = packAmount(quantity);
  return pack && Number(price) > 0 ? { per: pack.per, rate: Number(price) / pack.amount } : null;
}

// $ per oz-equivalent, matching the inventory pipeline's basis
// (product-costing.normalizeQuantityToOz). Returns null when the pack size
// can't be parsed — never 0 (a 0 would poison best-price ordering downstream).
function deriveNormalizedUnitPrice(price, quantity) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return null;
  const oz = quantityToOz(quantity);
  if (!oz || oz <= 0) return null;
  return Math.round((p / oz) * 1e6) / 1e6;
}

function nameTokens(s) {
  return new Set(
    String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3),
  );
}
function tokenOverlap(a, b) {
  const A = nameTokens(a);
  const B = nameTokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / Math.min(A.size, B.size);
}

// Shared distinctive-token count + the expected name's token count. verifyMatch
// scores coverage of the EXPECTED (branded) name rather than the smaller set —
// otherwise a generic subset like "Termiticide 78 oz" scores a perfect overlap
// against "Taurus SC Termiticide" and slips past the trust gate.
function sharedTokenStats(scrapedName, expectedName) {
  const A = nameTokens(scrapedName);
  const B = nameTokens(expectedName);
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return { inter, expectedSize: B.size };
}

// Count shared tokens that are DISTINCTIVE — i.e. NOT generic category/application or
// marketing words (NAME_CATEGORY_WORDS / GENERIC_WORDS, declared below but initialized
// at module load, before verifyMatch is ever called). A name match needs at least one
// of these so two products that merely share a category phrase ("post emergent liquid
// herbicide") can't verify each other.
function sharedDistinctiveCount(scrapedName, expectedName) {
  const B = nameTokens(expectedName);
  let n = 0;
  for (const t of nameTokens(scrapedName)) {
    if (B.has(t) && !NAME_CATEGORY_WORDS.has(t) && !GENERIC_WORDS.has(t)) n += 1;
  }
  return n;
}

// Pesticide formulation codes (SC, CS, EC, WP, 2L, XTS, I/T, …) are the short
// tokens nameTokens drops, yet they separate otherwise same-brand products
// (Taurus SC vs Taurus CS, Bifen I/T vs Bifen XTS). Collect them so verifyMatch
// can require a confirmed formulation, not just brand + generic-category overlap.
// Excludes unit abbreviations and generic category/marketing words so they're
// not treated as a formulation.
const UNIT_ABBREVS = new Set(['oz', 'ml', 'lb', 'pt', 'qt', 'fl', 'cc', 'kg', 'gm', 'gr', 'gal']);
const GENERIC_WORDS = new Set([
  'pro', 'max', 'plus', 'the', 'and', 'for', 'with', 'kit', 'new', 'bug', 'pest',
  'lawn', 'turf', 'use', 'gel', 'dry', 'wet', 'oil', 'igr', // igr: a kind of product (Tekko Pro IGR is Tekko Pro)
  // packaging descriptors — not a formulation ('cs' is intentionally NOT here;
  // it's the CS formulation code, e.g. Taurus CS)
  'jug', 'can', 'bag', 'box', 'pak', 'tub', 'jar', 'ea',
]);
// Category / application-type words that appear across MANY unrelated products, so they
// DON'T identify one. A name match must share at least one token OUTSIDE this set (an
// actual brand/active token) — otherwise "Post Emergent Liquid Herbicide" alone would
// verify two different herbicides (e.g. Tenacity/mesotrione vs a 2,4-D Three-Way).
const NAME_CATEGORY_WORDS = new Set([
  // pesticide categories (singular + plural)
  'herbicide', 'herbicides', 'insecticide', 'insecticides', 'fungicide', 'fungicides',
  'termiticide', 'termiticides', 'miticide', 'miticides', 'pesticide', 'pesticides',
  'rodenticide', 'rodenticides', 'nematicide', 'nematicides', 'fertilizer', 'fertilizers',
  'algaecide', 'algaecides', 'fumigant', 'adjuvant', 'surfactant', 'pgr',
  // application / formulation-type descriptors
  'post', 'pre', 'emergent', 'emergence', 'selective', 'nonselective', 'systemic',
  'liquid', 'granular', 'granules', 'granule', 'concentrate', 'concentrated', 'soluble',
  'wettable', 'flowable', 'dust', 'bait', 'ready', 'spray', 'sprayable', 'broadleaf',
  'professional', 'ornamental', 'weed', 'weeds', 'grass', 'control',
]);
// Single-letter formulation suffixes that genuinely separate products:
// G granular, D dust, F flowable, L liquid, W wettable (Demand CS vs Demand G).
const SINGLE_CHAR_FORM = new Set(['g', 'd', 'f', 'l', 'w']);
// A unit abbreviation OR its plural ("lbs" -> "lb", "ozs" -> "oz"), so a plural
// unit in one name and singular in the other isn't treated as a mismatched
// formulation code. "cs" -> "c" (not a unit) stays a real formulation.
const isUnitAbbrev = (w) => UNIT_ABBREVS.has(w) || (w.endsWith('s') && UNIT_ABBREVS.has(w.slice(0, -1)));
function formulationCodes(name) {
  const raw = String(name || '').toLowerCase();
  const codes = new Set();
  // Slashed markers like "I/T", "F/C" -> "it", "fc" (lost when slashes are
  // stripped to spaces and the letters become 1-char tokens).
  for (const m of raw.matchAll(/\b([a-z])\s*\/\s*([a-z])\b/g)) codes.add(m[1] + m[2]);
  for (const tok of raw.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)) {
    // 2-3 char alphanumeric codes (must contain a letter), minus units / generics
    // / pure numbers (a bare size like "78" or "96" isn't a formulation).
    if (tok.length >= 2 && tok.length <= 3 && /[a-z]/.test(tok)
      && !/^\d+$/.test(tok) && !isUnitAbbrev(tok) && !GENERIC_WORDS.has(tok)) {
      codes.add(tok);
    } else if (tok.length === 1 && SINGLE_CHAR_FORM.has(tok)) {
      codes.add(tok);
    }
  }
  return codes;
}
// Words that describe WHAT a product is or how it is packed, not WHICH product it is — so
// "nonionic surfactant" or "(2.5 gal)" never counts as a brand/product-line token.
const DESCRIPTOR_WORDS = new Set([
  'nonionic', 'non', 'ionic', 'wetting', 'agent', 'agents', 'spreader', 'sticker', 'penetrant',
  'micronutrient', 'micronutrients', 'package', 'packages', 'blend', 'extra', 'premium', 'brand',
  'product', 'products', 'bottle', 'bottles', 'case', 'gallon', 'gallons', 'gal', 'ounce', 'ounces',
  'pound', 'pounds', 'lbs', 'quart', 'pint', 'size', 'pack',
]);

// The brand / product-line tokens of a name: whatever is left after the category,
// generic, descriptor and pure-number vocabularies are removed (LESCO, Induce, Soaker,
// Celsius, Stonewall, 4fl, prodiamine ...).
function brandKeyTokens(name) {
  return new Set([...nameTokens(name)].filter((t) => !NAME_CATEGORY_WORDS.has(t)
    && !GENERIC_WORDS.has(t) && !DESCRIPTOR_WORDS.has(t) && !/^\d+$/.test(t)));
}

// PURE: do the two names name DIFFERENT products even though they share generic words?
//  - fertilizer analysis: reject only when BOTH sides carry an analysis and the expected
//    ones are not all in the scraped name ("15-0-15" vs "0-0-7"). An analysis on one side
//    only is no conflict: catalog aliases drop it ("LESCO 12-0-0 Chelated Iron Plus" is
//    the keeper "LESCO Chelated Iron Plus"), so the rest of the name check decides.
//    nameTokens drops every token under 3 characters, so without this an analysis would
//    never take part in the name overlap at all (2026-10-05 scan: 15-0-15 vs 0-0-7).
//    Parsed by the shared utils/fertilizer-analysis (separators, mixed dashes, dates).
//  - brand / product-line: both names have such tokens and share none ("LESCO 90/10
//    Nonionic Surfactant" vs "Induce Nonionic Surfactant", "LESCO-Wet Plus" vs "Soaker
//    Plus Wetting Agent" share only descriptors / generic words).
// `expectedNames` is every name the catalog row carries (analysis may sit in only one).
function namesConflict(scrapedName, expectedNames) {
  const names = [].concat(expectedNames).filter(Boolean);
  const scrAn = new Set(analysesIn(scrapedName));
  const expAn = new Set(names.flatMap((n) => analysesIn(n)));
  if (scrAn.size && expAn.size && ![...expAn].every((a) => scrAn.has(a))) return true;
  const scrKeys = brandKeyTokens(scrapedName);
  const expKeys = new Set(names.flatMap((n) => [...brandKeyTokens(n)]));
  return scrKeys.size > 0 && expKeys.size > 0 && ![...expKeys].some((t) => scrKeys.has(t));
}

// Who makes or sells it, not which product it is: stores leave it off ("Talak 7.9% F" is our "Atticus Talak 7.9 F").
const MAKER_WORDS = new Set([
  'atticus', 'basf', 'bayer', 'envu', 'syngenta', 'fmc', 'nufarm', 'corteva', 'quali', 'pro', 'prime', 'source', 'control', 'solutions',
  'nisus', 'mgk', 'zoecon', 'rockwell', 'labs', 'bell', 'laboratories', 'pbi', 'gordon', 'amvac', 'albaugh', 'sipcam',
]);
// Right after the brand these make another product (SedgeHammer / SedgeHammer Plus, Tekko Pro / Tekko Trio).
const BRAND_SUFFIXES = ['pro', 'plus', 'max', 'maxx', 'xtra', 'ultra'];
function suffixOf(name, brand) {
  const words = wordsOf(name);
  const after = words[words.indexOf(brand) + 1];
  return BRAND_SUFFIXES.includes(after) ? after : null;
}
// Words that make another product of the same brand anywhere in the name (Hydretain Liquid / Granular).
const SIBLING_WORDS = ['plus', 'max', 'pro', 'extra', 'xtra', 'ultra', 'granular', 'granules', 'dust', 'spray'];
// A name that is only a chemical (Imidacloprid 2F) is sold by many makers, so there the maker counts.
const CHEMICAL_NAME = /(?:prid|oxam|mine|tin|rin|zole|strobin|onil|nil|uron|zone|quat|pyr|ate|xam|oxanil)$/;
const wordsOf = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
const makersIn = (name) => wordsOf(name).filter((w) => MAKER_WORDS.has(w));

// Our product's own words: no maker, no note in brackets, no kind-of-product word. In name order, brand first.
function ownWords(expName) {
  return [...brandKeyTokens(String(expName || '').replace(/\([^)]*\)/g, ' '))].filter((t) => !MAKER_WORDS.has(t));
}

// "Podium (Generic Primo Maxx)": the product it names as its brand-name twin is not the one for sale.
const saleName = (scr) => String(scr || '').replace(/\([^)]*\b(?:generic|alternative|compare|equivalent)\b[^)]*\)/gi, ' ');

// Two products of one brand: right after the brand the listing has a word of its own, and one of ours is missing
// ("Advion Trio Cockroach Gel" is not "Advion Evolution Cockroach Gel"). A kit is never the product alone.
function isSibling(scr, expName) {
  if (wordsOf(scr).includes('kit') && !wordsOf(expName).includes('kit')) return true;
  const own = ownWords(expName);
  const theirs = ownWords(scr);
  const next = theirs[theirs.indexOf(own[0]) + 1];
  if (theirs.includes(own[0]) && suffixOf(scr, own[0]) !== suffixOf(expName, own[0])) return true;
  return theirs.includes(own[0]) && !!next && !own.includes(next) && own[1] !== undefined && !theirs.includes(own[1]);
}

// The scraped name says something ours does not: another maker, another product of the brand, another number or code.
function saysMore(scr, expName) {
  const ours = new Set(wordsOf(expName));
  const theirs = new Set(wordsOf(scr));
  const codes = formulationCodes(expName);
  return makersIn(scr).some((w) => !ours.has(w))
    || SIBLING_WORDS.some((w) => theirs.has(w) && !ours.has(w))
    || [...ours].some((w) => /^\d{3,}$/.test(w) && !theirs.has(w))
    || [...formulationCodes(scr)].some((c) => !codes.has(c));
}

// The scraped name leaves out only words that do not tell products apart: it has our brand and most of our own words.
function coversOwnWords(scr, expName) {
  const own = ownWords(expName);
  const have = nameTokens(scr);
  if (!own.length || own[0] === 'lesco' || !have.has(own[0]) || saysMore(scr, expName)) return false;
  if (CHEMICAL_NAME.test(own[0]) && makersIn(expName).some((w) => !have.has(w))) return false;
  return own.filter((t) => have.has(t)).length / own.length > 0.5;
}

// The name signal is the AND of these named checks, each `(scrapedName, ctx) => bool`
// where ctx = { expName, expNames, nameThreshold, scraped, epaReg }. Erring toward a miss (no savings
// alert) is the safe direction vs. trusting a wrong price.
const NAME_CHECKS = [
  // Coverage of the EXPECTED name (not the smaller token set), AND at least 2 shared
  // tokens when the expected name has them — a lone category word ("Termiticide") can't
  // satisfy the name signal on its own. Single-token brands still match on that token.
  ['coverage', (scr, { expName, nameThreshold }) => {
    const { inter, expectedSize } = sharedTokenStats(scr, expName);
    return ((expectedSize ? inter / expectedSize : 0) >= nameThreshold && inter >= Math.min(2, expectedSize)) || coversOwnWords(scr, expName);
  }],
  // Our brand itself must be there: "Mouse IQ Trap" shares two words with "Victor Mouse Snap Trap" and is another product.
  ['brand', (scr, { expName }) => {
    const [brand] = ownWords(expName);
    return !brand || wordsOf(scr).join('').includes(brand);
  }],
  // The shared tokens must include one OUTSIDE the generic category/application
  // vocabulary — an actual brand/active token. Else two products that only share "post
  // emergent liquid herbicide" would verify each other (Tenacity vs a 2,4-D Three-Way).
  ['distinctive', (scr, { expName }) => sharedDistinctiveCount(scr, expName) >= 1],
  // A formulation code on the expected name that the scraped name lacks is a different
  // formulation of the same brand (Taurus SC vs Taurus CS): it can only verify via EPA.
  ['formulation', (scr, { expName }) => {
    const scrCodes = formulationCodes(scr);
    return [...formulationCodes(expName)].every((c) => scrCodes.has(c));
  }],
  // A spray can of the brand is not its concentrate ("Gentrol Aerosol IGR" is not "Gentrol IGR", 2026-12-30).
  ['aerosol', (scr, { expName }) => !/aerosol/i.test(scr) || /aerosol/i.test(expName)],
  // The listing states another registration: another product, whatever its name.
  ['registration', (_scr, { scraped, epaReg }) => !epaConflict(scraped, epaReg)],
  ['sibling', (scr, { expName }) => !isSibling(scr, expName)],
  // A different fertilizer analysis, or no brand / product-line token in common, is a
  // different product that merely shares generic words.
  ['identity', (scr, { expNames }) => !namesConflict(scr, expNames)],
];

// Normalize an EPA registration to its company-product key ("53883-279-1234" ->
// "53883-279"). The first two segments identify the product; a trailing
// distributor segment is dropped. Returns null if it isn't reg-shaped.
function epaKey(reg) {
  const segs = String(reg || '').match(/\d+/g);
  if (!segs || segs.length < 2) return null;
  if (segs[0].length < 2 || segs[0].length > 7 || segs[1].length > 4) return null;
  return `${segs[0]}-${segs[1]}`;
}

// True if any EPA-reg-shaped token in `text` has the same company-product key as
// the expected reg. Tokenizes (with boundaries) rather than concatenating every
// digit on the page, so a match can't span unrelated prices / SKUs / addresses.
function epaInText(text, expectedReg) {
  const want = epaKey(expectedReg);
  if (!want) return false;
  const tokens = String(text || '').match(/\d{2,7}-\d{1,4}(?:-\d{1,5})?/g) || [];
  return tokens.some((tok) => epaKey(tok) === want);
}

// Every registration the text states as one ("EPA Reg. No. 499-496"), by company-product key.
function statedEpaKeys(text) {
  return [...String(text || '').matchAll(/\bEPA\b[^0-9]{0,40}?(\d{2,7}-\d{1,4})(?!\d)/gi)].map((m) => epaKey(m[1])).filter(Boolean);
}

// True when the listing states a registration and it is never ours: another product, whatever its name.
function epaConflict(scraped, expectedReg) {
  const want = epaKey(expectedReg);
  const stated = statedEpaKeys(`${scraped.name || ''} ${scraped.text || ''}`);
  return !!want && stated.length > 0 && !stated.includes(want);
}

// The pack we look for: structured fields first (a unit like "fl_oz" does not survive as free text), else the pack label.
function packOfProduct({ packSizeValue, packSizeUnit, quantity }) {
  if (packSizeValue == null || !packSizeUnit) return packAmount(quantity);
  const amount = convertToOz(packSizeValue, packSizeUnit);
  return amount ? { per: 'oz', amount } : null;
}

// Whether a product is compared per ounce or per piece. One with no known pack is read as something measured.
const basisOf = (product) => packOfProduct(product)?.per ?? 'oz';

// The trust gate before believing any scraped price for a product.
// scraped:  { name, text?, quantity }
// expected: { productName, vendorProductName?, epaReg?, packSizeValue?, packSizeUnit?, quantity? }
// Returns { matched, signals:{ name, epa, packSize }, sizeKnown }.
function verifyMatch(scraped = {}, expected = {}, opts = {}) {
  const sizeTolerance = opts.sizeTolerance ?? 0.05;
  const nameThreshold = opts.nameThreshold ?? 0.5;
  const signals = { name: false, epa: false, packSize: false };

  const target = packOfProduct(expected);
  const sizeKnown = !!(target && packAmount(scraped.quantity));
  signals.packSize = sizeKnown && isTargetPack(scraped.quantity, { target, sizeTolerance });

  const expName = expected.vendorProductName || expected.productName || expected.name;
  const nameCtx = { expName, expNames: [expName, expected.productName, expected.name], nameThreshold, scraped, epaReg: expected.epaReg };
  // (a missing name on either side fails the 'distinctive' check: no shared token.)
  signals.name = NAME_CHECKS.every(([, ok]) => ok(saleName(scraped.name), nameCtx));

  // EPA evidence: distinguish the offer's OWN name (strongly tied to the selected
  // offer) from the page body (which on a multi-product page may belong to a
  // DIFFERENT offer than the one selected).
  // (epaInText is false for an expected reg that has no usable key, and reads null text as empty.)
  const epaInName = epaInText(scraped.name, expected.epaReg);
  signals.epa = epaInName || epaInText(scraped.text, expected.epaReg);

  // Body-only EPA can stand in for the name signal — a vendor's generic-equivalent
  // listing carrying the same EPA reg IS the same registered product. But when the
  // page had OTHER same-size offers (scraped.competingOffers), pickBestOffer may
  // have selected a cheaper RELATED product while the body EPA belongs to the main
  // product — so a body-only EPA is no longer trustworthy on its own; require the
  // name to corroborate. epaInName (EPA in the offer's own name) is always strong.
  // Default (flag unset) keeps prior behavior: a single-product page is unambiguous.
  const epaTrusted = signals.epa && (epaInName || !scraped.competingOffers);

  // With a known pack size: size must match AND (name OR a TRUSTED epa).
  // Without a size to check: require BOTH name AND epa (stronger), so we never
  // trust a bare name-overlap that could be a different formulation/size.
  const matched = sizeKnown
    ? signals.packSize && (signals.name || epaTrusted)
    : signals.name && signals.epa;

  return { matched, signals, sizeKnown };
}

// Is this our product in whatever size it comes: only its name and registration decide.
function isSameProduct({ name, text, competing_same_size: competingOffers }, product) {
  const anySize = '1 lb';
  return verifyMatch({ name, text, competingOffers, quantity: anySize }, { ...product, quantity: anySize, packSizeValue: null }).matched;
}

// A page that is our product and only lacks our size: its other packs are worth keeping.
const isOurProduct = (page, product) => ((page && page.other_packs) || []).some((pack) => isSameProduct(pack, product));

module.exports = {
  AVAILABILITY,
  mapAvailability,
  parsePriceText,
  parsePriceTextCents,
  offerPrice,
  collectJsonLdOffers,
  dedupeExactOffers,
  extractJsonLdOffer,
  extractDomPrice,
  pickVariantOffer,
  packsOfVariants,
  packsOfSnapshot,
  withOtherPacks,
  bestPerSize,
  variantsFromOptionCards,
  normalizeSizeLabel,
  offerFromSnapshot,
  extractSizeToken,
  extractCountToken,
  packToken,
  packAmount,
  packOfProduct,
  basisOf,
  unitRate,
  quantityToOz,
  deriveNormalizedUnitPrice,
  tokenOverlap,
  verifyMatch,
  isSameProduct,
  isOurProduct,
  namesConflict,
  epaKey,
};
