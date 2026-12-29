function normalizeInventoryUnit(unit) {
  return String(unit || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/s$/, '');
}

// A per-basis unit is a rate, not a quantity: "/gal" mix concentrations
// (oz/gal), and the label-native bases the rate-render backfill added
// (g/spot, fl_oz/100gal, ml/inch dbh, each/station, …). An amount recorded
// against one is the amount of PRODUCT in the base unit, so strip the basis
// suffix so inventory deduction and the compliance quantity run on a
// convertible base unit. "/1000sf" units are the one exception: bare
// per-1,000 handling is a catalog-wide preexisting convention and they pass
// through unchanged, as before.
function baseQuantityUnit(unit) {
  const raw = String(unit || '').trim();
  const slash = raw.indexOf('/');
  if (slash <= 0 || raw.toLowerCase().endsWith('/1000sf')) return unit;
  return raw.slice(0, slash);
}

const INVENTORY_UNITS = {
  fl_oz: { dimension: 'volume', factor: 1 },
  floz: { dimension: 'volume', factor: 1 },
  gal: { dimension: 'volume', factor: 128 },
  gallon: { dimension: 'volume', factor: 128 },
  qt: { dimension: 'volume', factor: 32 },
  quart: { dimension: 'volume', factor: 32 },
  pt: { dimension: 'volume', factor: 16 },
  pint: { dimension: 'volume', factor: 16 },
  ml: { dimension: 'volume', factor: 0.033814 },
  l: { dimension: 'volume', factor: 33.814 },
  liter: { dimension: 'volume', factor: 33.814 },
  oz: { dimension: 'ambiguous', factor: 1 },
  ounce: { dimension: 'ambiguous', factor: 1 },
  lb: { dimension: 'weight', factor: 16 },
  pound: { dimension: 'weight', factor: 16 },
  g: { dimension: 'weight', factor: 0.035274 },
  gram: { dimension: 'weight', factor: 0.035274 },
  kg: { dimension: 'weight', factor: 35.274 },
  // Count-based stock (bait stations, briquets, dunks, blox, cartridges —
  // the each/* label bases): a discrete item count, its own dimension.
  // Deliberately NO cross-dimension conversion: item weight/volume varies
  // per product and inventing a per-item factor here would fabricate
  // deduction quantities — count stock must be kept in 'each'.
  each: { dimension: 'count', factor: 1 },
};

function unitDefinition(unit) {
  return INVENTORY_UNITS[normalizeInventoryUnit(unit)] || null;
}

// Rate-unit vocabulary accepted on application records — the single
// allowlist shared by the /complete route and the pest recap (codex P1
// r11): both closeout paths must reject unknown units before they reach
// service_products and the FDACS ledger. It lives in shared/rate-units.json
// so the tech Fast Complete sheet sends rates from the same list. Besides
// the base, per-gallon and per-1,000 sq ft units, it holds the label-native
// per-basis units carried in products_catalog default_unit (rate-render
// backfill): gel spot placements, 100-gal dilutions, trunk-injection doses,
// per-acre broadcast, ornamental-bed rates, and station/placement densities.
const VALID_RATE_UNITS = new Set(require('../../shared/rate-units.json'));

function isValidRateUnit(unit) {
  return VALID_RATE_UNITS.has(String(unit || '').trim().toLowerCase());
}

