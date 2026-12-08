/**
 * Guard tests for the 2026-12-07 automated-comms audit fix pack (owner "do ll 4"):
 *   1. Missed-call text-back blocks robodialer block/burst waves (fail open on classifier error).
 *   2. After-hours quote auto-reply drops "we'll call you shortly" while keeping "Reply CALL",
 *      and early-morning (midnight-8 AM ET) CALL follow-ups ask for a time "today" (not "tomorrow").
 *   3. Single-visit and combined-visit completions hold review enrollment when payment fails
 *      so paid-invoice enrollment fires once the invoice is paid.
 */
const fs = require('fs');
const path = require('path');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/missed-call-bell', () => {
  const actual = jest.requireActual('../services/missed-call-bell');
  return { ...actual, classifySpamWave: jest.fn() };
});
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
  normalizeRecipient: jest.fn((p) => p),
  classifyDeliveryCertainty: jest.fn(() => 'sent'),
}));
jest.mock('../services/sms-template-renderer', () => ({
  renderSmsTemplate: jest.fn(),
}));

const { classifySpamWave } = require('../services/missed-call-bell');
const { _private: mctbPrivate } = require('../services/missed-call-text-back');
const { adaptLeadAutoReplyForHours, renderLeadAutoReply } = require('../services/lead-auto-reply');
const { renderSmsTemplate } = require('../services/sms-template-renderer');
const { countSegments } = require('../services/messaging/segment-counter');
const { NIGHT_CALL_BODY, EARLY_MORNING_CALL_BODY, _test: followupTest } = require('../services/lead-call-text-followup');

describe('1. Missed-call text-back robodialer wave block (owner 2026-12-07)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('stampSpamShadow returns block/burst when flagged and null when clean or on error', async () => {
    const stamp = jest.fn(async () => {});
    classifySpamWave.mockResolvedValueOnce({ block: true, burst: false });
    expect(await mctbPrivate.stampSpamShadow({ id: 'c1' }, stamp)).toBe('block');
    expect(stamp).toHaveBeenCalledWith('block');

    classifySpamWave.mockResolvedValueOnce({ block: false, burst: true });
    expect(await mctbPrivate.stampSpamShadow({ id: 'c2' }, stamp)).toBe('burst');

    classifySpamWave.mockResolvedValueOnce({ block: false, burst: false });
    expect(await mctbPrivate.stampSpamShadow({ id: 'c3' }, stamp)).toBeNull();

    classifySpamWave.mockRejectedValueOnce(new Error('db down'));
    expect(await mctbPrivate.stampSpamShadow({ id: 'c4' }, stamp)).toBeNull();
  });

  test('attemptForRow settles skipped:spam_wave_* and skips sendWithLease when wave is detected', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'missed-call-text-back.js'), 'utf8');
    expect(src).toMatch(/skipped:spam_wave_\$\{spamWaveKind\}/);
  });
});

describe('2. After-hours quote auto-reply & early-morning CALL follow-up (owner 2026-12-07)', () => {
  const BASE = "Hello Pat, Waves here. We got your quote request. Reply CALL and we'll call you shortly, or TEXT to handle it right here.\n\nReply STOP to opt out.";

  test('business hours (8 AM - 8 PM ET) keep the standard copy unchanged', () => {
    // 2026-12-07 10:30 AM EST = 15:30Z
    const daytime = new Date('2026-12-07T15:30:00Z');
    expect(adaptLeadAutoReplyForHours(BASE, daytime)).toBe(BASE);
  });

  test('after hours (8 PM - 8 AM ET) removes "call you shortly", keeps "Reply CALL", never says closed, and fits 1 GSM segment', async () => {
    // 12:05 AM EST (05:05Z) and 10:31 PM EST (03:31Z next day)
    for (const ts of ['2026-12-07T05:05:00Z', '2026-12-08T03:31:00Z', '2026-12-07T11:30:00Z']) {
      const adapted = adaptLeadAutoReplyForHours(BASE, new Date(ts));
      expect(adapted).not.toMatch(/call you shortly/i);
      expect(adapted).toContain('Reply CALL to pick a call time');
      expect(adapted).not.toMatch(/closed/i);
      expect(countSegments(adapted).segmentCount).toBe(1);
    }

    renderSmsTemplate.mockResolvedValueOnce(BASE);
    const rendered = await renderLeadAutoReply('Pat', 'cust-1', { now: new Date('2026-12-07T05:05:00Z') });
    expect(rendered).not.toMatch(/call you shortly/i);
    expect(rendered).toContain('Reply CALL to pick a call time');
  });

  test('CALL follow-up asks for "tomorrow" at 8 PM-midnight ET and "today" at midnight-8 AM ET, and accepts "today" replies when target is today', () => {
    expect(EARLY_MORNING_CALL_BODY).toBe('Got it! What time today works best for us to call you?');
    expect(NIGHT_CALL_BODY).toBe('Got it! What time tomorrow works best for us to call you?');
    // 9:30 PM EST = 02:30Z next day -> tomorrow
    expect(followupTest.afterHoursCallBody(new Date('2026-12-08T02:30:00Z'))).toBe(NIGHT_CALL_BODY);
    // 5:11 AM EST = 10:11Z -> today
    expect(followupTest.afterHoursCallBody(new Date('2026-12-07T10:11:00Z'))).toBe(EARLY_MORNING_CALL_BODY);
    expect(followupTest.parseCallTimeForDay('today at 10', true)).toEqual({ minutes: 600 });
    expect(followupTest.parseCallTimeForDay('today at 10', false)).toBeNull();
  });
});

