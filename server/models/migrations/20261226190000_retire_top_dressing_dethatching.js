// Lawn top dressing and dethatching are no longer sold (owner 2026-12-26: "I don't think we're doing top
// dressing, and we probably need to remove this from the code completely", then "We also don't do dehatching").
//
// The service rows stay for the records that point at them, switched off and hidden. The price rows go: nothing
// reads them any more. up() writes each row it changes to pricing_config_audit first, and down() puts back
// exactly those rows: a row that was already missing, or already off, stays that way.

const TAG = 'migration:20261226190000';
const REMOVED = 'No longer sold (owner 2026-12-26)';
const RESTORED = 'Rollback: restored';
const SERVICES = ['top_dressing', 'dethatching'];
const FLAGS = ['is_active', 'customer_visible', 'public_quote_selectable'];
const CONFIGS = ['onetime_topdress', 'onetime_dethatch'];

const record = (knex, key, reason, { from = null, to = null }) => knex('pricing_config_audit').insert({
  config_key: key,
  old_value: from && JSON.stringify(from),
  new_value: to && JSON.stringify(to),
  changed_by: TAG,
  reason,
});

// What the latest up() removed under this key, unless a down() already put it back.
async function removedValue(knex, key) {
  const last = await knex('pricing_config_audit').where({ config_key: key, changed_by: TAG }).orderBy('id', 'desc').first();
  return last && last.reason === REMOVED ? JSON.parse(last.old_value) : null;
}

exports.up = async function up(knex) {
  for (const key of SERVICES) {
    const row = await knex('services').where({ service_key: key }).first(FLAGS);
    if (!row || !FLAGS.some((flag) => row[flag])) continue;
    await record(knex, `service:${key}`, REMOVED, { from: row });
    await knex('services').where({ service_key: key })
      .update({ is_active: false, customer_visible: false, public_quote_selectable: false, updated_at: knex.fn.now() });
  }
  for (const key of CONFIGS) {
    const row = await knex('pricing_config').where({ config_key: key }).first();
    if (!row) continue;
    await record(knex, key, REMOVED, { from: row });
    await knex('pricing_config').where({ config_key: key }).del();
  }
};

exports.down = async function down(knex) {
  for (const key of SERVICES) {
    const was = await removedValue(knex, `service:${key}`);
    if (!was) continue;
    await knex('services').where({ service_key: key }).update({ ...was, updated_at: knex.fn.now() });
    await record(knex, `service:${key}`, RESTORED, { to: was });
  }
  for (const key of CONFIGS) {
    const was = await removedValue(knex, key);
    if (!was) continue;
    const data = typeof was.data === 'string' ? was.data : JSON.stringify(was.data);
    await knex('pricing_config').insert({ ...was, data }).onConflict('config_key').ignore();
    await record(knex, key, RESTORED, { to: was });
  }
};
