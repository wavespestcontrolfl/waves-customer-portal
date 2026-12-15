/**
 * Email draft facts (owner 2026-11-02): the facts block the Gmail auto-draft
 * reply gets from our own records, so the draft stops leaving blanks such as
 * [STATUS UPDATE] and [PHONE NUMBER]. Synthetic data only.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio', () => ({
  deriveOutboundNumber: jest.fn(async () => '+19412972817'),
}));
jest.mock('../services/reservation-arrival', () => ({
  arrivalStartForService: jest.fn(async (conn, row) => row.window_start),
}));

const logger = require('../services/logger');
const twilio = require('../services/twilio');
const { arrivalStartForService } = require('../services/reservation-arrival');
const { buildEmailDraftFacts } = require('../services/email/email-draft-facts');

const CUSTOMER = { id: 'cust-1', first_name: 'Jane', phone: '+15555550100' };
// 4:07 PM ET on Sun Nov 1 2026: daylight time ended at 2 AM that day, so ET is UTC-5
const RECEIVED_AT = new Date('2026-11-01T21:07:00Z');

function makeConn({ visits = [], texts = [], visitsError = null } = {}) {
  const calls = { scheduled: [], sms: [] };
  const conn = jest.fn((table) => {
    const rows = table.startsWith('scheduled_services') ? visits : texts;
    const log = table.startsWith('scheduled_services') ? calls.scheduled : calls.sms;
    const builder = {};
    for (const m of ['leftJoin', 'where', 'whereNot', 'orWhere', 'whereIn', 'whereBetween', 'whereRaw', 'orderBy', 'limit', 'select']) {
      builder[m] = jest.fn((...args) => { log.push({ m, args }); return builder; });
    }
    builder.then = (resolve, reject) => (visitsError && table.startsWith('scheduled_services')
      ? Promise.reject(visitsError)
      : Promise.resolve(rows)).then(resolve, reject);
    return builder;
  });
  return { conn, calls };
}

const VISIT = {
  id: 'v-1',
  service_type: 'Quarterly Pest Control Service',
  scheduled_date: '2026-11-03',
  window_start: '16:00:00',
  reservation_service_mix: null,
  status: 'confirmed',
  en_route_at: null,
  arrived_at: null,
  completed_at: null,
  tech_name: 'Alex Rivera',
};

afterEach(() => {
  jest.clearAllMocks();
  twilio.deriveOutboundNumber.mockImplementation(async () => '+19412972817');
  arrivalStartForService.mockImplementation(async (conn, row) => row.window_start);
});

describe('buildEmailDraftFacts', () => {
  test('returns an empty string with no customer', async () => {
    const { conn } = makeConn();
    expect(await buildEmailDraftFacts({ customer: null, receivedAt: RECEIVED_AT, conn })).toBe('');
    expect(conn).not.toHaveBeenCalled();
  });

  test('one visit line: exact service name, ET weekday and date, arrival phrase from the helper, status, tech first name', async () => {
    const { conn, calls } = makeConn({ visits: [VISIT] });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    expect(facts).toContain('- Quarterly Pest Control Service | Tuesday, November 3 | between 4:00 PM and 6:00 PM | scheduled | technician Alex');
    expect(facts).not.toContain('Rivera');
    expect(arrivalStartForService).toHaveBeenCalledWith(conn, expect.objectContaining({ id: 'v-1', window_start: '16:00:00' }));
    // window: ET date of the email minus 2 days to plus 21 days, six rows at most
    expect(calls.scheduled.find((c) => c.m === 'whereBetween').args).toEqual(['ss.scheduled_date', ['2026-10-30', '2026-11-22']]);
    expect(calls.scheduled.find((c) => c.m === 'limit').args).toEqual([6]);
  });

  test('the date window follows the ET calendar day, not the UTC day (8:30 PM ET Nov 1 is already Nov 2 in UTC)', async () => {
    const { conn, calls } = makeConn({ visits: [VISIT] });
    await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: new Date('2026-11-02T01:30:00Z'), conn });
    expect(calls.scheduled.find((c) => c.m === 'whereBetween').args[1]).toEqual(['2026-10-30', '2026-11-22']);
  });

  test.each([
    [{ status: 'pending' }, '| scheduled |'],
    [{ status: 'en_route', en_route_at: '2026-11-03T21:15:00Z' }, '| technician on the way since 4:15 PM |'],
    [{ status: 'en_route' }, '| technician on the way |'],
    [{ status: 'on_site', arrived_at: '2026-11-03T21:30:00Z' }, '| technician on site since 4:30 PM |'],
    [{ status: 'completed', completed_at: '2026-11-03T22:45:00Z' }, '| completed at 5:45 PM |'],
    [{ status: 'cancelled', cancelled_at: new Date(Date.now() - 86400000).toISOString() }, '| cancelled |'],
    [{ status: 'held' }, '| held |'],
  ])('status words for %j', async (patch, expected) => {
    const { conn } = makeConn({ visits: [{ ...VISIT, ...patch }] });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    expect(facts).toContain(expected);
  });

  test('a visit with no technician omits the technician; a failed arrival lookup omits the arrival phrase', async () => {
    arrivalStartForService.mockRejectedValueOnce(new Error('db down'));
    const { conn } = makeConn({ visits: [{ ...VISIT, tech_name: null }] });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    expect(facts).toContain('- Quarterly Pest Control Service | Tuesday, November 3 | scheduled\n');
    expect(facts).not.toMatch(/\| technician /);
  });

  test('the Waves line shows in the listed format; no future contact promise is ever stated', async () => {
    const { conn } = makeConn({ visits: [VISIT] });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    expect(twilio.deriveOutboundNumber).toHaveBeenCalledWith({ customerId: 'cust-1', customer: CUSTOMER });
    expect(facts).toContain('Phone for this customer to call or text Waves: (941) 297-2817');
    expect(facts).not.toMatch(/tracking link|will text|sends a text/i);
  });

  test('texts already sent: URLs removed, whitespace collapsed, capped at 240 characters, oldest first, reservations excluded', async () => {
    const { conn, calls } = makeConn({
      texts: [
        { created_at: new Date('2026-11-01T21:09:00Z'), message_body: 'Hi Jane, we moved your visit to Tue Nov 3.\n\nDetails: https://example.test/r/abc123  see you then' },
        { created_at: new Date('2026-11-01T19:00:00Z'), message_body: `${'x'.repeat(300)}` },
        { created_at: new Date('2026-11-01T18:00:00Z'), message_body: 'https://example.test/only-a-link' },
      ],
    });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    const lines = facts.split('\n').filter((l) => /^- (Sat|Sun|Mon|Tue|Wed|Thu|Fri), /.test(l));
    // the query returns newest first; the block lists oldest first, so the 4:09 PM text is last
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('- Sun, Nov 1, 4:09 PM: Hi Jane, we moved your visit to Tue Nov 3. Details: see you then');
    expect(lines[0].length).toBeLessThanOrEqual('- Sun, Nov 1, 2:00 PM: '.length + 240);
    expect(lines[0].endsWith('…')).toBe(true);
    expect(facts).not.toContain('http');
    // outbound, sent or delivered only, limit 5, reservation guard applied
    expect(calls.sms.find((c) => c.m === 'where' && c.args[0]?.direction)?.args[0]).toEqual({ customer_id: 'cust-1', direction: 'outbound' });
    expect(calls.sms.find((c) => c.m === 'whereIn').args).toEqual(['status', ['sent', 'delivered']]);
    expect(calls.sms.find((c) => c.m === 'limit').args).toEqual([5]);
    expect(calls.sms.some((c) => c.m === 'whereRaw' && /review_ask|sending/.test(String(c.args[0])))).toBe(true);
  });

  test('a bare-host link (no scheme, no www) leaves the text too: the form most Waves texts carry', async () => {
    const { conn } = makeConn({
      texts: [{ created_at: new Date('2026-11-01T19:45:00Z'), message_body: 'Hi Jane, your visit is tomorrow. Everything about your visit: portal.example.test/l/mkhzxf258j Reply STOP to opt out.' }],
    });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    expect(facts).toContain('Hi Jane, your visit is tomorrow. Everything about your visit: Reply STOP to opt out.');
    expect(facts).not.toContain('portal.example.test');
    expect(facts).not.toContain('/l/');
  });

  test('a query error returns an empty string and warns', async () => {
    const { conn } = makeConn({ visitsError: new Error('relation does not exist') });
    expect(await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn })).toBe('');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('relation does not exist'));
  });

  test('a failed Waves line lookup drops only the phone line; the visits stay', async () => {
    twilio.deriveOutboundNumber.mockRejectedValueOnce(new Error('no line'));
    const { conn } = makeConn({ visits: [VISIT] });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    expect(facts).toContain('- Quarterly Pest Control Service | Tuesday, November 3');
    expect(facts).not.toContain('Phone for this customer');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no line'));
  });

  test('an old cancellation (or one with no cancel time) is housekeeping and is left out; a recent one stays', async () => {
    const recent = { ...VISIT, id: 'v-2', scheduled_date: '2026-11-04', status: 'cancelled', cancelled_at: new Date(Date.now() - 2 * 86400000).toISOString() };
    const old = { ...VISIT, id: 'v-3', scheduled_date: '2026-11-02', status: 'cancelled', cancelled_at: '2026-08-06T21:01:00Z' };
    const noStamp = { ...VISIT, id: 'v-4', scheduled_date: '2026-11-05', status: 'cancelled', cancelled_at: null };
    const { conn } = makeConn({ visits: [old, VISIT, recent, noStamp] });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    const visitLines = facts.split('\n').filter((l) => l.startsWith('- Quarterly'));
    expect(visitLines).toHaveLength(2);
    expect(visitLines[0]).toContain('Tuesday, November 3 | between 4:00 PM and 6:00 PM | scheduled');
    expect(visitLines[1]).toContain('Wednesday, November 4');
    expect(visitLines[1]).toContain('| cancelled |');
    expect(facts).not.toContain('November 2');
    expect(facts).not.toContain('November 5');
  });

  test('a sent text that carries a gate or lockbox code never reaches the facts', async () => {
    const { conn } = makeConn({
      texts: [
        { created_at: new Date('2026-11-01T21:09:00Z'), message_body: 'Gate code is 4821, see you Tuesday' },
        { created_at: new Date('2026-11-01T20:00:00Z'), message_body: 'Hi Jane, we moved your visit to Tue Nov 3.' },
      ],
    });
    const facts = await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    expect(facts).toContain('Hi Jane, we moved your visit to Tue Nov 3.');
    expect(facts).not.toContain('4821');
    expect(facts).not.toMatch(/gate code/i);
  });

  test('old cancellations are filtered IN THE QUERY, before the six-row limit', async () => {
    const { conn, calls } = makeConn({ visits: [VISIT] });
    await buildEmailDraftFacts({ customer: CUSTOMER, receivedAt: RECEIVED_AT, conn });
    const fnWhere = calls.scheduled.find((c) => c.m === 'where' && typeof c.args[0] === 'function');
    expect(fnWhere).toBeTruthy();
    const inner = { whereNot: jest.fn(() => inner), orWhere: jest.fn(() => inner) };
    fnWhere.args[0].call(inner);
    expect(inner.whereNot).toHaveBeenCalledWith('ss.status', 'cancelled');
    const [col, op, cutoff] = inner.orWhere.mock.calls[0];
    expect([col, op]).toEqual(['ss.cancelled_at', '>=']);
    const ageDays = (Date.now() - cutoff.getTime()) / 86400000;
    expect(ageDays).toBeGreaterThan(6.99);
    expect(ageDays).toBeLessThan(7.01);
    // the predicate comes before the limit in the chain
    const order = calls.scheduled.map((c) => c.m);
    expect(order.indexOf('where', order.indexOf('whereBetween'))).toBeLessThan(order.indexOf('limit'));
  });

  test('gated payment decline diagnosis stays dark by default, enforces SPF/DKIM + live payer ownership, and triggers Class C alerts', async () => {
    const prevGate = process.env.GATE_PAYMENT_DECLINE_DIAGNOSIS;
    const payerLinkage = require('../services/payer-linkage');
    const notif = require('../services/notification-service');
    const linkageSpy = jest.spyOn(payerLinkage, 'loadLivePayerLinkage').mockResolvedValue({
      failed: false,
      isPayerLinked: (p) => String(p.metadata?.invoice_id || '') === 'inv-third-party',
    });
    const alertSpy = jest.spyOn(notif, 'notifyAdmin').mockResolvedValue({ id: 'alert-1' });
    const makeBillingConn = (paymentRows) => jest.fn((table) => {
      const builder = {};
      for (const m of ['leftJoin', 'where', 'whereNot', 'whereNull', 'orWhere', 'whereIn', 'whereBetween', 'whereRaw', 'orderBy', 'limit', 'select', 'first']) {
        builder[m] = jest.fn(() => builder);
      }
      builder.then = (resolve) => resolve(table === 'payments' ? paymentRows : (table.startsWith('scheduled_services') ? [VISIT] : []));
      return builder;
    });
    const failedRow = [{
      id: 'pay-wallet-1',
      amount: '55.02',
      payment_date: '2026-12-03',
      payer_id: null,
      metadata: {
        invoice_id: 'inv-own-1',
        stripe_decline: {
          decline_code: 'invalid_account',
          network_decline_code: '46',
          wallet_type: 'apple_pay',
          card_last4: '6412',
          pm_created_at: '2026-08-05T15:00:00.000Z',
        },
      },
    }];
    try {
      delete process.env.GATE_PAYMENT_DECLINE_DIAGNOSIS;
      const offFacts = await buildEmailDraftFacts({
        customer: CUSTOMER, receivedAt: RECEIVED_AT, conn: makeBillingConn(failedRow), spfDkimPass: true, senderMatchesPayer: true,
      });
      expect(offFacts).not.toContain('Apple Pay');

      process.env.GATE_PAYMENT_DECLINE_DIAGNOSIS = 'true';
      const unauthFacts = await buildEmailDraftFacts({
        customer: CUSTOMER, receivedAt: RECEIVED_AT, conn: makeBillingConn(failedRow), spfDkimPass: false, senderMatchesPayer: true,
      });
      expect(unauthFacts).not.toContain('Apple Pay');

      const authFacts = await buildEmailDraftFacts({
        customer: CUSTOMER, receivedAt: RECEIVED_AT, conn: makeBillingConn(failedRow), spfDkimPass: true, senderMatchesPayer: true,
      });
      expect(authFacts).toContain('Payment decline diagnosis (verified payer):');
      expect(authFacts).toContain('Apple Pay');
      expect(authFacts).toContain('6412');

      // Third-party payer-linked failed payment is excluded even when payments.payer_id is NULL
      const thirdPartyRow = [{ ...failedRow[0], id: 'pay-3p', metadata: { ...failedRow[0].metadata, invoice_id: 'inv-third-party' } }];
      const thirdPartyFacts = await buildEmailDraftFacts({
        customer: CUSTOMER, receivedAt: RECEIVED_AT, conn: makeBillingConn(thirdPartyRow), spfDkimPass: true, senderMatchesPayer: true,
      });
      expect(thirdPartyFacts).not.toContain('Payment decline diagnosis');

      // Failed payer-linkage lookup fails closed
      linkageSpy.mockResolvedValueOnce({ failed: true, isPayerLinked: () => false });
      const unknownOwnerFacts = await buildEmailDraftFacts({
        customer: CUSTOMER, receivedAt: RECEIVED_AT, conn: makeBillingConn(failedRow), spfDkimPass: true, senderMatchesPayer: true,
      });
      expect(unknownOwnerFacts).not.toContain('Payment decline diagnosis');

      // Class C decline renders generic copy AND fires deduped admin alert
      const classCRow = [{
        id: 'pay-class-c',
        amount: '55.02',
        payment_date: '2026-12-03',
        payer_id: null,
        metadata: { invoice_id: 'inv-own-2', stripe_decline: { decline_code: 'fraudulent' } },
      }];
      const classCFacts = await buildEmailDraftFacts({
        customer: CUSTOMER, receivedAt: RECEIVED_AT, conn: makeBillingConn(classCRow), spfDkimPass: true, senderMatchesPayer: true,
      });
      expect(classCFacts).toContain('Your bank declined it. Banks do not tell us why.');
      expect(classCFacts).not.toMatch(/fraud/i);
      expect(alertSpy).toHaveBeenCalledWith(
        'payment',
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ dedupeKey: 'stripe-class-c-decline:pay-class-c' }),
      );

      // Newer un-diagnosed failure must NEVER fall back to an older attempt's decline reason (including low funds)
      const newerNoMetaPlusOlderFunds = [
        { id: 'pay-newer-no-meta', amount: '65.00', payment_date: '2026-12-04', payer_id: null, metadata: { invoice_id: 'inv-own-3' } },
        { id: 'pay-older-funds', amount: '55.02', payment_date: '2026-12-03', payer_id: null, metadata: { invoice_id: 'inv-own-1', stripe_decline: { decline_code: 'insufficient_funds' } } },
      ];
      const ambigFacts = await buildEmailDraftFacts({
        customer: CUSTOMER, receivedAt: RECEIVED_AT, conn: makeBillingConn(newerNoMetaPlusOlderFunds),
        spfDkimPass: true, senderMatchesPayer: true, customerAskedWhy: true,
      });
      expect(ambigFacts).not.toContain('Payment decline diagnosis');
      expect(ambigFacts).not.toMatch(/funds/i);

      // Routine payment/card emails, unrelated errors, and quoted history must NOT set customerAskedWhy=true
      const { emailAsksWhyPaymentFailed } = require('../services/email/email-actions');
      expect(emailAsksWhyPaymentFailed({ subject: 'Billing', body_text: 'Please charge my card on file.' })).toBe(false);
      expect(emailAsksWhyPaymentFailed({ subject: 'Payment', body_text: 'Thanks for processing my payment!' })).toBe(false);
      expect(emailAsksWhyPaymentFailed({ subject: 'Payment', body_text: 'Can you confirm my payment went through?' })).toBe(false);
      expect(emailAsksWhyPaymentFailed({ subject: 'Schedule', body_text: 'Why is there an error on my schedule?' })).toBe(false);
      expect(emailAsksWhyPaymentFailed({
        subject: 'Re: Billing',
        body_text: 'Thanks, sounds good!\n\nOn Dec 3 wrote:\n> Why did my payment fail?',
      })).toBe(false);
      expect(emailAsksWhyPaymentFailed({ subject: 'Card question', body_text: 'Why did my payment fail?' })).toBe(true);
      expect(emailAsksWhyPaymentFailed({
        subject: 'Debit card',
        body_text: "There must be something wrong with your system. That's my debit card and there's more than enough in the account.",
      })).toBe(true);
      expect(emailAsksWhyPaymentFailed({ subject: 'Declined card', body_text: 'There must be something wrong with your system, it declined my debit card.' })).toBe(true);
    } finally {
      linkageSpy.mockRestore();
      alertSpy.mockRestore();
      if (prevGate === undefined) delete process.env.GATE_PAYMENT_DECLINE_DIAGNOSIS;
      else process.env.GATE_PAYMENT_DECLINE_DIAGNOSIS = prevGate;
    }
  });
});