function positiveUnitWeightOz(options) {
  const raw = options && typeof options === 'object' ? options.unitWeightOz : null;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function unitWeightBasis(fromDef, toDef, options) {
  if (positiveUnitWeightOz(options) == null) return null;
  const isWeightLike = (dim) => dim === 'weight' || dim === 'ambiguous';
  if (fromDef.dimension === 'count' && isWeightLike(toDef.dimension)) return 'count_to_weight';
  if (isWeightLike(fromDef.dimension) && toDef.dimension === 'count') return 'weight_to_count';
  return null;
}

function conversionBasis(fromDef, toDef, options) {
  if (!fromDef || !toDef) return null;
  const byWeight = unitWeightBasis(fromDef, toDef, options);
  if (byWeight) return byWeight;
  // Ambiguous 'oz' can only stand in for a measured dimension — never for
  // a count ('oz' of bait stations is not a number of stations).
  const measurable = (dim) => dim === 'volume' || dim === 'weight';
  if (fromDef.dimension === 'ambiguous' && !measurable(toDef.dimension)) return null;
  if (toDef.dimension === 'ambiguous' && !measurable(fromDef.dimension)) return null;
  const fromDimension = fromDef.dimension === 'ambiguous' ? toDef.dimension : fromDef.dimension;
  const toDimension = toDef.dimension === 'ambiguous' ? fromDef.dimension : toDef.dimension;
  if (!fromDimension || !toDimension || fromDimension !== toDimension) return null;
  return fromDef.dimension === 'ambiguous' || toDef.dimension === 'ambiguous' ? 'ambiguous_oz_dimension' : 'dimension';
}

function convertInventoryQuantity(amount, fromUnit, toUnit, options) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  const from = normalizeInventoryUnit(fromUnit);
  const to = normalizeInventoryUnit(toUnit);
  if (!from || !to) return null;
  if (from === to) return n;
  const fromDef = unitDefinition(from);
  const toDef = unitDefinition(to);
  const basis = conversionBasis(fromDef, toDef, options);
  if (!basis) return null;
  if (basis === 'count_to_weight') {
    const weightOz = positiveUnitWeightOz(options);
    return Number(((n * weightOz) / toDef.factor).toPrecision(12));
  }
  if (basis === 'weight_to_count') {
    const weightOz = positiveUnitWeightOz(options);
    return Number(((n * fromDef.factor) / weightOz).toPrecision(12));
  }
  // Twelve significant digits, not four decimals: 1 ml is 0.000264 gal, and
  // rounding each dose to 0.0003 gal overstated small-volume demand and cost
  // by 13.6% once summed. toPrecision only drops float noise.
  return Number(((n * fromDef.factor) / toDef.factor).toPrecision(12));
}

function describeInventoryConversion(amount, fromUnit, toUnit, options) {
  const from = normalizeInventoryUnit(fromUnit);
  const to = normalizeInventoryUnit(toUnit);
  if (!from || !to) {
    return { convertible: false, confidence: 'needs_review', reason: 'missing_unit', amount: null, unit: toUnit || null };
  }
  if (from === to) {
    const n = Number(amount);
    return {
      convertible: Number.isFinite(n) && n > 0,
      confidence: 'exact_unit',
      reason: null,
      amount: Number.isFinite(n) && n > 0 ? n : null,
      unit: toUnit,
    };
  }
  const fromDef = unitDefinition(from);
  const toDef = unitDefinition(to);
  const basis = conversionBasis(fromDef, toDef, options);
  const converted = basis ? convertInventoryQuantity(amount, fromUnit, toUnit, options) : null;
  return {
    convertible: converted != null,
    confidence: converted == null
      ? 'needs_review'
      : basis === 'ambiguous_oz_dimension'
        ? 'converted_ambiguous_oz'
        : basis === 'count_to_weight' || basis === 'weight_to_count'
          ? 'converted_unit_weight'
          : 'converted',
    reason: converted == null ? 'unsupported_unit_conversion' : null,
    amount: converted,
    unit: toUnit,
    fromUnit,
    toUnit,
  };
}

// A gallon of a powder or granule is a gallon of the mix it went into, never 128 oz of the product (owner 2026-12-29, "1 gallon of
// Celsius"). The catalog's formulation says it is dry, else its name does. Stock in ounces is the only case the units cannot refuse.
const DRY = /\b(granul\w*|dust|df|sg|wdg|wsg|wg|wp|dry)\b/i;
const isGallonsOfDry = (product, amountUnit) => /^gal(lon)?$/.test(normalizeInventoryUnit(amountUnit)) && DRY.test(product.formulation || product.name || '');

/** An amount a visit used of `product`, in its stock unit; null when it cannot be known. */
const productUseInStock = (product, amount, amountUnit, stockUnit) => (isGallonsOfDry(product, amountUnit) ? null
  : convertInventoryQuantity(amount, amountUnit, stockUnit, { unitWeightOz: product.unit_weight_oz }));

// The unit a catalog product's rate is measured in. Staff screens show a dry product rated in ounces in ounces.
const productRateUnit = (product) => product.rate_unit || product.default_unit || null;

module.exports = {
  productRateUnit,
  productUseInStock,
  INVENTORY_UNITS,
  VALID_RATE_UNITS,
  isValidRateUnit,
  baseQuantityUnit,
  convertInventoryQuantity,
  describeInventoryConversion,
  normalizeInventoryUnit,
  unitDefinition,
};
