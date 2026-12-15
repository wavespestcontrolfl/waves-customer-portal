'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  resolveRecentPayLinkFact,
  recentPayLinkFactLine,
} = require('../services/recent-pay-link-fact');
const {
  buildFactsBlock,
  buildSystemPrompt,
} = require('../services/sms-shadow-drafter');
const { validateGroundedSmsDraft } = require('../services/sms-grounded-facts-guard');

const NOW = new Date('2026-12-15T15:00:00Z');
const SIX_HOURS_AGO = new Date('2026-12-15T09:00:00Z').toISOString();
const EIGHT_DAYS_AGO = new Date('2026-12-07T09:00:00Z').toISOString();
const FUTURE_EXPIRY = new Date('2026-12-31T00:00:00Z').toISOString();
const PAST_EXPIRY = new Date('2026-12-14T00:00:00Z').toISOString();

function makeMockDb({ shortCodes = [], invoices = [], throwOn = null } = {}) {
  const calls = [];
  const makeQuery = (table) => {
    const state = { table, whereIn: {}, where: {}, rawFilter: null };
    const api = {
      whereIn(col, vals) {
        state.whereIn[col] = vals;
        return api;
      },
      where(arg) {
        if (typeof arg === 'function') {
          state.rawFilter = arg;
        } else if (arg && typeof arg === 'object') {
          Object.assign(state.where, arg);
        }
        return api;
      },
      select() {
        calls.push(state);
        if (throwOn === table) return Promise.reject(new Error(`${table} failed`));
        if (table === 'short_codes') {
          const filtered = shortCodes.filter((row) => {
            if (state.whereIn.code && !state.whereIn.code.includes(row.code)) return false;
            if (state.where.kind && row.kind !== state.where.kind) return false;
            if (state.where.entity_type && row.entity_type !== state.where.entity_type) return false;
            if (state.where.customer_id && row.customer_id !== state.where.customer_id) return false;
            if (row.expires_at && new Date(row.expires_at).getTime() <= NOW.getTime()) return false;
            return true;
          });
          return Promise.resolve(filtered);
        }
        if (table === 'invoices') {
          const filtered = invoices.filter((row) => {
            if (state.whereIn.id && !state.whereIn.id.includes(row.id)) return false;
            if (state.where.customer_id && row.customer_id !== state.where.customer_id) return false;
            return true;
          });
          return Promise.resolve(filtered);
        }
        return Promise.resolve([]);
      },
    };
    return api;
  };
  const db = jest.fn((table) => makeQuery(table));
  db.calls = calls;
  return db;
}

