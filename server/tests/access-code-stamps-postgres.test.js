'use strict';

/**
 * Live Postgres proof for Wave 4B access-code-capture receipt verification stamps
 * (migration 20261219063000_access_code_receipt_verification_stamps.js):
 *   1. Migration lifecycle (up / idempotent up / down / up) for the 3 nullable
 *      columns on data_hygiene_source_extractions.
 *   2. Cold tick stamps matching terminal receipts with zero LLM re-reads, and
 *      warm ticks skip stamped emails and calls without re-evaluating hashes.
 *   3. Raw SQL updates to EVERY hash-input column on emails and call_log
 *      immediately invalidate the row's stamp and return it as a candidate.
 *   4. Cross-table changes (customers email/phone/deleted_at, bid_opportunity_emails
 *      insert/delete, deleted receipt, newer conflicting receipt, >24h TTL expiry)
 *      immediately invalidate stamps and preserve 100% behavioral parity.
 */
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');
const knexLib = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn((_name, work) => work()) }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const RUN = `wave4b-${randomUUID().slice(0, 8)}`;
const ROLLBACK_DONE = Symbol('rollback_done');

const describePg = SKIP ? describe.skip : describe;

describePg('Wave 4B access-code receipt verification stamps (PostgreSQL)', () => {
  let pg;
  let migration;
  let access;
  let numbers;

  const NOW = new Date('2040-03-10T16:00:00Z');
  const SINCE = '2040-01-01T00:00:00Z';
  const AUTH = 'mx.google.com; dkim=pass header.d=example.invalid header.s=s1; spf=pass smtp.mailfrom=example.invalid';

  async function columnsPresent(conn = pg) {
    const res = await conn.raw(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'data_hygiene_source_extractions'
        AND column_name = ANY(?)
      ORDER BY column_name
    `, [['verified_at', 'verified_dep_fp', 'verified_row_version']]);
    return res.rows.map((r) => r.column_name);
  }

  async function withRolledBackTrx(fn) {
    await pg.transaction(async (trx) => {
      await fn(trx);
      throw ROLLBACK_DONE;
    }).catch((err) => {
      if (err !== ROLLBACK_DONE) throw err;
    });
  }

  async function runPasses(trx, { readEmail, readCall } = {}) {
    const prevEnv = {
      sms: process.env.GATE_ACCESS_CODES_SECTION_SINCE,
      calls: process.env.GATE_ACCESS_CODES_CALLS_SINCE,
      emails: process.env.GATE_ACCESS_CODES_EMAILS_SINCE,
    };
    delete process.env.GATE_ACCESS_CODES_SECTION_SINCE;
    process.env.GATE_ACCESS_CODES_CALLS_SINCE = SINCE;
    process.env.GATE_ACCESS_CODES_EMAILS_SINCE = SINCE;
    try {
      return await access.runAccessCodeNet({
        now: NOW,
        conn: trx,
        read: jest.fn(async () => ({ items: [] })),
        readCall: readCall || jest.fn(async () => ({ items: [] })),
        readEmail: readEmail || jest.fn(async () => ({ items: [] })),
      });
    } finally {
      if (prevEnv.sms === undefined) delete process.env.GATE_ACCESS_CODES_SECTION_SINCE;
      else process.env.GATE_ACCESS_CODES_SECTION_SINCE = prevEnv.sms;
      if (prevEnv.calls === undefined) delete process.env.GATE_ACCESS_CODES_CALLS_SINCE;
      else process.env.GATE_ACCESS_CODES_CALLS_SINCE = prevEnv.calls;
      if (prevEnv.emails === undefined) delete process.env.GATE_ACCESS_CODES_EMAILS_SINCE;
      else process.env.GATE_ACCESS_CODES_EMAILS_SINCE = prevEnv.emails;
    }
  }

  async function seedCustomer(trx, extra = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id,
      first_name: 'Stamp',
      last_name: 'Customer',
      phone: testPhone(),
      email: `${RUN}-${id.slice(0, 8)}@example.invalid`,
      ...extra,
    });
    return id;
  }

  async function seedEmail(trx, extra = {}) {
    const id = randomUUID();
    await trx('emails').insert({
      id,
      gmail_id: `${RUN}-g-${id}`,
      gmail_thread_id: `${RUN}-t-${id}`,
      customer_id: null,
      from_address: `${RUN}-${id.slice(0, 8)}@example.invalid`,
      subject: 'Gate access',
      body_text: 'The gate code is #4821',
      body_html: '<p>The gate code is #4821</p>',
      received_at: new Date('2040-03-10T15:00:00Z'),
      created_at: new Date('2026-01-01T00:00:00Z'),
      classification: 'customer_request',
      label_ids: JSON.stringify(['INBOX']),
      list_unsubscribe: null,
      authentication_results: AUTH,
      ...extra,
    });
    return id;
  }

  async function seedCall(trx, extra = {}) {
    const id = randomUUID();
    const ourNumber = numbers.locations.parrish.number;
    await trx('call_log').insert({
      id,
      customer_id: null,
      direction: 'inbound',
      from_phone: '+19415550199',
      to_phone: ourNumber,
      transcription: 'Caller: The gate code is #4417.',
      transcription_status: 'completed',
      processing_status: 'completed',
      source: 'twilio',
      created_at: new Date('2040-03-10T15:00:00Z'),
      ...extra,
    });
    return id;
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
    migration = require('../models/migrations/20261219063000_access_code_receipt_verification_stamps');
    access = require('../services/access-code-capture');
    numbers = require('../config/twilio-numbers');
    await migration.up(pg);
  }, 30000);

  afterAll(async () => {
    if (!pg) return;
    await migration.up(pg).catch(() => {});
    await pg.destroy();
  });

  test('migration up is idempotent and down/up cleanly drops and recreates the 3 nullable stamp columns', async () => {
    await withRolledBackTrx(async (trx) => {
      await migration.up(trx);
      expect(await columnsPresent(trx)).toEqual(['verified_at', 'verified_dep_fp', 'verified_row_version']);

      await migration.down(trx);
      expect(await columnsPresent(trx)).toEqual([]);

      await migration.up(trx);
      expect(await columnsPresent(trx)).toEqual(['verified_at', 'verified_dep_fp', 'verified_row_version']);
    });
  });

  test('stamps verified email and call receipts on the first post-receipt tick and skips them on warm ticks with zero LLM calls', async () => {
    await withRolledBackTrx(async (trx) => {
      const custId = await seedCustomer(trx, { email: `${RUN}-warm@example.invalid`, phone: '+19415550171' });
      const emailId = await seedEmail(trx, { customer_id: custId, from_address: `${RUN}-warm@example.invalid` });
      const callId = await seedCall(trx, { customer_id: custId, from_phone: '+19415550171' });

      const readEmail = jest.fn(async () => ({ items: [] }));
      const readCall = jest.fn(async () => ({ items: [] }));

      // Tick 1: brand-new email & call -> read once, receipts created unstamped.
      const t1 = await runPasses(trx, { readEmail, readCall });
      expect(t1.emails.read).toBe(1);
      expect(t1.calls.read).toBe(1);
      expect(readEmail).toHaveBeenCalledTimes(1);
      expect(readCall).toHaveBeenCalledTimes(1);

      const r1Email = await trx('data_hygiene_source_extractions').where({ source_type: 'email', source_id: emailId }).first();
      const r1Call = await trx('data_hygiene_source_extractions').where({ source_type: 'call_log', source_id: callId }).first();
      expect(r1Email.verified_at).toBeNull();
      expect(r1Call.verified_at).toBeNull();

      // Tick 2: cold stamp tick -> hashes match -> stamps receipts, zero LLM reads, zero candidates.
      const t2 = await runPasses(trx, { readEmail, readCall });
      expect(t2.emails.scanned).toBe(0);
      expect(t2.calls.scanned).toBe(0);
      expect(readEmail).toHaveBeenCalledTimes(1);
      expect(readCall).toHaveBeenCalledTimes(1);

      const r2Email = await trx('data_hygiene_source_extractions').where({ id: r1Email.id }).first();
      const r2Call = await trx('data_hygiene_source_extractions').where({ id: r1Call.id }).first();
      expect(r2Email.verified_row_version).toMatch(/^\d+:\d+:\(\d+,\d+\)$/);
      expect(r2Email.verified_dep_fp).toMatch(/^[0-9a-f]{32}$/);
      expect(r2Email.verified_at).not.toBeNull();
      expect(r2Call.verified_row_version).toMatch(/^\d+:\d+:\(\d+,\d+\)$/);
      expect(r2Call.verified_dep_fp).toBe(r2Email.verified_dep_fp);
      expect(r2Call.verified_at).not.toBeNull();

      // Tick 3: warm tick -> stamps match -> verified_at is untouched (no UPDATE needed), zero LLM reads.
      // Backdate verified_at by 1 hour inside the same transaction so PG now() (tx-constant) differs from the sentinel.
      await trx.raw(
        `UPDATE data_hygiene_source_extractions SET verified_at = now() - interval '1 hour' WHERE id IN (?, ?)`,
        [r1Email.id, r1Call.id],
      );
      const sentinelEmail = await trx('data_hygiene_source_extractions').where({ id: r1Email.id }).first();
      const sentinelCall = await trx('data_hygiene_source_extractions').where({ id: r1Call.id }).first();
      expect(new Date(sentinelEmail.verified_at).getTime()).toBeLessThan(new Date(r2Email.verified_at).getTime());
      expect(new Date(sentinelCall.verified_at).getTime()).toBeLessThan(new Date(r2Call.verified_at).getTime());

      const t3 = await runPasses(trx, { readEmail, readCall });
      expect(t3.emails.scanned).toBe(0);
      expect(t3.calls.scanned).toBe(0);
      const r3Email = await trx('data_hygiene_source_extractions').where({ id: r1Email.id }).first();
      const r3Call = await trx('data_hygiene_source_extractions').where({ id: r1Call.id }).first();
      expect(new Date(r3Email.verified_at).getTime()).toBe(new Date(sentinelEmail.verified_at).getTime());
      expect(new Date(r3Call.verified_at).getTime()).toBe(new Date(sentinelCall.verified_at).getTime());
    });
  });

  test('raw SQL edits to every email hash-input column immediately invalidate the stamp and re-queue the email', async () => {
    const altCustEmail = `${RUN}-alt@example.invalid`;
    const mutations = [
      ['customer_id', async (trx, emailId, ctx) => trx.raw('UPDATE emails SET customer_id = ? WHERE id = ?', [ctx.altCustId, emailId])],
      ['from_address', async (trx, emailId) => trx.raw('UPDATE emails SET from_address = ? WHERE id = ?', [`${RUN}-edited@example.invalid`, emailId])],
      ['subject', async (trx, emailId) => trx.raw("UPDATE emails SET subject = 'Updated gate subject' WHERE id = ?", [emailId])],
      ['classification', async (trx, emailId) => trx.raw("UPDATE emails SET classification = 'general' WHERE id = ?", [emailId])],
      ['label_ids', async (trx, emailId) => trx.raw("UPDATE emails SET label_ids = '[\"INBOX\",\"SPAM\"]'::jsonb WHERE id = ?", [emailId])],
      ['list_unsubscribe', async (trx, emailId) => trx.raw("UPDATE emails SET list_unsubscribe = '<mailto:u@example.invalid>' WHERE id = ?", [emailId])],
      ['authentication_results', async (trx, emailId) => trx.raw("UPDATE emails SET authentication_results = 'dkim=fail' WHERE id = ?", [emailId])],
      ['body_text', async (trx, emailId) => trx.raw("UPDATE emails SET body_text = 'New gate code is #9999' WHERE id = ?", [emailId])],
      ['body_html', async (trx, emailId) => trx.raw("UPDATE emails SET body_html = '<p>New gate code #8888</p>' WHERE id = ?", [emailId])],
    ];

    for (const [colName, mutate] of mutations) {
       
      await withRolledBackTrx(async (trx) => {
        const custId = await seedCustomer(trx, { email: `${RUN}-${colName}@example.invalid` });
        const altCustId = await seedCustomer(trx, { email: altCustEmail });
        const emailId = await seedEmail(trx, { customer_id: custId, from_address: `${RUN}-${colName}@example.invalid` });

        // Tick 1 (process) + Tick 2 (stamp)
        await runPasses(trx);
        await runPasses(trx);
        const stamped = await trx('data_hygiene_source_extractions').where({ source_type: 'email', source_id: emailId }).first();
        expect(stamped.verified_at).not.toBeNull();

        await mutate(trx, emailId, { custId, altCustId });
        const res = await runPasses(trx);
        expect({ colName, scanned: res.emails.scanned }).toEqual({ colName, scanned: 1 });
      });
    }
  });

  test('raw SQL edits to every call_log hash-input column immediately invalidate the stamp and re-queue the call', async () => {
    const mutations = [
      ['customer_id', async (trx, callId, ctx) => trx.raw('UPDATE call_log SET customer_id = ? WHERE id = ?', [ctx.altCustId, callId])],
      ['direction', async (trx, callId) => trx.raw("UPDATE call_log SET direction = 'outbound-api' WHERE id = ?", [callId])],
      ['from_phone', async (trx, callId) => trx.raw("UPDATE call_log SET from_phone = '+19415550188' WHERE id = ?", [callId])],
      ['to_phone', async (trx, callId) => trx.raw("UPDATE call_log SET to_phone = '+19415550177' WHERE id = ?", [callId])],
      ['processing_status', async (trx, callId, ctx) => {
        // A call marked spam is re-queued to clear what it previously filed.
        await trx('customer_access_codes').insert({
          customer_id: ctx.custId, kind: 'neighborhood_gate', code: '#4417', life: 'standing', status: 'found',
          source_type: 'call', source_id: callId, source_quote: '#4417', source_at: NOW, value_hash: access.valueHash('#4417', null),
        });
        await trx.raw("UPDATE call_log SET processing_status = 'spam' WHERE id = ?", [callId]);
      }],
      ['transcription_status', async (trx, callId) => trx.raw("UPDATE call_log SET transcription_status = 'retranscribed' WHERE id = ?", [callId])],
      ['transcription', async (trx, callId) => trx.raw("UPDATE call_log SET transcription = 'Caller: Gate code changed to #7777.' WHERE id = ?", [callId])],
    ];

    for (const [colName, mutate] of mutations) {
       
      await withRolledBackTrx(async (trx) => {
        const custId = await seedCustomer(trx, { phone: '+19415550191' });
        const altCustId = await seedCustomer(trx, { phone: '+19415550192' });
        const callId = await seedCall(trx, { customer_id: custId, from_phone: '+19415550191' });

        await runPasses(trx);
        await runPasses(trx);
        const stamped = await trx('data_hygiene_source_extractions').where({ source_type: 'call_log', source_id: callId }).first();
        expect(stamped.verified_at).not.toBeNull();

        await mutate(trx, callId, { custId, altCustId });
        const res = await runPasses(trx);
        expect({ colName, scanned: res.calls.scanned }).toEqual({ colName, scanned: 1 });
      });
    }
  });

  test('cross-table changes (customers email/phone/deleted_at, bid_opportunity_emails, deleted receipt, >24h TTL) invalidate stamps', async () => {
    // 1. Customer email ownership changes (unlinked email gains a matching live customer, then soft-deleted).
    await withRolledBackTrx(async (trx) => {
      const sender = `${RUN}-owner@example.invalid`;
      const emailId = await seedEmail(trx, { customer_id: null, from_address: sender });
      await runPasses(trx);
      await runPasses(trx);
      const before = await trx('data_hygiene_source_extractions').where({ source_type: 'email', source_id: emailId }).first();
      expect(before.verified_at).not.toBeNull();

      // New customer claims that email address -> emailOwnerSql changes -> must re-scan!
      const newCustId = await seedCustomer(trx, { email: sender });
      const afterInsert = await runPasses(trx);
      expect(afterInsert.emails.scanned).toBe(1);
      // Advance the newer receipt's timestamp past the transaction-frozen now()
      // so the single-transaction test faithfully models a later tick.
      await trx('data_hygiene_source_extractions')
        .where({ source_type: 'email', source_id: emailId })
        .whereNot({ id: before.id })
        .update({ last_attempted_at: trx.raw("last_attempted_at + interval '1 minute'") });
      await runPasses(trx); // re-stamp under new owner

      // Soft-deleting that customer changes emailOwnerSql back to NULL -> must re-scan!
      await trx('customers').where({ id: newCustId }).update({ deleted_at: new Date('2040-03-10T15:30:00Z') });
      const afterDelete = await runPasses(trx);
      expect(afterDelete.emails.scanned).toBe(1);
    });

    // 2. Customer phone ownership changes (unlinked call gains matching customer phone).
    await withRolledBackTrx(async (trx) => {
      const phone = '+19415550166';
      await seedCall(trx, { customer_id: null, from_phone: phone });
      await runPasses(trx);
      await runPasses(trx);

      const custId = await seedCustomer(trx, { phone: '+19415550165' });
      // Unrelated customer insert changes dep_fp, re-verifies hash, 0 candidates, re-stamps cleanly.
      const unrelated = await runPasses(trx);
      expect(unrelated.calls.scanned).toBe(0);

      // Updating that customer's phone to match the call -> callOwnerSql changes -> must re-scan!
      await trx('customers').where({ id: custId }).update({ phone });
      const afterPhone = await runPasses(trx);
      expect(afterPhone.calls.scanned).toBe(1);
    });

    // 3. bid_opportunity_emails insert & delete flips bid_filed in EMAIL_HASH_SQL.
    await withRolledBackTrx(async (trx) => {
      const emailId = await seedEmail(trx);
      await runPasses(trx);
      await runPasses(trx);
      const beforeBid = await trx('data_hygiene_source_extractions').where({ source_type: 'email', source_id: emailId }).first();

      const bidOppId = randomUUID();
      await trx('bid_opportunities').insert({
        id: bidOppId, project_title: 'Sample Bid', status: 'new', source: 'gov_email',
      });
      const linkId = randomUUID();
      await trx('bid_opportunity_emails').insert({
        id: linkId, bid_id: bidOppId, email_id: emailId, kind: 'invite', received_at: NOW,
      });
      const afterBidAdd = await runPasses(trx);
      expect(afterBidAdd.emails.scanned).toBe(1);
      await trx('data_hygiene_source_extractions')
        .where({ source_type: 'email', source_id: emailId })
        .whereNot({ id: beforeBid.id })
        .update({ last_attempted_at: trx.raw("last_attempted_at + interval '1 minute'") });
      await runPasses(trx); // re-stamp

      await trx('bid_opportunity_emails').where({ id: linkId }).del();
      const afterBidDel = await runPasses(trx);
      expect(afterBidDel.emails.scanned).toBe(1);
    });

    // 4. Deleting a receipt or aging verified_at past 24 hours forces re-evaluation.
    await withRolledBackTrx(async (trx) => {
      const emailId = await seedEmail(trx);
      await runPasses(trx);
      await runPasses(trx);
      const r = await trx('data_hygiene_source_extractions').where({ source_type: 'email', source_id: emailId }).first();
      expect(r.verified_at).not.toBeNull();

      // Age verified_at past 24h -> hash still matches, so 0 LLM reads and verified_at refreshes!
      await trx('data_hygiene_source_extractions')
        .where({ id: r.id })
        .update({ verified_at: trx.raw("now() - interval '25 hours'") });
      const readEmail = jest.fn(async () => ({ items: [] }));
      const afterExpiry = await runPasses(trx, { readEmail });
      expect(afterExpiry.emails.scanned).toBe(0);
      expect(readEmail).not.toHaveBeenCalled();
      const refreshed = await trx('data_hygiene_source_extractions').where({ id: r.id }).first();
      expect(new Date(refreshed.verified_at).getTime()).toBeGreaterThan(Date.now() - 60000);

      // Deleting the receipt returns the email as a candidate immediately.
      await trx('data_hygiene_source_extractions').where({ id: r.id }).del();
      const afterReceiptDelete = await runPasses(trx, { readEmail });
      expect(afterReceiptDelete.emails.scanned).toBe(1);
    });
  });
});
