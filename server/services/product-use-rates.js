/**
 * Per-use-site rate resolution and All-Inventory Mix & Spreader Calculator (owner ruling 2026-12-19).
 * Pure module (no database dependency) shared by tech-knowledge, tech-mix-plan, and mix-coach-tools.
 *
 * Safety invariants:
 * - Zero mL output for sprays (uses teaspoons for <0.25 fl oz, fl oz / gal for larger volumes, g/oz/lb for dry).
 * - Multi-service-line products with NULL use_site_rates fail closed to "Check product label" (never prefill wrong site).
 * - Warning-only alerts: never blocks visit closeouts; surfaces burn/site, office-only, site-switch, and unverified warnings.
 */
const { spreaderSetting, spreaderInfoForProduct, bagWeightForProduct } = require('./spreader-settings');

const ACTIVE_SPRAYER_PRESETS = Object.freeze([
  { id: 'bg_1_gal', label: '1-gal B&G', gallons: 1 },
  { id: 'mist_blower_3_7_gal', label: '3.7-gal Mist Blower', gallons: 3.7 },
  { id: 'flowzone_4_gal', label: '4-gal FlowZone', gallons: 4 },
  { id: 'rig_100_gal', label: '100-gal Rig', gallons: 100 },
  { id: 'tank_110_1', label: '110-gal Tank #1 (Lawn)', gallons: 110 },
  { id: 'tank_110_2', label: '110-gal Tank #2', gallons: 110 },
]);

const ML_UNIT_RE = /\bml\b|milliliter/i;
const round = (n, d = 2) => Math.round(Number(n) * (10 ** d)) / (10 ** d);
const trim = (n, d = 2) => String(round(n, d));

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  return [];
}

const normalizeUnit = (raw) => String(raw || '').trim().replace(/_/g, ' ');

function formatTsp(flOz) {
  const tsp = round(flOz * 6, 2);
  if (Math.abs(tsp - 0.25) < 0.03) return '1/4 tsp';
  if (Math.abs(tsp - 0.5) < 0.04) return '1/2 tsp';
  if (Math.abs(tsp - 0.75) < 0.04) return '3/4 tsp';
  if (Math.abs(tsp - 1) < 0.05) return '1 tsp';
  return `${trim(tsp, 2)} tsp`;
}

function formatFlOzAmount(n, hi) {
  if (!hi && n > 0 && n < 0.25) return `${formatTsp(n)} (${trim(n, 3)} fl oz)`;
  if (hi && hi < 0.25) return `${formatTsp(n)} to ${formatTsp(hi)}`;
  if ((hi || n) >= 128) {
    return hi ? `${trim(n / 128, 2)} to ${trim(hi / 128, 2)} gal` : `${trim(n / 128, 2)} gal (${trim(n, 1)} fl oz)`;
  }
  return hi ? `${trim(n, 2)} to ${trim(hi, 2)} fl oz` : `${trim(n, 2)} fl oz`;
}

function formatMassAmount(n, hi, u) {
  if (u === 'g' && (hi || n) >= 1000) return hi ? `${trim(n / 1000, 2)} to ${trim(hi / 1000, 2)} kg` : `${trim(n / 1000, 2)} kg`;
  if (u === 'oz' && !hi && n > 0 && n < 0.1) return `${trim(n, 4)} oz (${trim(n * 28.3495, 2)} g)`;
  const digits = (hi || n) < 0.1 ? 4 : (hi || n) < 1 ? 3 : 2;
  return hi ? `${trim(n, digits)} to ${trim(hi, digits)} ${u}` : `${trim(n, digits)} ${u}`;
}

function formatFieldAmount(amount, unit, amountMax = null) {
  const n = Number(amount);
  const u = normalizeUnit(unit);
  if (!Number.isFinite(n) || n < 0 || !u || ML_UNIT_RE.test(u)) return '';
  const hi = amountMax != null && Number(amountMax) > n ? Number(amountMax) : null;
  return u === 'fl oz' ? formatFlOzAmount(n, hi) : formatMassAmount(n, hi, u);
}

