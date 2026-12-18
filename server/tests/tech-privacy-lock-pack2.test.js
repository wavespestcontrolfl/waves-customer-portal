'use strict';

/**
 * Pack 2 — Tech #2 Privacy & Permission Lock synthetic-tech contract suite.
 *
 * Verifies every technician privacy lock in Pack 2 AND confirms admin-role
 * responses stay completely untouched so owner workflows never regress.
 */
const {
  sanitizeTechDispatchJob,
  sanitizeTechServiceDropdownGroups,
  sanitizeTechCompletionPayload,
  sanitizeTechScheduleRows,
  sanitizeTechInvoicePayload,
  sanitizeTechVisitCloseoutInvoice,
} = require('../services/tech-response-filter');
const { etDateString, addETDays } = require('../utils/datetime-et');

const TECH_REQ = { techRole: 'technician', technicianId: 'tech-2' };
const ADMIN_REQ = { techRole: 'admin', technicianId: 'admin-1' };

describe('Pack 2 centralized technician response filter', () => {
  test('dispatch job: redacts access codes on completed/future/other-tech stops; keeps live own stop; leaves admin untouched', () => {
    const today = etDateString();
    const nextWeek = etDateString(addETDays(new Date(), 5));
    const baseJob = {
      id: 'svc-1',
      notes: 'Gate code #4821, garage pin 9012, knock twice',
      estimated_revenue: 189,
      job_score: 92,
      score: 92,
      priority: 'high',
      is_high_value: true,
    };

    const liveOwnRow = { technician_id: 'tech-2', status: 'confirmed', scheduled_date: today };
    const liveTech = sanitizeTechDispatchJob(TECH_REQ, baseJob, liveOwnRow, ['4821', '9012']);
    expect(liveTech.notes).toBe(baseJob.notes);
    expect(liveTech).not.toHaveProperty('estimated_revenue');
    expect(liveTech).not.toHaveProperty('job_score');
    expect(liveTech).not.toHaveProperty('is_high_value');

    const completedRow = { technician_id: 'tech-2', status: 'completed', scheduled_date: today };
    const completedTech = sanitizeTechDispatchJob(TECH_REQ, baseJob, completedRow, ['4821', '9012']);
    expect(completedTech.notes).not.toContain('4821');
    expect(completedTech.notes).not.toContain('9012');
    expect(completedTech.notes).toContain('[redacted]');

    const futureRow = { technician_id: 'tech-2', status: 'confirmed', scheduled_date: nextWeek };
    const futureTech = sanitizeTechDispatchJob(TECH_REQ, baseJob, futureRow, ['4821', '9012']);
    expect(futureTech.notes).not.toContain('4821');
    expect(futureTech.notes).not.toContain('9012');

    const otherTechRow = { technician_id: 'tech-9', status: 'confirmed', scheduled_date: today };
    const otherTech = sanitizeTechDispatchJob(TECH_REQ, baseJob, otherTechRow, ['4821', '9012']);
    expect(otherTech.notes).not.toContain('4821');

    // Fail closed when access-code source lookup throws: suppress notes on non-live visits.
    const failedLookupTech = sanitizeTechDispatchJob(TECH_REQ, baseJob, completedRow, [], { failClosedNotes: true });
    expect(failedLookupTech.notes).toBe('');

    const adminOut = sanitizeTechDispatchJob(ADMIN_REQ, baseJob, completedRow, ['4821', '9012']);
    expect(adminOut).toEqual(baseJob);
  });

  test('services-dropdown: strips catalog price fields for technicians; leaves admin untouched', () => {
    const groups = [
      {
        category: 'pest_control',
        items: [
          { id: 's1', name: 'Quarterly Pest', duration: 60, priceMin: 119, priceMax: 189, base_price: 129, serviceKey: 'pest_general_quarterly' },
        ],
      },
    ];
    const techGroups = sanitizeTechServiceDropdownGroups(TECH_REQ, groups);
    expect(techGroups[0].items[0]).toEqual({
      id: 's1', name: 'Quarterly Pest', duration: 60, serviceKey: 'pest_general_quarterly',
    });
    expect(techGroups[0].items[0]).not.toHaveProperty('priceMin');
    expect(techGroups[0].items[0]).not.toHaveProperty('priceMax');
    expect(techGroups[0].items[0]).not.toHaveProperty('base_price');

    const adminGroups = sanitizeTechServiceDropdownGroups(ADMIN_REQ, groups);
    expect(adminGroups).toEqual(groups);
  });

  test('completion and staged payloads: strip permanent invoiceToken/token for technicians at every nesting level; keep for admin', () => {
    const payload = {
      success: true,
      invoiceId: 'inv-1',
      invoiceToken: 'public-bearer-tok',
      token: 'dup-tok',
      staged: {
        id: 'stg-1',
        status: 'committed',
        result: {
          success: true,
          invoiceId: 'inv-1',
          invoiceToken: 'staged-bearer-tok',
          token: 'staged-dup-tok',
        },
      },
      result: {
        invoiceId: 'inv-1',
        invoiceToken: 'nested-bearer-tok',
      },
    };
    const techPayload = sanitizeTechCompletionPayload(TECH_REQ, payload);
    expect(techPayload).not.toHaveProperty('invoiceToken');
    expect(techPayload).not.toHaveProperty('token');
    expect(techPayload.staged.result).not.toHaveProperty('invoiceToken');
    expect(techPayload.staged.result).not.toHaveProperty('token');
    expect(techPayload.result).not.toHaveProperty('invoiceToken');
    expect(techPayload.invoiceId).toBe('inv-1');

    const adminPayload = sanitizeTechCompletionPayload(ADMIN_REQ, payload);
    expect(adminPayload.invoiceToken).toBe('public-bearer-tok');
    expect(adminPayload.staged.result.invoiceToken).toBe('staged-bearer-tok');
  });

  test('schedule rows: strips non-balance money/prepay/payer fields across day/week/list; preserves admin untouched', () => {
    const today = etDateString();
    const makeRow = (overrides = {}) => ({
      id: 'svc-1',
      scheduledDate: today,
      monthlyRate: 89,
      leadScore: 80,
      estimatedPrice: 129,
      primaryLinePrice: 129,
      prepaidAmount: 45,
      prepaidMethod: 'card',
      prepaidAt: '2026-12-01T12:00:00Z',
      payerId: 'payer-1',
      poNumber: 'PO-999',
      selfPayOverride: true,
      billingLane: { mode: 'monthly_membership', monthlyRate: 89, openBalance: 84, prediction: { kind: 'invoice', amount: 84, grossAmount: 129 } },
      ...overrides,
    });

    const dayRows = [makeRow()];
    sanitizeTechScheduleRows(TECH_REQ, dayRows);
    expect(dayRows[0].checkoutPrepaidCredit).toBe(45);
    expect(dayRows[0].hasAuthoritativePrimaryPrice).toBe(true);
    for (const key of ['monthlyRate', 'leadScore', 'primaryLinePrice', 'prepaidAmount', 'prepaidMethod', 'prepaidAt', 'payerId', 'poNumber', 'selfPayOverride']) {
      expect(dayRows[0]).not.toHaveProperty(key);
    }
    expect(dayRows[0].billingLane).not.toHaveProperty('monthlyRate');
    expect(dayRows[0].billingLane.openBalance).toBe(84);

    const futureListRows = [makeRow({ scheduledDate: '2099-03-01' })];
    sanitizeTechScheduleRows(TECH_REQ, futureListRows, { stripNonTodayEstimatedPrice: true });
    expect(futureListRows[0]).not.toHaveProperty('estimatedPrice');
    expect(futureListRows[0]).not.toHaveProperty('checkoutPrepaidCredit');
    expect(futureListRows[0].billingLane.prediction).toEqual({ kind: 'invoice', amount: null, grossAmount: null });

    const adminRows = [makeRow()];
    sanitizeTechScheduleRows(ADMIN_REQ, adminRows, { stripNonTodayEstimatedPrice: true });
    expect(adminRows[0]).toEqual(makeRow());
  });

  test('single invoice payload: exposes balance_due only (no subtotal/tax/total/amount_paid/token/credits)', () => {
    const fullInvoice = {
      id: 'inv-1',
      customer_id: 'cust-1',
      scheduled_service_id: 'svc-1',
      invoice_number: 'WPC-100',
      title: 'Quarterly Pest Control',
      status: 'sent',
      subtotal: 120,
      tax: 8.4,
      tax_rate: 0.07,
      tax_amount: 8.4,
      total: 128.4,
      credit_applied: 20,
      amount_paid: 8.4,
      discount_amount: 10,
      token: 'secret-public-pay-token',
      payer_id: 'payer-1',
      line_items: [{ description: 'Pest', amount: 120 }],
      tech_card_on_file: true,
      customer: {
        first_name: 'Pat', last_name: 'Lee', phone: '9415550101', email: 'pat@example.invalid',
        address_line1: '100 Main St', city: 'Sarasota', state: 'FL', zip: '34236',
        monthly_rate: 79, stripe_customer_id: 'cus_secret',
      },
    };
    const techInv = sanitizeTechInvoicePayload(fullInvoice);
    expect(techInv.balance_due).toBe(100);
    expect(techInv.total).toBe(100);
    expect(techInv.tech_card_on_file).toBe(true);
    for (const forbidden of ['subtotal', 'tax', 'tax_rate', 'tax_amount', 'amount_paid', 'credit_applied', 'discount_amount', 'token', 'payer_id', 'line_items']) {
      expect(techInv).not.toHaveProperty(forbidden);
    }
    expect(techInv.customer).not.toHaveProperty('monthly_rate');
    expect(techInv.customer).not.toHaveProperty('stripe_customer_id');
    expect(techInv.customer.address_line1).toBe('100 Main St');
  });

  test('visit closeout and single invoice payloads return balance_due=0 for settled paid/prepaid invoices', () => {
    const unpaidWithCredit = { id: 'inv-1', status: 'sent', total: 240, credit_applied: 40, amount_paid: 0 };
    expect(sanitizeTechVisitCloseoutInvoice(TECH_REQ, unpaidWithCredit)).toEqual({
      id: 'inv-1', status: 'sent', balance_due: 200, total: 200,
    });
    expect(sanitizeTechVisitCloseoutInvoice(ADMIN_REQ, unpaidWithCredit)).toEqual({
      id: 'inv-1', status: 'sent', total: 240,
    });

    const paidAfterStripeReset = { id: 'inv-2', status: 'paid', total: 120, credit_applied: 0, amount_paid: 0 };
    expect(sanitizeTechInvoicePayload(paidAfterStripeReset)).toMatchObject({ id: 'inv-2', status: 'paid', balance_due: 0, total: 0 });
    expect(sanitizeTechVisitCloseoutInvoice(TECH_REQ, paidAfterStripeReset)).toEqual({
      id: 'inv-2', status: 'paid', balance_due: 0, total: 0,
    });
    expect(sanitizeTechVisitCloseoutInvoice(ADMIN_REQ, paidAfterStripeReset)).toEqual({
      id: 'inv-2', status: 'paid', total: 120,
    });

    const prepaidSettled = { id: 'inv-3', status: 'prepaid', total: 150, credit_applied: 0, amount_paid: 0 };
    expect(sanitizeTechInvoicePayload(prepaidSettled)).toMatchObject({ id: 'inv-3', status: 'prepaid', balance_due: 0, total: 0 });
    expect(sanitizeTechVisitCloseoutInvoice(TECH_REQ, prepaidSettled)).toEqual({
      id: 'inv-3', status: 'prepaid', balance_due: 0, total: 0,
    });
  });
});

