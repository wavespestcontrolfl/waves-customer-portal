'use strict';

/**
 * The Margins screen as it stood each morning (services/real-margin-checks.js): one row per day, month and service, for the last
 * three months. The screen is worked out fresh every time it opens, so without this nobody can see that a finished month moved.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('service_margin_days')) return;
  await knex.schema.createTable('service_margin_days', (t) => {
    t.date('day').notNullable();
    t.string('month', 7).notNullable(); // YYYY-MM
    t.string('service_key', 40).notNullable(); // real-margins.js SERVICES, returns or assessments
    t.integer('visits').notNullable();
    t.decimal('billed', 12, 2).notNullable();
    t.decimal('products', 12, 2).notNullable();
    t.decimal('other', 12, 2).notNullable();
    t.decimal('yours_cost', 12, 2); // null = no cost card to price it with
    t.decimal('buyer_cost', 12, 2);
    t.decimal('buyer_rate', 8, 2).notNullable();
    t.timestamp('saved_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.primary(['day', 'month', 'service_key']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('service_margin_days');
};
