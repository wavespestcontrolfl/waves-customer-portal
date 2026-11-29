/**
 * Follow-up to frozen 20261129010000_refresh_cost_models_and_recipes.js:
 *
 * On databases that ran 20260802000002_speedzone_heat_gate_to_label_limit.js,
 * the seeded SpeedZone Southern row in service_product_usage ('Lawn Care') has
 * its note updated from "weather gate >90°F" to "weather gate >85°F", so
 * 20261129010000's exact-note guard skipped the Lawn Care V13 COGS refresh.
 *
 * This idempotent migration recognizes both the original >90°F and migrated
 * >85°F SpeedZone seed notes (while still requiring every existing Lawn Care
 * row to match the exact April 2026 seed rates, units, flags, and notes so
 * custom admin rows or edited notes are never clobbered) and replaces the
 * retired April set with the Lawn V13 per-visit average COGS recipe under a
 * SHARE ROW EXCLUSIVE lock on service_product_usage.
 *
 * Audited with UUID resource_id, action <= 96 chars, and lossless guarded down().
 */
const MIGRATION = '20261129030000_refresh_lawn_care_recipe';
const TAG = `migration:${MIGRATION}`;
const LOG = '[refresh-lawn-care-recipe]';
const STEP = 'usage';
const ACTION = `${TAG}:${STEP}`;
const ROLLBACK_ACTION = `${ACTION}:rollback`;
const SERVICE_TYPE = 'Lawn Care';

const LAWN_NOTE = 'Lawn V13 per-visit average COGS recipe (2026-11-28 audit, 4,500 sqft reference).';

