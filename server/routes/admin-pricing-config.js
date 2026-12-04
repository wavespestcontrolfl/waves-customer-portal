const express = require('express');
const router = express.Router();
const db = require('../models/db');
const logger = require('../services/logger');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { costLineFromUsage } = require('../services/product-costing');
const { resolveConfiguredLaborRate } = require('../services/labor-rate');
const { BED_BUG, TERMITE } = require('../services/pricing-engine/constants');

async function resolveMarginCheckLaborRate(pricingEngine) {
  if (typeof pricingEngine.needsSync === 'function' && pricingEngine.needsSync()) {
    try { await pricingEngine.syncConstantsFromDB(db); } catch { /* fall through to configured rate */ }
  }
  return resolveConfiguredLaborRate(db, { preferPricingConfig: true });
}
const { costPlusListKnobError } = require('../services/pricing-engine/lawn-cost-plus-knobs');

// Reads and the calculators (margin-check / estimate / quick-quote) stay
// tech-or-admin — the tech portal estimators price off them. WRITES are
// admin-only (requireAdmin on each mutating route below): pricing_config is
// DB-authoritative (db-bridge syncs it OVER the in-code constants), so a
// technician login must not be able to change the numbers every estimate
// bills from.
router.use(adminAuthenticate, requireAdmin);

// Best-effort audit insert: a failure must never block the pricing edit
// itself, but it must be visible in logs (a bare catch here previously
// swallowed every failure silently).
async function insertPricingAudit({ configKey, oldValue, newValue, changedBy, reason, conn = db }) {
  const row = {
    config_key: configKey,
    old_value: oldValue === undefined ? null : JSON.stringify(oldValue),
    new_value: newValue === undefined ? null : JSON.stringify(newValue),
    changed_by: changedBy || 'admin',
    reason: reason || null,
  };
  try {
    // Inside a caller's transaction the insert runs in a SAVEPOINT (nested
    // knex transaction): a failed audit — unavailable table, schema drift —
    // rolls back only the savepoint, never the operator's pricing edit that
    // owns the outer transaction (codex #3591 r27 P2). Postgres would
    // otherwise leave the whole transaction aborted despite this catch.
    if (conn !== db && typeof conn.transaction === 'function') {
      await conn.transaction((sp) => sp('pricing_config_audit').insert(row));
    } else {
      await conn('pricing_config_audit').insert(row);
    }
  } catch (err) {
    logger.error('[admin-pricing-config] pricing_config_audit insert failed', { configKey, error: err.message });
  }
}

const ESTIMATE_COST_FALLBACKS = {
  pest_control: {
    serviceTypes: ['Quarterly Pest Control', 'Pest Control'],
    laborMin: 20,
    materialPerVisit: 6.34,
    visitsPerYear: 4,
    areaField: 'homeSqFt',
  },
  lawn_care: {
    serviceTypes: ['Lawn Care'],
    laborMin: 30,
    materialPerVisit: 25,
    visitsPerYear: 9,
    areaField: 'lawnSqFt',
  },
  tree_shrub: {
    serviceTypes: ['Tree & Shrub'],
    laborMin: 25,
    materialPerVisit: 20,
    visitsPerYear: 9,
    areaField: 'bedArea',
  },
  mosquito: {
    serviceTypes: ['Mosquito Treatment - Essential Barrier', 'Mosquito Treatment - IGR'],
    laborMin: 15,
    materialPerVisit: 8,
    visitsPerYear: 12,
    areaField: 'lotSqFt',
  },
  termite_bait: {
    serviceTypes: ['Termite Bait'],
    laborMin: 20,
    materialPerVisit: 10,
    visitsPerYear: 1,
    areaField: 'homeSqFt',
  },
  rodent_bait: {
    serviceTypes: ['Rodent Bait'],
    laborMin: 20,
    materialPerVisit: 10,
    visitsPerYear: 4,
    areaField: 'homeSqFt',
  },
};

async function getInventoryCostEstimate(serviceKey, dimensions) {
  const fallback = ESTIMATE_COST_FALLBACKS[serviceKey] || {
    serviceTypes: [],
    laborMin: 20,
    materialPerVisit: 10,
    visitsPerYear: 6,
    areaField: 'homeSqFt',
  };
  const result = {
    ...fallback,
    materialPerVisit: fallback.materialPerVisit,
    materialCostSource: 'fallback',
    materialCostWarnings: [],
    materialCostLines: [],
  };

  try {
    if (!(await db.schema.hasTable('service_product_usage'))) return result;
    if (!(await db.schema.hasTable('products_catalog'))) return result;

    const rows = await db('service_product_usage')
      .join('products_catalog', 'service_product_usage.product_id', 'products_catalog.id')
      .whereIn('service_product_usage.service_type', fallback.serviceTypes)
      .select(
        'service_product_usage.service_type',
        'service_product_usage.usage_amount',
        'service_product_usage.usage_unit',
        'service_product_usage.usage_per_1000sf',
        'service_product_usage.notes',
        'products_catalog.id as product_id',
        'products_catalog.name as product_name',
        'products_catalog.cost_per_unit',
        'products_catalog.cost_unit',
        'products_catalog.best_price',
        'products_catalog.unit_size_oz',
        'products_catalog.container_size',
        'products_catalog.inventory_unit',
        'products_catalog.best_vendor',
      );

    if (!rows.length) return result;

    const areaSqFt = Number(dimensions[fallback.areaField] || 0);
    let materialPerVisit = 0;
    const sources = new Set();
    for (const row of rows) {
      const line = costLineFromUsage(row, areaSqFt);
      if (line.warning) result.materialCostWarnings.push(line.warning);
      if (line.source) sources.add(line.source);
      materialPerVisit += line.cost || 0;
      result.materialCostLines.push({
        productId: row.product_id,
        productName: row.product_name,
        serviceType: row.service_type,
        cost: Math.round((line.cost || 0) * 100) / 100,
        source: line.source || 'missing',
      });
    }

    if (materialPerVisit > 0) {
      result.materialPerVisit = Math.round(materialPerVisit * 100) / 100;
      result.materialCostSource = sources.has('cost_per_unit')
        ? 'inventory_cost_per_unit'
        : 'inventory_best_price_unit_size';
    }
  } catch (err) {
    result.materialCostWarnings.push(`Inventory COGS unavailable: ${err.message}`);
  }

  return result;
}

function parseConfigData(data) {
  if (typeof data !== 'string') return data;
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

function normalizePricingConfigRow(row) {
  const data = parseConfigData(row.data);
  return { ...row, data };
}

const RETIRED_PEST_FEATURE_KEYS = [
  'trees_heavy',
  'trees_moderate',
  'trees_light',
  'large_driveway',
];

function normalizeIncomingConfigData(configKey, data) {
  if (configKey === 'pest_features' && data && typeof data === 'object' && !Array.isArray(data)) {
    const normalized = { ...data };
    RETIRED_PEST_FEATURE_KEYS.forEach((key) => delete normalized[key]);
    return normalized;
  }
  if (configKey === 'termite_annual_plan' && data && typeof data === 'object' && !Array.isArray(data)) {
    // One spelling in the row (snake_case): the bridge accepts both, but the
    // client mirror and the audit read the row directly (codex #4424 r2 P1).
    const aliases = { setupPerStation: 'setup_per_station', annualBase: 'annual_base', annualStep: 'annual_step', bracketStations: 'bracket_stations', bracketFloor: 'bracket_floor' };
    const normalized = { ...data };
    for (const [camel, snake] of Object.entries(aliases)) {
      if (normalized[camel] !== undefined) {
        if (normalized[snake] === undefined) normalized[snake] = normalized[camel];
        delete normalized[camel];
      }
    }
    return normalized;
  }
  if (configKey === 'termite_install' && data && typeof data === 'object' && !Array.isArray(data)) {
    // station_spacing_ft is retired (owner 2026-07-28): spacing is
    // per-system label truth (Trelona 15 ft, Advance 10) and the bridge no
    // longer reads this key — stripping it on save keeps the row from
    // advertising a dial that changes nothing.
    const normalized = { ...data };
    delete normalized.station_spacing_ft;
    delete normalized.stationSpacing;
    return normalized;
  }
  if (configKey === 'rodent_dead_animal_removal' && data && typeof data === 'object' && !Array.isArray(data)) {
    // `riding` is retired (owner 2026-10-29: one price per tier) and prices nothing. Stripping it on save keeps the
    // row from advertising a dial that changes nothing; the panel's one-field inline edits save either way.
    const normalized = { ...data };
    for (const tier of ['reachable', 'attic']) {
      const row = normalized[tier];
      if (row && typeof row === 'object' && !Array.isArray(row) && 'riding' in row) {
        const { riding: _retired, ...rest } = row;
        normalized[tier] = rest;
      }
    }
    return normalized;
  }
  return data;
}

// Pre-write validation for PUT /:key. pricing_config is DB-authoritative —
// syncConstantsFromDB() loads these rows OVER the in-code constants right
// after the handler commits, so a malformed row (negative labor rate, a
// margin "ratio" of 35 instead of 0.35, a lawn grid with a $0 cell) poisons
// every estimate priced after the sync. Known keys get value checks; lawn
// grids are recognized by the row's category; everything else gets a
// structural check (array/object shape must match the existing row so a
// stray string can't replace a config blob).
// Strict numeric read for pricing payloads: JSON numbers ONLY. Numeric
// strings are rejected rather than normalized — the handler persists the
// raw payload, so a synced "51" would concatenate in pricing arithmetic
// (100 + "51" → "10051"). Number(true) === 1 and Number(null) === 0, so
// boolean/null coercion is equally banned. The admin Pricing Logic panel
// already sends real numbers (EditCell wraps every numeric save in
// Number()), so only hand-crafted payloads are affected.
function strictPricingNumber(v) {
  return typeof v === 'number' ? v : NaN;
}

// The area add-on price knobs: bounded, plain JSON numbers, and no label-bound field (yearly limits, grass, product,
// identity) - those stay in code. The same validator the sync applies, here strict about keys it does not own.
function validateAreaAddOnPricing(data) {
  const config = require('../services/pricing-engine/area-addon-config');
  const verdict = config.normalizeAreaAddOnPricingConfig(data);
  if (!verdict.ok) return { ok: false, error: `area_addon_pricing: ${verdict.error}` };
  // The PUT replaces the whole stored object, and the sync fills anything absent from the code defaults: a partial payload
  // would silently reset every tuned value it leaves out. The whole shape is required (the panel always sends it).
  const missing = missingPricingKey(config.defaultAreaAddOnPricingData(), data);
  return missing ? { ok: false, error: `area_addon_pricing: ${missing} is missing. Send the whole object.` } : { ok: true };
}

// The mosquito misting system prices: bounded, plain JSON numbers, and no code-owned field (labels, nozzle/riser/refill
// bounds, defaults). Whole object required, like area_addon_pricing, so a partial PUT cannot reset tuned values.
function validateMosquitoMistingPricing(data) {
  const config = require('../services/pricing-engine/mosquito-misting-config');
  const verdict = config.normalizeMosquitoMistingPricingConfig(data);
  if (!verdict.ok) return { ok: false, error: `mosquito_misting_pricing: ${verdict.error}` };
  const missing = missingPricingKey(config.defaultMosquitoMistingPricingData(), data);
  return missing ? { ok: false, error: `mosquito_misting_pricing: ${missing} is missing. Send the whole object.` } : { ok: true };
}

// Dead Rodent Removal & Odor Treatment prices and on-site minutes (rodent_dead_animal_removal): bounded plain JSON numbers,
// the whole object (a partial PUT would silently reset the tier it leaves out), the same validator the sync applies.
function validateDeadAnimalRemovalPricing(data) {
  const config = require('../services/pricing-engine/dead-animal-removal-config');
  const verdict = config.normalizeDeadAnimalRemovalConfig(data);
  return verdict.ok ? { ok: true } : { ok: false, error: `rodent_dead_animal_removal: ${verdict.error}` };
}

// The first key path of `shape` (objects only; arrays and values are leaves) that `data` does not carry, or null.
function missingPricingKey(shape, data, path = '') {
  for (const key of Object.keys(shape)) {
    const here = path ? `${path}.${key}` : key;
    if (!data || typeof data !== 'object' || !Object.prototype.hasOwnProperty.call(data, key)) return here;
    const child = shape[key];
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      const deeper = missingPricingKey(child, data[key], here);
      if (deeper) return deeper;
    }
  }
  return null;
}

// PUT /:key's validator: a key with its own validator module first, then the shared per-key checks below.
const OWN_VALIDATORS = { area_addon_pricing: validateAreaAddOnPricing };
OWN_VALIDATORS.mosquito_misting_pricing = validateMosquitoMistingPricing;
OWN_VALIDATORS.rodent_dead_animal_removal = validateDeadAnimalRemovalPricing;
function validatePricingConfigFor(configKey, data, oldConfig) {
  return OWN_VALIDATORS[configKey] ? OWN_VALIDATORS[configKey](data) : validatePricingConfigData(configKey, data, oldConfig);
}

