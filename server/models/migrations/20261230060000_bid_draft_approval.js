'use strict';

// Approve on a bid draft: who approved it, when, and the fingerprint of the packet they approved. The packet itself is never
// stored: it is built again from the same draft and kit, and an approval counts only while the fingerprint still matches.
const TABLE = 'bid_drafts';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || (await knex.schema.hasColumn(TABLE, 'approved_packet'))) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.string('approved_packet', 64).nullable();
    t.timestamp('approved_at', { useTz: true }).nullable();
    t.uuid('approved_by').nullable();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasColumn(TABLE, 'approved_packet'))) return;
  await knex.schema.alterTable(TABLE, (t) => t.dropColumns('approved_packet', 'approved_at', 'approved_by'));
};
