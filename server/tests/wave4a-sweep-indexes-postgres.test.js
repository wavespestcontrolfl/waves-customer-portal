'use strict';

/**
 * Live Postgres proof for Wave 4A DB speed optimizations:
 *   1. Migration 20261219060000_wave4a_notif_prefix_and_siteone_email_indexes
 *      lifecycle (up / idempotent up / down / up) and indisvalid verification.
 *   2. notifications_admin_open_dedupe_prefix_idx: EXPLAIN index usage for
 *      openAdminAlertKeys & openAdminAlertMetadata, >120-char prefix fallback,
 *      and 3 kB dedupeKey insert safety (never hits B-tree 2.7 kB row limit).
 *   3. emails_siteone_received_at_idx: EXPLAIN index usage and exact behavioral
 *      parity for findSiteOneInvoiceEmails and copyReceivedBefore.
 *   4. email-bounce-rescue relookAfterNewCalls: EXPLAIN usage of existing
 *      call_log_from_phone_last10_index + call_log_to_phone_last10_index and
 *      exact behavioral edge cases (from-only, to-only, mismatched format,
 *      NULL/empty phone, stale processed_at, sandbox call).
 */
const { randomUUID } = require('crypto');
const knexLib = require('knex');

const SKIP = !process.env.DATABASE_URL;
const RUN = `wave4a-${randomUUID().slice(0, 8)}`;

const describePg = SKIP ? describe.skip : describe;

