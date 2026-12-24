/**
 * Pre-Jan-5 Intelligence Bar Safety Pack guards:
 * 1. SMS brand & unsigned enforcement (drafts + send_sms + reply_via_sms + schedule_sms).
 * 2. Gmail API saved signature attachment (fail-closed) across IB send_email_reply + Email page POST /send.
 * 3. Sole-phone-loss guard on update_customer & bulk_update_customers (real DB columns service_contact2_phone / service_contact3_phone).
 * 4. Gap #31 blocking-visit details on billing_visits_priced refusals.
 * 5. Comms & Tech prompt invariants (HQ 297-5749 primary, no false Virginia claim, no tech mix math).
 */

const fs = require('fs');
const path = require('path');

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn();
  fn.raw = jest.fn();
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({
  sendMessage: jest.fn(),
  getSendAsSignature: jest.fn(),
}));
jest.mock('../services/messaging/send-manual-customer-sms', () => ({
  sendManualCustomerSms: jest.fn(),
  manualSmsDeliveryState: jest.fn(() => 'accepted'),
}));

const db = require('../models/db');
const gmailClient = require('../services/email/gmail-client');
const { sendManualCustomerSms } = require('../services/messaging/send-manual-customer-sms');
const SafetyGuards = require('../services/intelligence-bar/safety-guards');
const commsTools = require('../services/intelligence-bar/comms-tools');
const emailTools = require('../services/intelligence-bar/email-tools');
const { executeTool } = require('../services/intelligence-bar/tools');
const { sendEmailMessage, __resetIdempotencyCache } = require('../services/email/send-message');
const { sendOne: sendScheduledOne } = require('../services/email/scheduled-email-sender');

