/**
 * 2026-12-02 General Pest & Cockroach Audit ($0 cleanups):
 *  1. Guarded Quarterly Pest Control Taurus SC 4.0 -> 1.6 fl oz (keeps Surfactant 0.25 fl oz).
 *  2. Guarded services.customer_visible = false on retired german_roach_initial.
 */
const MIGRATION = '20261203054500_pest_taurus_spu_and_hide_gr_init';
const TAG = `migration:${MIGRATION}`;
const ACTION = `${TAG}:usage`;
const ROLLBACK_ACTION = `${ACTION}:rollback`;
const SVC_ACTION = `${TAG}:svc`;
const SVC_ROLLBACK_ACTION = `${SVC_ACTION}:rollback`;
const SERVICE_TYPE = 'Quarterly Pest Control';
const OLD_RECIPE_NOTE = 'Regular quarterly pest COGS recipe (2026-11-28 audit): Taurus SC 4 fl oz + Crosscheck 2.5 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';
const NEW_RECIPE_NOTE = 'Regular quarterly pest COGS recipe (2026-12-02 audit): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';

const EXPECTED_CANONICAL_SPECS = [
  { product: 'Taurus SC', usage_amount: 4, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: OLD_RECIPE_NOTE },
  { product: 'LESCO Crosscheck Plus', usage_amount: 2.5, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: OLD_RECIPE_NOTE },
  { product: 'Atticus Antapex WSG', usage_amount: 10, usage_unit: 'g', usage_per_1000sf: null, is_primary: true, notes: OLD_RECIPE_NOTE },
  { product: 'LESCO 90/10 Nonionic Surfactant', usage_amount: 0.25, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: false, notes: OLD_RECIPE_NOTE },
];

const sameNum = (a, b) => (a == null || b == null ? a == null && b == null : Number(a) === Number(b));
const snapshot = (row) => JSON.parse(JSON.stringify(row));
const parseJson = (v) => (v && typeof v === 'object' ? v : typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : null);

async function hasTables(knex, tables) {
  for (const t of tables) if (!(await knex.schema.hasTable(t))) return false;
  return true;
}

async function writeAudit(knex, action, resourceType, resourceId, metadata) {
  const { recordAuditEvent } = require('../../services/audit-log');
  await recordAuditEvent({
    actor_type: 'system', action, resource_type: resourceType,
    resource_id: String(resourceId), metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
  });
}

function rowFieldsMatch(row, exp) {
  return Boolean(
    row && sameNum(row.usage_amount, exp.usage_amount) && row.usage_unit === exp.usage_unit
    && sameNum(row.usage_per_1000sf, exp.usage_per_1000sf)
    && Boolean(row.is_primary) === Boolean(exp.is_primary)
    && (row.notes || null) === (exp.notes || null)
  );
}

function matchesCanonicalRecipe(rows, idToName) {
  if (rows.length !== EXPECTED_CANONICAL_SPECS.length) return false;
  const byName = new Map(rows.map((r) => [idToName.get(String(r.product_id)), r]));
  return EXPECTED_CANONICAL_SPECS.every((spec) => rowFieldsMatch(byName.get(spec.product), spec));
}

async function unreversedAuditEvents(knex, action, rollbackAction) {
  const events = await knex('audit_log').where({ action }).select('id', 'resource_id', 'metadata');
  const rollbacks = await knex('audit_log').where({ action: rollbackAction }).select('metadata');
  const reversed = new Set(rollbacks.map((r) => String(parseJson(r.metadata)?.from_audit_id)));
  return events.filter((e) => !reversed.has(String(e.id))).reverse();
}

