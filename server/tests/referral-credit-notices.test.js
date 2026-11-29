/**
 * Gated 9:00 AM ET referral credit notices (owner 2026-11-29 "ok do all your rec",
 * GATE_REFERRAL_CREDIT_NOTICES):
 *  - Gate OFF: byte-identical to today (member 9:00 AM email only; zero pushes, zero friend queries).
 *  - Gate ON:
 *    (1) Referring member gets one free Waves app push/in-app bell at 9:00 AM ET when an
 *        account credit posts (never names the friend, no emoji, deduped per referral,
 *        no early sign-up push, no SMS, skipped for $0 / immediate-balance / inactive).
 *    (2) Referred friend gets one 9:00 AM ET email (referral.referee_credit_earned,
 *        honoring notification_prefs.email_enabled, fail-closed on lookup error) plus one
 *        free Waves app push/in-app bell with the live posted credit amount ($25 or $50)
 *        and the automatic-credit switch line ONLY when active + balance > 0 + switch off.
 */

const mockState = {
  memberCredits: [],
  refereeCredits: [],
  immediate: [],
  messages: {},
  promoters: {},
  customers: {},
  prefs: {},
  prefsError: false,
  pushSent: new Set(),
  refereeQueryCalls: [],
};

function mockBuilder(table) {
  const calls = [];
  const builder = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (prop === 'select' && table === 'customer_credit_ledger as l') {
        return (...args) => {
          calls.push(['select', args]);
          const isRefereeQuery = calls.some(([m, a]) => m === 'where' && a[0] === 'l.note');
          if (isRefereeQuery) {
            mockState.refereeQueryCalls = calls;
            return Promise.resolve(mockState.refereeCredits);
          }
          return Promise.resolve(mockState.memberCredits);
        };
      }
      if (prop === 'select' && table === 'referrals') {
        return (...args) => {
          calls.push(['select', args]);
          return Promise.resolve(mockState.immediate);
        };
      }
      if (prop === 'first') {
        return async () => {
          const where = (calls.find(([m]) => m === 'where') || [null, [{}]])[1][0] || {};
          if (table === 'email_messages') return mockState.messages[where.idempotency_key];
          if (table === 'referral_promoters') return mockState.promoters[where.id];
          if (table === 'customers') return mockState.customers[where.id];
          if (table === 'notification_prefs') {
            if (mockState.prefsError) throw new Error('prefs read failed');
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
const mockSendSms = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: (...args) => mockSendSms(...args) }));
jest.mock('../services/sms-template-renderer', () => ({ renderRequiredSmsTemplate: jest.fn() }));
jest.mock('../services/customer-credit', () => ({ postCreditMovement: jest.fn(), round2: (n) => Math.round(n * 100) / 100 }));
const mockSendTemplate = jest.fn(async () => ({ sent: true }));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: (...args) => mockSendTemplate(...args),
  shouldRetryExistingMessage: (message) => !['sent', 'delivered', 'opened', 'clicked', 'blocked', 'dropped', 'bounced', 'bounce', 'spam_report', 'spamreport', 'unsubscribed', 'complained']
    .includes(String(message?.status || '').toLowerCase()),
  redactEmailAddresses: (s) => s,
}));
const mockNotifyCustomer = jest.fn(async (customerId, _category, _title, _body, opts = {}) => {
  const key = `${customerId}:${opts.dedupeKey || ''}`;
  if (opts.dedupeKey && mockState.pushSent.has(key)) {
    return { id: 'notif-existing', deduped: true };
  }
  if (opts.dedupeKey) mockState.pushSent.add(key);
  return { id: 'notif-new', deduped: false };
});
jest.mock('../services/notification-service', () => ({
  notifyCustomer: (...args) => mockNotifyCustomer(...args),
}));

const engine = require('../services/referral-engine');
const step2 = require('../services/referral-step2');

const NINE_AM_ET = new Date('2026-11-30T14:00:00.000Z');
const YESTERDAY_PM = '2026-11-29T19:15:00.000Z';

