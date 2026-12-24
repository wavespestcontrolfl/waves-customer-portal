/**
 * SOP on the job (owner 2026-12-21): which SOP revision applied on each completed visit, and "this step is wrong" reports.
 *
 *   sop_revisions        the wording of one SOP revision, kept once. The revision is the one printed on the SOP and its PDF
 *                        (services/protocol-service-library.js), so "Rev 1a2b3c4d5e" can still be read after the SOP changes.
 *   visit_sops           one row per completed visit. No revision means no SOP applied, and `reason` says why. A visit finished
 *                        before this table existed has no row: nothing is filled in afterwards.
 *   sop_step_reports     a technician's report about one step. Closing a report never edits an SOP.
 *
 * A pushed migration is frozen. The down drops only what this file added.
 */
exports.up = async function up(knex) {
  if (!await knex.schema.hasTable('sop_revisions')) {
    await knex.schema.createTable('sop_revisions', (t) => {
      t.text('revision').primary();
      t.text('service_name').notNullable();
      t.jsonb('content').notNullable();
      t.timestamp('first_used_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
  }
  if (!await knex.schema.hasTable('visit_sops')) {
    await knex.schema.createTable('visit_sops', (t) => {
      t.uuid('scheduled_service_id').primary().references('id').inTable('scheduled_services').onDelete('CASCADE');
      t.text('revision').nullable().references('revision').inTable('sop_revisions').onDelete('RESTRICT');
      t.text('reason').nullable();
      t.timestamp('saved_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
    await knex.raw('ALTER TABLE visit_sops ADD CONSTRAINT visit_sops_revision_or_reason_check CHECK ((revision IS NULL) <> (reason IS NULL))');
  }
  if (!await knex.schema.hasTable('sop_step_reports')) {
    await knex.schema.createTable('sop_step_reports', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('technician_id').nullable().references('id').inTable('technicians').onDelete('SET NULL');
      t.uuid('scheduled_service_id').nullable().references('id').inTable('scheduled_services').onDelete('SET NULL');
      t.text('revision').notNullable().references('revision').inTable('sop_revisions').onDelete('RESTRICT');
      t.text('step').notNullable();
      t.text('note').notNullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('closed_at', { useTz: true }).nullable();
      t.uuid('closed_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
      t.text('outcome').nullable();
    });
    await knex.raw('CREATE INDEX sop_step_reports_open_idx ON sop_step_reports (created_at) WHERE closed_at IS NULL');
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('sop_step_reports');
  await knex.schema.dropTableIfExists('visit_sops');
  await knex.schema.dropTableIfExists('sop_revisions');
};
