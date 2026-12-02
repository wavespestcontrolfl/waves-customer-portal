/**
 * Tax Step 3: 1099-NEC / 1099-MISC W-9 & filing tracker (`tax_1099_payees`)
 * and optional outside-sales / filing-adjustment columns on `tax_years`.
 *
 * Schema only.
 *
 * tax_1099_payees: one tracking row per (tax_year, form_type, payee_key) so the
 * owner can record W-9 status, entity classification (e.g. S-corp exemption on
 * non-legal 1099-NEC), corrected legal name, and filing date at $0 cost inside
 * Tax > Reports > 1099s.
 *
 * tax_years additions: five non-negative decimal(12,2) columns (default 0) so
 * non-portal receipts (e.g. pre-portal prior-processor sales), outside processing fees,
 * Schedule C Line 6 other business income (store credits/rebates), IRC §195
 * start-up amortization, and prior-year MACRS not tracked in equipment_register
 * flow straight into the federal return and FreeTaxUSA entry sheet.
 */

const STEP3_TAX_YEAR_COLS = [
  'outside_gross_receipts',
  'outside_processing_fees',
  'other_schedule_c_income',
  'startup_amortization',
  'prior_macrs_other',
];

const STEP3_AMOUNTS_CHECK = 'tax_years_step3_amounts_check';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tax_1099_payees'))) {
    await knex.schema.createTable('tax_1099_payees', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.integer('tax_year').notNullable();
      t.text('form_type').notNullable();
      t.text('payee_key').notNullable();
      t.text('display_name');
      t.text('entity_type').notNullable().defaultTo('unknown');
      t.text('w9_status').notNullable().defaultTo('needed');
      t.date('w9_received_on');
      t.date('filed_on');
      t.text('notes');
      t.timestamps(true, true);
      t.unique(['tax_year', 'form_type', 'payee_key']);
    });
    await knex.raw('ALTER TABLE tax_1099_payees ADD CONSTRAINT tax_1099_payees_year_check CHECK (tax_year BETWEEN 2020 AND 2100)');
    await knex.raw("ALTER TABLE tax_1099_payees ADD CONSTRAINT tax_1099_payees_key_check CHECK (length(trim(payee_key)) > 0)");
    await knex.raw("ALTER TABLE tax_1099_payees ADD CONSTRAINT tax_1099_payees_form_type_check CHECK (form_type IN ('1099-NEC', '1099-MISC'))");
    await knex.raw("ALTER TABLE tax_1099_payees ADD CONSTRAINT tax_1099_payees_entity_type_check CHECK (entity_type IN ('unknown', 'individual', 'llc_disregarded', 'partnership', 's_corp', 'c_corp'))");
    await knex.raw("ALTER TABLE tax_1099_payees ADD CONSTRAINT tax_1099_payees_w9_status_check CHECK (w9_status IN ('needed', 'requested', 'received', 'exempt_corp'))");
  }

  if (await knex.schema.hasTable('tax_years')) {
    const missing = [];
    for (const col of STEP3_TAX_YEAR_COLS) {
      if (!(await knex.schema.hasColumn('tax_years', col))) missing.push(col);
    }
    if (missing.length) {
      await knex.schema.alterTable('tax_years', (t) => {
        for (const col of missing) t.decimal(col, 12, 2).notNullable().defaultTo(0);
      });
    }
    await knex.raw(`ALTER TABLE tax_years DROP CONSTRAINT IF EXISTS ${STEP3_AMOUNTS_CHECK}`);
    await knex.raw(`ALTER TABLE tax_years ADD CONSTRAINT ${STEP3_AMOUNTS_CHECK} CHECK (
      outside_gross_receipts >= 0 AND outside_processing_fees >= 0
      AND other_schedule_c_income >= 0 AND startup_amortization >= 0
      AND prior_macrs_other >= 0)`);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('tax_1099_payees');
  if (await knex.schema.hasTable('tax_years')) {
    await knex.raw(`ALTER TABLE tax_years DROP CONSTRAINT IF EXISTS ${STEP3_AMOUNTS_CHECK}`);
    const present = [];
    for (const col of STEP3_TAX_YEAR_COLS) {
      if (await knex.schema.hasColumn('tax_years', col)) present.push(col);
    }
    if (present.length) {
      await knex.schema.alterTable('tax_years', (t) => {
        for (const col of present) t.dropColumn(col);
      });
    }
  }
};
