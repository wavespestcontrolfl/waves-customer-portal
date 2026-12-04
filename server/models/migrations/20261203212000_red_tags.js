exports.up = async function up(knex) {
  await knex.schema.createTable('red_tags', (table) => {
    table.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    table.string('tag_code', 64).notNullable().unique();
    table.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
    table.uuid('product_id').notNullable().references('id').inTable('products_catalog').onDelete('RESTRICT');
    table.uuid('vendor_id').references('id').inTable('vendors').onDelete('SET NULL');
    table.string('branch_store_id', 32);
    table.string('branch_label', 120);
    table.decimal('pack_quantity', 12, 4).notNullable();
    table.string('pack_unit', 40).notNullable();
    table.string('pack_label', 80);
    table.integer('max_unit_price_cents');
    table.boolean('auto_order_eligible').notNullable().defaultTo(false);
    table.string('state', 24).notNullable().defaultTo('on_bottle');
    table.timestamp('last_pulled_at', { useTz: true });
    table.timestamp('last_rearmed_at', { useTz: true });
    table.boolean('active').notNullable().defaultTo(true);
    table.text('notes');
    table.timestamps(true, true);

    table.index(['technician_id', 'active']);
    table.index(['product_id', 'active']);
  });

  await knex.raw(`
    ALTER TABLE red_tags
      ADD CONSTRAINT red_tags_state_check
      CHECK (state IN ('on_bottle', 'pulled', 'ordered'))
  `);
  await knex.raw(`
    ALTER TABLE red_tags
      ADD CONSTRAINT red_tags_pack_quantity_check
      CHECK (pack_quantity > 0)
  `);
  await knex.raw(`
    ALTER TABLE red_tags
      ADD CONSTRAINT red_tags_max_unit_price_check
      CHECK (max_unit_price_cents IS NULL OR max_unit_price_cents >= 0)
  `);

  await knex.schema.alterTable('product_restock_requests', (table) => {
    table.uuid('red_tag_id').references('id').inTable('red_tags').onDelete('SET NULL');
  });

  await knex.raw(`
    CREATE UNIQUE INDEX product_restock_requests_red_tag_live_uniq
      ON product_restock_requests (red_tag_id)
      WHERE status IN ('open', 'ordered') AND red_tag_id IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS product_restock_requests_red_tag_live_uniq');
  await knex.schema.alterTable('product_restock_requests', (table) => {
    table.dropColumn('red_tag_id');
  });
  await knex.schema.dropTableIfExists('red_tags');
};
