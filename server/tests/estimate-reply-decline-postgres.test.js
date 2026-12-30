'use strict';

// Real migrated PostgreSQL integration test for sweepEstimateReplyDeclines.
// Verifies UUID/varchar join safety on email_messages, sent_at cutoff,
// recipient_email_snapshot & deadline match, won-lead preservation,
// historical completed recurring visits, phone-only SMS reversal, shadow mode,
// and atomic live decline + open-lead lost in rollback transactions.
// Synthetic names & addresses only.

jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
if (!SKIP && !['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) {
  throw new Error('estimate-reply-decline-postgres requires a local database.');
}

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('crypto');

const mockDeliverOpsDigest = jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'notif-pg-1' }));
jest.mock('../services/ops-digest', () => ({ deliverOpsDigest: (...args) => mockDeliverOpsDigest(...args) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/inbox-hygiene', () => ({
  hasAlignedAuth: jest.fn((auth) => String(auth || '').includes('dkim=pass')),
}));

const { sweepEstimateReplyDeclines } = require('../services/estimate-reply-decline-sweep');

postgres('estimate-reply-decline-sweep on real Postgres', () => {
  let db;
  let trx;

  beforeAll(async () => {
    db = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    if (!(await db.schema.hasTable('knex_migrations'))) throw new Error('Run migrations first');
  });

  beforeEach(async () => {
    mockDeliverOpsDigest.mockClear();
    mockDeliverOpsDigest.mockResolvedValue({ ok: true, channel: 'in_app', id: 'notif-pg-1' });
    trx = await db.transaction();
  });

  afterEach(async () => {
    await trx?.rollback();
    trx = null;
  });

  afterAll(async () => {
    await db?.destroy();
  });

  async function seedDeclineScenario({
    phoneOnlySmsAfter = false,
    queuedOnly = false,
    leadStatus = 'estimate_viewed',
    historicalCompletedRecurring = false,
    extendedDeadline = false,
    staffDisposition = null,
    invalidationPending = false,
  } = {}) {
    const custId = randomUUID();
    const estId = randomUUID();
    const leadId = randomUUID();
    const tag = custId.slice(0, 8);
    const email = `decl-${tag}@example.test`;
    const phone = testPhone();
    const subject = `Should I close out your pest control estimate, Jordan${tag}?`;
    const sentAt = new Date('2026-12-09T16:25:00Z');
    const replyAt = new Date('2026-12-09T16:40:00Z');
    const deadlineIso = '2026-12-11T16:00:00.000Z';
    const expiresAt = extendedDeadline ? new Date('2026-12-18T16:00:00.000Z') : new Date(deadlineIso);

    await trx('customers').insert({
      id: custId, first_name: 'Jordan', last_name: `Sample${tag}`, phone, email, active: true, pipeline_stage: 'quoted',
    });
    await trx('estimates').insert({
      id: estId, customer_id: custId, status: 'viewed', token: randomUUID().replace(/-/g, ''),
      estimate_slug: `EST-2026-${tag}`, customer_name: `Jordan Sample${tag}`, customer_email: email, customer_phone: phone,
      category: 'RESIDENTIAL', expires_at: expiresAt, monthly_total: 42, onetime_total: 99,
      ...(staffDisposition ? { disposition: staffDisposition, disposition_source: 'staff', decline_reason: 'Staff recorded reason' } : {}),
      estimate_data: invalidationPending ? { estimatorEngine: { invalidation_pending_at: '2026-12-10T09:00:00Z' } } : {},
    });
    await trx('leads').insert({
      id: leadId, estimate_id: estId, customer_id: custId, status: leadStatus, first_name: 'Jordan', phone,
    });
    await trx('email_messages').insert({
      id: randomUUID(), estimate_id: estId, recipient_id: custId, recipient_type: 'customer',
      recipient_email_snapshot: email, template_key: 'estimate.engage_expiring',
      status: queuedOnly ? 'queued' : 'unsubscribed', sent_at: queuedOnly ? null : sentAt,
      subject_snapshot: subject, trigger_event_id: `estimate_followup_engage_expiring_engaged:${estId}:${deadlineIso}`,
    });
    await trx('emails').insert({
      id: randomUUID(), gmail_id: `gm-${tag}`, gmail_thread_id: `thr-${tag}`, from_address: email,
      to_address: 'contact@wavespestcontrol.com', subject: `Re: ${subject}`,
      body_text: 'Please close my estimate. Thank you.', label_ids: JSON.stringify(['INBOX']),
      authentication_results: 'dkim=pass header.d=example.test', received_at: replyAt,
    });
    if (historicalCompletedRecurring) {
      await trx('scheduled_services').insert({
        id: randomUUID(), customer_id: custId, is_recurring: true, status: 'completed', scheduled_date: '2025-06-01', service_type: 'General Pest',
      });
    }
    if (phoneOnlySmsAfter) {
      const convId = randomUUID();
      await trx('conversations').insert({ id: convId, customer_id: null, contact_phone: phone, channel: 'sms' });
      await trx('messages').insert({
        id: randomUUID(), conversation_id: convId, direction: 'inbound', channel: 'sms', author_type: 'customer',
        body: 'Actually hold on, can we talk?', created_at: new Date('2026-12-09T17:00:00Z'),
      });
    }
    return { custId, estId, leadId };
  }

  test('executes real Postgres join cleanly, preserves won leads, allows historical completed visits, and skips extended/queued/SMS-reversed quotes', async () => {
    const now = new Date('2026-12-10T11:00:00Z');
    const clean = await seedDeclineScenario({ historicalCompletedRecurring: true });
    const wonLeadCase = await seedDeclineScenario({ leadStatus: 'won', staffDisposition: 'declined_price' });
    const queued = await seedDeclineScenario({ queuedOnly: true });
    const smsRev = await seedDeclineScenario({ phoneOnlySmsAfter: true });
    const extended = await seedDeclineScenario({ extendedDeadline: true });
    const invalidLink = await seedDeclineScenario({ invalidationPending: true });

    // Shadow mode
    const shadow = await sweepEstimateReplyDeclines({ conn: trx, now, env: {} });
    expect(shadow.mode).toBe('shadow');
    expect(new Set(shadow.hits.map((h) => h.id))).toEqual(new Set([clean.estId, wonLeadCase.estId]));
    expect((await trx('estimates').where({ id: clean.estId }).first('status')).status).toBe('viewed');
    expect((await trx('estimates').where({ id: extended.estId }).first('status')).status).toBe('viewed');
    expect((await trx('estimates').where({ id: invalidLink.estId }).first('status')).status).toBe('viewed');

    // Live mode: declines eligible quotes, marks open lead lost, NEVER overwrites won lead or staff disposition
    const live = await sweepEstimateReplyDeclines({ conn: trx, now, env: { GATE_ESTIMATE_REPLY_AUTO_CLOSE: 'true' } });
    expect(live.mode).toBe('live');
    expect(new Set(live.hits.map((h) => h.id))).toEqual(new Set([clean.estId, wonLeadCase.estId]));
    expect((await trx('estimates').where({ id: clean.estId }).first('status')).status).toBe('declined');
    const staffRow = await trx('estimates').where({ id: wonLeadCase.estId }).first('status', 'disposition', 'disposition_source', 'decline_reason', 'estimate_data');
    expect(staffRow).toMatchObject({ status: 'declined', disposition: 'declined_price', disposition_source: 'staff', decline_reason: 'Staff recorded reason' });
    expect(staffRow.estimate_data.replyAutoClose.disposition).toBe('declined_by_customer');
    expect((await trx('leads').where({ id: clean.leadId }).first('status')).status).toBe('lost');
    expect((await trx('leads').where({ id: wonLeadCase.leadId }).first('status')).status).toBe('won');
    expect((await trx('estimates').where({ id: queued.estId }).first('status')).status).toBe('viewed');
    expect((await trx('estimates').where({ id: smsRev.estId }).first('status')).status).toBe('viewed');
    expect((await trx('estimates').where({ id: extended.estId }).first('status')).status).toBe('viewed');
    expect((await trx('estimates').where({ id: invalidLink.estId }).first('status')).status).toBe('viewed');
  });
});
