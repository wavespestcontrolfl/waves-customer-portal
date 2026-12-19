// Pure client helper for the All-Inventory Product Mix & Spreader Calculator (owner ruling 2026-12-19).
// Zero mL output for sprays (uses teaspoons for <0.25 fl oz, fl oz / gal for larger volumes, g/oz/lb for dry).

export const SPRAYER_PRESETS = [
  { id: 'bg_1_gal', label: '1-gal B&G', gallons: 1 },
  { id: 'mist_blower_3_gal', label: '3-gal Mist', gallons: 3 },
  { id: 'flowzone_4_gal', label: '4-gal FlowZone', gallons: 4 },
  { id: 'rig_100_gal', label: '100-gal Rig', gallons: 100 },
  { id: 'tank_110_1', label: '110-gal Lawn', gallons: 110 },
  { id: 'tank_110_2', label: '110-gal T&S', gallons: 110 },
];

const FALLBACK_BAG_WEIGHTS = {
  'espoma organic alfalfa meal': 3,
  advion: 25,
  'manganese sulfate': 25,
  'talstar xtra': 25,
  'aloft lc g': 30,
  'dylox 6.2 g': 30,
  'espoma organic soil acidifier': 30,
  'headway g': 30,
  'heritage g': 30,
  'lesco t-storm 2g': 30,
  'pillar g': 30,
  'lesco 0-0-18': 40,
  'lesco 13-24-6': 40,
  'pgf complete 16-4-8': 40,
  '17-0-3 fertilizer with grubout plus': 40,
  'humic dg': 40,
};

const ML_UNIT_RE = /\bml\b|milliliter/i;
const round = (n, d = 2) => Math.round(Number(n) * (10 ** d)) / (10 ** d);
const trim = (n, d = 2) => String(round(n, d));

export function bagWeightForProductName(name, explicitBagLb = null) {
  if (Number(explicitBagLb) > 0) return Number(explicitBagLb);
  const key = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
  for (const [match, lb] of Object.entries(FALLBACK_BAG_WEIGHTS)) {
    if (key.includes(match)) return lb;
  }
  return 50;
}

export function calcBagBreakdown(totalLb, bagWeightLb = 50) {
  const lb = Math.max(0, round(Number(totalLb) || 0, 2));
  const bagLb = Number(bagWeightLb) > 0 ? Number(bagWeightLb) : 50;
  const wholeBags = lb > 0 ? Math.ceil(lb / bagLb) : 0;
  const leftoverLb = wholeBags > 0 ? round(wholeBags * bagLb - lb, 2) : 0;
  return { totalLb: lb, bagWeightLb: bagLb, wholeBags, leftoverLb };
}

function formatTsp(flOz) {
  const tsp = round(flOz * 6, 2);
  if (Math.abs(tsp - 0.25) < 0.03) return '1/4 tsp';
  if (Math.abs(tsp - 0.5) < 0.04) return '1/2 tsp';
  if (Math.abs(tsp - 0.75) < 0.04) return '3/4 tsp';
  if (Math.abs(tsp - 1) < 0.05) return '1 tsp';
  return `${trim(tsp, 2)} tsp`;
}

function formatFlOz(n) {
  if (n > 0 && n < 0.25) return `${formatTsp(n)} (${trim(n, 3)} fl oz)`;
  if (n >= 128) return `${trim(n / 128, 2)} gal (${trim(n, 1)} fl oz)`;
  return `${trim(n, 2)} fl oz`;
}

export function formatFieldAmount(amount, rawUnit) {
  const n = Number(amount);
  const u = String(rawUnit || '').trim().replace(/_/g, ' ');
  if (!Number.isFinite(n) || n < 0 || !u || ML_UNIT_RE.test(u)) return '';
  if (u === 'fl oz') return formatFlOz(n);
  if (u === 'g' && n >= 1000) return `${trim(n / 1000, 2)} kg`;
  if (u === 'oz' && n > 0 && n < 0.1) return `${trim(n, 4)} oz (${trim(n * 28.3495, 2)} g)`;
  const digits = n < 0.1 ? 4 : n < 1 ? 3 : 2;
  return `${trim(n, digits)} ${u}`;
}

