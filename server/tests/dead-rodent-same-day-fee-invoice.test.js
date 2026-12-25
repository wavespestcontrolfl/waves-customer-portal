/**
 * The $75 same-day fee on the invoice (owner 2026-12-24): its own line, once, inside the visit's total,
 * and never part of a percent discount. Runs the real InvoiceService.create on a stubbed database.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/tax-calculator', () => ({ calculateTax: jest.fn(async () => ({ rate: 0, amount: 0 })) }));
jest.mock('../services/discount-engine', () => ({ ...jest.requireActual('../services/discount-engine'), recordInvoiceDiscounts: jest.fn() }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (url) => url), invoiceShortCodePrefix: jest.fn(() => 'INV') }));

const db = require('../models/db');
const InvoiceService = require('../services/invoice');

const PERCENT = {
  id: 'd10', discount_key: 'ten', name: 'Ten off', discount_type: 'percentage', amount: 10, max_discount_dollars: null, is_active: true,
  is_stackable: true, stack_group: null, priority: 0, service_key_filter: null, service_category_filter: null, show_in_invoices: true,
};

function setup({ visit, discounts = [] }) {
  const looked = [];
  db.mockImplementation((table) => {
    const rows = { discounts }[table] || [];
    const one = { customers: { id: 'c1', property_type: 'residential' }, scheduled_services: visit }[table] || null;
    const q = { first: jest.fn(async (...columns) => { if (columns.includes('same_day_fee')) looked.push(table); return one; }) };
    for (const m of ['where', 'whereIn', 'whereNot', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereRaw', 'andWhere', 'orWhere', 'join', 'leftJoin', 'limit', 'forUpdate', 'orderBy', 'select', 'update']) q[m] = jest.fn(() => q);
    q.insert = jest.fn((data) => ({ returning: jest.fn(async () => [{ id: 'i1', ...data }]) }));
    q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
    return q;
  });
  return looked;
}

const VISIT = { id: 'v1', customer_id: 'c1', service_type: 'Dead Rodent Removal & Sanitation', same_day_fee: '75.00' };
const line = (price, description = 'Dead Rodent Removal & Sanitation') => ({ client_id: 'v', description, quantity: 1, unit_price: price });
async function bill({ visit = VISIT, lineItems = [line(669)], discounts = [] } = {}) {
  const looked = setup({ visit, discounts });
  const invoice = await InvoiceService.create({ customerId: 'c1', scheduledServiceId: 'v1', title: 'Visit', lineItems, discountIds: discounts.map((d) => d.id) });
  const lines = typeof invoice.line_items === 'string' ? JSON.parse(invoice.line_items) : invoice.line_items;
  return { invoice, looked, lines: lines.map((l) => [l.description, Number(l.amount)]) };
}

afterEach(() => { delete process.env.GATE_DISCOUNT_STACKING; });

test('the fee is its own line and the total does not move', async () => {
  const { invoice, lines } = await bill();
  expect(lines).toEqual([['Dead Rodent Removal & Sanitation', 594], ['Same-Day Service Fee', 75]]);
  expect(Number(invoice.total)).toBe(669);
});

test.each(['true', undefined])('10%% off takes $59.40 off the work and nothing off the fee (stacking %s)', async (gate) => {
  if (gate) process.env.GATE_DISCOUNT_STACKING = gate;
  const { invoice } = await bill({ discounts: [PERCENT] });
  expect(Number(invoice.discount_amount)).toBe(59.4);
  expect(Number(invoice.total)).toBe(609.6);
});

test('a visit without the fee keeps one line', async () => {
  const { lines } = await bill({ visit: { ...VISIT, same_day_fee: null }, lineItems: [line(594)] });
  expect(lines).toEqual([['Dead Rodent Removal & Sanitation', 594]]);
});

test('a visit billed as one line under another service name still shows the fee', async () => {
  const { lines, invoice } = await bill({ visit: { ...VISIT, estimated_price: '506.00' }, lineItems: [line(506, 'One-Time Pest Control')] });
  expect(lines).toEqual([['One-Time Pest Control', 431], ['Same-Day Service Fee', 75]]);
  expect(Number(invoice.total)).toBe(506);
});

test('a second invoice on the visit, for something else, holds no fee', async () => {
  const { lines } = await bill({ visit: { ...VISIT, estimated_price: '669.00' }, lineItems: [line(120, 'Gutter Cleaning')] });
  expect(lines).toEqual([['Gutter Cleaning', 120]]);
});

test('the fee line stays with the property its work was billed to', () => {
  const { splitSameDayFee } = require('../services/same-day-fee');
  const [work, fee] = splitSameDayFee([{ ...line(669), amount: 669, property_id: 'p2' }], { amount: 75 });
  expect([work.property_id, fee.property_id, work.client_id, fee.client_id]).toEqual(['p2', 'p2', 'v', undefined]);
});

test.each([
  ['a $700 credit', { discount_type: 'fixed_amount', amount: 700 }, undefined],
  ['a $700 credit, stacking on', { discount_type: 'fixed_amount', amount: 700 }, 'true'],
  ['a free service', { discount_type: 'free_service', amount: 0 }, undefined],
])('%s never reaches the fee', async (_name, discount, gate) => {
  if (gate) process.env.GATE_DISCOUNT_STACKING = gate;
  const { invoice } = await bill({ discounts: [{ ...PERCENT, ...discount }] });
  expect(Number(invoice.discount_amount)).toBe(594);
  expect(Number(invoice.total)).toBe(75);
});

test('each visit on a combined invoice brings its own fee line, whichever visit the invoice is linked to', async () => {
  const visit = { ...VISIT, estimated_price: '669.00', status: 'completed' };
  setup({ visit });
  const { buildMemberLines } = require('../services/visit-completion-invoice');
  const lines = jest.spyOn(InvoiceService, 'buildLineItemsForScheduledService').mockResolvedValue({ lineItems: [line(669)] });
  const built = await buildMemberLines({ ...visit, create_invoice_on_complete: true }, { id: 'c1', billing_mode: 'one_time' }, db, null);
  lines.mockRestore();
  expect(built.lineItems.map((l) => [l.description, l.unit_price])).toEqual([['Dead Rodent Removal & Sanitation', 594], ['Same-Day Service Fee', 75]]);
});

test('an office edit cannot discount the fee either: a credit past the work, or one put on the fee line', async () => {
  setup({ visit: VISIT, discounts: [PERCENT] });
  const { calculateUpdateFinancials } = InvoiceService._internals || require('../services/invoice');
  const fee = { client_id: 'fee', description: 'Came out today', category: 'Same-Day Service Fee', quantity: 1, unit_price: 75 };
  const edit = (discount) => calculateUpdateFinancials({ lineItems: [line(199, 'Dead Rodent Removal'), fee, { quantity: 1, ...discount }], customer: { id: 'c1' }, invoice: { customer_id: 'c1', line_items: '[]' } });
  expect(await edit({ description: 'Credit', unit_price: -200 })).toMatchObject({ discount_amount: 199, total: 75 });
  expect(await edit({ description: 'Ten off', unit_price: -7.5, discount_id: 'd10', discount_for: 'fee' })).toMatchObject({ discount_amount: 0, total: 274 });
});
