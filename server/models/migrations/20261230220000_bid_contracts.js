/**
 * bid_contracts: the lawn and pest contracts other companies hold (Bids > Contracts), typed in by the office, so Waves asks
 * about the next bid before it goes out. ends_on is the end of the current term. asked_step and asked_at record the last email
 * sent for that term; a new end date clears them. asked_unsure: Gmail has not
 * confirmed that email, so it may or may not have gone out (server/services/bid-desk/contracts.js).
 */
const TABLE = 'bid_contracts';

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('name', 200).notNullable();
    t.string('buyer', 200).notNullable();
    t.string('holder', 200);
    t.decimal('yearly_price', 12, 2);
    t.date('ends_on').notNullable();
    t.integer('renewals_left').notNullable().defaultTo(0);
    t.string('email', 254);
    t.boolean('is_hoa').notNullable().defaultTo(false);
    t.string('asked_step', 10);
    t.timestamp('asked_at', { useTz: true });
    t.boolean('asked_unsure').notNullable().defaultTo(false);
    t.timestamps(true, true);
    t.index('ends_on');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
