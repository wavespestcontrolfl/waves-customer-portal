/**
 * walkup_link_texts: one row per quote link a person asked for by typing their own number on a staff phone
 * (GATE_WALKUP_LINK_TEXT, services/walkup-link-text.js). It is the claim that stops a second text, the record of what
 * they agreed to, and who showed them the screen. technician_id is empty when an admin did: that credits nobody.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('walkup_link_texts')) return;
  await knex.schema.createTable('walkup_link_texts', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.text('phone').notNullable(); // E.164
    t.uuid('requested_by').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
    t.uuid('technician_id').nullable().references('id').inTable('technicians').onDelete('RESTRICT');
    t.text('consent_text').notNullable();
    t.text('outcome').notNullable().defaultTo('claimed'); // claimed (also: no clear answer) | sent | failed
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('sent_at', { useTz: true }).nullable();
    t.index(['phone', 'created_at'], 'idx_walkup_link_texts_phone_created');
    t.index(['requested_by', 'created_at'], 'idx_walkup_link_texts_staff_created');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('walkup_link_texts');
};
