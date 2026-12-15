'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  resolveRecentPayLinkFact,
  recentPayLinkFactLine,
} = require('../services/recent-pay-link-fact');
const {
  buildFactsBlock,
  buildSystemPrompt,
  replyQuotesUngroundedAmount,
  computePaymentStatusSnapshot,
} = require('../services/sms-shadow-drafter');
const { validateGroundedSmsDraft, solicitsSensitivePaymentDetails } = require('../services/sms-grounded-facts-guard');
const paymentStatus = require('../services/payment-status-contract');
const {
  outgoingAmountsStale,
  paymentStatusVerdict,
  bodyNeedsPaymentRecheck,
  bodyHasPaymentStatusVocabulary,
} = require('../services/sms-amount-recheck');
const { COMPANY_FACTS } = require('../services/sms-company-facts');

const NOW = new Date('2026-12-15T15:00:00Z');
const SIX_HOURS_AGO = new Date('2026-12-15T09:00:00Z').toISOString();
const ONE_MINUTE_AGO = new Date('2026-12-15T14:59:00Z').toISOString();
const EIGHT_DAYS_AGO = new Date('2026-12-07T09:00:00Z').toISOString();
const FUTURE_EXPIRY = new Date('2026-12-31T00:00:00Z').toISOString();
const PAST_EXPIRY = new Date('2026-12-14T00:00:00Z').toISOString();

const WAVES_LINE_A = '+19415550001';
const WAVES_LINE_B = '+19415550002';
const CUSTOMER_PHONE = '+19415550101';

function makeMockDb({ shortCodes = [], invoices = [], smsLog = [], throwOn = null } = {}) {
  const calls = [];
  const makeQuery = (table) => {
    const state = { table, whereIn: {}, where: {} };
    const filterRows = () => {
      if (table === 'short_codes') {
        return shortCodes.filter((row) => {
          if (state.whereIn.code && !state.whereIn.code.includes(row.code)) return false;
          if (state.where.kind && row.kind !== state.where.kind) return false;
          if (state.where.entity_type && row.entity_type !== state.where.entity_type) return false;
          if (state.where.customer_id && row.customer_id !== state.where.customer_id) return false;
          if (row.expires_at && new Date(row.expires_at).getTime() <= NOW.getTime()) return false;
          return true;
        });
      }
      if (table === 'invoices') {
        return invoices.filter((row) => {
          if (state.whereIn.id && !state.whereIn.id.includes(row.id)) return false;
          if (state.where.customer_id && row.customer_id !== state.where.customer_id) return false;
          return true;
        });
      }
      if (table === 'sms_log') {
        return smsLog.filter((row) => state.where.id == null || row.id === state.where.id);
      }
      return [];
    };
    const api = {
      whereIn(col, vals) {
        state.whereIn[col] = vals;
        return api;
      },
      where(arg) {
        if (arg && typeof arg === 'object') Object.assign(state.where, arg);
        return api;
      },
      select() {
        calls.push(state);
        if (throwOn === table) return Promise.reject(new Error(`${table} failed`));
        return Promise.resolve(filterRows());
      },
      first() {
        calls.push(state);
        if (throwOn === table) return Promise.reject(new Error(`${table} failed`));
        return Promise.resolve(filterRows()[0] || null);
      },
    };
    return api;
  };
  const db = jest.fn((table) => makeQuery(table));
  db.calls = calls;
  return db;
}

function makeStripeService({ piById = {}, throwErr = null } = {}) {
  return {
    retrievePaymentIntent: jest.fn(async (piId) => {
      if (throwErr) throw throwErr;
      return Object.prototype.hasOwnProperty.call(piById, piId) ? piById[piId] : { id: piId, status: 'requires_payment_method' };
    }),
  };
}