async function upQuarterlyUsage(knex) {
  if (!(await hasTables(knex, ['service_product_usage', 'products_catalog', 'audit_log']))) return;
  if (typeof knex.raw === 'function') await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  const rows = await knex('service_product_usage').where({ service_type: SERVICE_TYPE }).select('*').forUpdate();
  if (!rows.length) return;
  const catalog = await knex('products_catalog').whereIn('id', rows.map((r) => r.product_id)).select('id', 'name');
  const idToName = new Map(catalog.map((c) => [String(c.id), c.name]));
  if (!matchesCanonicalRecipe(rows, idToName)) return;

  const before = rows.map(snapshot);
  const after = [];
  for (const row of rows) {
    const patch = idToName.get(String(row.product_id)) === 'Taurus SC' ? { usage_amount: 1.6, notes: NEW_RECIPE_NOTE } : { notes: NEW_RECIPE_NOTE };
    await knex('service_product_usage').where({ id: row.id }).update(patch);
    after.push(snapshot({ ...row, ...patch }));
  }
  const taurusRow = rows.find((r) => idToName.get(String(r.product_id)) === 'Taurus SC') || rows[0];
  await writeAudit(knex, ACTION, 'service_product_usage', taurusRow.id, { service_type: SERVICE_TYPE, before, after });
}

async function upHideGermanRoachInitial(knex) {
  if (!(await hasTables(knex, ['services', 'audit_log']))) return;
  const row = await knex('services').where({ service_key: 'german_roach_initial' }).select('id', 'service_key', 'customer_visible').forUpdate().first();
  if (!row || row.customer_visible !== true) return;
  await knex('services').where({ id: row.id }).update({ customer_visible: false });
  await writeAudit(knex, SVC_ACTION, 'services', row.id, { service_key: row.service_key, before: { customer_visible: true }, after: { customer_visible: false } });
}

async function downQuarterlyUsage(knex) {
  if (!(await hasTables(knex, ['service_product_usage', 'audit_log']))) return;
  if (typeof knex.raw === 'function') await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  for (const event of await unreversedAuditEvents(knex, ACTION, ROLLBACK_ACTION)) {
    const meta = parseJson(event.metadata) || {};
    const before = Array.isArray(meta.before) ? meta.before : [];
    const after = Array.isArray(meta.after) ? meta.after : [];
    const current = await knex('service_product_usage').where({ service_type: SERVICE_TYPE }).select('*').forUpdate();
    const stillMatches = current.length === after.length && after.every((exp) => {
      const cur = current.find((r) => String(r.id) === String(exp.id));
      return cur && String(cur.product_id) === String(exp.product_id) && rowFieldsMatch(cur, exp);
    });
    if (!stillMatches) continue;
    for (const old of before) {
      await knex('service_product_usage').where({ id: old.id }).update({ usage_amount: old.usage_amount, notes: old.notes });
    }
    await writeAudit(knex, ROLLBACK_ACTION, 'service_product_usage', event.resource_id, { from_audit_id: String(event.id), service_type: SERVICE_TYPE });
  }
}

async function downHideGermanRoachInitial(knex) {
  if (!(await hasTables(knex, ['services', 'audit_log']))) return;
  for (const event of await unreversedAuditEvents(knex, SVC_ACTION, SVC_ROLLBACK_ACTION)) {
    const row = await knex('services').where({ id: event.resource_id }).select('id', 'customer_visible').forUpdate().first();
    if (!row || row.customer_visible !== false) continue;
    await knex('services').where({ id: row.id }).update({ customer_visible: true });
    await writeAudit(knex, SVC_ROLLBACK_ACTION, 'services', row.id, { from_audit_id: String(event.id) });
  }
}

exports.up = async function up(knex) {
  await upQuarterlyUsage(knex);
  await upHideGermanRoachInitial(knex);
};
exports.down = async function down(knex) {
  await downHideGermanRoachInitial(knex);
  await downQuarterlyUsage(knex);
};
Object.assign(exports, { MIGRATION, ACTION, ROLLBACK_ACTION, SVC_ACTION, SVC_ROLLBACK_ACTION, OLD_RECIPE_NOTE, NEW_RECIPE_NOTE });
