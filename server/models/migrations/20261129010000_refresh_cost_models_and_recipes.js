/**
 * Refresh stale cost-model display & recipe rows (2026-11-28 Labor, Time & Margin Audit, Batch 2):
 *   1. pricing_config `pest_service_costs` (display-only breakdown): Taurus SC $95.00 -> $86.63
 *      ($4.87 -> $4.44 per service; totals adjusted -$0.43). Moves ZERO customer prices.
 *   2. products_catalog (guarded by exact stale values):
 *      - Temprid FX: unit_size_oz 32 -> 13.52 (400 mL bottle; not linked to any quote pricer).
 *      (Taurus SC and Tekko Pro IGR best_price are NOT mutated directly here: vendor_pricing owns
 *      best_price and pre-slab quotes link to Taurus SC's catalog best_price.)
 *   3. service_product_usage (COGS recipes, SHARE ROW EXCLUSIVE table lock, guarded):
 *      - Quarterly Pest Control: refreshes 2026-11-19 $2.82 recipe (exact rates + seed notes) to
 *        include Taurus SC 4 fl_oz + interior Atticus Antapex WSG 10 g alongside Crosscheck
 *        4 fl_oz + Surfactant 0.25 fl_oz (~$7.53).
 *      - Lawn Care: replaces exact April 2026 seeded protocol rows (rates, units, flags, and
 *        notes verified) with Lawn V13 per-visit average whole-lawn + spot-fraction rows.
 *
 * Idempotent up(), guarded lossless down(), audit_log.action <= 96 chars, UUID resource_ids.
 */
const { isDeepStrictEqual } = require('util');

const MIGRATION = '20261129010000_refresh_cost_models_and_recipes';
const TAG = `migration:${MIGRATION}`;
const LOG = '[refresh-cost-models-and-recipes]';
const STEPS = { catalog: 'catalog', usage: 'usage' };
const actionFor = (step) => `${TAG}:${step}`;
const rollbackActionFor = (step) => `${actionFor(step)}:rollback`;

const PEST_COSTS_KEY = 'pest_service_costs';
const OLD_TAURUS_PEST_LINE = { bottle_price: 95, bottle_oz: 78, oz_per_service: 4, cost_per_service: 4.87 };
const NEW_TAURUS_PEST_LINE = { bottle_price: 86.63, bottle_oz: 78, oz_per_service: 4, cost_per_service: 4.44 };
const PEST_TOTAL_FIELDS = ['direct_service_cost', 'fully_allocated_cost', 'total_cost_per_service'];

const ROUND2 = (n) => Math.round(n * 100) / 100;
const ROUND4 = (n) => Math.round(n * 10000) / 10000;

const CATALOG_FIXES = [
  {
    name: 'Temprid FX',
    matches: (row) => Number(row.unit_size_oz) === 32,
    next: (row) => ({
      unit_size_oz: 13.52,
      container_size: '400 mL (13.52 fl oz)',
      ...(Number(row.best_price) > 0 ? { cost_per_unit: ROUND4(Number(row.best_price) / 13.52) } : {}),
    }),
  },
];

const OLD_PEST_NOTE = 'Regular pest visit mix (owner 2026-11-19). Taurus SC (0.03%, 1.6 fl oz per 4 gal) is on at most 4 visits a year, so only the Quarterly mapping carries it.';
const PEST_NOTE = 'Regular quarterly pest COGS recipe (2026-11-28 audit): Taurus SC 4 fl oz + Crosscheck 4 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';
const LAWN_NOTE = 'Lawn V13 per-visit average COGS recipe (2026-11-28 audit, 4,500 sqft reference).';

const PEST_USAGE_NEW = [
  { product: 'Taurus SC', usage_amount: 4, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: PEST_NOTE },
  { product: 'LESCO Crosscheck Plus', usage_amount: 4, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: PEST_NOTE },
  { product: 'Atticus Antapex WSG', usage_amount: 10, usage_unit: 'g', usage_per_1000sf: null, is_primary: true, notes: PEST_NOTE },
  { product: 'LESCO 90/10 Nonionic Surfactant', usage_amount: 0.25, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: false, notes: PEST_NOTE },
];

