/**
 * One name for Google Local Services in admin: "Google LSA" (owner 2026-12-22).
 * Renames the lead source and the synced campaign row that the ads sync created
 * under their old names. A row someone renamed by hand is left alone.
 */
const NAMES = [
  { table: 'lead_sources', column: 'name', scope: { source_type: 'google_lsa' }, from: 'Google Local Services Ads' },
  { table: 'ad_campaigns', column: 'campaign_name', scope: { platform: 'google_lsa' }, from: 'Local Service Ads' },
];
const TO = 'Google LSA';

async function rename(knex, { table, column, scope }, from, to) {
  if (!(await knex.schema.hasTable(table))) return;
  await knex(table).where({ ...scope, [column]: from }).update({ [column]: to, updated_at: knex.fn.now() });
}

exports.up = async function up(knex) {
  for (const entry of NAMES) await rename(knex, entry, entry.from, TO);
};

exports.down = async function down(knex) {
  for (const entry of NAMES) await rename(knex, entry, TO, entry.from);
};
