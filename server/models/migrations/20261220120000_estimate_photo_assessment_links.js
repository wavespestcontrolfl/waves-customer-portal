'use strict';

// A photo assessment attached to its customer's estimate (GATE_ASSESSMENT_ESTIMATE_PAGE, owner 2026-12-20, dark by
// default). One row per estimate: which assessment staff attached and who attached it, then the customer copy the
// estimate's last real send froze (snapshot, with that handoff's time). Modeled on estimate_walkthrough_snapshots.
// assessment_id has no foreign key: it names a lawn_diagnostics or a pest_identifications row, by assessment_type.
const TABLE = 'estimate_photo_assessment_links';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (table) => {
    table.uuid('estimate_id').primary().references('id').inTable('estimates').onDelete('CASCADE');
    table.string('assessment_type', 16).notNullable();
    table.uuid('assessment_id').notNullable();
    table.uuid('attached_by').nullable();
    table.uuid('customer_id').nullable();
    table.text('address').nullable();
    table.jsonb('snapshot').nullable();
    table.timestamp('delivered_at', { useTz: true }).nullable();
    table.timestamp('frozen_at', { useTz: true }).nullable();
    table.timestamps(true, true);

    table.index(['assessment_type', 'assessment_id'], 'idx_est_photo_assessment_links_assessment');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