describePg('Wave 4A Postgres sweep indexes & query rewrites', () => {
  let pg;
  let migration;
  let episodes;
  let siteOne;

  async function indexInfo(name) {
    const res = await pg.raw(`
      SELECT i.indisvalid
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()
        AND c.relname = ?
    `, [name]);
    return res.rows[0] || null;
  }

  async function explainNative(nativeSql, bindings) {
    const conn = await pg.client.acquireConnection();
    try {
      await conn.query('BEGIN');
      await conn.query('SET LOCAL enable_seqscan = off');
      const res = await conn.query(`EXPLAIN ${nativeSql}`, bindings);
      await conn.query('ROLLBACK');
      return res.rows.map((r) => r['QUERY PLAN']).join('\n');
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await pg.client.releaseConnection(conn);
    }
  }

  async function explainWithSeqScanOff(queryBuilder) {
    const compiled = queryBuilder.toSQL().toNative();
    return explainNative(compiled.sql, compiled.bindings);
  }

  beforeAll(async () => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const hasOverrideParam = ['host', 'hostaddr', 'dbname', 'service'].some((k) => url.searchParams.has(k));
    const localHost = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ciDb = url.pathname === '/waves_test';
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (hasOverrideParam || !localHost || (!ciDb && !ownedQA)) {
      throw new Error("Refusing to run against non-test database: require localhost /waves_test or this worktree's private /waves_qa_* database");
    }
    pg = knexLib({
      client: 'pg',
      connection: {
        host: url.hostname,
        port: Number(url.port || 5432),
        user: url.username ? decodeURIComponent(url.username) : undefined,
        password: url.password ? decodeURIComponent(url.password) : undefined,
        database: url.pathname.slice(1),
      },
      pool: { min: 1, max: 4 },
    });
    migration = require('../models/migrations/20261219060000_wave4a_notif_prefix_and_siteone_email_indexes');
    episodes = require('../services/admin-alert-episodes');
    siteOne = require('../services/purchase-receipts/siteone-invoices');
    await migration.up(pg);
  }, 30000);

  afterAll(async () => {
    if (!pg) return;
    await migration.up(pg).catch(() => {});
    await pg.destroy();
  });

  test('migration up is idempotent and down/up rebuilds both concurrent indexes validly', async () => {
    await migration.up(pg);
    expect(await indexInfo('notifications_admin_open_dedupe_prefix_idx')).toEqual({ indisvalid: true });
    expect(await indexInfo('emails_siteone_received_at_idx')).toEqual({ indisvalid: true });

    await migration.down(pg);
    expect(await indexInfo('notifications_admin_open_dedupe_prefix_idx')).toBeNull();
    expect(await indexInfo('emails_siteone_received_at_idx')).toBeNull();

    await migration.up(pg);
    expect(await indexInfo('notifications_admin_open_dedupe_prefix_idx')).toEqual({ indisvalid: true });
    expect(await indexInfo('emails_siteone_received_at_idx')).toEqual({ indisvalid: true });
  }, 30000);

  test('notifications prefix index serves openAdminAlertKeys/Metadata, handles >120-char prefixes, and allows 3 kB dedupeKeys', async () => {
    const shortPrefix = `${RUN}:ep:`;
    const shared125 = `${RUN}:${'x'.repeat(120)}`;
    const longKeyA = `${shared125}:alpha`;
    const longKeyB = `${shared125}:beta`;
    const hugeKey = `${RUN}:huge:${'z'.repeat(3000)}`;
    const ROLLBACK_DONE = Symbol('rollback_done');

    await pg.transaction(async (trx) => {
      await trx('notifications').insert([
        {
          recipient_type: 'admin', category: 'alert', title: 'Open A', body: 'A',
          metadata: JSON.stringify({ dedupeKey: `${shortPrefix}a`, tag: 'a' }),
        },
        {
          recipient_type: 'admin', category: 'alert', title: 'Cleared', body: 'C',
          metadata: JSON.stringify({ dedupeKey: `${shortPrefix}cleared`, autoCleared: true }),
        },
        {
          recipient_type: 'customer', category: 'alert', title: 'Customer row', body: 'Cust',
          metadata: JSON.stringify({ dedupeKey: `${shortPrefix}cust` }),
        },
        {
          recipient_type: 'admin', category: 'alert', title: 'Long A', body: 'LA',
          metadata: JSON.stringify({ dedupeKey: longKeyA, tag: 'la' }),
        },
        {
          recipient_type: 'admin', category: 'alert', title: 'Long B', body: 'LB',
          metadata: JSON.stringify({ dedupeKey: longKeyB, tag: 'lb' }),
        },
        {
          recipient_type: 'admin', category: 'alert', title: 'Huge 3KB key', body: 'H',
          metadata: JSON.stringify({ dedupeKey: hugeKey }),
        },
      ]);

      expect(await episodes.openAdminAlertKeys(trx, shortPrefix)).toEqual([`${shortPrefix}a`]);
      const meta = await episodes.openAdminAlertMetadata(trx, shortPrefix);
      expect(meta).toHaveLength(1);
      expect(meta[0]).toMatchObject({ dedupeKey: `${shortPrefix}a`, tag: 'a' });

      // >120-char prefix still distinguishes keys sharing the first 120 characters.
      expect(await episodes.openAdminAlertKeys(trx, `${shared125}:alpha`)).toEqual([longKeyA]);
      expect(await episodes.openAdminAlertKeys(trx, `${RUN}:huge:`)).toEqual([hugeKey]);
      throw ROLLBACK_DONE;
    }).catch((err) => {
      if (err !== ROLLBACK_DONE) throw err;
    });

    // EXPLAIN proves Postgres plans notifications_admin_open_dedupe_prefix_idx for <=120-char prefixes.
    const plan = await explainWithSeqScanOff(
      pg('notifications')
        .whereRaw("recipient_type = 'admin'")
        .whereRaw("metadata->>'autoCleared' IS DISTINCT FROM 'true'")
        .whereRaw("metadata->>'dedupeKey' IS NOT NULL")
        .whereRaw("starts_with(metadata->>'dedupeKey', ?)", [shortPrefix])
        .whereRaw("starts_with((left(metadata->>'dedupeKey', 120) COLLATE \"C\"), (?::text COLLATE \"C\"))", [shortPrefix])
        .select(pg.raw("metadata->>'dedupeKey' as dedupe_key")),
    );
    expect(plan).toContain('notifications_admin_open_dedupe_prefix_idx');
  });

  test('emails_siteone_received_at_idx serves findSiteOneInvoiceEmails and copyReceivedBefore with exact parity', async () => {
    const invStore = '987654321-001';
    const invBill = '987654322-002';
    const since = new Date('2026-12-10T00:00:00Z');
    const beforeSince = new Date('2026-12-09T12:00:00Z');
    const afterSince = new Date('2026-12-11T12:00:00Z');
    const ROLLBACK_DONE = Symbol('rollback_done');

    const rows = [
      {
        id: randomUUID(),
        gmail_id: `${RUN}-store-before`,
        gmail_thread_id: `${RUN}-t1`,
        from_address: 'AB12345@SITEONE.COM',
        subject: `SiteOne Confirmation : Invoice #${invStore}`,
        body_text: 'Store copy',
        body_html: '',
        received_at: beforeSince,
        authentication_results: 'mx.google.com; dkim=pass header.d=siteone.com; spf=pass',
      },
      {
        id: randomUUID(),
        gmail_id: `${RUN}-bill-before`,
        gmail_thread_id: `${RUN}-t2`,
        from_address: 'SiteOneUS@BillTrust.com',
        subject: 'Acct No. 1: Your Invoice From SiteOne Landscape Supply, LLC is Attached',
        body_text: '',
        body_html: `<td>${invBill}</td>`,
        received_at: beforeSince,
        authentication_results: 'mx.google.com; dkim=pass header.d=billtrust.com; spf=pass',
      },
      {
        id: randomUUID(),
        gmail_id: `${RUN}-store-after`,
        gmail_thread_id: `${RUN}-t3`,
        from_address: 'ab12345@siteone.com',
        subject: `SiteOne Confirmation : Invoice #${invStore}`,
        body_text: 'After cutoff',
        body_html: '',
        received_at: afterSince,
        authentication_results: 'mx.google.com; dkim=pass header.d=siteone.com; spf=pass',
      },
      {
        id: randomUUID(),
        gmail_id: `${RUN}-other`,
        gmail_thread_id: `${RUN}-t4`,
        from_address: 'sales@example.com',
        subject: `SiteOne Confirmation : Invoice #${invStore}`,
        body_text: invBill,
        body_html: invBill,
        received_at: beforeSince,
        authentication_results: 'mx.google.com; dkim=pass header.d=example.com',
      },
    ];

    await pg.transaction(async (trx) => {
      await trx('emails').insert(rows);

      expect(await siteOne.copyReceivedBefore(invStore, since, trx)).toBe(true);
      expect(await siteOne.copyReceivedBefore(invBill, since, trx)).toBe(true);
      expect(await siteOne.copyReceivedBefore('999999999-999', since, trx)).toBe(false);

      const found = await siteOne.findSiteOneInvoiceEmails(since, trx);
      expect(found.map((e) => e.id)).toContain(rows[2].id);
      expect(found.map((e) => e.id)).not.toContain(rows[3].id);
      throw ROLLBACK_DONE;
    }).catch((err) => {
      if (err !== ROLLBACK_DONE) throw err;
    });

    const copyPlan = await explainWithSeqScanOff(
      pg('emails').select('id').where('received_at', '<', since)
        .whereRaw("(LOWER(from_address) LIKE '%@siteone.com' OR LOWER(from_address) = 'siteoneus@billtrust.com')")
        .where((either) => either
          .where((store) => store.whereRaw("LOWER(from_address) LIKE '%@siteone.com'").whereRaw('subject LIKE ?', [`%${invStore}%`]))
          .orWhere((billing) => billing.whereRaw("LOWER(from_address) = 'siteoneus@billtrust.com'")
            .where((body) => body.whereRaw('body_html LIKE ?', [`%${invStore}%`]).orWhereRaw('body_text LIKE ?', [`%${invStore}%`])))),
    );
    expect(copyPlan).toContain('emails_siteone_received_at_idx');

    const findPlan = await explainWithSeqScanOff(siteOne.findSiteOneInvoiceEmails(since, pg));
    expect(findPlan).toContain('emails_siteone_received_at_idx');
  });

  test('relookAfterNewCalls probes call_log_{from,to}_phone_last10_index and enforces exact-format match edge cases', async () => {
    const baseUpdatedAt = new Date('2026-12-15T12:00:00Z');
    const laterAt = new Date('2026-12-16T12:00:00Z');
    const olderAt = new Date('2026-12-14T12:00:00Z');
    const ROLLBACK_DONE = Symbol('rollback_done');

    const prevSelfFix = process.env.GATE_CALL_BOUNCE_SELF_FIX;
    const prevRescue = process.env.EMAIL_BOUNCE_TRANSCRIPT_RESCUE;
    process.env.GATE_CALL_BOUNCE_SELF_FIX = 'true';
    delete process.env.EMAIL_BOUNCE_TRANSCRIPT_RESCUE;

    const captured = [];
    const onQuery = (q) => {
      if (q.sql && q.sql.includes('email_bounce_rescues') && q.sql.includes('call_log')) captured.push(q);
    };
    const rescueFn = jest.fn(async () => ({ status: 'no_candidate' }));
    let fromMatch;
    let toMatch;
    let plan = '';

    // Run seed + real production relookAfterNewCalls + EXPLAIN inside a single
    // rolled-back transaction so zero writes ever commit or touch unrelated rows.
    pg.on('query', onQuery);
    try {
      await pg.transaction(async (trx) => {
        async function seedCase({ tag, custPhone, callFrom, callTo, processedAt = laterAt, transcript = 'My email is fixed@example.com', source = 'twilio' }) {
          const custId = randomUUID();
          const email = `${RUN}-${tag}@example.com`;
          await trx('customers').insert({
            id: custId, first_name: 'Wave4A', last_name: tag, email, phone: custPhone,
          });
          const [rescueRow] = await trx('email_bounce_rescues').insert({
            bounced_email: email, customer_id: custId, status: 'no_candidate',
            evidence: JSON.stringify({}), updated_at: baseUpdatedAt,
          }).returning(['id', 'bounced_email']);
          if (callFrom !== undefined || callTo !== undefined) {
            await trx('call_log').insert({
              id: randomUUID(), customer_id: custId, direction: 'inbound',
              from_phone: callFrom ?? '+19415550000', to_phone: callTo ?? '+19412975749',
              transcription: transcript, processed_at: processedAt, source,
            });
          }
          return { email, rescueId: rescueRow.id };
        }

        // Remove any pre-existing fixtures inside this rolled-back transaction
        // so the sweep only examines our seeded cases.
        await trx('email_bounce_rescues').del();

        fromMatch = await seedCase({ tag: 'from', custPhone: '+19415551101', callFrom: '+19415551101', callTo: '+19412975749' });
        toMatch = await seedCase({ tag: 'to', custPhone: '+19415551102', callFrom: '+19412975749', callTo: '+19415551102' });
        // Same 10 digits, different formatting -> MUST NOT match (exact equality preserved).
        await seedCase({ tag: 'fmt', custPhone: '+19415551103', callFrom: '(941) 555-1103', callTo: '+19412975749' });
        // Empty phone -> ignored when call does not mention email or does not match.
        await seedCase({ tag: 'emptyp', custPhone: '', callFrom: '', callTo: '+19412975749', transcript: 'No mention here' });
        // Older call -> ignored.
        await seedCase({ tag: 'old', custPhone: '+19415551105', callFrom: '+19415551105', callTo: '+19412975749', processedAt: olderAt });
        // Sandbox call -> ignored.
        await seedCase({ tag: 'sandbox', custPhone: '+19415551106', callFrom: '+19415551106', callTo: '+19412975749', source: 'voice_relay_sandbox' });

        await jest.isolateModulesAsync(async () => {
          jest.doMock('../models/db', () => trx);
          const rescue = require('../services/email-bounce-rescue');
          await rescue.relookAfterNewCalls({ limit: 50, rescueFn });
        });

        expect(captured.length).toBeGreaterThanOrEqual(1);
        throw ROLLBACK_DONE;
      }).catch((err) => {
        if (err !== ROLLBACK_DONE) throw err;
      });
    } finally {
      pg.off('query', onQuery);
      if (prevSelfFix === undefined) delete process.env.GATE_CALL_BOUNCE_SELF_FIX;
      else process.env.GATE_CALL_BOUNCE_SELF_FIX = prevSelfFix;
      if (prevRescue === undefined) delete process.env.EMAIL_BOUNCE_TRANSCRIPT_RESCUE;
      else process.env.EMAIL_BOUNCE_TRANSCRIPT_RESCUE = prevRescue;
    }

    const matchedThisRun = rescueFn.mock.calls.map(([email]) => email);
    expect(matchedThisRun.sort()).toEqual([fromMatch.email, toMatch.email].sort());
    let idx = 0;
    const nativeSql = captured[0].sql.replace(/\?/g, () => `$${++idx}`);
    plan = await explainNative(nativeSql, captured[0].bindings);
    expect(plan).toContain('call_log_from_phone_last10_index');
    expect(plan).toContain('call_log_to_phone_last10_index');
  });
});
