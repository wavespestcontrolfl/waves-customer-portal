/**
 * Referral thank-you email at the next 9:00 AM ET (owner 2026-10-29, "we just
 * do the email moving forward"): a referral credit sends the referrer ONE
 * email at the next 9:00 AM after it posts, and no reward text, on every path
 * that posts the credit (first visit, quiet issued-invoice closeout, late
 * confirm). Drives the REAL engine over a mocked knex.
 */
const fs = require('fs');
const path = require('path');

const mockState = { settings: undefined, credits: [], immediate: [], messages: {}, promoters: {}, customers: {}, prefs: {}, ledgerCalls: [], referralCalls: [] };
function mockBuilder(table) {
  const calls = [];
  const builder = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (prop === 'select' && table === 'customer_credit_ledger as l') {
        return (...args) => { calls.push(['select', args]); mockState.ledgerCalls = calls; return Promise.resolve(mockState.credits); };
      }
      if (prop === 'select' && table === 'referrals') {
        return (...args) => { calls.push(['select', args]); mockState.referralCalls = calls; return Promise.resolve(mockState.immediate); };
      }
      if (prop === 'first') {
        return async () => {
          const where = (calls.find(([m]) => m === 'where') || [null, [{}]])[1][0] || {};
          if (table === 'email_messages') return mockState.messages[where.idempotency_key];
          if (table === 'referral_promoters') return mockState.promoters[where.id];
          if (table === 'referral_program_settings') return mockState.settings;
          if (table === 'customers') return mockState.customers[where.id];
          if (table === 'notification_prefs') {
            if (mockState.prefs instanceof Error) throw mockState.prefs;
            return mockState.prefs[where.customer_id];
          }
          return undefined;
        };
      }
      return (...args) => { calls.push([prop, args]); return builder; };
    },
  });
  return builder;
}
jest.mock('../models/db', () => {
  const fn = jest.fn((table) => mockBuilder(table));
  fn.raw = jest.fn((sql) => sql);
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/sms-template-renderer', () => ({ renderRequiredSmsTemplate: jest.fn() }));
jest.mock('../services/customer-credit', () => ({ postCreditMovement: jest.fn(), round2: (n) => Math.round(n * 100) / 100 }));
const mockSendTemplate = jest.fn(async () => ({ sent: true }));
// The library's own retry rule decides what counts as already sent; only the
// provider call is stubbed.
jest.mock('../services/email-template-library', () => ({
  sendTemplate: (...args) => mockSendTemplate(...args),
  shouldRetryExistingMessage: (message) => !['sent', 'delivered', 'opened', 'clicked', 'blocked', 'dropped', 'bounced', 'bounce', 'spam_report', 'spamreport', 'unsubscribed', 'complained']
    .includes(String(message?.status || '').toLowerCase()),
  redactEmailAddresses: (s) => s,
}));

const engine = require('../services/referral-engine');

const credit = (over = {}) => ({
  id: 'ref-1', promoter_id: 'pro-1', referrer_customer_id: 'cust-lea', referee_name: 'Ames Fielder',
  status: 'credited', credit_dollars: '25.00', credited_at: '2026-11-04T19:15:00.000Z', ...over,
});

beforeEach(() => {
  mockSendTemplate.mockClear();
  mockState.credits = [];
  mockState.immediate = [];
  mockState.messages = {};
  mockState.promoters = { 'pro-1': { id: 'pro-1', first_name: 'Lea', customer_email: 'lea@example.com' } };
  mockState.customers = { 'cust-lea': { active: true, account_credits: '25.00', auto_apply_account_credit: false } };
  mockState.prefs = {};
  mockState.ledgerCalls = [];
  mockState.settings = undefined;
});

describe('nextRewardEmailAt: the next 9:00 AM ET at or after the credit', () => {
  test.each([
    ['after 9:00 AM: the next morning (EST)', '2026-11-04T19:15:00.000Z', '2026-11-05T14:00:00.000Z'],
    ['before 9:00 AM: the same morning', '2026-11-05T12:40:00.000Z', '2026-11-05T14:00:00.000Z'],
    ['exactly 9:00 AM: at once', '2026-11-05T14:00:00.000Z', '2026-11-05T14:00:00.000Z'],
    ['across the Nov 1 clock change: 9:00 AM EST', '2026-10-31T19:00:00.000Z', '2026-11-01T14:00:00.000Z'],
    ['in daylight time: 9:00 AM EDT', '2026-10-30T11:00:00.000Z', '2026-10-30T13:00:00.000Z'],
    ['late evening ET (next UTC day): the next ET morning', '2026-11-05T02:30:00.000Z', '2026-11-05T14:00:00.000Z'],
  ])('%s', (_label, creditedAt, expected) => {
    expect(engine.nextRewardEmailAt(new Date(creditedAt)).toISOString()).toBe(expected);
  });
});

describe('sendDueReferralRewardEmails', () => {
  test('a credit with cents says the posted cents: $25.50, never $26', async () => {
    mockState.credits = [credit({ credit_dollars: '25.50' })];
    await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    const sent = mockSendTemplate.mock.calls[0][0];
    expect(sent.payload.reward_line).toBe('Your $25.50 referral reward has been added to your Waves account as a credit. To use it, turn on "Apply my credit to invoices automatically" in the Waves app.');
  });

  test('a Step 2 row states what the member was paid, not the ledger row that matched (the friend\'s row after a profile merge)', async () => {
    // After the member's and the friend's profiles are merged, both credit rows carry the member's customer id.
    mockState.credits = [credit({ credit_dollars: '50.00', referrer_credit_cents: 2500 })];
    await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    expect(mockSendTemplate.mock.calls[0][0].payload.reward_line).toMatch(/^Your \$25 referral reward has been added/);
  });

  test('a Step 2 member who was paid nothing (the yearly limit) gets no credit email, whatever row matched', async () => {
    mockState.credits = [credit({ credit_dollars: '50.00', referrer_credit_cents: 0 })];
    const out = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(out).toEqual({ credits: 1, immediate: 0, attempted: 0 });
  });

  test('a row with no recorded member credit (settled before Step 2) states its own amount, as before', async () => {
    mockState.credits = [credit({ credit_dollars: '25.00', referrer_credit_cents: null })];
    await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    expect(mockSendTemplate.mock.calls[0][0].payload.reward_line).toMatch(/^Your \$25 referral reward/);
  });

  test('a credit from yesterday afternoon sends one email at 9:00 AM: the referrer, account-credit wording, keyed by referral', async () => {
    mockState.credits = [credit()];
    const out = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    expect(out).toEqual({ credits: 1, immediate: 0, attempted: 1 });
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    const sent = mockSendTemplate.mock.calls[0][0];
    expect(sent).toMatchObject({
      templateKey: 'referral.reward_earned',
      to: 'lea@example.com',
      idempotencyKey: 'referral.reward_earned:ref-1',
      triggerEventId: 'referral.reward_earned:ref-1',
    });
    expect(sent.payload.reward_line).toBe('Your $25 referral reward has been added to your Waves account as a credit. To use it, turn on "Apply my credit to invoices automatically" in the Waves app.');
    expect(sent.payload.cta_label).toBe('View my account credit');
  });

  test('a member who already has the switch on, or whose credit is used up, gets the credit sentence alone', async () => {
    const line = async (customer) => {
      mockSendTemplate.mockClear();
      mockState.credits = [credit()];
      mockState.customers = { 'cust-lea': customer };
      await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
      return mockSendTemplate.mock.calls[0][0].payload.reward_line;
    };
    const alone = 'Your $25 referral reward has been added to your Waves account as a credit.';
    // Switch already on: nothing to turn on.
    expect(await line({ active: true, account_credits: '25.00', auto_apply_account_credit: true })).toBe(alone);
    // Balance 0 with the switch off (the credit was used before the email): the billing tab shows no switch.
    expect(await line({ active: true, account_credits: '0.00', auto_apply_account_credit: false })).toBe(alone);
    expect(await line({ active: true, account_credits: null, auto_apply_account_credit: false })).toBe(alone);
    // Balance above 0 and the switch off: the instruction goes.
    expect(await line({ active: true, account_credits: '12.50', auto_apply_account_credit: false }))
      .toBe(`${alone} To use it, turn on "Apply my credit to invoices automatically" in the Waves app.`);
  });

  test('a member whose account is inactive or unknown gets the credit sentence alone: the billing tab hides the switch there', async () => {
    const line = async () => {
      mockSendTemplate.mockClear();
      mockState.credits = [credit()];
      await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
      return mockSendTemplate.mock.calls[0][0].payload.reward_line;
    };
    mockState.customers = { 'cust-lea': { active: false, account_credits: '25.00', auto_apply_account_credit: false } };
    expect(await line()).toBe('Your $25 referral reward has been added to your Waves account as a credit.');
    mockState.customers = {};
    expect(await line()).toBe('Your $25 referral reward has been added to your Waves account as a credit.');
    // The button still opens the billing tab, where the credit shows.
    expect(mockSendTemplate.mock.calls[0][0].payload.cta_label).toBe('View my account credit');
  });

  test('before its 9:00 AM a credit waits: posted 10:00 AM, checked 10:15 AM the same day', async () => {
    mockState.credits = [credit({ credited_at: '2026-11-05T15:00:00.000Z' })];
    const out = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T15:15:00.000Z') });
    expect(out).toEqual({ credits: 1, immediate: 0, attempted: 0 });
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test('an email already sent is not sent again; a failed one is tried again', async () => {
    mockState.credits = [credit({ id: 'ref-sent' }), credit({ id: 'ref-failed' })];
    mockState.messages = {
      'referral.reward_earned:ref-sent': { status: 'sent' },
      'referral.reward_earned:ref-failed': { status: 'failed' },
    };
    const out = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:15:00.000Z') });
    expect(out).toEqual({ credits: 2, immediate: 0, attempted: 1 });
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    expect(mockSendTemplate.mock.calls[0][0].idempotencyKey).toBe('referral.reward_earned:ref-failed');
  });

  test('a member who turned email off gets no email; one who left it on does', async () => {
    mockState.credits = [credit()];
    mockState.prefs = { 'cust-lea': { email_enabled: false } };
    const now = new Date('2026-11-05T14:00:00.000Z');
    expect(await engine.sendDueReferralRewardEmails({ now })).toEqual({ credits: 1, immediate: 0, attempted: 0 });
    expect(mockSendTemplate).not.toHaveBeenCalled();
    mockState.prefs = { 'cust-lea': { email_enabled: true } };
    await engine.sendDueReferralRewardEmails({ now });
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
  });

  test('a setting that cannot be read sends nothing now; the next run tries again', async () => {
    mockState.credits = [credit()];
    mockState.prefs = new Error('db down');
    const now = new Date('2026-11-05T14:00:00.000Z');
    await engine.sendDueReferralRewardEmails({ now });
    expect(mockSendTemplate).not.toHaveBeenCalled();
    mockState.prefs = {};
    await engine.sendDueReferralRewardEmails({ now });
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
  });

  test('a promoter linked to a customer only through the promoter row is checked too; one who is no customer is emailed', async () => {
    mockState.credits = [credit({ referrer_customer_id: null })];
    mockState.promoters['pro-1'].customer_id = 'cust-lea';
    mockState.prefs = { 'cust-lea': { email_enabled: false } };
    const now = new Date('2026-11-05T14:00:00.000Z');
    await engine.sendDueReferralRewardEmails({ now });
    expect(mockSendTemplate).not.toHaveBeenCalled();
    mockState.promoters['pro-1'].customer_id = null;
    await engine.sendDueReferralRewardEmails({ now });
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
  });

  test('no promoter row: nothing to send', async () => {
    mockState.credits = [credit({ promoter_id: 'pro-gone' })];
    const out = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    expect(out).toEqual({ credits: 1, immediate: 0, attempted: 0 });
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test('reads only the referrer\'s credit rows of credited referrals from the last 7 days', async () => {
    const now = new Date('2026-11-05T14:00:00.000Z');
    await engine.sendDueReferralRewardEmails({ now });
    const calls = mockState.ledgerCalls;
    const has = (method, ...args) => calls.some(([m, a]) => m === method && JSON.stringify(a) === JSON.stringify(args));
    expect(has('join', 'referrals as r', 'r.id', 'l.referral_id')).toBe(true);
    expect(has('where', 'l.source', 'referral')).toBe(true);
    expect(has('where', 'l.delta', '>', 0)).toBe(true);
    expect(has('whereRaw', 'l.customer_id = r.referrer_customer_id')).toBe(true);
    expect(has('where', 'r.status', 'credited')).toBe(true);
    const since = calls.find(([m, a]) => m === 'where' && a[0] === 'l.created_at');
    expect(since[1][1]).toBe('>=');
    expect(since[1][2].toISOString()).toBe('2026-10-29T14:00:00.000Z');
  });
});

describe('a reward paid at once (require_service_completion off) whose conversion email never went out', () => {
  const converted = (over = {}) => ({
    id: 'ref-now', promoter_id: 'pro-1', referee_name: 'Ames Fielder', status: 'signed_up',
    referrer_reward_status: 'earned', first_service_completed: false, referrer_reward_amount: '25.00',
    converted_at: '2026-11-04T19:15:00.000Z', ...over,
  });

  test('is emailed once at the next 9:00 AM with referral-balance wording; no money moves', async () => {
    const { postCreditMovement } = require('../services/customer-credit');
    mockState.immediate = [converted()];
    const out = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    expect(out).toEqual({ credits: 0, immediate: 1, attempted: 1 });
    const sent = mockSendTemplate.mock.calls[0][0];
    expect(sent).toMatchObject({ to: 'lea@example.com', idempotencyKey: 'referral.reward_earned:ref-now' });
    expect(sent.payload.reward_line).toBe('Your $25 referral reward has been added to your referral balance.');
    expect(postCreditMovement).not.toHaveBeenCalled();
  });

  test('is not sent again when the conversion email already went out', async () => {
    mockState.immediate = [converted()];
    mockState.messages = { 'referral.reward_earned:ref-now': { status: 'delivered' } };
    const out = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    expect(out).toEqual({ credits: 0, immediate: 1, attempted: 0 });
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test('reads only converted, paid-at-once referrals with a promoter from the last 7 days', async () => {
    await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-05T14:00:00.000Z') });
    const calls = mockState.referralCalls;
    const has = (method, ...args) => calls.some(([m, a]) => m === method && JSON.stringify(a) === JSON.stringify(args));
    expect(has('where', 'status', 'signed_up')).toBe(true);
    expect(has('where', 'referrer_reward_status', 'earned')).toBe(true);
    expect(has('where', 'first_service_completed', false)).toBe(true);
    expect(has('whereNotNull', 'promoter_id')).toBe(true);
    const since = calls.find(([m, a]) => m === 'where' && a[0] === 'converted_at');
    expect(since[1][2].toISOString()).toBe('2026-10-29T14:00:00.000Z');
  });
});

describe('the credit itself sends nothing; the scheduler sends the email', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

  test('creditReferralOnFirstService takes no notify flag and sends no text or email', () => {
    const src = read('../services/referral-engine.js');
    const start = src.indexOf('async function creditReferralOnFirstService(');
    const end = src.indexOf('\nasync function ', start + 1);
    const body = src.slice(start, end);
    expect(body.startsWith('async function creditReferralOnFirstService({ customerId, serviceId })')).toBe(true);
    expect(body).not.toMatch(/sendSMS|sendRewardEarnedEmail|renderReferralSms|notify/);
  });

  test('every caller drops the old notify flag', () => {
    expect(read('../services/complete-scheduled-service.js')).toMatch(/creditReferralOnFirstService\(\{ customerId: svc\.customer_id, serviceId: svc\.id \}\)/);
    expect(read('../services/referral-inbound.js')).toMatch(/creditReferralOnFirstService\(\{ customerId, serviceId: firstVisit\.id \}\)/);
  });

  test('scheduler: every 15 minutes 9:00-11:45 AM ET under its lock, after the cron-jobs switch', () => {
    const src = read('../services/scheduler.js');
    const job = src.indexOf("await runExclusive('referral-reward-email', () => require('./referral-engine').sendDueReferralRewardEmails())");
    expect(job).toBeGreaterThan(-1);
    expect(src.slice(Math.max(0, job - 200), job)).toMatch(/cron\.schedule\('\*\/15 9-11 \* \* \*', async \(\) => \{\s*try \{\s*$/);
    expect(job).toBeGreaterThan(src.indexOf("if (!isEnabled('cronJobs')) {"));
  });
});

describe('step2FriendCreditCents (GATE_REFERRAL_STEP2: the live amount for the invitation email)', () => {
  const { gates } = require('../config/feature-gates');
  afterEach(() => { gates.referralStep2 = false; });

  test('gate on, live program active: the Referee Discount setting in cents', async () => {
    gates.referralStep2 = true;
    mockState.settings = { program_active: true, referee_discount_cents: 5000, base_url: 'https://wavespestcontrol.com' };
    expect(await engine.step2FriendCreditCents()).toBe(5000);
  });
  test('gate off: 0, and the settings are never read', async () => {
    mockState.settings = { program_active: true, referee_discount_cents: 5000, base_url: 'https://wavespestcontrol.com' };
    expect(await engine.step2FriendCreditCents()).toBe(0);
  });
  test('gate on: a paused program, no amount, no row, or an unreadable row all give 0', async () => {
    gates.referralStep2 = true;
    mockState.settings = { program_active: false, referee_discount_cents: 5000 };
    expect(await engine.step2FriendCreditCents()).toBe(0);
    mockState.settings = { program_active: true, referee_discount_cents: 0 };
    expect(await engine.step2FriendCreditCents()).toBe(0);
    mockState.settings = undefined;
    expect(await engine.step2FriendCreditCents()).toBe(0);
    mockState.settings = { get program_active() { throw new Error('db down'); } };
    expect(await engine.step2FriendCreditCents()).toBe(0);
  });
  test('step2FriendCreditCentsOf gives the same amount from a row the caller already read, with no read of its own', () => {
    const row = { program_active: true, referee_discount_cents: 5000 };
    // gate off: 0, whatever the row holds
    expect(engine.step2FriendCreditCentsOf(row)).toBe(0);
    gates.referralStep2 = true;
    expect(engine.step2FriendCreditCentsOf(row)).toBe(5000);
    expect(engine.step2FriendCreditCentsOf({ program_active: true, referee_discount_cents: '2550.9' })).toBe(2550);
    for (const none of [
      { program_active: false, referee_discount_cents: 5000 }, { program_active: null, referee_discount_cents: 5000 },
      { program_active: true, referee_discount_cents: 0 }, { program_active: true, referee_discount_cents: -500 },
      { program_active: true, referee_discount_cents: null }, { program_active: true }, null, undefined,
    ]) expect(engine.step2FriendCreditCentsOf(none)).toBe(0);
  });
});
