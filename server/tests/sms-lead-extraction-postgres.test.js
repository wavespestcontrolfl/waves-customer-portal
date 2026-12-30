// Real PostgreSQL transactions (rolled back): the text-thread lead reader's
// sweep with a stubbed model read. All names, addresses, phones and emails
// are synthetic.
const postgres = process.env.DATABASE_URL ? describe : describe.skip;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 'n1' })) }));

const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');
const { dispatchWithFallback } = require('../services/llm/call');
const NotificationService = require('../services/notification-service');
const numbers = require('../config/twilio-numbers');
const migration = require('../models/migrations/20261023280000_sms_lead_extractions');
const reader = require('../services/sms-lead-extraction');

jest.setTimeout(30000);
postgres('text-thread lead reader', () => {
  let database;
  let trx;
  const OUR_NUMBER = numbers.locations.parrish.number;
  // Not 941 numbers: other suites share this database and leave customers on random +1941555NNNN numbers.
  const TEXTER = '+12395550177';
  const TEXTER10 = '2395550177';
  const NOW = new Date();
  const ago = (minutes) => new Date(NOW.getTime() - minutes * 60_000);

  const text = async (body, { minutesAgo = 10, direction = 'inbound', from = TEXTER, to = OUR_NUMBER, type, metadata = null } = {}) => {
    const id = randomUUID();
    await trx('sms_log').insert({
      id, customer_id: null, direction,
      from_phone: direction === 'inbound' ? from : to,
      to_phone: direction === 'inbound' ? to : from,
      message_body: body, created_at: ago(minutesAgo),
      status: direction === 'inbound' ? 'received' : 'sent',
      message_type: type || (direction === 'inbound' ? 'inbound' : 'manual'),
      twilio_sid: `SM${id.replace(/-/g, '').slice(0, 32)}`,
      ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
    });
    return id;
  };
  const answer = (extra = {}) => ({
    kind: 'new_service_request', service_offered: true, first_name: null, last_name: null, email: null,
    address_line: null, city: null, zip: null, requested_service: 'rodent inspection',
    problem_summary: 'Hears scratching in the attic at night.', wants_quote: true, confidence: 0.95, ...extra,
  });
  const modelSays = (...answers) => {
    for (const a of answers) dispatchWithFallback.mockResolvedValueOnce(a === null ? { ok: false } : { ok: true, json: a });
  };
  const sweep = (minutesLater = 0) => reader.sweepSmsLeadCandidates({ now: new Date(NOW.getTime() + minutesLater * 60_000) });
  const runs = () => trx('sms_lead_extractions').where({ phone_last10: TEXTER10 }).orderBy('created_at').orderBy('through_at').orderBy('id');
  const leads = () => trx('leads').whereRaw("RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ?", [TEXTER10]);

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    dispatchWithFallback.mockReset();
    NotificationService.notifyAdmin.mockReset().mockImplementation(async () => ({ id: 'n1' }));
    trx = await database.transaction();
    mockConnection = trx;
    await migration.up(trx);
    // Rows other suites or earlier runs left in the window must not become candidates here.
    await trx('sms_log').where('created_at', '>=', ago(48 * 60)).where({ direction: 'inbound' }).del();
  });
  afterEach(async () => {
    await trx.rollback();
  });
  afterAll(async () => {
    await database.destroy();
  });

  test('a quiet thread from an unknown number becomes one inbound_sms lead and one Leads bell', async () => {
    await text('We hear scratching in the attic at night. Can someone inspect?', { minutesAgo: 20 });
    await text('Hello, do you have an address we can come by?', { minutesAgo: 15, direction: 'outbound' });
    await text('Sam Example, 100 Sample Ct, Example City 34000', { minutesAgo: 10 });
    modelSays(answer({ first_name: 'Sam', last_name: 'Example', address_line: '100 Sample Ct', city: 'Example City', zip: '34000' }));

    const out = await sweep();

    expect(out.counts).toEqual({ lead_created: 1 });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    const prompt = dispatchWithFallback.mock.calls[0][1].text;
    expect(prompt).toContain('[TEXTER');
    expect(prompt).toContain('[WAVES');
    const [lead] = await leads();
    expect(lead).toMatchObject({
      first_name: 'Sam', last_name: 'Example', address: '100 Sample Ct', zip: '34000',
      lead_type: 'inbound_sms', first_contact_channel: 'sms', service_interest: 'rodent inspection',
    });
    expect(lead.twilio_message_sid).toMatch(/^SM/);
    const [run] = await runs();
    expect(run).toMatchObject({ status: 'lead_created', lead_id: lead.id, kind: 'new_service_request' });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, headline, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('lead');
    expect(headline).toBe('Leads — reply to Sam Example about a texted request');
    expect(why).toContain('not given yet: email');
    expect(opts).toMatchObject({ link: `/admin/leads?lead=${lead.id}`, dedupeKey: `sms-lead:${lead.id}`, refreshOnDedupe: true });
  });

  test('a thread still being typed is not read until it has been quiet for 5 minutes', async () => {
    await text('Need a quote for roaches', { minutesAgo: 2 });
    expect((await sweep()).candidates).toBe(0);
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('a later text from the same number fills the same lead and refreshes the same bell', async () => {
    await text('Request a quote please, rats in the attic', { minutesAgo: 30 });
    modelSays(answer());
    await sweep();
    const [first] = await leads();
    expect(first.email).toBeNull();

    // The same thread state is never read twice.
    await sweep();
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);

    await text('sam.example@example.invalid', { minutesAgo: 6 });
    modelSays(answer({ first_name: 'Sam', email: 'Sam.Example@example.invalid' }));
    const out = await sweep();

    expect(out.counts).toEqual({ lead_updated: 1 });
    const all = await leads();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: first.id, email: 'sam.example@example.invalid', first_name: 'Sam' });
    expect((await runs()).map((r) => r.status)).toEqual(['lead_created', 'lead_updated']);
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(2);
    expect(NotificationService.notifyAdmin.mock.calls[1][3].dedupeKey).toBe(`sms-lead:${first.id}`);
  });

  test('a known customer, or a lead someone else made, is skipped without a model call', async () => {
    await trx('customers').insert({ id: randomUUID(), first_name: 'Known', last_name: 'Customer', phone: TEXTER, email: `${randomUUID()}@example.invalid` });
    await text('Are you coming today?', { minutesAgo: 10 });
    expect((await sweep()).counts).toEqual({ known_customer: 1 });

    const other = '+12395550188';
    await trx('leads').insert({ id: randomUUID(), phone: other, first_name: 'Web', last_name: 'Form', first_contact_channel: 'form', status: 'new' });
    await text('Following up on my web quote', { minutesAgo: 10, from: other });
    expect((await sweep()).counts).toEqual({ existing_lead: 1 });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('a reformatted phone on the reader\'s own lead still fills that lead', async () => {
    await text('Quote for roaches please', { minutesAgo: 30 });
    modelSays(answer());
    await sweep();
    const [lead] = await leads();
    await trx('leads').where({ id: lead.id }).update({ phone: '(239) 555-0177' });

    await text('Sam Example here', { minutesAgo: 6 });
    modelSays(answer({ first_name: 'Sam', last_name: 'Example' }));
    expect((await sweep()).counts).toEqual({ lead_updated: 1 });
    const all = await leads();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: lead.id, first_name: 'Sam' });
  });

  test('a customer known by a secondary number is skipped', async () => {
    await trx('customers').insert({ id: randomUUID(), first_name: 'Known', last_name: 'Spouse', phone: '+12395550111', secondary_phone: TEXTER, email: `${randomUUID()}@example.invalid` });
    await text('Is the tech still coming?', { minutesAgo: 10 });
    expect((await sweep()).counts).toEqual({ known_customer: 1 });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('a lead this reader inserted before a crash is recognised and filled on the retry', async () => {
    // What a process exit right after the insert leaves: the marked lead, a stale running read.
    const leadId = randomUUID();
    await trx('leads').insert({ id: leadId, phone: TEXTER, first_name: null, last_name: '', lead_type: 'inbound_sms', first_contact_channel: 'sms', status: 'new', extracted_data: JSON.stringify({ source: 'sms_agent' }) });
    const smsId = await text('Rats in the attic, quote please. Sam Example', { minutesAgo: 30 });
    await trx('sms_lead_extractions').insert({ phone_last10: TEXTER10, through_sms_log_id: smsId, through_at: ago(30), status: 'running', attempts: 1, updated_at: ago(20) });
    modelSays(answer({ first_name: 'Sam', last_name: 'Example' }));

    expect((await sweep()).counts).toEqual({ lead_updated: 1 });
    const all = await leads();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: leadId, first_name: 'Sam', last_name: 'Example' });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
  });

  test('a lead or customer made while the model was reading is left alone', async () => {
    await text('Quote for rats please', { minutesAgo: 10 });
    const webLeadId = randomUUID();
    dispatchWithFallback.mockImplementationOnce(async () => {
      await trx('leads').insert({ id: webLeadId, phone: TEXTER, first_name: 'Web', last_name: 'Form', first_contact_channel: 'form', status: 'new' });
      return { ok: true, json: answer({ first_name: 'Sam', email: 'sam@example.invalid' }) };
    });
    expect((await sweep()).counts).toEqual({ existing_lead: 1 });
    const [lead] = await leads();
    expect(lead).toMatchObject({ id: webLeadId, first_name: 'Web', email: null });
    expect(lead.extracted_data).toBeNull();

    // A customer who took the number as a SECONDARY phone, under another name.
    const other = '+12395550199';
    await text('Need spider spray', { minutesAgo: 10, from: other });
    dispatchWithFallback.mockImplementationOnce(async () => {
      await trx('customers').insert({ id: randomUUID(), first_name: 'Other', last_name: 'Name', phone: '+12395550122', secondary_phone: other, email: `${randomUUID()}@example.invalid` });
      return { ok: true, json: answer() };
    });
    expect((await sweep()).counts).toEqual({ known_customer: 1 });
    expect(await trx('leads').where({ phone: other })).toHaveLength(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('a bell that fails is owed and retried by the next sweep, up to 3 tries', async () => {
    await text('Quote for ants please', { minutesAgo: 10 });
    modelSays(answer());
    // notifyAdmin answers null, not a throw, when its insert fails.
    NotificationService.notifyAdmin.mockResolvedValueOnce(null);
    expect((await sweep()).counts).toEqual({ created_unrung: 1 });
    expect((await runs())[0]).toMatchObject({ status: 'created_unrung', attempts: 1 });

    await sweep();
    expect((await runs())[0]).toMatchObject({ status: 'lead_created', error: null });
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(2);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);

    const other = '+12395550166';
    await text('Quote for fleas please', { minutesAgo: 10, from: other });
    modelSays(answer());
    NotificationService.notifyAdmin.mockRejectedValue(new Error('down'));
    for (let i = 0; i < 4; i += 1) await sweep();
    const [run] = await trx('sms_lead_extractions').where({ phone_last10: '2395550166' });
    expect(run).toMatchObject({ status: 'bell_failed', attempts: 3 });
    expect(await trx('leads').where({ phone: other })).toHaveLength(1);
    NotificationService.notifyAdmin.mockReset();
  });

  test('a pitch, an out-of-scope service and a low-confidence read make no lead', async () => {
    const senders = ['+12395550191', '+12395550192', '+12395550193'];
    for (const from of senders) await text('Hello there', { minutesAgo: 10, from });
    modelSays(
      answer({ kind: 'spam_or_solicitation', service_offered: false }),
      answer({ requested_service: 'power washing', service_offered: false }),
      answer({ confidence: 0.6 }),
    );
    const out = await sweep();
    expect(out.counts).toEqual({ not_lead: 3 });
    expect(await trx('leads').whereIn('phone', senders)).toHaveLength(0);
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('a thread the spam screen silenced is not read', async () => {
    await text('Exclusive leads, no upfront cost', { minutesAgo: 10, metadata: { spam_verdict: { is_spam: true, enforced: true } } });
    expect((await sweep()).counts).toEqual({ spam_screen: 1 });
    expect(dispatchWithFallback).not.toHaveBeenCalled();
  });

  test('a failed read retries up to 3 times, then stops', async () => {
    await text('Need someone for rats in the attic', { minutesAgo: 10 });
    modelSays(null, null, null);
    for (let i = 0; i < 4; i += 1) await sweep();
    expect(dispatchWithFallback).toHaveBeenCalledTimes(3);
    const [run] = await runs();
    expect(run).toMatchObject({ status: 'failed', attempts: 3, error: 'model_unavailable' });
    expect(await leads()).toHaveLength(0);
  });

  test('an international number is not read, and never shares a US number\'s thread', async () => {
    // Same last 10 digits as TEXTER, different country — a sender and a customer.
    const intlCustomer = randomUUID();
    await trx('customers').insert({ id: intlCustomer, first_name: 'Abroad', last_name: 'Customer', phone: '+442395550177', email: `${randomUUID()}@example.invalid` });
    await text('Hello, quote please', { minutesAgo: 10, from: '+442395550177' });
    expect((await sweep()).candidates).toBe(0);

    await text('Sam Example, 100 Sample Ct', { minutesAgo: 10 });
    modelSays(answer());
    await sweep();
    const prompt = dispatchWithFallback.mock.calls[0][1].text;
    expect(prompt).toContain('Sam Example');
    expect(prompt).not.toContain('Hello, quote please');
    const [lead] = await leads().where('phone', TEXTER);
    expect(lead.customer_id).toBeNull();
  });

  test('how the texter found us is saved when they say it, and an answer staff cleared never comes back', async () => {
    await text('My neighbor told me about you. Can you quote ants?', { minutesAgo: 20 });
    modelSays(answer({ referral_source: 'my neighbor' }));
    await sweep();
    let [lead] = await leads();
    expect(lead.heard_about).toBe('friend_neighbor');

    await trx('leads').where({ id: lead.id }).update({ heard_about: 'yelp' });
    await text('Any time this week works', { minutesAgo: 14 });
    modelSays(answer({ referral_source: 'my neighbor' }));
    await sweep();
    [lead] = await leads();
    expect(lead.heard_about).toBe('yelp');

    await trx('leads').where({ id: lead.id }).update({ heard_about: '' });
    await text('Mornings are best', { minutesAgo: 8 });
    modelSays(answer({ referral_source: 'my neighbor' }));
    await sweep();
    expect(dispatchWithFallback).toHaveBeenCalledTimes(3);
    [lead] = await leads();
    expect(lead.heard_about).toBe('');
  });

  test('a text to the Google Ads number is an ad lead, counted once; a text to an office line is not', async () => {
    const adRows = async () => trx('ad_service_attribution').whereIn('lead_id', (await leads()).map((l) => l.id));
    await text('Hi, I need a rodent inspection.', { to: numbers.paidTracking.googleAdsPest.number });
    modelSays(answer());
    expect((await sweep()).counts).toEqual({ lead_created: 1 });
    const [lead] = await leads();
    expect(await adRows()).toMatchObject([{ lead_id: lead.id, customer_id: null, lead_source: 'google_ads', is_paid: true, funnel_stage: 'lead' }]);

    await text('My name is Sam Example.', { minutesAgo: -10, to: numbers.paidTracking.googleAdsPest.number });
    modelSays(answer({ first_name: 'Sam', last_name: 'Example' }));
    expect((await sweep(20)).counts).toEqual({ lead_updated: 1 });
    expect(await adRows()).toHaveLength(1);

    await trx('ad_service_attribution').where({ lead_id: lead.id }).del();
    await trx('leads').where({ id: lead.id }).update({ lead_source_id: (await trx('lead_sources').where({ source_type: 'main_site' }).first()).id });
    expect(await require('../services/lead-funnel-bridge').stampTextedAdLead(trx, lead.id)).toBeNull();
    expect(await adRows()).toHaveLength(0);
  });

  test('nothing said about how they found us stays empty', async () => {
    await text('Need a quote for ants', { minutesAgo: 10 });
    modelSays(answer({ referral_source: null }));
    await sweep();
    expect((await leads())[0].heard_about).toBeNull();
  });

  test('texts to the tech line are not candidates, even when routed as an office line', async () => {
    await text('Running late to the next stop', { minutesAgo: 10, metadata: { source: 'tech_line' } });
    // GATE_TECH_LINES off: the webhook stores the tech line's texts with source 'location'.
    await text('Gate code for the next stop?', { minutesAgo: 10, from: '+12395550133', to: numbers.fieldTech[0].number, metadata: { source: 'location' } });
    expect((await sweep()).candidates).toBe(0);

    // The same person also texting an office line: only the office thread is read.
    await text('Sending the photo of the ants', { minutesAgo: 10, from: '+12395550133' });
    modelSays(answer({ requested_service: 'ant control' }));
    await sweep();
    const prompt = dispatchWithFallback.mock.calls[0][1].text;
    expect(prompt).toContain('Sending the photo of the ants');
    expect(prompt).not.toContain('Gate code for the next stop');
  });

  test('a text whose stored time has microseconds is still in its own thread', async () => {
    // The webhook lets Postgres stamp created_at (microsecond precision).
    const id = await text('Need a quote for mosquito control', { minutesAgo: 10 });
    await trx.raw("UPDATE sms_log SET created_at = created_at + interval '456 microseconds' WHERE id = ?", [id]);
    modelSays(answer({ requested_service: 'mosquito control' }));
    await sweep();
    expect(dispatchWithFallback.mock.calls[0][1].text).toContain('Need a quote for mosquito control');
  });

  // A texter who is probably an existing customer (owner 2026-12-23): the office gets a bell, no lead is made.
  describe('a texter who may be an existing customer', () => {
    // An earlier test resets the bell mock outright.
    beforeEach(() => NotificationService.notifyAdmin.mockResolvedValue({ id: 'n1' }));
    const customer = async (extra = {}) => {
      const id = randomUUID();
      await trx('customers').insert({
        id, first_name: 'Robin', last_name: 'Sampleton', phone: testPhone(),
        email: `${id}@example.invalid`, address_line1: '7100 Placeholder Loop', city: 'Example City', zip: '34000',
        active: true, pipeline_stage: 'active_customer', ...extra,
      });
      return id;
    };
    const call = async ({ customerId = null, caller = {}, metadata = {}, from = TEXTER } = {}) => {
      const id = randomUUID();
      await trx('call_log').insert({
        id, customer_id: customerId, direction: 'inbound', from_phone: from, to_phone: OUR_NUMBER, status: 'completed',
        twilio_call_sid: `CA${id.replace(/-/g, '')}`, created_at: ago(120), metadata: JSON.stringify(metadata),
        ai_extraction_enriched: JSON.stringify({ caller: { first_name: 'Robin', last_name: 'Sampleton', ...caller } }),
      });
      return id;
    };
    const card = (callId, ids, { basis = 'caller_full_name', status = 'open' } = {}) => trx('triage_items').insert({
      call_log_id: callId, category: 'customer', severity: 'advisory', reason_code: 'family_account_candidates', status,
      summary: 'Synthetic card', payload: JSON.stringify({ match_basis: basis, customer_ids: ids }),
    });
    const asks = async (extra = {}) => {
      await text('Can you also treat my other place?', { minutesAgo: 10 });
      modelSays(answer({ requested_service: 'pest control', ...extra }));
      return (await sweep()).counts;
    };
    const SECOND_ADDRESS = { address_line: '22 Specimen Way', city: 'Sample Beach', zip: '34001' };
    const HOME = { address_line: '7100 Placeholder Loop', city: 'Example City', zip: '34000' };
    const FULL = { first_name: 'Robin', last_name: 'Sampleton' };
    const expectLeadAsBefore = async (counts) => {
      expect(counts).toEqual({ lead_created: 1 });
      expect(await leads()).toHaveLength(1);
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      expect(NotificationService.notifyAdmin.mock.calls[0][3].dedupeKey).toMatch(/^sms-lead:/);
    };

    test('an earlier call named one account: the office is told who it may be, and nothing else is written', async () => {
      const id = await customer();
      await card(await call(), [id]);
      const before = await trx('customers').where({ id }).first();

      expect(await asks({ first_name: 'Robin', ...SECOND_ADDRESS })).toEqual({ account_match: 1 });

      expect(await leads()).toHaveLength(0);
      const [category, headline, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
      expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
      expect(category).toBe('lead');
      expect(headline).toBe('Leads — may be Robin Sampleton, link this number');
      expect(why).toBe('Asked by text for pest control; the number is not on the account and no lead was made.');
      expect(opts).toMatchObject({ link: `/admin/communications?phone=${encodeURIComponent(TEXTER)}`, dedupeOpenOnly: true, refreshOnDedupe: true });
      expect(opts.metadata).toMatchObject({ customerId: id, contact: true, doneWhen: 'number_linked' });
      expect(opts.detail).toContain('Hears scratching in the attic at night.');
      expect(opts.detail).toContain('22 Specimen Way, Sample Beach, 34001');
      expect(await trx('customers').where({ id }).first()).toEqual(before);
      expect(await trx('call_log').where({ from_phone: TEXTER }).whereNotNull('customer_id')).toHaveLength(0);
      const [run] = await runs();
      expect(run).toMatchObject({ status: 'account_match', lead_id: null });
      expect(run.extracted).toMatchObject({ address_line1: '22 Specimen Way' });
    });

    test('an earlier call staff linked to one account counts the same, and a later text keeps the one bell', async () => {
      const id = await customer();
      await call({ customerId: id });
      expect(await asks()).toEqual({ account_match: 1 });
      await text('Any day next week works', { minutesAgo: 6 });
      modelSays(answer({ first_name: 'Robin' }));
      expect((await sweep()).counts).toEqual({ account_match: 1 });
      const keys = NotificationService.notifyAdmin.mock.calls.map((c) => c[3].dedupeKey);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
      expect(await leads()).toHaveLength(0);
    });

    test('the full name and an address on file name the account with no earlier call', async () => {
      await customer();
      expect(await asks({ ...FULL, ...HOME })).toEqual({ account_match: 1 });
      expect(await leads()).toHaveLength(0);
    });

    test('the full name alone, or the address alone, is not enough', async () => {
      await customer();
      await expectLeadAsBefore(await asks({ ...FULL, ...SECOND_ADDRESS }));
      const { findTexterAccount } = require('../services/sms-account-match');
      const typed = (extra) => ({ phone: '+12395550144', extracted: { address_line1: HOME.address_line, city: HOME.city, zip: HOME.zip, ...extra } });
      expect(await findTexterAccount(trx, typed({}))).toBeNull();
      expect(await findTexterAccount(trx, typed({ first_name: 'Robin' }))).toBeNull();
      expect(await findTexterAccount(trx, typed({ first_name: 'Robin', last_name: 'Otherly' }))).toBeNull();
      expect(await findTexterAccount(trx, typed(FULL))).toMatchObject({ basis: 'name_and_address' });
    });

    test('two accounts with one name: the address decides, and two at one address decide nothing', async () => {
      const here = await customer();
      await customer({ address_line1: '9 Mockup Ave', city: 'Sample Beach', zip: '34001' });
      const { findTexterAccount } = require('../services/sms-account-match');
      const typed = { phone: TEXTER, extracted: { ...FULL, address_line1: HOME.address_line, city: HOME.city, zip: HOME.zip } };
      expect(await findTexterAccount(trx, typed)).toMatchObject({ id: here });
      await customer();
      await expectLeadAsBefore(await asks({ ...FULL, ...HOME }));
    });

    test('a card that lists two accounts names nobody', async () => {
      await card(await call(), [await customer(), await customer()]);
      await expectLeadAsBefore(await asks({ first_name: 'Robin' }));
    });

    test('a shared household phone: two accounts called from it, or a texter with another name, make a lead', async () => {
      const { findTexterAccount } = require('../services/sms-account-match');
      const robin = await customer();
      await card(await call(), [robin]);
      const from = (extracted) => findTexterAccount(trx, { phone: TEXTER, extracted });
      expect(await from({ first_name: 'Robin' })).toMatchObject({ id: robin });
      expect(await from({ first_name: 'Casey' })).toBeNull();
      expect(await from({ first_name: 'Robin', last_name: 'Otherly' })).toBeNull();
      await call({ customerId: await customer({ first_name: 'Casey' }), caller: { first_name: 'Casey' } });
      expect(await from({ first_name: 'Robin' })).toBeNull();
      await expectLeadAsBefore(await asks());
    });

    test('a family member who called about the account is known by their own name', async () => {
      const id = await customer();
      await card(await call({ caller: { first_name: 'Jamie', last_name: 'Kinfolk', relationship_to_property: 'family_member' } }), [id], { basis: undefined });
      expect(await asks({ first_name: 'Jamie' })).toEqual({ account_match: 1 });
    });

    test('an agent, or a caller who gave the account\'s number for someone else, is not the customer', async () => {
      const { findTexterAccount } = require('../services/sms-account-match');
      const id = await customer();
      await call({ customerId: id, caller: { relationship_to_property: 'real_estate_agent' } });
      expect(await findTexterAccount(trx, { phone: TEXTER, extracted: {} })).toBeNull();
      await card(await call(), [id], { basis: 'contact_phone_on_account' });
      await expectLeadAsBefore(await asks());
    });

    test('a number the caller said is not theirs, or that staff took off an account, suggests nobody', async () => {
      const { findTexterAccount } = require('../services/sms-account-match');
      const id = await customer();
      await card(await call(), [id]);
      const unlinked = '+12395550155';
      await call({ from: unlinked, customerId: id });
      const nobody = { extracted: { ...FULL, address_line1: HOME.address_line, city: HOME.city, zip: HOME.zip } };
      expect(await findTexterAccount(trx, { phone: unlinked, ...nobody })).toMatchObject({ id });
      await call({ from: unlinked, metadata: { customer_link_override: { customer_id: null } } });
      expect(await findTexterAccount(trx, { phone: unlinked, ...nobody })).toBeNull();

      await call({ caller: { caller_id_disclaimed: true } });
      await expectLeadAsBefore(await asks({ ...FULL, ...HOME }));
    });

    test('a card the office closed, and an account that is gone, suggest nobody', async () => {
      const { findTexterAccount } = require('../services/sms-account-match');
      const id = await customer();
      const callId = await call();
      await card(callId, [id], { status: 'dismissed' });
      expect(await findTexterAccount(trx, { phone: TEXTER, extracted: {} })).toBeNull();
      await card(callId, [id]);
      expect(await findTexterAccount(trx, { phone: TEXTER, extracted: {} })).toMatchObject({ id, basis: 'earlier_call' });
      await trx('customers').where({ id }).update({ deleted_at: new Date() });
      await expectLeadAsBefore(await asks());
    });

    test('an earlier call and the typed name and address that point at different accounts suggest nobody', async () => {
      await card(await call(), [await customer({ address_line1: '9 Mockup Ave' })]);
      await customer();
      await expectLeadAsBefore(await asks({ ...FULL, ...HOME }));
    });

    test('calls that point at several accounts still count against a typed name and address on another one', async () => {
      const { findTexterAccount } = require('../services/sms-account-match');
      const casey = await customer({ first_name: 'Casey', address_line1: '9 Mockup Ave' });
      await call({ customerId: casey, caller: { first_name: 'Casey' } });
      await call({ customerId: await customer({ first_name: 'Jamie', address_line1: '11 Mockup Ave' }), caller: { first_name: 'Jamie' } });
      const typed = (extra) => ({ phone: TEXTER, extracted: { ...FULL, address_line1: '9 Mockup Ave', city: HOME.city, zip: HOME.zip, ...extra } });
      // One of the accounts that called from it is still named by the full name and its own address.
      expect(await findTexterAccount(trx, typed({ first_name: 'Casey' }))).toMatchObject({ id: casey });
      await customer();
      await expectLeadAsBefore(await asks({ ...FULL, ...HOME }));
    });

    test('a last name in the text must be on the account or the earlier caller: a caller who gave none proves nothing', async () => {
      const { findTexterAccount } = require('../services/sms-account-match');
      const id = await customer();
      await call({ customerId: id, caller: { first_name: 'Robin', last_name: null } });
      expect(await findTexterAccount(trx, { phone: TEXTER, extracted: { first_name: 'Robin', last_name: 'Sampleton' } })).toMatchObject({ id });
      await expectLeadAsBefore(await asks({ first_name: 'Robin', last_name: 'Otherly' }));
    });

    test('a bell that cannot be saved makes the lead instead: the request is never lost', async () => {
      await card(await call(), [await customer()]);
      NotificationService.notifyAdmin.mockResolvedValueOnce(null);
      expect(await asks({ first_name: 'Robin' })).toEqual({ lead_created: 1 });
      expect(await leads()).toHaveLength(1);
    });

    test('a lead this reader already made is still filled, not replaced by a suggestion', async () => {
      await text('Quote for ants please', { minutesAgo: 30 });
      modelSays(answer());
      await sweep();
      await card(await call(), [await customer()]);
      await text('This is Robin', { minutesAgo: 6 });
      modelSays(answer({ first_name: 'Robin' }));
      expect((await sweep()).counts).toEqual({ lead_updated: 1 });
      expect(await leads()).toHaveLength(1);
    });
  });
});
