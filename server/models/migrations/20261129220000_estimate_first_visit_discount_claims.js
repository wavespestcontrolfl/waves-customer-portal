/**
 * Exactly-once claim ledger for First-Visit-Only ($ off) estimate discounts
 * (owner ruling 2026-11-29).
 *
 * One row per estimate_id ensures a First-Visit-Only discount applies to
 * exactly one bill (either an accept-time first invoice / annual prepay
 * invoice, or the first completed recurring visit's closeout invoice under
 * pay-after-first-visit) and never carries onto visits #2+.
 * Voiding an unpaid invoice deletes its claim row so re-billing honors the
 * promised first-visit discount.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('estimate_first_visit_discount_claims')) return;
  await knex.schema.createTable('estimate_first_visit_discount_claims', (t) => {
    t.uuid('estimate_id').primary().references('id').inTable('estimates').onDelete('CASCADE');
    t.uuid('invoice_id').notNullable().references('id').inTable('invoices').onDelete('CASCADE');
    t.decimal('amount', 10, 2).notNullable();
    t.string('label', 200).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['invoice_id'], 'idx_est_fvd_claims_invoice_id');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('estimate_first_visit_discount_claims');
};