function calcPer1000Site({ product, site, rate, gallons, sqft, carrier }) {
  if (/^lbs?$/i.test(site.unit) && !site.carrierGalPer1000) {
    if (!(sqft > 0)) return { error: 'Enter lawn area in sq ft.' };
    const totalLb = round((sqft / 1000) * rate, 2);
    const bagLb = bagWeightForProductName(product.name, product.netBagWeightLb);
    return { formatted: `${totalLb} lb`, ...calcBagBreakdown(totalLb, bagLb), formula: `${sqft} sq ft ÷ 1,000 × ${rate} lb` };
  }
  const effCarrier = Number(carrier) > 0 ? Number(carrier) : (Number(site.carrierGalPer1000) || 2);
  if (gallons > 0) {
    const amt = round((rate / effCarrier) * gallons, 4);
    return { formatted: formatFieldAmount(amt, site.unit), coverageSqft: Math.round((gallons / effCarrier) * 1000), formula: `(${rate} ${site.unit}/1k ÷ ${effCarrier} gal/1k) × ${gallons} gal` };
  }
  if (sqft > 0) {
    const amt = round((sqft / 1000) * rate, 4);
    const tankGal = round((sqft / 1000) * effCarrier, 2);
    return { formatted: formatFieldAmount(amt, site.unit), tankGallons: tankGal, formula: `${sqft} sq ft ÷ 1,000 × ${rate} ${site.unit} in ${tankGal} gal water` };
  }
  return { error: 'Enter tank gallons or target area in sq ft.' };
}

const BASIS_CALCS = {
  pct_tank_volume({ rate, gallons }) {
    if (!(gallons > 0)) return { error: 'Enter spray tank gallons.' };
    const flOz = round((rate / 100) * gallons * 128, 2);
    return { formatted: formatFieldAmount(flOz, 'fl oz'), formula: `${rate}% v/v × ${gallons} gal × 128 fl oz/gal` };
  },
  per_gallon({ site, rate, gallons }) {
    if (!(gallons > 0)) return { error: 'Enter spray tank gallons.' };
    return { formatted: formatFieldAmount(round(rate * gallons, 3), site.unit), formula: `${rate} ${site.unit}/gal × ${gallons} gal` };
  },
  per_1000: calcPer1000Site,
  per_100_bed({ product, site, rate, bedSqft, sqft }) {
    const area = Number(bedSqft) > 0 ? Number(bedSqft) : Number(sqft);
    if (!(area > 0)) return { error: 'Enter bed area in sq ft.' };
    const amt = round((area / 100) * rate, 2);
    const bags = /^lbs?$/i.test(site.unit) ? calcBagBreakdown(amt, bagWeightForProductName(product.name, product.netBagWeightLb)) : {};
    return { formatted: formatFieldAmount(amt, site.unit), ...bags, formula: `${area} sq ft ÷ 100 × ${rate} ${site.unit}` };
  },
  per_dbh_in({ site, rate, dbhIn }) {
    if (!(dbhIn > 0)) return { error: 'Enter tree trunk diameter (inches DBH).' };
    return { formatted: formatFieldAmount(round(dbhIn * rate, 2), site.unit), formula: `${dbhIn} in DBH × ${rate} ${site.unit}` };
  },
  per_shrub_ft({ site, rate, dbhIn, shrubHeightFt }) {
    if (Number(dbhIn) > 0) return { error: 'Dose by shrub/sago height in feet — never by trunk diameter (DBH).' };
    if (!(shrubHeightFt > 0)) return { error: 'Enter shrub or sago height in feet.' };
    return { formatted: formatFieldAmount(round(shrubHeightFt * rate, 2), site.unit), formula: `${shrubHeightFt} ft height × ${rate} ${site.unit}` };
  },
};

export function computeSiteMix(params) {
  const { product, site, rate } = params || {};
  if (!product || !site) return { error: 'Pick a product with a verified use-site rate.' };
  const r = Number(rate);
  if (!Number.isFinite(r) || r < 0) return { error: 'Enter a valid non-negative rate.' };
  const fn = Object.hasOwn(BASIS_CALCS, site.basis) ? BASIS_CALCS[site.basis] : null;
  if (fn) return fn({ ...params, rate: r });
  return { formatted: r > 0 ? formatFieldAmount(r, site.unit) : 'Direct / RTU', formula: site.note || 'Apply directly per label.' };
}
