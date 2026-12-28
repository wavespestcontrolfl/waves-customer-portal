/**
 * stuck-message-bell-kinds.js against live Postgres: a message marked as taken and never finished rings one bell for the
 * office, a send still running does not, a message that did go out does not, and settling the record clears the bell.
 * Nothing is ever sent. Fixtures only; every row made here is deleted afterwards.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));

const { randomUUID } = require('crypto');
const { etDateString, addETDays } = require('../utils/datetime-et');

const ago = (minutes) => new Date(Date.now() - minutes * 60 * 1000);
const HOURS_AGO = 3 * 60;
const nextWeek = () => etDateString(addETDays(new Date(), 6));

maybeDescribe('bells for messages that were cut off (live Postgres)', () => {
  let db;
  let runAttentionBells;
  let KINDS;
  let customer;
  const made = [];
  const insert = async (table, row) => {
    const [saved] = await db(table).insert(row).returning('*');
    made.unshift([table, saved.id]);
    return saved;
  };
  // The real kind, over this suite's records only.
  const run = (prefix) => {
    const kind = KINDS.find((entry) => entry.prefix === prefix);
    const ours = (id) => made.some(([, madeId]) => String(madeId) === id);
    return runAttentionBells({ kinds: [{
      ...kind,
      load: async () => (await kind.load()).filter(({ id }) => ours(id)),
      settled: async (conn, ids) => new Map([...await kind.settled(conn, ids)].filter(([id]) => ours(id))),
    }] });
  };
  const bell = (key) => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [key]).first();
  const visit = (patch) => insert('scheduled_services', { customer_id: customer.id, scheduled_date: nextWeek(), service_type: 'Pest Control', status: 'confirmed', ...patch });
  const textWentOut = (entryPoint, patch = {}) => insert('messaging_audit_log', {
    to_hash: 'x', to_last4: '0100', customer_id: customer.id, audience: 'customer', purpose: 'billing', channel: 'sms',
    entry_point: entryPoint, body_hash: 'x', sent_at: new Date(), ...patch,
  });

  // Each sender: a record marked at `at`, what settles it, and (for the ones that text) proof the text did go out.
  const SENDERS = [
    ['stuck-invoice-reminder:', "Pat Fixture's bill reminder may not have sent", async (at) => {
      const invoice = await insert('invoices', { token: randomUUID(), invoice_number: `T-${randomUUID().slice(0, 8)}`, customer_id: customer.id, total: 80, status: 'sent' });
      const row = await insert('invoice_followup_sequences', { invoice_id: invoice.id, customer_id: customer.id, status: 'active', step_index: 1, touch_claimed_at: at });
      return { row, settle: () => db('invoices').where({ id: invoice.id }).update({ status: 'paid' }), wentOut: () => textWentOut('invoice_followup_sequence', { invoice_id: invoice.id }) };
    }],
    ['stuck-card-request:', "Pat Fixture's card request may not have sent", async (at) => {
      const row = await visit({ card_link_sent_at: at });
      const request = await insert('appointment_card_requests', { scheduled_service_id: row.id, customer_id: customer.id, status: 'pending', trigger: 'previsit_backstop', token: randomUUID() });
      const wentOut = () => db('appointment_card_requests').where({ id: request.id }).update({ sent_at: at });
      return { row, settle: () => db('scheduled_services').where({ id: row.id }).update({ status: 'cancelled' }), wentOut };
    }],
    ['stuck-balance-reminder:', "Pat Fixture's balance reminder may not have sent", async (at) => {
      const row = await visit({ balance_reminder_sent_at: at });
      return { row, settle: () => db('scheduled_services').where({ id: row.id }).update({ balance_reminder_sent_at: null }), wentOut: () => textWentOut('previsit_balance_reminder') };
    }],
    ['stuck-review-reminder:', "Pat Fixture's review reminder may not have sent", async (at) => {
      const row = await insert('review_requests', { token: randomUUID(), customer_id: customer.id, followup_sent: true, followup_reserved_at: at });
      return { row, settle: () => db('review_requests').where({ id: row.id }).update({ followup_reserved_at: null, followup_delivered_at: new Date() }), wentOut: () => textWentOut('review_request_followup') };
    }],
    ['stuck-moving-text:', "Pat Fixture's moving text may not have sent", async (at) => {
      const row = await insert('customer_moves', { customer_id: customer.id, token: randomUUID(), status: 'submitted', move_out_date: nextWeek(), pause_reminder_at: at });
      return { row, settle: () => db('customer_moves').where({ id: row.id }).update({ pause_reminder_sent: false }), wentOut: () => textWentOut('moving_address_reminder') };
    }],
    ['stuck-estimate-email:', "Pat Fixture's follow-up email may not have sent", async (at) => {
      const estimate = await insert('estimates', { customer_id: customer.id, customer_name: 'Pat Fixture', address: '1 Test Way', status: 'sent' });
      const row = await insert('estimate_second_look_sends', { estimate_id: estimate.id, customer_email: 'pat@example.com', batch_key: randomUUID(), status: 'claimed', updated_at: at });
      return { row, settle: () => db('estimates').where({ id: estimate.id }).update({ status: 'declined' }) };
    }],
    ['stuck-lead-email:', "Pat Fixture's follow-up email may not have sent", async (at) => {
      const lead = await insert('leads', { first_name: 'Pat', last_name: 'Fixture', status: 'new' });
      const row = await insert('lead_followup_winback_sends', { lead_id: lead.id, recipient_email: `${randomUUID()}@example.com`, batch_key: randomUUID(), status: 'claimed', updated_at: at });
      return { row, settle: () => db('leads').where({ id: lead.id }).update({ converted_at: new Date() }) };
    }],
    ['stuck-payment-call:', "Pat Fixture's late payment call did not finish", async (at) => {
      const row = await insert('collection_cases', { customer_id: customer.id, idempotency_key: randomUUID(), current_state: 'dialing', updated_at: at });
      return { row, settle: () => db('collection_cases').where({ id: row.id }).update({ current_state: 'proposed' }) };
    }],
    ['stuck-document-reminder:', "check Pat Fixture's document reminder", async (at) => {
      const contract = await insert('customer_contracts', { customer_id: customer.id, contract_type: 'document_template', title: 'Sample', status: 'sent' });
      const event = (type, metadata, when) => insert('customer_contract_events', { contract_id: contract.id, customer_id: customer.id, event_type: type, metadata: JSON.stringify(metadata), created_at: when });
      const row = await event('reminder_claimed', { reminderOffsetDays: 3 }, at);
      await event('share_link_created', { action: 'reminder' }, new Date(at.getTime() + 1000));
      return { row, settle: () => db('customer_contracts').where({ id: contract.id }).update({ status: 'signed' }), wentOut: () => event('reminder_sent', { reminderOffsetDays: 3 }, new Date()) };
    }],
    ['stuck-renewal-text:', "Pat Fixture's renewal card text may not have sent", async (at) => {
      const row = await insert('sms_log', {
        customer_id: customer.id, direction: 'outbound', from_phone: 'billing-text-claim', to_phone: '+15555557301', message_body: '',
        message_type: 'billing_text_leg_claim', status: 'sending', created_at: at,
        metadata: JSON.stringify({ billing_text_leg_claim: true, notificationEventKey: `termite_annual_renewal_charge_failed:${randomUUID()}` }),
      });
      return { row, settle: () => db('sms_log').where({ id: row.id }).update({ metadata: db.raw("metadata || '{\"release_pending\": true}'::jsonb") }) };
    }],
  ];

  beforeAll(() => {
    db = require('../models/db');
    ({ runAttentionBells } = require('../services/attention-bells'));
    ({ KINDS } = require('../services/attention-bell-kinds'));
  });
  beforeEach(async () => { customer = await insert('customers', { first_name: 'Pat', last_name: 'Fixture', phone: '+15555557301', active: true }); });
  afterEach(async () => {
    await db('notifications').whereRaw("split_part(metadata->>'dedupeKey', ':', 2) = ANY(?::text[])", [made.map(([, id]) => String(id))]).del();
    for (const [table, id] of made.splice(0)) await db(table).where({ id }).del();
  });
  afterAll(() => db.destroy());

  test.each(SENDERS)('%s rings once, keeps standing, and clears when the record is settled', async (prefix, words, make) => {
    const { row, settle } = await make(ago(HOURS_AGO));
    await run(prefix);
    const opened = await bell(`${prefix}${row.id}`);
    expect(opened.title).toContain(words);
    expect(opened.done_at).toBeNull();
    await run(prefix);
    expect(await bell(`${prefix}${row.id}`)).toMatchObject({ id: opened.id, done_at: null });
    await settle();
    await run(prefix);
    expect((await bell(`${prefix}${row.id}`)).done_at).not.toBeNull();
    expect(require('../services/messaging/send-customer-message').sendCustomerMessage).not.toHaveBeenCalled();
  });

  test.each(SENDERS)('%s stays quiet for a send still running', async (prefix, _words, make) => {
    const { row } = await make(ago(5));
    await run(prefix);
    expect(await bell(`${prefix}${row.id}`)).toBeUndefined();
  });

  test.each(SENDERS)('%s stays quiet for a send cut off more than a week ago', async (prefix, _words, make) => {
    const { row } = await make(ago(9 * 24 * 60));
    await run(prefix);
    expect(await bell(`${prefix}${row.id}`)).toBeUndefined();
  });

  test.each(SENDERS.filter(([prefix]) => !/estimate-email|lead-email|payment-call|renewal-text/.test(prefix)))('%s stays quiet when the message did go out', async (prefix, _words, make) => {
    const { row, wentOut } = await make(ago(HOURS_AGO));
    await wentOut();
    await run(prefix);
    expect(await bell(`${prefix}${row.id}`)).toBeUndefined();
  });

  test('a bell still standing after the look-back closes only when its record is settled', async () => {
    const [prefix, , make] = SENDERS.find(([key]) => key === 'stuck-review-reminder:');
    const { row, settle } = await make(ago(HOURS_AGO));
    await run(prefix);
    await db('review_requests').where({ id: row.id }).update({ followup_reserved_at: ago(9 * 24 * 60) });
    await run(prefix);
    expect((await bell(`${prefix}${row.id}`)).done_at).toBeNull();
    await settle();
    await run(prefix);
    expect((await bell(`${prefix}${row.id}`)).done_at).not.toBeNull();
  });
});
