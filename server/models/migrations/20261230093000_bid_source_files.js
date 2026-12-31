// The files SAM.gov lists on a bid's notice: [{ id, name }] (server/services/bid-desk/sam-files.js). Only their ids and
// names are kept; Draft downloads them when it reads. Null for a bid from an email.
const TABLE = 'bid_opportunities';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || (await knex.schema.hasColumn(TABLE, 'source_files'))) return;
  await knex.schema.alterTable(TABLE, (table) => { table.jsonb('source_files'); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasColumn(TABLE, 'source_files'))) return;
  await knex.schema.alterTable(TABLE, (table) => { table.dropColumn('source_files'); });
};
