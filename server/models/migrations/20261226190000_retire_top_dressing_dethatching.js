// Lawn top dressing and dethatching are no longer sold (owner 2026-12-26: "I don't think we're doing top
// dressing, and we probably need to remove this from the code completely", then "We also don't do dehatching").
//
// The service rows stay for the records that point at them, switched off and hidden. The price rows go: nothing
// reads them any more. down() puts back exactly what was there (read from production 2026-12-26).

const TAG = 'migration:20261226190000';
const SERVICES = Object.freeze([
  { service_key: 'top_dressing', was: { is_active: true, customer_visible: true, public_quote_selectable: false } },
  { service_key: 'dethatching', was: { is_active: true, customer_visible: true, public_quote_selectable: true } },
]);
const CONFIG_ROWS = Object.freeze([
  {
    config_key: 'onetime_topdress',
    name: 'Lawn Top Dressing Service',
    category: 'one_time',
    sort_order: 17,
    data: {
      eighth_sand_rate: 4.09,
      eighth_delivery_rate: 2.62,
      eighth_margin_divisor: 0.4,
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
    data: { floor: 150, margin_divisor: 0.4, material_per_1k: 2.1, equip_cost: 27.91 },
  },
]);

async function audit(knex, configKey, oldValue, newValue, reason) {
  if (!(await knex.schema.hasTable('pricing_config_audit'))) return;
  await knex('pricing_config_audit').insert({
    config_key: configKey,
    old_value: oldValue && JSON.stringify(oldValue),
    new_value: newValue && JSON.stringify(newValue),
    changed_by: TAG,
    reason,
  });
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('services')) {
    await knex('services').whereIn('service_key', SERVICES.map((s) => s.service_key))
      .update({ is_active: false, customer_visible: false, public_quote_selectable: false, updated_at: knex.fn.now() });
  }
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  for (const { config_key: key } of CONFIG_ROWS) {
    const row = await knex('pricing_config').where({ config_key: key }).first();
    if (!row) continue;
    await knex('pricing_config').where({ config_key: key }).del();
    await audit(knex, key, typeof row.data === 'string' ? JSON.parse(row.data) : row.data, null, 'No longer sold (owner 2026-12-26)');
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('services')) {
    for (const { service_key: key, was } of SERVICES) {
      await knex('services').where({ service_key: key }).update({ ...was, updated_at: knex.fn.now() });
    }
  }
  if (!(await knex.schema.hasTable('pricing_config'))) return;
  for (const row of CONFIG_ROWS) {
    if (await knex('pricing_config').where({ config_key: row.config_key }).first()) continue;
    await knex('pricing_config').insert({ ...row, data: JSON.stringify(row.data), updated_at: knex.fn.now() });
    await audit(knex, row.config_key, null, row.data, 'Rollback: price row restored');
  }
};