function baseContext(overrides = {}) {
  return {
    summary: 'Synthetic Customer',
    customer: {
      id: 'cust-100',
      phone: CUSTOMER_PHONE,
      ...(overrides.customer || {}),
    },
    billing: {
      unavailable: false,
      outstandingBalance: 145.00,
      hasActivePaymentPlan: false,
      hasProcessingPayment: false,
      hasUncountedPartialDue: false,
      hasUnmodeledInvoice: false,
      openInvoicesTruncated: false,
      openInvoice: { id: 'inv-1', status: 'sent', amountDue: 145.00 },
      openInvoices: [{ id: 'inv-1', invoiceNumber: 'WPC-2026-9001', status: 'sent', amountDue: 145.00 }],
      ...(overrides.billing || {}),
    },
    smsHistory: overrides.smsHistory ?? [
      {
        direction: 'inbound',
        status: 'received',
        fromPhone: CUSTOMER_PHONE,
        toPhone: WAVES_LINE_A,
        date: ONE_MINUTE_AGO,
        body: 'Tried doing the ACH option, can I enter routing and account number?',
      },
      {
        direction: 'outbound',
        status: 'delivered',
        fromPhone: WAVES_LINE_A,
        toPhone: CUSTOMER_PHONE,
        date: SIX_HOURS_AGO,
        body: 'Hi Alex, your visit is done.\nInvoice: portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4',
      },
    ],
  };
}

function baseDb(overrides = {}) {
  return makeMockDb({
    shortCodes: overrides.shortCodes ?? [
      {
        code: 'wpc-2026-9001-1215-abc123def4',
        kind: 'invoice',
        entity_type: 'invoices',
        entity_id: 'inv-1',
        customer_id: 'cust-100',
        target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1',
        expires_at: FUTURE_EXPIRY,
      },
    ],
    invoices: overrides.invoices ?? [
      {
        id: 'inv-1',
        customer_id: 'cust-100',
        status: 'sent',
        total: 145.00,
        credit_applied: 0,
        amount_paid: 0,
        payer_id: null,
        payer_statement_id: null,
        scheduled_send_error: null,
        token: 'tok_live_inv1',
        stripe_payment_intent_id: null,
      },
    ],
    smsLog: overrides.smsLog ?? [
      { id: 'sms-in-1', from_phone: CUSTOMER_PHONE, to_phone: WAVES_LINE_A },
    ],
    throwOn: overrides.throwOn || null,
  });
}

afterEach(() => {
  delete process.env.GATE_SMS_REAL_ANSWERS;
  delete process.env.GATE_SMS_PROMPT_B1;
  delete process.env.GATE_SHORTLINK_LEGACY_EXPIRE;
});