function validatePricingConfigData(configKey, data, oldConfig) {
  const fail = (error) => ({ ok: false, error });
  const num = strictPricingNumber;
  const isRatio01 = (v) => Number.isFinite(num(v)) && num(v) >= 0 && num(v) < 1;
  const isPositive = (v) => Number.isFinite(num(v)) && num(v) > 0;
  const isNonNegative = (v) => Number.isFinite(num(v)) && num(v) >= 0;

  // lawn_pricing_v2.costPlusList (saved-quote replay knobs) is checked on
  // its own, ahead of the key-specific chain below, so a sibling key (such as
  // bermudaSuppression) in the same save can never skip it. One validator with
  // the pricer: a save that passes here prices.
  if (configKey === 'lawn_pricing_v2' && data?.costPlusList !== undefined) {
    const problem = costPlusListKnobError(data.costPlusList);
    if (problem) return fail(`lawn_pricing_v2.${problem}`);
  }
  // Same placement for the lawn minimum per visit after discounts (owner
  // 2026-11-06): dollars and cents from 0 (off) to 500.
  if (configKey === 'lawn_pricing_v2' && data?.minimumPerVisitAfterDiscount !== undefined) {
    const v = num(data.minimumPerVisitAfterDiscount);
    if (!(Number.isFinite(v) && v >= 0 && v <= 500 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6)) {
      return fail('lawn_pricing_v2.minimumPerVisitAfterDiscount must be a dollar amount from 0 to 500');
    }
  }

  // The global_* singles must be STRICTLY positive: syncConstantsFromDB
  // applies them through truthy `?.value` checks, so a stored 0 would return
  // success here and then be silently ignored at runtime — DB/UI saying one
  // thing while estimates price off the in-code default.
  if (configKey === 'global_labor_rate') {
    if (!isPositive(data?.value)) return fail('global_labor_rate.value must be a positive $/hr number');
  } else if (configKey === 'rodent_trapping') {
    // Fixed by owner ruling 2026-09-26: $350 covers setup + ONE trap check.
    // The customer copy, the booking advisory, and the $95 extra-check row
    // all assume 1, so a different allowance would contradict them.
    if (data?.included_followups !== undefined && num(data.included_followups) !== 1) {
      return fail('rodent_trapping.included_followups is fixed at 1 (setup + 1 trap check; extra checks are the $95 Rodent Trap Check - Additional row)');
    }
  } else if (['global_drive_time', 'global_admin_annual', 'global_conditional_ceiling'].includes(configKey)) {
    if (!isPositive(data?.value)) return fail(`${configKey}.value must be a positive number (the runtime sync ignores zero values)`);
  } else if (['global_margin_floor', 'global_margin_target_ts'].includes(configKey)) {
    if (!isPositive(data?.value) || num(data?.value) >= 1) return fail(`${configKey}.value must be a ratio in (0, 1) — 0.35 means 35% (the runtime sync ignores zero values)`);
  } else if (configKey === 'waveguard_tiers') {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return fail('waveguard_tiers must be an object of tier configs');
    for (const [tier, cfg] of Object.entries(data)) {
      if (!isRatio01(cfg?.discount)) return fail(`waveguard_tiers.${tier}.discount must be a ratio in [0, 1)`);
      if (!Number.isInteger(num(cfg?.min_services)) || num(cfg?.min_services) < 1) {
        return fail(`waveguard_tiers.${tier}.min_services must be a positive integer`);
      }
    }
  } else if (configKey === 'rodent_bait_brackets') {
    // The ladder that prices every rodent bait quote (owner 2026-08-29).
    // db-bridge FILTERS invalid entries on sync, so a bad save would report
    // success while live quotes silently keep a partial/old ladder —
    // validate completeness here (codex #3591 r4 P1).
    if (!Array.isArray(data?.brackets) || data.brackets.length === 0) {
      return fail('rodent_bait_brackets.brackets must be a non-empty array');
    }
    let prevMax = 0;
    for (const [i, b] of data.brackets.entries()) {
      const maxSf = num(b?.max_sq_ft);
      if (!Number.isFinite(maxSf) || maxSf <= 0) return fail(`brackets[${i}].max_sq_ft must be a positive number`);
      if (maxSf <= prevMax) return fail(`brackets[${i}].max_sq_ft (${maxSf}) must be strictly greater than the previous bracket (${prevMax}) — sorted ascending, no duplicates`);
      prevMax = maxSf;
      if (!Number.isInteger(num(b?.stations)) || num(b?.stations) < 1) return fail(`brackets[${i}].stations must be a positive integer`);
      if (!isPositive(b?.per_visit)) return fail(`brackets[${i}].per_visit must be a positive dollar amount`);
    }
    const ext = data?.extension;
    if (!ext || typeof ext !== 'object') return fail('rodent_bait_brackets.extension is required (per_sq_ft, stations_per_step, per_visit_per_step)');
    if (!isPositive(ext.per_sq_ft)) return fail('extension.per_sq_ft must be a positive number');
    if (!Number.isInteger(num(ext.stations_per_step)) || num(ext.stations_per_step) < 0) return fail('extension.stations_per_step must be a non-negative integer');
    if (!isPositive(ext.per_visit_per_step)) return fail('extension.per_visit_per_step must be a positive dollar amount');
    // Whole cents only (codex #3591 r9 P2): db-bridge syncs these to the
    // cent, so a sub-cent save would quote a price the card never showed.
    const subCent = (v) => Math.abs(num(v) * 100 - Math.round(num(v) * 100)) > 1e-6;
    for (const [i, b] of data.brackets.entries()) {
      if (subCent(b.per_visit)) return fail(`brackets[${i}].per_visit must not have sub-cent precision`);
    }
    if (subCent(ext.per_visit_per_step)) return fail('extension.per_visit_per_step must not have sub-cent precision');
    // The program is QUARTERLY end to end — customer copy, the converter's
    // follow-up seeding (estimate-converter seeds rodent follow-ups only for
    // a quarterly pattern) and the public ranges all assume 4. A different
    // cadence would charge N applications while describing and scheduling
    // 4 (codex #3591 r9 P1), so the editable value is pinned to 4 until
    // every consumer supports a configurable cadence.
    if (data?.visits_per_year !== undefined && num(data.visits_per_year) !== 4) {
      return fail('visits_per_year must be 4 — the rodent bait program is quarterly end to end (copy, follow-up seeding, public ranges)');
    }
  } else if (configKey === 'rodent_setup_fee') {
    // Non-member bait-station setup: a non-negative dollar amount, whole
    // cents; zero is the documented "disable the fee" setting. A negative
    // value would install a negative live constant that the engine then
    // silently drops (setup row emitted only for a positive price) — the
    // save would report success while the required charge vanished
    // (codex #3591 r9 P2).
    const fee = num(data?.value);
    if (!Number.isFinite(fee) || fee < 0) return fail('rodent_setup_fee.value must be a non-negative dollar amount (0 disables the fee)');
    if (Math.abs(fee * 100 - Math.round(fee * 100)) > 1e-6) return fail('rodent_setup_fee.value must not have sub-cent precision');
  } else if (configKey === 'rodent_waveguard') {
    if (data?.tier_qualifier !== undefined && typeof data.tier_qualifier !== 'boolean') {
      return fail('rodent_waveguard.tier_qualifier must be a boolean');
    }
    if (data?.exclude_from_pct_discount !== undefined && typeof data.exclude_from_pct_discount !== 'boolean') {
      return fail('rodent_waveguard.exclude_from_pct_discount must be a boolean');
    }
  } else if (configKey === 'inspection_credit') {
    // Customer-facing money promise: a typo here becomes real account
    // credit against a future invoice. Bounded like the no-show fee —
    // positive whole cents ≤ $500, whole-day window in [1, 365].
    const amount = num(data?.amount);
    if (!isPositive(data?.amount) || amount > 500) {
      return fail('inspection_credit.amount must be a positive dollar amount no greater than 500');
    }
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
      return fail('inspection_credit.amount must not have sub-cent precision');
    }
    const days = num(data?.creditableWithinDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return fail('inspection_credit.creditableWithinDays must be a whole number of days between 1 and 365');
    }
  } else if (configKey === 'estimate_card_hold') {
    // Charge-authoritative: db-bridge overlays these onto CARD_HOLD, and
    // both card-on-file rails DISCLOSE then AUTO-CHARGE them — a typo here
    // becomes a consented $750 fee on real cards. Bounded: positive whole
    // cents ≤ $500; whole-hour window in [1, 168] (a week).
    const fee = num(data?.noShowFeeAmount);
    if (!isPositive(data?.noShowFeeAmount) || fee > 500) {
      return fail('estimate_card_hold.noShowFeeAmount must be a positive dollar amount no greater than 500');
    }
    if (Math.abs(fee * 100 - Math.round(fee * 100)) > 1e-6) {
      return fail('estimate_card_hold.noShowFeeAmount must not have sub-cent precision');
    }
    const win = num(data?.cancelWindowHours);
    if (!Number.isInteger(win) || win < 1 || win > 168) {
      return fail('estimate_card_hold.cancelWindowHours must be a whole number of hours between 1 and 168');
    }
  } else if (configKey === 'termite_install') {
    // Station hardware costs feed installation.price through the install
    // multiplier, so a typo here is a doorstep price move — and db-bridge
    // applies BOTH key spellings (`trelona_bait ?? trelona_station_cost`,
    // `multiplier ?? install_multiplier`, snake_case ?? camelCase for the
    // cartridge inputs), so every alias is bounded the same way its primary
    // is. Station costs and multipliers must be strictly positive: a stored
    // 0 prices a 15-station install at ~$131 and disables the catalog link
    // (the sanity band anchors on the config value). Cartridge keys are
    // report-only (plan 2026-09-03 §A1) but a bad rate corrupts every
    // margin report. Optional keys: absent keeps the constant.
    const check = (keys, predicate, label) => {
      for (const key of keys) {
        if (data?.[key] == null) continue;
        if (!predicate(data[key])) return fail(`termite_install.${key} must be ${label}`);
      }
      return null;
    };
    // Price-driving knobs carry plausible UPPER bounds too (codex #4313 P1):
    // a mistyped `multiplier: 145` or `trelona_bait: 2400` would otherwise
    // be persisted and applied by the bridge on the next sync.
    const within = (lo, hi) => (v) => Number.isFinite(num(v)) && num(v) >= lo && num(v) <= hi;
    const failed = check(['trelona_bait', 'trelona_station_cost', 'advance_bait', 'advance_station_cost', 'hexpro_bait'], (v) => isPositive(v) && num(v) <= 200, 'a positive $/station cost no greater than 200')
      || check(['multiplier', 'install_multiplier'], (v) => isPositive(v) && num(v) <= 5, 'a positive multiplier no greater than 5')
      || check(['labor_per_station', 'labor_material_per_station', 'misc_per_station'], within(0, 50), 'a $/station amount between 0 and 50')
      // Positive: a zero cartridge cost removes cartridge COGS from every
      // margin report AND disables the catalog link (the sanity band anchors
      // on it). The reserve is a fraction of a visit's labor per year — a
      // deliberate 0 is fine, "25" typed for 0.25 is not (codex #4313 r4 P2).
      || check(['cartridge_cost', 'cartridgeCost'], (v) => isPositive(v) && num(v) <= 100, 'a positive $/cartridge cost no greater than 100')
      || check(['follow_up_visit_reserve', 'followUpVisitReserve'], (v) => Number.isFinite(num(v)) && num(v) >= 0 && num(v) <= 4, 'a number of extra visits per year between 0 and 4')
      || check(['min_stations', 'minStations'], (v) => Number.isInteger(num(v)) && num(v) >= 1 && num(v) <= 50, 'a whole number of stations between 1 and 50')
      || check(['cartridges_per_station', 'cartridgesPerStation'], (v) => Number.isInteger(num(v)) && num(v) >= 1 && num(v) <= 4, 'a whole number between 1 and 4')
      || check(['cartridge_replacement_rate', 'cartridgeReplacementRate'], (v) => Number.isFinite(num(v)) && num(v) >= 0 && num(v) <= 1, 'a fraction between 0 and 1')
      || check(['link_station_costs_to_catalog', 'linkStationCostsToCatalog'], (v) => typeof v === 'boolean', 'a boolean');
    if (failed) return failed;
  } else if (configKey === 'termite_annual_plan') {
    // Ruling A-1 (owner 2026-09-11): P1 — setup per station + bracketed
    // annual fee. Whole dollars (doorstep figures), bounded against typos.
    // Every knob below is OPTIONAL, so a non-object payload (`[]`, a string,
    // null) would skip all of them and save "successfully" — the row then
    // holds a shape the DB bridge ignores (silently pricing off the in-code
    // defaults) and the Pricing Logic panel can no longer edit the leaves.
    // Same plain-object precondition waveguard_tiers uses (codex #4424 P2).
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return fail('termite_annual_plan must be an object of plan knobs (setup_per_station, annual_base, annual_step, bracket_stations, bracket_floor)');
    }
    // Direct PUTs normalize aliases first. Proposal leaf writes do not, so
    // reject noncanonical keys instead of approving a value the bridge ignores.
    if (['setupPerStation', 'annualBase', 'annualStep', 'bracketStations', 'bracketFloor']
      .some((key) => Object.hasOwn(data, key))) {
      return fail('termite_annual_plan requires canonical snake_case pricing keys');
    }
    // The bands live with the engine (TERMITE.annualPlanBounds) — the same
    // ones the replay resolver accepts a stamp against — so they cannot drift.
    const bounds = TERMITE.annualPlanBounds;
    const withinBand = (b) => (v) => Number.isFinite(num(v)) && num(v) >= b.min && num(v) <= b.max
      && (!b.integer || Math.abs(num(v) - Math.round(num(v))) < 1e-9);
    const checkPlan = (keys, b) => {
      for (const key of keys) {
        if (!Object.hasOwn(data, key)) continue;
        if (!withinBand(b)(data[key])) return fail(`termite_annual_plan.${key} must be ${b.label}`);
      }
      return null;
    };
    const failedPlan = checkPlan(['setup_per_station', 'setupPerStation'], bounds.setupPerStation)
      || checkPlan(['annual_base', 'annualBase'], bounds.annualBase)
      || checkPlan(['annual_step', 'annualStep'], bounds.annualStep)
      || checkPlan(['bracket_stations', 'bracketStations'], bounds.bracketStations)
      || checkPlan(['bracket_floor', 'bracketFloor'], bounds.bracketFloor);
    if (failedPlan) return failedPlan;
  } else if (configKey === 'termite_bond') {
    // Warranty-bond quarterly rates by term (owner 2026-07-20). Strictly
    // positive dollars — the db-bridge sync coerces and overwrites runtime
    // constants, so a negative/NaN here would price negative warranties on
    // every subsequent quote (codex #2915 r2). All three terms required so
    // an admin edit can't silently orphan a term the estimator still offers.
    for (const term of ['term_1yr', 'term_5yr', 'term_10yr']) {
      if (!isPositive(data?.[term])) return fail(`termite_bond.${term} must be a positive $/quarter amount`);
    }
  } else if (configKey === 'termite_monitoring') {
    // Station-check brackets (owner 2026-07-28): monthly = base + step ×
    // bracket-index. The legacy flat shape ({ basic, premier }) priced a
    // retired model and the runtime sync ignores it — reject it here so an
    // admin edit can't silently save keys that change nothing.
    if (data?.pricing_model !== 'station_brackets') {
      return fail("termite_monitoring.pricing_model must be 'station_brackets' (the flat basic/premier tiers are retired)");
    }
    // WHOLE dollars only (codex P2 on #3017): the engine's annual is
    // whole-dollar by design (Math.round at the line level), so a cent
    // value like 19.55 would price $234.60 -> $235 and derive a per-app
    // that disagrees with monthly x 3 across server/client/persisted
    // payloads. Integers keep monthly x 12 and monthly x 3 exact end to end.
    if (!isPositive(data?.base_monthly) || !Number.isInteger(num(data?.base_monthly))) {
      return fail('termite_monitoring.base_monthly must be a positive WHOLE-dollar $/mo amount (cents cannot survive the whole-dollar annualization)');
    }
    if (!isNonNegative(data?.step_monthly) || !Number.isInteger(num(data?.step_monthly))) {
      return fail('termite_monitoring.step_monthly must be a non-negative WHOLE-dollar $/mo amount');
    }
    const bracket = num(data?.bracket_stations);
    if (!Number.isInteger(bracket) || bracket < 1 || bracket > 50) {
      return fail('termite_monitoring.bracket_stations must be a whole number of stations between 1 and 50');
    }
  } else if (configKey === 'termite_rental') {
    // Station rental amortization horizon (owner 2026-07-26). The uplift is
    // install price / recovery_quarters, so a zero here divides by nothing
    // and a negative would pay the customer to rent. Whole quarters only —
    // the db-bridge rounds, and accepting a fraction here would just make the
    // stored value disagree with the one that actually prices.
    // Upper bound matters as much as the lower one (codex P1): the uplift is
    // round(install price / quarters), so a large-but-"valid" horizon rounds
    // it to zero — the customer would get the stations free AND pay nothing
    // back. 120 quarters is 30 years, already far past any real agreement,
    // and keeps the uplift positive for every install price we quote. The
    // engine ALSO fails closed if an uplift ever comes out unpriceable.
    const quarters = num(data?.recovery_quarters);
    if (!Number.isInteger(quarters) || quarters < 1 || quarters > 120) {
      return fail('termite_rental.recovery_quarters must be a whole number of quarters between 1 and 120');
    }
  } else if (configKey === 'ts_material_rates') {
    // A JSON null / array payload would wipe the DB-authoritative material
    // rates row (the loop below optional-chains straight past it), leaving
    // every T&S quote on in-code defaults with no audit of what was lost.
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return fail('ts_material_rates must be an object of material-model values');
    }
    // v4.7 knobs (density factors / routine palm reserve / callback
    // reserve). Strict finite numbers with the same bounds db-bridge
    // enforces at sync — without this branch an admin PUT could persist
    // booleans or numeric strings that Number() would coerce live (true
    // becomes a $1 callback reserve). The pre-existing material-model keys
    // (fixed/per_tree/per_sqft/light_factor/enhanced_factor) are validated
    // when present too; all keys optional — db-bridge rebases absent v4.7
    // knobs to their neutral in-code defaults.
    // exclusiveMin marks keys db-bridge applies only when > 0: accepting a
    // stored 0 for those would audit success while live quotes keep the
    // prior value — DB/UI saying one thing, pricing another. The v4.7 knobs
    // accept 0 legitimately (the bridge rebases + applies >= 0).
    const checks = [
      ['fixed', 0, 500, true], ['per_tree', 0, 100, true], ['per_sqft', 0, 5, true],
      ['light_factor', 0.1, 1], ['enhanced_factor', 1, 3],
      ['density_light', 0.5, 2], ['density_moderate', 0.5, 2], ['density_heavy', 0.5, 2],
      ['palm_per_palm_annual', 0, 200], ['palm_minutes_per_visit', 0, 10], ['palm_large_factor', 1, 5],
      ['callback_reserve_per_visit', 0, 50], ['fallback_bed_sqft', 100, 20000],
    ];
    for (const [key, min, max, exclusiveMin] of checks) {
      if (data?.[key] === undefined) continue;
      const val = num(data[key]);
      if (!Number.isFinite(val) || val < min || val > max || (exclusiveMin && val <= min)) {
        return fail(exclusiveMin
          ? `ts_material_rates.${key} must be a number greater than ${min} and at most ${max} (the runtime sync ignores zero values)`
          : `ts_material_rates.${key} must be a number between ${min} and ${max}`);
      }
    }
  } else if (configKey === 'lawn_pricing_v2' && data?.bermudaSuppression !== undefined) {
    // DB-editable per-application adder knobs for the bermuda-suppression
    // add-on. Strict numbers only (no numeric strings), both keys required,
    // whole cents, bounded — an admin typo must not massively overprice a
    // lawn ladder, and a would-be-zero adder is rejected because the engine
    // fails a SELECTED add-on closed rather than pricing $0. The knobs only
    // TUNE the price; disabling the add-on is GATE_BERMUDA_SUPPRESSION
    // (key removal is neither possible through this API's drop guard nor
    // effective — db-bridge rebases absent knobs to the in-code defaults).
    const bs = data.bermudaSuppression;
    if (!bs || typeof bs !== 'object' || Array.isArray(bs)) {
      return fail('lawn_pricing_v2.bermudaSuppression must be an object with perAppBase and perAppPer1000Sqft');
    }
    const base = num(bs.perAppBase);
    const per1000 = num(bs.perAppPer1000Sqft);
    if (!Number.isFinite(base) || base < 0 || base > 200) {
      return fail('lawn_pricing_v2.bermudaSuppression.perAppBase must be a dollar amount between 0 and 200');
    }
    if (!Number.isFinite(per1000) || per1000 < 0 || per1000 > 50) {
      return fail('lawn_pricing_v2.bermudaSuppression.perAppPer1000Sqft must be a dollar amount between 0 and 50 (per 1,000 sqft per application)');
    }
    if (Math.abs(base * 100 - Math.round(base * 100)) > 1e-6) {
      return fail('lawn_pricing_v2.bermudaSuppression.perAppBase must not have sub-cent precision');
    }
    if (Math.abs(per1000 * 100 - Math.round(per1000 * 100)) > 1e-6) {
      return fail('lawn_pricing_v2.bermudaSuppression.perAppPer1000Sqft must not have sub-cent precision');
    }
    if (!(base + per1000 > 0)) {
      return fail('lawn_pricing_v2.bermudaSuppression must produce a positive adder — these knobs only tune the price; to disable the add-on, turn off GATE_BERMUDA_SUPPRESSION');
    }
    // The optional spray-cost block (margin reporting for GATE_LAWN_BERMUDA_REMOVAL): every
    // key a positive number, and no unknown key, so a typo never reads as a silent default.
    // Nested drop protection, as for pest_base.initial_roach: PUT replaces the whole blob and the
    // top-level drop check cannot see inside bermudaSuppression, so a payload that omits a stored
    // cost block would silently delete tuned spray costs (db-bridge then prices margins from the
    // code defaults). A row that never carried the block may still be saved without it.
    const storedCost = parseConfigData(oldConfig?.data)?.bermudaSuppression?.cost;
    if (bs.cost === undefined && storedCost && typeof storedCost === 'object') {
      return fail('lawn_pricing_v2.bermudaSuppression drops the stored cost block: include bermudaSuppression.cost with every stored key');
    }
    if (bs.cost !== undefined) {
      const cost = bs.cost;
      const costKeys = ['recognitionPer1000', 'fusiladePer1000', 'surfactantPer1000', 'mixMinutes', 'minutesPer1000'];
      if (!cost || typeof cost !== 'object' || Array.isArray(cost)) {
        return fail(`lawn_pricing_v2.bermudaSuppression.cost must be an object with ${costKeys.join(', ')}`);
      }
      for (const key of Object.keys(cost)) {
        if (!costKeys.includes(key)) return fail(`lawn_pricing_v2.bermudaSuppression.cost.${key} is not a known cost key`);
      }
      for (const key of costKeys) {
        const value = num(cost[key]);
        if (!Number.isFinite(value) || !(value > 0) || value > 1000) {
          return fail(`lawn_pricing_v2.bermudaSuppression.cost.${key} must be a positive number up to 1000`);
        }
      }
    }
  } else if (configKey === 'pest_base') {
    // Validate every field the sync consumes — not just base. A row like
    // { base: 117, floor: -1 } would otherwise persist, then
    // assertValidPestPricingConfig would fail during the sync, restore the
    // defaults, and this route would still have returned success. (Building
    // a prospective constants snapshot to reuse the engine's own validator
    // needs db-bridge's private appliers — deliberately not reached into
    // from here; these checks mirror exactly what the sync reads.)
    if (!isPositive(data?.base)) return fail('pest_base.base must be a positive dollar amount');
    if (data?.floor !== undefined && !isPositive(data.floor)) {
      return fail('pest_base.floor must be a positive dollar amount (the runtime sync ignores zero values)');
    }
    if (data?.enforce_floor_post_discount !== undefined && typeof data.enforce_floor_post_discount !== 'boolean') {
      return fail('pest_base.enforce_floor_post_discount must be a boolean');
    }
    if (data?.initial_roach !== undefined) {
      const ir = data.initial_roach;
      if (!ir || typeof ir !== 'object' || Array.isArray(ir)) {
        return fail('pest_base.initial_roach must be an object of species bracket arrays');
      }
      for (const species of ['regular', 'german', 'regular_standalone']) {
        if (ir[species] === undefined) continue;
        if (!Array.isArray(ir[species]) || !ir[species].length) {
          return fail(`pest_base.initial_roach.${species} must be a non-empty bracket array`);
        }
        // Mirror db-bridge's validateSortedBrackets invariants: ascending
        // sqft, null/'Infinity' allowed ONLY as the terminal bound, and a
        // terminal Infinity REQUIRED. The sync's assertValidPestPricingConfig
        // rejects anything else AFTER this row has persisted — the sync then
        // restores defaults on every future run while this route returned
        // 200, leaving DB/UI permanently disagreeing with runtime pricing.
        const rows = ir[species];
        let previous = -Infinity;
        for (let i = 0; i < rows.length; i += 1) {
          const bracket = rows[i];
          const rawBound = bracket?.sqft;
          const isTerminalToken = rawBound === null || rawBound === 'Infinity';
          if (isTerminalToken && i !== rows.length - 1) {
            return fail(`pest_base.initial_roach.${species}: null/'Infinity' sqft is allowed only on the final bracket`);
          }
          const bound = isTerminalToken ? Infinity : strictPricingNumber(rawBound);
          if (!isTerminalToken && (!Number.isFinite(bound) || bound < 0)) {
            return fail(`pest_base.initial_roach.${species}: sqft must be a non-negative number, or null/'Infinity' on the final bracket`);
          }
          if (bound < previous) {
            return fail(`pest_base.initial_roach.${species}: brackets must be sorted ascending by sqft`);
          }
          previous = bound;
          if (!isPositive(bracket?.price)) return fail(`pest_base.initial_roach.${species}: price must be a positive number`);
        }
        const terminal = rows[rows.length - 1]?.sqft;
        if (!(terminal === null || terminal === 'Infinity')) {
          return fail(`pest_base.initial_roach.${species}: the final bracket's sqft must be null or 'Infinity'`);
        }
      }
      if (ir.display !== undefined) {
        if (!ir.display || typeof ir.display !== 'object' || Array.isArray(ir.display)) {
          return fail('pest_base.initial_roach.display must be an object keyed by species');
        }
        for (const species of ['regular', 'german', 'regular_standalone']) {
          const d = ir.display[species];
          if (d === undefined) continue;
          if (!d || typeof d !== 'object' || Array.isArray(d)) {
            return fail(`pest_base.initial_roach.display.${species} must be an object with name + treatments`);
          }
          if (typeof d.name !== 'string' || !d.name.trim()) {
            return fail(`pest_base.initial_roach.display.${species}.name must be a non-empty string`);
          }
          if (d.name.trim().length > 60) {
            return fail(`pest_base.initial_roach.display.${species}.name must be 60 characters or fewer`);
          }
          const treatments = strictPricingNumber(d.treatments);
          if (!Number.isFinite(treatments) || treatments < 1 || !Number.isInteger(treatments)) {
            return fail(`pest_base.initial_roach.display.${species}.treatments must be a whole number of visits (1 or more)`);
          }
        }
      }
      // Nested drop protection: the payload must keep every species array
      // the stored row already carries — the shallow top-level drop check
      // below can't see inside initial_roach, and PUT replaces the whole
      // blob, so an omitted species would silently delete tuned brackets.
      const oldRoach = parseConfigData(oldConfig?.data)?.initial_roach;
      if (oldRoach && typeof oldRoach === 'object' && !Array.isArray(oldRoach)) {
        const missingSpecies = Object.keys(oldRoach).filter((species) => ir[species] === undefined);
        if (missingSpecies.length) {
          return fail(`pest_base.initial_roach drops stored species ${missingSpecies.join(', ')} — include every stored species array`);
        }
      }
    }
  } else if (oldConfig?.category === 'lawn' && Array.isArray(parseConfigData(oldConfig.data))) {
    // Lawn grids: rows of [sqft, ...tier prices]; every price must be a
    // positive number and every sqft breakpoint non-negative.
    if (!Array.isArray(data) || !data.length) return fail(`${configKey} must be a non-empty bracket array`);
    for (const row of data) {
      if (!Array.isArray(row) || row.length < 2) return fail(`${configKey}: each bracket row must be [sqft, ...prices]`);
      if (!isNonNegative(row[0])) return fail(`${configKey}: sqft breakpoint must be a non-negative number`);
      for (const price of row.slice(1)) {
        if (!isPositive(price)) return fail(`${configKey}: every bracket price must be a positive number (got ${JSON.stringify(price)})`);
      }
    }
    return { ok: true };
  }

  // Structural backstop for every key: the stored jsonb's shape survives.
  const oldData = parseConfigData(oldConfig?.data);
  if (oldData !== null && oldData !== undefined && data !== null && data !== undefined) {
    const shape = (v) => (Array.isArray(v) ? 'array' : typeof v);
    if (shape(oldData) !== shape(data)) {
      return fail(`data shape mismatch for ${configKey}: existing config is ${shape(oldData)}, got ${shape(data)}`);
    }
  }
  // Whole-object PUT replaces the stored blob, so a payload MISSING keys the
  // stored row carries would silently DELETE tuned pricing (pest_base
  // without initial_roach, an empty waveguard_tiers object). Compare against
  // the NORMALIZED old blob so retired keys never false-positive. New keys
  // are fine; drops are not — the raw-JSON admin editor is exactly the path
  // this protects.
  if (data && typeof data === 'object' && !Array.isArray(data)
    && oldData && typeof oldData === 'object' && !Array.isArray(oldData)) {
    const oldNorm = normalizeIncomingConfigData(configKey, oldData) || {};
    const missing = Object.keys(oldNorm).filter((key) => !(key in data));
    if (missing.length) {
      return fail(`payload drops existing key(s) ${missing.join(', ')} for ${configKey} — PUT replaces the whole config, include every stored field`);
    }
  }
  return { ok: true };
}

