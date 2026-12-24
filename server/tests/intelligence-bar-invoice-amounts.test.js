/**
 * IB change_invoice_amounts (owner ruling 2026-12-24): the Invoices page's save run in process behind a card, owner login
 * only, dark behind GATE_IB_INVOICE_AMOUNTS. The save is mocked here; intelligence-bar-invoice-amounts-postgres.test.js
 * runs the real one. Synthetic names only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockSave = jest.fn();
const mockPreviewSave = jest.fn();
jest.mock('../routes/admin-invoices', () => ({
  editInvoiceFromBar: (...a) => mockSave(...a), previewInvoiceEditFromBar: (...a) => mockPreviewSave(...a),
}));
const mockTerm = jest.fn();
jest.mock('../services/invoice-prepay', () => ({ ...jest.requireActual('../services/invoice-prepay'), resolveInvoiceTermId: (...a) => mockTerm(...a) }));

const db = require('../models/db');
const { executeInvoiceAmountsTool } = require('../services/intelligence-bar/invoice-amounts-tools');
const registry = require('../services/intelligence-bar/action-registry');
const gates = require('../services/intelligence-bar/write-gates');
const OwnerDirect = require('../services/intelligence-bar/owner-direct');
const { buildContract } = require('../services/intelligence-bar/authorization-contract');

const INV = '00000000-0000-4000-8000-0000000000a1';
const CUST = '00000000-0000-4000-8000-0000000000c1';
const OWNER = { isAdmin: true, fullAccess: true, technicianId: 'staff-1' };
const CHANGE = { change_lines: [{ line: 1, amount: 80 }] };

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
// A stand-in for the page's arithmetic: no discount rules, no tax.
const saved = ({ body }) => {
  const lines = body.line_items.map((line) => ({ ...line, amount: line.quantity * line.unit_price }));
  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  return { status: 200, json: { ...state.invoices[0], line_items: JSON.stringify(lines), subtotal: total, total } };
};
const preview = (input = CHANGE, context = OWNER) => executeInvoiceAmountsTool('change_invoice_amounts', { invoice_id: INV, ...input }, context);
const confirm = (card, input = CHANGE, context = OWNER) => preview({ ...input, confirmed: true, _verified_invoice_amounts_version: card._version }, context);
const cardText = (card) => buildContract({ toolName: 'change_invoice_amounts', params: { invoice_id: INV }, preview: card }).effects.map((e) => e.label).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_IB_PLATFORM = 'true';
  process.env.GATE_IB_INVOICE_AMOUNTS = 'true';
  db.mockImplementation(fakeDb);
  state = {
    invoices: [{
      id: INV, invoice_number: 'WPC-2099-0001', customer_id: CUST, status: 'draft', total: '125.00', tax_amount: '0.00', updated_at: '2099-01-01T00:00:00Z',
      line_items: [
        { client_id: 'a', description: 'Pest Control', quantity: 1, unit_price: 100, amount: 100 },
        { client_id: 'b', description: 'Bait station', quantity: 3, unit_price: 10, amount: 30 },
        { client_id: 'c', description: 'Loyalty', quantity: 1, unit_price: -5, amount: -5, discount_for: 'a' },
      ],
    }],
    customers: [{ id: CUST, first_name: 'Robin', last_name: 'Sample' }], payment_plans: [],
    technicians: [{ id: 'staff-1', name: 'Pat Owner', email: 'pat@example.com' }],
  };
  mockTerm.mockResolvedValue(null);
  mockPreviewSave.mockImplementation(async (args) => saved(args));
  mockSave.mockImplementation(async (args) => saved(args));
});
afterAll(() => { delete process.env.GATE_IB_PLATFORM; delete process.env.GATE_IB_INVOICE_AMOUNTS; });

test('owner login only, only while its gate is on, and never without a card', async () => {
  const action = registry.actions.get('change_invoice_amounts');
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(true);
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: false })).toBe(false);
  expect(gates.WRITE_TWO_STEP_TOOL_NAMES.has('change_invoice_amounts')).toBe(true);
  const card = await preview();
  expect(OwnerDirect.executesWithoutCard('change_invoice_amounts', { invoice_id: INV }, card, OwnerDirect.newRequestTaint([]), null)).toBe(false);
  expect(await preview({ ...CHANGE, confirmed: true })).toMatchObject({ code: 'approval_required' });
  expect(await confirm(card, CHANGE, { isAdmin: true, fullAccess: false })).toMatchObject({ code: 'permission_denied' });
  process.env.GATE_IB_INVOICE_AMOUNTS = 'false';
  expect(registry.allowed(action, { role: 'admin', context: 'customers', fullAccess: true })).toBe(false);
  expect(await confirm(card)).toMatchObject({ code: 'gate_off' });
  expect(mockSave).not.toHaveBeenCalled();
});

test('without a change it lists the numbered lines, so nothing is guessed', async () => {
  expect(await preview({})).toMatchObject({ code: 'nothing_to_change', total: '$125.00', lines: [
    { line: 1, description: 'Pest Control', amount: '$100.00' }, { line: 2, description: 'Bait station', amount: '$30.00' }, { line: 3, description: 'Loyalty', amount: '-$5.00' },
  ] });
  expect(mockPreviewSave).not.toHaveBeenCalled();
});

test('the card shows every line that changes and both totals, and that nothing is sent', async () => {
  const input = { change_lines: [{ line: 2, amount: 45 }], add_lines: [{ description: 'Trip charge', amount: 19.99 }], remove_lines: [1] };
  const text = cardText(await preview(input));
  expect(text).toMatch(/Invoice WPC-2099-0001 for Robin Sample: the total goes from \$125\.00 to \$64\.99/);
  expect(text).toMatch(/Bait station: \$30\.00 to \$45\.00/);
  expect(text).toMatch(/Add Trip charge: \$19\.99/);
  expect(text).toMatch(/Remove Pest Control: \$100\.00/);
  // The page drops a removed charge's own discount with it.
  expect(text).toMatch(/Remove Loyalty: -\$5\.00/);
  expect(text).toMatch(/Nothing is sent/);
  expect(text).not.toMatch(/already received|payer|Tax:/);
  expect(mockSave).not.toHaveBeenCalled();
});

test('the card says when the customer holds an old copy, a payer is billed, and tax or a discount moves', async () => {
  Object.assign(state.invoices[0], { status: 'sent', payer_id: 7, tax_amount: '8.75' });
  mockPreviewSave.mockImplementation(async (args) => {
    const out = saved(args);
    const lines = JSON.parse(out.json.line_items);
    Object.assign(lines[2], { unit_price: -4, amount: -4 });
    return { ...out, json: { ...out.json, line_items: JSON.stringify(lines), tax_amount: 7.42, total: 113.42 } };
  });
  const text = cardText(await preview());
  expect(text).toMatch(/already received this invoice/);
  expect(text).toMatch(/billed to a payer/);
  expect(text).toMatch(/Tax: \$8\.75 to \$7\.42/);
  expect(text).toMatch(/Loyalty: -\$5\.00 to -\$4\.00/);
});

test.each([
  ['a paid invoice', () => { state.invoices[0].status = 'paid'; }, CHANGE, 'by_owner_rule'],
  ['a void invoice', () => { state.invoices[0].status = 'void'; }, CHANGE, 'not_editable'],
  ['a payment plan', () => { state.payment_plans = [{ id: 'p1', invoice_id: INV, status: 'active' }]; }, CHANGE, 'not_editable'],
  ['an annual-plan invoice', () => mockTerm.mockResolvedValue('term-1'), CHANGE, 'needs_invoices_page'],
  ['a missing invoice', () => { state.invoices = []; }, CHANGE, 'invoice_not_found'],
  ['a line that is not there', () => {}, { change_lines: [{ line: 4, amount: 5 }] }, 'invalid_line'],
  ['one line named twice', () => {}, { change_lines: [{ line: 1, amount: 5 }], remove_lines: [1] }, 'invalid_line'],
  ['too many changes', () => {}, { add_lines: Array(11).fill({ description: 'x', amount: 1 }) }, 'too_many_changes'],
  ['zero dollars', () => {}, { change_lines: [{ line: 1, amount: 0 }] }, 'invalid_amount'],
  ['a negative charge', () => {}, { add_lines: [{ description: 'Off', amount: -5 }] }, 'invalid_amount'],
  ['part of a cent', () => {}, { change_lines: [{ line: 1, amount: 10.005 }] }, 'invalid_amount'],
  ['an amount given as text', () => {}, { change_lines: [{ line: 1, amount: '80' }] }, 'invalid_amount'],
  ['an unnamed charge', () => {}, { add_lines: [{ description: ' ', amount: 5 }] }, 'invalid_description'],
  ['a new amount for a discount', () => {}, { change_lines: [{ line: 3, amount: 5 }] }, 'discount_line'],
  ['an amount its quantity cannot carry', () => {}, { change_lines: [{ line: 2, amount: 100 }] }, 'uneven_amount'],
  ['a zero total', () => {}, { remove_lines: [1, 2] }, 'zero_total'],
  ['the amounts it already has', () => {}, { change_lines: [{ line: 1, amount: 100 }] }, 'no_change'],
  ['an untouched charge the save would reprice', () => { state.invoices[0].line_items[1].amount = 31; }, CHANGE, 'needs_invoices_page'],
])('refuses %s', async (_name, change, input, code) => {
  change();
  const result = await preview(input);
  expect(result).toMatchObject({ code });
  expect(result.preview).toBeUndefined();
});

test('the page’s own refusal is the answer', async () => {
  mockPreviewSave.mockResolvedValue({ status: 409, json: { error: 'This invoice has a part payment on it' } });
  expect(await preview()).toMatchObject({ code: 'refused_by_page', error: 'This invoice has a part payment on it' });
});

test('confirm saves once, with the version and the result the card showed, as the owner', async () => {
  expect(await confirm(await preview())).toMatchObject({ success: true, total: '$105.00', sent_to_customer: false });
  expect(mockSave).toHaveBeenCalledTimes(1);
  const [{ body, expected, actor }] = mockSave.mock.calls[0];
  expect(body.line_items[0]).toEqual({ client_id: 'a', description: 'Pest Control', quantity: 1, unit_price: 80, amount: 80 });
  expect(body.line_items.slice(1)).toEqual(state.invoices[0].line_items.slice(1));
  expect(Object.keys(body)).toEqual(['line_items']);
  expect(expected).toMatchObject({ status: 'draft', total: 125, customerId: CUST, paymentIntentId: null, result: { totals: [10500, 0, 0, 10500] } });
  expect(actor).toMatchObject({ technicianId: 'staff-1', name: 'Pat Owner' });
});

test('an added line is the same line at Confirm', async () => {
  const input = { add_lines: [{ description: 'Trip charge', amount: 20 }] };
  expect(await confirm(await preview(input), input)).toMatchObject({ success: true });
});

test.each([
  ['the invoice', () => { state.invoices[0].updated_at = '2099-01-02T00:00:00Z'; }, CHANGE],
  ['the payer', () => { state.invoices[0].payer_id = 7; }, CHANGE],
  ['the total the save gives', () => mockPreviewSave.mockImplementation(async (args) => { const out = saved(args); out.json.total += 1; return out; }), CHANGE],
  ['the request', () => {}, { change_lines: [{ line: 1, amount: 81 }] }],
])('refuses when %s changed after the card', async (_name, change, input) => {
  const card = await preview();
  change();
  expect(await confirm(card, input)).toMatchObject({ code: 'preview_changed', preview_changed: true });
  expect(mockSave).not.toHaveBeenCalled();
});

test('a refused save reads as not changed; an interrupted one as unknown', async () => {
  const card = await preview();
  mockSave.mockResolvedValueOnce({ status: 409, json: { code: 'PREVIEW_CHANGED', error: 'The new total changed while editing' } });
  expect(await confirm(card)).toMatchObject({ failed: true, code: 'preview_changed', error: expect.stringMatching(/The invoice was not changed/) });
  mockSave.mockRejectedValueOnce(new Error('db'));
  const late = await confirm(card);
  expect(late).toMatchObject({ outcome_unknown: true });
  expect(late.failed).toBeUndefined();
});
