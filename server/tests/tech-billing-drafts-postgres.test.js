/**
 * A technician is never shown a suggested reply about money, against live Postgres and through the real routes. The
 * text log already hides those texts (owner 2026-11-29); the draft beside them must not give them away. Every row is
 * synthetic and removed afterwards. It refuses any database but a private QA one or CI's.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'tech-billing-drafts-postgres-only';

const { randomUUID } = require('crypto');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockTechId = null;
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, res, next) => {
    req.technicianId = mockTechId;
    req.techRole = req.headers['x-as'];
    req.technician = { id: mockTechId, role: req.techRole };
    next();
  },
}));

test('ids, phone numbers and dates in a draft are not read as money', () => {
  const { isBillingDraft } = require('../services/tech-visit-texts');
  const ids = Array.from({ length: 2000 }, () => randomUUID());
  expect(isBillingDraft({ ids, phone: '+19415550123', at: '2026-12-22T19:00:00.000Z', none: null })).toBe(false);
  expect(isBillingDraft({ notes: ['Refund them please'] })).toBe(true);
  expect(isBillingDraft(null)).toBe(false);
});

maybeDescribe('suggested replies for a technician (live Postgres)', () => {
  const made = []; // [table, id], removed newest first
  let db;
  let server;
  let customer;

  async function add(table, fields) {
    const [row] = await db(table).insert(fields).returning('*');
    made.push([table, row.id]);
    return row;
  }
  async function get(as, path) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'x-as': as } });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!/^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname) && !ci) throw new Error('Use a private QA or isolated CI database');
    db = require('../models/db');
    const run = randomUUID().slice(0, 8);
    mockTechId = (await add('technicians', { name: `Tech ${run}`, role: 'technician' })).id;
    customer = await add('customers', { first_name: 'Mine', last_name: run, phone: `+1941555${String(Math.floor(Math.random() * 9000) + 1000)}` });
    await add('scheduled_services', { customer_id: customer.id, technician_id: mockTechId, scheduled_date: new Date().toISOString().slice(0, 10), service_type: 'Pest Control' });
    const app = require('express')();
    app.use('/comms', require('../routes/admin-communications'));
    app.use('/drafts', require('../routes/admin-drafts'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  }, 60000);

  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (!db) return;
    for (const [table, id] of made.reverse()) await db(table).where({ id }).del();
    await db.destroy();
  }, 60000);

  test('the composer card is hidden wherever the money is said', async () => {
    const cases = [
      [{ suggested_message: 'We come by Tuesday morning.' }, true],
      [{ suggested_message: 'Your card was charged $125.' }, false],
      [{ suggested_message: 'We will look into it.', input_snapshot: JSON.stringify({ sms: { body: 'Why was I charged twice?' } }) }, false],
      [{ suggested_message: 'We will look into it.', detected_intent: 'billing_question' }, false],
    ];
    const seen = async (as) => (await get(as, `/comms/agent-draft?customerId=${customer.id}`)).body.draft?.suggestedMessage || null;
    for (const [i, [fields, shown]] of cases.entries()) {
      await add('agent_decisions', {
        workflow: 'sms_reply', agent_name: 'test', decision_version: '1', source_channel: 'sms', status: 'pending_review',
        customer_id: customer.id, input_snapshot: '{}', created_at: new Date(Date.now() + i * 1000), ...fields,
      });
      expect(await seen('admin')).toBe(fields.suggested_message);
      expect(await seen('technician')).toBe(shown ? fields.suggested_message : null);
    }
  });

  test('one draft opened by its link', async () => {
    const draft = (inbound) => add('message_drafts', { customer_id: customer.id, inbound_message: inbound, draft_response: 'We will look into it.', status: 'pending', intent: 'estimate_clarify' });
    const [plain, bill] = [await draft('Can you come Tuesday?'), await draft('Can I get a refund?')];
    expect((await get('technician', `/drafts/${plain.id}`)).status).toBe(200);
    expect((await get('technician', `/drafts/${bill.id}`)).status).toBe(404);
    expect((await get('admin', `/drafts/${bill.id}`)).status).toBe(200);
  });
});
