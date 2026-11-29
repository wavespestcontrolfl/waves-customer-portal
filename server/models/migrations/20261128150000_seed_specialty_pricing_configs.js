/**
 * Seed DB-authoritative `pricing_config` rows for Termite Foam, Lawn Plugging,
 * Lawn Top Dressing, and Lawn Dethatching (owner 2026-11-28 estimator audit).
 *
 * Values match existing `constants.js` defaults so live prices do not move on
 * deploy, while allowing Pricing Logic edits without a code deploy.
 */
const MIGRATION_TAG = 'migration:20261128150000';
const SEED_ROWS = Object.freeze([
  {
    config_key: 'onetime_foam',
    name: 'Termite Foam Treatment',
    category: 'one_time',
    sort_order: 15,
    data: {
      can_cost: 39.08,
      bits_cost: 8,
      floor: 0,
      margin_divisor: 0.45,
      link_container_costs_to_catalog: true,
      recurring_multipliers: { quarterly: 0.90, bimonthly: 0.85, monthly: 0.80 },
    },
  },
  {
    config_key: 'onetime_plugging',
    name: 'Lawn Plugging Service',
    category: 'one_time',
    sort_order: 16,
    data: {
      cost_per_plug: 1.715,
      plugs_per_tray: 64,
      labor_per_plugs: 150,
      margin_divisor: 0.55,
      floor: 250,
    },
  },
  {
    config_key: 'onetime_topdress',
    name: 'Lawn Top Dressing Service',
    category: 'one_time',
    sort_order: 17,
    data: {
      eighth_sand_rate: 4.09,
      eighth_delivery_rate: 2.62,
      eighth_margin_divisor: 0.40,
      eighth_floor: 250,
      quarter_sand_rate: 4.09,
      quarter_delivery_rate: 5.24,
      quarter_margin_divisor: 0.35,
      quarter_floor: 450,
    },
  },
  {
    config_key: 'onetime_dethatch',
    name: 'Lawn Dethatching Service',
    category: 'one_time',
    sort_order: 18,
    data: {
      floor: 150,
      margin_divisor: 0.40,
      material_per_1k: 2.10,
      equip_cost: 27.91,
    },
  },
]);

exports.up = async function (knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasTable('pricing_config'))) return;
    const hasAudit = await trx.schema.hasTable('pricing_config_audit');
    for (const seed of SEED_ROWS) {
      const existing = await trx('pricing_config').where({ config_key: seed.config_key }).forUpdate().first();
      if (existing) continue;
      const serialized = JSON.stringify(seed.data);
      await trx('pricing_config').insert({
        config_key: seed.config_key,
        name: seed.name,
        category: seed.category,
        sort_order: seed.sort_order,
        data: serialized,
        updated_at: trx.fn.now(),
      });
      if (hasAudit) {
        await trx('pricing_config_audit').insert({
          config_key: seed.config_key,
          old_value: null,
          new_value: serialized,
          changed_by: MIGRATION_TAG,
          reason: `Seed ${seed.config_key} defaults (owner 2026-11-28 estimator audit)`,
        });
      }
    }
  });
};

function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

exports.down = async function (knex) {
  await knex.transaction(async (trx) => {
    if (!(await trx.schema.hasTable('pricing_config'))) return;
    // Require audit proof of ownership before deleting any row on rollback.
    if (!(await trx.schema.hasTable('pricing_config_audit'))) return;
    for (const seed of SEED_ROWS) {
      const existing = await trx('pricing_config').where({ config_key: seed.config_key }).forUpdate().first();
      if (!existing) continue;
      const audit = await trx('pricing_config_audit')
        .where({ config_key: seed.config_key, changed_by: MIGRATION_TAG })
        .first();
      if (!audit) continue;
      const current = typeof existing.data === 'string' ? JSON.parse(existing.data) : existing.data;
      if (!deepEqual(current, seed.data)) continue;
      await trx('pricing_config').where({ config_key: seed.config_key }).del();
    }
  });
};
