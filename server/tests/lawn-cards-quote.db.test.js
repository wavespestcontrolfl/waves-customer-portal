// The live quote on a photo-card report, through PostgreSQL and the real routes: only the customer the link was first
// released to ever sees it. Synthetic rows only, each test in a transaction that is rolled back.
// Skips without DATABASE_URL (CI runs it against the migrated database).
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  db.transaction = (...args) => mockPg.transaction(...args);
  Object.defineProperty(db, 'fn', { get: () => mockPg.fn });
  Object.defineProperty(db, 'schema', { get: () => mockPg.schema });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.technicianId = '11111111-2222-4333-8444-555555555555'; req.techRole = mockRole; next(); },
}));
jest.mock('../services/photos', () => ({ getViewUrl: jest.fn(async () => 'https://signed.example/url') }));
jest.mock('../utils/funnel-photos', () => ({ storeFunnelPhotos: jest.fn(async () => {}) }));

const knex = require('knex');
const express = require('express');
const { randomUUID } = require('crypto');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(90000);
let database;
let mockPg;
let server;
let baseUrl;

const CONTRACT = {
  customer_summary: 'Your lawn is mostly green.',
  cards: { version: 1, assessed_on: '2026-12-24', grass: 'st_augustine', headline: 'your lawn is mostly green', intro: null, healthy: true, findings: [], allowed_action_ids: [], allowed_tip_ids: [], tip_ids: [] },
};
const ESTIMATE_DATA = {
  customerSelection: { frequency: 'monthly' },
  setupFeeQuote: { amount: 0, waived: true },
  deliveryState: { firstDeliveredAt: '2026-12-20T15:00:00.000Z', lastDeliveredAt: '2026-12-20T15:00:00.000Z' },
  result: {
    totals: { year2mo: 55, year2: 660 },
    recurring: {
      discount: 0, monthlyTotal: 55, grandTotal: 55,
      services: [{ name: 'Lawn Care', service: 'lawn_care', frequency: 'monthly', mo: 55, visitsPerYear: 12, perTreatment: 55, selected: true, isSelected: true }],
    },
    oneTime: { items: [], membershipFee: 0 },
  },
};

// A customer with a live lawn quote.
async function addQuoted() {
  const id = randomUUID();
  const token = randomUUID().replace(/-/g, '');
  const tag = id.slice(0, 8);
  await mockPg('customers').insert({
    id, first_name: 'Pat', last_name: 'Synthetic', phone: `+1941555${String(parseInt(tag, 16)).slice(-4).padStart(4, '0')}`,
    email: `qa-${tag}@example.test`, active: true, address_line1: '123 Synthetic Ave', city: 'Bradenton', state: 'FL', zip: '34205',
  });
  await mockPg('estimates').insert({
    id: randomUUID(), token, customer_id: id, status: 'sent', customer_name: 'Pat Synthetic', address: '123 Synthetic Ave, Bradenton, FL 34205',
    monthly_total: 55, annual_total: 660, onetime_total: 0, waveguard_tier: 'Bronze', show_one_time_option: false, bill_by_invoice: false,
    category: 'RESIDENTIAL', estimate_data: JSON.stringify(ESTIMATE_DATA), sent_at: new Date(), expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
  return { id, url: `/estimate/${token}` };
}
async function addCardReport(customerId) {
  const [row] = await mockPg('lawn_diagnostics').insert({
    mode: 'prospect', status: 'analyzed', source: 'admin', report_first_viewed_at: new Date(), customer_id: customerId,
    report_contract: JSON.stringify(CONTRACT), ai_summary: CONTRACT.customer_summary, contact_snapshot: JSON.stringify({ first_name: 'Pat' }),
  }).returning('*');
  return row.id;
}
const admin = async (path, body) => (await fetch(`${baseUrl}/api/admin/photo-assessments/lawn/${path}`, body && {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})).json();
const release = async (id) => (await admin(`${id}/generate-link`, {})).reportUrl.split('/').pop();
const publicQuote = async (token) => {
  const res = await fetch(`${baseUrl}/api/public/lawn-diagnostic/${token}`);
  expect(res.status).toBe(200);
  return (await res.json()).report.quote;
};

describeDb('the live quote on a card report (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockPg = database;
    const app = express();
    app.use(express.json());
    app.use('/api/admin/photo-assessments', require('../routes/admin-photo-assessments'));
    app.use('/api/public/lawn-diagnostic', require('../routes/public-lawn-diagnostic'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => { mockRole = 'admin'; mockPg = await database.transaction(); });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  test('a report relinked to another customer never shows that customer’s quote, even released again', async () => {
    const first = await addQuoted();
    const second = await addQuoted();
    const id = await addCardReport(first.id);
    const token = await release(id);
    expect(await publicQuote(token)).toEqual({ url: first.url, per_visit: 55, visits: 12 });

    await admin(`${id}/link`, { customer_id: second.id });
    expect(await publicQuote(token)).toBeUndefined();
    // The link keeps its token, so whoever got it first still holds it.
    expect(await release(id)).toBe(token);
    expect(await publicQuote(token)).toBeUndefined();
    expect((await admin(id)).customer_preview.quote).toBeUndefined();

    await admin(`${id}/link`, { customer_id: first.id });
    expect((await publicQuote(token)).url).toBe(first.url);
  });

  test('a link released before the report had a customer never gains a quote', async () => {
    const customer = await addQuoted();
    const id = await addCardReport(null);
    const token = await release(id);
    await admin(`${id}/link`, { customer_id: customer.id });
    await release(id);
    expect(await publicQuote(token)).toBeUndefined();
  });

  test('staff edits and later releases keep who the link first went to', async () => {
    const customer = await addQuoted();
    const id = await addCardReport(customer.id);
    await admin(`${id}/edits`, { headline: 'your lawn is thick and green' });
    const token = await release(id);
    await admin(`${id}/edits`, {});
    await release(id);
    const { staff_edits: edits } = await mockPg('lawn_diagnostics').where({ id }).first('staff_edits');
    expect(edits.first_released_to).toBe(customer.id);
    expect((await publicQuote(token)).url).toBe(customer.url);
  });

  test('the office previews the quote before the first release', async () => {
    const customer = await addQuoted();
    const id = await addCardReport(customer.id);
    expect((await admin(id)).customer_preview.quote.url).toBe(customer.url);
  });
});