function baseContext(overrides = {}) {
  return {
    summary: 'Synthetic Customer',
    customer: {
      id: 'cust-100',
      phone: '+19415550101',
      ...(overrides.customer || {}),
    },
    billing: {
      unavailable: false,
      outstandingBalance: 145.00,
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
        direction: 'outbound',
        status: 'delivered',
        toPhone: '+19415550101',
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
        token: 'tok_live_inv1',
      },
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
  test('returns covered=true when single open invoice had a live link delivered to same phone within 7 days', async () => {
    const db = baseDb();
    const res = await resolveRecentPayLinkFact({
      context: baseContext(),
      inboundPhone: '(941) 555-0101',
      now: NOW,
      db,
    });
    expect(res).toEqual({ covered: true, invoiceCount: 1 });
  });

  test('returns covered=true when TWO open invoices both had live links delivered to same phone within 7 days', async () => {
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
          toPhone: '+19415550101',
          date: SIX_HOURS_AGO,
          body: 'Invoice: portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4',
        },
        {
          direction: 'outbound',
          status: 'read',
          toPhone: '+19415550101',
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
        { id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_1' },
        { id: 'inv-2', customer_id: 'cust-100', status: 'overdue', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_2' },
      ],
    });
    const res = await resolveRecentPayLinkFact({ context, inboundPhone: '+19415550101', now: NOW, db });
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
        { id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_live_inv1' },
        { id: 'inv-2', customer_id: 'cust-100', status: 'overdue', total: 130.15, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_live_inv2' },
      ],
    });
    const res = await resolveRecentPayLinkFact({ context, inboundPhone: '+19415550101', now: NOW, db });
    expect(res).toEqual({ covered: false });
  });

  test('fails closed when texting number differs from customer phone or outbound recipient (household contact / third party)', async () => {
    const db = baseDb();
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415559999', now: NOW, db })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();

    const wrongRecipient = baseContext({
      smsHistory: [{ direction: 'outbound', status: 'delivered', toPhone: '+19415558888', date: SIX_HOURS_AGO, body: 'portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' }],
    });
    expect(await resolveRecentPayLinkFact({ context: wrongRecipient, inboundPhone: '+19415550101', now: NOW, db })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('fails closed when short_codes kind is receipt/report instead of invoice (same /l/wpc-... prefix)', async () => {
    const db = baseDb({
      shortCodes: [
        { code: 'wpc-2026-9001-1215-abc123def4', kind: 'receipt', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1', expires_at: null },
      ],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415550101', now: NOW, db })).toEqual({ covered: false });
  });

  test('fails closed when short_code is expired or legacy-expired', async () => {
    const expiredDb = baseDb({
      shortCodes: [
        { code: 'wpc-2026-9001-1215-abc123def4', kind: 'invoice', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1', expires_at: PAST_EXPIRY },
      ],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415550101', now: NOW, db: expiredDb })).toEqual({ covered: false });

    process.env.GATE_SHORTLINK_LEGACY_EXPIRE = 'true';
    const legacyCtx = baseContext({
      smsHistory: [{ direction: 'outbound', status: 'delivered', toPhone: '+19415550101', date: SIX_HOURS_AGO, body: 'portal.wavespestcontrol.com/l/k3j9a' }],
    });
    const legacyDb = baseDb({
      shortCodes: [{ code: 'k3j9a', kind: 'invoice', entity_type: 'invoices', entity_id: 'inv-1', customer_id: 'cust-100', target_url: 'https://portal.wavespestcontrol.com/pay/tok_live_inv1', expires_at: null }],
    });
    expect(await resolveRecentPayLinkFact({ context: legacyCtx, inboundPhone: '+19415550101', now: NOW, db: legacyDb })).toEqual({ covered: false });
    expect(legacyDb).not.toHaveBeenCalled();
  });

  test.each(['sent', 'queued', 'sending', 'failed', 'undelivered', 'scheduled', null])(
    'fails closed when outbound SMS status is %s (not delivered/read)',
    async (status) => {
      const db = baseDb();
      const context = baseContext({
        smsHistory: [{ direction: 'outbound', status, toPhone: '+19415550101', date: SIX_HOURS_AGO, body: 'portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' }],
      });
      expect(await resolveRecentPayLinkFact({ context, inboundPhone: '+19415550101', now: NOW, db })).toEqual({ covered: false });
      expect(db).not.toHaveBeenCalled();
    },
  );

  test('fails closed when link is older than 7 days', async () => {
    const db = baseDb();
    const context = baseContext({
      smsHistory: [{ direction: 'outbound', status: 'delivered', toPhone: '+19415550101', date: EIGHT_DAYS_AGO, body: 'portal.wavespestcontrol.com/l/wpc-2026-9001-1215-abc123def4' }],
    });
    expect(await resolveRecentPayLinkFact({ context, inboundPhone: '+19415550101', now: NOW, db })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('fails closed when payment is pending/processing (e.g. pending ACH micro-deposit)', async () => {
    const db = baseDb();
    const context = baseContext({ billing: { hasProcessingPayment: true } });
    expect(await resolveRecentPayLinkFact({ context, inboundPhone: '+19415550101', now: NOW, db })).toEqual({ covered: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('fails closed when invoice amount changed, standalone failed balance exists, third-party payer owns invoice, or token rotated', async () => {
    // Live invoice total changed since context snapshot
    const changedAmtDb = baseDb({
      invoices: [{ id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 199.00, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_live_inv1' }],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415550101', now: NOW, db: changedAmtDb })).toEqual({ covered: false });

    // Standalone failed payment makes outstandingBalance > openInvoices sum
    const standaloneCtx = baseContext({ billing: { outstandingBalance: 200.00 } });
    expect(await resolveRecentPayLinkFact({ context: standaloneCtx, inboundPhone: '+19415550101', now: NOW, db: baseDb() })).toEqual({ covered: false });

    // Third-party payer stamped on live invoice
    const payerDb = baseDb({
      invoices: [{ id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.00, credit_applied: 0, amount_paid: 0, payer_id: 'payer-9', payer_statement_id: null, token: 'tok_live_inv1' }],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415550101', now: NOW, db: payerDb })).toEqual({ covered: false });

    // Token rotated so short_codes.target_url no longer matches live invoice.token
    const rotatedDb = baseDb({
      invoices: [{ id: 'inv-1', customer_id: 'cust-100', status: 'sent', total: 145.00, credit_applied: 0, amount_paid: 0, payer_id: null, payer_statement_id: null, token: 'tok_rotated_new' }],
    });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415550101', now: NOW, db: rotatedDb })).toEqual({ covered: false });
  });

  test('fails closed on DB error without throwing', async () => {
    const db = baseDb({ throwOn: 'short_codes' });
    expect(await resolveRecentPayLinkFact({ context: baseContext(), inboundPhone: '+19415550101', now: NOW, db })).toEqual({ covered: false });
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
});
