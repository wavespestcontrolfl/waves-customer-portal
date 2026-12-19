'use strict';

exports.up = async function up(knex) {
  await knex.schema.createTable('estimate_walkthrough_photos', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('estimate_id').notNullable().references('id').inTable('estimates').onDelete('CASCADE');
    table.uuid('customer_id').nullable();
    table.integer('lead_changes').nullable();
    table.text('address_snapshot').notNullable();
    table.text('s3_key').notNullable();
    table.string('service_key', 48).notNullable().defaultTo('general');
    table.integer('sort_order').notNullable().defaultTo(0);
    table.string('title', 120).notNullable().defaultTo('');
    table.string('finding', 400).notNullable().defaultTo('');
    table.string('protocol_note', 400).notNullable().defaultTo('');
    table.boolean('ai_generated').notNullable().defaultTo(false);
    table.string('ai_model', 64).nullable();
    table.timestamp('reviewed_at', { useTz: true }).nullable();
    table.boolean('visible_to_customer').notNullable().defaultTo(true);
    table.uuid('created_by').nullable();
    table.timestamps(true, true);

    table.index(['estimate_id', 'sort_order', 'created_at'], 'idx_est_walkthrough_photos_est_order');
  });

  await knex.schema.createTable('estimate_walkthrough_snapshots', (table) => {
    table.uuid('estimate_id').primary().references('id').inTable('estimates').onDelete('CASCADE');
    table.uuid('customer_id').nullable();
    table.integer('lead_changes').nullable();
    table.text('address').notNullable();
    table.jsonb('snapshot').notNullable();
    table.timestamp('delivered_at', { useTz: true }).notNullable();
    table.timestamp('frozen_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('estimate_walkthrough_ai_runs', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.uuid('estimate_id').notNullable().references('id').inTable('estimates').onDelete('CASCADE');
    table.string('run_date_et', 10).notNullable();
    table.string('model', 64).notNullable();
    table.integer('photo_count').notNullable().defaultTo(0);
    table.string('status', 24).notNullable().defaultTo('started');
    table.uuid('created_by').nullable();
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

    table.index(['estimate_id', 'created_at'], 'idx_est_walkthrough_ai_runs_est');
    table.index(['run_date_et'], 'idx_est_walkthrough_ai_runs_date');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('estimate_walkthrough_ai_runs');
  await knex.schema.dropTableIfExists('estimate_walkthrough_snapshots');
  await knex.schema.dropTableIfExists('estimate_walkthrough_photos');
};
