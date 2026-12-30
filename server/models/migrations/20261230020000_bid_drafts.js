/**
 * Bid drafting, first part (GATE_BID_DRAFT, dark; owner 2026-12-30): what was read from a bid's documents, one row per bid.
 *
 *   status        'reading' while the documents are being read, then 'ready' or 'failed'
 *   read_id       names one read; a late answer from an older read is never saved, and a typed answer names the read it was typed on
 *   result        { documents, requirements, rules } from the last read that worked; a failed read leaves it alone
 *   answers       what the operator typed, by requirement id: { [id]: { value, label } }; kept through a new read
 *   error         why the last read failed, in the words the page shows
 *
 * No file is stored and no tax ID ever is (the service screens both). down() drops the table.
 */
const TABLE = 'bid_drafts';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  if (!(await knex.schema.hasTable('bid_opportunities'))) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('bid_id').primary().references('id').inTable('bid_opportunities').onDelete('CASCADE');
    t.string('status', 12).notNullable();
    t.uuid('read_id').notNullable();
    t.timestamp('started_at', { useTz: true }).notNullable();
    t.timestamp('read_at', { useTz: true }).nullable();
    t.jsonb('result').nullable();
    t.jsonb('answers').notNullable().defaultTo('{}');
    t.text('error').nullable();
    t.uuid('requested_by').nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.check("status IN ('reading', 'ready', 'failed')", [], 'bid_drafts_status_check');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