describe('resolveRecentPayLinkFact (canonical DB-verified recent pay links)', () => {
  test('returns covered=true when single open invoice had a live link delivered on the same SMS thread within 7 days', async () => {
    const db = baseDb();
    const res = await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: '(941) 555-0101',
      inboundToPhone: '(941) 555-0001',
      now: NOW,
      db,
      stripeService: makeStripeService(),
    });
    expect(res).toEqual({ covered: true, invoiceCount: 1 });
  });

  test('resolves Waves line via smsLogId and fails closed when outbound link came from another location number', async () => {
    const dbSame = baseDb();
    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: CUSTOMER_PHONE,
      smsLogId: 'sms-in-1',
      now: NOW,
      db: dbSame,
      stripeService: makeStripeService(),
    })).toEqual({ covered: true, invoiceCount: 1 });

    // Customer texted WAVES_LINE_B, but the invoice link was sent from WAVES_LINE_A -> NOT the same SMS thread
    const dbOtherLine = baseDb({
      smsLog: [{ id: 'sms-in-2', from_phone: CUSTOMER_PHONE, to_phone: WAVES_LINE_B }],
    });
    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: CUSTOMER_PHONE,
      smsLogId: 'sms-in-2',
      now: NOW,
      db: dbOtherLine,
      stripeService: makeStripeService(),
    })).toEqual({ covered: false });
  });

  test('uses phoneIdentityKey so international numbers sharing the last 10 digits never match US domestic numbers', async () => {
    const db = baseDb();
    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: '+449415550101',
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db,
      stripeService: makeStripeService(),
    })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();

    const intlOutbound = baseContext({
      smsHistory: [
        { direction: 'outbound', status: 'delivered', fromPhone: WAVES_LINE_A, toPhone: '+449415550101', date: SIX_HOURS_AGO, body: 'portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' },
      ],
    });
    expect(await resolveRecentPayLinkFact({
      context: intlOutbound,
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db,
      stripeService: makeStripeService(),
    })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('returns covered=true when TWO open invoices both had live links delivered on the same SMS thread within 7 days', async () => {
    const context = baseContext({
      billing: {
        outstandingBalance: 260.30,
        openInvoices: [
          { id: 'inv-1', invoiceNumber: 'WPC-2026-9001', status: 'sent', amountDue: 130.15 },
          { id: 'inv-2', invoiceNumber: 'WPC-2026-9002', status: 'overdue', amountDue: 130.15 },
        ],
      },
      smsHistory: [
        {
          direction: 'outbound',
          status: 'delivered',
          fromPhone: WAVES_LINE_A,
          toPhone: CUSTOMER_PHONE,
          date: SIX_HOURS_AGO,
          body: 'Invoice: portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4',
        },
        {
          direction: 'outbound',
          status: 'read',
          fromPhone: WAVES_LINE_A,
          toPhone: CUSTOMER_PHONE,
          date: SIX_HOURS_AGO,
          body: 'Invoice: https://portal.wavespestcontrol.com/l/wpc-2026-9002-1210-xyz987uvw6.',
        },
      ],
    });
    const db = makeMockDb({
      shortCodes: [
        { code: 'wpc-2026-9001-1215-abc123def4', kind: 'invoice', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_1', expires_at: null },
        { code: 'wpc-2026-9002-1210-xyz987uvw6', kind: 'invoice', entity_type: 'invoices', entity_id: 'inv-2', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_2', expires_at: FUTURE_EXPIRY },
      ],
      invoices: [
        { id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_1', stripe_payment_intent_id: null },
        { id: 'inv-2', customer_id: 'cust-100', status: 'overdue', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_2', stripe_payment_intent_id: null },
      ],
    });
    const res = await resolveRecentPayLinkFact({ context, inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db, stripeService: makeStripeService() });
    expect(res).toEqual({ covered: true, invoiceCount: 2 });
  });

  test('fails closed when TWO open invoices exist but thread only delivered link for ONE of them', async () => {
    const context = baseContext({
      billing: {
        outstandingBalance: 260.30,
        openInvoices: [
          { id: 'inv-1', invoiceNumber: 'WPC-2026-9001', status: 'sent', amountDue: 130.15 },
          { id: 'inv-2', invoiceNumber: 'WPC-2026-9002', status: 'overdue', amountDue: 130.15 },
        ],
      },
    });
    const db = baseDb({
      invoices: [
        { id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_live_inv1', stripe_payment_intent_id: null },
        { id: 'inv-2', customer_id: 'cust-100', status: 'overdue', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_live_inv2', stripe_payment_intent_id: null },
      ],
    });
    const res = await resolveRecentPayLinkFact({ context, inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db, stripeService: makeStripeService() });
    expect(res).toEqual({ covered: false });
  });

  test('fails closed on active payment plan (or unknown payment-plan status)', async () => {
    const db = baseDb();
    expect(await resolveRecentPayLinkFact({
      context: baseContext({ billing: { hasActivePaymentPlan: true } }),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db,
    })).toEqual({ covered: false });
    expect(await resolveRecentPayLinkFact({
      context: baseContext({ billing: { hasActivePaymentPlan: undefined } }),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db,
    })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('fails closed on exact 1-cent balance mismatch (standalone failed balance or live invoice change)', async () => {
    expect(await resolveRecentPayLinkFact({
      context: baseContext({ billing: { outstandingBalance: 145.01 } }),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db: baseDb(),
      stripeService: makeStripeService(),
    })).toEqual({ covered: false });

    const offByCentDb = baseDb({
      invoices: [{ id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.01, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_live_inv1', stripe_payment_intent_id: null }],
    });
    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db: offByCentDb,
      stripeService: makeStripeService(),
    })).toEqual({ covered: false });
  });

  test.each([
    ['verify_with_microdeposits', { id: 'pi_1', status: 'requires_action', next_action: { type: 'verify_with_microdeposits' } }, { covered: false }],
    ['processing', { id: 'pi_1', status: 'processing' }, { covered: false }],
    ['succeeded', { id: 'pi_1', status: 'succeeded' }, { covered: false }],
    ['requires_capture', { id: 'pi_1', status: 'requires_capture' }, { covered: false }],
    ['unavailable_null', null, { covered: false, unavailable: true }],
  ])('fails closed when open invoice PaymentIntent is in flight (%s) or Stripe client unavailable', async (_label, pi, expected) => {
    const dbWithPi = baseDb({
      invoices: [{
        id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.00, credit_applied: 0, amount_paid: 0,
        payer_id: null, payer_statement_id: null, scheduled_send_error: null, token: 'tok_live_inv1', stripe_payment_intent_id: 'pi_1',
      }],
    });
    const stripe = makeStripeService({ piById: { pi_1: pi } });
    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db: dbWithPi,
      stripeService: stripe,
    })).toEqual(expected);
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith('pi_1');
  });

  test('returns unavailable=true on Stripe PI retrieve error, and allows abandoned requires_payment_method PI', async () => {
    const dbWithPi = baseDb({
      invoices: [{
        id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.00, credit_applied: 0, amount_paid: 0,
        payer_id: null, payer_statement_id: null, scheduled_send_error: null, token: 'tok_live_inv1', stripe_payment_intent_id: 'pi_open_1',
      }],
    });
    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db: dbWithPi,
      stripeService: makeStripeService({ throwErr: new Error('stripe timeout') }),
    })).toEqual({ covered: false, unavailable: true });

    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db: dbWithPi,
      stripeService: makeStripeService({ piById: { pi_open_1: { id: 'pi_open_1', status: 'requires_payment_method' } } }),
    })).toEqual({ covered: true, invoiceCount: 1 });
  });

  test.each([
    'payer_billed:packet-123',
    'chemical_addon_review:awaiting-approval',
  ])('fails closed when live invoice carries scheduled_send_error hold (%s)', async (holdErr) => {
    const heldDb = baseDb({
      invoices: [{
        id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.00, credit_applied: 0, amount_paid: 0,
        payer_id: null, payer_statement_id: null, scheduled_send_error: holdErr, token: 'tok_live_inv1', stripe_payment_intent_id: null,
      }],
    });
    expect(await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      now: NOW,
      db: heldDb,
      stripeService: makeStripeService(),
    })).toEqual({ covered: false });
  });

  test('fails closed when texting number differs from customer phone or outbound recipient (household contact / third party)', async () => {
    const db = baseDb();
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415559999', inboundToPhone: WAVES_LINE_A, now: NOW, db })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();

    const wrongRecipient = baseContext({
      smsHistory: [{ direction: 'outbound', status: 'delivered', fromPhone: WAVES_LINE_A, toPhone: '+19415558888', date: SIX_HOURS_AGO, body: 'portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' }],
    });
    expect(await resolveRecentPayLinkFact({ context: wrongRecipient, inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('fails closed when short_codes kind is receipt/report instead of invoice (same /l/wpc-... prefix)', async () => {
    const db = baseDb({
      shortCodes: [
        { code: 'wpc-2026-9001-1215-abc123def4', kind: 'receipt', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1', expires_at: null },
      ],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db, stripeService: makeStripeService() })).toEqual({ covered: false });
  });

  test('fails closed when short_code is expired or legacy-expired', async () => {
    const expiredDb = baseDb({
      shortCodes: [
        { code: 'wpc-2026-9001-1215-abc123def4', kind: 'invoice', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1', expires_at: PAST_EXPIRY },
      ],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db: expiredDb, stripeService: makeStripeService() })).toEqual({ covered: false });

    process.env.GATE_SHORTLINK_LEGACY_EXPIRE = 'true';
    const legacyCtx = baseContext({
      smsHistory: [{ direction: 'outbound', status: 'delivered', fromPhone: WAVES_LINE_A, toPhone: CUSTOMER_PHONE, date: SIX_HOURS_AGO, body: 'portal.wavespestcontrol.com/l/k3j9a' }],
    });
    const legacyDb = baseDb({
      shortCodes: [{ code: 'k3j9a', kind: 'invoice', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1', expires_at: null }],
    });
    expect(await resolveRecentPayLinkFact({ context: legacyCtx, inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db: legacyDb })).toEqual({ covered: false });
    expect(legacyDb).not.toHaveBeenCalled();
  });

  test.each(['sent', 'queued', 'sending', 'failed', 'undelivered', 'scheduled', null])(
    'fails closed when outbound SMS status is %s (not delivered/read)',
    async (status) => {
      const db = baseDb();
      const context = baseContext({
        smsHistory: [{ direction: 'outbound', status, fromPhone: WAVES_LINE_A, toPhone: CUSTOMER_PHONE, date: SIX_HOURS_AGO, body: 'portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' }],
      });
      expect(await resolveRecentPayLinkFact({ context, inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db })).toEqual({ covered: false });
      expect(db).not.toHaveBeenCalled();
    },
  );

  test('fails closed when link is older than 7 days, payment is processing, third-party payer owns invoice, token rotated, or DB fails', async () => {
    const oldCtx = baseContext({
      smsHistory: [{ direction: 'outbound', status: 'delivered', fromPhone: WAVES_LINE_A, toPhone: CUSTOMER_PHONE, date: EIGHT_DAYS_AGO, body: 'portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' }],
    });
    expect(await resolveRecentPayLinkFact({ context: oldCtx, inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db: baseDb() })).toEqual({ covered: false });

    expect(await resolveRecentPayLinkFact({ context: baseContext({ billing: { hasProcessingPayment: true } }), inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db: baseDb() })).toEqual({ covered: false });

    const payerDb = baseDb({
      invoices: [{ id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.00, credit_applied: 0, amount_paid: 0, payer_id: 'payer-9', payer_statement_id: null, token: 'tok_live_inv1', stripe_payment_intent_id: null }],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db: payerDb, stripeService: makeStripeService() })).toEqual({ covered: false });

    const rotatedDb = baseDb({
      invoices: [{ id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.00, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_rotated_new', stripe_payment_intent_id: null }],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db: rotatedDb, stripeService: makeStripeService() })).toEqual({ covered: false });

    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: CUSTOMER_PHONE, inboundToPhone: WAVES_LINE_A, now: NOW, db: baseDb({ throwOn: 'short_codes' }) })).toEqual({ covered: false, unavailable: true });
  });
});

describe('recentPayLinkFactLine, prompt rules, and teammate-promise guard', () => {
  test('renders URL-free BILLING fact line gate-on only and keeps gate-off clean', () => {
    const line = recentPayLinkFactLine({ covered: true, invoiceCount: 1 });
    expect(line).toContain('- Recent pay link:');
    expect(line).not.toMatch(/\/l\/|\/pay\//);
    expect(line).toContain('asks to send or resend the link, says they cannot find it, or says the link itself will not open');
    expect(recentPayLinkFactLine({ covered: false })).toBeNull();

    const ctx = baseContext();
    delete process.env.GATE_SMS_REAL_ANSWERS;
    const offFacts = buildFactsBlock(ctx, { now: NOW, recentPayLink: { covered: true, invoiceCount: 1 } });
    expect(offFacts).not.toContain('Recent pay link:');

    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const onFacts = buildFactsBlock(ctx, { now: NOW, recentPayLink: { covered: true, invoiceCount: 1 } });
    expect(onFacts).toContain(line);
  });

  test('system prompt adds recent-pay-link exception and no-card/bank/code-by-text rule gate-on only', () => {
    delete process.env.GATE_SMS_REAL_ANSWERS;
    const offPrompt = buildSystemPrompt();
    expect(offPrompt).not.toContain('Recent pay link line');
    expect(offPrompt).not.toContain('routing or account numbers');

    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const onPrompt = buildSystemPrompt();
    expect(onPrompt).toContain('Recent pay link line');
    expect(onPrompt).toContain('Never ask the customer to text or share full card numbers, bank routing or account numbers, or Stripe verification codes');
  });

  test('grounded draft guard still rejects a teammate pay-link promise when send_payment_link is omitted, and allows pointing to the link already in thread', () => {
    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const facts = buildFactsBlock(baseContext(), { now: NOW, recentPayLink: { covered: true, invoiceCount: 1 } });
    const brokenPromise = validateGroundedSmsDraft({
      reply: 'A teammate will text your pay link.',
      factsBlock: facts,
      allowTeammateLinkHandoff: true,
      intendedActions: [{ type: 'none' }],
    });
    expect(brokenPromise.ok).toBe(false);
    expect(brokenPromise.codes).toContain('unowned_teammate_promise');

    const safeThreadPointer = validateGroundedSmsDraft({
      reply: 'You can use the pay link we sent earlier in this text thread, or visit portal.wavespestcontrol.com.',
      factsBlock: facts,
      allowTeammateLinkHandoff: true,
      intendedActions: [{ type: 'none' }],
    });
    expect(safeThreadPointer.ok).toBe(true);
  });

  test('deterministic sensitive-payment guard rejects direct, abbreviated, bank-detail/login, and staff-edited credential requests while allowing payment-page instructions', async () => {
    for (const bad of [
      'Please reply with your bank details.',
      'Text me your bank login.',
      'Send your acct # and routing #.',
      'Please enter your CVV here.',
      'Please send CVV.',
      'Can you send your CVV?',
      'Please send your SM code.',
      'Send your micro-deposit amounts.',
      'Please share the small deposit amounts.',
      'What is your routing number?',
      'Please text me your routing and account number so we can process it.',
      'Reply with the SM code when it arrives.',
      'Send us your Stripe verification code here.',
      'You can text your card number and CVV in this thread.',
      'Share your bank account number here or enter it on the payment page.',
    ]) {
      expect(solicitsSensitivePaymentDetails(bad)).toBe(true);
      const grounded = validateGroundedSmsDraft({ reply: bad, factsBlock: 'BILLING:\n' });
      expect(grounded.ok).toBe(false);
      expect(grounded.codes).toContain('sensitive_payment_solicitation');
      expect(paymentStatus.checkPaymentStatusReply({ reply: bad, sentences: [], inboundText: 'What do you need?' }).ok).toBe(false);
      expect(paymentStatus.autoSendScopeBlock({ reply: bad, inboundText: 'What do you need?', snapshot: null })).toBe('sensitive_payment_solicitation');
      expect(bodyNeedsPaymentRecheck(bad)).toBe(true);
      expect(bodyHasPaymentStatusVocabulary(bad)).toBe(true);
    }

    // Staff-edited replies must ALSO be blocked from soliciting payment credentials
    expect(await outgoingAmountsStale({
      customerId: 'cust-100',
      body: 'Please send your CVV.',
      humanEditedBody: true,
      dbh: baseDb(),
    })).toEqual({ stale: true, reason: 'sensitive_payment_solicitation' });

    // Legitimate payment-page / Stripe verification email instructions stay allowed
    expect(solicitsSensitivePaymentDetails(COMPANY_FACTS[37])).toBe(false);
    expect(validateGroundedSmsDraft({ reply: COMPANY_FACTS[37], factsBlock: `COMPANY FACTS:\n- ${COMPANY_FACTS[37]}\nBILLING:\n` }).ok).toBe(true);

    // Canonical payment-decline diagnosis sentences (incorrect_number / incorrect_cvc) stay allowed across draft, payment, and staff-edit checks
    const declineSentences = [
      "A $55.02 payment on Dec 3, 2026 did not go through. The card number didn't match. Re-entering it on your pay link should go through.",
      "A $55.02 payment on Dec 3, 2026 did not go through. The security code on the card didn't match. Re-entering it on your pay link should go through.",
    ];
    for (const diag of declineSentences) {
      expect(solicitsSensitivePaymentDetails(diag)).toBe(false);
      expect(validateGroundedSmsDraft({ reply: diag, factsBlock: `BILLING:\n- ${diag}\n` }).ok).toBe(true);
      expect(paymentStatus.checkPaymentStatusReply({ reply: diag, sentences: [diag], inboundText: 'Why did my payment fail?' }).ok).toBe(true);
      expect(await outgoingAmountsStale({ customerId: 'cust-100', body: diag, humanEditedBody: true, trustOwedAmounts: true, dbh: baseDb() })).toEqual({ stale: false });
    }
    // Combining a decline diagnosis with an illicit ask stays blocked
    expect(solicitsSensitivePaymentDetails("The card number didn't match, please send your CVV.")).toBe(true);
    expect(solicitsSensitivePaymentDetails("The card number didn't match — what is your card number?")).toBe(true);
  });

  test('standalone and plural/reversed prior-link claims trigger scheduled pre-screens, fail without verified delivery, and map transient outages to retryable payment_status_recheck_failed', async () => {
    process.env.GATE_SMS_REAL_ANSWERS = 'true';
    const achInbound = 'Tried doing the ACH option, bank sign-in will not work and I want to enter my routing and account number manually.';
    const reminder = 'You can use the pay link we sent earlier in this text thread, or visit portal.wavespestcontrol.com.';
    const ctx = baseContext();
    const factsWithLink = buildFactsBlock(ctx, { now: NOW, recentPayLink: { covered: true, invoiceCount: 1 } });
    const factsWithoutLink = buildFactsBlock(ctx, { now: NOW, recentPayLink: { covered: false } });

    // Standalone, plural, and reversed prior-link claims all trigger scheduled pre-screens and fail without verified delivery
    for (const claim of [
      'Use the pay link we sent earlier.',
      'Use the pay links already in this thread.',
      'Use the pay link in our last text.',
      'Use the payment link from earlier.',
      'We already sent you a pay link.',
    ]) {
      expect(bodyNeedsPaymentRecheck(claim)).toBe(true);
      expect(bodyHasPaymentStatusVocabulary(claim)).toBe(true);
      expect(paymentStatus.checkPaymentStatusReply({ reply: claim, sentences: [], inboundText: achInbound }).ok).toBe(false);
      expect(await paymentStatusVerdict({ customerId: 'cust-100', body: claim, snapshot: null, inboundMessage: achInbound, ctx })).toEqual({ reason: 'payment_status_unauthorized', zelle: null });
      expect(paymentStatus.checkPaymentStatusReply({ reply: `${COMPANY_FACTS[37]} ${claim}`, sentences: [], inboundText: achInbound, allowPriorPayLinkReminder: true }).ok).toBe(true);
    }
    expect(paymentStatus.checkPaymentStatusReply({ reply: 'Visit portal.wavespestcontrol.com.', sentences: [], inboundText: achInbound }).ok).toBe(true);

    // Verified ACH instructions + prior-link reminder pass publication (replyQuotesUngroundedAmount) ONLY when factsBlock carries verified delivery
    const combinedReply = `${COMPANY_FACTS[37]} ${reminder}`;
    expect(replyQuotesUngroundedAmount(combinedReply, ctx, { inboundMessage: achInbound, factsBlock: factsWithoutLink })).toBe(true);
    expect(replyQuotesUngroundedAmount(combinedReply, ctx, { inboundMessage: achInbound, factsBlock: factsWithLink })).toBe(false);

    // Snapshot persists recent_pay_link verification and paymentStatusVerdict revalidates it live before sending
    const snapshot = computePaymentStatusSnapshot({
      customerId: 'cust-100',
      reply: combinedReply,
      factsBlock: factsWithLink,
      inboundMessage: achInbound,
      context: ctx,
      inboundPhone: CUSTOMER_PHONE,
      inboundToPhone: WAVES_LINE_A,
      smsLogId: 'sms-in-1',
    });
    expect(snapshot?.recent_pay_link).toEqual({
      verified: true,
      inbound_phone: CUSTOMER_PHONE,
      inbound_to_phone: WAVES_LINE_A,
      sms_log_id: 'sms-in-1',
    });

    // Live send revalidation passes when link still covers all open invoices
    const freshCtx = baseContext({
      smsHistory: [
        { direction: 'outbound', status: 'delivered', fromPhone: WAVES_LINE_A, toPhone: CUSTOMER_PHONE, date: new Date().toISOString(), body: 'Invoice: portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' },
      ],
    });
    const livePass = await paymentStatusVerdict({
      customerId: 'cust-100',
      body: combinedReply,
      snapshot,
      inboundMessage: achInbound,
      ctx: freshCtx,
      dbh: baseDb({ shortCodes: [{ code: 'wpc-2026-9001-1215-abc123def4', kind: 'invoice', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1', expires_at: null }] }),
      stripeService: makeStripeService(),
    });
    expect(livePass).toEqual({ reason: null, zelle: null });

    // Expired/changed link fails closed with payment_status_changed
    const staleChanged = await paymentStatusVerdict({
      customerId: 'cust-100',
      body: combinedReply,
      snapshot,
      inboundMessage: achInbound,
      ctx: baseContext({ billing: { hasProcessingPayment: true } }),
      dbh: baseDb(),
      stripeService: makeStripeService(),
    });
    expect(staleChanged).toEqual({ reason: 'payment_status_changed', zelle: null });

    // Transient DB or Stripe outage fails closed with retryable payment_status_recheck_failed (never permanent changed)
    const transientDbErr = await paymentStatusVerdict({
      customerId: 'cust-100',
      body: combinedReply,
      snapshot,
      inboundMessage: achInbound,
      ctx: freshCtx,
      dbh: baseDb({ throwOn: 'short_codes' }),
      stripeService: makeStripeService(),
    });
    expect(transientDbErr).toEqual({ reason: 'payment_status_recheck_failed', zelle: null });
  });
});