function parseDisplayBand(raw) {
  const m = String(raw || '').trim().match(/^(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?$/i);
  if (!m) return null;
  const lo = Number(m[1]);
  const hi = m[2] != null ? Number(m[2]) : lo;
  return Number.isFinite(lo) && Number.isFinite(hi) ? { min: lo, max: Math.max(lo, hi) } : null;
}

function fallbackPer1000Site(product, lineList) {
  const r1k = Number(product.default_rate_per_1000);
  const unit = normalizeUnit(product.rate_unit);
  if (!(r1k > 0) || !unit || ML_UNIT_RE.test(unit)) return null;
  const min = Number(product.min_label_rate_per_1000) || r1k;
  const max = Math.max(min, Number(product.max_label_rate_per_1000) || r1k);
  const isGran = /^lbs?$/i.test(unit) || /granul/i.test(String(product.formulation || ''));
  return {
    site: 'catalog_default', siteLabel: 'Verified label rate', serviceLines: lineList,
    basis: 'per_1000', rateMin: min, rateMax: max, defaultRate: r1k, unit,
    // Shrub leaves take 4 gal per 1,000 sq ft, as on the job card.
    ...(isGran ? {} : { carrierGalPer1000: lineList[0] === 'tree_shrub' ? 4 : 2 }), note: null,
  };
}

function fallbackPerGallonSite(product, lineList) {
  const unit = normalizeUnit(product.default_unit);
  const band = parseDisplayBand(product.default_rate);
  if (!band || !unit || ML_UNIT_RE.test(unit) || !/\/\s*gal\b/i.test(unit)) return null;
  return {
    site: 'catalog_default', siteLabel: 'Verified label rate', serviceLines: lineList,
    basis: 'per_gallon', rateMin: band.min, rateMax: band.max, defaultRate: band.min,
    unit: unit.split('/')[0].trim(), note: null,
  };
}

function fallbackSingleSite(product) {
  if (!product?.label_verified_at) return null;
  const lines = parseJsonArray(product.service_lines).map((x) => String(x || '').toLowerCase()).filter(Boolean);
  if (lines.length > 1) return null; // Dual-use without explicit use_site_rates fails closed.
  const lineList = lines.length ? lines : ['general'];
  const site = fallbackPer1000Site(product, lineList) || fallbackPerGallonSite(product, lineList);
  return site ? [site] : null;
}

function resolveProductUseSites(product, { serviceLine = null } = {}) {
  if (!product) return { sites: [], defaultSite: null, rateNote: 'Check product label for current application rate.' };
  const explicit = parseJsonArray(product.use_site_rates).filter((r) => r && r.site && r.basis && !ML_UNIT_RE.test(String(r.unit || '')));
  const sites = explicit.length ? explicit : (fallbackSingleSite(product) || []);
  const normLine = serviceLine ? String(serviceLine).toLowerCase().trim() : null;
  const annotated = sites.map((row) => ({
    ...row,
    matchesServiceLine: !normLine || (Array.isArray(row.serviceLines) && row.serviceLines.includes(normLine)),
  }));
  // Another service's rate is never this visit's default: with a service line given and no match there is none.
  const defaultSite = annotated.find((r) => r.matchesServiceLine) || null;
  const rateNote = annotated.length
    ? (defaultSite ? null : 'No rate on file for this kind of visit. Check the label.')
    : !product.label_verified_at
      ? 'Unverified label — check container label before mixing.'
      : parseJsonArray(product.service_lines).length > 1
        ? 'Multiple use sites — check product label for site-specific rate.'
        : 'Check product label for current application rate.';
  return { sites: annotated, defaultSite, rateNote };
}

function rateBoundsWarnings(site, rate) {
  const numRate = Number(rate);
  if (!Number.isFinite(numRate)) return [];
  const out = [];
  const minRate = Number(site.rateMin) || 0;
  if (minRate > 0 && numRate < minRate - 1e-6) {
    out.push(`Entered rate (${rate} ${site.unit}) is below the site label minimum (${minRate} ${site.unit}).`);
  }
  const maxRate = Number(site.rateMax) || 0;
  if (maxRate > 0 && numRate > maxRate + 1e-6) {
    out.push(`Entered rate (${rate} ${site.unit}) exceeds the site label maximum (${maxRate} ${site.unit}).`);
  }
  return out;
}

function siteContextWarnings(site, { serviceLine, carrierGalPer1000, rate }) {
  if (!site) return [];
  const out = [];
  const normLine = serviceLine ? String(serviceLine).toLowerCase().trim() : null;
  if (normLine && Array.isArray(site.serviceLines) && !site.serviceLines.includes(normLine)) {
    out.push(`Selected use site (${site.siteLabel}) is outside this visit's ${normLine.replace('_', ' ')} service line — double-check the label.`);
  }
  const minCarrier = Number(site.carrierGalPer1000) || 0;
  if (minCarrier > 0 && Number(carrierGalPer1000) > 0 && Number(carrierGalPer1000) < minCarrier) {
    out.push(`Label requires at least ${minCarrier} gal/1,000 sq ft for ${site.siteLabel}.`);
  }
  return [...out, ...rateBoundsWarnings(site, rate)];
}

function collectWarnings(product, site, ctx) {
  const warnings = [];
  if (product.tech_selectable === false) warnings.push('Office-only product — not approved for residential tech routes.');
  if (!product.label_verified_at) warnings.push('Unverified catalog label — verify rate and restrictions on the container label.');
  if (product.burn_or_site_warning) warnings.push(product.burn_or_site_warning);
  return [...warnings, ...siteContextWarnings(site, ctx)];
}

function calcGranularBagMath(productName, totalLb, catalogBagLb, overrideBagLb) {
  const fromConfig = typeof bagWeightForProduct === 'function' ? bagWeightForProduct(productName, null) : null;
  const bagWeightLb = Number(overrideBagLb) > 0
    ? Number(overrideBagLb)
    : (Number(catalogBagLb) > 0 ? Number(catalogBagLb) : (Number(fromConfig) > 0 ? Number(fromConfig) : null));
  if (!(bagWeightLb > 0)) return { bagWeightLb: null, wholeBags: null, leftoverLb: null };
  const wholeBags = totalLb > 0 ? Math.ceil(totalLb / bagWeightLb) : 0;
  const leftoverLb = wholeBags > 0 ? round(wholeBags * bagWeightLb - totalLb, 2) : 0;
  return { bagWeightLb, wholeBags, leftoverLb };
}

// Under a pound (a bait, a dust) is weighed in ounces: in pounds, two decimals would round it to nothing.
const formatDryLb = (lb) => (lb < 1 ? formatFieldAmount(lb * 16, 'oz') : `${round(lb, 2)} lb`);

function calcPer1000({ product, site, rate, gallons, sqft, carrier, bagWeightLb }) {
  if (/^lbs?$/i.test(site.unit) && !site.carrierGalPer1000) {
    if (!(sqft > 0)) return { error: 'Enter lawn area in sq ft (> 0).' };
    const totalLb = round((sqft / 1000) * rate, 4);
    return {
      amount: totalLb, unit: 'lb', formattedAmount: formatDryLb(totalLb), areaSqft: Math.round(sqft),
      ...calcGranularBagMath(product.name, totalLb, product.net_bag_weight_lb, bagWeightLb),
      spreader: spreaderSetting({ names: [product.name], lbPer1000: rate }),
      formula: `${sqft} sq ft ÷ 1,000 × ${rate} lb`,
    };
  }
  const effCarrier = Number(carrier) > 0 ? Number(carrier) : (Number(site.carrierGalPer1000) || 2);
  if (gallons > 0) {
    const amt = round((rate / effCarrier) * gallons, 4);
    return {
      amount: amt, unit: site.unit, formattedAmount: formatFieldAmount(amt, site.unit), tankGallons: gallons,
      carrierGalPer1000: effCarrier, coverageSqft: Math.round((gallons / effCarrier) * 1000),
      formula: `(${rate} ${site.unit}/1k ÷ ${effCarrier} gal/1k) × ${gallons} gal`,
    };
  }
  if (sqft > 0) {
    const amt = round((sqft / 1000) * rate, 4);
    const tankGallons = round((sqft / 1000) * effCarrier, 2);
    return {
      amount: amt, unit: site.unit, formattedAmount: formatFieldAmount(amt, site.unit), areaSqft: Math.round(sqft),
      tankGallons, carrierGalPer1000: effCarrier, formula: `${sqft} sq ft ÷ 1,000 × ${rate} ${site.unit} (${tankGallons} gal water)`,
    };
  }
  return { error: 'Enter tank gallons or target area in sq ft (> 0).' };
}

const BASIS_HANDLERS = {
  pct_tank_volume({ rate, gallons }) {
    if (!(gallons > 0)) return { error: 'Enter spray tank gallons (> 0).' };
    const flOz = round((rate / 100) * gallons * 128, 2);
    return { amount: flOz, unit: 'fl oz', formattedAmount: formatFieldAmount(flOz, 'fl oz'), tankGallons: gallons, formula: `${rate}% v/v × ${gallons} gal × 128 fl oz/gal` };
  },
  per_gallon({ site, rate, gallons }) {
    if (!(gallons > 0)) return { error: 'Enter spray tank gallons (> 0).' };
    const amt = round(rate * gallons, 3);
    return { amount: amt, unit: site.unit, formattedAmount: formatFieldAmount(amt, site.unit), tankGallons: gallons, formula: `${rate} ${site.unit}/gal × ${gallons} gal` };
  },
  per_1000: calcPer1000,
  per_100_bed({ product, site, rate, bedSqft, sqft, bagWeightLb }) {
    const area = bedSqft > 0 ? bedSqft : sqft;
    if (!(area > 0)) return { error: 'Enter bed area in sq ft (> 0).' };
    const amt = round((area / 100) * rate, 2);
    const bags = /^lbs?$/i.test(site.unit) ? calcGranularBagMath(product.name, amt, product.net_bag_weight_lb, bagWeightLb) : {};
    return { amount: amt, unit: site.unit, formattedAmount: formatFieldAmount(amt, site.unit), bedSqft: Math.round(area), ...bags, formula: `${area} sq ft ÷ 100 × ${rate} ${site.unit}` };
  },
  per_dbh_in({ site, rate, dbhIn }) {
    if (!(dbhIn > 0)) return { error: 'Enter tree trunk diameter (DBH inches > 0).' };
    const amt = round(dbhIn * rate, 2);
    return { amount: amt, unit: site.unit, formattedAmount: formatFieldAmount(amt, site.unit), dbhIn, formula: `${dbhIn} in DBH × ${rate} ${site.unit}` };
  },
  per_shrub_ft({ site, rate, dbhIn, shrubHeightFt }) {
    if (dbhIn > 0) return { error: 'This product doses by shrub/sago height in feet — never by trunk diameter (DBH).' };
    if (!(shrubHeightFt > 0)) return { error: 'Enter shrub or sago height in feet (> 0).' };
    const amt = round(shrubHeightFt * rate, 2);
    return { amount: amt, unit: site.unit, formattedAmount: formatFieldAmount(amt, site.unit), shrubHeightFt, formula: `${shrubHeightFt} ft height × ${rate} ${site.unit}` };
  },
};

function computeByBasis(ctx) {
  const fn = Object.hasOwn(BASIS_HANDLERS, ctx.site.basis) ? BASIS_HANDLERS[ctx.site.basis] : null;
  if (fn) return fn(ctx);
  const { rate, site } = ctx;
  return { amount: rate, unit: site.unit, formattedAmount: rate > 0 ? formatFieldAmount(rate, site.unit) : 'Direct / RTU', direct: true, formula: site.note || 'Apply directly per label.' };
}

function summarizeSite(site) {
  return {
    key: site.site, label: site.siteLabel, basis: site.basis, rateMin: site.rateMin,
    rateMax: site.rateMax, defaultRate: site.defaultRate, unit: site.unit,
    carrierGalPer1000: site.carrierGalPer1000 || null, note: site.note || null,
  };
}

function resolveRateInput(customRate, defaultRate) {
  if (customRate != null && customRate !== '' && Number.isFinite(Number(customRate))) return Number(customRate);
  return Number(defaultRate);
}

const num = (v) => Number(v) || 0;

function pickUseSite(resolved, siteKey) {
  if (siteKey != null && String(siteKey).trim() !== '') {
    const key = String(siteKey).trim();
    const match = resolved.sites.find((r) => r.site === key) || null;
    return match ? { site: match } : { error: `Unknown use site "${key}" for this product.` };
  }
  return { site: resolved.defaultSite || null };
}

function calculateProductMix(params = {}) {
  const { product, siteKey = null, serviceLine = null, customRate = null, carrierGalPer1000 = null, bagWeightLb = null } = params;
  if (!product?.name) return { error: 'Pick a product from inventory.' };
  const resolved = resolveProductUseSites(product, { serviceLine });
  const picked = pickUseSite(resolved, siteKey);
  if (picked.error) return picked;
  const { site } = picked;
  if (!site) {
    return {
      productName: product.name, site: null, spreaderInfo: spreaderInfoForProduct(product.name),
      rateNote: resolved.rateNote, warnings: collectWarnings(product, null, { serviceLine }),
    };
  }
  const rate = resolveRateInput(customRate, site.defaultRate);
  if (!Number.isFinite(rate) || rate < 0) return { error: 'Enter a valid non-negative rate.' };
  const calc = computeByBasis({
    product, site, rate, gallons: num(params.gallons), sqft: num(params.sqft),
    bedSqft: num(params.bedSqft), dbhIn: num(params.dbhIn), shrubHeightFt: num(params.shrubHeightFt),
    carrier: num(carrierGalPer1000) || null, bagWeightLb,
  });
  if (calc.error) return calc;
  return {
    productName: product.name, site: summarizeSite(site), usedRate: rate,
    spreaderInfo: spreaderInfoForProduct(product.name),
    warnings: collectWarnings(product, site, { serviceLine, carrierGalPer1000, rate }), ...calc,
  };
}

module.exports = {
  ACTIVE_SPRAYER_PRESETS,
  formatFieldAmount,
  resolveProductUseSites,
  collectWarnings,
  calculateProductMix,
  calcGranularBagMath,
};
