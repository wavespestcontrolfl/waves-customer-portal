/**
 * Walk-up tech intake & consent ledger (`tech_walkup_intakes`) + daily per-tech
 * property lookup cap counter (`tech_property_lookup_daily`).
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tech_walkup_intakes'))) {
    await knex.schema.createTable('tech_walkup_intakes', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
      t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('RESTRICT');
      t.uuid('lead_id').nullable().references('id').inTable('leads').onDelete('SET NULL');
      t.uuid('estimate_id').nullable().references('id').inTable('estimates').onDelete('SET NULL');
      t.boolean('customer_was_created').notNullable();
      t.boolean('had_existing_customer_match').notNullable().defaultTo(false);
      t.boolean('had_open_lead_match').notNullable().defaultTo(false);
      t.text('submitted_first_name').notNullable();
      t.text('submitted_last_name').notNullable();
      t.text('submitted_phone_raw').notNullable();
      t.text('submitted_email').nullable();
      t.text('submitted_address').notNullable();
      t.text('submitted_unit').nullable();
      t.text('submitted_city').nullable();
      t.text('submitted_state').nullable();
      t.text('submitted_zip').nullable();
      t.text('consent_text_version').notNullable();
      t.text('consent_text').notNullable();
      t.text('consent_source').notNullable().defaultTo('captured_on_tech_device');
      t.text('consent_phone_normalized').notNullable();
      t.timestamp('consent_at', { useTz: true }).notNullable();
      t.boolean('typed_by_tech').notNullable().defaultTo(false);
      t.text('idempotency_key').notNullable().unique();
      t.integer('send_count').notNullable().defaultTo(0);
      t.timestamp('first_sent_at', { useTz: true }).nullable();
      t.timestamp('last_sent_at', { useTz: true }).nullable();
      t.timestamp('unsent_alert_sent_at', { useTz: true }).nullable();
      t.timestamp('expires_at', { useTz: true }).notNullable();
      t.timestamp('revoked_at', { useTz: true }).nullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      t.index(['technician_id', 'created_at'], 'idx_tech_walkup_intakes_tech_created');
      t.index(['customer_id'], 'idx_tech_walkup_intakes_customer');
    });
    await knex.raw(`
      CREATE INDEX IF NOT EXISTS idx_tech_walkup_intakes_unsent_sweep
      ON tech_walkup_intakes (created_at)
      WHERE first_sent_at IS NULL AND revoked_at IS NULL AND unsent_alert_sent_at IS NULL
    `);
  }

  if (!(await knex.schema.hasTable('tech_property_lookup_daily'))) {
    await knex.schema.createTable('tech_property_lookup_daily', (t) => {
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
      t.date('et_date').notNullable();
      t.integer('lookup_count').notNullable().defaultTo(0);
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.primary(['technician_id', 'et_date']);
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('tech_property_lookup_daily')) {
    await knex.schema.dropTable('tech_property_lookup_daily');
  }
  if (await knex.schema.hasTable('tech_walkup_intakes')) {
    await knex.schema.dropTable('tech_walkup_intakes');
  }
};
