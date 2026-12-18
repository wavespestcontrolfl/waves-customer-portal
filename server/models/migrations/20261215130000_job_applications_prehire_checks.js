/** Pre-hire F.S. 768.096 status checklist on job_applications (owner 2026-12-15). No SSNs, DOBs, or PDFs. */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('job_applications'))) return;
  if (await knex.schema.hasColumn('job_applications', 'prehire_checks')) return;
  await knex.schema.alterTable('job_applications', (t) => {
    t.jsonb('prehire_checks').notNullable().defaultTo('{}');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('job_applications'))) return;
  if (!(await knex.schema.hasColumn('job_applications', 'prehire_checks'))) return;
  await knex.schema.alterTable('job_applications', (t) => {
    t.dropColumn('prehire_checks');
  });
};
