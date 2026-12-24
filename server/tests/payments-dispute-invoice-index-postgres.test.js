// Real PostgreSQL: the tax reports' payment lookup has an index on every leg of its OR. One unindexed leg makes each
// taxed invoice read the whole payments table.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const knexLib = require('knex');
const migration = require('../models/migrations/20261224163700_payments_dispute_invoice_index');

postgres('payments by the invoice they dispute', () => {
  let db;
  beforeAll(() => { db = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } }); });
  afterAll(() => db.destroy());

  const plan = async (trx) => {
    await trx.raw('SET LOCAL enable_seqscan = off');
    const { rows } = await trx.raw(`EXPLAIN SELECT i.id FROM invoices i WHERE EXISTS (
      SELECT 1 FROM payments pr WHERE (
        (i.stripe_payment_intent_id IS NOT NULL AND pr.stripe_payment_intent_id = i.stripe_payment_intent_id)
        OR pr.metadata->>'dispute_invoice_id' = i.id::text
        OR (i.payer_statement_id IS NOT NULL AND pr.statement_id = i.payer_statement_id)))`);
    return rows.map((row) => row['QUERY PLAN']).join('\n');
  };

  test('the lookup uses the index, and scans the table without it', async () => {
    const trx = await db.transaction();
    try {
      await migration.up(trx);
      expect(await plan(trx)).toContain('payments_dispute_invoice_id_idx');
      await migration.down(trx);
      expect(await plan(trx)).toContain('Seq Scan on payments');
    } finally {
      await trx.rollback();
    }
  });
});
