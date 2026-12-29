const UNIT_TO_OZ = {
  fl_oz: 1,
  'fl oz': 1,
  floz: 1,
  oz: 1,
  ounce: 1,
  gal: 128,
  gallon: 128,
  qt: 32,
  quart: 32,
  pt: 16,
  pint: 16,
  ml: 0.033814,
  milliliter: 0.033814,
  millilitre: 0.033814,
  cc: 0.033814,
  l: 33.814,
  liter: 33.814,
  litre: 33.814,
  lb: 16,
  pound: 16,
  g: 0.035274,
  gram: 0.035274,
  gm: 0.035274,
  kg: 35.274,
};

function normalizeUnit(unit) {
  return String(unit || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/s$/, '');
}

function convertToOz(amount, unit) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  const normalized = normalizeUnit(unit);
  const factor = UNIT_TO_OZ[normalized] ?? UNIT_TO_OZ[String(unit || '').trim().toLowerCase()];
  return factor ? n * factor : null;
}

function normalizeQuantityToOz(quantity) {
  if (!quantity) return null;
  const match = String(quantity).toLowerCase().trim().match(/^([\d.]+)\s*(.*)/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const oz = convertToOz(amount, match[2]);
  return oz == null ? null : Math.round(oz * 100) / 100;
}

// Measurement families for the per-unit price breakdown. Weight and volume are
// kept dimensionally separate — we never convert grams <-> millilitres.
const WEIGHT_TO_GRAM = {
  g: 1, gram: 1, gm: 1, kg: 1000,
  oz: 28.3495, ounce: 28.3495, lb: 453.592, pound: 453.592,
};
const VOLUME_TO_ML = {
  ml: 1, milliliter: 1, millilitre: 1, cc: 1,
  l: 1000, liter: 1000, litre: 1000,
  fl_oz: 29.5735, floz: 29.5735,
  pt: 473.176, pint: 473.176, qt: 946.353, quart: 946.353,
  gal: 3785.41, gallon: 3785.41,
};
function isWeightOrVolumeUnit(u) {
  return u === 'oz' || u === 'ounce' || WEIGHT_TO_GRAM[u] != null || VOLUME_TO_ML[u] != null;
}

// Resolve a unit from one or two leading words ("oz", "fl oz"), tolerating a
// trailing packaging descriptor ("lb pail" -> "lb"). Returns a normalized key
// or null.
function resolveUnitToken(text) {
  const words = String(text || '').trim().split(/\s+/);
  if (!words[0]) return null;
  const oneWord = normalizeUnit(words[0]);
  if (isWeightOrVolumeUnit(oneWord)) return oneWord;
  const twoWord = words[1] ? normalizeUnit(`${words[0]} ${words[1]}`) : null;
  if (twoWord && isWeightOrVolumeUnit(twoWord)) return twoWord;
  return null;
}

// Parse a pack-size string into { amount, unit } in one weight/volume unit,
// tolerating packaging descriptors ("18 lb pail", "21 oz can"), multi-word units
// ("32 fl oz"), simple fractions ("1/2 gal"), and pack multipliers
// ("4 x 30g tubes", "4 tubes / 30 g"). Returns null for count-based / unknown
// packs (bait stations, traps) and for fractions we can't read.
function parsePackSize(quantity) {
  const raw = String(quantity || '').toLowerCase().trim();
  if (!raw) return null;

  // Multipack with a fractional unit size: "2 x 1/2 gal" -> 2 * 0.5 gal.
  // Resolve before the pair scan, which would otherwise read the fraction's
  // denominator as the amount ("2 gal") and miss the multiplier.
  const multiFrac = raw.match(/^\s*([\d.]+)\s*x\s*([\d.]+)\s*\/\s*([\d.]+)\s*([a-z].*)$/);
  if (multiFrac) {
    const count = Number(multiFrac[1]);
    const num = Number(multiFrac[2]);
    const den = Number(multiFrac[3]);
    const unit = resolveUnitToken(multiFrac[4]);
    if (unit && count > 0 && den > 0 && num >= 0) return { amount: count * (num / den), unit };
    return null;
  }

  // Container multipack with a fractional unit size: "2 bottles / 1/2 gal" ->
  // 2 * 0.5 gal. Resolve before the pair scan, which would read the fraction's
  // denominator as the amount and miss the count (4 gal instead of 1 gal).
  const containerFrac = raw.match(/^\s*([\d.]+)\s+[a-z]+\s*\/\s*([\d.]+)\s*\/\s*([\d.]+)\s*([a-z].*)$/);
  if (containerFrac) {
    const count = Number(containerFrac[1]);
    const num = Number(containerFrac[2]);
    const den = Number(containerFrac[3]);
    const unit = resolveUnitToken(containerFrac[4]);
    if (unit && count > 0 && den > 0 && num >= 0) return { amount: count * (num / den), unit };
    return null;
  }

  // Mixed number: "2 1/2 gal" -> 2.5 gal. Resolve before the plain-fraction and
  // pair scans, which would otherwise read the denominator as the amount.
  const mixed = raw.match(/^([\d.]+)\s+([\d.]+)\s*\/\s*([\d.]+)\s*([a-z].*)$/);
  if (mixed) {
    const whole = Number(mixed[1]);
    const num = Number(mixed[2]);
    const den = Number(mixed[3]);
    const unit = resolveUnitToken(mixed[4]);
    if (unit && den > 0 && Number.isFinite(whole) && num >= 0) {
      return { amount: whole + num / den, unit };
    }
    return null;
  }

  // Simple fraction: "1/2 gal", "3/4 lb". Resolve before pair-scanning, which
  // would otherwise mistake the denominator for the amount.
  const frac = raw.match(/^([\d.]+)\s*\/\s*([\d.]+)\s*([a-z].*)$/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    const unit = resolveUnitToken(frac[3]);
    if (unit && num > 0 && den > 0) return { amount: num / den, unit };
    return null;
  }

  // First "<number> <known unit>" pair, skipping descriptors and leading counts.
  let amount = null;
  let unit = null;
  const pairRe = /([\d.]+)\s*([a-z]+(?:\s+[a-z]+)*)?/g;
  let m;
  while ((m = pairRe.exec(raw)) !== null) {
    if (!m[2]) continue;
    const u = resolveUnitToken(m[2]);
    if (u) { amount = Number(m[1]); unit = u; break; }
  }
  if (amount == null || !Number.isFinite(amount) || amount <= 0) return null;

  // Leading pack count: "4 x 30g" or "4 tubes / 30 g" multiplies the matched size.
  const mult = raw.match(/^\s*([\d.]+)\s*x\s*[\d.]/)
    || raw.match(/^\s*([\d.]+)\s+[a-z]+\s*\/\s*[\d.]/);
  const count = mult && Number(mult[1]) > 0 ? Number(mult[1]) : 1;

  return { amount: amount * count, unit };
}

// Measurement family of a unit. Plain "oz"/"ounce" is dimensionally ambiguous
// (dry weight vs fluid ounce); only call it volume on a positive liquid signal,
// explicit weight evidence is also accepted; otherwise retain 'ambiguous'.
function unitFamily(unit, opts = {}) {
  if (!unit) return null;
  if (unit === 'oz' || unit === 'ounce') {
    if (Boolean(opts.isLiquid) === Boolean(opts.isWeight)) return 'ambiguous';
    return opts.isLiquid ? 'volume' : 'weight';
  }
  if (WEIGHT_TO_GRAM[unit] != null) return 'weight';
  if (VOLUME_TO_ML[unit] != null) return 'volume';
  return null;
}

// A catalog number column as a number; NULL stays null, so Number.isFinite rejects it (Number(null) would be 0).
const numberOrNull = (value) => (value == null ? null : Number(value));
const measuredFamily = (family) => (family === 'weight' || family === 'volume' ? family : null);

// A pack label with the punctuation written around its unit set aside: an underscore or a hyphen anywhere, and a dot that
// follows a letter. "16 fl_oz" (the importer's spelling), "30 fl. oz." and "8 fl-oz" read as fl oz, and "13.5-g packet"
// as 13.5 g. A decimal point follows a digit, so it stays.
const packLabelText = (label) => String(label ?? '').replace(/[_-]|(?<=[a-z])\./gi, ' ');

// 'weight' or 'volume': what one best_price package holds. The pack label says so ("13.5 g", "1 gal"). A label with a
// plain "oz" or no size leaves it to the stock unit: a product stocked in g holds weight ounces. null when neither says.
function packageMeasure(row) {
  const pack = parsePackSize(packLabelText(row?.container_size));
  return measuredFamily(pack && unitFamily(pack.unit)) || measuredFamily(unitFamily(normalizeUnit(row?.inventory_unit)));
}

// The package's measure when an amount in `unit` is the other one, weight against volume: unit_size_oz is a bare ounce
// count, so that amount cannot be priced as a share of one best_price package. null when they agree, or when either side
// says neither (a plain "oz", a count or unknown unit, a package nothing measures). Shared by the two package-price
// fallbacks: costLineFromUsage here and calculateInventoryCost (inventory-cost.js).
function packageMeasureClash(row, unit) {
  const used = measuredFamily(unitFamily(normalizeUnit(unit)));
  const pack = packageMeasure(row);
  return used && pack && used !== pack ? pack : null;
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

// Expand an authoritative $/oz-equivalent price across its family's display
// units. 'ambiguous' (plain oz) stays a single $/oz — no dry/fluid claim.
function expandUnitPrice(perOz, family) {
  if (!Number.isFinite(perOz) || perOz <= 0) return null;
  if (family === 'weight') {
    return [
      { unit: 'g', pricePerUnit: round6(perOz / 28.3495) },
      { unit: 'oz', pricePerUnit: round6(perOz) },
      { unit: 'lb', pricePerUnit: round6(perOz * 16) },
    ];
  }
  if (family === 'volume') {
    return [
      { unit: 'fl-oz', pricePerUnit: round6(perOz) },
      { unit: 'qt', pricePerUnit: round6(perOz * 32) },
      { unit: 'gal', pricePerUnit: round6(perOz * 128) },
    ];
  }
  if (family === 'ambiguous') return [{ unit: 'oz', pricePerUnit: round6(perOz) }];
  return null;
}

// Given a pack price + a size string ("4 lb", "1 gal", "32 oz"), return the
// price expressed per unit across the matching measurement family.
// opts.referencePerOz: an authoritative pipeline $/oz price — if the pack-size-
// derived value disagrees with it (e.g. an approved price update left a stale
// quantity in place), return null so callers fall back to the trusted value.
function unitPriceBreakdown(price, quantity, opts = {}) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return null;
  const parsed = parsePackSize(quantity);
  if (!parsed) return null;
  const family = unitFamily(parsed.unit, opts);
  if (!family) return null;
  const totalOz = convertToOz(parsed.amount, parsed.unit);
  if (!(totalOz > 0)) return null;
  const perOz = p / totalOz; // $ per oz-equivalent, matching the pipeline's basis

  const ref = Number(opts.referencePerOz);
  if (Number.isFinite(ref) && ref > 0 && Math.abs(perOz - ref) / ref > 0.1) return null;

  const units = expandUnitPrice(perOz, family);
  return units ? { family, units } : null;
}

// What one gram, fluid ounce, pound or item costs in this pack: [{ unit, pricePerUnit }], or null when the size cannot be read.
function packUnitPrices(price, quantity, opts = {}) {
  const measured = unitPriceBreakdown(price, quantity, opts);
  if (measured) return measured.units;
  const pack = parsePackSize(quantity) ? null : parsePackCount(quantity);
  if (!pack || !(Number(price) > 0)) return null;
  // 25 traps and 25 count are both priced each; a case or box keeps its own word.
  return [{ unit: countUnitsCompatible(pack.unit, 'each') ? 'each' : pack.unit, pricePerUnit: round6(Number(price) / pack.count) }];
}

const UNIT_WORD = { gal: 'gallon', gallon: 'gallon', qt: 'quart', quart: 'quart', lb: 'pound', lbs: 'pound', g: 'gram', ml: 'milliliter' };

// How a new price compares with the saved one per gallon, pound, ounce or item, so a bigger pack is not read as a price
// rise. Each side is { price, quantity }. null when the packs cannot be compared: one has no readable size, or one is
// weight and the other volume or a count.
function packPriceChange(saved, offered, opts = {}) {
  const change = (before, after, unit) => ({ percent: Math.round(((after - before) / before) * 1000) / 10, unit });
  const before = unitPriceBreakdown(saved.price, saved.quantity, { ...opts, referencePerOz: saved.referencePerOz });
  const after = unitPriceBreakdown(offered.price, offered.quantity, opts);
  if (before && after) {
    if (before.family !== after.family) return null;
    const perOz = ({ units }) => units.find(({ unit }) => unit === 'oz' || unit === 'fl-oz').pricePerUnit;
    return change(perOz(before), perOz(after), UNIT_WORD[parsePackSize(offered.quantity).unit] || 'ounce');
  }
  const had = parsePackCount(saved.quantity);
  const has = parsePackCount(offered.quantity);
  if (!had || !has || !countUnitsCompatible(had.unit, has.unit) || !(Number(saved.price) > 0 && Number(offered.price) > 0)) return null;
  return change(saved.price / had.count, offered.price / has.count, has.unit === 'each' ? 'item' : has.unit);
}

function calcLandedCost(price, shipping, taxRate) {
  const p = Number(price) || 0;
  const s = Number(shipping) || 0;
  const t = Number(taxRate) || 0;
  return Math.round((p + s) * (1 + t) * 100) / 100;
}

// A product applied once for a whole package, whatever its visit count (Tekko Pro on a cockroach cleanout: one treatment lasts 6
// months). The estimate audit costs such a row once per line, not once per visit.
function usageOncePerPackage(row) {
  return String(row?.notes || '').includes('[usage:once_per_package]');
}

function usageAmountForArea(row, areaSqFt = 0) {
  const baseAmount = Number(row.usage_amount || 0);
  const areaAmount = Number(row.usage_per_1000sf || 0) > 0 && Number(areaSqFt || 0) > 0
    ? (Number(row.usage_per_1000sf) * Number(areaSqFt)) / 1000
    : 0;
  const notes = String(row.notes || '');
  if (notes.includes('[usage:base_plus_per_1000]')) return baseAmount + areaAmount;
  if (notes.includes('[usage:max_base_or_per_1000]')) return Math.max(baseAmount, areaAmount);
  return areaAmount > 0 ? areaAmount : baseAmount;
}

// A count unit's noun: generic counts ("ea", "ct", "count") read as 'each',
// and parsePackCount singularizes the nouns it knows ("boxes" -> "box",
// "stations" -> "station") before normalizeUnit's plain s-strip, which would
// turn "boxes" into "boxe".
function countNoun(unit) {
  const raw = String(unit || '').trim().toLowerCase();
  return parsePackCount(`1 ${raw}`)?.unit || normalizeUnit(raw);
}

// The usage amount expressed in cost units, or null when the two units do not
// measure the same thing: a count against a measure ("2 each" at $/gal), a
// weight against a volume (lb at $/gal), or two count nouns with no known
// conversion (a case against an each). A bare oz stands in for either
// measure, as it does for inventory deduction (inventory-units.js).
function usageInCostUnits(usageAmount, usageUnit, costUnit) {
  const usageOz = convertToOz(usageAmount, usageUnit);
  const costUnitOz = convertToOz(1, costUnit);
  if (usageOz == null && costUnitOz == null) {
    return countUnitsCompatible(countNoun(usageUnit), countNoun(costUnit)) ? usageAmount : null;
  }
  if (usageOz == null || costUnitOz == null) return null;
  const usageFamily = unitFamily(normalizeUnit(usageUnit));
  const costFamily = unitFamily(normalizeUnit(costUnit));
  const measured = usageFamily && costFamily
    && (usageFamily === costFamily || usageFamily === 'ambiguous' || costFamily === 'ambiguous');
  return measured ? usageOz / costUnitOz : null;
}

function costLineFromMultipack(row, usageAmount, usageUnit, bestPrice) {
  if (!Number.isFinite(bestPrice) || bestPrice < 0 || !row.container_size) return null;
  const normalizedUsageUnit = String(usageUnit || '').trim().toLowerCase();
  if (!normalizedUsageUnit) return null;
  const parsedUsage = parsePackCount(`1 ${normalizedUsageUnit}`);
  if (!parsedUsage) return null;
  const packLabel = packLabelText(row.container_size);
  const packCount = parseMultipackItemCount(packLabel) || parsePackCount(packLabel);
  if (!packCount || !countUnitsCompatible(parsedUsage.unit, packCount.unit)) return null;
  return {
    cost: (usageAmount / packCount.count) * bestPrice,
    source: 'best_price_multipack_count',
    usageAmount,
  };
}

function costLineFromUsage(row, areaSqFt = 0) {
  const usageAmount = usageAmountForArea(row, areaSqFt);
  if (!Number.isFinite(usageAmount) || usageAmount <= 0) {
    return { cost: 0, warning: `Missing usage amount for ${row.product_name}` };
  }

  const usageUnit = row.usage_unit;
  const costPerUnit = numberOrNull(row.cost_per_unit);
  let unitMismatch = null;
  if (Number.isFinite(costPerUnit) && costPerUnit >= 0) {
    const costUnit = row.cost_unit || usageUnit;
    const convertedUsage = usageInCostUnits(usageAmount, usageUnit, costUnit);
    if (convertedUsage != null) {
      return {
        cost: convertedUsage * costPerUnit,
        source: 'cost_per_unit',
        usageAmount,
      };
    }
    // The unit cost cannot price this usage. The package price below may
    // still price it; otherwise the cost is unknown, never a guess.
    unitMismatch = `${row.product_name}: usage in ${usageUnit || 'no unit'} cannot be priced per ${costUnit || 'no unit'}`;
  }

  const bestPrice = numberOrNull(row.best_price);
  const unitSizeOz = numberOrNull(row.unit_size_oz);
  const usageOz = convertToOz(usageAmount, usageUnit);
  const clash = packageMeasureClash(row, usageUnit);
  if (
    !clash && Number.isFinite(bestPrice) && bestPrice >= 0
    && Number.isFinite(unitSizeOz) && unitSizeOz > 0
    && usageOz != null
  ) {
    return {
      cost: (usageOz / unitSizeOz) * bestPrice,
      source: 'best_price_unit_size',
      usageAmount,
    };
  }

  if (usageOz == null) {
    const multipack = costLineFromMultipack(row, usageAmount, usageUnit, bestPrice);
    if (multipack) return multipack;
  }

  return {
    cost: 0,
    usageAmount,
    warning: unitMismatch || (clash
      ? `${row.product_name}: usage in ${usageUnit} cannot be priced from its ${clash} package`
      : `No normalized cost data for ${row.product_name}`),
  };
}

// costLineFromUsage that also prices bait blocks from a pail sold by weight (unit_weight_oz a block). The Product usage page shows
// the cost of one station; the estimate audit multiplies it by the quoted stations. The pricing-config check samples no rodent job.
function costLineWithBlockWeight(row, areaSqFt = 0) {
  const line = costLineFromUsage(row, areaSqFt);
  const blockOz = countNoun(row.usage_unit) === 'block' ? numberOrNull(row.unit_weight_oz) : null;
  if (line.source || !(blockOz > 0)) return line;
  const weighed = costLineFromUsage({ ...row, usage_amount: usageAmountForArea(row, areaSqFt) * blockOz, usage_per_1000sf: null, usage_unit: 'oz' });
  return weighed.source ? { ...weighed, usageAmount: line.usageAmount } : line;
}

// Count-based packs: how many units a quantity holds when it carries no
// measurable size — "10 stations", "20 count", "12 ct", "1 trap", a bare
// "25" — and WHAT is counted. Returns { count, unit } or null; measured packs
// ("2.5 gal", "4 x 30g tubes") and unreadable text return null so callers
// fall back to the raw-price path. The unit is the singular noun ('station',
// 'trap', 'tablet', 'case', …) or 'each' for a generic count. Codex #3974 r1:
// nouns are kept because "1 case" and "12 count" are NOT interchangeable —
// the case-to-item conversion is unknown, and scaling across them would
// persist one-twelfth of a case price as the catalog figure.
const COUNT_GENERIC = /^(?:count|ct|pcs?|pieces?|each|ea|units?)$/;
const COUNT_CONTAINER = /^(?:cases?|packs?|boxes|box|bags?|pails?|kits?)$/;
const COUNT_ITEM = /^(?:stations?|cartridges?|traps?|tubes?|syringes?|packets?|pouches?|bottles?|cans?|vials?|boards?|blocks?|blox|briquets?|briquettes?|dunks?|tablets?|signs?|stakes?|cards?|stickers?|placements?|refills?|sachets?|pairs?|suits?|plugs?|heads?)$/;
const singularCount = (w) => ({ boxes: 'box', blox: 'block', briquettes: 'briquet', pouches: 'pouch' }[w] || w.replace(/s$/, ''));

// Item count inside a measured multipack ("4 x 30 g" -> 4 each, "4 x 30g tubes" -> 4 tube,
// "4 tubes / 30 g" -> 4 tube). Used when a service logs item-count usage (e.g. "1 tube" of
// Advion gel) against a catalog row priced per multipack box without cost_per_unit.
function parseMultipackItemCount(quantity) {
  const raw = String(quantity || '').toLowerCase().trim();
  if (!raw) return null;
  const containerMatch = raw.match(/^(\d+)\s+([a-z]+)\s*\/\s*[\d./]+\s*([a-z].*)$/);
  if (containerMatch) {
    const count = Number(containerMatch[1]);
    const noun = containerMatch[2];
    if (Number.isInteger(count) && count > 0 && COUNT_ITEM.test(noun) && resolveUnitToken(containerMatch[3])) {
      return { count, unit: singularCount(noun) };
    }
    return null;
  }
  const multiMatch = raw.match(/^(\d+)\s*x\s*[\d./]+\s*([a-z].*)$/);
  if (!multiMatch) return null;
  const count = Number(multiMatch[1]);
  if (!Number.isInteger(count) || count <= 0) return null;
  const words = multiMatch[2].trim().split(/\s+/);
  const unitLen = isWeightOrVolumeUnit(normalizeUnit(words[0]))
    ? 1
    : (words[1] && isWeightOrVolumeUnit(normalizeUnit(`${words[0]} ${words[1]}`)) ? 2 : 0);
  if (!unitLen) return null;
  const tail = words[unitLen] || '';
  if (!tail) return { count, unit: 'each' };
  if (COUNT_ITEM.test(tail)) return { count, unit: singularCount(tail) };
  if (COUNT_GENERIC.test(tail)) return { count, unit: 'each' };
  return null;
}
function parsePackCount(quantity) {
  const raw = String(quantity || '').toLowerCase().trim();
  const m = raw.match(/^(\d+)\s*(?:x\s*)?([a-z]*)\.?$/);
  if (!m) return null;
  const count = Number(m[1]);
  if (!Number.isInteger(count) || count <= 0) return null;
  const word = m[2];
  if (!word || COUNT_GENERIC.test(word)) return { count, unit: 'each' };
  if (COUNT_CONTAINER.test(word) || COUNT_ITEM.test(word)) return { count, unit: singularCount(word) };
  return null;
}

// Two count units scale against each other only when the conversion is
// known: the same noun always; a generic count ('each') against an ITEM noun
// (a "20 count" catalog against "20 dunks"); never a container noun (case,
// pack, box, bag, pail, kit) against anything but itself.
function countUnitsCompatible(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const container = (u) => COUNT_CONTAINER.test(u) || COUNT_CONTAINER.test(`${u}s`);
  if (container(a) || container(b)) return false;
  return a === 'each' || b === 'each';
}

module.exports = {
  calcLandedCost,
  convertToOz,
  countUnitsCompatible,
  costLineFromUsage,
  costLineWithBlockWeight,
  normalizeQuantityToOz,
  normalizeUnit,
  numberOrNull,
  packPriceChange,
  packUnitPrices,
  packageMeasure,
  packageMeasureClash,
  parseMultipackItemCount,
  parsePackCount,
  parsePackSize,
  unitPriceBreakdown,
  usageAmountForArea,
  usageOncePerPackage,
};
