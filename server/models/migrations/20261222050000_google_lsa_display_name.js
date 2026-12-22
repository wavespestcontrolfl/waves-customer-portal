/**
 * One name for Google Local Services in admin: "Google LSA" (owner 2026-12-22).
 * Renames the lead source and the synced campaign row that the ads sync created
 * under their old names. A row someone renamed by hand is left alone.
 */
const RENAMES = [
  { table: 'lead_sources', column: 'name', scope: { source_type: 'google_lsa' }, from: 'Google Local Services Ads' },
  { table: 'ad_campaigns', column: 'campaign_name', scope: { platform: 'google_lsa' }, from: 'Local Service Ads' },
];

exports.up = async function up(knex) {
  for (const { table, column, scope, from } of RENAMES) {
    if (!(await knex.schema.hasTable(table))) continue;
    await knex(table).where({ ...scope, [column]: from }).update({ [column]: 'Google LSA', updated_at: knex.fn.now() });
  }
};

// Documented no-op: a rollback cannot tell the rows this renamed from a row
// staff named "Google LSA" themselves, and the name is display only.
exports.down = async function down() {};
