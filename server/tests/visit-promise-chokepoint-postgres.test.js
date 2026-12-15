'use strict';
const crypto = require('crypto');
const knex = require('knex');
const { assertAutomatedVisitMovesAllowed } = require('../services/scheduling/visit-promise-chokepoint');
const { tryLockCustomerComms } = require('../utils/customer-comms-lock');

const SKIP = !process.env.DATABASE_URL;

function parseSafeLocalTestDb(urlStr) {
  const parsed = new URL(urlStr);
  const hostOk = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  const database = parsed.pathname.replace(/^\//, '');
  const dbOk = database === 'waves_test' || /^waves_qa_[0-9a-f]{32}$/.test(database);
  if (!hostOk || !dbOk) throw new Error(`Refusing non-local test DB: ${parsed.hostname}/${database}`);
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    user: decodeURIComponent(parsed.username || ''),
    password: decodeURIComponent(parsed.password || ''),
    database,
  };
}

(SKIP ? describe.skip : describe)('visit-promise-chokepoint (PostgreSQL integration)', () => {
  let db;
  const suffix = crypto.randomBytes(6).toString('hex');
  const customerId = crypto.randomUUID();
  const visit1Id = crypto.randomUUID();
  const visit2Id = crypto.randomUUID();
  const rootOneTimeId = crypto.randomUUID();
  const estimateId = crypto.randomUUID();
  const emailMsgId = crypto.randomUUID();
  const reminderId = crypto.randomUUID();

  beforeAll(async () => {
    db = knex({ client: 'pg', connection: parseSafeLocalTestDb(process.env.DATABASE_URL), pool: { min: 1, max: 4 } });
    await db('customers').insert({
      id: customerId,
      first_name: `Choke_${suffix}`,
      last_name: 'Test',
      phone: `941555${String(Math.floor(1000 + Math.random() * 8999))}`,
      active: true,
    });
    await db('estimates').insert({ id: estimateId, customer_id: customerId });
    await db('scheduled_services').insert([
      {
        id: visit1Id,
        customer_id: customerId,
        scheduled_date: '2026-12-22',
        window_start: '10:00:00',
        window_end: '11:00:00',
        status: 'confirmed',
        service_type: 'Quarterly Pest Control Service',
        is_recurring: true,
        recurring_parent_id: null,
      },
      {
        id: visit2Id,
        customer_id: customerId,
        scheduled_date: '2026-12-29',
        window_start: '10:00:00',
        window_end: '11:00:00',
        status: 'confirmed',
        service_type: 'Quarterly Pest Control Service',
        is_recurring: true,
        recurring_parent_id: visit1Id,
      },
      {
        id: rootOneTimeId,
        customer_id: customerId,
        scheduled_date: '2026-12-23',
        window_start: '14:00:00',
        window_end: '15:00:00',
        status: 'confirmed',
        service_type: 'One-Time Pest Treatment',
        is_recurring: false,
        recurring_parent_id: null,
        source_estimate_id: estimateId,
      },
    ]);
    await db('email_messages').insert({
      id: emailMsgId,
      template_key: 'estimate.accepted_signup',
      idempotency_key: `estimate.accepted_signup:${estimateId}`,
      status: 'delivered',
      recipient_email_snapshot: `choke-${suffix}@example.com`,
      sent_at: new Date('2026-12-15T12:00:00Z'),
      delivered_at: new Date('2026-12-15T12:01:00Z'),
      payload_snapshot: JSON.stringify({ appointment_line: 'Wednesday, Dec 23 · 2:00 PM' }),
    });
  });

  afterAll(async () => {
    if (db) {
      await db('appointment_reminders').where({ id: reminderId }).del().catch(() => {});
      await db('email_messages').where({ id: emailMsgId }).del().catch(() => {});
      await db('scheduled_services').whereIn('id', [visit2Id, visit1Id, rootOneTimeId]).del().catch(() => {});
      await db('estimates').where({ id: estimateId }).del().catch(() => {});
      await db('customers').where({ id: customerId }).del().catch(() => {});
      await db.destroy();
    }
  });

  test('enforces Visit 1, signup email, 24h reminder, and real PG customer-comms lock contention while allowing Visit 2 and customer/staff moves', async () => {
    const now = new Date('2026-12-15T15:00:00Z');

    // 1. Recurring Visit 1 refused for auto_dispatch
    await expect(db.transaction((trx) => assertAutomatedVisitMovesAllowed(
      trx, [{ id: visit1Id, date: '2026-12-24', windowStart: '09:00' }], { initiatedBy: 'auto_dispatch', now },
    ))).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'recurring_first_visit' });

    // 2. Customer/staff moves on Visit 1 stay exempt
    await expect(db.transaction((trx) => assertAutomatedVisitMovesAllowed(
      trx, [{ id: visit1Id, date: '2026-12-24', windowStart: '09:00' }], { initiatedBy: 'customer_self_serve', now },
    ))).resolves.toMatchObject({ checked: false, reason: 'exempt_initiator' });

    // 3. Signup-emailed root one-time visit refused
    await expect(db.transaction((trx) => assertAutomatedVisitMovesAllowed(
      trx, [{ id: rootOneTimeId, date: '2026-12-25', windowStart: '09:00' }], { initiatedBy: 'auto_dispatch', now },
    ))).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'signup_email_told' });

    // 4. Un-told recurring Visit 2 allowed
    await expect(db.transaction((trx) => assertAutomatedVisitMovesAllowed(
      trx, [{ id: visit2Id, date: '2026-12-30', windowStart: '09:00' }], { initiatedBy: 'auto_dispatch', now },
    ))).resolves.toMatchObject({ checked: true, changed: 1 });

    // 5. Real PG cross-transaction customer-comms advisory lock contention -> refused immediately (comms_in_flight)
    await db.transaction(async (holderTrx) => {
      const held = await tryLockCustomerComms(holderTrx, customerId);
      expect(held).toBe(true);
      await expect(db.transaction((moverTrx) => assertAutomatedVisitMovesAllowed(
        moverTrx, [{ id: visit2Id, date: '2026-12-30', windowStart: '09:00' }], { initiatedBy: 'auto_dispatch', now },
      ))).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'comms_in_flight' });
    });

    // 6. Visit 2 with 24h reminder sent -> refused for same-day day_replan
    await db('appointment_reminders').insert({
      id: reminderId,
      scheduled_service_id: visit2Id,
      customer_id: customerId,
      appointment_time: new Date('2026-12-29T15:00:00Z'),
      source: 'cron',
      reminder_24h_sent: true,
    });
    await expect(db.transaction((trx) => assertAutomatedVisitMovesAllowed(
      trx, [{ id: visit2Id, date: '2026-12-29', windowStart: '11:00' }], { initiatedBy: 'day_replan', now },
    ))).rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'reminder_24h_sent' });
  });
});
