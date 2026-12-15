'use strict';

/**
 * Per-property preference overrides for multi-home accounts (owner 2026-12-04).
 *
 * Keeps `property_preferences` (customer_id UNIQUE) untouched for primary homes,
 * watering emails, triggers, and existing ON CONFLICT (customer_id) writers.
 * Secondary homes store copy-on-write overrides here, keyed by property_id with
 * a composite FK (property_id, customer_id) -> customer_properties(id, customer_id)
 * and NO ACTION on delete (never silently drops gate codes or pet warnings).
 */
exports.up = async function up(knex) {
  await knex.raw("SET LOCAL lock_timeout = '5s'");
  await knex.raw(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'customer_properties'::regclass
          AND conname = 'customer_properties_id_customer_id_uniq'
      ) THEN
        ALTER TABLE customer_properties
          ADD CONSTRAINT customer_properties_id_customer_id_uniq UNIQUE (id, customer_id);
      END IF;
    END $$;
  `);

  const exists = await knex.schema.hasTable('property_preference_overrides');
  if (!exists) {
    await knex.schema.createTable('property_preference_overrides', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('property_id').notNullable().unique();
      t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
      t.jsonb('overrides').notNullable().defaultTo(knex.raw("'{}'::jsonb"));
      t.timestamps(true, true);
      t.foreign(['property_id', 'customer_id'], 'property_pref_overrides_prop_cust_fk')
        .references(['id', 'customer_id'])
        .inTable('customer_properties')
        .onUpdate('CASCADE');
    });
    await knex.raw('CREATE INDEX IF NOT EXISTS idx_property_pref_overrides_customer ON property_preference_overrides (customer_id)');
  }
};

exports.down = async function down(knex) {
  await knex.raw("SET LOCAL lock_timeout = '5s'");
  await knex.schema.dropTableIfExists('property_preference_overrides');
  await knex.raw('ALTER TABLE customer_properties DROP CONSTRAINT IF EXISTS customer_properties_id_customer_id_uniq');
};
