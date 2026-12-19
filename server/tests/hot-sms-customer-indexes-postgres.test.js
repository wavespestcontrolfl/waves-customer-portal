/**
 * Real migrated PostgreSQL verification for
 * 20261219031500_hot_sms_and_customer_email_indexes.js:
 *  - Confirms all 3 indexes exist and are valid (pg_index.indisvalid = true).
 *  - Runs EXPLAIN (with enable_seqscan = off inside a rolled-back transaction)
 *    against the exact live SQL shapes from sms-auto-send.js and LOWER(email)
 *    customer lookups, proving Postgres matches each index name.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('hot sms_log and customers LOWER(email) indexes (PostgreSQL)', () => {
  let database;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });

  afterAll(async () => { await database?.destroy(); });

  test('all 3 indexes are valid and selected by Postgres EXPLAIN for the exact sweep and email queries', async () => {
    const expected = [
      'sms_log_reply_reservation_sweep_idx',
      'sms_log_review_ask_reservation_sweep_idx',
      'customers_lower_email_active_idx',
    ];
    const { rows } = await database.raw(`
      SELECT c.relname AS name, i.indisvalid AS valid
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()
        AND c.relname = ANY(?)
      ORDER BY c.relname
    `, [expected]);
    expect(rows).toEqual(expected.slice().sort().map((name) => ({ name, valid: true })));

    await database.transaction(async (trx) => {
      await trx.raw('SET LOCAL enable_seqscan = off');
      const cutoff = new Date(Date.now() - 10 * 60000);

      // 1. Reply reservation sweep (sms-auto-send.js:1526).
      const replyQ = trx('sms_log')
        .where({ direction: 'outbound' })
        .whereIn('status', ['sending', 'sent', 'delivered', 'failed', 'undelivered', 'canceled'])
        .where(function replyReservation() {
          this.whereRaw("metadata->>'manual_send_reservation' = 'true'")
            .orWhereRaw("metadata->>'auto_send_reservation' = 'true'")
            .orWhereRaw("metadata->>'provider_handoff_reservation' = 'true'");
        })
        .whereRaw("COALESCE(metadata->>'review_ask_reservation', 'false') != 'true'")
        .where('created_at', '<', cutoff)
        .select('id');
      const replySql = replyQ.toSQL();
      const replyPlan = await trx.raw(`EXPLAIN ${replySql.sql}`, replySql.bindings);
      expect(replyPlan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('sms_log_reply_reservation_sweep_idx');

      // 2. Review-ask reservation sweep (sms-auto-send.js:1586).
      const reviewQ = trx('sms_log')
        .where({ direction: 'outbound', status: 'sending' })
        .whereRaw("metadata->>'review_ask_reservation' = 'true'")
        .whereNull('scheduled_for')
        .where('created_at', '<', cutoff)
        .select('id');
      const reviewSql = reviewQ.toSQL();
      const reviewPlan = await trx.raw(`EXPLAIN ${reviewSql.sql}`, reviewSql.bindings);
      expect(reviewPlan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('sms_log_review_ask_reservation_sweep_idx');

      // 3. Active customer LOWER(email) lookup (40+ callsites).
      const emailQ = trx('customers')
        .whereRaw('LOWER(email) = ?', ['fixture@example.invalid'])
        .whereNull('deleted_at')
        .limit(1)
        .select('id');
      const emailSql = emailQ.toSQL();
      const emailPlan = await trx.raw(`EXPLAIN ${emailSql.sql}`, emailSql.bindings);
      expect(emailPlan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('customers_lower_email_active_idx');

      throw new Error('ROLLBACK_EXPLAIN');
    }).catch((err) => { if (err.message !== 'ROLLBACK_EXPLAIN') throw err; });
  });
});
