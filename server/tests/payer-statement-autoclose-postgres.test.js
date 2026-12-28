/**
 * Month-end company statements on real PostgreSQL. Only the email provider and the PDF are replaced: the close, the
 * recipient, the sent stamp and the bells are the real ones. This emails outside companies, so the tests count sends.
 *
 * Skips without DATABASE_URL; runs in CI against the migrated database. Every row is synthetic and removed afterwards.
 */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/pdf/payer-statement-pdf', () => ({ buildPayerStatementPDFBuffer: jest.fn(async () => Buffer.from('%PDF')) }));
const mockSend = jest.fn(async () => ({ sent: true }));
jest.mock('../services/email-template-library', () => ({ sendTemplate: (...a) => mockSend(...a) }));
jest.mock('../services/sendgrid-mail', () => ({ isConfigured: () => true }));
process.env.GATE_PAYER_STATEMENTS = 'true'; // read once, when feature-gates loads; each test file has its own process.env

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const { runMonthEndStatements } = require('../services/payer-statement-autoclose');

const GATE = 'GATE_PAYER_STATEMENT_AUTO_CLOSE';
const KEY = 'payer-statement-close:';

describeDb('month-end company statements', () => {
  const payerIds = [];
  let customerId;
  const before = process.env[GATE];

  beforeAll(async () => {
    customerId = randomUUID();
    await db('customers').insert({ id: customerId, first_name: 'QA', last_name: 'Statement', phone: '+15005550006' });
  });
  beforeEach(() => { mockSend.mockClear(); process.env[GATE] = 'true'; });
  afterEach(async () => {
    const statementIds = await db('payer_statements').whereIn('payer_id', payerIds).pluck('id');
    for (const id of statementIds) await db('notifications').whereRaw("metadata->>'dedupeKey' LIKE ?", [`${KEY}${id}:%`]).del();
    await db('invoices').where({ customer_id: customerId }).del();
    await db('payer_statement_followups').whereIn('statement_id', statementIds).del();
    await db('payer_statements').whereIn('id', statementIds).del();
    await db('payers').whereIn('id', payerIds).del();
    payerIds.length = 0;
  });
  afterAll(async () => {
    if (before === undefined) delete process.env[GATE]; else process.env[GATE] = before;
    await db('customers').where({ id: customerId }).del();
    await db.destroy();
  });

  async function statement({ month = '2020-05', apEmail = 'ap@example.invalid', invoiceStatus = 'draft', total = 321 } = {}) {
    const [payer] = await db('payers').insert({ display_name: 'QA Builders', company_name: 'QA Builders', ap_email: apEmail, payment_terms: 'net30', active: true }).returning('id');
    const payerId = payer.id ?? payer;
    payerIds.push(payerId);
    const [row] = await db('payer_statements').insert({
      payer_id: payerId, period_start: `${month}-01`, period_end: `${month}-28`, status: 'open', terms_snapshot: 'net30',
      total, subtotal: total, invoice_count: 1, token: randomUUID(),
    }).returning('id');
    await addVisit(row.id, payerId, { status: invoiceStatus, total });
    return row.id;
  }
  async function addVisit(statementId, payerId, { status = 'draft', total }) {
    const id = randomUUID();
    await db('invoices').insert({
      id, customer_id: customerId, payer_id: payerId, payer_statement_id: statementId, invoice_number: `QA-${id.slice(0, 8)}`,
      token: randomUUID(), status, subtotal: total, tax_amount: 0, total, line_items: '[]',
    });
    return id;
  }
  const run = () => runMonthEndStatements({ today: '2020-06-01' });
  const read = (id) => db('payer_statements').where({ id }).first();
  const bells = (id) => db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' LIKE ?", [`${KEY}${id}:%`]);

  test('on: closes and emails the ended month once, to the billing email, however often it runs', async () => {
    const id = await statement();
    await run();
    await run();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toMatchObject({ to: 'ap@example.invalid', idempotencyKey: `payer_statement_sent:${id}` });
    expect(await read(id)).toMatchObject({ status: 'sent', total: '321.00' });
    expect(await bells(id)).toHaveLength(0);
  });

  test('off: emails nobody, changes nothing and rings one preview; the bell clears once it is sent', async () => {
    delete process.env[GATE];
    const id = await statement();
    await run();
    await run();
    expect(mockSend).not.toHaveBeenCalled();
    expect((await read(id)).status).toBe('open');
    const [bell, ...rest] = await bells(id);
    expect(rest).toHaveLength(0);
    expect(bell.title).toContain('QA Builders');
    expect(bell.body).toContain('$321.00 for 1 visit');
    process.env[GATE] = 'true';
    await run();
    expect((await bells(id))[0].done_at).not.toBeNull();
  });

  test('the preview follows what is owed: voiding one visit lowers it, voiding the last one clears the bell', async () => {
    delete process.env[GATE];
    const id = await statement({ total: 200 });
    const second = await addVisit(id, payerIds[0], { total: 150 });
    await run();
    expect((await bells(id))[0].body).toContain('$350.00 for 2 visits');
    await db('invoices').where({ id: second }).update({ status: 'void' });
    await run();
    expect((await bells(id))[0]).toMatchObject({ done_at: null, body: expect.stringContaining('$200.00 for 1 visit') });
    await db('invoices').where({ payer_statement_id: id }).update({ status: 'void' });
    await run();
    const rows = await bells(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].done_at).not.toBeNull();
  });

  test('a month still running is left alone', async () => {
    const id = await statement({ month: '2020-06' });
    await run();
    expect(mockSend).not.toHaveBeenCalled();
    expect((await read(id)).status).toBe('open');
  });

  test('no billing email: stays open, rings, emails nobody', async () => {
    const id = await statement({ apEmail: null });
    await run();
    expect(mockSend).not.toHaveBeenCalled();
    expect((await read(id)).status).toBe('open');
    expect((await bells(id))[0].body).toContain('billing email');
  });

  test('a billing email added and then removed: the missing-email bell comes back', async () => {
    delete process.env[GATE];
    const id = await statement({ apEmail: null });
    const setEmail = (ap_email) => db('payers').where({ id: payerIds[0] }).update({ ap_email });
    const openKinds = async () => (await bells(id)).filter((bell) => !bell.done_at).map((bell) => bell.metadata.dedupeKey.split(':').pop());
    await run();
    expect(await openKinds()).toEqual(['no_email']);
    await setEmail('ap@example.invalid');
    await run();
    expect(await openKinds()).toEqual(['ready']);
    await setEmail(null);
    await run();
    expect(await openKinds()).toEqual(['no_email']);
  });

  test('a preview a person marked done stays done', async () => {
    delete process.env[GATE];
    const id = await statement();
    await run();
    await db('notifications').where({ id: (await bells(id))[0].id }).update({ done_at: new Date(), read_at: new Date() });
    await run();
    expect((await bells(id)).filter((bell) => !bell.done_at)).toHaveLength(0);
  });

  test('everything on it was already paid: no $0 statement goes out and the invoice stays attached', async () => {
    const id = await statement({ invoiceStatus: 'paid' });
    await run();
    expect(mockSend).not.toHaveBeenCalled();
    expect((await read(id)).status).toBe('open');
    expect(await db('invoices').where({ payer_statement_id: id })).toHaveLength(1);
  });

  test('the last visit voided between the count and the close: no $0 statement goes out and it stays open', async () => {
    const id = await statement();
    const conn = Object.assign((...args) => db(...args), {
      raw: db.raw.bind(db),
      fn: db.fn,
      transaction: async (work) => {
        await db('invoices').where({ payer_statement_id: id }).update({ status: 'void' });
        return db.transaction(work);
      },
    });
    await runMonthEndStatements({ conn, today: '2020-06-01' });
    expect(mockSend).not.toHaveBeenCalled();
    expect((await read(id)).status).toBe('open');
    expect(await bells(id)).toHaveLength(0);
  });

  test('a run stopped after the close and before the email: the next run rings and does not email', async () => {
    const id = await statement();
    await db('payer_statements').where({ id }).update({ status: 'finalized', finalized_at: db.fn.now() });
    await run();
    await run();
    expect(mockSend).not.toHaveBeenCalled();
    const rows = await bells(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ done_at: null, body: expect.stringContaining('did not go out') });
  });

  test('a send that fails rings, and the next run does not email by itself', async () => {
    mockSend.mockResolvedValueOnce({ sent: false, reason: 'blocked' });
    const id = await statement();
    await run();
    await run();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((await read(id)).status).toBe('finalized');
    expect((await bells(id))[0]).toMatchObject({ done_at: null, body: expect.stringContaining('did not go out') });
  });
});
