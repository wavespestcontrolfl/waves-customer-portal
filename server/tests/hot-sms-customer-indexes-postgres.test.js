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

      // Earlier suites leave a few rows in these tables, and on a table that small another
      // index can be the cheaper one. Ordinary rows leave only the expected index cheap.
      await trx.raw(`INSERT INTO sms_log (direction, from_phone, to_phone, status, created_at)
        SELECT 'outbound', '+19415550100', '+19415550101', CASE WHEN n % 2 = 0 THEN 'sending' ELSE 'sent' END, now() - interval '1 day'
        FROM generate_series(1, 2000) n`);
      await trx.raw(`INSERT INTO customers (first_name, phone, email)
        SELECT 'Synth', '+1941555' || lpad(n::text, 4, '0'), 'filler-' || n || '@example.invalid' FROM generate_series(1, 500) n`);
      await trx.raw('ANALYZE sms_log');
      await trx.raw('ANALYZE customers');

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

  test('20261219050000 + 20261219051500 sweep & unlinked-email indexes match migration regex, survive down/up, hit EXPLAIN, and handle noise vs overflow', async () => {
    const { randomUUID } = require('node:crypto');
    const migration = require('../models/migrations/20261219050000_hot_sweep_and_unlinked_email_indexes');
    const migrationV2 = require('../models/migrations/20261219051500_fix_unlinked_nonbare_email_index_regex');
    const { loadCustomerEmails, UNLINKED_FROM_BARE_EMAIL_REGEX } = require('../services/sms-commitment-fulfillment');
    const { personSentFilter } = require('../services/email/email-customer-link');
    const { TERMINAL_CALL_STATUSES } = require('../utils/call-timeline');
    const { QUARANTINE_WHERE_SQL } = require('../services/live-call-transcription');

    // Exact regex parity between follow-up migration v2 index and query fallback.
    expect(UNLINKED_FROM_BARE_EMAIL_REGEX).toBe(migrationV2.UNLINKED_FROM_BARE_EMAIL_REGEX);

    const expected = [
      'estimates_wedged_pending_invalidation_idx',
      'call_log_spoken_notes_pending_idx',
      'emails_unlinked_lower_from_received_idx',
      'emails_unlinked_nonbare_from_received_v2_idx',
    ];
    const checkValid = async (names = expected) => {
      const { rows } = await database.raw(`
        SELECT c.relname AS name, i.indisvalid AS valid
        FROM pg_class c
        JOIN pg_index i ON i.indexrelid = c.oid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relname = ANY(?)
        ORDER BY c.relname
      `, [names]);
      return rows;
    };

    // Exercise reversible CONCURRENTLY lifecycle across both migrations:
    // v2 down -> v1 down -> v1 up -> v2 up -> idempotent v2 up.
    await migrationV2.down(database);
    expect(await checkValid(['emails_unlinked_nonbare_from_received_idx', 'emails_unlinked_nonbare_from_received_v2_idx']))
      .toEqual([{ name: 'emails_unlinked_nonbare_from_received_idx', valid: true }]);
    await migration.down(database);
    expect(await checkValid([...expected, 'emails_unlinked_nonbare_from_received_idx'])).toEqual([]);
    await migration.up(database);
    await migrationV2.up(database);
    expect(await checkValid()).toEqual(expected.slice().sort().map((name) => ({ name, valid: true })));
    expect(await checkValid(['emails_unlinked_nonbare_from_received_idx'])).toEqual([]);
    await migrationV2.up(database);
    expect(await checkValid()).toEqual(expected.slice().sort().map((name) => ({ name, valid: true })));

    await database.transaction(async (trx) => {
      await trx.raw('SET LOCAL enable_seqscan = off');
      const now = new Date();
      const after = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const settled = new Date(now.getTime() - 60 * 1000);
      const endedStatuses = [...TERMINAL_CALL_STATUSES];
      const bareReSql = UNLINKED_FROM_BARE_EMAIL_REGEX.replace(/'/g, "''");

      // 1. estimates wedged pending invalidation sweep (admin-estimate-persistence.js:413).
      const estQ = trx('estimates')
        .where(function wedged() {
          this.whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'invalidation_pending_at', '') <> ''")
            .orWhereRaw("COALESCE(estimate_data->'estimatorEngine'->>'delivering_at', '') <> ''");
        })
        .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''")
        .orderBy('updated_at', 'asc')
        .limit(100)
        .select('id');
      const estSql = estQ.toSQL();
      const estPlan = (await trx.raw(`EXPLAIN ${estSql.sql}`, estSql.bindings)).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(estPlan).toContain('estimates_wedged_pending_invalidation_idx');

      // 2. call_log spoken-notes pending sweep (live-call-spoken-notes.js:224).
      // Filled for the same reason as the first test.
      await trx.raw(`INSERT INTO call_log (direction, from_phone, to_phone, status, created_at)
        SELECT 'inbound', '+19415550100', '+19415550101', 'completed', now() - interval '1 hour' FROM generate_series(1, 2000) n`);
      await trx.raw('ANALYZE call_log');
      const callQ = trx('call_log')
        .whereRaw(`NOT ${QUARANTINE_WHERE_SQL}`)
        .whereRaw(
          `((metadata -> 'live_transcription' ->> 'stopped_at') IS NOT NULL`
          + ` OR ((metadata -> 'live_transcription' ->> 'live_at') IS NOT NULL`
          + ` AND (metadata ->> 'ended_at') IS NOT NULL`
          + ` AND status IN (${endedStatuses.map(() => '?').join(', ')})))`,
          endedStatuses,
        )
        .where('created_at', '>', new Date(after.getTime() - 24 * 60 * 60 * 1000))
        .whereRaw("COALESCE((metadata -> 'live_transcription' ->> 'stopped_at')::timestamptz, (metadata ->> 'ended_at')::timestamptz) > ?", [after.toISOString()])
        .whereRaw("COALESCE((metadata -> 'live_transcription' ->> 'stopped_at')::timestamptz, (metadata ->> 'ended_at')::timestamptz) <= ?", [settled.toISOString()])
        .whereRaw("(metadata -> 'live_transcription' -> 'spoken_notes' ->> 'checked_at') IS NULL")
        .orderBy('created_at', 'asc')
        .limit(10)
        .select('id', 'twilio_call_sid');
      const callSql = callQ.toSQL();
      const callPlan = (await trx.raw(`EXPLAIN ${callSql.sql}`, callSql.bindings)).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(callPlan).toContain('call_log_spoken_notes_pending_idx');

      // 3. Seed realistic unlinked emails + ANALYZE so Postgres chooses BitmapOr
      // across both new partial indexes (even with enable_seqscan = on) instead of
      // scanning emails_received_at_index.
      await trx.raw('SET LOCAL enable_seqscan = on');
      const custId = randomUUID();
      const targetEmail = `u-${custId.slice(0, 8)}@example.invalid`;
      await trx('customers').insert({
        id: custId, first_name: 'Synth', last_name: 'Email', phone: '+19415550177', email: targetEmail,
      });
      const mkEmail = (fromAddr, offsetMs) => ({
        id: randomUUID(),
        gmail_id: `gm-${randomUUID()}`,
        gmail_thread_id: `thr-${randomUUID()}`,
        from_address: fromAddr,
        subject: 'Synth',
        body_text: 'Body',
        received_at: new Date(after.getTime() + offsetMs),
        label_ids: JSON.stringify(['INBOX']),
        customer_id: null,
      });
      const fillerUnlinked = Array.from({ length: 300 }, (_, i) => mkEmail(`other-${i}@example.invalid`, 500 + i * 20));
      const bareRow = mkEmail(targetEmail.toUpperCase(), 1000);
      const bracketRow = mkEmail(`Avery Sample <${targetEmail}>`, 2000);
      const commentRow = mkEmail(`${targetEmail} (Avery)`, 3000);
      // Extra @ in the display name still extracts targetEmail via extractEmailAddresses -> must hit non-bare branch.
      const extraAtRow = mkEmail(`Avery @ Home <${targetEmail}>`, 3500);
      // A leading @ names no mailbox (nodemailer 10.6.8), so this row is fetched and then left out.
      const leadingAtRow = mkEmail(`@${targetEmail}`, 3600);
      // 52 bare substring-noise rows must neither match nor trigger false truncation.
      const noiseRows = Array.from({ length: 52 }, (_, i) => mkEmail(`noise+${targetEmail}`, 4000 + i * 10));
      await trx('emails').insert([...fillerUnlinked, bareRow, bracketRow, commentRow, extraAtRow, leadingAtRow, ...noiseRows]);
      await trx.raw('ANALYZE emails');

      const unlinkedQ = trx('emails')
        .whereNull('customer_id')
        .whereRaw(`NOT (${personSentFilter('emails')})`)
        .where('received_at', '>', after)
        .where('received_at', '<=', now)
        .whereRaw(
          `(LOWER(from_address) = ? OR (from_address !~ '${bareReSql}' AND strpos(LOWER(COALESCE(from_address, '')), ?) > 0))`,
          ['fixture-unlinked@example.invalid', 'fixture-unlinked@example.invalid'],
        )
        .orderBy('received_at', 'desc')
        .limit(51)
        .select('id', 'label_ids', 'body_text', 'subject', 'has_attachments', 'received_at', 'from_address');
      const unlinkedSql = unlinkedQ.toSQL();
      const unlinkedPlan = (await trx.raw(`EXPLAIN ${unlinkedSql.sql}`, unlinkedSql.bindings)).rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(unlinkedPlan).toContain('emails_unlinked_lower_from_received_idx');
      expect(unlinkedPlan).toContain('emails_unlinked_nonbare_from_received_v2_idx');

      // 4. Functional parity: bare, display-name <addr>, comment addr (Name), extra-@ header, noise never truncates, exact overflow truncates.
      const found = await loadCustomerEmails(trx, custId, after, now);
      expect(found.map((r) => r.id).sort()).toEqual([bareRow.id, bracketRow.id, commentRow.id, extraAtRow.id].sort());
      expect(found.truncated).toBe(false);

      // Exact overflow (> 50 matching bare rows) still sets truncated = true.
      const overflowRows = Array.from({ length: 48 }, (_, i) => mkEmail(targetEmail, 10000 + i * 10));
      await trx('emails').insert(overflowRows);
      const overflowed = await loadCustomerEmails(trx, custId, after, now);
      expect(overflowed.truncated).toBe(true);

      throw new Error('ROLLBACK_EXPLAIN');
    }).catch((err) => { if (err.message !== 'ROLLBACK_EXPLAIN') throw err; });
  });
});
