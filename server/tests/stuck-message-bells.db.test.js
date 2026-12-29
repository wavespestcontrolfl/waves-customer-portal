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
const { acceptedOnboardingKey } = require('../services/estimate-accepted-email');
const { CONSENT_VERSION } = require('../services/payment-method-consent-text');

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

  const emailWentOut = (patch) => insert('email_messages', { provider: 'sendgrid', template_key: 'test', recipient_type: 'customer', recipient_email_snapshot: 'pat@example.com', status: 'delivered', sent_at: new Date(), ...patch });
  const overdueRecurringBill = async () => {
    const past = await visit({ scheduled_date: etDateString(addETDays(new Date(), -30)), status: 'completed', is_recurring: true });
    return insert('invoices', { token: randomUUID(), invoice_number: `T-${randomUUID().slice(0, 8)}`, customer_id: customer.id, scheduled_service_id: past.id, total: 80, status: 'sent', due_date: etDateString(addETDays(new Date(), -20)) });
  };

  const cutOffCopy = async (at, patch = {}, acceptancePatch = {}) => {
    const estimate = await insert('estimates', { customer_id: customer.id, customer_name: 'Pat Fixture', address: '1 Test Way', status: 'accepted' });
    const acceptance = await insert('estimate_acceptances', { estimate_id: estimate.id, customer_id: customer.id, terms_version: 'test', terms_text: 'test', accepted_at: at, ...acceptancePatch });
    const key = acceptedOnboardingKey(estimate.id, acceptance.id);
    const row = await emailWentOut({ idempotency_key: key, status: 'queued', sent_at: null, queued_at: at, send_attempt_token: 't1', provider_handoff_phase: 'started', provider_handoff_attempt_token: 't1', ...patch });
    return { row, acceptance, key };
  };

  // Each sender: a record marked at `at`, what settles it, and (for the ones that text) proof the text did go out.
  const SENDERS = [
    ['stuck-invoice-reminder:', "Pat Fixture's bill reminder may not have sent", async (at) => {
      const invoice = await insert('invoices', { token: randomUUID(), invoice_number: `T-${randomUUID().slice(0, 8)}`, customer_id: customer.id, total: 80, status: 'sent' });
      const row = await insert('invoice_followup_sequences', { invoice_id: invoice.id, customer_id: customer.id, status: 'active', step_index: 1, touch_claimed_at: at });
      return { row, settle: () => db('invoices').where({ id: invoice.id }).update({ status: 'paid' }), wentOut: () => textWentOut('invoice_followup_sequence', { invoice_id: invoice.id }), emailed: () => emailWentOut({ idempotency_key: `invoice_followup_email:${invoice.id}:day_7` }) };
    }],
    ['stuck-card-request:', "Pat Fixture's card request may not have sent", async (at) => {
      const row = await visit({ card_link_sent_at: at });
      const request = await insert('appointment_card_requests', { scheduled_service_id: row.id, customer_id: customer.id, status: 'pending', trigger: 'previsit_backstop', token: randomUUID() });
      const wentOut = () => db('appointment_card_requests').where({ id: request.id }).update({ sent_at: at });
      return { row, settle: () => db('scheduled_services').where({ id: row.id }).update({ status: 'cancelled' }), wentOut };
    }],
    ['stuck-balance-reminder:', "Pat Fixture's balance reminder may not have sent", async (at) => {
      const bill = await overdueRecurringBill();
      const row = await visit({ balance_reminder_sent_at: at, is_recurring: true });
      // Paying clears it: the visit keeps its mark.
      const settle = () => db('invoices').where({ id: bill.id }).update({ status: 'paid' });
      return { row, settle, wentOut: (id = row.id) => textWentOut('previsit_balance_reminder', { metadata: { scheduled_service_id: id } }), emailed: () => emailWentOut({ idempotency_key: `billing.previsit_balance:${row.id}` }) };
    }],
    ['stuck-review-reminder:', "Pat Fixture's review reminder may not have sent", async (at) => {
      const row = await insert('review_requests', { token: randomUUID(), customer_id: customer.id, followup_sent: true, followup_reserved_at: at });
      return { row, settle: () => db('review_requests').where({ id: row.id }).update({ followup_reserved_at: null, followup_delivered_at: new Date() }), wentOut: (id = row.id) => textWentOut('review_request_followup', { metadata: { review_request_id: id } }) };
    }],
    ['stuck-moving-text:', "Pat Fixture's moving text may not have sent", async (at) => {
      const row = await insert('customer_moves', { customer_id: customer.id, token: randomUUID(), status: 'submitted', move_out_date: nextWeek(), pause_reminder_at: at });
      return { row, settle: () => db('customer_moves').where({ id: row.id }).update({ pause_reminder_sent: false }), wentOut: (id = row.id) => textWentOut('moving_address_reminder', { metadata: { move_id: id } }) };
    }],
    ['stuck-estimate-email:', "Pat Fixture's follow-up email may not have sent", async (at) => {
      const estimate = await insert('estimates', { customer_id: customer.id, customer_name: 'Pat Fixture', address: '1 Test Way', status: 'sent' });
      const row = await insert('estimate_second_look_sends', { estimate_id: estimate.id, customer_email: 'pat@example.com', batch_key: randomUUID(), status: 'claimed', updated_at: at });
      return { row, emailed: () => emailWentOut({ idempotency_key: `estimate_second_look:${row.batch_key}:${estimate.id}` }), settle: () => db('estimates').where({ id: estimate.id }).update({ status: 'declined' }) };
    }],
    ['stuck-accepted-copy:', "Pat Fixture's acceptance email may not have sent", async (at) => {
      const { row, acceptance, key } = await cutOffCopy(at);
      return { row, emailed: () => emailWentOut({ idempotency_key: `${key}:2026-01-02` }), settle: () => db('estimate_acceptances').where({ id: acceptance.id }).update({ copy_emailed_at: new Date() }) };
    }],
    ['stuck-lead-email:', "Pat Fixture's follow-up email may not have sent", async (at) => {
      const lead = await insert('leads', { first_name: 'Pat', last_name: 'Fixture', status: 'new' });
      const row = await insert('lead_followup_winback_sends', { lead_id: lead.id, recipient_email: `${randomUUID()}@example.com`, batch_key: randomUUID(), status: 'claimed', updated_at: at });
      return { row, emailed: () => emailWentOut({ idempotency_key: `lead_followup_winback:${row.batch_key}:${lead.id}` }), settle: () => db('leads').where({ id: lead.id }).update({ converted_at: new Date() }) };
    }],
    ['stuck-payment-call:', "Pat Fixture's late payment call did not finish", async (at) => {
      const bill = await overdueRecurringBill();
      const row = await insert('collection_cases', { customer_id: customer.id, idempotency_key: randomUUID(), current_state: 'dialing', updated_at: at, eligible_invoice_ids: JSON.stringify([bill.id]) });
      return { row, settle: () => db('invoices').where({ id: bill.id }).update({ status: 'paid' }) };
    }],
    ['stuck-document-reminder:', "check Pat Fixture's document reminder", async (at) => {
      const contract = await insert('customer_contracts', { customer_id: customer.id, contract_type: 'document_template', title: 'Sample', status: 'sent' });
      const event = (type, metadata, when) => insert('customer_contract_events', { contract_id: contract.id, customer_id: customer.id, event_type: type, metadata: JSON.stringify(metadata), created_at: when });
      const row = await event('reminder_claimed', { reminderOffsetDays: 3 }, at);
      await event('share_link_created', { action: 'reminder' }, new Date(at.getTime() + 1000));
      return { row, settle: () => db('customer_contracts').where({ id: contract.id }).update({ status: 'signed' }), wentOut: (id = contract.id) => textWentOut('document_request_manual_reminder', { metadata: { contractId: id } }), emailed: () => emailWentOut({ trigger_event_id: `customer_contract:${contract.id}` }) };
    }],
    ['stuck-renewal-text:', "Pat Fixture's renewal card text may not have sent", async (at) => {
      const term = await insert('annual_prepay_terms', { customer_id: customer.id, status: 'payment_pending', term_start: nextWeek(), term_end: etDateString(addETDays(new Date(), 370)) });
      const key = `termite_annual_renewal_charge_failed:${term.id}`;
      const row = await insert('sms_log', {
        customer_id: customer.id, direction: 'outbound', from_phone: 'billing-text-claim', to_phone: '+15555557301', message_body: '',
        message_type: 'billing_text_leg_claim', status: 'sending', created_at: at,
        metadata: JSON.stringify({ billing_text_leg_claim: true, notificationEventKey: key }),
      });
      const wentOut = () => insert('sms_log', {
        customer_id: customer.id, direction: 'outbound', from_phone: '+15555557300', to_phone: '+15555557301', message_body: 'x', status: 'delivered',
        twilio_sid: `SM${randomUUID()}`, metadata: JSON.stringify({ billingDeliveryLeg: 'sms', notificationEventKey: key }),
      });
      return { row, term, wentOut, settle: () => db('sms_log').where({ id: row.id }).update({ metadata: db.raw("metadata || '{\"release_pending\": true}'::jsonb") }) };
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

  test.each(SENDERS.filter(([prefix]) => !/estimate-email|accepted-copy|lead-email|payment-call/.test(prefix)))('%s stays quiet when the message did go out', async (prefix, _words, make) => {
    const { row, wentOut } = await make(ago(HOURS_AGO));
    await wentOut();
    await run(prefix);
    expect(await bell(`${prefix}${row.id}`)).toBeUndefined();
  });

  const BY_EMAIL = /invoice-reminder|balance-reminder|estimate-email|accepted-copy|lead-email|document-reminder/;
  test.each(SENDERS.filter(([prefix]) => BY_EMAIL.test(prefix)))('%s stays quiet when it did go out by email', async (prefix, _words, make) => {
    const { row, emailed } = await make(ago(HOURS_AGO));
    await emailed();
    await run(prefix);
    expect(await bell(`${prefix}${row.id}`)).toBeUndefined();
  });

  test('a card request stays quiet, and its bell clears, once the customer has a card saved', async () => {
    const [prefix, , make] = SENDERS.find(([key]) => key === 'stuck-card-request:');
    const { row } = await make(ago(HOURS_AGO));
    await run(prefix);
    expect((await bell(`${prefix}${row.id}`)).done_at).toBeNull();
    const pm = `pm_${randomUUID()}`;
    await insert('payment_methods', { customer_id: customer.id, processor: 'stripe', method_type: 'card', stripe_payment_method_id: pm, card_brand: 'visa', last_four: '4242', exp_month: '12', exp_year: '2099' });
    await insert('payment_method_consents', { customer_id: customer.id, stripe_payment_method_id: pm, source: 'portal_add_card', consent_text_version: CONSENT_VERSION, consent_text_snapshot: 'test' });
    await run(prefix);
    expect((await bell(`${prefix}${row.id}`)).done_at).not.toBeNull();
  });

  test.each([
    ['rated the visit', (row) => db('review_requests').where({ id: row.id }).update({ rated_at: new Date() })],
    ['already left a review', () => db('customers').where({ id: customer.id }).update({ has_left_google_review: true })],
  ])('a review reminder stays quiet when the customer %s', async (_what, change) => {
    const [prefix, , make] = SENDERS.find(([key]) => key === 'stuck-review-reminder:');
    const { row } = await make(ago(HOURS_AGO));
    await change(row);
    await run(prefix);
    expect(await bell(`${prefix}${row.id}`)).toBeUndefined();
  });

  test.each([
    ['never reached the email provider (the daily run sends it)', { provider_handoff_phase: 'pending' }, {}],
    ['is still being retried', { status: 'failed', provider_retry_count: 1, provider_retry_next_at: new Date() }, {}],
    ['was already raised with the office', {}, { copy_escalated_at: new Date() }],
  ])('an accepted terms email stays quiet when it %s', async (_what, patch, acceptancePatch) => {
    const { row } = await cutOffCopy(ago(HOURS_AGO), patch, acceptancePatch);
    await run('stuck-accepted-copy:');
    expect(await bell(`stuck-accepted-copy:${row.id}`)).toBeUndefined();
  });

  // A customer with two visits, documents, moves or asks: a text about the other one proves nothing about this one.
  test.each(SENDERS.filter(([prefix]) => /balance-reminder|review-reminder|moving-text|document-reminder/.test(prefix)))('%s still rings when the text that went out was about another record', async (prefix, _words, make) => {
    const { row, wentOut } = await make(ago(HOURS_AGO));
    await wentOut(randomUUID());
    await run(prefix);
    expect((await bell(`${prefix}${row.id}`)).done_at).toBeNull();
  });

  test.each([
    ['stuck-moving-text:', 'the new address is in', ({ row }) => db('customer_moves').where({ id: row.id }).update({ normalized_address: JSON.stringify({ line1: '2 Test Way' }) })],
    ['stuck-document-reminder:', 'the document records it as sent', ({ row }) => insert('customer_contract_events', { contract_id: row.contract_id, customer_id: customer.id, event_type: 'reminder_sent', metadata: '{}' })],
    ['stuck-renewal-text:', 'the renewal is paid or dropped', ({ term }) => db('annual_prepay_terms').where({ id: term.id }).update({ status: 'active' })],
    ['stuck-estimate-email:', 'the estimate has expired', ({ row }) => db('estimates').where({ id: row.estimate_id }).update({ expires_at: ago(5) })],
    ['stuck-lead-email:', 'staff closed the lead', ({ row }) => db('leads').where({ id: row.lead_id }).update({ status: 'lost', lost_reason: 'price' })],
  ])('%s clears once %s', async (prefix, _what, change) => {
    const made = await SENDERS.find(([key]) => key === prefix)[2](ago(HOURS_AGO));
    await run(prefix);
    expect((await bell(`${prefix}${made.row.id}`)).done_at).toBeNull();
    await change(made);
    await run(prefix);
    expect((await bell(`${prefix}${made.row.id}`)).done_at).not.toBeNull();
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
