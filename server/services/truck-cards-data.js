/**
 * Live Printable Truck Cards payload builder (owner ruling 2026-12-19, "portal print").
 * Assembles every card sheet directly from live products_catalog, spreader-settings.json,
 * lawn-protocol-v13.json, protocols.json, tree-shrub-field-guide.json, and product_mix_rules.
 * Zero pricing/cost fields, zero guessed spreader dials, and zero mL output for sprays.
 */
const db = require('../models/db');
const { spreaderCatalog, spreaderInfoForProduct } = require('./spreader-settings');
const { lawnProtocols } = require('./lawn-program');
const { deepStripPriceTokens } = require('./protocol-reader');
const protocolsConfig = require('../config/protocols.json');
const tsFieldGuide = require('../config/tree-shrub-field-guide.json');
const { etParts } = require('../utils/datetime-et');

const QUARANTINED_PATTERNS = [/azprop/i];
const INJECTION_RE = /(arborjet|ima-?jet|palm-?jet|mn-?jet|propizol|trunk injection)/i;
const PALM_WIDTHS_FT = [6, 8, 10, 12, 14, 16, 18, 20, 22, 24];

const roundSmart = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  if (v >= 10) return Math.round(v * 10) / 10;
  if (v >= 1) return Math.round(v * 100) / 100;
  return Math.round(v * 1000) / 1000;
};

function formatFlOz(n) {
  if (n >= 128) return `${roundSmart(n / 128)} gal (${roundSmart(n)} fl oz)`;
  if (n < 0.5) return `${roundSmart(n)} fl oz (${roundSmart(n * 6)} tsp)`;
  return `${roundSmart(n)} fl oz`;
}

function formatMeasure(amount, unit, { allowMl = false } = {}) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const u = String(unit || '').trim().toLowerCase().replace(/_/g, ' ');
  if (u === 'ml' && !allowMl) {
    const flOz = n / 29.5735;
    return flOz < 1 ? `${roundSmart(flOz * 6)} tsp` : `${roundSmart(flOz)} fl oz`;
  }
  if (u === 'fl oz' || u === 'floz') return formatFlOz(n);
  if (u === 'oz' && n >= 16) return `${roundSmart(n / 16)} lb (${roundSmart(n)} oz)`;
  return `${roundSmart(n)} ${unit || ''}`.trim();
}

