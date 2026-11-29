/**
 * Seed Bora-Care attic v2 pricing levers into `pricing_config.onetime_boracare`.
 *
 * Owner decision 2026-11-28 ("yes"): Bora-Care attic v2 adds Curative (1:1) vs
 * Preventative (5:1) pricing, attic peak height (<=6 ft 3.5x vs >6 ft 4.5x wood
 * surface), attic difficulty (+40% labor), and FlowZone tank-refill labor behind
 * dark GATE_BORACARE_ATTIC_V2. Seeding the keys into `onetime_boracare` lets
 * admins tune any V2 factor in Pricing Logic without a deploy while preserving
 * existing admin-set values and keeping saved quotes on their stamped knobs.
 */
const CONFIG_KEY = 'onetime_boracare';
const MIGRATION_TAG = 'migration:20261128140000';
const V2_DEFAULTS = Object.freeze({
  finished_sqft_per_gal: 400,
  wood_multiplier_standard: 3.5,
  wood_multiplier_tall: 4.5,
  solution_parts_curative: 2,
  solution_parts_preventative: 6,
  difficulty_labor_multiplier: 1.4,
  tank_size_gal: 4,
  base_tank_count: 3,
  refill_hrs_per_tank: 0.25,
  max_labor_hrs_standard: 8,
  max_labor_hrs_multiday: 12,
});
const UP_REASON = 'Seed Bora-Care attic v2 pricing factors (owner 2026-11-28, gated behind GATE_BORACARE_ATTIC_V2)';
const DOWN_REASON = 'Revert Bora-Care attic v2 pricing factors';

async function loadRowLocked(trx) {
  if (!(await trx.schema.hasTable('pricing_config'))) return null;
  const row = await trx('pricing_config').where({ config_key: CONFIG_KEY }).forUpdate().first();
  if (!row) return null;
  const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
  if (!data || typeof data !== 'object') return null;
  return { row, data };
}

async function save(trx, oldData, newData, reason) {
  await trx('pricing_config')
    .where({ config_key: CONFIG_KEY })
    .update({ data: JSON.stringify(newData), updated_at: trx.fn.now() });
  if (await trx.schema.hasTable('pricing_config_audit')) {
    await trx('pricing_config_audit').insert({
      config_key: CONFIG_KEY,
      old_value: JSON.stringify(oldData),
      new_value: JSON.stringify(newData),
      changed_by: MIGRATION_TAG,
      reason,
    });
  }
}

exports.up = async function (knex) {
  await knex.transaction(async (trx) => {
    const loaded = await loadRowLocked(trx);
    if (!loaded) return;
    const { data } = loaded;
    const keys = Object.keys(V2_DEFAULTS);
    if (keys.every((k) => data[k] !== undefined)) return;
    const newData = { ...data };
    for (const k of keys) {
      if (newData[k] === undefined) newData[k] = V2_DEFAULTS[k];
    }
    await save(trx, data, newData, UP_REASON);
  });
};

function parseJsonObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

exports.down = async function (knex) {
  await knex.transaction(async (trx) => {
    const loaded = await loadRowLocked(trx);
    if (!loaded) return;
    const { data } = loaded;
    let insertedKeys = null;
    if (await trx.schema.hasTable('pricing_config_audit')) {
      const audit = await trx('pricing_config_audit')
        .where({ config_key: CONFIG_KEY, changed_by: MIGRATION_TAG })
        .orderBy('id', 'desc')
        .first();
      if (!audit) return;
      const before = parseJsonObj(audit.old_value) || {};
      insertedKeys = Object.keys(V2_DEFAULTS).filter((k) => before[k] === undefined);
    } else {
      insertedKeys = Object.keys(V2_DEFAULTS);
    }
    const toDelete = insertedKeys.filter((k) => data[k] === V2_DEFAULTS[k]);
    if (!toDelete.length) return;
    const newData = { ...data };
    for (const k of toDelete) delete newData[k];
    await save(trx, data, newData, DOWN_REASON);
  });
};
