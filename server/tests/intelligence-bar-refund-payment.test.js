/**
 * IB refund_payment (owner ruling 2026-12-24): the customer page's Refund handler run in process behind a card, owner login
 * only, dark behind GATE_IB_REFUND_PAYMENT. The real handler runs here (admin-customers.js refundPaymentFromBar); only
 * StripeService.refund, the audit writer and the database are stand-ins. Nothing reaches Stripe. Synthetic names only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockRefund = jest.fn();
jest.mock('../services/stripe', () => ({ refund: (...a) => mockRefund(...a) }));
const mockAudit = jest.fn();
jest.mock('../services/audit-log', () => ({ recordAuditEvent: (...a) => mockAudit(...a) }));

const db = require('../models/db');
const { executeRefundTool, cardLines } = require('../services/intelligence-bar/refund-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const CUST = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const PAY = '00000000-0000-4000-8000-0000000000b1';
const PAY2 = '00000000-0000-4000-8000-0000000000b2';
const OWNER = { isAdmin: true, fullAccess: true, technicianId: 'staff-1' };

let state;
const payment = (over = {}) => ({
  id: PAY, customer_id: CUST, processor: 'stripe', stripe_payment_intent_id: 'pi_test', status: 'paid', amount: '100.00', refund_amount: null,
  refund_status: null, surcharge_amount_cents: 0, refunded_surcharge_cents: 0, payment_date: '2099-01-02', card_last_four: '4242',
  payer_id: null, statement_id: null, metadata: { invoice_id: 'inv-1' }, ...over,
});

// Plain-object wheres filter the seeded rows; whereRaw is the "paid partly by hand" read, answered by state.handPart.
function fakeDb(table) {
  const q = { wheres: [], raw: false, single: false };
  const rows = () => {
    if (q.raw) return state.handPart ? { id: 'hand' } : undefined;
    const found = (state[table] || []).filter((row) => q.wheres.every((w) => Object.entries(w).every(([k, v]) => String(row[k]) === String(v))));
    return q.single ? found[0] : found;
  };
  const b = {
    where: (arg) => { q.wheres.push(arg); return b; }, whereRaw: () => { q.raw = true; return b; },
    first: () => { q.single = true; return b; }, orderBy: () => b,
    then: (res, rej) => Promise.resolve().then(rows).then(res, rej), catch: (rej) => Promise.resolve().then(rows).catch(rej),
  };
  return b;
}

const preview = (input = {}, context = OWNER) => executeRefundTool('refund_payment', { customer_id: CUST, full_refund: true, ...input }, context);
const confirm = (card, input = {}, context = OWNER) => executeRefundTool('refund_payment',
  { customer_id: CUST, full_refund: true, ...input, confirmed: true, _verified_refund_version: card._version }, context);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_REFUND_PAYMENT = 'true';
  db.mockImplementation(fakeDb);
  state = { payments: [payment()], customers: [{ id: CUST, first_name: 'Robin', last_name: 'Sample' }], handPart: false };
  mockRefund.mockResolvedValue({ id: PAY, status: 'refunded', refund_issued_amount: 100 });
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_REFUND_PAYMENT; });

describe('who may refund, and always on a card', () => {
  test('owner login only, and only while its gate is on', async () => {
    const action = registry.actions.get('refund_payment');
    expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(true);
    expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(false);
    expect(registry.allowed(action, { role: 'technician', context: 'tech' })).toBe(false);
    const card = await preview();
    for (const context of [{}, { isAdmin: true }, { isAdmin: true, fullAccess: false }]) {
      expect(await preview({}, context)).toMatchObject({ code: 'permission_denied' });
      expect(await confirm(card, {}, context)).toMatchObject({ code: 'permission_denied' });
    }
    process.env.GATE_IB_REFUND_PAYMENT = 'false';
    expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(false);
    expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
    expect(mockRefund).not.toHaveBeenCalled();
  });

  test('never runs without a card, even in owner-direct mode', async () => {
    expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('refund_payment')).toBe(true);
    const card = await preview();
    expect(OwnerDirect.executesWithoutCard('refund_payment', { customer_id: CUST, full_refund: true }, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
    expect(await executeRefundTool('refund_payment', { customer_id: CUST, full_refund: true, confirmed: true }, OWNER)).toMatchObject({ code: 'approval_required' });
    expect(mockRefund).not.toHaveBeenCalled();
  });
});

describe('the card', () => {
  test('names the customer, the money, the payment, the email and that it is final; nothing moves', async () => {
    const card = await preview();
    expect(card).toMatchObject({ preview: true, customer_name: 'Robin Sample', refund_total: '$100.00', is_full: true });
    const text = cardLines(card).map((l) => l.text).join('\n');
    expect(text).toMatch(/Refund \$100\.00 to Robin Sample/);
    expect(text).toMatch(/card ending 4242/);
    expect(text).toMatch(/cannot be undone/);
    const contract = buildContract({ toolName: 'refund_payment', params: { customer_id: CUST }, preview: card });
    expect(contract).toMatchObject({ notifies_customer: true, irreversible: true });
    expect(contract.effects).toEqual(expect.arrayContaining([
      { kind: 'billing', label: 'Refund $100.00 to Robin Sample' },
      { kind: 'comms', label: 'The customer is emailed a refund notice if they have an email on file' },
    ]));
    expect(mockRefund).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  test('a partial refund shows the total with its share of the surcharge, and what stays collected', async () => {
    state.payments = [payment({ amount: '102.90', surcharge_amount_cents: 290 })];
    const card = await preview({ full_refund: undefined, amount: 50 });
    expect(card).toMatchObject({ refund_total: '$51.45', surcharge_included: '$1.45', left_after: '$51.45', is_full: false });
    expect(await preview()).toMatchObject({ refund_total: '$102.90', is_full: true });
    // After that partial, "full" is exactly what is left.
    state.payments = [payment({ amount: '102.90', surcharge_amount_cents: 290, refund_amount: '51.45', refunded_surcharge_cents: 145 })];
    expect(await preview()).toMatchObject({ refund_total: '$51.45', left_after: '$0.00', is_full: true });
  });

  test('several refundable payments: a list to choose from, never a guess', async () => {
    state.payments = [payment(), payment({ id: PAY2, amount: '40.00' })];
    const answer = await preview();
    expect(answer).toMatchObject({ code: 'payment_choice_required' });
    expect(answer.payments.map((p) => p.payment_id)).toEqual([PAY, PAY2]);
    expect(await preview({ payment_id: PAY2 })).toMatchObject({ payment_id: PAY2, refund_total: '$40.00' });
  });

  test.each([
    ['neither full nor an amount', {}, { full_refund: undefined }, 'amount_required'],
    ['both', {}, { amount: 5 }, 'amount_required'],
    ['more than is left', {}, { full_refund: undefined, amount: 100.01 }, 'invalid_amount'],
    ['another customer’s payment', { customer_id: OTHER }, { payment_id: PAY }, 'payment_not_found'],
    ['cash or check', { processor: null, stripe_payment_intent_id: null }, { payment_id: PAY }, 'not_stripe'],
    ['a combined charge', { metadata: { combined_payment: true } }, { payment_id: PAY }, 'combined_payment'],
    ['a payer’s payment', { payer_id: 7 }, {}, 'payer_payment'],
    ['an unfinished refund', { metadata: JSON.stringify({ pending_refund_key: 'k' }) }, {}, 'refund_unresolved'],
    ['already refunded', { status: 'refunded', refund_amount: '100.00' }, { payment_id: PAY }, 'nothing_refundable'],
    ['not collected yet', { status: 'processing' }, { payment_id: PAY }, 'nothing_refundable'],
  ])('refuses %s', async (_name, row, input, code) => {
    state.payments = [payment(row)];
    expect(await preview(input)).toMatchObject({ code });
  });

  test('refuses an invoice also paid partly by hand', async () => {
    state.handPart = true;
    expect(await preview()).toMatchObject({ code: 'part_payment' });
  });
});

describe('confirm', () => {
  test('runs the page’s own refund once, for the entered amount, with the owner on the audit row', async () => {
    state.payments = [payment({ amount: '102.90', surcharge_amount_cents: 290 })];
    mockRefund.mockResolvedValue({ id: PAY, status: 'paid', refund_issued_amount: 51.45 });
    const input = { full_refund: undefined, amount: 50 };
    expect(await confirm(await preview(input), input)).toMatchObject({ success: true, refunded: '$51.45' });
    expect(mockRefund.mock.calls).toEqual([[PAY, expect.objectContaining({ amount: 50, reason: 'requested_by_customer' })]]);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'customer.payment.refund', actor_id: 'staff-1', resource_id: CUST, critical: true }));
  });

  test('refuses when the payment changed after the card', async () => {
    const card = await preview();
    state.payments = [payment({ refund_amount: '40.00' })];
    expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
    // A second payment appearing makes the target ambiguous: nothing runs.
    state.payments = [payment(), payment({ id: PAY2 })];
    expect(await confirm(card)).toMatchObject({ code: 'payment_choice_required', preview_changed: true });
    expect(mockRefund).not.toHaveBeenCalled();
  });

  test('a failure Stripe settled reads as not refunded; any doubt reads as unknown, never as failed', async () => {
    const card = await preview();
    mockRefund.mockRejectedValue(new Error('Refund processing failed'));
    expect(await confirm(card)).toMatchObject({ failed: true, code: 'refund_failed' });

    // The attempt marker is still on the payment: Stripe may have the refund.
    mockRefund.mockImplementation(async () => { state.payments = [payment({ metadata: { pending_refund_key: 'k' } })]; throw new Error('timeout'); });
    expect(await confirm(card)).toMatchObject({ outcome_unknown: true });

    // The refunded total moved (the webhook got there first).
    state.payments = [payment()];
    mockRefund.mockImplementation(async () => { state.payments = [payment({ refund_amount: '100.00', status: 'refunded' })]; throw new Error('timeout'); });
    expect(await confirm(card)).toMatchObject({ outcome_unknown: true });
  });
});