async function ensureTable() {
  if (!(await db.schema.hasTable('pricing_config'))) {
    await db.schema.createTable('pricing_config', t => {
      t.uuid('id').primary().defaultTo(db.raw('gen_random_uuid()'));
      t.string('config_key', 80).unique().notNullable();
      t.string('name', 200).notNullable();
      t.string('category', 30).notNullable();
      t.jsonb('data').notNullable();
      t.text('description');
      t.integer('sort_order').defaultTo(100);
      t.timestamps(true, true);
    });
    const configs = [
      { config_key: 'pest_base', name: 'Pest Control Base Price', category: 'pest', sort_order: 1, data: JSON.stringify({ base: 112, floor: 89 }) },
      { config_key: 'pest_footprint', name: 'Pest Footprint Modifiers', category: 'pest', sort_order: 2, data: JSON.stringify({ breakpoints: [{sqft:800,adj:-15},{sqft:1200,adj:-10},{sqft:1500,adj:-5},{sqft:1750,adj:-5},{sqft:2000,adj:0},{sqft:2500,adj:3},{sqft:3000,adj:6},{sqft:4000,adj:10},{sqft:5500,adj:16}] }) },
      { config_key: 'pest_features', name: 'Pest Feature Modifiers', category: 'pest', sort_order: 3, data: JSON.stringify({ indoor:15,pool_cage:8,pool_cage_small:5,pool_cage_medium:8,pool_cage_large:12,pool_cage_oversized:18,pool_no_cage:0,shrubs_heavy:6,shrubs_moderate:0,shrubs_light:-5,landscape_simple:-5,landscape_moderate:0,landscape_complex:3,near_water:3 }) },
      { config_key: 'pest_property_type', name: 'Pest Property Type', category: 'pest', sort_order: 4, data: JSON.stringify({ single_family:0,townhome_end:-8,townhome_interior:-12,duplex:-10,condo_ground:-18,condo_upper:-22 }) },
      // Display only (pestVisitCostModel prices the visit). As on main, direct_service_cost is the two concentrates plus on-site labor
      // (4.87 + 0.97 + 11.67), and fully_allocated_cost adds the surfactant and the drive labor (+ 0.50 + 11.67). The bifenthrin line
      // moved from Talak (1.30) to Crosscheck Plus (0.97), and both totals moved by the same 0.33 (migration 20261119020000).
      { config_key: 'pest_service_costs', name: 'Pest Service Cost Breakdown', category: 'pest', sort_order: 5, data: JSON.stringify({ chemicals:{ taurus_sc:{ bottle_price:86.63, bottle_oz:78, oz_per_service:4, cost_per_service:4.44 }, crosscheck_plus:{ bottle_price:30.90, bottle_oz:128, oz_per_service:4, cost_per_service:0.97 }, surfactant:{ cost:0.50 }}, labor:{ spray_minutes:10, sweep_minutes:10, total_on_site_minutes:20, rate_per_hour:35, on_site_labor_cost:11.67, drive_minutes:20, drive_labor_cost:11.67 }, direct_service_cost:17.08, fully_allocated_cost:29.25 }), description: 'Per-service cost breakdown including drive time' },
      { config_key: 'waveguard_tiers', name: 'WaveGuard Bundle Discounts', category: 'waveguard', sort_order: 10, data: JSON.stringify({ bronze:{min_services:1,discount:0},silver:{min_services:2,discount:0.10},gold:{min_services:3,discount:0.15},platinum:{min_services:4,discount:0.20} }) },
      { config_key: 'waveguard_membership', name: 'WaveGuard Membership Fee', category: 'waveguard', sort_order: 11, data: JSON.stringify({ fee:99, waived_with_prepay:true }) },
      { config_key: 'lawn_st_augustine', name: 'St. Augustine', category: 'lawn', sort_order: 20, data: JSON.stringify([[0,35,45,55,65],[3000,35,45,55,65],[3500,35,45,55,68],[4000,35,45,55,73],[5000,35,45,59,84],[6000,35,46,66,96],[7000,38,50,73,107],[8000,41,55,80,118],[10000,47,64,94,140],[12000,54,73,109,162],[15000,63,86,130,195],[20000,80,108,165,250]]) },

      // Global constants
      { config_key: 'global_labor_rate', name: 'Loaded Labor Rate', category: 'global', sort_order: 1, data: JSON.stringify({ value: 35, unit: '$/hr', description: 'Wages + benefits + WC + vehicle + insurance' }) },
      { config_key: 'global_drive_time', name: 'Average Drive Time', category: 'global', sort_order: 2, data: JSON.stringify({ value: 20, unit: 'min', description: 'Average drive time per visit' }) },
      { config_key: 'global_admin_annual', name: 'Admin Cost Allocation', category: 'global', sort_order: 3, data: JSON.stringify({ value: 51, unit: '$/service/yr', description: 'Annual admin overhead per service line' }) },
      { config_key: 'global_margin_floor', name: 'Margin Floor', category: 'global', sort_order: 4, data: JSON.stringify({ value: 0.35, unit: 'ratio', description: 'Minimum acceptable contribution margin' }) },
      { config_key: 'global_margin_target_ts', name: 'T&S Margin Target', category: 'global', sort_order: 5, data: JSON.stringify({ value: 0.40, unit: 'ratio', semantics: 'margin_admin_inclusive', description: 'Tree & Shrub target margin, admin-inclusive: price = (direct cost + admin) / (1 - target). The semantics field is required — db-bridge ignores rows without it (guards against stale pre-v4.6 ratio rows).' }) },
      { config_key: 'global_conditional_ceiling', name: 'Conditional Material Ceiling', category: 'global', sort_order: 6, data: JSON.stringify({ value: 60, unit: '$/property/yr', description: 'Max conditional material spend before reprice flag' }) },

      // Tree & Shrub
      // note text kept in sync with migration 20260924020020's NEW_NOTE — a
      // fresh install must seed the CURRENT ladder description, not the
      // pre-2026-09-24 "Light is a downsell / Enhanced retired" text an
      // existing production row needed that read-modify-write migration to
      // correct (ensureTable's onConflict('config_key').ignore() never
      // updates an existing row's note).
      { config_key: 'ts_material_rates', name: 'T&S Material Model (annual)', category: 'tree_shrub', sort_order: 1, data: JSON.stringify({ fixed: 15, per_tree: 4, per_sqft: 0.055, light_factor: 0.75, note: 'v4.6 protocol-derived annual material model: fixed foliar/micros load + 8-2-12 per tree/palm + Snapshot/13-0-13/spray per bed sqft. Light 4x runs light_factor of the spend. 6-visit Standard is the mandated default. Light 4x is RETIRED for new sales (owner directive 2026-09-24) — grandfathered/legacy pricing only, never offered or auto-recommended. Enhanced 9x is a live, customer-selectable upsell (owner directive 2026-07-23), never auto-recommended. Premium 12x stays retired.' }) },
      { config_key: 'ts_monthly_floors', name: 'T&S Monthly Floor Prices', category: 'tree_shrub', sort_order: 2, data: JSON.stringify({ light: 22, standard: 35, note: 'Backstops, not expected prices — the v4.6 formula prices nearly all real properties above these. Keep light <= 2/3 of standard so a floored Light never exceeds Standard per month.' }) },

      // Palm
      { config_key: 'palm_pricing', name: 'Palm Injection Protocol Pricing', category: 'palm', sort_order: 1, data: JSON.stringify({ nutrition: 35, insecticide_small: 45, insecticide_medium: 55, insecticide_large: 75, fungal_floor: 50, lethal_bronzing_floor: 125, tree_age_floor: 65, min_per_visit: 75, v2_min_per_visit_standalone: 150, v2_min_per_visit_stacked: 95, lab_test_pool_fee: 100, lab_test_per_palm_fee: 60, nutrition_default_apps_per_year: 1, nutrition_allowed_apps_per_year: [1, 2], flat_credit_per_palm: 10, flat_credit_min_tier: 'gold', tier_qualifier: false, exclude_from_pct_discount: true }) },

      // Mosquito
      { config_key: 'mosquito_lot_sizes', name: 'Mosquito Treatable Area Categories', category: 'mosquito', sort_order: 1, data: JSON.stringify({ SMALL: { max_sqft: 7999 }, QUARTER: { max_sqft: 11999 }, THIRD: { max_sqft: 17999 }, HALF: { max_sqft: 34999 }, ACRE: { max_sqft: 999999 } }) },
      { config_key: 'mosquito_base_prices', name: 'Mosquito Program Per-Visit Pricing', category: 'mosquito', sort_order: 2, data: JSON.stringify({ SMALL: { seasonal9: 77, monthly12: 69 }, QUARTER: { seasonal9: 80, monthly12: 72 }, THIRD: { seasonal9: 83, monthly12: 77 }, HALF: { seasonal9: 90, monthly12: 81 }, ACRE: { seasonal9: 102, monthly12: 90 } }) },
      { config_key: 'mosquito_visits', name: 'Mosquito Program Visits', category: 'mosquito', sort_order: 3, data: JSON.stringify({ seasonal9: 9, monthly12: 12 }) },
      { config_key: 'mosquito_pressure', name: 'Mosquito Pressure Factors', category: 'mosquito', sort_order: 4, data: JSON.stringify({ trees_heavy: 0.15, trees_moderate: 0.05, complexity_complex: 0.10, complexity_moderate: 0.05, pool: 0.05, near_water: 0.10, irrigation: 0.08, lot_acre: 0.15, lot_half: 0.05, cap: 2.0 }) },
      { config_key: 'mosquito_misting_pricing', name: 'Mosquito Misting System Pricing', category: 'mosquito', sort_order: 10, data: JSON.stringify(require('../services/pricing-engine/mosquito-misting-config').defaultMosquitoMistingPricingData()) },

      // Termite
      { config_key: 'termite_install', name: 'Termite Install Multiplier', category: 'termite', sort_order: 1, data: JSON.stringify({ multiplier: 1.45, hexpro_bait: 8.69, advance_bait: 13.16, trelona_bait: 24.00, labor_per_station: 5.25, misc_per_station: 0.75, link_station_costs_to_catalog: true, cartridge_cost: 6.83, cartridges_per_station: 2, cartridge_replacement_rate: 0.33, follow_up_visit_reserve: 0.25 }) },
      { config_key: 'termite_monitoring', name: 'Termite Station-Check Brackets', category: 'termite', sort_order: 2, data: JSON.stringify({ pricing_model: 'station_brackets', base_monthly: 19, step_monthly: 5, bracket_stations: 5 }) },
      { config_key: 'termite_annual_plan', name: 'Termite Annual Protection Plan (P1)', category: 'termite', sort_order: 3, data: JSON.stringify({ setup_per_station: 30, annual_base: 249, annual_step: 50, bracket_stations: 5, bracket_floor: 10 }) },

      // Rodent — bait stations (recurring monthly)
      { config_key: 'rodent_bait_brackets', name: 'Rodent Bait Footprint Brackets (per quarterly visit)', category: 'rodent', sort_order: 1, data: JSON.stringify({ brackets: [ { max_sq_ft: 1750, stations: 4, per_visit: 79 }, { max_sq_ft: 2750, stations: 5, per_visit: 89 }, { max_sq_ft: 3750, stations: 6, per_visit: 99 }, { max_sq_ft: 4750, stations: 7, per_visit: 109 }, { max_sq_ft: 5750, stations: 8, per_visit: 119 }, { max_sq_ft: 6750, stations: 9, per_visit: 129 } ], extension: { per_sq_ft: 1000, stations_per_step: 1, per_visit_per_step: 10 }, visits_per_year: 4, note: 'Owner directive 2026-08-29: billed per application; ladder extends above 6,750 sf; same brackets for commercial' }) },
      { config_key: 'rodent_setup_fee', name: 'Rodent Bait Setup Fee (non-WaveGuard members)', category: 'rodent', sort_order: 2, data: JSON.stringify({ value: 99, note: 'Owner directive 2026-08-29: charged only when the customer has no other WaveGuard qualifying recurring service' }) },
      // Rodent — staged remediation (one-time)
      { config_key: 'rodent_inspection', name: 'Rodent Inspection Fee', category: 'rodent', sort_order: 5, data: JSON.stringify({ fee: 75, creditable_within_days: 14, waive_if_approved_total_over: 995 }) },
      // Only the controls priceRodentTrapping consumes (Standard-only, flat
      // $350 covering setup + 1 trap check — owner ruling 2026-09-26): the
      // callback rate and the footprint/lot/pressure adjustments are gone so
      // the Pricing Logic editor can't offer knobs that no longer move a
      // quote (codex #3521 r5). The $95 extra check is the catalog row
      // rodent_trap_check_additional, not a pricing_config key.
      { config_key: 'rodent_trapping', name: 'Rodent Trapping (Standard — flat $350, setup + 1 trap check)', category: 'rodent', sort_order: 6, data: JSON.stringify({ included_followups: 1, emergency_multiplier: 1.20, emergency_minimum_surcharge: 75 }) },
      { config_key: 'rodent_sanitation', name: 'Rodent Sanitation Tiers (bleach + wipe)', category: 'rodent', sort_order: 7, data: JSON.stringify({ light: { base: 395, floor: 395, included_sqft: 300, additional_per_sqft: 0.20, included_debris_cuft: 0, additional_debris_per_cuft: 12 }, standard: { base: 695, floor: 695, included_sqft: 750, additional_per_sqft: 0.30, included_debris_cuft: 10, additional_debris_per_cuft: 12 }, heavy: { base: 995, floor: 995, included_sqft: 750, additional_per_sqft: 0.55, included_debris_cuft: 25, additional_debris_per_cuft: 12, crawlspace_multiplier: 1.15, tight_access_multiplier: 1.25 } }) },
      { config_key: 'rodent_dead_animal_removal', name: 'Dead Rodent Removal & Odor Treatment (fixed tier prices)', category: 'rodent', sort_order: 11, data: JSON.stringify(require('../services/pricing-engine/dead-animal-removal-config').defaultDeadAnimalRemovalData()) },
      { config_key: 'rodent_bundles', name: 'Rodent Bundle Discounts', category: 'rodent', sort_order: 8, data: JSON.stringify({ trap_exclusion: { discount: 0.07, floor: 895 }, trap_sanitation: { discount: 0.05, floor: 895 }, full_remediation: { discount: 0.10, floors: { light: 1195, standard: 1495, heavy: 1995 } } }) },
      { config_key: 'rodent_guarantee', name: 'Rodent Annual Guarantee Tiers', category: 'rodent', sort_order: 9, data: JSON.stringify({ standard: 199, complex: 249, estate: 299, eligibility_requires: ['trappingCompleted','exclusionCompleted','noActivityAfterFinalTrapCheck'] }) },
      { config_key: 'rodent_waveguard', name: 'Rodent WaveGuard Rules', category: 'rodent', sort_order: 10, data: JSON.stringify({ tier_qualifier: true, exclude_from_pct_discount: false, setup_credit: 0, note: 'Owner directive 2026-08-29: rodent bait is a full WaveGuard member — counts toward the tier and receives the tier discount.' }) },

      // One-time
      { config_key: 'area_addon_pricing', name: 'Area Add-On Treatment Pricing', category: 'one_time', sort_order: 40, data: JSON.stringify(require('../services/pricing-engine/area-addon-config').defaultAreaAddOnPricingData()) },
      { config_key: 'onetime_urgency', name: 'Urgency Multipliers', category: 'one_time', sort_order: 1, data: JSON.stringify({ routine: 1.0, soon: 1.25, soon_after_hours: 1.50, urgent: 1.50, urgent_after_hours: 2.0 }) },
      { config_key: 'onetime_recurring_discount', name: 'Recurring Customer Discount', category: 'one_time', sort_order: 2, data: JSON.stringify({ discount: 0.15, note: '15% off one-time services for recurring customers' }) },
      { config_key: 'onetime_pest', name: 'One-Time Pest Pricing', category: 'one_time', sort_order: 3, data: JSON.stringify({ floor: 199, multiplier: 2.2 }) },
      { config_key: 'onetime_lawn', name: 'One-Time Lawn Treatment', category: 'one_time', sort_order: 4, data: JSON.stringify({ floor: 115, fungicide_floor: 115, recurringPerAppMultiplier: 2.20, treatment_multipliers: { fert: 1.00, fertilization: 1.00, weed: 1.12, pest: 1.30, fungicide: 1.38 } }) },
      { config_key: 'onetime_mosquito', name: 'One-Time Mosquito Treatment', category: 'one_time', sort_order: 5, data: JSON.stringify({ SMALL: 199, STANDARD: 212, LARGE: 230, XL: 255, ESTATE: 278, ACRE_CLASS: 309, OVER_ACRE: 309, overAcreIncrementSqFt: 10000, overAcreIncrementPrice: 26, floor: 199, stationAddOn: 75, dunkAddOn: 15 }) },
      { config_key: 'onetime_trenching', name: 'Trenching Rates', category: 'one_time', sort_order: 6, data: JSON.stringify({
        per_lf_dirt: 10,
        per_lf_concrete: 14,
        floor: 600,
        renewal: 325,
        default_product_key: 'taurus_sc',
        default_included_product_key: 'taurus_sc',
        default_application_rate: 'standard',
        default_trench_depth_ft: 1.0,
        finished_gallons_per_10_lf_per_ft_depth: 4,
        default_concrete_volume_pad_pct: 0.20,
        product_premium_multiplier: 1.45,
        products: {
          termidor_sc: { container_cost: 375.00, container_oz: 78, product_oz_per_finished_gallon_at_standard_rate: 0.8, product_oz_per_finished_gallon_at_high_rate: 1.6 },
          taurus_sc: { container_cost: 85.00, container_oz: 78, product_oz_per_finished_gallon_at_standard_rate: 0.8, product_oz_per_finished_gallon_at_high_rate: 1.6 },
          bifen_it: { container_cost: 30.90, container_oz: 128, product_oz_per_finished_gallon_at_standard_rate: 1.0, product_oz_per_finished_gallon_at_high_rate: 2.0 },
          talstar_p: { container_cost: 30.90, container_oz: 128, product_oz_per_finished_gallon_at_standard_rate: 1.0, product_oz_per_finished_gallon_at_high_rate: 2.0 },
        },
      }) },
      { config_key: 'onetime_boracare', name: 'Bora-Care Constants', category: 'one_time', sort_order: 7, data: JSON.stringify({ bc_gal: 91.98, bc_cov: 275, bc_equip: 17.50 }) },
      { config_key: 'onetime_preslab', name: 'Pre-Slab Termiticide Treatment', category: 'one_time', sort_order: 8, data: JSON.stringify({
        default_product_key: 'termidor_sc',
        ps_equip: 15,
        warranty_extended: 170,
        volume_discounts: { none: 1.00, '5plus': 0.90, '10plus': 0.85 },
        // Contextual price floors by job context + slab size — the floors the
        // pricing engine actually applies (lookupPreSlabMinimum). Stored as flat
        // top-level array keys (not a nested object) so the admin panel's inline
        // table editor persists edits. Terminal tier uses 'Infinity'.
        // Floors reflect the 15%-across-the-board pre-slab price cut (orig x0.85).
        minimums_standalone: [
          { maxSqFt: 250, floor: 191 },
          { maxSqFt: 750, floor: 276 },
          { maxSqFt: 1250, floor: 361 },
          { maxSqFt: 'Infinity', floor: 510 },
        ],
        minimums_builderBatch: [
          { maxSqFt: 250, floor: 128 },
          { maxSqFt: 750, floor: 213 },
          { maxSqFt: 1250, floor: 298 },
          { maxSqFt: 'Infinity', floor: 425 },
        ],
        minimums_sameTripAddOn: [
          { maxSqFt: 250, floor: 106 },
          { maxSqFt: 750, floor: 191 },
          { maxSqFt: 1250, floor: 276 },
          { maxSqFt: 'Infinity', floor: 425 },
        ],
        // margin_divisor 0.5294 = 0.45 / 0.85 (15% cut, margin ~47%).
        products: {
          termidor_sc: { container_cost: 174.72, container_oz: 78, product_oz_per_10_sqft: 0.8, margin_divisor: 0.5294 },
          taurus_sc: { container_cost: 95.00, container_oz: 78, product_oz_per_10_sqft: 0.8, margin_divisor: 0.5294 },
          bifen_it: { container_cost: 30.90, container_oz: 128, product_oz_per_10_sqft: 1.0, margin_divisor: 0.5294 },
          talstar_p: { container_cost: 30.90, container_oz: 128, product_oz_per_10_sqft: 1.0, margin_divisor: 0.5294 },
        },
      }) },
      { config_key: 'onetime_exclusion', name: 'Exclusion Point Pricing + Access Multipliers', category: 'one_time', sort_order: 9, data: JSON.stringify({ simple: 50, moderate: 95, advanced: 195, specialty_minimum: 275, inspection: 75, inspection_waived_with_service_optin: true, minimums_by_home_sqft: [{max_sqft:1500,minimum:395},{max_sqft:2500,minimum:595},{max_sqft:4000,minimum:895},{max_sqft:'Infinity',minimum:1295,custom_recommended:true}], story_multipliers: { one: 1.00, two: 1.15, three: 1.30 }, roof_multipliers: { shingle: 1.00, flat: 1.00, metal: 1.15, tile: 1.25, steep_or_fragile: 1.35 }, construction_multipliers: { block: 1.00, stucco: 1.05, frame: 1.10, mixed: 1.10 } }) },
      { config_key: 'onetime_flea', name: 'Flea Treatment', category: 'one_time', sort_order: 10, data: JSON.stringify({ initial: { base: 225, floor: 185 }, followUp: { base: 125, floor: 95 }, exterior: { enabled: true, maxSqFt: 20000, tiers: [{ min: 1, max: 2500, initial: 75, followUp: 50 }, { min: 2501, max: 5000, initial: 95, followUp: 60 }, { min: 5001, max: 7500, initial: 120, followUp: 75 }, { min: 7501, max: 10000, initial: 145, followUp: 95 }, { min: 10001, max: 15000, initial: 195, followUp: 130 }, { min: 15001, max: 20000, initial: 240, followUp: 155 }] } }) },
      { config_key: 'onetime_bed_bug', name: 'Bed Bug Specialty Pricing', category: 'one_time', sort_order: 11, data: JSON.stringify(BED_BUG), description: 'Complete bed bug specialty pricing protocol: chemical/IPM, heat, hybrid, risk modifiers, and heat protocol fields.' },

      // WaveGuard discount caps & ACH
      { config_key: 'waveguard_discount_caps', name: 'Service Discount Caps', category: 'waveguard', sort_order: 12, data: JSON.stringify({ lawn_care_enhanced: 0.15, lawn_care_premium: 0.15, rodent_bait: 0, palm_injection: 0, bed_bug_chemical: 0, bed_bug_heat: 0, bora_care: 0, pre_slab_termiticide: 0, pre_slab_termidor: 0, composite_cap: 0.25 }) },
      { config_key: 'ach_discount', name: 'ACH Payment Discount (retired)', category: 'waveguard', sort_order: 13, data: JSON.stringify({ percentage: 0, exempt_from_composite_cap: true, payment_method: 'us_bank_account', note: 'Retired — card surcharge now applied at checkout' }) },
    ];
    for (const c of configs) { await db('pricing_config').insert(c).onConflict('config_key').ignore(); }
  }
}

