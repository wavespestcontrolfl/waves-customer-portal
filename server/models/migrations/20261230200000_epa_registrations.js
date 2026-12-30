/**
 * epa_registrations: what EPA's free database says about products we do not carry, kept so each is read once. The price check
 * looks there for the same ingredients at the same strength (server/services/price-scan/new-products.js, owner 2026-12-30).
 *
 * listed_pcs: the EPA ingredient codes whose list names it. listed_at: the last time a list did; one no longer listed is not
 * offered. asked_at: the last time its price was searched for, so the longest waiting goes first. facts: its record as read (null when EPA has none). offers: the cheapest shop prices found, leads only.
 * No row here is a catalog product, an approval or a price we pay.
 */
const TABLE = 'epa_registrations';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.string('registration', 20).primary();
    t.specificType('listed_pcs', 'text[]').notNullable().defaultTo('{}');
    t.timestamp('listed_at', { useTz: true });
    t.jsonb('facts');
    t.timestamp('facts_read_at', { useTz: true });
    t.timestamp('asked_at', { useTz: true });
    t.jsonb('offers');
    t.timestamp('offers_at', { useTz: true });
    t.index('listed_pcs', 'epa_registrations_listed_pcs_index', 'gin');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
