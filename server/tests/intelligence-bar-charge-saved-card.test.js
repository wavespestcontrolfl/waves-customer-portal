/**
 * IB charge_saved_card (owner ruling 2026-12-24): the Invoices Card on file quote and charge run in process behind a card,
 * owner login only, dark behind GATE_IB_CHARGE_SAVED_CARD. The real charge handler runs here (admin-invoices.js
 * chargeSavedCardFromBar); StripeService, the hold reader and the database are stand-ins. Nothing reaches Stripe.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockQuote = jest.fn();
const mockCharge = jest.fn();
jest.mock('../services/stripe', () => ({
  quoteInvoiceSavedCardCharge: (...a) => mockQuote(...a), chargeInvoiceWithSavedCard: (...a) => mockCharge(...a),
}));
const mockHolds = jest.fn();
jest.mock('../services/collections/collection-hold-admin', () => ({ listCollectionHolds: (...a) => mockHolds(...a) }));

const db = require('../models/db');
const { executeChargeCardTool } = require('../services/intelligence-bar/charge-card-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const INV = '00000000-0000-4000-8000-0000000000a1';
const CUST = '00000000-0000-4000-8000-0000000000c1';
const CARD = '00000000-0000-4000-8000-0000000000d1';
const BANK = '00000000-0000-4000-8000-0000000000d2';
const OWNER = { isAdmin: true, fullAccess: true, technicianId: 'staff-1' };
const visa = { id: CARD, customer_id: CUST, method_type: 'card', card_brand: 'Visa', last_four: '4242', stripe_payment_method_id: 'pm_1' };
const bank = { id: BANK, customer_id: CUST, method_type: 'us_bank_account', bank_name: 'Test Bank', last_four: '6789', stripe_payment_method_id: 'pm_2' };
const quoted = (over = {}) => ({ base: 100, surcharge: 2.9, total: 102.9, projectedCreditApplied: 0, coveredByCredit: false, ...over });

let state;
function fakeDb(table) {
  const q = { wheres: [], single: false };
  const rows = () => {
    const found = (state[table] || []).filter((row) => q.wheres.every((w) => Object.entries(w).every(([k, v]) => String(row[k]) === String(v))));
    return q.single ? found[0] : found;
  };
  const b = {
    where: (arg) => { q.wheres.push(arg); return b; }, orderBy: () => b, first: () => { q.single = true; return b; },
    then: (res, rej) => Promise.resolve().then(rows).then(res, rej), catch: (rej) => Promise.resolve().then(rows).catch(rej),
  };
  return b;
}
const preview = (input = {}, context = OWNER) => executeChargeCardTool('charge_saved_card', { invoice_id: INV, ...input }, context);
const confirm = (card, input = {}, context = OWNER) => preview({ ...input, confirmed: true, _verified_charge_version: card._version }, context);
const cardText = (card) => buildContract({ toolName: 'charge_saved_card', params: { invoice_id: INV }, preview: card }).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_CHARGE_SAVED_CARD = 'true';
  db.mockImplementation(fakeDb);
  state = {
    invoices: [{ id: INV, invoice_number: 'WPC-2099-0001', customer_id: CUST, status: 'sent', total: '100.00', credit_applied: '0.00', amount_paid: '0.00' }],
    payment_methods: [visa], customers: [{ id: CUST, first_name: 'Robin', last_name: 'Sample' }], payment_plans: [],
  };
  mockHolds.mockResolvedValue([]);
  mockQuote.mockResolvedValue(quoted());
  mockCharge.mockResolvedValue({ status: 'paid', amount: 102.9, paymentIntentId: 'pi_1' });
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_CHARGE_SAVED_CARD; });

describe('who may charge, and always on a card', () => {
  test('owner login only, and only while its gate is on', async () => {
    const action = registry.actions.get('charge_saved_card');
    expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(true);
    expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(false);
    expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
    const card = await preview();
    for (const context of [{}, { isAdmin: true }, { isAdmin: true, fullAccess: false }]) {
      expect(await confirm(card, {}, context)).toMatchObject({ code: 'permission_denied' });
    }
    process.env.GATE_IB_CHARGE_SAVED_CARD = 'false';
    expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(false);
    expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
    expect(mockCharge).not.toHaveBeenCalled();
  });

  test('never runs without a card, even in owner-direct mode', async () => {
    expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('charge_saved_card')).toBe(true);
    const card = await preview();
    expect(OwnerDirect.executesWithoutCard('charge_saved_card', { invoice_id: INV }, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
    expect(await preview({ confirmed: true })).toMatchObject({ code: 'approval_required' });
    expect(mockCharge).not.toHaveBeenCalled();
  });
});

describe('the card', () => {
  test('shows the exact total, the method, the invoice, the surcharge and the receipt; nothing is charged', async () => {
    const card = await preview();
    expect(card).toMatchObject({ preview: true, charge_total: '$102.90', method: 'Visa ending 4242' });
    const text = cardText(card);
    expect(text).toMatch(/Charge \$102\.90 to Visa ending 4242/);
    expect(text).toMatch(/Invoice WPC-2099-0001 for Robin Sample/);
    expect(text).toMatch(/Includes a \$2\.90 card surcharge/);
    expect(text).toMatch(/gets a receipt/);
    expect(text).not.toMatch(/on hold|payment plan|account credit/);
    expect(buildContract({ toolName: 'charge_saved_card', params: {}, preview: card })).toMatchObject({ notifies_customer: true, irreversible: true });
    expect(mockCharge).not.toHaveBeenCalled();
  });

  test('says when the customer disputed a bill, a plan ends, credit is used, or a bank account is charged', async () => {
    mockHolds.mockResolvedValue([{ id: 'h1', stops_charges: true }]);
    state.payment_plans = [{ id: 'plan-1', invoice_id: INV, status: 'active' }];
    state.payment_methods = [bank];
    mockQuote.mockResolvedValue(quoted({ base: 75, surcharge: 0, total: 75, projectedCreditApplied: 25 }));
    const text = cardText(await preview());
    expect(text).toMatch(/Charge \$75\.00 to Test Bank ending 6789/);
    expect(text).toMatch(/customer disputed a bill/);
    expect(text).toMatch(/ends the payment plan/);
    expect(text).toMatch(/Uses \$25\.00 of account credit first/);
    expect(text).toMatch(/takes days to clear/);
  });

  test('credit covering the whole invoice says no card is charged and promises no receipt', async () => {
    mockQuote.mockResolvedValue(quoted({ base: 0, surcharge: 0, total: 0, projectedCreditApplied: 100, coveredByCredit: true }));
    const card = await preview();
    expect(buildContract({ toolName: 'charge_saved_card', params: {}, preview: card }).notifies_customer).toBe(false);
    expect(cardText(card)).toMatch(/with account credit\. Visa ending 4242 is not charged/);
    expect(cardText(card)).not.toMatch(/receipt/);
  });

  test('an unreadable billing hold gives no card, as the sheet stays shut', async () => {
    mockHolds.mockRejectedValue(new Error('db down'));
    expect(await preview()).toEqual({ error: 'Could not prepare the charge' });
  });

  test('several saved methods: a list to choose from, never a guess', async () => {
    state.payment_methods = [visa, bank];
    const answer = await preview();
    expect(answer).toMatchObject({ code: 'method_choice_required' });
    expect(answer.methods.map((m) => m.method)).toEqual(['Visa ending 4242', 'Test Bank ending 6789']);
    expect(await preview({ payment_method_id: BANK })).toMatchObject({ method: 'Test Bank ending 6789' });
  });

  test('refuses a bad target, another customer’s method, no method, an uncollectible invoice and a missing price', async () => {
    expect(await preview({ invoice_id: 'WPC-2099-0001' })).toMatchObject({ code: 'invalid_target' });
    expect(await preview({ payment_method_id: BANK })).toMatchObject({ code: 'method_not_found' });
    mockQuote.mockRejectedValueOnce(new Error('Invoice already paid'));
    expect(await preview()).toMatchObject({ code: 'not_chargeable', error: expect.stringMatching(/already paid/) });
    mockQuote.mockRejectedValueOnce(new Error('select * from "invoices" - connection lost'));
    expect((await preview()).error).not.toMatch(/select/);
    mockQuote.mockResolvedValueOnce(quoted({ total: null }));
    expect(await preview()).toMatchObject({ code: 'not_priced' });
    state.payment_methods = [];
    expect(await preview()).toMatchObject({ code: 'no_saved_method' });
  });
});

describe('confirm', () => {
  test('runs the page’s own charge once, bound to the quoted total, with the owner on the hold trail', async () => {
    expect(await confirm(await preview())).toMatchObject({ success: true, status: 'paid', note: expect.stringMatching(/\$102\.90 was charged to Visa ending 4242/) });
    expect(mockCharge.mock.calls).toEqual([[INV, CARD, {
      expectedTotal: 102.9, operatorOverride: true, overrideTrail: expect.objectContaining({ actorId: 'staff-1', invoiceId: INV }),
      assertBeforeMoneyMoves: expect.any(Function),
    }]]);
  });

  // The charge calls this guard inside its own transaction, right before money moves (services/stripe.js).
  test.each([
    ['a dispute hold was added', [{ id: 'h1' }], undefined, false],
    ['a payment plan started', [], { id: 'p1' }, false],
    ['nothing changed', [], undefined, true],
  ])('%s after the final re-check: the charge goes ahead only if the card showed it', async (_name, holds, plan, charged) => {
    const query = (table) => {
      const b = { where: () => b, whereNull: () => b, whereRaw: () => b, select: async () => holds, first: async () => (table === 'payment_plans' ? plan : undefined) };
      return b;
    };
    mockCharge.mockImplementationOnce(async (_id, _method, opts) => {
      await opts.assertBeforeMoneyMoves(query);
      return { status: 'paid', amount: 102.9 };
    });
    const result = await confirm(await preview());
    expect(Boolean(result.success)).toBe(charged);
    if (!charged) expect(result).toMatchObject({ failed: true, error: expect.stringMatching(/Nothing was charged: A billing dispute or payment plan/) });
  });

  test('a hold the card did show does not stop the charge', async () => {
    mockHolds.mockResolvedValue([{ id: 'h1', stops_charges: true }]);
    mockCharge.mockImplementationOnce(async (_id, _method, opts) => {
      const b = { where: () => b, whereNull: () => b, whereRaw: () => b, select: async () => [{ id: 'h1' }], first: async () => undefined };
      await opts.assertBeforeMoneyMoves(() => b);
      return { status: 'paid', amount: 102.9 };
    });
    expect(await confirm(await preview())).toMatchObject({ success: true });
  });

  test('says processing for a bank account and no charge when credit covered it', async () => {
    mockCharge.mockResolvedValueOnce({ status: 'processing', amount: 100 });
    expect((await confirm(await preview())).note).toMatch(/processing until it clears/);
    mockCharge.mockResolvedValueOnce({ covered_by_credit: true, status: 'prepaid' });
    expect((await confirm(await preview())).note).toMatch(/No card was charged/);
  });

  test.each([
    ['the total', () => mockQuote.mockResolvedValue(quoted({ total: 110 }))],
    ['the invoice', () => { state.invoices[0].status = 'overdue'; }],
    ['a new billing dispute', () => mockHolds.mockResolvedValue([{ id: 'h1', stops_charges: true }])],
    ['the only saved method', () => { state.payment_methods = [bank]; }],
  ])('refuses when %s changed after the card', async (_name, change) => {
    const card = await preview();
    change();
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
    expect(mockCharge).not.toHaveBeenCalled();
  });

  test('a decline reads as not charged', async () => {
    mockCharge.mockRejectedValue(new Error('Your card was declined.'));
    expect(await confirm(await preview())).toMatchObject({ failed: true, error: expect.stringMatching(/Nothing was charged: Your card was declined/) });
  });

  test.each(['STRIPE_CHARGED_DB_FAILED', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGE_IN_PROGRESS'])('%s reads as unknown, never as failed', async (code) => {
    mockCharge.mockRejectedValue(Object.assign(new Error('x'), { code }));
    const result = await confirm(await preview());
    expect(result).toMatchObject({ outcome_unknown: true, code });
    expect(result.failed).toBeUndefined();
  });

  test('an error after the invoice already moved reads as unknown', async () => {
    mockCharge.mockImplementation(async () => { state.invoices[0].status = 'paid'; throw new Error('late failure'); });
    expect(await confirm(await preview())).toMatchObject({ outcome_unknown: true });
  });
});