// Settings rows no pricer reads (owner 2026-11-26, "fix all seven"). The row stays in the table (no data is
// dropped), it is just not offered for editing: db-bridge has no mapping for onetime_german_roach, and the
// German roach price comes from the SPECIALTY.germanRoach tiers and the pest roach modifiers instead.
// The rodent trapping size, lot and pressure bands and ceiling are already gone from the seed list and from
// the row (migration 20260826000001), and the loader for them was removed with this change.
const DEAD_SETTINGS_KEYS = Object.freeze(['onetime_german_roach']);

// GET / — all pricing configs
router.get('/', async (req, res, next) => {
  try {
    await ensureTable();
    const { category } = req.query;
    let query = db('pricing_config').orderBy('category').orderBy('sort_order').whereNotIn('config_key', DEAD_SETTINGS_KEYS);
    if (category) query = query.where({ category });
    const configs = await query;
    res.json({ configs: configs.map(normalizePricingConfigRow) });
  } catch (err) { next(err); }
});

// --- Specific routes MUST come before /:key wildcard ---

// GET /lawn-brackets — all lawn_pricing_brackets grouped by grass_track
router.get('/lawn-brackets', async (req, res, next) => {
  try {
    const rows = await db('lawn_pricing_brackets').orderBy('grass_track').orderBy('sqft_bracket');
    const tracks = {};
    for (const r of rows) {
      if (!tracks[r.grass_track]) tracks[r.grass_track] = [];
      tracks[r.grass_track].push(r);
    }
    res.json({ tracks });
  } catch (err) {
    // Table may not exist yet
    res.json({ tracks: {} });
  }
});