describe('Pack 2 Stripe Terminal balance-only lines & session revocation', () => {
  const mockRevokedRows = new Set();
  beforeEach(() => {
    mockRevokedRows.clear();
  });

  test('isStaffSessionRevoked enforces originating sessionJti on terminal tokens while honoring pre-deploy tokens', async () => {
    const { isStaffSessionRevoked } = require('../services/staff-token-revocation');
    const fakeConn = (table) => {
      expect(table).toBe('staff_revoked_tokens');
      return {
        where: ({ jti }) => ({
          first: async () => (mockRevokedRows.has(jti) ? { jti } : null),
        }),
      };
    };
    const activeJti = 'sess_jti_active_12345678';
    const revokedJti = 'sess_jti_revoked_12345678';
    mockRevokedRows.add(revokedJti);

    await expect(isStaffSessionRevoked({ scope: 'terminal', sessionJti: revokedJti }, fakeConn)).resolves.toBe(true);
    await expect(isStaffSessionRevoked({ scope: 'terminal', sessionJti: activeJti }, fakeConn)).resolves.toBe(false);
    await expect(isStaffSessionRevoked({ scope: 'terminal', sessionJti: 'bad' }, fakeConn)).resolves.toBe(true);
    await expect(isStaffSessionRevoked({ scope: 'terminal' }, fakeConn)).resolves.toBe(false);
    // Access tokens carrying a revoked device-session `sid` are also revoked after refresh + logout.
    await expect(isStaffSessionRevoked({ type: 'access', jti: activeJti, sid: revokedJti }, fakeConn)).resolves.toBe(true);
    await expect(isStaffSessionRevoked({ type: 'access', jti: activeJti, sid: activeJti }, fakeConn)).resolves.toBe(false);
  });

  test('revokeStaffToken merges GREATEST(expires_at, EXCLUDED.expires_at) so refresh revocation extends short access expiry', async () => {
    const { revokeStaffToken } = require('../services/staff-token-revocation');
    const mergeCalls = [];
    const fakeConn = (table) => {
      expect(table).toBe('staff_revoked_tokens');
      return {
        insert: () => ({
          onConflict: (col) => {
            expect(col).toBe('jti');
            return {
              merge: async (spec) => { mergeCalls.push(spec); },
            };
          },
        }),
        where: () => ({ del: async () => 0 }),
      };
    };
    fakeConn.fn = { now: () => 'NOW()' };
    fakeConn.raw = (sql) => sql;
    await revokeStaffToken({
      jti: 'sess_sid_extend_123456789',
      technicianId: 'tech-2',
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    }, fakeConn);
    expect(mergeCalls).toEqual([
      { expires_at: 'GREATEST(staff_revoked_tokens.expires_at, EXCLUDED.expires_at)' },
    ]);
  });

  test('terminalInvoiceLines with balanceOnly omits unit line prices and itemized adjustments while keeping admin unchanged', () => {
    jest.isolateModules(() => {
      jest.doMock('../models/db', () => jest.fn());
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      jest.doMock('../config', () => ({ jwt: { secret: 'staff-jwt-secret' } }));
      jest.doMock('../config/stripe-config', () => ({ secretKey: 'sk_test_placeholder' }));
      jest.doMock('../services/audit-log', () => ({
        auditTerminalHandoffMint: jest.fn(), auditTerminalHandoffRateLimited: jest.fn(), auditTerminalHandoffValidate: jest.fn(), ipFromReq: jest.fn(), uaFromReq: jest.fn(),
      }));
      const { _test } = require('../routes/stripe-terminal');
      const invoice = {
        id: 'inv-1',
        invoice_number: 'WPC-500',
        line_items: [{ description: 'Quarterly Pest Control', quantity: 1, unit_price: 150, amount: 150 }],
        subtotal: 150,
        discount_amount: 20,
        credit_applied: 10,
        total: 130,
      };
      const techLines = _test.terminalInvoiceLines(invoice, null, 12000, { balanceOnly: true });
      expect(techLines).toEqual({
        invoice_number: 'WPC-500',
        items: [{ description: 'Quarterly Pest Control', amount_cents: null }],
        adjustments: [],
      });
      const adminLines = _test.terminalInvoiceLines(invoice, null, 12000);
      expect(adminLines.items[0].amount_cents).toBe(15000);
      expect(adminLines.adjustments.length).toBeGreaterThan(0);
    });
  });

  test('services-dropdown route strips prices for technicians and keeps prices for admins', async () => {
    await new Promise((resolve, reject) => {
      jest.isolateModules(() => {
        (async () => {
          jest.dontMock('../config');
          jest.doMock('../models/db', () => jest.fn(() => ({
            where: () => ({
              orderBy: async () => ([
                { id: 's1', name: 'Quarterly Pest', category: 'pest_control', default_duration_minutes: 60, price_range_min: 119, price_range_max: 189, base_price: 129, service_key: 'pest_general_quarterly' },
              ]),
            }),
          })));
          jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
          const scheduleRouter = require('../routes/admin-schedule');
          const layer = scheduleRouter.stack.find((l) => l.route?.path === '/services-dropdown' && l.route.methods?.get);
          const handler = layer.route.stack.at(-1).handle;

          const call = async (techRole) => {
            let body = null;
            await handler({ techRole, technicianId: 'staff-1', query: {} }, { json: (b) => { body = b; } }, (err) => { if (err) throw err; });
            return body;
          };
          const techOut = await call('technician');
          expect(techOut.groups[0].items[0]).not.toHaveProperty('priceMin');
          expect(techOut.groups[0].items[0]).not.toHaveProperty('priceMax');
          expect(techOut.groups[0].items[0]).not.toHaveProperty('base_price');
          expect(techOut.groups[0].items[0].name).toBe('Quarterly Pest');

          const adminOut = await call('admin');
          expect(adminOut.groups[0].items[0]).toMatchObject({ priceMin: 119, priceMax: 189, base_price: 129 });
        })().then(resolve, reject);
      });
    });
  });

  test('validate-handoff rejects a revoked staff_session_jti with 401 staff_session_revoked', async () => {
    await new Promise((resolve, reject) => {
      jest.isolateModules(() => {
        (async () => {
          const jwt = require('jsonwebtoken');
          const handoffSecret = 'test-handoff-secret-at-least-32-chars-long';
          process.env.TERMINAL_HANDOFF_SECRET = handoffSecret;
          const revokedSessionJti = 'sess_jti_revoked_987654321';
          const jti = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
          const handoffRow = {
            jti,
            invoice_id: 'inv-1',
            amount_cents: 12000,
            tech_user_id: 'tech-2',
            staff_mfa: false,
            used_at: new Date(),
          };
          const mockDb = jest.fn((table) => {
            if (table === 'terminal_handoff_tokens') {
              return {
                where: () => ({
                  whereNull: () => ({
                    where: () => ({
                      update: () => ({ returning: async () => [handoffRow] }),
                    }),
                  }),
                }),
              };
            }
            if (table === 'invoices') {
              return { where: () => ({ first: async () => ({ id: 'inv-1', status: 'sent', total: 120, credit_applied: 0, amount_paid: 0 }) }) };
            }
            if (table === 'technicians') {
              return { where: () => ({ first: async () => ({ id: 'tech-2', role: 'technician', name: 'Tech Two', active: true, auth_token_version: 1, must_change_password: false }) }) };
            }
            if (table === 'staff_revoked_tokens') {
              return { where: ({ jti: qJti }) => ({ first: async () => (qJti === revokedSessionJti ? { jti: qJti } : null) }) };
            }
            return { where: () => ({ first: async () => null }) };
          });
          mockDb.fn = { now: () => new Date() };
          jest.doMock('../models/db', () => mockDb);
          jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
          jest.doMock('../config', () => ({ jwt: { secret: 'staff-jwt-secret' } }));
          jest.doMock('../config/stripe-config', () => ({ secretKey: 'sk_test_placeholder' }));
          jest.doMock('../services/audit-log', () => ({
            auditTerminalHandoffMint: jest.fn(), auditTerminalHandoffRateLimited: jest.fn(), auditTerminalHandoffValidate: jest.fn(), ipFromReq: jest.fn(() => '127.0.0.1'), uaFromReq: jest.fn(() => 'jest'),
          }));

          const terminalRouter = require('../routes/stripe-terminal');
          const layer = terminalRouter.stack.find((l) => l.route?.path === '/validate-handoff' && l.route.methods?.post);
          const handler = layer.route.stack.at(-1).handle;
          const token = jwt.sign(
            {
              invoice_id: 'inv-1',
              amount_cents: 12000,
              tech_user_id: 'tech-2',
              staff_token_version: 1,
              staff_mfa: false,
              staff_session_jti: revokedSessionJti,
              jti,
            },
            handoffSecret,
            { algorithm: 'HS256', issuer: 'waves-portal', audience: 'waves-pay-ios', expiresIn: 60 },
          );
          let statusCode = 200;
          let jsonBody = null;
          await handler(
            { body: { token }, headers: {} },
            { status(code) { statusCode = code; return this; }, json(b) { jsonBody = b; return this; } },
          );
          expect(statusCode).toBe(401);
          expect(jsonBody).toMatchObject({ code: 'staff_session_revoked' });
        })().then(resolve, reject);
      });
    });
  });
});
