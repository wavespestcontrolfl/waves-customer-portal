// The owner's list between stops, read from a real database.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const crypto = require('crypto');
const { testPhone } = require('./helpers/test-phone');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('list between stops', () => {
  const { listBetweenStops } = require('../services/between-stops');
  const db = require('../models/db');
  const tag = crypto.randomUUID().slice(0, 8);
  const gate = process.env.GATE_OFFICE_CHAT;
  const made = { drafts: [], notes: [], estimates: [] };
  let tech;
  let customer;

  const mine = (items) => items.filter((item) => [...made.drafts, ...made.notes, ...made.estimates, ...(made.asks || [])].includes(item.id));
  const list = async (options) => {
    const { items, failed } = await listBetweenStops(options);
    expect(failed).toEqual([]);
    return mine(items);
  };
  const insert = async (table, key, row) => {
    const [{ id }] = await db(table).insert(row).returning('id');
    (made[key] ||= []).push(id);
    return id;
  };
  const ask = (body, at) => insert('staff_chat_messages', 'asks', {
    technician_id: tech.id, sender: 'technician', sender_id: tech.id, client_id: crypto.randomUUID(), body, created_at: at,
  });

  beforeAll(async () => {
    process.env.GATE_OFFICE_CHAT = 'true';
    [tech] = await db('technicians').insert({ name: `Sam ${tag}`, role: 'technician', email: `${tag}@staff.test`, active: true }).returning('*');
    [customer] = await db('customers').insert({ first_name: 'Robin', last_name: 'Sample', phone: testPhone() }).returning('*');
  });
  afterAll(async () => {
    if (gate === undefined) delete process.env.GATE_OFFICE_CHAT; else process.env.GATE_OFFICE_CHAT = gate;
    await db('staff_chat_messages').where({ technician_id: tech.id }).del();
    await db('message_drafts').whereIn('id', made.drafts).del();
    await db('notifications').whereIn('id', made.notes).del();
    await db('estimates').whereIn('id', made.estimates).del();
    await db('customers').where({ id: customer.id }).del();
    await db('technicians').where({ id: tech.id }).del();
    await db.destroy();
  });

  test("a technician's newest question waits until it has an answer, for the owner only", async () => {
    await ask('Older question', new Date(Date.now() - 60_000));
    const id = await ask('Can I treat the shed?', new Date());
    expect(await list({ fullAccess: true })).toEqual([
      { kind: 'question', id, technicianId: tech.id, name: tech.name, text: 'Can I treat the shed?' },
    ]);
    expect(await list({ fullAccess: false })).toEqual([]);
    await db('staff_chat_messages').insert({
      technician_id: tech.id, sender: 'owner', sender_id: tech.id, client_id: crypto.randomUUID(), body: 'Yes', reply_to_id: id,
    });
    expect(await list({ fullAccess: true })).toEqual([]);
  });

  test('every text waiting for a yes is listed, except campaigns', async () => {
    const draft = { customer_id: customer.id, status: 'pending', intent: 'photo_triage', inbound_message: 'What is this bug?', draft_response: 'That is a palmetto bug.' };
    const id = await insert('message_drafts', 'drafts', draft);
    const asking = await insert('message_drafts', 'drafts', { ...draft, intent: 'estimate_clarify', inbound_message: null });
    const sent = await insert('message_drafts', 'drafts', draft);
    await db('message_drafts').where({ id: sent }).update({ status: 'approved' });
    await insert('message_drafts', 'drafts', { ...draft, campaign_type: 'upsell' });
    const item = { kind: 'text', id, name: 'Robin S.', asked: 'What is this bug?', text: 'That is a palmetto bug.' };
    expect(await list()).toEqual([item, { ...item, id: asking, asked: '' }]);
    await db('message_drafts').whereIn('id', made.drafts).del();
  });

  test('an open failed payment carries its invoice, and a closed one is gone', async () => {
    const invoice = crypto.randomUUID();
    const row = {
      recipient_type: 'admin', category: 'payment', title: "Billing — Robin Sample's $84.00 payment failed", body: 'The card expired.',
      link: `/admin/invoices?invoice=${invoice}`, metadata: JSON.stringify({ triggerKey: 'payment_failed' }),
    };
    const id = await insert('notifications', 'notes', row);
    await insert('notifications', 'notes', { ...row, done_at: new Date() });
    expect(await list()).toEqual([
      { kind: 'payment', id, title: "Robin Sample's $84.00 payment failed", text: 'The card expired.', invoiceId: invoice, link: row.link },
    ]);
    await db('notifications').where({ id }).update({ link: `/admin/customers?customerId=${customer.id}` });
    expect((await list())[0].invoiceId).toBeNull();
    await db('notifications').whereIn('id', made.notes).del();
  });

  test('a written, unsent quote shows its price', async () => {
    const quote = {
      customer_name: 'Alex Sample', status: 'draft', source: 'estimator_engine', service_interest: 'Quarterly Pest', monthly_total: 39, onetime_total: 99.5,
      token: `between-${tag}`,
    };
    const id = await insert('estimates', 'estimates', quote);
    await insert('estimates', 'estimates', { ...quote, status: 'sent', token: `between-sent-${tag}` });
    expect(await list()).toEqual([{ kind: 'quote', id, name: 'Alex S.', service: 'Quarterly Pest', text: '$39 a month, $99.50 one time' }]);
  });
});