const memberCreditRow = (over = {}) => ({
  id: 'ref-1',
  promoter_id: 'pro-1',
  referrer_customer_id: 'cust-graham',
  referee_name: 'Kurt Kassab',
  status: 'credited',
  credit_dollars: '25.00',
  credited_at: YESTERDAY_PM,
  ...over,
});

const refereeCreditRow = (over = {}) => ({
  id: 'ref-1',
  promoter_id: 'pro-1',
  referrer_customer_id: 'cust-graham',
  credit_customer_id: 'cust-kurt',
  status: 'credited',
  credit_dollars: '25.00',
  credited_at: YESTERDAY_PM,
  ...over,
});

beforeEach(() => {
  delete process.env.GATE_REFERRAL_CREDIT_NOTICES;
  mockSendTemplate.mockClear();
  mockNotifyCustomer.mockClear();
  mockSendSms.mockClear();
  mockState.memberCredits = [];
  mockState.refereeCredits = [];
  mockState.immediate = [];
  mockState.messages = {};
  mockState.promoters = { 'pro-1': { id: 'pro-1', first_name: 'Graham', customer_email: 'graham@example.com' } };
  mockState.customers = {
    'cust-graham': { id: 'cust-graham', first_name: 'Graham', email: 'graham@example.com', active: true, account_credits: '25.00', auto_apply_account_credit: false },
    'cust-kurt': { id: 'cust-kurt', first_name: 'Kurt', email: 'kurt@example.com', active: true, account_credits: '25.00', auto_apply_account_credit: false },
  };
  mockState.prefs = {};
  mockState.prefsError = false;
  mockState.pushSent.clear();
  mockState.refereeQueryCalls = [];
});

afterEach(() => {
  delete process.env.GATE_REFERRAL_CREDIT_NOTICES;
});

