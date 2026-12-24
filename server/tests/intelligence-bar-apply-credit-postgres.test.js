/**
 * IB apply_account_credit against a real Postgres and the real Invoices handler: the credit, the ledger row and the invoice move
 * together, once, for the amount on the card, and not at all when the amount due changed between the re-check and the lock.
 * Self-skips without DATABASE_URL. Synthetic records only.
 */
const { randomUUID } = require('crypto');

const postgres = process.env.DATABASE_URL ? describe : describe.skip;
jest.setTimeout(60000);

postgres('apply_account_credit on real Postgres', () => {
  const OWNER = { isAdmin: true, fullAccess: true, technicianId: null };
  let db; let tool; let invoices; const saved = {};
  beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of ['GATE_IB_PLATFORM', 'GATE_IB_APPLY_CREDIT']) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    db = require('../models/db');
    tool = require('../services/intelligence-bar/apply-credit-tools').executeApplyCreditTool;
    invoices = require('../routes/admin-invoices');
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });

  async function seed() {
    const f = { customerId: randomUUID(), invoiceId: randomUUID() };
    await db('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Credit', phone: '+12025550198', email: `${f.customerId}@example.invalid`, account_credits: 150 });
    await db('invoices').insert({
      id: f.invoiceId, token: randomUUID(), invoice_number: `ACR-${f.invoiceId.slice(0, 8)}`, customer_id: f.customerId, title: 'Test', status: 'sent',
      total: 100, subtotal: 100, line_items: JSON.stringify([{ description: 'Test', quantity: 1, unit_price: 100, amount: 100 }]),
    });
    return f;
  }
  const read = async (f) => ({
    balance: Number((await db('customers').where({ id: f.customerId }).first('account_credits')).account_credits),
    invoice: await db('invoices').where({ id: f.invoiceId }).first('status', 'credit_applied'),
    ledger: (await db('customer_credit_ledger').where({ customer_id: f.customerId })).map((row) => Number(row.delta)),
  });

  test('uses the approved credit once; confirming the same card again changes nothing', async () => {
    const f = await seed();
    const card = await tool('apply_account_credit', { invoice_id: f.invoiceId }, OWNER);
    expect(await read(f)).toMatchObject({ balance: 150, ledger: [] });
    const closeout = jest.spyOn(require('../services/invoice-issued-closeout'), 'closeOutVisitForIssuedInvoice');
    const approved = { invoice_id: f.invoiceId, confirmed: true, _verified_apply_credit_version: card._version };
    expect(await tool('apply_account_credit', approved, OWNER)).toMatchObject({ success: true, credit_left: '$50.00' });
    // The card named no visit, so the closeout may not close one that got linked since.
    expect(closeout).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: f.invoiceId, trigger: 'paid', approvedTarget: 'none' }));
    const after = await read(f);
    expect(after).toMatchObject({ balance: 50, ledger: [-100], invoice: { status: 'prepaid' } });
    expect(Number(after.invoice.credit_applied)).toBe(100);
    expect(await tool('apply_account_credit', approved, OWNER)).toMatchObject({ code: 'not_collectible', preview_changed: true });
    expect(await read(f)).toMatchObject({ balance: 50, ledger: [-100] });
  });

  test('the visit the card named (here none) is kept with the settlement for the closeout retry', async () => {
    const f = await seed();
    const card = await tool('apply_account_credit', { invoice_id: f.invoiceId }, OWNER);
    await tool('apply_account_credit', { invoice_id: f.invoiceId, confirmed: true, _verified_apply_credit_version: card._version }, OWNER);
    const { pinDecisionFor } = require('../services/invoice-issued-closeout');
    expect(await pinDecisionFor(db, { invoice_id: f.invoiceId }, 'paid')).toEqual({ action: 'honor', target: 'none' });
  });

  test.each([
    ['amount due', { dueCents: 9000 }],
    ['credit balance', { balanceCents: 20000 }],
    ['payment plan', { paymentPlanId: 'ended-plan' }],
    ['review follow-up', { facts: { mayAskReview: true, paySession: null } }],
    ['pay page', { facts: { mayAskReview: false, paySession: 'pi_gone' } }],
  ])('a different %s under the lock moves nothing', async (_name, change) => {
    const f = await seed();
    const approvedCredit = { dueCents: 10000, balanceCents: 15000, paymentPlanId: null, closeout: null, facts: { mayAskReview: false, paySession: null }, ...change };
    const result = await invoices.applyCreditFromBar({ invoiceId: f.invoiceId, actor: null, approvedCredit });
    expect(result).toMatchObject({ status: 409, json: { error: expect.stringMatching(/changed after the card/) } });
    expect(await read(f)).toMatchObject({ balance: 150, ledger: [], invoice: { status: 'sent' } });
  });
});