const LAWN_V13_USAGE_NEW = [
  { product: 'LESCO 24-0-11 with PolyPlus OPTI', usage_amount: 4.65, usage_unit: 'lb', usage_per_1000sf: 1.0333, is_primary: true, notes: LAWN_NOTE },
  { product: 'LESCO Nutra-TECH T&O Micronutrient Package', usage_amount: 11.25, usage_unit: 'fl_oz', usage_per_1000sf: 2.5, is_primary: true, notes: LAWN_NOTE },
  { product: 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', usage_amount: 0.85, usage_unit: 'lb', usage_per_1000sf: 0.1892, is_primary: true, notes: LAWN_NOTE },
  { product: 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', usage_amount: 0.375, usage_unit: 'fl_oz', usage_per_1000sf: 0.0833, is_primary: true, notes: LAWN_NOTE },
  { product: 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', usage_amount: 0.1875, usage_unit: 'fl_oz', usage_per_1000sf: 0.0417, is_primary: true, notes: LAWN_NOTE },
  // Spot-treatment reserve (~25% expected spot coverage, not full-yard broadcast every visit)
  { product: 'Celsius WG', usage_amount: 0.0956, usage_unit: 'oz', usage_per_1000sf: 0.0213, is_primary: false, notes: LAWN_NOTE },
];

// Exact April 2026 seed rows (20260401000091) plus the SpeedZone >85°F note
// written by 20260802000002_speedzone_heat_gate_to_label_limit.js.
const APRIL_LAWN_SEED_SPECS = [
  { key: 'celsius', match: (n) => /celsius/i.test(n), usage_amount: 0.057, usage_unit: 'oz', usage_per_1000sf: 0.057, is_primary: true, notes: ['Post-emergent herbicide (max 3x/year) — unified St. Augustine protocol'], retired: false },
  { key: 'prodiamine', match: (n) => /prodiamine/i.test(n) && !/stonewall/i.test(n), usage_amount: 3.0, usage_unit: 'oz', usage_per_1000sf: 0.75, is_primary: true, notes: ['Pre-emergent — fall/winter application'], retired: false },
  { key: 'acelepryn', match: (n) => /acelepryn/i.test(n), usage_amount: 0.46, usage_unit: 'oz', usage_per_1000sf: 0.046, is_primary: true, notes: ['Preventive insecticide — chinch, grubs — V4 (Apr)'], retired: false },
  {
    key: 'speedzone',
    match: (n) => /speedzone/i.test(n),
    usage_amount: 1.5,
    usage_unit: 'oz',
    usage_per_1000sf: 0.375,
    is_primary: false,
    notes: [
      'Broadleaf weed killer — weather gate >90°F',
      'Broadleaf weed killer — weather gate >85°F',
    ],
    retired: true,
  },
  { key: 'headway', match: (n) => /headway/i.test(n), usage_amount: 3.0, usage_unit: 'oz', usage_per_1000sf: 0.75, is_primary: false, notes: ['Fungicide FRAC 11+3 — V1 (Jan)'], retired: false },
  { key: 'medallion', match: (n) => /medallion/i.test(n), usage_amount: 0.5, usage_unit: 'oz', usage_per_1000sf: 0.25, is_primary: false, notes: ['Fungicide FRAC 7 — V2 (Feb) rotation'], retired: true },
  { key: 'kflow', match: (n) => /k-?flow/i.test(n), usage_amount: 4.0, usage_unit: 'oz', usage_per_1000sf: 1.0, is_primary: false, notes: ['0-0-25 potassium — root strength'], retired: true },
  { key: 'dismiss', match: (n) => /dismiss/i.test(n), usage_amount: 0.5, usage_unit: 'oz', usage_per_1000sf: 0.125, is_primary: false, notes: ['Sedge control — conditional'], retired: true },
];

const sameNum = (a, b) => (a == null || b == null ? a == null && b == null : Number(a) === Number(b));
const snapshot = (row) => JSON.parse(JSON.stringify(row));
const parseJson = (value) => {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
};

async function hasTables(knex, tables) {
  for (const table of tables) if (!(await knex.schema.hasTable(table))) return false;
  return true;
}

async function writeAudit(knex, action, resourceId, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system',
    action,
    resource_type: 'service_product_usage',
    resource_id: String(resourceId),
    metadata: { migration: MIGRATION, ...metadata },
    critical: true,
    trx: knex,
  });
}

function findAprilSeedSpec(row, name) {
  return APRIL_LAWN_SEED_SPECS.find((spec) => (
    spec.match(name)
    && sameNum(row.usage_amount, spec.usage_amount)
    && row.usage_unit === spec.usage_unit
    && sameNum(row.usage_per_1000sf, spec.usage_per_1000sf)
    && Boolean(row.is_primary) === spec.is_primary
    && spec.notes.includes(row.notes)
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

async function resolveActiveProducts(knex, names) {
  const map = new Map();
  for (const name of names) {
    const rows = await knex('products_catalog').where({ name, active: true }).select('id', 'name');
    if (rows.length !== 1) return null;
    map.set(name, rows[0].id);
  }
  return map;
}

exports.up = async function up(knex) {
  if (!(await hasTables(knex, ['service_product_usage', 'products_catalog', 'audit_log']))) return;
  if (typeof knex.raw === 'function') await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');

  const rows = await knex('service_product_usage').where({ service_type: SERVICE_TYPE }).select('*').forUpdate();
  if (!rows.length) return;
  const catalog = await knex('products_catalog').whereIn('id', rows.map((r) => r.product_id)).select('id', 'name');
  const idToName = new Map(catalog.map((c) => [String(c.id), c.name]));

  if (!isStaleAprilLawn(rows, idToName)) return;

  const productMap = await resolveActiveProducts(knex, LAWN_V13_USAGE_NEW.map((r) => r.product));
  if (!productMap) return;

  const removed = rows.map(snapshot);
  const auditResourceId = rows[0].id;
  for (const row of rows) {
    await knex('service_product_usage').where({ id: row.id }).del();
  }
  const inserted = [];
  for (const item of LAWN_V13_USAGE_NEW) {
    const payload = {
      service_type: SERVICE_TYPE,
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
  await writeAudit(knex, ACTION, auditResourceId, { service_type: SERVICE_TYPE, removed, inserted });
};

function usageRowMatches(current, expected) {
  return String(current.product_id) === String(expected.product_id)
    && sameNum(current.usage_amount, expected.usage_amount)
    && current.usage_unit === expected.usage_unit
    && sameNum(current.usage_per_1000sf, expected.usage_per_1000sf)
    && Boolean(current.is_primary) === Boolean(expected.is_primary)
    && (current.notes || null) === (expected.notes || null);
}

exports.down = async function down(knex) {
  if (!(await hasTables(knex, ['service_product_usage', 'products_catalog', 'audit_log']))) return;
  if (typeof knex.raw === 'function') await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');

  const events = await knex('audit_log').where({ action: ACTION }).select('id', 'resource_id', 'metadata');
  const rollbacks = await knex('audit_log').where({ action: ROLLBACK_ACTION }).select('metadata');
  const reversed = new Set(rollbacks.map((r) => String(parseJson(r.metadata)?.from_audit_id)));
  const pending = events.filter((e) => !reversed.has(String(e.id))).reverse();

  for (const event of pending) {
    const meta = parseJson(event.metadata) || {};
    const inserted = Array.isArray(meta.inserted) ? meta.inserted : [];
    const removed = Array.isArray(meta.removed) ? meta.removed : [];
    const current = await knex('service_product_usage').where({ service_type: SERVICE_TYPE }).select('*').forUpdate();
    const stillMatches = current.length === inserted.length
      && inserted.every((exp) => current.some((row) => usageRowMatches(row, exp)));
    if (!stillMatches) {
      console.warn(`${LOG} down: "${SERVICE_TYPE}" usage rows changed since migration - kept`);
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
    await writeAudit(knex, ROLLBACK_ACTION, event.resource_id, {
      from_audit_id: String(event.id),
      service_type: SERVICE_TYPE,
    });
  }
};

exports.MIGRATION = MIGRATION;
exports.ACTION = ACTION;
exports.ROLLBACK_ACTION = ROLLBACK_ACTION;
exports.LAWN_V13_USAGE_NEW = LAWN_V13_USAGE_NEW;