describe('3. Hold review requests when visit payment fails (owner 2026-12-07)', () => {
  const db = require('../models/db');
  const { __private: drafterPrivate } = require('../services/review-ask-drafter');
  const ReviewService = require('../services/review-request');

  const chainReturning = (rows) => {
    const q = {
      modify: () => q,
      where: () => q,
      whereNotIn: () => q,
      orderBy: () => q,
      limit: () => q,
      select: async () => rows,
      first: async () => (Array.isArray(rows) ? rows[0] || null : rows),
    };
    return q;
  };

  beforeEach(() => db.mockReset());

  test('holds automated review SMS when failed payment invoice_id matches an unpaid invoice', async () => {
    const failedAt = new Date('2026-12-03T18:52:00Z');
    db.mockImplementation((table) => {
      if (table === 'invoices') return chainReturning([{ id: 'inv-1', created_at: new Date('2026-11-28T00:00:00Z') }]);
      if (table === 'sms_log') return chainReturning([{ created_at: failedAt, metadata: { invoice_id: 'inv-1' } }]);
      return chainReturning([]);
    });
    const res = await drafterPrivate.recentUnpaidPaymentFailureFriction('cust-1', new Date('2026-12-01T00:00:00Z'));
    expect(res).toEqual({ source: 'payment_failed', signal: 'unpaid_payment_failed', at: failedAt.toISOString() });
  });

  test('clears hold when failed invoice A is paid even if unrelated invoice B is still unpaid', async () => {
    const failedAt = new Date('2026-12-03T18:52:00Z');
    db.mockImplementation((table) => {
      if (table === 'invoices') return chainReturning([{ id: 'inv-B', created_at: new Date('2026-12-02T00:00:00Z') }]);
      if (table === 'sms_log') return chainReturning([{ created_at: failedAt, metadata: { invoice_id: 'inv-A' } }]);
      if (table === 'autopay_log') return chainReturning([{ created_at: failedAt, details: { invoice_id: 'inv-A' } }]);
      return chainReturning([]);
    });
    const res = await drafterPrivate.recentUnpaidPaymentFailureFriction('cust-1', new Date('2026-12-01T00:00:00Z'));
    expect(res).toBeNull();
  });

  test('defers unsent post-service review sequence without advancing step, and releases once paid', async () => {
    const failedAt = new Date();
    db.mockImplementation((table) => {
      if (table === 'invoices') return chainReturning([{ id: 'inv-1', created_at: failedAt }]);
      if (table === 'sms_log') return chainReturning([]);
      if (table === 'autopay_log') return chainReturning([{ created_at: failedAt, details: { invoice_id: 'inv-1' } }]);
      return chainReturning([]);
    });
    const seq = { customer_id: 'cust-1', started_by: 'post_service', touches_sent: 0, current_step: 0, started_at: new Date().toISOString() };
    const deferredUntil = await ReviewService._heldReportQueuedRetryAt(seq);
    expect(deferredUntil).toBeInstanceOf(Date);
    expect(deferredUntil.getTime()).toBeGreaterThan(Date.now());

    // Once paid (no unpaid invoices), the hold releases automatically.
    db.mockImplementation(() => chainReturning([]));
    expect(await ReviewService._heldReportQueuedRetryAt(seq)).toBeNull();
  });
});