describe('SMS brand & unsigned enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('blocks Waves Pest Control, legacy lawn variants, and complete signature lines while allowing appointment details and URLs', () => {
    expect(SafetyGuards.smsBrandRefusal('Hi, this is Waves confirming your Thursday visit.')).toBeNull();
    expect(SafetyGuards.smsBrandRefusal('View your prep guide at https://wavespestcontrol.com/prep')).toBeNull();
    expect(SafetyGuards.smsBrandRefusal('Yes, we can help.\nThanks!\nWaves will arrive Thursday at 9 AM.')).toBeNull();
    expect(SafetyGuards.smsBrandRefusal('Thanks for choosing Waves!')).toBeNull();
    // The customer's name, not a signature.
    expect(SafetyGuards.smsBrandRefusal('See you at 2. Thanks George')).toBeNull();
    expect(SafetyGuards.smsBrandRefusal('Your next visit is booked with Waves.')).toBeNull();

    for (const bad of [
      'Hi, this is Waves Pest Control confirming your visit.',
      'Thanks from Waves Pest Control & Lawn Care!',
      'We are on the way - Waves',
      'We are on the way - Adam',
      'See you at 2pm.\nWaves',
      'See you at 2pm.\nThanks,\nAdam',
      'See you at 2pm.\nBest,\nAdam Benetti',
      'See you Monday. Thanks, Waves',
      'Thanks, Adam',
      'All set! Best, The Waves Team',
      'See you Monday—Waves',
      'We are on the way - Waves (941) 297-5749',
      'See you Tuesday.\nWaves\n941-297-5749',
      'See you Tuesday at 9 AM - Alex from Waves',
      'See you Tuesday.\nThanks,\nAlex with Waves',
    ]) {
      expect(SafetyGuards.smsBrandRefusal(bad)).toMatchObject({
        blocked: true,
        code: 'sms_brand_violation',
      });
    }
  });

  test('sanitizeSmsDraft strips complete signature lines without deleting valid appointment sentences', () => {
    expect(SafetyGuards.sanitizeSmsDraft('Hi Taylor, Waves Pest Control can come Tuesday. Info: https://wavespestcontrol.com/pest - Waves Pest Control'))
      .toBe('Hi Taylor, Waves can come Tuesday. Info: https://wavespestcontrol.com/pest');
    expect(SafetyGuards.sanitizeSmsDraft('Yes, we can help.\nThanks!\nWaves will arrive Thursday at 9 AM.'))
      .toBe('Yes, we can help.\nThanks!\nWaves will arrive Thursday at 9 AM.');
    expect(SafetyGuards.sanitizeSmsDraft('Thanks for choosing Waves!')).toBe('Thanks for choosing Waves!');
    expect(SafetyGuards.sanitizeSmsDraft('See you Tuesday at 9 AM - Adam')).toBe('See you Tuesday at 9 AM');
    expect(SafetyGuards.sanitizeSmsDraft('See you Tuesday at 9 AM.\nWaves')).toBe('See you Tuesday at 9 AM.');
    expect(SafetyGuards.sanitizeSmsDraft('See you Monday. Thanks, Waves')).toBe('See you Monday.');
    expect(SafetyGuards.sanitizeSmsDraft('See you Monday, thanks, Adam')).toBe('See you Monday');
    expect(SafetyGuards.sanitizeSmsDraft('See you Monday—Waves')).toBe('See you Monday');
    expect(SafetyGuards.sanitizeSmsDraft('We are on the way - Waves (941) 297-5749')).toBe('We are on the way');
    const cleanedLegacy = SafetyGuards.sanitizeSmsDraft('See you Monday.\nThanks,\nWaves Pest Control & Lawn Care');
    expect(cleanedLegacy).toBe('See you Monday.');
    expect(SafetyGuards.smsBrandRefusal(cleanedLegacy)).toBeNull();
  });

  test('draft_sms hands back the cleaned text and its real length', async () => {
    db.mockImplementation(() => ({ where: () => ({ first: async () => ({ id: 'cust-1', first_name: 'Sam', last_name: 'Sample', phone: '+19415550199' }) }) }));
    const res = await executeTool('draft_sms', { customer_id: 'cust-1', message: 'Waves Pest Control can come Tuesday \u2014 9 AM.\nThanks,\nAdam', purpose: 'visit' });
    expect(res).toMatchObject({ draft: true, message: 'Waves can come Tuesday \u2014 9 AM.', char_count: 30, segments: 1 });
  });

  test('send_sms and sendSmsProposalRefusal refuse brand-violating texts before hitting Twilio', async () => {
    const proposal = await commsTools.sendSmsProposalRefusal({
      phone: '+19415550199',
      message: 'We will see you tomorrow - Waves Pest Control',
    });
    expect(proposal).toMatchObject({ blocked: true, code: 'sms_brand_violation' });

    const exec = await commsTools.executeCommsTool('send_sms', {
      phone: '+19415550199',
      message: 'Hi from Waves Pest Control!',
    });
    expect(exec).toMatchObject({ blocked: true, code: 'sms_brand_violation' });
    expect(sendManualCustomerSms).not.toHaveBeenCalled();
  });

  test('reply_via_sms and replyViaSmsProposalRefusal refuse brand-violating texts before sending', async () => {
    const proposal = await emailTools.replyViaSmsProposalRefusal({
      phone: '+19415550199',
      message: 'Got your email - Adam',
    });
    expect(proposal).toMatchObject({ blocked: true, code: 'sms_brand_violation' });

    db.mockImplementation((table) => {
      if (table === 'emails') {
        return { where: () => ({ first: async () => ({ id: 'em-1', from_address: 'sample@example.test', customer_id: 'cust-1' }) }) };
      }
      if (table === 'customers') {
        const cust = { id: 'cust-1', first_name: 'Sam', last_name: 'Sample', phone: '+19415550199' };
        return {
          where: () => ({
            first: async () => cust,
            whereNull: () => ({ first: async () => cust }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    });
    const exec = await emailTools.executeEmailTool('reply_via_sms', {
      email_id: 'em-1',
      customer_id: 'cust-1',
      message: 'We can reschedule - Waves',
    });
    expect(exec).toMatchObject({ blocked: true, code: 'sms_brand_violation' });
    expect(sendManualCustomerSms).not.toHaveBeenCalled();
  });
});

describe('Gmail saved signature attachment on IB email replies (fail-closed)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockImplementation((table) => {
      if (table === 'emails') {
        return {
          where: () => ({
            first: async () => ({
              id: 'em-sig-1',
              from_address: 'sample@example.test',
              subject: 'Schedule question',
              gmail_thread_id: 'th-sig-1',
              message_id: '<msg-1@example.test>',
            }),
            update: async () => 1,
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    });
  });

  test('stripHandTypedEmailSignOff strips hardcoded Waves team and Adam blocks without altering normal body text', () => {
    expect(SafetyGuards.stripHandTypedEmailSignOff('We can move your visit to Thursday morning.\n\nBest,\nThe Waves Pest Control Team'))
      .toBe('We can move your visit to Thursday morning.');
    expect(SafetyGuards.stripHandTypedEmailSignOff('We are confirmed for 9 AM.\n\nThank you,\nAdam Benetti\nWaves Pest Control\n(941) 297-5749'))
      .toBe('We are confirmed for 9 AM.');
    expect(SafetyGuards.stripHandTypedEmailSignOff('We can arrive Thursday at 9 AM.')).toBe('We can arrive Thursday at 9 AM.');
  });

  test('send_email_reply appends the saved Gmail signature exactly once and never doubles an existing signature', async () => {
    gmailClient.getSendAsSignature.mockResolvedValue('<table><tr><td>Waves Pest Control</td></tr></table>');
    gmailClient.sendMessage.mockResolvedValue({ id: 'gmail-msg-1' });

    const res = await emailTools.executeEmailTool('send_email_reply', {
      email_id: 'em-sig-1',
      body: 'We can visit Thursday at 9 AM.',
    });
    expect(res).toMatchObject({ success: true, providerMessageId: 'gmail-msg-1' });
    const sentHtml = gmailClient.sendMessage.mock.calls[0][2];
    expect(sentHtml).toContain('We can visit Thursday at 9 AM.');
    expect(sentHtml).toContain('class="gmail_signature"');
    expect(sentHtml).toContain('<table><tr><td>Waves Pest Control</td></tr></table>');
    expect((sentHtml.match(/gmail_signature/g) || []).length).toBe(2);

    const once = await SafetyGuards.appendSavedGmailSignatureHtml(sentHtml, gmailClient, null, 'em-sig-1');
    expect(once).toEqual({ ok: true, html: sentHtml });
  });

  test('send_email_reply refuses to send unsigned when saved signature is empty or lookup fails', async () => {
    gmailClient.getSendAsSignature.mockResolvedValueOnce('');
    const emptyRes = await emailTools.executeEmailTool('send_email_reply', {
      email_id: 'em-sig-1',
      body: 'We can visit Thursday at 9 AM.',
    });
    expect(emptyRes).toMatchObject({ blocked: true, error: expect.stringContaining('signature') });

    gmailClient.getSendAsSignature.mockRejectedValueOnce(new Error('Gmail scope missing'));
    const errRes = await emailTools.executeEmailTool('send_email_reply', {
      email_id: 'em-sig-1',
      body: 'We can visit Thursday at 9 AM.',
    });
    expect(errRes).toMatchObject({ blocked: true, error: expect.stringContaining('signature') });
    expect(gmailClient.sendMessage).not.toHaveBeenCalled();
  });

  test('quoted or empty gmail_signature markers cannot bypass fetching/attaching the real saved Waves signature', async () => {
    const quotedHtml = 'Thanks!<div class="gmail_quote"><div class="gmail_signature">Customer Sig</div></div>';
    gmailClient.getSendAsSignature.mockResolvedValueOnce('');
    const failed = await SafetyGuards.appendSavedGmailSignatureHtml(quotedHtml, gmailClient, null, 'quoted-test');
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining('signature') });

    gmailClient.getSendAsSignature.mockResolvedValueOnce('<table><tr><td>Waves</td></tr></table>');
    const signed = await SafetyGuards.appendSavedGmailSignatureHtml(quotedHtml, gmailClient, null, 'quoted-test');
    expect(signed.ok).toBe(true);
    expect(signed.html.endsWith('<div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><table><tr><td>Waves</td></tr></table></div>')).toBe(true);
  });

  test('visually empty HTML signatures fail closed and signature lookup errors never log raw provider messages', async () => {
    gmailClient.getSendAsSignature.mockResolvedValueOnce('<div><br>&nbsp;</div>');
    const blankRes = await SafetyGuards.appendSavedGmailSignatureHtml('Hello', gmailClient, null, 'blank-sig');
    expect(blankRes).toMatchObject({ ok: false, error: expect.stringContaining('signature') });

    const fakeLog = { warn: jest.fn() };
    gmailClient.getSendAsSignature.mockRejectedValueOnce(Object.assign(new Error('403 for contact@example.invalid'), { code: 'GMAIL_403' }));
    const errRes = await SafetyGuards.appendSavedGmailSignatureHtml('Hello', gmailClient, fakeLog, 'err-sig');
    expect(errRes).toMatchObject({ ok: false, error: expect.stringContaining('signature') });
    expect(fakeLog.warn.mock.calls.flat().join(' ')).not.toContain('contact@example.invalid');
    expect(fakeLog.warn.mock.calls.flat().join(' ')).toContain('GMAIL_403');
  });

  test('sendEmailMessage checks idempotency fence before fetching signature on retries', async () => {
    __resetIdempotencyCache();
    gmailClient.getSendAsSignature
      .mockResolvedValueOnce('<div>Waves</div>')
      .mockRejectedValueOnce(new Error('transient signature failure'));
    gmailClient.sendMessage.mockResolvedValueOnce({ id: 'gmail-idem-1' });

    const first = await sendEmailMessage({ to: 'a@example.invalid', subject: 'Hi', body: 'Hello', idempotencyKey: 'key-sig-idem-123' });
    const second = await sendEmailMessage({ to: 'a@example.invalid', subject: 'Hi', body: 'Hello', idempotencyKey: 'key-sig-idem-123' });
    expect(first).toEqual({ status: 200, json: { success: true, status: 'provider_accepted', messageId: 'gmail-idem-1' } });
    expect(second).toEqual(first);
    expect(gmailClient.getSendAsSignature).toHaveBeenCalledTimes(1);
    expect(gmailClient.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('scheduled-email-sender appends saved Gmail signature and requeues instead of sending unsigned when unavailable', async () => {
    const updates = [];
    const conn = Object.assign(() => ({
      where: () => ({ update: async (fields) => { updates.push(fields); return 1; } }),
    }), { fn: { now: () => 'now()' } });
    const row = { id: 'sched-1', to_address: 'a@example.invalid', subject: 'Hi', body_html: 'Scheduled body', thread_id: null, attempts: 1 };

    const missingSigGmail = { sendMessage: jest.fn(), getSendAsSignature: jest.fn(async () => '') };
    await expect(sendScheduledOne(row, { conn, gmail: missingSigGmail })).resolves.toBe('retry');
    expect(missingSigGmail.sendMessage).not.toHaveBeenCalled();
    expect(updates[0]).toMatchObject({ status: 'scheduled', last_error: expect.stringContaining('signature') });

    const okGmail = { sendMessage: jest.fn(async () => ({ id: 'gmail-sched-1' })), getSendAsSignature: jest.fn(async () => '<div>Waves</div>') };
    await expect(sendScheduledOne(row, { conn, gmail: okGmail })).resolves.toBe('sent');
    expect(okGmail.sendMessage).toHaveBeenCalledWith(
      'a@example.invalid',
      'Hi',
      'Scheduled body<div><br></div><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature"><div>Waves</div></div>',
      null,
      null,
      expect.any(Object),
    );
  });
});

describe('Sole-phone-loss guard on update_customer & bulk_update_customers', () => {
  const alexRow = {
    id: 'cust-1',
    first_name: 'Alex',
    last_name: 'Sample',
    phone: '+16145550101',
    service_contact_phone: '+19415550102',
    service_contact2_phone: null,
    service_contact3_phone: null,
  };

  test('uses real Postgres column names service_contact2_phone and service_contact3_phone', async () => {
    expect(SafetyGuards.SERVICE_CONTACT_PHONE_COLS).toEqual([
      'service_contact_phone',
      'service_contact2_phone',
      'service_contact3_phone',
    ]);
    let selectedCols = null;
    const mockDb = jest.fn(() => ({
      where: () => ({
        first: async (...cols) => {
          selectedCols = cols;
          return alexRow;
        },
      }),
    }));
    const res = await SafetyGuards.loadAndCheckPhoneReplaceProposal(mockDb, {
      customer_id: 'cust-1',
      updates: { first_name: 'Adeia', phone: '+19415550102' },
    });
    expect(selectedCols).toEqual([
      'phone', 'first_name', 'last_name',
      'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone',
    ]);
    expect(res).toMatchObject({ failed: true, modelResult: { code: 'sole_phone_loss_blocked' } });
  });

  test('blocks blanking primary phone, incomplete/malformed phone replacements, swapping holder name + phone, and promoting a service contact phone over sole holder phone', () => {
    for (const badPhone of ['', '0', '123', '9415550199 ext 123']) {
      expect(SafetyGuards.solePhoneLossRefusal(alexRow, { phone: badPhone })).toMatchObject({
        code: 'sole_phone_loss_blocked',
        error: expect.stringContaining('+16145550101'),
      });
    }
    expect(SafetyGuards.solePhoneLossRefusal(alexRow, {
      first_name: 'Adeia',
      last_name: 'SampleTwo',
      phone: '+19415550102',
    })).toMatchObject({
      code: 'sole_phone_loss_blocked',
      error: expect.stringContaining('+16145550101'),
    });
    expect(SafetyGuards.solePhoneLossRefusal(alexRow, { phone: '+19415550102' })).toMatchObject({
      code: 'sole_phone_loss_blocked',
      error: expect.stringContaining('+16145550101'),
    });
  });

  test('allows ordinary same-person phone corrections (including formatted US numbers) and swaps when the old phone is already saved in service_contact2_phone', () => {
    expect(SafetyGuards.solePhoneLossRefusal(alexRow, { phone: '+19415550199' })).toBeNull();
    expect(SafetyGuards.solePhoneLossRefusal(alexRow, { phone: '(941) 555-0199' })).toBeNull();
    const backedUp = { ...alexRow, service_contact2_phone: '+16145550101' };
    expect(SafetyGuards.solePhoneLossRefusal(backedUp, { first_name: 'Adeia', phone: '+19415550102' })).toBeNull();
  });

  test('does not mistake a different country code sharing the last 10 digits for a backup copy (phoneIdentityKey)', () => {
    const intlRow = {
      ...alexRow,
      phone: '+446145550101',
      service_contact_phone: '+16145550101',
      service_contact2_phone: null,
      service_contact3_phone: null,
    };
    expect(SafetyGuards.solePhoneLossRefusal(intlRow, { phone: '' })).toMatchObject({
      code: 'sole_phone_loss_blocked',
      error: expect.stringContaining('+446145550101'),
    });
    expect(SafetyGuards.solePhoneLossRefusal(intlRow, { first_name: 'Adeia', phone: '+19415550199' })).toMatchObject({
      code: 'sole_phone_loss_blocked',
      error: expect.stringContaining('+446145550101'),
    });
    // Replacing with a different-country number sharing the last 10 digits during a swap is also blocked
    expect(SafetyGuards.solePhoneLossRefusal(intlRow, { first_name: 'Adeia', phone: '+16145550101' })).toMatchObject({
      code: 'sole_phone_loss_blocked',
      error: expect.stringContaining('+446145550101'),
    });
  });

  test('enforces sole-phone-loss guard inside update_customer under the row lock', async () => {
    const lockedRow = { ...alexRow, deleted_at: null, pipeline_stage: 'active_customer', updated_at: '2026-12-18T00:00:00Z' };
    const trx = jest.fn((table) => {
      if (table === 'customers') {
        return {
          where: () => ({
            forUpdate: () => ({ first: async () => lockedRow }),
          }),
        };
      }
      throw new Error(`unexpected trx table ${table}`);
    });
    trx.raw = jest.fn(async () => ({}));
    db.mockImplementation((table) => {
      if (table === 'customers') {
        return { where: () => ({ first: async () => lockedRow }) };
      }
      throw new Error(`unexpected db table ${table}`);
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const refused = await executeTool('update_customer', {
      customer_id: 'cust-1',
      updates: { first_name: 'Adeia', phone: '+19415550102' },
    }, {});
    expect(refused).toMatchObject({
      code: 'sole_phone_loss_blocked',
      error: expect.stringContaining('+16145550101'),
    });
  });

  test('enforces sole-phone-loss guard on bulk_update_customers fast path and surfaces phone_blocked in receipts', async () => {
    const safeRow = {
      id: 'cust-2', first_name: 'Jordan', last_name: 'Safe',
      phone: '+19415550188', service_contact_phone: null, service_contact2_phone: null, service_contact3_phone: null,
      deleted_at: null, pipeline_stage: 'active_customer', monthly_rate: '0',
    };
    const makeTrx = (rows) => {
      const trx = jest.fn((table) => {
        if (table === 'customers') {
          return {
            whereIn: () => ({
              forUpdate: () => ({ whereNull: () => ({ select: async () => rows }) }),
              where: () => ({ whereRaw: () => ({ count: async () => [{ n: 0 }] }) }),
              update: async () => rows.length - 1,
            }),
          };
        }
        throw new Error(`unexpected trx table ${table}`);
      });
      trx.raw = jest.fn(async () => ({}));
      return trx;
    };

    // Partial block on fast path: warning explains phone refusal, never "no longer live"
    db.transaction.mockImplementationOnce(async (fn) => fn(makeTrx([alexRow, safeRow])));
    const partial = await executeTool('bulk_update_customers', {
      customer_ids: ['cust-1', 'cust-2'],
      updates: { phone: '+19415550102' },
    }, {});
    expect(partial.success).toBe(true);
    expect(partial.skipped_customers).toEqual([expect.objectContaining({ customer_id: 'cust-1', phone_blocked: true })]);
    expect(partial.warning).toContain('+16145550101');
    expect(partial.warning).not.toContain('no longer live');

    // All-blocked on fast path: error explains phone refusal explicitly
    db.transaction.mockImplementationOnce(async (fn) => fn(makeTrx([alexRow])));
    const allBlocked = await executeTool('bulk_update_customers', {
      customer_ids: ['cust-1'],
      updates: { phone: '+19415550102' },
    }, {});
    expect(allBlocked.success).toBeUndefined();
    expect(allBlocked.error).toContain('+16145550101');
    expect(allBlocked.error).not.toContain('deleted/merged');
  });

  test('bulk_update_customers per-row path fails closed when all rows are phone-blocked and surfaces refusal reason', async () => {
    const lockedRow = { ...alexRow, deleted_at: null, pipeline_stage: 'active_customer', email: 'old@example.invalid' };
    const trx = jest.fn((table) => {
      if (table === 'customers') {
        return { where: () => ({ forUpdate: () => ({ first: async () => lockedRow }) }) };
      }
      throw new Error(`unexpected trx table ${table}`);
    });
    trx.raw = jest.fn(async () => ({}));
    db.mockImplementation((table) => {
      if (table === 'customers') return { where: () => ({ first: async () => lockedRow }) };
      throw new Error(`unexpected db table ${table}`);
    });
    db.transaction.mockImplementation(async (fn) => fn(trx));

    const res = await executeTool('bulk_update_customers', {
      customer_ids: ['cust-1'],
      updates: { email: 'new@example.invalid', phone: '+19415550102' },
    }, {});
    expect(res.success).toBeUndefined();
    expect(res.error).toContain('+16145550101');
    expect(res.error).not.toContain('no longer resolved');
    expect(res.errors).toEqual([expect.objectContaining({ customer_id: 'cust-1', phone_blocked: true })]);
  });

  test('bulk receipt formatters preserve phone_blocked and PostgreSQL 23505 address conflicts without calling them deleted', () => {
    const warn = SafetyGuards.formatBulkSkipWarning(
      [{ customer_id: 'cust-1', error: 'Changing this customer\'s phone would erase +16145550101.', phone_blocked: true }],
      { bulkRateError: 'already had a monthly bill', otherLabel: 'no longer resolved at commit', prefix: '1 of 2 customers were NOT updated', suffix: '; 1 updated' },
    );
    expect(warn).toContain('+16145550101');
    expect(warn).not.toContain('no longer resolved');

    const conflictRow = SafetyGuards.mapBulkRowLockError('cust-3', { code: '23505' });
    expect(conflictRow).toMatchObject({ customer_id: 'cust-3', address_conflict: true });
    const allConflictErr = SafetyGuards.formatBulkAllSkippedError([conflictRow], 'already had a monthly bill');
    expect(allConflictErr).toContain('That address already exists as another property on this customer.');
    expect(allConflictErr).not.toContain('deleted/merged');
  });
});

describe('Gap #31 blocking-visit diagnostic formatting', () => {
  test('formats up to 3 blocking visits with id, date, service type, and pricing reason', () => {
    const visits = [
      { id: '1cf44a6d-1111-2222-3333-444444444444', service_type: 'pest', scheduled_date: '2026-12-15', status: 'on_site', estimated_price: '150.00', source_estimate_id: 'est-1' },
      { id: '2cf44a6d-1111-2222-3333-444444444444', service_type: 'lawn', scheduled_date: '2026-12-20', status: 'scheduled', prepaid_amount: '512.00' },
      { id: '3cf44a6d-1111-2222-3333-444444444444', service_type: 'mosquito', scheduled_date: '2026-12-22', status: 'scheduled', invoice_id: 'inv-1' },
      { id: '4cf44a6d-1111-2222-3333-444444444444', service_type: 'termite', scheduled_date: '2026-12-28', status: 'scheduled', sibling_invoice_id: 'inv-2' },
    ];
    const { summaryText, blockingVisits } = SafetyGuards.formatBlockingPricedVisits(visits, () => true);
    expect(blockingVisits).toHaveLength(4);
    expect(summaryText).toContain('pest on 2026-12-15 (id 1cf44a6d, price $150.00)');
    expect(summaryText).toContain('lawn on 2026-12-20 (id 2cf44a6d, prepaid $512.00)');
    expect(summaryText).toContain('mosquito on 2026-12-22 (id 3cf44a6d, invoice attached)');
    expect(summaryText).toContain('and 1 more');
  });
});

describe('Comms & Tech prompt safety invariants', () => {
  const ibRouteSrc = fs.readFileSync(path.join(__dirname, '../routes/admin-intelligence-bar.js'), 'utf8');
  const commsSrc = fs.readFileSync(path.join(__dirname, '../services/intelligence-bar/comms-tools.js'), 'utf8');
  const emailSrc = fs.readFileSync(path.join(__dirname, '../services/intelligence-bar/email-tools.js'), 'utf8');

  test('lists HQ (941) 297-5749 as primary, removes false Virginia primary-user claims, and removes banned sign-offs', () => {
    expect(ibRouteSrc).toContain('(941) 297-5749 — Waves Pest Control HQ (primary main line)');
    expect(ibRouteSrc).not.toContain('(941) 318-7612 — Waves Pest Control Lakewood Ranch (primary)');
    expect(ibRouteSrc).not.toContain('Virginia is the primary user');
    expect(ibRouteSrc).not.toContain("This is Virginia's daily driver");
    expect(commsSrc).not.toContain('Sign as "- Waves Pest Control"');
    expect(emailSrc).not.toContain('Sign off: "Best,\\\\nThe Waves Pest Control Team"');
  });

  test('explicitly forbids custom chemical mix/dilution math in TECH_SYSTEM_PROMPT and tech context', () => {
    const matches = ibRouteSrc.match(/Never calculate custom chemical mix ratios/g) || [];
    expect(matches.length).toBeGreaterThanOrEqual(2);
  });
});
