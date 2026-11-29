/**
 * Follow-up to frozen 20261129010000_refresh_cost_models_and_recipes.js:
 *
 * On databases that already ran 20261126220000_pest_crosscheck_tank_amount.js,
 * Quarterly Pest Control holds LESCO Crosscheck Plus at 2.5 fl_oz (not 4 fl_oz),
 * so 20261129010000's guard skipped the quarterly pest refresh.
 *
 * This idempotent migration handles both unedited states under a
 * SHARE ROW EXCLUSIVE lock on service_product_usage:
 *   - Post-20261126220000 3-row recipe (Taurus 1.6, Crosscheck 2.5, Surfactant 0.25)
 *   - Post-20261129010000 4-row recipe (Taurus 4, Crosscheck 4, Antapex 10, Surfactant 0.25)
 * and writes the canonical 4-row quarterly pest COGS recipe preserving the
 * 2.5 fl_oz Crosscheck tank amount (owner 2026-11-25 pick D21).
 *
 * Audited with UUID resource_id, action <= 96 chars, and lossless guarded down().
 */
const MIGRATION = '20261129020000_refresh_quarterly_pest_recipe';
const TAG = `migration:${MIGRATION}`;
const LOG = '[refresh-quarterly-pest-recipe]';
const STEP = 'usage';
const ACTION = `${TAG}:${STEP}`;
const ROLLBACK_ACTION = `${ACTION}:rollback`;
const SERVICE_TYPE = 'Quarterly Pest Control';

const NOTE_20261119 = 'Regular pest visit mix (owner 2026-11-19). Taurus SC (0.03%, 1.6 fl oz per 4 gal) is on at most 4 visits a year, so only the Quarterly mapping carries it.';
const NOTE_2026112901 = 'Regular quarterly pest COGS recipe (2026-11-28 audit): Taurus SC 4 fl oz + Crosscheck 4 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';
const NOTE_FINAL = 'Regular quarterly pest COGS recipe (2026-11-28 audit): Taurus SC 4 fl oz + Crosscheck 2.5 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';

const TARGET_RECIPE = [
  { product: 'Taurus SC', usage_amount: 4, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: NOTE_FINAL },
  { product: 'LESCO Crosscheck Plus', usage_amount: 2.5, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: NOTE_FINAL },
  { product: 'Atticus Antapex WSG', usage_amount: 10, usage_unit: 'g', usage_per_1000sf: null, is_primary: true, notes: NOTE_FINAL },
  { product: 'LESCO 90/10 Nonionic Surfactant', usage_amount: 0.25, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: false, notes: NOTE_FINAL },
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

function rowMatchesSpec(row, spec) {
  return Boolean(
    row
    && sameNum(row.usage_amount, spec.usage_amount)
    && row.usage_unit === spec.usage_unit
    && sameNum(row.usage_per_1000sf, spec.usage_per_1000sf)
    && Boolean(row.is_primary) === spec.is_primary
    && (row.notes || null) === spec.notes
  );
}

function matchesExpectedSet(rows, idToName, specs) {
  if (rows.length !== specs.length) return false;
  const byName = new Map(rows.map((r) => [idToName.get(String(r.product_id)), r]));
  return specs.every((spec) => rowMatchesSpec(byName.get(spec.product), spec));
}

const POST_20261126_SPECS = [
  { product: 'Taurus SC', usage_amount: 1.6, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: NOTE_20261119 },
  { product: 'LESCO Crosscheck Plus', usage_amount: 2.5, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: NOTE_20261119 },
  { product: 'LESCO 90/10 Nonionic Surfactant', usage_amount: 0.25, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: false, notes: NOTE_20261119 },
];

const POST_2026112901_SPECS = [
  { product: 'Taurus SC', usage_amount: 4, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: NOTE_2026112901 },
  { product: 'LESCO Crosscheck Plus', usage_amount: 4, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: NOTE_2026112901 },
  { product: 'Atticus Antapex WSG', usage_amount: 10, usage_unit: 'g', usage_per_1000sf: null, is_primary: true, notes: NOTE_2026112901 },
  { product: 'LESCO 90/10 Nonionic Surfactant', usage_amount: 0.25, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: false, notes: NOTE_2026112901 },
];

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

  const isEligible = matchesExpectedSet(rows, idToName, POST_20261126_SPECS)
    || matchesExpectedSet(rows, idToName, POST_2026112901_SPECS);
  if (!isEligible) return;

  const productMap = await resolveActiveProducts(knex, TARGET_RECIPE.map((r) => r.product));
  if (!productMap) return;

  const removed = rows.map(snapshot);
  const auditResourceId = rows[0].id;
  for (const row of rows) {
    await knex('service_product_usage').where({ id: row.id }).del();
  }
  const inserted = [];
  for (const item of TARGET_RECIPE) {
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
exports.TARGET_RECIPE = TARGET_RECIPE;
