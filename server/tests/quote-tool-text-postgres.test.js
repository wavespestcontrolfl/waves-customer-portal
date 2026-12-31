// The website quote tool's text waits 10 minutes and goes only to a person who
// left (owner 2026-12-21: "why would they get this ... if they booked an appt? or
// added a card, etc?"), against real PostgreSQL: the migrated schema, synthetic
// rows, one rolled-back transaction per test. The provider is a stand-in that runs
// the real last check. No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
process.env.ESTIMATE_HANDOFF_SECRET = process.env.ESTIMATE_HANDOFF_SECRET || 'quote-text-handoff-secret';
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'),
  sendCustomerMessage: jest.fn(),
}));

const { createHash, randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { withdrawFlaggedPublications } = require('../services/website-quote-withdrawal');
const { mintEstimateHandoffToken } = require('../utils/estimate-handoff-token');
const { bookingStarted, processWizardTexts, waitAgain, wizardPriceShown } = require('../services/quote-tool-text');

const MINUTE = 60000;
const GATE = 'GATE_QUOTE_TOOL_TEXT_SINCE';
const SID = `SM${'a'.repeat(32)}`;

postgres('the quote tool text, ten minutes later (live Postgres)', () => {
  jest.setTimeout(60000);
  let database;
  let trx;
  let digits;
  let phone;
  let customerId;
  let leadId;
  let quoteId;
  let sent;
  let beforeProvider;
  let atProvider;
  const gateBefore = process.env[GATE];

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    // This worktree's OWN QA database, never another checkout's, or CI's database.
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  afterAll(async () => {
    if (gateBefore === undefined) delete process.env[GATE]; else process.env[GATE] = gateBefore;
    await database?.destroy();
  });

  const estimate = async (fields = {}) => {
    const [row] = await trx('estimates').insert({
      customer_id: customerId, customer_phone: phone, customer_name: 'Sam Sample', address: '12 Sample St, Parrish, FL 34219',
      status: 'sent', source: 'quote_wizard', monthly_total: 36, annual_total: 432, created_at: new Date(), ...fields,
    }).returning('id');
    return row.id;
  };
  const priceShown = (over = {}) => wizardPriceShown({
    to: phone, firstName: 'Sam', serviceLabel: 'Pest Control',
    link: 'https://portal.wavespestcontrol.com/estimate/token?website=1', published: true, leadId, estimateId: quoteId, ...over,
  });
  const run = (minutes = 10.1) => processWizardTexts(new Date(Date.now() + minutes * MINUTE));
  const row = () => trx('quote_wizard_texts').where({ phone_digits: digits }).first();

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    process.env[GATE] = '2026-12-01T00:00:00Z';
    digits = testPhone().slice(2);
    phone = `+1${digits}`;
    leadId = randomUUID();
    [{ id: customerId }] = await trx('customers').insert({ first_name: 'Sam', last_name: 'Sample', phone }).returning('id');
    await trx('leads').insert({
      id: leadId, status: 'new', lead_type: 'quote_wizard', first_name: 'Sam', last_name: 'Sample', phone, customer_id: customerId,
    });
    quoteId = await estimate();
    sent = [];
    beforeProvider = async () => {};
    atProvider = async () => {};
    sendCustomerMessage.mockReset().mockImplementation(async (input) => {
      await beforeProvider();
      let verdict = { ok: false, code: 'SMS_HANDOFF_CHECK_FAILED' };
      await input.withSmsHandoff(async (held) => {
        verdict = await input.providerPreSendCheck({ dbi: held });
        if (!verdict.ok) return;
        await atProvider();
        sent.push(input);
      }).catch(() => {});
      if (!verdict.ok) return { sent: false, blocked: true, code: verdict.code, deliveryOutcome: 'not_sent' };
      return { sent: true, providerMessageId: SID, deliveryOutcome: 'accepted' };
    });
  });
  afterEach(async () => { if (!trx.isCompleted()) await trx.rollback(); });

  test('nothing goes when the price shows; ten minutes later one text goes, once', async () => {
    await priceShown();
    expect(sent).toHaveLength(0);
    expect(await run(9)).toEqual({});
    expect(await run()).toEqual({ sent: 1 });
    expect(await run(12)).toEqual({});
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatch(/^Hi Sam, your Waves quote for Pest Control is ready\.\n\nPick a time: \S+\n\nReply STOP to opt out\.$/);
    expect(sent[0].body).not.toContain('$');
    expect(await row()).toMatchObject({ outcome: 'sent', twilio_sid: SID });
  });

  // Each of these alone is the only thing that differs from the text that goes above.
  const visit = (fields = {}) => trx('scheduled_services').insert({
    customer_id: customerId, scheduled_date: '2027-01-04', service_type: 'Pest Control', status: 'pending', ...fields,
  });
  const text = (fields) => trx('sms_log').insert({ message_body: 'Hi', from_phone: '+19415550000', to_phone: '+19415550000', ...fields });
  const email = (fields) => trx('emails').insert({
    gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'office@example.com', received_at: new Date(), ...fields,
  });
  const portalMessage = async (fields) => {
    const [thread] = await trx('conversations').insert({ channel: 'portal', customer_id: customerId }).returning('id');
    await trx('messages').insert({ conversation_id: thread.id, channel: 'portal', direction: 'inbound', author_type: 'customer', body: 'Hi', ...fields });
  };
  const otherLead = (fields) => trx('leads').insert({ status: 'new', first_name: 'Sam', last_name: 'Sample', phone, ...fields });
  const STOPS = [
    ['they emailed us, matched to their record', 'emailed', () => email({ from_address: 'other@example.com', customer_id: customerId })],
    ['they emailed us from the address on the quote', 'emailed', async () => {
      await trx('estimates').where({ id: quoteId }).update({ customer_email: 'Sam@Example.com' });
      await email({ from_address: 'sam@example.com' });
    }],
    ['staff emailed the address on the lead', 'emailed', async () => {
      await trx('leads').where({ id: leadId }).update({ email: 'sam@example.com' });
      await email({ to_address: 'Sam Sample <Sam@example.com>' });
    }],
    ['they wrote in the portal', 'they_messaged', () => portalMessage()],
    ['they used the portal chat', 'they_messaged', () => trx('portal_chat_requests')
      .insert({ request_id: randomUUID(), customer_id: customerId, channel_identifier: 'c', scope_key: 's', message_hash: 'h' })],
    ['they sent the form after the price', 'they_asked', () => otherLead({ lead_type: 'form_submission', created_at: new Date(Date.now() + 1000) })],
    ['they reached us another way', 'they_asked', () => otherLead({ lead_type: 'voicemail' })],
    ['a visit is booked', 'booked', () => visit()],
    ['a visit was booked and cancelled', 'booked', () => visit({ status: 'cancelled' })],
    ['a time is held on the quote page', 'booked', () => visit({ customer_id: null, source_estimate_id: quoteId, reservation_expires_at: new Date(Date.now() + 15 * MINUTE) })],
    ['the quote is accepted', 'quote_closed', () => trx('estimates').where({ id: quoteId }).update({ status: 'accepted' })],
    ['the quote is declined', 'quote_closed', () => trx('estimates').where({ id: quoteId }).update({ status: 'declined' })],
    ['the quote is archived', 'quote_closed', () => trx('estimates').where({ id: quoteId }).update({ archived_at: new Date() })],
    ['the address is on hold', 'quote_closed', () => trx('estimates').where({ id: quoteId }).update({ estimate_data: JSON.stringify({ addressUnverified: true }) })],
    ['a county flag on the address is on the lead only', 'quote_closed', () => trx('leads').where({ id: leadId })
      .update({ extracted_data: JSON.stringify({ address_unverified: { reason: 'synthetic' } }) })],
    ['the office corrected the phone on the lead', 'phone_changed', () => trx('leads').where({ id: leadId }).update({ phone: '+19415550199' })],
    ['the office took the phone off the customer', 'phone_changed', () => trx('customers').where({ id: customerId }).update({ phone: '' })],
    ['the customer was deleted', 'phone_changed', () => trx('customers').where({ id: customerId }).update({ deleted_at: new Date() })],
    ['a visit is booked and still carries its old hold time', 'booked', () => visit({ reservation_expires_at: new Date(Date.now() - MINUTE) })],
    ['the booking page was started from this quote with another phone', 'checkout_started', () => trx('booking_intents')
      .insert({ phone: '9415550199', session_id: randomUUID(), pricing_estimate_id: quoteId, last_activity_at: new Date() })],
    ['staff sent a follow-up from the quote', 'staff_contact', () => text({ direction: 'outbound', to_phone: phone, status: 'sent', message_type: 'estimate_followup_manual' })],
    ['an existing customer sent the form after the price', 'they_asked', () => trx('customer_interactions')
      .insert({ customer_id: customerId, interaction_type: 'note', subject: 'Form submission (existing customer)', created_at: new Date(Date.now() + 1000) })],
    ['they said "no texts" on a call long ago', 'opted_out', () => trx('call_log').insert({
      direction: 'inbound', from_phone: phone, to_phone: '+19415550000', twilio_call_sid: `CA${randomUUID().replaceAll('-', '')}`, created_at: new Date('2026-06-01'),
      v2_extraction_status: 'valid', ai_extraction_enriched: JSON.stringify({ consent: { sms_declined: true } }),
    })],
    ['texts are switched off on the customer', 'opted_out', () => trx('notification_prefs')
      .insert({ customer_id: customerId, sms_enabled: false }).onConflict('customer_id').merge({ sms_enabled: false })],
    ['the lead agent already wrote to them', 'staff_contact', () => text({ direction: 'outbound', to_phone: phone, status: 'sent', message_type: 'lead_response' })],
    ['the same text went at once, before the switch', 'already_texted', () => trx('messaging_audit_log').insert({
      to_hash: 'synthetic', to_last4: '0000', lead_id: leadId, audience: 'lead', purpose: 'conversational', channel: 'sms',
      entry_point: 'public_quote_booking_sms', body_hash: 'synthetic', sent_at: new Date(),
    })],
    ['the same text went to this number, and the lead has another phone since', 'already_texted', async () => {
      const [other] = await trx('leads').insert({ status: 'new', lead_type: 'quote_wizard', phone: '+19415550177' }).returning('id');
      await trx('messaging_audit_log').insert({
        to_hash: createHash('sha256').update(phone).digest('hex'), to_last4: '0000', lead_id: other.id, audience: 'lead', purpose: 'conversational', channel: 'sms',
        entry_point: 'public_quote_booking_sms', body_hash: 'synthetic', sent_at: new Date(),
      });
    }],
    ['a held time ran out a minute ago and can still be confirmed', 'checkout_started', () => visit({
      customer_id: null, source_estimate_id: quoteId, reservation_expires_at: new Date(Date.now() - MINUTE),
    })],
    ['the card step was reached for another property on the same quote page', 'checkout_started', async () => {
      const groupId = randomUUID();
      await trx('estimates').where({ id: quoteId }).update({ estimate_group_id: groupId });
      const sibling = await estimate({ estimate_group_id: groupId, customer_phone: '+19415550188', created_at: new Date(Date.now() - 60 * MINUTE) });
      await trx('estimate_checkout_events').insert({ estimate_id: sibling, kind: 'recurring_card' });
    }],
    ['staff emailed the same quote again', 'staff_contact', () => trx('estimates').where({ id: quoteId })
      .update({ estimate_data: JSON.stringify({ deliveryState: { lastDeliveredAt: new Date().toISOString() } }) })],
    ['staff logged a follow-up on the quote', 'staff_contact', () => trx('estimates').where({ id: quoteId }).update({ last_follow_up_at: new Date() })],
    ['the office corrected the phone on the customer', 'phone_changed', () => trx('customers').where({ id: customerId }).update({ phone: '+19415550199' })],
    ['staff changed something on the lead', 'staff_contact', () => trx('lead_activities').insert({ lead_id: leadId, activity_type: 'updated', description: 'Lead updated: notes', performed_by: 'Staff' })],
    ['staff sent an older quote', 'other_quote', async () => {
      const older = await estimate({ source: 'lead_webhook', status: 'draft', created_at: new Date(Date.now() - 60 * MINUTE) });
      await trx('estimates').where({ id: older }).update({ status: 'sent', sent_at: new Date(Date.now() + 1000) });
    }],
    ['staff are sending an older quote now', 'other_quote', () => estimate({ status: 'sending', created_at: new Date(Date.now() - 60 * MINUTE) })],
    ['the quote now names another phone', 'quote_closed', () => trx('estimates').where({ id: quoteId }).update({ customer_phone: '+19415550199' })],
    ['the card step was reached', 'checkout_started', () => trx('estimate_checkout_events').insert({ estimate_id: quoteId, kind: 'recurring_card' })],
    ['the booking page was started', 'checkout_started', () => trx('booking_intents').insert({ phone: digits, session_id: randomUUID(), last_activity_at: new Date() })],
    ['a card is saved', 'card_added', () => trx('payment_methods').insert({ customer_id: customerId })],
    ['a card is held for the visit', 'card_added', () => trx('estimate_card_holds').insert({ estimate_id: quoteId })],
    ['a payment was made', 'paid', () => trx('payments').insert({ customer_id: customerId, payment_date: '2026-12-22', amount: 108, status: 'paid' })],
    ['a deposit was paid', 'paid', () => trx('estimate_deposits').insert({ estimate_id: quoteId, amount: 49, stripe_payment_intent_id: `pi_${digits}` })],
    ['the phone opted out', 'opted_out', () => trx('messaging_suppression').insert({ phone, reason: 'opt_out_keyword', active: true })],
    ['they texted us', 'they_texted', () => text({ direction: 'inbound', from_phone: phone, status: 'received' })],
    ['they asked for a change or a callback on the quote page', 'they_asked', () => trx('service_requests')
      .insert({ customer_id: customerId, estimate_id: quoteId, category: 'estimate', subject: 'Call me' })],
    ['they asked for something in the portal', 'they_asked', () => trx('service_requests')
      .insert({ customer_id: customerId, category: 'other', subject: 'A question' })],
    ['they said they are still deciding', 'they_asked', () => trx('activity_log')
      .insert({ customer_id: customerId, estimate_id: quoteId, action: 'estimate_customer_still_deciding', description: 'Still deciding' })],
    ['they asked for a first visit', 'they_asked', async () => require('../services/estimate-first-visit-request').raiseFirstVisitRequestBell({
      estimate: await trx('estimates').where({ id: quoteId }).first(), request: { days: ['mon'], window: 'morning' }, trx,
    })],
    ['they called us', 'called', () => trx('call_log').insert({ direction: 'inbound', from_phone: phone, to_phone: '+19415550000', twilio_call_sid: `CA${digits}` })],
    ['staff called them', 'called', () => trx('call_log').insert({ direction: 'outbound', from_phone: '+19415550000', to_phone: phone, twilio_call_sid: `CA${digits}` })],
    ['staff texted them', 'staff_contact', () => text({ direction: 'outbound', to_phone: phone, status: 'sent', message_type: 'manual' })],
    ['staff took the lead on', 'staff_contact', () => trx('leads').where({ id: leadId }).update({ status: 'contacted' })],
    ['staff wrote on the lead', 'staff_contact', () => trx('lead_activities').insert({ lead_id: leadId, activity_type: 'note', performed_by: 'Office' })],
    ['staff made another quote', 'other_quote', () => estimate({ source: 'manual', status: 'draft', created_at: new Date(Date.now() + 1000) })],
  ];

  test.each(STOPS)('%s: no text, then or later', async (_label, reason, happens) => {
    await priceShown();
    await happens();
    expect(await run()).toEqual({ [reason]: 1 });
    // The same quote never gets its text, even when the price shows again.
    await priceShown();
    expect(await run(30)).toEqual({});
    expect(sent).toHaveLength(0);
  });

  // What the booking page sends from this quote's one-time link.
  const oneTimeBooking = () => ({ new_customer: { phone }, pricing_estimate_id: quoteId, estimate_token: mintEstimateHandoffToken(quoteId) });

  test('they started to book a one-time visit: no text, then or later', async () => {
    await priceShown();
    await bookingStarted(oneTimeBooking());
    expect(await run()).toEqual({});
    await priceShown();
    expect(await run(30)).toEqual({});
    expect(await row()).toMatchObject({ outcome: 'checkout_started' });
    // …nor does another quote's, for a day: a text of unknown fate may stand behind this row.
    await trx('estimates').where({ id: quoteId }).update({ archived_at: new Date() });
    quoteId = await estimate();
    await priceShown();
    expect(await run(30)).toEqual({});
    expect(sent).toHaveLength(0);
  });

  test('someone else types this phone on the booking page: only the signed link of the quote stops its text', async () => {
    await priceShown();
    await bookingStarted({ new_customer: { phone } });
    await bookingStarted({ new_customer: { phone }, pricing_estimate_id: quoteId, estimate_token: 'made-up' });
    const other = await estimate({ customer_phone: '+19415550199' });
    await bookingStarted({ new_customer: { phone }, pricing_estimate_id: other, estimate_token: mintEstimateHandoffToken(other) });
    expect((await row()).outcome).toBeNull();
    // …and it does so whatever phone is typed.
    await bookingStarted({ ...oneTimeBooking(), new_customer: { phone: '9415550199' } });
    expect(await row()).toMatchObject({ outcome: 'checkout_started' });
  });

  test('they started to book a one-time visit while the text was on its way out: the last check stops it', async () => {
    await priceShown();
    beforeProvider = () => bookingStarted(oneTimeBooking());
    expect(await run()).toEqual({ checkout_started: 1 });
    // …and it stays stopped when the same quote is priced again.
    beforeProvider = async () => {};
    await priceShown();
    expect(await run(30)).toEqual({});
    expect(sent).toHaveLength(0);
  });

  // Rows other connections can see, so really saved here and removed after.
  describe('with a second connection', () => {
    beforeEach(async () => { await priceShown(); await trx.commit(); mockConnection = database; });
    afterEach(async () => {
      await database('quote_wizard_texts').where({ phone_digits: digits }).del();
      await database('estimates').where({ id: quoteId }).del();
      await database('leads').where({ id: leadId }).del();
      await database('customers').where({ id: customerId }).del();
    });
    // How another person's change to this row or lock fares right now.
    const change = (work) => database.transaction(async (other) => {
      await other.raw("SET LOCAL lock_timeout = '150ms'");
      await work(other);
      return 'done';
    }).catch((err) => err.code);
    const { lockCustomerComms, lockSmsPhone } = require('../utils/customer-comms-lock');
    const CHANGES = [
      ['the phone on the lead', (c) => c('leads').where({ id: leadId }).update({ phone: '+19415550199' })],
      ['the phone on the customer', (c) => c('customers').where({ id: customerId }).update({ phone: '+19415550199' })],
      ['the phone on the quote', (c) => c('estimates').where({ id: quoteId }).update({ customer_phone: '+19415550199' })],
      ['the waiting text (a new price, a booking start)', (c) => c('quote_wizard_texts').where({ phone_digits: digits }).update({ due_at: new Date() })],
      ['a STOP', (c) => lockSmsPhone(c, phone)],
      ['a text setting on the customer', (c) => lockCustomerComms(c, customerId)],
    ];

    test.each(CHANGES)('%s cannot change between the last check and the provider call, and can right after', async (_label, work) => {
      let during;
      atProvider = async () => { during = await change(work); };
      expect(await run()).toEqual({ sent: 1 });
      expect(during).toBe('55P03');
      expect(await change(work)).toBe('done');
    });

    test('someone is changing the lead right then: no text', async () => {
      const other = await database.transaction();
      beforeProvider = () => other('leads').where({ id: leadId }).update({ phone: '+19415550199' });
      expect(await run()).toEqual({ not_sent: 1 });
      await other.commit();
      expect(sent).toHaveLength(0);
    });
  });

  test('booked while the text was on its way out: the last check stops it', async () => {
    await priceShown();
    beforeProvider = () => visit();
    expect(await run()).toEqual({ booked: 1 });
    expect(sent).toHaveLength(0);
  });

  // A county flag on the address withdraws the quote (website-quote-withdrawal.js).
  const CONTACT = { contactEmail: 'sam@example.com', fullAddress: '12 Sample St, Parrish, FL 34219' };
  const withdraw = () => withdrawFlaggedPublications(trx, { ...CONTACT, leadId, contactPhone: phone });
  const quoteRow = (id = quoteId) => trx('estimates').where({ id }).first('archived_at', 'estimate_data');
  const publishedQuote = (extra = {}) => trx('estimates').where({ id: quoteId })
    .update({ customer_email: CONTACT.contactEmail, estimate_data: JSON.stringify({ lead_id: leadId, websiteSelfService: {}, ...extra }) });

  test('the quote cannot be withdrawn while its text is on the way out, and can be right after', async () => {
    await publishedQuote();
    await priceShown();
    let refusal;
    beforeProvider = async () => { refusal = await withdraw().catch((err) => err); };
    expect(await run()).toEqual({ sent: 1 });
    expect(refusal).toMatchObject({ code: 'DELIVERY_CLAIM_LIVE' });
    expect((await quoteRow()).estimate_data.estimatorEngine).not.toHaveProperty('delivering_token');
    await withdraw();
    expect((await quoteRow()).archived_at).not.toBeNull();
  });

  test('a send that ends in an error still gives the quote back', async () => {
    await publishedQuote();
    await priceShown();
    beforeProvider = async () => { throw new Error('timeout'); };
    expect(await run()).toEqual({ sending: 1 });
    expect((await quoteRow()).estimate_data.estimatorEngine).not.toHaveProperty('delivering_token');
  });

  test('someone else is sending the quote right now: no text, and their claim stays', async () => {
    await publishedQuote({ estimatorEngine: { delivering_at: new Date().toISOString(), delivering_token: 'theirs' } });
    await priceShown();
    expect(await run()).toEqual({ link_unavailable: 1 });
    expect(sent).toHaveLength(0);
    expect((await quoteRow()).estimate_data.estimatorEngine.delivering_token).toBe('theirs');
  });

  test('the same quote is being priced again right now: no text yet, and it waits ten minutes again', async () => {
    await publishedQuote({ estimatorEngine: { delivering_at: new Date().toISOString(), delivering_token: 'that run' } });
    await priceShown();
    // The run ends between the claim of the row and its settlement.
    const query = trx;
    let ended = false;
    mockConnection = new Proxy(trx, { get: (target, key) => {
      if (key === 'transaction' && !ended) return async (work) => { ended = true; await priceShown(); return query.transaction(work); };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(await run()).toEqual({ link_unavailable: 1 });
    mockConnection = trx;
    expect(ended).toBe(true);
    await publishedQuote();
    expect(await run(10.2)).toEqual({ sent: 1 });
    expect(sent).toHaveLength(1);
  });

  test('a grouped quote: its visible sibling is held too, and one on hold means no text', async () => {
    const groupId = randomUUID();
    await publishedQuote();
    await trx('estimates').where({ id: quoteId }).update({ estimate_group_id: groupId });
    const sibling = await estimate({ estimate_group_id: groupId, customer_phone: '+19415550188', created_at: new Date(Date.now() - 60 * MINUTE) });
    await priceShown();
    let held;
    beforeProvider = async () => { held = (await quoteRow(sibling)).estimate_data?.estimatorEngine?.delivering_token; };
    expect(await run()).toEqual({ sent: 1 });
    expect(held).toEqual(expect.any(String));
    expect((await quoteRow(sibling)).estimate_data.estimatorEngine).not.toHaveProperty('delivering_token');

    await trx('quote_wizard_texts').where({ phone_digits: digits }).del();
    await trx('estimates').where({ id: sibling }).update({ estimate_data: JSON.stringify({ addressUnverified: true }) });
    await priceShown();
    expect(await run()).toEqual({ link_unavailable: 1 });
    expect(sent).toHaveLength(1);
  });

  test.each([
    ['needs a price from the office', { link: null, estimateId: null, quoteRequired: true }, {}],
    ['shows a price again', { link: null, estimateId: null }, { sent: 1 }],
    ['prices the same quote again, with a link', {}, { sent: 1 }],
  ])('a new run that %s while the text was on its way out: the last check stops it', async (_label, over, later) => {
    await priceShown();
    beforeProvider = () => priceShown(over);
    expect(await run()).toEqual({ newer_run: 1 });
    expect(sent).toHaveLength(0);
    // Another price: ten more minutes, then the text. The office's to price: none.
    beforeProvider = async () => {};
    expect(await run(10.2)).toEqual(later);
  });

  test('a check that fails means no text', async () => {
    await priceShown();
    const query = trx;
    mockConnection = Object.assign((table) => { if (table === 'payment_methods') throw new Error('down'); return query(table); }, { raw: query.raw.bind(query), fn: query.fn });
    expect(await run()).toEqual({ check_failed: 1 });
    expect(sent).toHaveLength(0);
  });

  test('what our own automation did is not contact: the text still goes', async () => {
    await priceShown();
    await trx('leads').where({ id: leadId }).update({ status: 'estimate_viewed' });
    await trx('lead_activities').insert({ lead_id: leadId, activity_type: 'estimate_viewed', performed_by: 'system' });
    await text({ direction: 'outbound', to_phone: phone, status: 'sent', message_type: 'auto_reply', twilio_sid: SID });
    await visit({ customer_id: null, source_estimate_id: quoteId, reservation_expires_at: new Date(Date.now() - 60 * MINUTE) });
    await otherLead({ lead_type: 'form_submission', created_at: new Date(Date.now() - 5 * MINUTE) });
    await otherLead({ lead_type: 'lawn_diagnostic' });
    await email({ from_address: 'someone-else@example.com' });
    await portalMessage({ direction: 'outbound', author_type: 'system' });
    await estimate({ source: 'lead_webhook', status: 'draft', monthly_total: null, annual_total: null, created_at: new Date(Date.now() + 1000) });
    expect(await run()).toEqual({ sent: 1 });
  });

  test('found more than two hours late: no text', async () => {
    await priceShown();
    expect(await run(10 + 121)).toEqual({ too_late: 1 });
    expect(sent).toHaveLength(0);
  });

  test('every new price starts the wait again, also one with no link of its own', async () => {
    await priceShown();
    await waitAgain(phone, new Date(process.env[GATE]), trx, new Date(Date.now() + 8 * MINUTE));
    expect(await run()).toEqual({});
    expect(await run(18.1)).toEqual({ sent: 1 });
  });

  test('one text a day for a phone, also when nobody knows whether the first went', async () => {
    await priceShown();
    sendCustomerMessage.mockRejectedValueOnce(new Error('timeout'));
    expect(await run()).toEqual({ sending: 1 });
    await trx('estimates').where({ id: quoteId }).update({ archived_at: new Date() });
    quoteId = await estimate();
    await priceShown();
    expect(await run(30)).toEqual({});

    await trx('quote_wizard_texts').where({ phone_digits: digits }).update({ decided_at: new Date(Date.now() - 25 * 60 * MINUTE) });
    await priceShown();
    expect(await run(30)).toEqual({ sent: 1 });
  });

  // A booking link to an unpublished quote: the quote is still a draft.
  const bookable = { engineResult: { lineItems: [{ service: 'pest_control', annual: 432 }], summary: { recurringAnnual: 432 } } };
  const draftQuote = (data = bookable) => trx('estimates').where({ id: quoteId }).update({ status: 'draft', estimate_data: JSON.stringify(data) });

  test('a booking link goes only while the draft can still be booked online', async () => {
    await trx('customers').where({ id: customerId }).update({ pipeline_stage: 'new_lead' });
    await draftQuote();
    await priceShown({ published: false });
    expect(await run()).toEqual({ sent: 1 });

    await trx('quote_wizard_texts').where({ phone_digits: digits }).del();
    await priceShown({ published: false });
    await draftQuote({ ...bookable, quoteRequired: true });
    expect(await run()).toEqual({ not_bookable: 1 });
    expect(sent).toHaveLength(1);

    // Linked to an established customer: booking refuses that link.
    await trx('quote_wizard_texts').where({ phone_digits: digits }).del();
    await draftQuote();
    await trx('customers').where({ id: customerId }).update({ pipeline_stage: 'active_customer' });
    await priceShown({ published: false });
    expect(await run()).toEqual({ not_bookable: 1 });
    expect(sent).toHaveLength(1);
  });

  test.each([
    ['needs a price from the office', { link: null, estimateId: null, quoteRequired: true }],
    ['took the link off this quote', { link: null }],
  ])('a later run that %s drops the waiting text; a new price with a link waits again', async (_label, over) => {
    await priceShown();
    await priceShown(over);
    expect(await row()).toBeUndefined();
    expect(await run()).toEqual({});
    await priceShown();
    expect(await run()).toEqual({ sent: 1 });
  });

  test('switched on again: a price from before the new time never gets a text', async () => {
    await priceShown();
    process.env[GATE] = new Date(Date.now() + MINUTE).toISOString();
    jest.useFakeTimers({ now: Date.now() + 2 * MINUTE, doNotFake: ['setTimeout', 'setImmediate', 'nextTick', 'clearTimeout', 'clearImmediate', 'setInterval', 'clearInterval', 'queueMicrotask'] });
    try {
      expect(await processWizardTexts(new Date(Date.now() + 9 * MINUTE))).toEqual({});
      // …also when they come back and the first quote stands.
      await priceShown({ link: null, estimateId: null });
      expect(await processWizardTexts(new Date(Date.now() + 10.1 * MINUTE))).toEqual({});
      expect(sent).toHaveLength(0);
      await priceShown();
      expect(await processWizardTexts(new Date(Date.now() + 10.1 * MINUTE))).toEqual({ sent: 1 });
    } finally { jest.useRealTimers(); }
  });

  test('switched off while a text waits: the job reads nothing', async () => {
    await priceShown();
    delete process.env[GATE];
    expect(await run()).toEqual({});
    expect((await row()).outcome).toBeNull();
  });
});
