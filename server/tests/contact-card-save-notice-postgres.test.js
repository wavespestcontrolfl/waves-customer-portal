'use strict';

// Postgres concurrency & retry test for contact_card_save_notices
// (migration 20261218100100_contact_card_save_notices.js, GATE_CONTACT_FULL_ACCESS).
// Proves Stripe text SetupIntent IDs (seti_...) persist cleanly, concurrent
// callers claim exactly once, failed deliveries remain retryable, and completed
// sends stay permanently deduplicated.

const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('crypto');

const describePg = SKIP ? describe.skip : describe;

describePg('contact_card_save_notices (Postgres atomic claim)', () => {
  let db;
  let emailSendSpy;
  let ContactGrants;
  const setupIntentIds = [];

  beforeAll(() => {
    db = require('../models/db');
    const EmailService = require('../services/email');
    emailSendSpy = jest.spyOn(EmailService, 'send');
    ContactGrants = require('../services/contact-access-grants');
  });

  beforeEach(() => {
    process.env.GATE_CONTACT_FULL_ACCESS = 'true';
    emailSendSpy.mockReset();
  });

  afterEach(async () => {
    delete process.env.GATE_CONTACT_FULL_ACCESS;
    if (setupIntentIds.length) {
      await db('contact_card_save_notices').whereIn('setup_intent_id', setupIntentIds).del();
      setupIntentIds.length = 0;
    }
  });

  afterAll(async () => {
    if (emailSendSpy) emailSendSpy.mockRestore();
    if (db) await db.destroy();
  });

  test('claims a Stripe seti_ ID atomically across concurrent callers and retries after a failed send', async () => {
    const customerId = randomUUID();
    const customer = {
      id: customerId,
      account_id: customerId,
      is_primary_profile: true,
      first_name: 'Jordan',
      email: 'holder@example.test',
    };
    const contact = { name: 'Taylor Spouse', slot: 1 };

    // 1. Two concurrent callers for the same seti_ ID send exactly ONE email.
    const concurrentId = `seti_pg_concurrent_${randomUUID().slice(0, 8)}`;
    setupIntentIds.push(concurrentId);
    let releaseEmail;
    emailSendSpy.mockImplementation(() => new Promise((resolve) => {
      releaseEmail = () => resolve({ ok: true });
    }));

    const callA = ContactGrants.notifyHolderOfContactCardSave({ customer, contact, setupIntentId: concurrentId, database: db });
    const callB = ContactGrants.notifyHolderOfContactCardSave({ customer, contact, setupIntentId: concurrentId, database: db });

    // The winner's send may take a while on a busy machine; then time for the other caller's INSERT ... ON CONFLICT.
    for (let i = 0; i < 100 && !emailSendSpy.mock.calls.length; i += 1) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 80));
    expect(emailSendSpy).toHaveBeenCalledTimes(1);
    releaseEmail();

    const [resA, resB] = await Promise.all([callA, callB]);
    const results = [resA, resB];
    expect(results.filter((r) => r.ok === true)).toHaveLength(1);
    expect(results.filter((r) => r.skipped === 'already_claimed')).toHaveLength(1);

    const sentRow = await db('contact_card_save_notices').where({ setup_intent_id: concurrentId }).first();
    expect(sentRow.status).toBe('sent');
    expect(sentRow.sent_at).not.toBeNull();

    // Subsequent webhook replay stays skipped.
    const replay = await ContactGrants.notifyHolderOfContactCardSave({ customer, contact, setupIntentId: concurrentId, database: db });
    expect(replay).toEqual({ ok: false, skipped: 'already_claimed' });
    expect(emailSendSpy).toHaveBeenCalledTimes(1);

    // 2. Failed send flips to 'failed' so the next retry claims and delivers.
    const retryId = `seti_pg_retry_${randomUUID().slice(0, 8)}`;
    setupIntentIds.push(retryId);
    emailSendSpy.mockReset();
    emailSendSpy.mockResolvedValueOnce({ ok: false, error: 'smtp timeout' });

    const firstTry = await ContactGrants.notifyHolderOfContactCardSave({ customer, contact, setupIntentId: retryId, database: db });
    expect(firstTry.ok).toBe(false);
    const failedRow = await db('contact_card_save_notices').where({ setup_intent_id: retryId }).first();
    expect(failedRow.status).toBe('failed');

    emailSendSpy.mockResolvedValueOnce({ ok: true });
    const secondTry = await ContactGrants.notifyHolderOfContactCardSave({ customer, contact, setupIntentId: retryId, database: db });
    expect(secondTry.ok).toBe(true);
    const recoveredRow = await db('contact_card_save_notices').where({ setup_intent_id: retryId }).first();
    expect(recoveredRow.status).toBe('sent');
  });
});
