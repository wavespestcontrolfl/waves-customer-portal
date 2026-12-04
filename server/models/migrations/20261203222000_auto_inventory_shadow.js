exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('auto_inventory_truck_sku_state'))) {
    await knex.schema.createTable('auto_inventory_truck_sku_state', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
      table.uuid('product_id').notNullable().references('id').inTable('products_catalog').onDelete('CASCADE');
      table.string('stream', 24).notNullable().defaultTo('base_pest');
      table.decimal('pack_size_units', 12, 4).notNullable();
      table.string('pack_unit', 40).notNullable();
      table.decimal('protocol_rate_per_unit', 12, 4).notNullable();
      table.decimal('calibrated_rate_per_unit', 12, 4).notNullable();
      table.decimal('estimated_containers', 10, 4).notNullable().defaultTo(1);
      table.boolean('clamp_paused').notNullable().defaultTo(false);
      table.text('clamp_reason');
      table.timestamp('last_receipt_at', { useTz: true });
      table.timestamp('last_evaluated_at', { useTz: true });
      table.timestamps(true, true);
      table.unique(['technician_id', 'product_id', 'stream'], { indexName: 'auto_inv_truck_sku_uniq' });
      table.index(['product_id', 'stream']);
    });
    await knex.raw(`
      ALTER TABLE auto_inventory_truck_sku_state
        ADD CONSTRAINT auto_inv_state_stream_check CHECK (stream IN ('base_pest', 'termite_job', 'lawn_bulk')),
        ADD CONSTRAINT auto_inv_state_pack_pos_check CHECK (pack_size_units > 0),
        ADD CONSTRAINT auto_inv_state_rates_pos_check CHECK (protocol_rate_per_unit > 0 AND calibrated_rate_per_unit > 0)
    `);
  }
  if (!(await knex.schema.hasTable('auto_inventory_shadow_runs'))) {
    await knex.schema.createTable('auto_inventory_shadow_runs', (table) => {
      table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      table.date('run_date').notNullable();
      table.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
      table.uuid('product_id').notNullable().references('id').inTable('products_catalog').onDelete('CASCADE');
      table.string('stream', 24).notNullable().defaultTo('base_pest');
      table.decimal('estimated_containers', 10, 4).notNullable();
      table.decimal('projected_demand_containers', 10, 4).notNullable();
      table.integer('recommended_containers').notNullable().defaultTo(0);
      table.boolean('ceiling_capped').notNullable().defaultTo(false);
      table.boolean('clamp_tripped').notNullable().defaultTo(false);
      table.integer('estimated_spend_cents');
      table.integer('suggested_weekly_cap_cents');
      table.string('branch_store_id', 32);
      table.jsonb('reasons').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.unique(['run_date', 'technician_id', 'product_id', 'stream'], { indexName: 'auto_inv_shadow_run_uniq' });
      table.index(['run_date']);
      table.index(['technician_id', 'product_id', 'run_date']);
    });
    await knex.raw(`
      ALTER TABLE auto_inventory_shadow_runs
        ADD CONSTRAINT auto_inv_shadow_stream_check CHECK (stream IN ('base_pest', 'termite_job', 'lawn_bulk')),
        ADD CONSTRAINT auto_inv_shadow_rec_range_check CHECK (recommended_containers >= 0 AND recommended_containers <= 3)
    `);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('auto_inventory_shadow_runs');
  await knex.schema.dropTableIfExists('auto_inventory_truck_sku_state');
};
