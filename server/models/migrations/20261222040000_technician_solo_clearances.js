/**
 * Cleared to work alone, per technician and service family (Compliance > Work alone). Owner 2026-12-21.
 *
 * Append-only: one row per decision ('cleared' or 'undone'), and the newest row is the answer, so an undo keeps its history.
 * Display and warning only. Nothing that schedules, dispatches or closes a visit may read this table; the auto-dispatch
 * ledger is technician_capabilities, a different table (technician-solo-clearance.test.js holds that line).
 *
 * A pushed migration is frozen. The down drops only what this file added.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('technician_solo_clearances')) return;
  await knex.schema.createTable('technician_solo_clearances', (t) => {
    t.bigIncrements('id');
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
    t.text('service_family').notNullable();
    t.text('decision').notNullable();
    t.text('note').notNullable();
    t.uuid('decided_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    t.timestamp('decided_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['technician_id', 'service_family', 'id'], 'technician_solo_clearances_latest_idx');
  });
  await knex.raw("ALTER TABLE technician_solo_clearances ADD CONSTRAINT technician_solo_clearances_decision_check CHECK (decision IN ('cleared', 'undone'))");
  await knex.raw("ALTER TABLE technician_solo_clearances ADD CONSTRAINT technician_solo_clearances_family_check CHECK (service_family IN ('pest', 'rodent', 'termite', 'mosquito', 'lawn', 'tree_shrub'))");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('technician_solo_clearances');
};