const LAWN_V13_USAGE_NEW = [
  { product: 'LESCO 24-0-11 with PolyPlus OPTI', usage_amount: 4.65, usage_unit: 'lb', usage_per_1000sf: 1.0333, is_primary: true, notes: LAWN_NOTE },
  { product: 'LESCO Nutra-TECH T&O Micronutrient Package', usage_amount: 11.25, usage_unit: 'fl_oz', usage_per_1000sf: 2.5, is_primary: true, notes: LAWN_NOTE },
  { product: 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', usage_amount: 0.85, usage_unit: 'lb', usage_per_1000sf: 0.1892, is_primary: true, notes: LAWN_NOTE },
  { product: 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', usage_amount: 0.375, usage_unit: 'fl_oz', usage_per_1000sf: 0.0833, is_primary: true, notes: LAWN_NOTE },
  { product: 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', usage_amount: 0.1875, usage_unit: 'fl_oz', usage_per_1000sf: 0.0417, is_primary: true, notes: LAWN_NOTE },
  // Spot-treatment reserve (~25% expected spot coverage, not full-yard broadcast every visit)
  { product: 'Celsius WG', usage_amount: 0.0956, usage_unit: 'oz', usage_per_1000sf: 0.0213, is_primary: false, notes: LAWN_NOTE },
];

// Exact April 2026 seed rows from 20260401000091_seed_service_product_usage.js
// (including partial-match catalog names the April seed selected). Every existing
// Lawn Care row must match one of these exact definitions (rates, units, flags,
// and seed notes — preserving any admin-edited notes or custom rows).
const APRIL_LAWN_SEED_SPECS = [
  { key: 'celsius', match: (n) => /celsius/i.test(n), usage_amount: 0.057, usage_unit: 'oz', usage_per_1000sf: 0.057, is_primary: true, notes: 'Post-emergent herbicide (max 3x/year) — unified St. Augustine protocol', retired: false },
  { key: 'prodiamine', match: (n) => /prodiamine/i.test(n) && !/stonewall/i.test(n), usage_amount: 3.0, usage_unit: 'oz', usage_per_1000sf: 0.75, is_primary: true, notes: 'Pre-emergent — fall/winter application', retired: false },
  { key: 'acelepryn', match: (n) => /acelepryn/i.test(n), usage_amount: 0.46, usage_unit: 'oz', usage_per_1000sf: 0.046, is_primary: true, notes: 'Preventive insecticide — chinch, grubs — V4 (Apr)', retired: false },
  { key: 'speedzone', match: (n) => /speedzone/i.test(n), usage_amount: 1.5, usage_unit: 'oz', usage_per_1000sf: 0.375, is_primary: false, notes: 'Broadleaf weed killer — weather gate >90°F', retired: true },
  { key: 'headway', match: (n) => /headway/i.test(n), usage_amount: 3.0, usage_unit: 'oz', usage_per_1000sf: 0.75, is_primary: false, notes: 'Fungicide FRAC 11+3 — V1 (Jan)', retired: false },
  { key: 'medallion', match: (n) => /medallion/i.test(n), usage_amount: 0.5, usage_unit: 'oz', usage_per_1000sf: 0.25, is_primary: false, notes: 'Fungicide FRAC 7 — V2 (Feb) rotation', retired: true },
  { key: 'kflow', match: (n) => /k-?flow/i.test(n), usage_amount: 4.0, usage_unit: 'oz', usage_per_1000sf: 1.0, is_primary: false, notes: '0-0-25 potassium — root strength', retired: true },
  { key: 'dismiss', match: (n) => /dismiss/i.test(n), usage_amount: 0.5, usage_unit: 'oz', usage_per_1000sf: 0.125, is_primary: false, notes: 'Sedge control — conditional', retired: true },
];

const parseJson = (value) => {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
};

const sameNum = (a, b) => (a == null || b == null ? a == null && b == null : Number(a) === Number(b));
const snapshot = (row) => JSON.parse(JSON.stringify(row));

async function hasTables(knex, tables) {
  for (const table of tables) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

async function writeAudit(knex, action, resourceType, resourceId, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action,
    resource_type: resourceType,
    resource_id: String(resourceId),
    metadata: { migration: MIGRATION, ...metadata },
    critical: true,
    trx: knex,
  });
}

async function pendingAuditEvents(knex, step) {
  const events = await knex('audit_log').where({ action: actionFor(step) }).select('id', 'resource_id', 'metadata');
  const rollbacks = await knex('audit_log').where({ action: rollbackActionFor(step) }).select('metadata');
  const reversed = new Set(rollbacks.map((r) => String(parseJson(r.metadata)?.from_audit_id)));
  return events.filter((e) => !reversed.has(String(e.id)));
}

// ── 1. pest_service_costs (display-only) ─────────────────────────────────────

function rewritePestServiceCosts(data) {
  const taurus = data?.chemicals?.taurus_sc;
  if (!taurus || !isDeepStrictEqual(
    {
      bottle_price: Number(taurus.bottle_price),
      bottle_oz: Number(taurus.bottle_oz),
      oz_per_service: Number(taurus.oz_per_service),
      cost_per_service: Number(taurus.cost_per_service),
    },
    OLD_TAURUS_PEST_LINE,
  )) {
    return null;
  }
  const delta = ROUND2(NEW_TAURUS_PEST_LINE.cost_per_service - OLD_TAURUS_PEST_LINE.cost_per_service);
  const next = {
    ...data,
    chemicals: { ...data.chemicals, taurus_sc: { ...NEW_TAURUS_PEST_LINE } },
  };
  for (const field of PEST_TOTAL_FIELDS) {
    if (typeof data[field] === 'number') next[field] = ROUND2(data[field] + delta);
  }
  return next;
}

async function updatePestServiceCosts(knex) {
  if (!(await hasTables(knex, ['pricing_config', 'pricing_config_audit']))) return;
  const row = await knex('pricing_config').where({ config_key: PEST_COSTS_KEY }).forUpdate().first('data');
  const data = row && parseJson(row.data);
  const next = rewritePestServiceCosts(data);
  if (!next) return;
  await knex('pricing_config').where({ config_key: PEST_COSTS_KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  await knex('pricing_config_audit').insert({
    config_key: PEST_COSTS_KEY,
    old_value: JSON.stringify(data),
    new_value: JSON.stringify(next),
    changed_by: TAG,
    reason: 'Refresh Taurus SC bottle price ($95.00 -> $86.63) in display-only pest_service_costs breakdown',
  });
}

async function restorePestServiceCosts(knex) {
  if (!(await hasTables(knex, ['pricing_config', 'pricing_config_audit']))) return;
  const own = await knex('pricing_config_audit').where({ config_key: PEST_COSTS_KEY, changed_by: TAG }).first('old_value', 'new_value');
  if (!own) return;
  const row = await knex('pricing_config').where({ config_key: PEST_COSTS_KEY }).forUpdate().first('data');
  const current = row && parseJson(row.data);
  const expected = parseJson(own.new_value);
  const before = parseJson(own.old_value);
  if (!before || !current || !isDeepStrictEqual(current, expected)) {
    console.warn(`${LOG} down: ${PEST_COSTS_KEY} changed since migration - kept`);
    return;
  }
  await knex('pricing_config').where({ config_key: PEST_COSTS_KEY }).update({ data: JSON.stringify(before), updated_at: knex.fn.now() });
}

// ── 2. products_catalog fixes ────────────────────────────────────────────────

async function updateCatalogRows(knex) {
  if (!(await hasTables(knex, ['products_catalog', 'audit_log']))) return;
  for (const fix of CATALOG_FIXES) {
    const rows = await knex('products_catalog').where({ name: fix.name, active: true }).forUpdate().select('*');
    if (rows.length !== 1) continue;
    const row = rows[0];
    if (!fix.matches(row)) continue;
    const patch = fix.next(row);
    const before = Object.fromEntries(Object.keys(patch).map((k) => [k, row[k]]));
    await knex('products_catalog').where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
    await writeAudit(knex, actionFor(STEPS.catalog), 'products_catalog', row.id, {
      name: fix.name,
      before,
      after: patch,
    });
  }
}

async function restoreCatalogRows(knex) {
  if (!(await hasTables(knex, ['products_catalog', 'audit_log']))) return;
  for (const event of await pendingAuditEvents(knex, STEPS.catalog)) {
    const meta = parseJson(event.metadata) || {};
    const row = await knex('products_catalog').where({ id: event.resource_id }).forUpdate().first('*');
    if (!row || !meta.before || !meta.after) continue;
    const matchesAfter = Object.entries(meta.after).every(([k, v]) => (
      typeof v === 'number' ? sameNum(row[k], v) : row[k] === v
    ));
    if (!matchesAfter) {
      console.warn(`${LOG} down: catalog row ${meta.name || event.resource_id} changed since migration - kept`);
      continue;
    }
    await knex('products_catalog').where({ id: row.id }).update({ ...meta.before, updated_at: knex.fn.now() });
    await writeAudit(knex, rollbackActionFor(STEPS.catalog), 'products_catalog', row.id, { from_audit_id: String(event.id) });
  }
}

// ── 3. service_product_usage recipes ─────────────────────────────────────────

async function resolveActiveProducts(knex, names) {
  const map = new Map();
  for (const name of names) {
    const rows = await knex('products_catalog').where({ name, active: true }).select('id', 'name');
    if (rows.length !== 1) return null;
    map.set(name, rows[0].id);
  }
  return map;
}

function isStaleQuarterlyPest(rows, idToName) {
  if (rows.length !== 3) return false;
  const byName = new Map(rows.map((r) => [idToName.get(String(r.product_id)), r]));
  const taurus = byName.get('Taurus SC');
  const crosscheck = byName.get('LESCO Crosscheck Plus');
  const surf = byName.get('LESCO 90/10 Nonionic Surfactant');
  return Boolean(
    taurus && sameNum(taurus.usage_amount, 1.6) && taurus.usage_unit === 'fl_oz' && taurus.usage_per_1000sf == null && Boolean(taurus.is_primary) === true && taurus.notes === OLD_PEST_NOTE
    && crosscheck && sameNum(crosscheck.usage_amount, 4) && crosscheck.usage_unit === 'fl_oz' && crosscheck.usage_per_1000sf == null && Boolean(crosscheck.is_primary) === true && crosscheck.notes === OLD_PEST_NOTE
    && surf && sameNum(surf.usage_amount, 0.25) && surf.usage_unit === 'fl_oz' && surf.usage_per_1000sf == null && Boolean(surf.is_primary) === false && surf.notes === OLD_PEST_NOTE
  );
}

function findAprilSeedSpec(row, name) {
  return APRIL_LAWN_SEED_SPECS.find((spec) => (
    spec.match(name)
    && sameNum(row.usage_amount, spec.usage_amount)
    && row.usage_unit === spec.usage_unit
    && sameNum(row.usage_per_1000sf, spec.usage_per_1000sf)
    && Boolean(row.is_primary) === spec.is_primary
    && row.notes === spec.notes
  )) || null;
}

function isStaleAprilLawn(rows, idToName) {
  if (!rows.length) return false;
  const seen = new Set();
  let hasRetired = false;
  for (const row of rows) {
    const name = idToName.get(String(row.product_id));
    if (!name) return false;
    const spec = findAprilSeedSpec(row, name);
    if (!spec || seen.has(spec.key)) return false;
    seen.add(spec.key);
    if (spec.retired) hasRetired = true;
  }
  return hasRetired;
}

async function replaceUsageGroup(knex, serviceType, oldRows, recipe, productMap) {
  const removedSnapshots = oldRows.map(snapshot);
  const auditResourceId = oldRows[0].id;
  for (const row of oldRows) {
    await knex('service_product_usage').where({ id: row.id }).del();
  }
  const inserted = [];
  for (const item of recipe) {
    const payload = {
      service_type: serviceType,
      product_id: productMap.get(item.product),
      usage_amount: item.usage_amount,
      usage_unit: item.usage_unit,
      usage_per_1000sf: item.usage_per_1000sf,
      is_primary: item.is_primary,
      notes: item.notes,
    };
    const [created] = await knex('service_product_usage').insert(payload).returning('*');
    inserted.push(snapshot(created || payload));
  }
  await writeAudit(knex, actionFor(STEPS.usage), 'service_product_usage', auditResourceId, {
    service_type: serviceType,
    removed: removedSnapshots,
    inserted,
  });
}

async function updateUsageRecipes(knex) {
  if (!(await hasTables(knex, ['service_product_usage', 'products_catalog', 'audit_log']))) return;
  if (typeof knex.raw === 'function') await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');

  const specs = [
    { serviceType: 'Quarterly Pest Control', predicate: isStaleQuarterlyPest, recipe: PEST_USAGE_NEW },
    { serviceType: 'Lawn Care', predicate: isStaleAprilLawn, recipe: LAWN_V13_USAGE_NEW },
  ];

  for (const spec of specs) {
    const rows = await knex('service_product_usage').where({ service_type: spec.serviceType }).select('*').forUpdate();
    if (!rows.length) continue;
    const catalog = await knex('products_catalog').whereIn('id', rows.map((r) => r.product_id)).select('id', 'name');
    const idToName = new Map(catalog.map((c) => [String(c.id), c.name]));
    if (!spec.predicate(rows, idToName)) continue;
    const productMap = await resolveActiveProducts(knex, spec.recipe.map((r) => r.product));
    if (!productMap) continue;
    await replaceUsageGroup(knex, spec.serviceType, rows, spec.recipe, productMap);
  }
}

function usageRowMatches(current, expected) {
  return String(current.product_id) === String(expected.product_id)
    && sameNum(current.usage_amount, expected.usage_amount)
    && current.usage_unit === expected.usage_unit
    && sameNum(current.usage_per_1000sf, expected.usage_per_1000sf)
    && Boolean(current.is_primary) === Boolean(expected.is_primary)
    && (current.notes || null) === (expected.notes || null);
}

async function restoreUsageRecipes(knex) {
  if (!(await hasTables(knex, ['service_product_usage', 'products_catalog', 'audit_log']))) return;
  if (typeof knex.raw === 'function') await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');

  for (const event of await pendingAuditEvents(knex, STEPS.usage)) {
    const meta = parseJson(event.metadata) || {};
    const serviceType = meta.service_type || event.resource_id;
    const inserted = Array.isArray(meta.inserted) ? meta.inserted : [];
    const removed = Array.isArray(meta.removed) ? meta.removed : [];
    const current = await knex('service_product_usage').where({ service_type: serviceType }).select('*').forUpdate();
    const stillMatches = current.length === inserted.length
      && inserted.every((exp) => current.some((row) => usageRowMatches(row, exp)));
    if (!stillMatches) {
      console.warn(`${LOG} down: "${serviceType}" usage rows changed since migration - kept`);
      continue;
    }
    for (const row of current) await knex('service_product_usage').where({ id: row.id }).del();
    for (const old of removed) {
      await knex('service_product_usage').insert({
        id: old.id,
        service_type: old.service_type,
        product_id: old.product_id,
        usage_amount: old.usage_amount,
        usage_unit: old.usage_unit,
        usage_per_1000sf: old.usage_per_1000sf,
        is_primary: old.is_primary,
        notes: old.notes,
      });
    }
    await writeAudit(knex, rollbackActionFor(STEPS.usage), 'service_product_usage', event.resource_id, {
      from_audit_id: String(event.id),
      service_type: serviceType,
    });
  }
}

exports.up = async function (knex) {
  await updatePestServiceCosts(knex);
  await updateCatalogRows(knex);
  await updateUsageRecipes(knex);
};

exports.down = async function (knex) {
  await restoreUsageRecipes(knex);
  await restoreCatalogRows(knex);
  await restorePestServiceCosts(knex);
};

exports.MIGRATION = MIGRATION;
exports.TAG = TAG;
exports.STEPS = STEPS;
exports.actionFor = actionFor;
exports.rollbackActionFor = rollbackActionFor;
exports.OLD_TAURUS_PEST_LINE = OLD_TAURUS_PEST_LINE;
exports.NEW_TAURUS_PEST_LINE = NEW_TAURUS_PEST_LINE;
exports.PEST_USAGE_NEW = PEST_USAGE_NEW;
exports.LAWN_V13_USAGE_NEW = LAWN_V13_USAGE_NEW;
