// Pure opportunity computation: is any scanned vendor DELIVERED price (price + shipping)
// cheaper than the SiteOne baseline, per ounce or (for what is sold by count) per piece? No I/O — unit-tested.
//
// Landed price = sticker price + shipping.amount (see shipping-rules.js). Ranking, the
// savings figures and the isOpportunity gate all use landed prices on both sides, so a
// cheaper sticker price that loses after shipping is NOT an opportunity. `perUnit` is the
// STICKER price per ounce or piece (`per` says which); `landedPerUnit` is the delivered one.
// The two bases are never compared with each other. An 'estimated'
// shipping basis may still win — it stays labelled on best.shipping for every consumer.

const { packAmount, unitRate } = require('./extract');
const { shippingFor, normalizeShipping } = require('./shipping-rules');

const DEFAULTS = {
  minSavingsPct: 0.02, // 2%
  minSavingsUsd: 1.0, // $1 on a baseline-size purchase
  excludeUnavailable: true,
};

// Availability states that aren't buyable now — never the basis for a savings
// alert. 'restricted' = an item the vendor won't sell to a Florida address (RESTR:FL tag).
// limited / unknown stay eligible (limited is buyable; unknown can't be
// proven unavailable).
const UNAVAILABLE = new Set(['out_of_stock', 'backorder', 'restricted']);

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// A shipping object the caller already attached ({ amount, basis }) wins; otherwise the
// vendor's rule is looked up from the candidate's own host (source_url / website / url) or,
// failing any host, its display name. `special_freight` is the adapter's tag-derived flag
// (hazardous / oversize / truck), and `weight_lb` the priced variant's real weight.
function shippingOfCandidate(c) {
  const attached = normalizeShipping(c && c.shipping);
  if (attached) return attached;
  return shippingFor({
    vendor: c,
    vendorName: c && typeof c.vendor === 'string' ? c.vendor : undefined,
    price: c && c.price,
    quantity: c && c.quantity,
    specialFreight: !!(c && c.special_freight === true),
    weightLb: c && c.weight_lb,
  });
}

// Attach per, perUnit (sticker), shipping, landedPrice and landedPerUnit to each candidate, drop packs on another basis than `per`,
// unparseable / out-of-stock / non-USD, sort cheapest DELIVERED first. A raw extractor
// offer can carry a non-USD currency; its amount must NOT be ranked as USD against the USD
// SiteOne baseline.
const micro = (rate) => Math.round(rate * 1e6) / 1e6;
function rankCandidates(candidates, { excludeUnavailable = true, per = 'oz' } = {}) {
  return (candidates || [])
    .filter((c) => !c.currency || String(c.currency).toUpperCase() === 'USD')
    .map((c) => {
      const sticker = unitRate(c.price, c.quantity);
      const shipping = shippingOfCandidate(c);
      const landedPrice = round2(Number(c.price) + shipping.amount);
      return sticker && { ...c, per: sticker.per, perUnit: micro(sticker.rate), shipping, landedPrice, landedPerUnit: micro(unitRate(landedPrice, c.quantity).rate) };
    })
    .filter((c) => c && c.per === per && c.perUnit > 0)
    .filter((c) => !(excludeUnavailable && isUnavailable(c)))
    .sort((a, b) => a.landedPerUnit - b.landedPerUnit);
}

// The two field names a candidate may carry availability under: `availability`
// straight off the extractor (extract.js) or `availability_status` once it's a
// /report-shaped candidate. Tolerate both so a raw extractor offer can't slip an
// unbuyable (sold-out / backordered) item into the ranking.
function isUnavailable(c) {
  return UNAVAILABLE.has(c.availability_status) || UNAVAILABLE.has(c.availability);
}

// baseline:   { price, quantity, vendor, shipping? }   (SiteOne — what Adam pays today;
//             shipping defaults to SiteOne's rule: free)
// candidates: [{ price, quantity, vendor, source_url, availability_status|availability }]
function findOpportunity(baseline, candidates, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const baseShipping = baseline
    ? shippingOfCandidate({ vendor: 'SiteOne', vendor_host: 'siteone.com', ...baseline })
    : null;
  const baseLanded = baseline && baseShipping ? round2(Number(baseline.price) + baseShipping.amount) : null;
  const pack = baseline ? packAmount(baseline.quantity) : null;
  const rateOf = (price) => { const unit = baseline && unitRate(price, baseline.quantity); return unit ? micro(unit.rate) : null; };
  const basePerUnit = rateOf(baseLanded);
  const ranked = rankCandidates(candidates, { ...cfg, per: pack?.per });

  const result = {
    isOpportunity: false,
    baseline: baseline
      ? { ...baseline, per: pack?.per ?? null, perUnit: rateOf(baseline.price), shipping: baseShipping, landedPrice: baseLanded, landedPerUnit: basePerUnit }
      : null,
    best: null,
    ranked,
    savingsPerUnit: 0,
    savingsPct: 0,
    estSavingsOnBaseline: null,
  };

  if (basePerUnit == null || !ranked.length) return result;

  const best = ranked[0];
  result.best = best;
  if (best.landedPerUnit < basePerUnit) {
    const savingsPerUnit = basePerUnit - best.landedPerUnit;
    const savingsPct = savingsPerUnit / basePerUnit;
    const estSavingsOnBaseline = round2(savingsPerUnit * pack.amount);
    result.savingsPerUnit = micro(savingsPerUnit);
    result.savingsPct = Math.round(savingsPct * 1e4) / 1e4;
    result.estSavingsOnBaseline = estSavingsOnBaseline;
    result.isOpportunity = savingsPct >= cfg.minSavingsPct
      && estSavingsOnBaseline >= cfg.minSavingsUsd;
  }
  return result;
}

module.exports = {
  shippingOfCandidate, DEFAULTS, UNAVAILABLE, isUnavailable, rankCandidates, findOpportunity,
};
