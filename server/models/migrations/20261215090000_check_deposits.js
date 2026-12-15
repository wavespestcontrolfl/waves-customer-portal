// Paper check tracking, private front-photo metadata, and orphan deposit cards (owner 2026-12-15).
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('check_deposits'))) {
    await knex.schema.createTable('check_deposits', (t) => {
      t.uuid('id').primary().defaultTo(knex.fn.uuid());
      t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
      t.string('check_number', 64);
      t.integer('amount_cents').notNullable();
      t.date('received_date').notNullable();
      t.string('status', 24).notNullable().defaultTo('received');
      t.string('photo_s3_key', 500);
      t.string('photo_mime_type', 100);
      t.string('photo_file_name', 255);
      t.integer('photo_size_bytes');
      t.uuid('bank_transaction_id').references('id').inTable('bank_transactions').onDelete('SET NULL');
      t.string('plaid_transaction_id', 100);
      t.date('deposit_txn_date');
      t.timestamp('deposited_at');
      t.string('receipt_gate_state', 24);
      t.timestamp('not_deposited_alerted_at');
      t.uuid('recorded_by_tech_id').references('id').inTable('technicians').onDelete('SET NULL');
      t.text('notes');
      t.timestamps(true, true);
      t.index(['status', 'received_date']);
      t.index(['customer_id', 'created_at']);
    });
    await knex.raw(`ALTER TABLE check_deposits
      ADD CONSTRAINT check_deposits_amount_positive CHECK (amount_cents > 0),
      ADD CONSTRAINT check_deposits_status_check CHECK (status IN ('received', 'deposited', 'voided'))`);
    await knex.raw('CREATE UNIQUE INDEX check_deposits_bank_txn_uniq ON check_deposits (bank_transaction_id) WHERE bank_transaction_id IS NOT NULL');
    await knex.raw('CREATE UNIQUE INDEX check_deposits_plaid_txn_uniq ON check_deposits (plaid_transaction_id) WHERE plaid_transaction_id IS NOT NULL');
  }
  if (!(await knex.schema.hasTable('check_deposit_invoices'))) {
    await knex.schema.createTable('check_deposit_invoices', (t) => {
      t.uuid('id').primary().defaultTo(knex.fn.uuid());
      t.uuid('check_deposit_id').notNullable().references('id').inTable('check_deposits').onDelete('CASCADE');
      t.uuid('invoice_id').notNullable().references('id').inTable('invoices').onDelete('CASCADE');
      t.integer('amount_cents').notNullable();
      t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
      t.unique(['check_deposit_id', 'invoice_id']);
      t.index(['invoice_id']);
    });
    await knex.raw('ALTER TABLE check_deposit_invoices ADD CONSTRAINT check_deposit_invoices_amount_positive CHECK (amount_cents > 0)');
  }
  if (!(await knex.schema.hasTable('check_deposit_orphans'))) {
    await knex.schema.createTable('check_deposit_orphans', (t) => {
      t.uuid('id').primary().defaultTo(knex.fn.uuid());
      t.uuid('bank_transaction_id').references('id').inTable('bank_transactions').onDelete('SET NULL');
      t.string('plaid_transaction_id', 100).notNullable().unique();
      t.date('txn_date').notNullable();
      t.integer('amount_cents').notNullable();
      t.string('account_label', 100);
      t.string('description', 500);
      t.string('status', 24).notNullable().defaultTo('open');
      t.jsonb('candidates').notNullable().defaultTo('[]');
      t.uuid('resolved_by_tech_id').references('id').inTable('technicians').onDelete('SET NULL');
      t.timestamp('resolved_at');
      t.timestamps(true, true);
      t.index(['status', 'txn_date']);
    });
    await knex.raw(`ALTER TABLE check_deposit_orphans
      ADD CONSTRAINT check_deposit_orphans_amount_positive CHECK (amount_cents > 0),
      ADD CONSTRAINT check_deposit_orphans_status_check CHECK (status IN ('open', 'resolved', 'dismissed'))`);
  }
};

exports.down = async function down(knex) {
  for (const table of ['check_deposits', 'check_deposit_invoices', 'check_deposit_orphans']) {
    if (await knex.schema.hasTable(table)) {
      const [{ count }] = await knex(table).count('* as count');
      if (Number(count) > 0) throw new Error(`cannot roll back: ${count} row(s) exist in ${table}`);
    }
  }
  await knex.schema.dropTableIfExists('check_deposit_orphans');
  await knex.schema.dropTableIfExists('check_deposit_invoices');
  await knex.schema.dropTableIfExists('check_deposits');
};