// PUT /lawn-brackets/:track — update brackets for a track
router.put('/lawn-brackets/:track', requireAdmin, async (req, res, next) => {
  try {
    const { brackets, reason } = req.body; // array of { sqft_bracket, tier, monthly_price }
    // Validate the WHOLE batch before any write: a zero/negative/NaN/boolean
    // price, a malformed identifier, a duplicate cell, or a cell that does
    // not exist must reject the request outright rather than committing part
    // of the grid — these rows are billing-authoritative via db-bridge.
    if (!Array.isArray(brackets) || !brackets.length) {
      return res.status(400).json({ error: 'brackets must be a non-empty array' });
    }
    const seenCells = new Set();
    for (const b of brackets) {
      const price = strictPricingNumber(b?.monthly_price);
      if (!Number.isFinite(price) || price <= 0) {
        return res.status(400).json({
          error: `invalid monthly_price for bracket ${b?.sqft_bracket ?? '?'}:${b?.tier ?? '?'} — must be a positive number`,
        });
      }
      const sqft = strictPricingNumber(b?.sqft_bracket);
      if (!Number.isInteger(sqft) || sqft < 0) {
        return res.status(400).json({ error: `sqft_bracket must be a non-negative integer (got ${JSON.stringify(b?.sqft_bracket)})` });
      }
      if (typeof b?.tier !== 'string' || !b.tier.trim()) {
        return res.status(400).json({ error: 'tier must be a non-empty string' });
      }
      const cell = `${sqft}:${b.tier}`;
      if (seenCells.has(cell)) {
        return res.status(400).json({ error: `duplicate bracket cell ${cell}` });
      }
      seenCells.add(cell);
    }
    const existing = await db('lawn_pricing_brackets').where({ grass_track: req.params.track });
    const byCell = new Map(existing.map((r) => [`${r.sqft_bracket}:${r.tier}`, r]));
    // Every target cell must already exist — this route re-prices the grid,
    // it does not create cells, and a typo'd tier/breakpoint silently
    // updating zero rows would read as success.
    for (const b of brackets) {
      if (!byCell.has(`${strictPricingNumber(b.sqft_bracket)}:${b.tier}`)) {
        return res.status(400).json({ error: `unknown bracket cell ${b.sqft_bracket}:${b.tier} for track ${req.params.track}` });
      }
    }
    // One transaction: either the whole batch re-prices or none of it does.
    const changes = [];
    await db.transaction(async (trx) => {
      for (const b of brackets) {
        const prev = byCell.get(`${strictPricingNumber(b.sqft_bracket)}:${b.tier}`);
        const nextPrice = strictPricingNumber(b.monthly_price);
        if (prev && Number(prev.monthly_price) === nextPrice) continue; // no-op cell — skip write and audit
        const updated = await trx('lawn_pricing_brackets')
          .where({ grass_track: req.params.track, sqft_bracket: b.sqft_bracket, tier: b.tier })
          .update({ monthly_price: b.monthly_price, updated_at: new Date() });
        if (updated && prev) {
          changes.push({ sqft_bracket: b.sqft_bracket, tier: b.tier, old: Number(prev.monthly_price), new: nextPrice });
        }
      }
    });
    if (changes.length) {
      await insertPricingAudit({
        configKey: `lawn_brackets:${req.params.track}`,
        oldValue: changes.map((c) => ({ sqft_bracket: c.sqft_bracket, tier: c.tier, monthly_price: c.old })),
        newValue: changes.map((c) => ({ sqft_bracket: c.sqft_bracket, tier: c.tier, monthly_price: c.new })),
        changedBy: req.technician?.name,
        reason,
      });
    }
    try {
      const modular = require('../services/pricing-engine');
      if (modular.syncConstantsFromDB) await modular.syncConstantsFromDB();
    } catch { /* non-fatal */ }
    // Invalidate v1 db-bridge cache so admin edits flow to the lookup path
    // immediately. Prevents up-to-60s stale-quote windows on Virginia's hot path.
    try {
      const bridge = require('../services/pricing-engine/db-bridge');
      if (bridge.invalidatePricingConfigCache) bridge.invalidatePricingConfigCache();
    } catch { /* non-fatal */ }
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /discount-rules — all service_discount_rules
router.get('/discount-rules', async (req, res, next) => {
  try {
    const rules = await db('service_discount_rules').orderBy('service_key');
    res.json({ rules });
  } catch (err) {
    res.json({ rules: [] });
  }
});

// PUT /discount-rules/:serviceKey — update a service discount rule
router.put('/discount-rules/:serviceKey', requireAdmin, async (req, res, next) => {
  try {
    const updates = {};
    const allowed = ['tier_qualifier', 'max_discount_pct', 'flat_credit', 'flat_credit_min_tier', 'exclude_from_pct_discount', 'notes'];
    for (const k of allowed) {
      if (req.body[k] !== undefined) updates[k] = req.body[k];
    }
    // Range-validate BEFORE the write — these fields gate every discount the
    // engine applies. max_discount_pct is a RATIO (discount-engine compares
    // it against tier discounts like 0.20), not a 0–100 percent. Strict
    // numeric read: booleans/'' must not coerce (Number(true) === 1).
    if (updates.max_discount_pct !== undefined && updates.max_discount_pct !== null) {
      const pct = strictPricingNumber(updates.max_discount_pct);
      if (!Number.isFinite(pct) || pct < 0 || pct >= 1) {
        return res.status(400).json({ error: 'max_discount_pct must be a ratio in [0, 1) — 0.15 means 15%' });
      }
    }
    if (updates.flat_credit !== undefined && updates.flat_credit !== null) {
      const credit = strictPricingNumber(updates.flat_credit);
      if (!Number.isFinite(credit) || credit < 0) {
        return res.status(400).json({ error: 'flat_credit must be a non-negative dollar amount' });
      }
    }
    if (updates.exclude_from_pct_discount !== undefined && typeof updates.exclude_from_pct_discount !== 'boolean') {
      return res.status(400).json({ error: 'exclude_from_pct_discount must be a boolean' });
    }
    // Strict boolean, same as the exclusion flag (codex #3591 r27 P2): a
    // textual "false" would land on service_discount_rules (Postgres accepts
    // it) but skip the typed mirror into pricing_config.rodent_waveguard —
    // exactly the billing-vs-estimate policy split the mirror exists to
    // prevent.
    // null included (codex #3591 r28 P2): Postgres would store a NULL the
    // discount engine reads as non-qualifying while the typed mirror keeps
    // the previous pricing-config value.
    if (updates.tier_qualifier !== undefined && typeof updates.tier_qualifier !== 'boolean') {
      return res.status(400).json({ error: 'tier_qualifier must be a boolean' });
    }
    const existing = await db('service_discount_rules').where({ service_key: req.params.serviceKey }).first();
    updates.updated_at = new Date();
    // rodent_bait policy lives in TWO live stores (codex #3591 r3 P1):
    // service_discount_rules feeds invoice/schedule discount paths
    // (discount-engine applyTierDiscount) while the pricing engine reads
    // pricing_config.rodent_waveguard (db-bridge syncs the WAVEGUARD maps
    // from it). An edit here must mirror the shared flags into the
    // authoritative row, or operators split generated-estimate behavior
    // from billing behavior. Migration 20260829000040 aligned the rows;
    // this keeps them aligned on every subsequent edit — in ONE transaction
    // with the rules write (codex #3591 r9 P1, both directions), so a
    // mirror failure rolls the edit back instead of splitting policy.
    let mirroredWaveguard = null;
    await db.transaction(async (trx) => {
      const mirrorsWaveguard = req.params.serviceKey === 'rodent_bait'
        && (updates.tier_qualifier !== undefined || updates.exclude_from_pct_discount !== undefined);
      // Lock ORDER matches the generic pricing_config writer (pricing_config
      // row first, then service_discount_rules): two concurrent rodent
      // edits through the two cards otherwise take the same two rows in
      // opposite order and Postgres aborts one with a deadlock (codex #3591
      // r29 P2).
      const waveguardRow = mirrorsWaveguard
        ? await trx('pricing_config').where({ config_key: 'rodent_waveguard' }).forUpdate().first()
        : null;
      const ruleUpdated = await trx('service_discount_rules').where({ service_key: req.params.serviceKey }).update(updates);
      // UPSERT the missing side (codex #3591 r57 P1): a zero-row rule
      // update — or an absent rodent_waveguard config row — silently split
      // the two policy surfaces while the endpoint reported success.
      // The inserted row carries EVERY validated field of this edit (codex
      // #3591 r67 P1) — defaults only for the flags the request left out —
      // or a max_discount_pct / flat_credit / notes edit on an absent row
      // reports success while landing nothing.
      if (!ruleUpdated && req.params.serviceKey === 'rodent_bait') {
        await trx('service_discount_rules').insert({
          service_key: 'rodent_bait',
          tier_qualifier: true,
          exclude_from_pct_discount: false,
          ...updates,
        });
      }
      if (mirrorsWaveguard && !waveguardRow) {
        const seeded = {
          tier_qualifier: typeof updates.tier_qualifier === 'boolean' ? updates.tier_qualifier : true,
          exclude_from_pct_discount: typeof updates.exclude_from_pct_discount === 'boolean' ? updates.exclude_from_pct_discount : false,
        };
        await trx('pricing_config').insert({
          config_key: 'rodent_waveguard',
          name: 'Rodent Bait WaveGuard Policy',
          category: 'rodent',
          sort_order: 2,
          data: JSON.stringify(seeded),
        });
        await insertPricingAudit({
          configKey: 'rodent_waveguard',
          oldValue: null,
          newValue: seeded,
          changedBy: req.technician?.name,
          reason: 'Seeded by the discount-rules mirror (row was absent — policy surfaces must move together)',
          conn: trx,
        });
        mirroredWaveguard = seeded;
        return;
      }
      if (!mirrorsWaveguard || !waveguardRow) return;
      let waveguardData = {};
      try {
        waveguardData = typeof waveguardRow.data === 'string' ? JSON.parse(waveguardRow.data) : (waveguardRow.data || {});
      } catch { waveguardData = {}; }
      const nextData = { ...waveguardData };
      if (typeof updates.tier_qualifier === 'boolean') nextData.tier_qualifier = updates.tier_qualifier;
      if (typeof updates.exclude_from_pct_discount === 'boolean') nextData.exclude_from_pct_discount = updates.exclude_from_pct_discount;
      if (JSON.stringify(nextData) === JSON.stringify(waveguardData)) return;
      await trx('pricing_config')
        .where({ config_key: 'rodent_waveguard' })
        .update({ data: JSON.stringify(nextData), updated_at: new Date() });
      await insertPricingAudit({
        configKey: 'rodent_waveguard',
        oldValue: waveguardData,
        newValue: nextData,
        changedBy: req.technician?.name,
        reason: req.body.reason || 'Mirrored from Discount Rules edit (rodent_bait shared policy)',
        conn: trx,
      });
      mirroredWaveguard = nextData;
    });
    // The rules row just changed: bust discount-engine's serviceRulesCache
    // so invoice/schedule paths read the new policy now, not up to five
    // minutes later (codex #3591 r10 P1).
    try { require('../services/discount-engine').clearCache(); } catch { /* non-fatal */ }
    if (mirroredWaveguard) {
      // Same immediate-resync pattern the pricing_config PUT uses — the
      // mirrored flags must reach the engine now, not on the next cache
      // cycle.
      try {
        const modular = require('../services/pricing-engine');
        if (modular.syncConstantsFromDB) await modular.syncConstantsFromDB();
      } catch { /* non-fatal */ }
      try {
        const bridge = require('../services/pricing-engine/db-bridge');
        if (bridge.invalidatePricingConfigCache) bridge.invalidatePricingConfigCache();
      } catch { /* non-fatal */ }
    }
    if (existing) {
      const changedFields = Object.keys(updates).filter(
        (k) => k !== 'updated_at' && String(existing[k]) !== String(updates[k])
      );
      if (changedFields.length) {
        await insertPricingAudit({
          configKey: `discount_rules:${req.params.serviceKey}`,
          oldValue: Object.fromEntries(changedFields.map((k) => [k, existing[k]])),
          newValue: Object.fromEntries(changedFields.map((k) => [k, updates[k]])),
          changedBy: req.technician?.name,
          reason: req.body.reason,
        });
      }
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});

// GET /audit-log — recent pricing config audit entries
router.get('/audit-log', async (req, res, next) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const logs = await db('pricing_config_audit').orderBy('changed_at', 'desc').limit(limit);
    res.json({ logs });
  } catch (err) {
    res.json({ logs: [] });
  }
});

// GET /changelog — pricing_changelog entries (v4.3 Session 1)
router.get('/changelog', async (req, res, next) => {
  try {
    const { category } = req.query;
    const requested = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 500) : 100;
    let query = db('pricing_changelog').orderBy('changed_at', 'desc').limit(limit);
    if (category && category !== 'all') query = query.where({ category });
    const rows = await query;
    res.json({ entries: rows });
  } catch (err) {
    logger.error('[admin-pricing-config] changelog fetch failed', err);
    res.status(500).json({ error: 'Failed to load changelog', entries: [] });
  }
});

// GET /pest-calibration — compare shadow production minutes against completed job timers
router.get('/pest-calibration', async (req, res, next) => {
  try {
    const hasTable = await db.schema.hasTable('pest_production_calibration_records');
    if (!hasTable) {
      if (String(req.query.format || '').toLowerCase() === 'csv') {
        const { calibrationRowsToCsv } = require('../services/pest-production-calibration');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="pest-production-calibration-unavailable.csv"');
        return res.send(calibrationRowsToCsv([]));
      }
      return res.json({
        records: [],
        summary: { count: 0, avgDelta: 0, avgAbsDelta: 0, outlierCount: 0, byPoolCageSize: [], byLotBand: [], byConfidence: [], outliers: [] },
        sync: { synced: 0, skipped: 0, unavailable: true },
        sampleHealth: { jobsEvaluated: 0, materializedCount: 0, linkedEstimateCount: 0, fallbackMatchedCount: 0, missingEstimateLinkCount: 0, missingTimerCount: 0, missingDiagnosticsCount: 0, skippedCount: 0 },
      });
    }

    const {
      syncCalibrationRecords,
      listCalibrationRecords,
      summarizeCalibrationRecords,
      calibrationRowsToCsv,
    } = require('../services/pest-production-calibration');

    const requestedLimit = parseInt(req.query.limit, 10);
    const exportCsv = String(req.query.format || '').toLowerCase() === 'csv';
    const options = {
      startDate: req.query.startDate || null,
      endDate: req.query.endDate || null,
      limit: Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, exportCsv ? 10000 : 500)
        : (exportCsv ? 10000 : 100),
    };
    const sync = req.query.sync === 'false' ? { synced: 0, skipped: 0 } : await syncCalibrationRecords({ ...options, limit: 2000 });
    const records = await listCalibrationRecords({
      ...options,
      maxLimit: exportCsv ? 10000 : 500,
    });
    if (exportCsv) {
      const start = options.startDate || 'all';
      const end = options.endDate || 'all';
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="pest-production-calibration-${start}-to-${end}.csv"`);
      return res.send(calibrationRowsToCsv(records));
    }
    const summaryRecords = await listCalibrationRecords({
      startDate: options.startDate,
      endDate: options.endDate,
      limit: 10000,
      maxLimit: 10000,
    });
    res.json({ records, summary: summarizeCalibrationRecords(summaryRecords), sync, sampleHealth: sync.sampleHealth || null });
  } catch (err) { next(err); }
});

// POST /margin-check — calculate margins for a sample property across all services
router.post('/margin-check', async (req, res) => {
  try {
    const { lotSqFt = 10000, homeSqFt = 2000, lawnSqFt = 5000, bedArea = 1500, waveguardTier = 'gold' } = req.body;
    const dimensions = { lotSqFt, homeSqFt, lawnSqFt, bedArea };

    // Try to use the pricing engine
    let pricingEngine;
    try { pricingEngine = require('../services/pricing-engine'); } catch { /* not available */ }

    if (!pricingEngine?.generateEstimate) {
      return res.json({ error: 'Pricing engine not available', services: [] });
    }

    const GLOBAL = pricingEngine.constants?.GLOBAL || { DRIVE_TIME: 20 };
    const laborRate = await resolveMarginCheckLaborRate(pricingEngine);
    const driveMin = GLOBAL.DRIVE_TIME || 20;
    const driveCost = laborRate * driveMin / 60;
    // Fully-allocated COGS per POLICY.md's MARGIN_FLOOR definition: labor +
    // materials + drive + ADMIN_ANNUAL ($/service/yr). Omitting the admin
    // allocation overstated every margin this tool reported.
    const adminAnnual = Number.isFinite(Number(GLOBAL.ADMIN_ANNUAL)) ? Number(GLOBAL.ADMIN_ANNUAL) : 51;

    // The tier selector drives the BUNDLE SIZE: WaveGuard tiers are earned
    // by service count, so the requested tier prices that tier's LIVE
    // minServices worth of services and the engine derives the matching
    // discount. Previously the four-service request always landed platinum
    // and the operator's tier choice was silently ignored — gold margins
    // shown were really platinum (20%-discount) margins. Thresholds come
    // from the synced WAVEGUARD config (admins can retune min_services on
    // this very route), never a hardcoded 1/2/3/4.
    const SERVICE_ORDER = [
      ['pest', { frequency: 'quarterly' }],
      ['lawn', { track: 'st_augustine', tier: 'enhanced' }],
      // Standard is the documented T&S default/recommendation — while
      // Enhanced was retired this request silently fell back to Standard,
      // and the margin preview must keep sampling the default now that
      // 'enhanced' prices as the real 9x upsell (never auto-recommended).
      ['treeShrub', { tier: 'standard' }],
      ['mosquito', { tier: 'monthly' }],
    ];
    const liveTiers = pricingEngine.constants?.WAVEGUARD?.tiers || {};
    const requestedTier = liveTiers[String(waveguardTier || '').toLowerCase()] ? String(waveguardTier).toLowerCase() : 'gold';
    const minServices = Number(liveTiers[requestedTier]?.minServices);
    const bundleSize = Number.isInteger(minServices) && minServices >= 1
      ? Math.min(minServices, SERVICE_ORDER.length)
      : SERVICE_ORDER.length;
    const serviceRequest = Object.fromEntries(SERVICE_ORDER.slice(0, bundleSize));

    const estimate = pricingEngine.generateEstimate({
      homeSqFt, lotSqFt, lawnSqFt, bedArea,
      stories: 1,
      propertyType: 'single_family',
      features: {},
      zone: 'A',
      paymentMethod: 'card',
      services: serviceRequest,
    });

    const services = [];
    for (const item of estimate.lineItems) {
      if (!item.annual) continue;
      const ce = await getInventoryCostEstimate(item.service, dimensions);
      const laborPerVisit = laborRate * ce.laborMin / 60;
      const costPerVisit = laborPerVisit + ce.materialPerVisit + driveCost;
      const annualCost = costPerVisit * (item.visits || item.visitsPerYear || ce.visitsPerYear) + adminAnnual;
      const afterDiscount = item.annualAfterDiscount || item.annual;
      const margin = afterDiscount > 0 ? (afterDiscount - annualCost) / afterDiscount : 0;

      services.push({
        service: item.service,
        annual: item.annual,
        estimatedCost: Math.round(annualCost),
        costPerVisit: Math.round(costPerVisit * 100) / 100,
        materialPerVisit: ce.materialPerVisit,
        materialCostSource: ce.materialCostSource,
        materialCostWarnings: ce.materialCostWarnings,
        materialCostLines: ce.materialCostLines,
        afterDiscount: Math.round(afterDiscount),
        discount: item.discount?.effectiveDiscount || 0,
        margin: Math.round(margin * 1000) / 1000,
      });
    }

    // Label the margins by the tier the engine actually DERIVED for the
    // bundle it priced — discount-engine owns the canonical tier thresholds
    // (deliberately not re-implemented here), so if an admin retunes
    // min_services out of line with those thresholds the response reports
    // the real discount tier plus an explicit mismatch flag instead of
    // mislabeling the numbers as the requested tier.
    const appliedTier = String(estimate.waveGuard?.tier || '').toLowerCase() || null;
    res.json({
      services,
      property: estimate.property,
      waveGuard: estimate.waveGuard,
      waveguardTier: appliedTier || requestedTier,
      waveguardTierRequested: requestedTier,
      waveguardTierMismatch: appliedTier ? appliedTier !== requestedTier : false,
    });
  } catch (err) {
    res.json({ error: err.message, services: [] });
  }
});

// --- Wildcard routes below ---

// GET /:key — single config by key
// Pricing keys whose FEATURE is env-gated as well as DB-configured. The row
// existing does not mean the engine will honor it, so the response carries
// the gate state too — otherwise the estimator renders a control the server
// silently ignores, and the operator sends a quote that does not match what
// they picked (codex P1 on the station-rental PR).
const CONFIG_KEY_FEATURE_GATES = {
  termite_rental: 'GATE_TERMITE_STATION_RENTAL',
  termite_annual_plan: 'GATE_TERMITE_ANNUAL_PLAN',
  // New quotes only: the estimator reads featureAvailable from this row to offer the Dead Rodent Removal choice.
  rodent_dead_animal_removal: 'GATE_DEAD_ANIMAL_REMOVAL',
};

// Gated SUB-features that live inside a broader config row (the row itself
// stays available). Same read-at-request-time semantics as featureAvailable,
// so a gate flip needs no client redeploy.
const CONFIG_KEY_SUB_FEATURE_GATES = {
  lawn_pricing_v2: { bermudaSuppression: 'GATE_BERMUDA_SUPPRESSION' },
};

// One shared call-time parser (feature-gates.gateEnvValue) so availability
// and engine enforcement can never disagree on what counts as "on".
const { gateEnvValue: gateEnvOn, termiteAnnualPlanSelectionEnabled } = require('../config/feature-gates');

// Area add-on treatments (GATE_AREA_ADDONS, read at request time like the
// sub-feature gates above): the estimator learns from the SAME lawn_pricing_v2
// read that carries bermudaSuppression whether the add-ons are offered and
// which ones, so the screen never hardcodes the table. `items` is the pricer's
// own table (areaAddOnCatalog); `enabled` false means hide the whole section.
const TURF_PRICING_V2_AREA_ADDON_KEYS = new Set(['fire_ant_yard', 'web_sweep']);
function areaAddOnsAvailability() {
  const full = gateEnvOn('GATE_AREA_ADDONS');
  const turfV2 = require('../config/feature-gates').turfPricingV2Live?.() === true;
  const allItems = require('../services/pricing-engine/service-pricing').areaAddOnCatalog();
  return {
    enabled: full || turfV2,
    // The values of the ONE group-level options.areaAddOnVisit (the visit is
    // chosen once for all selected add-ons, never per add-on).
    visitContexts: ['standalone', 'sameTripAddOn'],
    items: full || !turfV2 ? allItems : allItems.filter((item) => TURF_PRICING_V2_AREA_ADDON_KEYS.has(item.key)),
  };
}

// Mosquito misting system (GATE_MOSQUITO_MISTING, read at request time like the gates above): the estimator learns from the SAME
// mosquito_misting_pricing read whether to offer the system, and which tiers / solutions / limits it has, so the screen never hardcodes
// a label or a bound. Labels and limits only: no price leaves this block (the quote response carries every price).
function mistingAvailability() {
  const { MOSQUITO_MISTING: M } = require('../services/pricing-engine/constants');
  return {
    enabled: require('../config/feature-gates').mosquitoMistingLive(),
    // GATE_MISTING_LAYOUT_DESIGNER (strict true, needs the misting gate): the key is absent unless on, so off is byte-identical.
    ...(require('../config/feature-gates').mosquitoMistingLive()
      && require('../config/feature-gates').mistingLayoutDesignerLive()
      ? { layoutDesigner: true } : {}),
    tiers: Object.entries(M.tiers).map(([key, tier]) => ({ key, label: tier.label })),
    solutions: Object.entries(M.refills).map(([key, refill]) => ({ key, label: refill.label })),
    limits: {
      minNozzles: M.minNozzles,
      maxNozzles: M.maxNozzles,
      maxRisers: M.maxRisers,
      maxRefillsPerYear: M.maxRefillsPerYear,
      defaultTier: M.defaultTier,
      defaultSolution: M.defaultSolution,
      defaultRefillsPerYear: M.defaultRefillsPerYear,
    },
  };
}

function configKeyFeatureAvailable(key) {
  if (key === 'termite_annual_plan') return termiteAnnualPlanSelectionEnabled();
  if (key === 'mosquito_misting_pricing') return require('../config/feature-gates').mosquitoMistingLive();
  const gate = CONFIG_KEY_FEATURE_GATES[key];
  if (!gate) return true;
  return gateEnvOn(gate);
}

function configKeySubFeaturesAvailable(key) {
  const subs = CONFIG_KEY_SUB_FEATURE_GATES[key];
  if (!subs) return undefined;
  const available = Object.fromEntries(Object.entries(subs).map(([name, gate]) => [name, gateEnvOn(gate)]));
  // Bahia is offered as a NEW lawn plan only while the v13 program (which has no bahia track) is off.
  if (key === 'lawn_pricing_v2') available.bahiaOffered = !require('../services/lawn-program').lawnV13NoBahiaProgram();
  return available;
}

// The station/cartridge cost the ENGINE is pricing with right now: the
// pricing_config row overlaid by the inventory catalog link (db-bridge
// syncTermiteStationCostsFromCatalog), which the row itself cannot show.
// Served with termite_install so the Admin V1 fallback estimator previews —
// and stamps — the same hardware cost the server will price (codex #4313
// r1 P1: the client literal never saw a catalog move). ALWAYS syncs first
// (codex r2 P1): inventory approvals do not invalidate the bridge's 60 s
// cache, and a CLIENT_FALLBACK save cannot be recomputed later, so the one
// read that stamps the quote must see the catalog as it is right now. One
// admin request per estimator load — the sync cost is fine here.
async function effectiveTermiteInstallBasis() {
  try {
    const bridge = require('../services/pricing-engine/db-bridge');
    // syncConstantsFromDB resolves false (never rejects) when the DB read
    // failed and the previous singleton values stand — that is NOT a fresh
    // basis, so serve nothing rather than a stale one the client would
    // stamp (codex #4313 r3 P1). The client blocks termite fallback quotes
    // when `effective` is absent.
    const synced = await bridge.syncConstantsFromDB();
    if (synced !== true) return null;
    const { TERMITE } = require('../services/pricing-engine/constants');
    const trelona = TERMITE.systems?.trelona || {};
    const cartridges = TERMITE.cartridges || {};
    return {
      trelona_station_cost: Number(trelona.stationCost),
      trelona_station_cost_source: trelona.stationCostSource === 'catalog' ? 'catalog' : 'config',
      advance_station_cost: Number(TERMITE.systems?.advance?.stationCost),
      labor_material_per_station: Number(trelona.laborMaterial),
      misc_per_station: Number(trelona.misc),
      install_multiplier: Number(TERMITE.installMultiplier),
      // The station floor is a price-driving knob too — served with the
      // rest so the client never pairs a stale row floor with fresh
      // effective costs (codex #4313 P2).
      min_stations: Number(TERMITE.minStations),
      cartridge_cost: Number(cartridges.cartridgeCost),
      cartridge_cost_source: cartridges.cartridgeCostSource === 'catalog' ? 'catalog' : 'config',
      link_station_costs_to_catalog: TERMITE.linkStationCostsToCatalog === true,
      synced_at: bridge.getLastSyncAt ? bridge.getLastSyncAt() : null,
    };
  } catch (err) {
    return null;
  }
}

async function effectiveBoraCareBasis() {
  try {
    const bridge = require('../services/pricing-engine/db-bridge');
    const synced = await bridge.syncConstantsFromDB();
    if (synced !== true) return null;
    const { SPECIALTY, GLOBAL } = require('../services/pricing-engine/constants');
    const galCost = Number(SPECIALTY?.boraCare?.galCost);
    const laborRate = Number(GLOBAL?.LABOR_RATE);
    const out = {};
    if (Number.isFinite(galCost) && galCost > 0) Object.assign(out, { gal_cost: galCost, bc_gal: galCost });
    if (Number.isFinite(laborRate) && laborRate > 0) out.labor_rate = laborRate;
    return Object.keys(out).length > 0 ? out : null;
  } catch (err) {
    return null;
  }
}

async function effectiveConfigKeyExtras(key) {
  if (key === 'termite_install') return { effective: await effectiveTermiteInstallBasis() };
  if (key === 'onetime_boracare') {
    return {
      boraCareAtticV2: require('../config/feature-gates').boraCareAtticV2Live?.() === true,
      effective: await effectiveBoraCareBasis(),
    };
  }
  return null;
}

router.get('/:key', async (req, res, next) => {
  try {
    const config = await db('pricing_config').where({ config_key: req.params.key }).first();
    const keyExtras = await effectiveConfigKeyExtras(req.params.key);
    if (!config) {
      if (keyExtras) return res.json({ config_key: req.params.key, data: null, featureAvailable: configKeyFeatureAvailable(req.params.key), ...keyExtras });
      return res.status(404).json({ error: 'Config not found' });
    }
    const subFeaturesAvailable = configKeySubFeaturesAvailable(req.params.key);
    res.json({
      ...normalizePricingConfigRow(config),
      // Read at request time so a gate flip needs no redeploy of the client.
      featureAvailable: configKeyFeatureAvailable(req.params.key),
      ...(subFeaturesAvailable ? { subFeaturesAvailable } : {}),
      ...(req.params.key === 'lawn_pricing_v2'
        ? { areaAddOns: areaAddOnsAvailability(), ...require('../config/feature-gates').lawnV2FeatureFlags() }
        : {}),
      // GATE_EXCLUSION_WHOLE_HOME (strict 'true' like its reader): the estimator's startup read of this row
      // tells it whether to offer the Whole home seal scope. Present only while the gate is on.
      ...(req.params.key === 'rodent_waveguard' && require('../config/feature-gates').exclusionWholeHomeLive?.() === true
        ? { exclusionWholeHome: true } : {}),
      // GATE_ROOF_ENTRY_READ (strict 'true' like its router): the estimator's startup read of this row tells it
      // whether to show the staff Roof read panel. Present only while the gate is on.
      ...(req.params.key === 'rodent_waveguard' && require('../config/feature-gates').roofEntryReadLive?.() === true
        ? { roofEntryRead: true } : {}),
      // GATE_EXCLUSION_ROOF_STYLE_PRICING (strict 'true' like its reader): the estimator's startup read of this row
      // tells it whether to show the Roof style control. Present only while the gate is on.
      ...(req.params.key === 'rodent_waveguard' && require('../config/feature-gates').exclusionRoofStylePricingLive?.() === true
        ? { exclusionRoofStyle: true } : {}),
      ...(req.params.key === 'mosquito_misting_pricing' ? { misting: mistingAvailability() } : {}),
      ...(keyExtras || {}),
    });
  } catch (err) { next(err); }
});

// PUT /:key — update config data (with audit logging)
router.put('/:key', requireAdmin, async (req, res, next) => {
  try {
    const { data, name, description, reason } = req.body;

    // Read + validate + write in ONE transaction with the row locked
    // (Codex #3164 P2): an unlocked read here can capture a pre-deploy
    // value while a migration's locked read-modify-write commits, and the
    // waiting update would then write the stale object back over it. The
    // migrations lock the same row (forUpdate), so both writers serialize.
    let oldConfig;
    let normalizedData;
    let validationError = null;
    const found = await db.transaction(async (trx) => {
      oldConfig = await trx('pricing_config').where({ config_key: req.params.key }).forUpdate().first();
      if (!oldConfig) return false;
      const updates = { updated_at: new Date() };
      normalizedData = data !== undefined ? normalizeIncomingConfigData(req.params.key, data) : undefined;
      // rodent_waveguard persists a COMPLETE resolved policy (codex #3591
      // r55 local P0): the bridge only mutates present fields, so a saved
      // partial would leave this pod on the old value while a restarted pod
      // uses the code default — pod-dependent pricing. Absent booleans
      // inherit the CURRENT row's value (code defaults as last resort).
      if (req.params.key === 'rodent_waveguard' && normalizedData !== undefined) {
        let currentPolicy = {};
        try { currentPolicy = typeof oldConfig.data === 'string' ? JSON.parse(oldConfig.data) : (oldConfig.data || {}); } catch { currentPolicy = {}; }
        normalizedData = {
          ...normalizedData,
          tier_qualifier: typeof normalizedData.tier_qualifier === 'boolean'
            ? normalizedData.tier_qualifier
            : (typeof currentPolicy.tier_qualifier === 'boolean' ? currentPolicy.tier_qualifier : true),
          exclude_from_pct_discount: typeof normalizedData.exclude_from_pct_discount === 'boolean'
            ? normalizedData.exclude_from_pct_discount
            : (typeof currentPolicy.exclude_from_pct_discount === 'boolean' ? currentPolicy.exclude_from_pct_discount : false),
        };
      }
      // Validate BEFORE the write — syncConstantsFromDB() below loads this
      // row over the in-code constants, so a bad commit immediately poisons
      // live pricing rather than waiting for someone to notice.
      if (normalizedData !== undefined) {
        const verdict = validatePricingConfigFor(req.params.key, normalizedData, oldConfig);
        if (!verdict.ok) { validationError = verdict.error; return true; }
        updates.data = JSON.stringify(normalizedData);
      }
      if (name !== undefined) updates.name = name;
      if (description !== undefined) updates.description = description;
      await trx('pricing_config').where({ config_key: req.params.key }).update(updates);

      // rodent_bait policy lives in TWO live stores (codex #3591 r4 P1 — the
      // reverse direction of the Discount Rules mirror): a rodent_waveguard
      // edit through this generic card must also land on
      // service_discount_rules.rodent_bait, or the invoice/schedule discount
      // paths keep the old policy while generated estimates use the new one.
      // SAME transaction as the pricing_config write (codex #3591 r9 P1): a
      // mirror failure rolls the whole edit back — an operator edit can never
      // split generated-estimate policy from invoice/schedule policy. The
      // audit row stays best-effort (insertPricingAudit never throws).
      if (req.params.key === 'rodent_waveguard' && normalizedData
        && (typeof normalizedData.tier_qualifier === 'boolean' || typeof normalizedData.exclude_from_pct_discount === 'boolean')
        && await trx.schema.hasTable('service_discount_rules')) {
        const ruleUpdates = { updated_at: new Date() };
        if (typeof normalizedData.tier_qualifier === 'boolean') ruleUpdates.tier_qualifier = normalizedData.tier_qualifier;
        if (typeof normalizedData.exclude_from_pct_discount === 'boolean') ruleUpdates.exclude_from_pct_discount = normalizedData.exclude_from_pct_discount;
        let mirrored = await trx('service_discount_rules')
          .where({ service_key: 'rodent_bait' })
          .update(ruleUpdates);
        if (!mirrored) {
          // No rule row yet (codex #3591 r51 P1): a zero-row update silently
          // split the policies — UPSERT so the mirror always lands.
          await trx('service_discount_rules').insert({
            service_key: 'rodent_bait',
            tier_qualifier: typeof normalizedData.tier_qualifier === 'boolean' ? normalizedData.tier_qualifier : true,
            exclude_from_pct_discount: typeof normalizedData.exclude_from_pct_discount === 'boolean' ? normalizedData.exclude_from_pct_discount : false,
            updated_at: new Date(),
          });
          mirrored = 1;
        }
        if (mirrored) {
          await insertPricingAudit({
            configKey: 'discount_rules:rodent_bait',
            oldValue: null,
            newValue: ruleUpdates,
            changedBy: req.technician?.name,
            reason: 'Mirrored from rodent_waveguard pricing-config edit (shared policy)',
            conn: trx,
          });
        }
      }
      return true;
    });
    if (!found) return res.status(404).json({ error: 'Config not found' });
    if (validationError) return res.status(400).json({ error: validationError });

    try {
      const modular = require('../services/pricing-engine');
      if (modular.syncConstantsFromDB) await modular.syncConstantsFromDB();
    } catch { /* non-fatal */ }
    // Invalidate v1 db-bridge cache so admin edits flow to the lookup path
    // immediately. Prevents up-to-60s stale-quote windows on Virginia's hot path.
    try {
      const bridge = require('../services/pricing-engine/db-bridge');
      if (bridge.invalidatePricingConfigCache) bridge.invalidatePricingConfigCache();
    } catch { /* non-fatal */ }
    // The mirrored service_discount_rules row feeds the invoice/schedule
    // discount paths through discount-engine's 5-minute serviceRulesCache
    // — bust it too, or those paths keep the old rodent policy while fresh
    // estimates already use the new one (codex #3591 r10 P1).
    if (req.params.key === 'rodent_waveguard') {
      try { require('../services/discount-engine').clearCache(); } catch { /* non-fatal */ }
    }

    // Audit log
    if (normalizedData !== undefined) {
      await insertPricingAudit({
        configKey: req.params.key,
        oldValue: oldConfig.data,
        newValue: normalizedData,
        changedBy: req.technician?.name,
        reason,
      });
    }

    res.json({ success: true });
  } catch (err) { next(err); }
});

async function resolvePricingQuoteInput(body) {
  const { sanitizeClientIdentityFields, applyAuthoritativeRecurringCustomer } = require('../services/estimate-client-identity-fields');
  const input = sanitizeClientIdentityFields({ ...(body || {}) });
  // These calculators mint NEW quotes: only a currently-sold T&S program is
  // accepted (4x Light retired 2026-09-24). Absent means the engine default.
  const tsTier = input.services?.treeShrub?.tier;
  const tsTierAbsent = tsTier === undefined || tsTier === null || (typeof tsTier === 'string' && tsTier.trim() === '');
  if (!tsTierAbsent) {
    const { isSellableTreeShrubTier } = require('../services/pricing-engine/retired-sale-catalog');
    if (!isSellableTreeShrubTier(tsTier)) {
      const err = new Error('Tree & Shrub program must be standard or enhanced.');
      err.status = 400;
      err.statusCode = 400;
      err.isOperational = true;
      throw err;
    }
  } else if (tsTier !== undefined) {
    // Absent here must be absent for the engine too: normalizeTreeShrubTier
    // trims a whitespace-only tier to an empty key and throws instead of
    // pricing Standard (codex r17 P2). Copied, never mutated in place — the
    // nested services object is still the caller's request body.
    input.services = { ...input.services, treeShrub: { ...input.services.treeShrub } };
    delete input.services.treeShrub.tier;
  }
  const customerId = input.existingCustomerId || input.customerId;
  if (!customerId) {
    applyAuthoritativeRecurringCustomer(input, { recurringCustomer: false });
    return input;
  }
  const { resolveCustomerQualifyingEvidence, isActivePlanCustomer } = require('../services/waveguard-existing-services');
  try {
    const evidence = await resolveCustomerQualifyingEvidence(db, {
      customerId,
      address: input.address || null,
      groupedEstimate: !!(input.groupWithEstimateId || input.estimateGroupId),
    });
    input.priorQualifyingServices = evidence.tierKeys;
    input.setupWaiverPriorQualifyingServices = evidence.setupWaiverKeys;
    applyAuthoritativeRecurringCustomer(input, {
      recurringCustomer: await isActivePlanCustomer(db, customerId, { strict: true }),
      priorQualifyingServices: evidence.tierKeys,
    });
    return input;
  } catch {
    const err = new Error('Could not confirm this customer\'s existing services. Retry the quote.');
    err.status = 503;
    throw err;
  }
}

// POST /estimate — run the pricing engine with live DB-synced constants
// This is the single entry point estimators should use. Body schema matches
// the modular engine's generateEstimate input.
router.post('/estimate', async (req, res, next) => {
  try {
    const pricingEngine = require('../services/pricing-engine');
    if (!pricingEngine?.generateEstimate) {
      return res.status(500).json({ error: 'Pricing engine not available' });
    }
    // Sync DB-edited constants into the engine before calculating
    try {
      if (pricingEngine.needsSync && pricingEngine.needsSync()) {
        await pricingEngine.syncConstantsFromDB();
      }
    } catch { /* non-fatal — fall back to in-memory constants */ }

    // Strip posted replay authority and derive linked-customer eligibility
    // from the same evidence resolver used by saved estimates.
    const input = await resolvePricingQuoteInput(req.body);
    const trustedInput = await require('../services/pricing-engine/trusted-catalog-pricing')
      .withTrustedCatalogPricing(input, { database: db });
    const estimate = pricingEngine.generateEstimate(trustedInput);
    res.json({ estimate });
  } catch (err) { next(err); }
});

// POST /quick-quote — compact version for lightweight surfaces (tech portal, AI agents)
router.post('/quick-quote', async (req, res, next) => {
  try {
    const pricingEngine = require('../services/pricing-engine');
    if (!pricingEngine?.quickQuote) {
      return res.status(500).json({ error: 'Pricing engine not available' });
    }
    try {
      if (pricingEngine.needsSync && pricingEngine.needsSync()) {
        await pricingEngine.syncConstantsFromDB();
      }
    } catch { /* non-fatal */ }
    res.json({ quote: pricingEngine.quickQuote(await resolvePricingQuoteInput(req.body)) });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports.resolvePricingQuoteInput = resolvePricingQuoteInput;
// The proposal-approval queue (admin-pricing-proposals) applies leaf edits
// to the same billing-authoritative rows — it must run the SAME key-specific
// validation on the prospective row before writing.
module.exports.validatePricingConfigData = validatePricingConfigData;
module.exports.validatePricingConfigFor = validatePricingConfigFor;
module.exports.normalizeIncomingConfigData = normalizeIncomingConfigData;
module.exports.parseConfigData = parseConfigData;
module.exports.areaAddOnsAvailability = areaAddOnsAvailability;