function parseSiteRates(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

function stockBadge(row) {
  const qty = row.inventory_on_hand == null ? null : Number(row.inventory_on_hand);
  const low = row.low_stock_threshold == null ? null : Number(row.low_stock_threshold);
  if (qty == null) return { status: 'untracked', label: 'Untracked', qty: null, unit: row.inventory_unit || null };
  if (qty <= 0) return { status: 'out', label: '0 in stock', qty: 0, unit: row.inventory_unit || null };
  if (low != null && qty <= low) return { status: 'low', label: `Low (${roundSmart(qty)} ${row.inventory_unit || ''})`.trim(), qty, unit: row.inventory_unit || null };
  return { status: 'ok', label: `${roundSmart(qty)} ${row.inventory_unit || ''}`.trim(), qty, unit: row.inventory_unit || null };
}

function tankAmountsForSite(site, allowMl) {
  if (!site) return { gal1: '—', gal4: '—', gal100: '—', gal110: '—' };
  const rate = Number(site.defaultRate ?? site.rateMin);
  if (!Number.isFinite(rate) || rate <= 0) return { gal1: '—', gal4: '—', gal100: '—', gal110: '—' };
  if (site.basis === 'pct_tank_volume') {
    const perGal = (rate / 100) * 128;
    return {
      gal1: formatMeasure(perGal, 'fl oz', { allowMl: false }),
      gal4: formatMeasure(perGal * 4, 'fl oz', { allowMl: false }),
      gal100: formatMeasure(perGal * 100, 'fl oz', { allowMl: false }),
      gal110: formatMeasure(perGal * 110, 'fl oz', { allowMl: false }),
    };
  }
  if (site.basis === 'per_gallon') {
    return {
      gal1: formatMeasure(rate, site.unit, { allowMl }),
      gal4: formatMeasure(rate * 4, site.unit, { allowMl }),
      gal100: formatMeasure(rate * 100, site.unit, { allowMl }),
      gal110: formatMeasure(rate * 110, site.unit, { allowMl }),
    };
  }
  if (site.basis === 'per_1000') {
    const carrier = Number(site.carrierGalPer1000);
    if (!Number.isFinite(carrier) || carrier <= 0) {
      return { gal1: `${formatMeasure(rate, site.unit, { allowMl })}/1k (verify carrier)`, gal4: '—', gal100: '—', gal110: '—' };
    }
    const perGal = rate / carrier;
    return {
      gal1: formatMeasure(perGal, site.unit, { allowMl }),
      gal4: formatMeasure(perGal * 4, site.unit, { allowMl }),
      gal100: formatMeasure(perGal * 100, site.unit, { allowMl }),
      gal110: formatMeasure(perGal * 110, site.unit, { allowMl }),
    };
  }
  return { gal1: formatMeasure(rate, site.unit, { allowMl }), gal4: '—', gal100: '—', gal110: '—' };
}

function buildLawnCalendar() {
  const stAug = lawnProtocols()?.st_augustine || {};
  return deepStripPriceTokens((stAug.visits || []).map((v) => {
    const primary = String(v.primary || '').split('\n')[0];
    const kind = /spreader/i.test(primary) ? 'spreader' : /hose/i.test(primary) ? 'hose' : 'scout';
    return {
      visit: v.visit,
      month: v.month,
      kind,
      primary: String(v.primary || '').trim(),
      secondaryLines: String(v.secondary || '').split('\n').map((s) => s.trim()).filter(Boolean),
      notes: v.notes || '',
    };
  }));
}

const TANK_TABLE_RE = /(\d+(?:\.\d+)?)\s*gal(?:lon)?s?\s*(?:tank|rig|sprayer|mix)?[^:.;]*:\s*(\d+(?:\.\d+)?)\s*(fl\s*oz|oz|g|ml|lb|lbs)\b/ig;

function tankTableOverride(text, targetGal) {
  const str = String(text || '');
  TANK_TABLE_RE.lastIndex = 0;
  let m;
  while ((m = TANK_TABLE_RE.exec(str)) !== null) {
    if (Math.abs(Number(m[1]) - targetGal) < 1e-6 && Number(m[2]) > 0) {
      return { amount: Number(m[2]), unit: m[3].replace(/\s+/g, ' ').toLowerCase() };
    }
  }
  return null;
}

// What one tank takes: the row's own table, its own amount for that tank (at Low), or its gallon rate times the gallons.
function tankMeasure(item, gallons, allowMl) {
  const table = tankTableOverride(item.sprayVolume, gallons);
  if (table) return formatMeasure(table.amount, table.unit, { allowMl });
  const { amount, unit } = item.perGallon || {};
  if (item.tankSteps) return item.tankSteps[gallons] ? formatMeasure(item.tankSteps[gallons][0], unit, { allowMl }) : '—';
  return unit ? formatMeasure(Number(amount) * gallons, unit, { allowMl }) : '—';
}

function formatProgramMixItem(item, label) {
  const name = String(item.product || '').trim();
  const pg = item.perGallon;
  const allowMl = INJECTION_RE.test(name);
  const where = item.where || '';
  const gal4 = tankMeasure(item, 4, allowMl);
  const gal100 = /inside/i.test(where) ? 'Inside / spot' : tankMeasure(item, 100, allowMl);
  return {
    program: label,
    product: name,
    generic: item.generic || null,
    epa: item.epa || null,
    where,
    perGal: pg ? formatMeasure(pg.amount, pg.unit, { allowMl }) : (item.dose || '—'),
    gal4,
    gal100,
    sprayVolume: item.sprayVolume || '',
    limit: item.limit || '',
  };
}

function extractProgramMixRows(programKey, label) {
  const prog = protocolsConfig?.[programKey];
  if (!prog) return [];
  const seen = new Set();
  const rows = [];
  const lists = [...(prog.visits || []).map((v) => v.mixRates), prog.mixRates];
  for (const list of lists) {
    for (const item of list || []) {
      const name = String(item.product || '').trim();
      if (!name || QUARANTINED_PATTERNS.some((re) => re.test(name))) continue;
      const key = `${name}|${item.where || ''}|${item.perGallon?.amount || item.dose || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(formatProgramMixItem(item, label));
    }
  }
  return rows;
}

function buildTreeShrubGuide() {
  const products = Object.values(tsFieldGuide?.products || {}).map((p) => {
    const limitsList = Array.isArray(p.limits) ? p.limits.filter(Boolean) : [];
    const rates = Array.isArray(p.rates) ? p.rates : [];
    const mixRates = Array.isArray(p.mixRates) ? p.mixRates : [];
    return {
      name: p.name,
      kind: p.kind,
      summary: p.summary || rates[0]?.[0] || mixRates[0]?.dose || '',
      rates,
      mixRates,
      targets: p.targets,
      apply: p.apply,
      limitsList,
      limits: limitsList.join(' '),
      source: p.source || '',
    };
  });
  const palmChart = PALM_WIDTHS_FT.map((ft) => ({ widthFt: ft, lbPerPalm: Math.floor(((ft * ft) / 105) * 10) / 10 }));
  return { products, palmChart };
}

const SPRAY_GRANULE_RE = /\b(wdg|wsg|sg|df|soluble|dispersible|water)\b/i;

function isGranularRow(row) {
  const form = String(row.formulation || '').toLowerCase();
  const method = String(row.application_method || '').toLowerCase();
  if (method === 'granular_broadcast') return true;
  return /\bgranular\b/i.test(form) && !SPRAY_GRANULE_RE.test(form);
}

function granularRateText(r) {
  if (r.default_rate_per_1000 != null) return `${roundSmart(r.default_rate_per_1000)} ${r.rate_unit || 'lb'}/1k`;
  return r.default_rate ? `${r.default_rate} ${r.default_unit || ''}`.trim() : 'See label';
}

function spreaderDetailsFor(name, spreaderMeta) {
  const info = spreaderInfoForProduct(name) || {};
  const rows = info.rows || [];
  const primary = rows[0] || null;
  let settingSummary = 'Weigh test only';
  if (info.noNumber) settingSummary = 'Hand / no rotary dial';
  else if (primary) settingSummary = rows.map((s) => `${s.settingLabel} (${s.lbPer1000} lb/1k · ${s.basisLabel})`).join(' · ');
  const sourceNote = [info.noNumber?.reason, info.weighTestOnly?.reason, primary?.note, primary?.source, spreaderMeta.firstUseRule].find(Boolean);
  const calibrated = primary ? ['tested', 'field_tested'].includes(primary.basis) : false;
  return { settingSummary, sourceNote, calibrated };
}

function formatGranularRow(r, spreaderMeta) {
  const { settingSummary, sourceNote, calibrated } = spreaderDetailsFor(r.name, spreaderMeta);
  return {
    id: r.id,
    name: r.name,
    epa: r.epa_reg_number || null,
    rateText: granularRateText(r),
    bagWeightLb: r.net_bag_weight_lb != null ? Number(r.net_bag_weight_lb) : null,
    settingSummary,
    calibrated,
    sourceNote,
    stock: stockBadge(r),
    warning: r.burn_or_site_warning || null,
  };
}

function buildGranularRows(activeRows, spreaderMeta) {
  return activeRows
    .filter((r) => isGranularRow(r) && r.tech_selectable !== false)
    .map((r) => formatGranularRow(r, spreaderMeta));
}

function formatFallbackRate(rateStr, unitStr, allowMl) {
  if (!rateStr) return 'See label';
  const rawUnit = String(unitStr || '').trim();
  const mlMatch = !allowMl && /^ml(\/.*)?$/i.exec(rawUnit);
  if (mlMatch) {
    const basis = mlMatch[1] || '';
    const nums = String(rateStr).match(/\d+(?:\.\d+)?/g);
    if (nums?.length) {
      const conv = nums.map((n) => formatMeasure(Number(n), 'mL', { allowMl: false })).join(' – ');
      return `${conv}${basis}`;
    }
  }
  return `${rateStr} ${rawUnit}`.trim();
}

function buildInventoryMixRows(activeRows) {
  return activeRows
    .filter((r) => !isGranularRow(r) && r.tech_selectable !== false && !QUARANTINED_PATTERNS.some((re) => re.test(r.name)))
    .map((r) => {
      const sites = parseSiteRates(r.use_site_rates);
      const allowMl = INJECTION_RE.test(r.name);
      const primarySite = sites[0] || (r.default_rate_per_1000 != null ? {
        siteLabel: 'Catalog default (per 1,000 sq ft — carrier unverified)',
        basis: 'per_1000',
        defaultRate: Number(r.default_rate_per_1000),
        unit: r.rate_unit || 'fl oz',
        carrierGalPer1000: null,
      } : null);
      const fallbackRate = formatFallbackRate(r.default_rate, r.default_unit, allowMl);
      const tank = primarySite ? tankAmountsForSite(primarySite, allowMl) : { gal1: fallbackRate, gal4: '—', gal100: '—', gal110: '—' };
      return {
        id: r.id,
        name: r.name,
        category: r.category || 'general',
        epa: r.epa_reg_number || null,
        activeIngredient: r.active_ingredient || null,
        mixingOrder: r.mixing_order_category || null,
        siteCount: sites.length,
        primarySiteLabel: primarySite?.siteLabel || 'Standard label rate',
        sites: sites.map((s) => ({
          siteLabel: s.siteLabel,
          rateLabel: s.rateMin === s.rateMax ? `${s.defaultRate} ${s.unit}` : `${s.rateMin}–${s.rateMax} ${s.unit} (default ${s.defaultRate})`,
          basis: s.basis,
          carrierGalPer1000: s.carrierGalPer1000 || null,
          note: s.note || null,
          tank: tankAmountsForSite(s, allowMl),
        })),
        tank,
        stock: stockBadge(r),
        labelVerified: Boolean(r.label_verified_at),
        warning: r.burn_or_site_warning || null,
      };
    });
}

function buildQuarantineAndWarnings(activeRows) {
  const hidden = activeRows
    .filter((r) => r.tech_selectable === false)
    .map((r) => ({ id: r.id, name: r.name, epa: r.epa_reg_number || null, reason: r.burn_or_site_warning || 'Hidden from field techs (office-only / non-residential).' }));
  const warnings = activeRows
    .filter((r) => r.tech_selectable !== false && r.burn_or_site_warning)
    .map((r) => ({ id: r.id, name: r.name, epa: r.epa_reg_number || null, stock: stockBadge(r), warning: r.burn_or_site_warning }));
  const unverifiedInStock = activeRows
    .filter((r) => r.tech_selectable !== false && !r.label_verified_at && Number(r.inventory_on_hand) > 0)
    .map((r) => ({ id: r.id, name: r.name, epa: r.epa_reg_number || null, stock: stockBadge(r) }));
  return {
    permanentQuarantines: [{
      name: 'AzProp Select',
      epa: '89442-41',
      reason: 'QUARANTINED — 2025-11-10 label caps handheld landscape turf sprays at 0.6 fl oz/acre. Never put in a backpack; use Headway or Quali-Pro Strobe Pro SC.',
    }],
    officeOnly: hidden,
    siteAndBurnWarnings: warnings,
    unverifiedInStock,
  };
}

async function loadCatalogRows() {
  const cols = await db('products_catalog').columnInfo();
  const wanted = [
    'id', 'name', 'category', 'formulation', 'application_method', 'epa_reg_number', 'active_ingredient',
    'default_rate', 'default_unit', 'default_rate_per_1000', 'min_label_rate_per_1000', 'max_label_rate_per_1000',
    'rate_unit', 'mixing_order_category', 'inventory_on_hand', 'inventory_unit', 'low_stock_threshold',
    'label_verified_at', 'tech_selectable', 'use_site_rates', 'net_bag_weight_lb', 'burn_or_site_warning',
  ].filter((c) => Object.prototype.hasOwnProperty.call(cols, c));
  return db('products_catalog').where({ active: true }).select(wanted).orderBy('name', 'asc');
}

async function loadMixSafetyRules() {
  if (!(await db.schema.hasTable('product_mix_rules'))) return [];
  return db('product_mix_rules as r')
    .leftJoin('products_catalog as a', 'a.id', 'r.product_a_id')
    .leftJoin('products_catalog as b', 'b.id', 'r.product_b_id')
    .where('r.active', true)
    .whereIn('r.verdict', ['never', 'caution'])
    .select('r.id', 'r.verdict', 'r.reason', 'r.jar_test_required', 'r.group_b', 'a.name as product_a_name', 'b.name as product_b_name')
    .orderByRaw("CASE WHEN r.verdict = 'never' THEN 0 ELSE 1 END, a.name ASC")
    .limit(60);
}

// `technicianId`: a technician's cards show the stock on their own truck once there are two.
async function buildTruckCardsPayload({ technicianId = null } = {}) {
  const [catalogRows, mixRules] = await Promise.all([loadCatalogRows(), loadMixSafetyRules()]);
  const activeRows = await require('./truck-limits').withOwnStock(technicianId, catalogRows);
  const spreaderMeta = spreaderCatalog();
  const et = etParts(new Date());
  const asOfDate = `${et.year}-${String(et.month).padStart(2, '0')}-${String(et.day).padStart(2, '0')}`;

  return deepStripPriceTokens({
    generatedAt: new Date().toISOString(),
    asOfDate,
    counts: {
      activeCatalog: activeRows.length,
      inStock: activeRows.filter((r) => Number(r.inventory_on_hand) > 0).length,
      granular: activeRows.filter((r) => isGranularRow(r) && r.tech_selectable !== false).length,
    },
    spreaderMeta: {
      spreader: spreaderMeta.spreader,
      swathFt: spreaderMeta.swathFt,
      firstUseRule: spreaderMeta.firstUseRule,
      handheldRule: spreaderMeta.handheldRule,
    },
    lawnCalendar: buildLawnCalendar(),
    programMixes: {
      pest: extractProgramMixRows('pest', 'Pest'),
      mosquito: extractProgramMixRows('mosquito', 'Mosquito'),
      termite: extractProgramMixRows('termite', 'Termite'),
    },
    treeShrub: buildTreeShrubGuide(),
    granulars: buildGranularRows(activeRows, spreaderMeta),
    inventoryMixes: buildInventoryMixRows(activeRows),
    mixSafetyRules: mixRules.map((r) => ({
      id: r.id,
      verdict: r.verdict,
      productA: r.product_a_name || 'Product',
      productB: r.product_b_name || (r.group_b ? `Group: ${r.group_b}` : 'Partner'),
      reason: r.reason || '',
      jarTestRequired: Boolean(r.jar_test_required),
    })),
    warnings: buildQuarantineAndWarnings(activeRows),
  });
}

module.exports = {
  buildTruckCardsPayload,
  formatMeasure,
  tankAmountsForSite,
  buildLawnCalendar,
  extractProgramMixRows,
  buildTreeShrubGuide,
  buildGranularRows,
  buildInventoryMixRows,
  buildQuarantineAndWarnings,
};
