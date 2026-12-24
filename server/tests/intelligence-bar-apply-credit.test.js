/**
 * IB apply_account_credit (owner ruling 2026-12-24): the Invoices Apply account credit handler run in process behind a card,
 * owner login only, dark behind GATE_IB_APPLY_CREDIT. The handler is mocked here;
 * intelligence-bar-apply-credit-postgres.test.js runs the real one. Synthetic names only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockApply = jest.fn();
jest.mock('../routes/admin-invoices', () => ({ applyCreditFromBar: (...a) => mockApply(...a) }));
const mockBalance = jest.fn();
jest.mock('../services/customer-credit', () => ({ getBalance: (...a) => mockBalance(...a) }));
const mockCloseout = jest.fn();
jest.mock('../services/invoice-issued-closeout', () => ({ issuedCloseoutTarget: (...a) => mockCloseout(...a) }));

const mockSelfPay = jest.fn();
jest.mock('../services/open-balance', () => ({ ...jest.requireActual('../services/open-balance'), rowIsSelfPayDue: (...a) => mockSelfPay(...a) }));
const mockTerm = jest.fn();
jest.mock('../services/invoice-prepay', () => ({ ...jest.requireActual('../services/invoice-prepay'), resolveInvoiceTermId: (...a) => mockTerm(...a) }));

const db = require('../models/db');
const { executeApplyCreditTool } = require('../services/intelligence-bar/apply-credit-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const INV = '00000000-0000-4000-8000-0000000000a1';
const CUST = '00000000-0000-4000-8000-0000000000c1';
const OWNER = { isAdmin: true, fullAccess: true, technicianId: 'staff-1' };
const visit = { visitId: 'v1', serviceType: 'Pest Control', date: '2099-01-02', status: 'confirmed', updatedAt: '2099-01-01T00:00:00Z', resuming: false };

let state;
function fakeDb(table) {
  const q = { wheres: [], single: false };
  const rows = () => {
    const found = (state[table] || []).filter((row) => q.wheres.every((w) => Object.entries(w).every(([k, v]) => String(row[k]) === String(v))));
    return q.single ? found[0] : found;
  };
  const b = {
    where: (arg) => { q.wheres.push(arg); return b; }, first: () => { q.single = true; return b; },
    then: (res, rej) => Promise.resolve().then(rows).then(res, rej), catch: (rej) => Promise.resolve().then(rows).catch(rej),
  };
  return b;
}
const preview = (input = {}, context = OWNER) => executeApplyCreditTool('apply_account_credit', { invoice_id: INV, ...input }, context);
const confirm = (card, context = OWNER) => preview({ confirmed: true, _verified_apply_credit_version: card._version }, context);
const contractOf = (card) => buildContract({ toolName: 'apply_account_credit', params: { invoice_id: INV }, preview: card });
const cardText = (card) => contractOf(card).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_APPLY_CREDIT = 'true';
  db.mockImplementation(fakeDb);
  state = {
    invoices: [{ id: INV, invoice_number: 'WPC-2099-0001', customer_id: CUST, status: 'sent', total: '120.00', credit_applied: '0.00', amount_paid: '20.00', scheduled_service_id: 'v1' }],
    customers: [{ id: CUST, first_name: 'Robin', last_name: 'Sample' }], scheduled_services: [{ id: 'v1', status: 'completed' }],
    payment_plans: [], technicians: [{ id: 'staff-1', name: 'Pat Owner', email: 'pat@example.com' }],
  };
  mockBalance.mockResolvedValue(150);
  mockSelfPay.mockResolvedValue(true);
  mockTerm.mockResolvedValue(null);
  mockCloseout.mockResolvedValue(null);
  mockApply.mockResolvedValue({ status: 200, json: { ok: true, applied: 100, balance: 50 } });
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_APPLY_CREDIT; });

test('owner login only, only while its gate is on, and never without a card', async () => {
  const action = registry.actions.get('apply_account_credit');
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(true);
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('apply_account_credit')).toBe(true);
  const card = await preview();
  expect(OwnerDirect.executesWithoutCard('apply_account_credit', { invoice_id: INV }, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
  expect(await preview({ confirmed: true })).toMatchObject({ code: 'approval_required' });
  expect(await confirm(card, { isAdmin: true, fullAccess: false })).toMatchObject({ code: 'permission_denied' });
  process.env.GATE_IB_APPLY_CREDIT = 'false';
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(false);
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(mockApply).not.toHaveBeenCalled();
});

test('the card shows the credit used (net of a part payment) and left, and no receipt; nothing is written', async () => {
  const card = await preview();
  const text = cardText(card);
  expect(text).toMatch(/Use \$100\.00 of Robin Sample’s account credit on invoice WPC-2099-0001/);
  expect(text).toMatch(/\$50\.00 of credit is left/);
  expect(text).toMatch(/No receipt is sent/);
  expect(text).not.toMatch(/completes the linked visit|payment plan|review request|payment page/);
  expect(mockApply).not.toHaveBeenCalled();
});

test('the card says when it also closes a visit, ends a plan, closes a pay page or may lead to a review request', async () => {
  mockCloseout.mockResolvedValue(visit);
  state.payment_plans = [{ id: 'p1', invoice_id: INV, status: 'active' }];
  Object.assign(state.invoices[0], { stripe_payment_intent_id: 'pi_1', service_record_id: 'r1' });
  const text = cardText(await preview());
  expect(text).toMatch(/completes the linked visit \(Pest Control on 2099-01-02\)/);
  expect(text).toMatch(/ends the payment plan/);
  expect(text).toMatch(/open payment page session is closed/);
  expect(text).toMatch(/may get a review request/);
});

test.each([
  ['not enough credit', () => mockBalance.mockResolvedValue(99.99), 'insufficient_credit'],
  ['a payer’s invoice', () => { state.invoices[0].payer_id = 7; }, 'payer_billed'],
  ['an invoice a payer now owes', () => mockSelfPay.mockResolvedValue(false), 'payer_billed'],
  ['an annual-plan invoice', () => mockTerm.mockResolvedValue('term-1'), 'annual_plan_invoice'],
  ['a paid invoice', () => { state.invoices[0].status = 'paid'; }, 'not_collectible'],
  ['nothing due', () => { state.invoices[0].credit_applied = '100.00'; }, 'nothing_due'],
  ['a cancelled visit', () => { state.scheduled_services[0].status = 'cancelled'; }, 'visit_never_ran'],
  ['a missing invoice', () => { state.invoices = []; }, 'invoice_not_found'],
])('refuses %s', async (_name, change, code) => {
  change();
  expect(await preview()).toMatchObject({ code });
});

test('no card when the annual plan cannot be checked', async () => {
  mockTerm.mockRejectedValue(new Error('db'));
  expect((await preview()).preview).toBeUndefined();
});

test('exactly enough credit is enough', async () => {
  mockBalance.mockResolvedValue(100);
  expect(await preview()).toMatchObject({ preview: true, credit_left: '$0.00' });
});

test('confirm runs the page’s handler once with the approved amount and visit, as the owner', async () => {
  mockCloseout.mockResolvedValue(visit);
  expect(await confirm(await preview())).toMatchObject({ success: true, credit_left: '$50.00' });
  expect(mockApply.mock.calls).toEqual([[{
    invoiceId: INV, actor: { technicianId: 'staff-1', name: 'Pat Owner', email: 'pat@example.com' },
    approvedCredit: { dueCents: 10000, balanceCents: 15000, paymentPlanId: null, facts: { mayAskReview: false, paySession: null }, closeout: expect.objectContaining({ visitId: 'v1', status: 'confirmed' }) },
  }]]);
});

test.each([
  ['the amount due', () => { state.invoices[0].total = '110.00'; }],
  ['the credit balance', () => mockBalance.mockResolvedValue(140)],
  ['a completed visit, so a review request may follow,', () => { state.invoices[0].service_record_id = 'r1'; }],
  ['the open pay page', () => { state.invoices[0].stripe_payment_intent_id = 'pi_2'; }],
  ['the visit it closes', () => mockCloseout.mockResolvedValue(visit)],
])('refuses when %s changed after the card', async (_name, change) => {
  const card = await preview();
  change();
  expect(await confirm(card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  expect(mockApply).not.toHaveBeenCalled();
});

test('a refusal or a rolled-back error reads as no credit used; an error after the change reads as unknown', async () => {
  const card = await preview();
  mockApply.mockResolvedValueOnce({ status: 409, json: { error: 'A payment is already in flight' } });
  expect(await confirm(card)).toMatchObject({ failed: true, error: expect.stringMatching(/No credit was used: A payment is already in flight/) });
  mockApply.mockRejectedValueOnce(new Error('db'));
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'apply_failed' });
  mockApply.mockImplementationOnce(async () => { state.invoices[0].status = 'prepaid'; throw new Error('db'); });
  const late = await confirm(card);
  expect(late).toMatchObject({ outcome_unknown: true });
  expect(late.failed).toBeUndefined();
});
