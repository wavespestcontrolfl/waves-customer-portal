/**
 * A draft bill for a visit whose extra treatment was not done, or not confirmed, is never emailed on its own (#9375 B11).
 * Real PostgreSQL, through the batch and the check inside its claim; the send itself is a stub. Every fixture rolls back.
 * Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { processDraftInvoiceAutoSendBatch, buildClaimOwnerVerifier } = require('../services/draft-invoice-auto-send');
const { etDateString } = require('../utils/datetime-et');

const HOUR = 3600 * 1000;
jest.setTimeout(60000);

(SKIP ? describe.skip : describe)('a draft bill for a visit with an extra treatment', () => {
  let database; let trx;
  const now = new Date();
  const config = { createdAfter: new Date(now - 30 * 24 * HOUR), minAgeHours: 72, limit: 10, dailyCapMultiplier: 2 };

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); mockConnection = trx; });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  // A completed $147 visit with one extra treatment, its draft bill 4 days old, and past bills that leave room under the daily cap.
  const draftBill = async (outcome) => {
    const [customer, visit, record, invoice, addon, old] = Array.from({ length: 6 }, randomUUID);
    const agedDraft = new Date(now - 96 * HOUR);
    await trx('customers').insert({
      id: customer, first_name: 'Synthetic', last_name: 'Addon', active: true, phone: '+19415550146',
      email: `${customer}@example.invalid`, property_type: 'residential', billing_mode: 'per_visit',
    });
    await trx('scheduled_services').insert({
      id: visit, customer_id: customer, scheduled_date: etDateString(agedDraft), service_type: 'Quarterly Pest Control Service',
      status: 'completed', estimated_price: 147,
    });
    await trx('scheduled_service_addons').insert({ id: addon, scheduled_service_id: visit, service_name: 'Flea Treatment', estimated_price: 30 });
    await trx('service_records').insert({
      id: record, customer_id: customer, scheduled_service_id: visit, service_date: etDateString(agedDraft),
      service_type: 'Quarterly Pest Control Service', status: 'completed',
      structured_notes: JSON.stringify({ treatmentAddonCheckEnforced: true, treatmentAddonOutcomes: outcome ? [{ id: addon, ...outcome }] : [] }),
    });
    const bill = (id, fields) => trx('invoices').insert({
      id, customer_id: customer, invoice_number: `QA-${id.slice(0, 8)}`, token: randomUUID(), line_items: '[]', ...fields,
    });
    await bill(invoice, {
      status: 'draft', total: 147, subtotal: 147, scheduled_service_id: visit, service_record_id: record, created_at: agedDraft, updated_at: agedDraft,
    });
    await bill(old, { status: 'paid', total: 90000, subtotal: 90000, sent_at: new Date(now - 240 * HOUR) });
    const send = jest.fn(async () => ({ email: { ok: false } }));
    await processDraftInvoiceAutoSendBatch({ database: trx, now, config, sendInvoice: send });
    const row = await trx('invoices').where({ id: invoice }).first();
    const refusal = await buildClaimOwnerVerifier({ config, now, preClaimUpdatedAt: row.updated_at })(row, trx);
    return { sent: send.mock.calls.filter(([id]) => id === invoice).length, refusal };
  };

  test('done: it is sent', async () => {
    expect(await draftBill({ status: 'done', note: 'Treated the lanai' })).toEqual({ sent: 1, refusal: null });
  });

  test('marked not done: it stays a draft for the office', async () => {
    expect(await draftBill({ status: 'not_done', reason: 'Customer asked to wait' }))
      .toEqual({ sent: 0, refusal: expect.stringContaining('treatment_addon_billing_review') });
  });

  test('never confirmed: it stays a draft for the office', async () => {
    expect(await draftBill(null)).toEqual({ sent: 0, refusal: expect.stringContaining('treatment_addon_billing_review') });
  });
});
