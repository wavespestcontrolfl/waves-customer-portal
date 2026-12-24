// Index for the tax reports' payment lookup (pnl-report.js salesTaxLegsForWindow): each taxed invoice looks up its
// payments by payment intent, by statement, or by metadata->>'dispute_invoice_id'. Only the last had no index, so every
// taxed invoice read the whole payments table, and the plan was priced high enough for Postgres to JIT-compile it on
// each load. Plain CREATE INDEX, like payments_metadata_invoice_id_idx beside it: the table is small.
exports.up = async (knex) => {
  await knex.raw("CREATE INDEX IF NOT EXISTS payments_dispute_invoice_id_idx ON payments ((metadata->>'dispute_invoice_id')) WHERE metadata->>'dispute_invoice_id' IS NOT NULL");
};

exports.down = async (knex) => {
  await knex.raw('DROP INDEX IF EXISTS payments_dispute_invoice_id_idx');
};