describe('GATE_REFERRAL_CREDIT_NOTICES', () => {
  test('gate off: byte-identical to legacy behavior (member email only, zero pushes, zero friend queries)', async () => {
    mockState.memberCredits = [memberCreditRow()];
    mockState.refereeCredits = [refereeCreditRow()];
    const out = await engine.sendDueReferralRewardEmails({ now: NINE_AM_ET });
    expect(out).toEqual({ credits: 1, immediate: 0, attempted: 1 });
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    expect(mockSendTemplate.mock.calls[0][0].templateKey).toBe('referral.reward_earned');
    expect(mockNotifyCustomer).not.toHaveBeenCalled();
    expect(mockSendSms).not.toHaveBeenCalled();
    expect(mockState.refereeQueryCalls).toEqual([]);
  });

  test('gate on: sends member app push/bell (no friend name, no emoji) AND friend 9:00 AM email + app push/bell; zero SMS', async () => {
    process.env.GATE_REFERRAL_CREDIT_NOTICES = 'true';
    mockState.memberCredits = [memberCreditRow()];
    mockState.refereeCredits = [refereeCreditRow()];

    const out = await engine.sendDueReferralRewardEmails({ now: NINE_AM_ET });
    expect(out).toEqual({
      credits: 1,
      immediate: 0,
      attempted: 1,
      memberPushes: 1,
      refereeCredits: 1,
      refereeEmailed: 1,
      refereePushed: 1,
    });
    expect(mockSendSms).not.toHaveBeenCalled();

    // Member app push/bell: no emoji, never names the referred friend.
    expect(mockNotifyCustomer).toHaveBeenNthCalledWith(
      1,
      'cust-graham',
      'referral_credit',
      'Waves credit added',
      'Your $25 referral credit is in your Waves account.',
      expect.objectContaining({ link: '/?tab=billing', dedupeKey: 'referral.member_credit_push:ref-1' }),
    );
    expect(mockNotifyCustomer.mock.calls[0][3]).not.toMatch(/Kurt|Kassab/i);

    // Friend 9:00 AM email with conditional automatic-credit instruction (switch off + balance > 0).
    const friendEmailCall = mockSendTemplate.mock.calls.find(([arg]) => arg.templateKey === 'referral.referee_credit_earned');
    expect(friendEmailCall).toBeDefined();
    expect(friendEmailCall[0]).toMatchObject({
      templateKey: 'referral.referee_credit_earned',
      to: 'kurt@example.com',
      recipientType: 'customer',
      recipientId: 'cust-kurt',
      idempotencyKey: 'referral.referee_credit_earned:ref-1',
      triggerEventId: 'referral.referee_credit_earned:ref-1',
      payload: {
        first_name: 'Kurt',
        credit_line: 'Your $25 referral credit is in your Waves account. To use it, turn on "Apply my credit to invoices automatically" in the Waves app Billing tab.',
        customer_portal_url: 'https://portal.wavespestcontrol.com/?tab=billing',
      },
    });

    // Friend app push/bell carries the same live line.
    expect(mockNotifyCustomer).toHaveBeenNthCalledWith(
      2,
      'cust-kurt',
      'referral_credit',
      'Waves credit added',
      'Your $25 referral credit is in your Waves account. To use it, turn on "Apply my credit to invoices automatically" in the Waves app Billing tab.',
      expect.objectContaining({ link: '/?tab=billing', dedupeKey: 'referral.referee_credit_push:ref-1' }),
    );

    // Next 15-minute run is idempotent: dedupe prevents duplicate pushes and email already sent skips resend.
    mockState.messages['referral.reward_earned:ref-1'] = { status: 'sent' };
    mockState.messages['referral.referee_credit_earned:ref-1'] = { status: 'sent' };
    mockSendTemplate.mockClear();
    const second = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-30T14:15:00.000Z') });
    expect(second).toEqual({
      credits: 1,
      immediate: 0,
      attempted: 0,
      memberPushes: 0,
      refereeCredits: 1,
      refereeEmailed: 0,
      refereePushed: 0,
    });
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test('uses the live posted amount ($50 Step 2, $25.50 cents) and omits auto-credit line when switch is already on or balance is 0', async () => {
    process.env.GATE_REFERRAL_CREDIT_NOTICES = 'true';
    mockState.refereeCredits = [
      refereeCreditRow({ id: 'ref-50', credit_customer_id: 'cust-on', credit_dollars: '50.00' }),
      refereeCreditRow({ id: 'ref-used', credit_customer_id: 'cust-zero', credit_dollars: '25.50' }),
    ];
    mockState.customers['cust-on'] = { id: 'cust-on', first_name: 'Sam', email: 'sam@example.com', active: true, account_credits: '50.00', auto_apply_account_credit: true };
    mockState.customers['cust-zero'] = { id: 'cust-zero', first_name: 'Pat', email: 'pat@example.com', active: true, account_credits: '0.00', auto_apply_account_credit: false };

    await engine.sendDueReferralRewardEmails({ now: NINE_AM_ET });

    expect(mockSendTemplate).toHaveBeenCalledTimes(2);
    expect(mockSendTemplate.mock.calls[0][0].payload.credit_line).toBe('Your $50 referral credit is in your Waves account.');
    expect(mockSendTemplate.mock.calls[1][0].payload.credit_line).toBe('Your $25.50 referral credit is in your Waves account.');
  });

  test('honors notification_prefs.email_enabled=false, fails closed on unreadable prefs, and still sends push for phone-only friends', async () => {
    process.env.GATE_REFERRAL_CREDIT_NOTICES = 'true';
    mockState.refereeCredits = [
      refereeCreditRow({ id: 'ref-optout', credit_customer_id: 'cust-optout' }),
      refereeCreditRow({ id: 'ref-noemail', credit_customer_id: 'cust-noemail' }),
    ];
    mockState.customers['cust-optout'] = { id: 'cust-optout', first_name: 'Opt', email: 'opt@example.com', active: true, account_credits: '25.00', auto_apply_account_credit: false };
    mockState.customers['cust-noemail'] = { id: 'cust-noemail', first_name: 'PhoneOnly', email: null, active: true, account_credits: '25.00', auto_apply_account_credit: false };
    mockState.prefs['cust-optout'] = { email_enabled: false };

    const out = await engine.sendDueReferralRewardEmails({ now: NINE_AM_ET });
    expect(out).toMatchObject({ refereeCredits: 2, refereeEmailed: 0, refereePushed: 2 });
    expect(mockSendTemplate).not.toHaveBeenCalled();

    // Unreadable prefs fail closed on email while still keeping the push/bell.
    mockState.prefsError = true;
    mockState.refereeCredits = [refereeCreditRow({ id: 'ref-err', credit_customer_id: 'cust-kurt' })];
    const outErr = await engine.sendDueReferralRewardEmails({ now: NINE_AM_ET });
    expect(outErr).toMatchObject({ refereeCredits: 1, refereeEmailed: 0, refereePushed: 1 });
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test('waits until 9:00 AM ET, skips inactive customers, and skips member push for immediate-balance or $0 capped rows', async () => {
    process.env.GATE_REFERRAL_CREDIT_NOTICES = 'true';
    // Same-day 10:00 AM credit checked at 10:15 AM waits until next 9:00 AM ET.
    mockState.memberCredits = [memberCreditRow({ credited_at: '2026-11-30T15:00:00.000Z' })];
    mockState.refereeCredits = [refereeCreditRow({ credited_at: '2026-11-30T15:00:00.000Z' })];
    const early = await engine.sendDueReferralRewardEmails({ now: new Date('2026-11-30T15:15:00.000Z') });
    expect(early).toMatchObject({ attempted: 0, memberPushes: 0, refereeEmailed: 0, refereePushed: 0 });
    expect(mockNotifyCustomer).not.toHaveBeenCalled();

    // Immediate (referral_balance) reward gets no account-credit push; $0 capped member gets none while friend still gets theirs.
    mockState.memberCredits = [memberCreditRow({ id: 'ref-cap', referrer_credit_cents: 0 })];
    mockState.immediate = [{
      id: 'ref-imm', promoter_id: 'pro-1', referrer_customer_id: 'cust-graham', referee_name: 'Alex',
      status: 'signed_up', referrer_reward_status: 'earned', first_service_completed: false,
      referrer_reward_amount: '25.00', converted_at: YESTERDAY_PM,
    }];
    mockState.refereeCredits = [
      refereeCreditRow({ id: 'ref-cap', credit_customer_id: 'cust-kurt', credit_dollars: '50.00' }),
      refereeCreditRow({ id: 'ref-inactive', credit_customer_id: 'cust-inactive', credit_dollars: '25.00' }),
    ];
    mockState.customers['cust-inactive'] = { id: 'cust-inactive', first_name: 'Off', email: 'off@example.com', active: false, account_credits: '25.00', auto_apply_account_credit: false };

    const out = await engine.sendDueReferralRewardEmails({ now: NINE_AM_ET });
    expect(out).toMatchObject({ attempted: 1, memberPushes: 0, refereeCredits: 2, refereeEmailed: 1, refereePushed: 1 });
    expect(mockNotifyCustomer).toHaveBeenCalledTimes(1);
    expect(mockNotifyCustomer.mock.calls[0][0]).toBe('cust-kurt');
  });

  test('member push still fires if the member email already sent earlier, without re-sending email', async () => {
    process.env.GATE_REFERRAL_CREDIT_NOTICES = 'true';
    mockState.memberCredits = [memberCreditRow()];
    mockState.messages['referral.reward_earned:ref-1'] = { status: 'delivered' };

    const out = await engine.sendDueReferralRewardEmails({ now: NINE_AM_ET });
    expect(out).toMatchObject({ attempted: 0, memberPushes: 1 });
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockNotifyCustomer).toHaveBeenCalledTimes(1);
  });

  test('copy helpers format clean dollars with no emoji and no friend name', () => {
    expect(step2.CREDIT_PUSH_TITLE).toBe('Waves credit added');
    expect(step2.memberCreditPushBody(25)).toBe('Your $25 referral credit is in your Waves account.');
    expect(step2.friendCreditNoticeLine(50, { canTurnOnAutomaticCredit: false })).toBe('Your $50 referral credit is in your Waves account.');
    expect(step2.friendCreditNoticeLine(25, { canTurnOnAutomaticCredit: true })).toBe(
      'Your $25 referral credit is in your Waves account. To use it, turn on "Apply my credit to invoices automatically" in the Waves app Billing tab.',
    );
  });
});
