/**
 * IB change_invoice_amounts against a real Postgres and the Invoices page's real save: the card's totals are what the save stores,
 * the card writes nothing, and a change between the re-check and the write saves nothing.
 * Self-skips without DATABASE_URL. Synthetic records only.
 */
const { randomUUID } = require('crypto');

const postgres = process.env.DATABASE_URL ? describe : describe.skip;
jest.setTimeout(60000);

postgres('change_invoice_amounts on real Postgres', () => {
  const OWNER = { isAdmin: true, fullAccess: true, technicianId: null };
  let db; let tool; let invoices; const saved = {};
  beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of ['GATE_IB_PLATFORM', 'GATE_IB_INVOICE_AMOUNTS']) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    db = require('../models/db');
    tool = require('../services/intelligence-bar/invoice-amounts-tools').executeInvoiceAmountsTool;
    invoices = require('../routes/admin-invoices');
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });

  async function seed({ customer = {}, invoice = {} } = {}) {
    const f = { customerId: randomUUID(), invoiceId: randomUUID() };
    await db('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Amounts', phone: '+12025550197', email: `${f.customerId}@example.invalid`, ...customer });
    await db('invoices').insert({
      id: f.invoiceId, token: randomUUID(), invoice_number: `AMT-${f.invoiceId.slice(0, 8)}`, customer_id: f.customerId, title: 'Test', status: 'sent',
      total: 95, subtotal: 100, discount_amount: 5, line_items: JSON.stringify([
        { client_id: 'a', description: 'Pest Control', quantity: 1, unit_price: 100, amount: 100 },
        { client_id: 'b', description: 'Courtesy', quantity: 1, unit_price: -5, amount: -5 },
      ]), ...invoice,
    });
    return f;
  }
  const run = (f, input, card) => tool('change_invoice_amounts', {
    invoice_id: f.invoiceId, ...input, ...(card ? { confirmed: true, _verified_invoice_amounts_version: card._version } : {}),
  }, OWNER);
  const read = async (f) => {
    const row = await db('invoices').where({ id: f.invoiceId }).first();
    return { total: Number(row.total), tax: Number(row.tax_amount), discount: Number(row.discount_amount), lines: row.line_items.map((line) => [line.description, Number(line.amount)]) };
  };
  const BEFORE = { total: 95, tax: 0, discount: 5, lines: [['Pest Control', 100], ['Courtesy', -5]] };
  const CHANGE = { change_lines: [{ line: 1, amount: 80 }], add_lines: [{ description: 'Trip charge', amount: 19.99 }] };

  test('the card writes nothing; Confirm stores exactly the card’s lines and total, once', async () => {
    const f = await seed();
    const card = await run(f, CHANGE);
    expect(card).toMatchObject({ preview: true, total_before: '$95.00', total_after: '$94.99' });
    expect(await read(f)).toEqual(BEFORE);
    expect(await run(f, CHANGE, card)).toMatchObject({ success: true, total: '$94.99' });
    const after = { total: 94.99, tax: 0, discount: 5, lines: [['Pest Control', 80], ['Courtesy', -5], ['Trip charge', 19.99]] };
    expect(await read(f)).toEqual(after);
    expect(await run(f, CHANGE, card)).toMatchObject({ preview_changed: true });
    expect(await read(f)).toEqual(after);
  });

  test('a commercial invoice’s tax is worked out again and shown', async () => {
    const f = await seed({ customer: { property_type: 'commercial' }, invoice: { tax_rate: 0.07, tax_amount: 6.65, total: 101.65 } });
    const card = await run(f, { change_lines: [{ line: 1, amount: 205 }] });
    expect(card).toMatchObject({ total_after: '$214.00', tax: ['$6.65', '$14.00'] });
    await run(f, { change_lines: [{ line: 1, amount: 205 }] }, card);
    expect(await read(f)).toMatchObject({ total: 214, tax: 14 });
  });

  test.each([
    ['part paid', { amount_paid: 20 }, /part payment/],
    ['covered by credit', { credit_applied: 10 }, /account credit applied/],
    ['carrying a deposit', { line_items: JSON.stringify([{ client_id: 'a', description: 'Pest Control', quantity: 1, unit_price: 100, amount: 100 }, { description: 'Deposit', category: 'deposit_credit', quantity: 1, unit_price: -5, amount: -5 }]) }, /deposit credit/],
    ['discounted with no line behind it', { discount_amount: 12 }, /document-level discount/],
    ['this month’s membership dues', { discount_amount: 0, total: 100, line_items: JSON.stringify([{ client_id: 'a', description: 'Dues', quantity: 1, unit_price: 100, amount: 100, membership_dues_month: '2099-01' }]) }, /membership dues/],
  ])('no card for an invoice %s: the page’s own refusal', async (_name, invoice, reason) => {
    const f = await seed({ invoice });
    expect(await run(f, { change_lines: [{ line: 1, amount: 80 }] })).toMatchObject({ code: 'refused_by_page', error: expect.stringMatching(reason) });
  });

  test.each([
    ['total', { result: { totals: [1, 1, 1, 1] } }],
    ['payer', { payer: ['someone-else', null] }],
    ['version', { updatedAt: 1 }],
  ])('a different %s at the save writes nothing', async (_name, change) => {
    const f = await seed();
    const card = await run(f, CHANGE);
    const result = await invoices.editInvoiceFromBar({ invoiceId: f.invoiceId, body: card._body, actor: null, expected: { ...card._expected, ...change } });
    expect(result).toMatchObject({ status: 409, json: { code: 'PREVIEW_CHANGED' } });
    expect(await read(f)).toEqual(BEFORE);
  });
});
