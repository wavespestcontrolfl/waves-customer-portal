// Where a check_deposits row came from (owner 2026-12-24 "fix checks"): 'record_check' = the Record check window (the only writer
// until now, so existing rows keep it); 'invoice_payment' = written by itself when a bill is marked paid by check. The hourly bank
// matcher and Undo treat the two differently (services/check-deposit-auto.js). check_deposit_orphans.not_these_check_ids = the checks a
// person said a deposit is not.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('check_deposits'))) return;
  if (await knex.schema.hasColumn('check_deposits', 'source')) return;
  await knex.schema.alterTable('check_deposits', (t) => { t.string('source', 24).notNullable().defaultTo('record_check'); });
  await knex.raw("ALTER TABLE check_deposits ADD CONSTRAINT check_deposits_source_check CHECK (source IN ('record_check', 'invoice_payment'))");
  await knex.schema.alterTable('check_deposit_orphans', (t) => { t.jsonb('not_these_check_ids').notNullable().defaultTo('[]'); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('check_deposits'))) return;
  if (!(await knex.schema.hasColumn('check_deposits', 'source'))) return;
  const [{ count }] = await knex('check_deposits').where({ source: 'invoice_payment' }).count('* as count');
  if (Number(count) > 0) throw new Error(`cannot roll back: ${count} automatic check row(s) exist`);
  await knex.schema.alterTable('check_deposits', (t) => { t.dropColumn('source'); });
  await knex.schema.alterTable('check_deposit_orphans', (t) => { t.dropColumn('not_these_check_ids'); });
};
