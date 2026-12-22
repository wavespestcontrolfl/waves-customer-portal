// The first text to a new person who sent a website quote form (owner 2026-12-21
// "build quote text", GATE_FORM_FIRST_TEXT_SINCE), against real PostgreSQL: the
// migrated schema, synthetic rows, one rolled-back transaction per test. The
// provider is a stand-in that runs the real last check (withSmsHandoff).
// No network, no spend, no customer.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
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

// Some switches are read once, when the code loads: set them before it does.
const ENV = {
  GATE_FORM_FIRST_TEXT_SINCE: '2026-12-01T00:00:00Z',
  GATE_LEAD_ESTIMATE_AUTOMATION: 'true',
  GATE_LEAD_ESTIMATE_AUTO_SEND: 'true',
  GATE_ESTIMATE_CLARIFY_ASKS: 'true',
  LEAD_ESTIMATE_AUTO_SEND_CREATED_AFTER: '2026-12-01T00:00:00Z',
  LEAD_ESTIMATE_AUTO_SEND_DELAY_MINUTES: '30',
  LEAD_AGENT_ID: '',
};
const envBefore = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
Object.assign(process.env, ENV);

const { randomUUID } = require('node:crypto');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { countSegments } = require('../services/messaging/segment-counter');
const { sendOrQueueFormText, processFormFirstTexts, autoSendArgs } = require('../services/form-first-text');
const { parkClarifyAsk } = require('../services/estimate-clarify-asks');
const { formFirstTextSinceDate } = require('../config/feature-gates');

const MINUTE = 60000;

postgres('the first text after a website quote form (live Postgres)', () => {
  jest.setTimeout(60000);
  let database;
  let trx;
  let digits;
  let customer;
  let sent;
  let received;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    // This worktree's OWN QA database, never another checkout's, or CI's database.
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => {
    for (const [key, value] of Object.entries(envBefore)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await database?.destroy();
  });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    process.env.GATE_FORM_FIRST_TEXT_SINCE = ENV.GATE_FORM_FIRST_TEXT_SINCE;
    digits = `941555${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`;
    await trx('lead_auto_reply_sends').where({ phone_digits: digits }).del();
    received = new Date(Date.now() - 2 * MINUTE);
    [customer] = await trx('customers').insert({
      first_name: 'Sam', last_name: 'Sample', phone: `+1${digits}`, lead_intake_status: 'awaiting_service',
    }).returning(['id', 'first_name']);
    await trx('leads').insert({
      id: randomUUID(), status: 'new', lead_type: 'form_submission', first_name: 'Sam', last_name: 'Sample',
      phone: `+1${digits}`, customer_id: customer.id, service_interest: 'Pest Control',
    });
    sent = [];
    sendCustomerMessage.mockReset().mockImplementation(async (input) => {
      const verdict = input.withSmsHandoff ? await input.withSmsHandoff(async () => ({ ok: true })) : { ok: true };
      if (verdict?.ok === false) return { sent: false, blocked: true, code: verdict.code, deliveryOutcome: 'not_sent' };
      sent.push(input);
      return { sent: true, providerMessageId: `SM${'a'.repeat(32)}`, deliveryOutcome: 'accepted' };
    });
  });
  afterEach(() => trx.rollback());

  const form = (over = {}) => sendOrQueueFormText({
    customer, phoneFormatted: `+1${digits}`, firstName: 'Sam', location: { id: 'bradenton' }, leadSource: { source: 'waves_website' },
    leadReceivedAt: received, ...over,
  });
  // The form's own draft. ready: the engine priced it and it can send itself.
  const draft = async ({ missing = [], ready = false, ...fields } = {}) => {
    const [row] = await trx('estimates').insert({
      customer_id: customer.id, customer_phone: `+1${digits}`, customer_email: 'sam@example.com', customer_name: 'Sam Sample',
      address: '12 Sample St, Parrish, FL 34219', status: 'draft', source: 'lead_webhook', created_at: new Date(received.getTime() + 1000),
      ...(ready ? { monthly_total: 36, annual_total: 432, pricing_authority: 'SERVER' } : {}),
      estimate_data: JSON.stringify({ automation: {
        leadEstimateAutomation: { status: missing.length ? 'blocked' : 'ready', missing, review: [] },
        draftEstimateAutomation: ready ? { status: 'generated', generated: true } : { status: 'manual_review_required' },
      } }),
      ...fields,
    }).returning('id');
    return row.id;
  };
  const run = (minutes = 0) => processFormFirstTexts(new Date(Date.now() + minutes * MINUTE));
  const outcomes = async () => (await trx('form_first_texts').where({ customer_id: customer.id })).map((row) => row.outcome);
  const step = async () => (await trx('customers').where({ id: customer.id }).first('lead_intake_status')).lead_intake_status;

  test('switch off: the CALL or TEXT text goes at once, as today, and the job reads nothing', async () => {
    delete process.env.GATE_FORM_FIRST_TEXT_SINCE;
    await form();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain('Reply CALL');
    expect(await outcomes()).toEqual([]);
    expect(await run()).toEqual({});
  });

  test('staff have to price it: one text that says so, once', async () => {
    await form();
    expect(sent).toHaveLength(0);
    await draft();
    await run();
    await run(1);
    expect(sent.map((s) => s.body)).toEqual([
      "Hello Sam, Waves here. We got your quote request. We're checking the details and will send your price. Questions? Reply here.\n\nReply STOP to opt out.",
    ]);
    expect(sent[0].entryPoint).toBe('lead_webhook_auto_reply');
    expect(await outcomes()).toEqual(['text_staff']);
    expect(await step()).toBeNull();
  });

  test('a form too young is left alone', async () => {
    received = new Date();
    await form();
    expect(await run()).toEqual({});
  });

  test.each([
    ['street_address', 'text_address', "What's the address for the service", 'awaiting_address'],
    ['specific_service', 'text_service', 'What do you need: pest control', 'awaiting_service'],
  ])('%s is missing: the text asks for it, and the reply goes to the step that reads it', async (missing, outcome, words, next) => {
    await form();
    await draft({ missing: [missing] });
    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain(words);
    expect(await outcomes()).toEqual([outcome]);
    expect(await step()).toBe(next);
    // The office is not asked to approve the same question.
    expect(await parkClarifyAsk({ missing: [missing], phone: `+1${digits}`, source: 'lead_webhook_blocked' })).toEqual({ parked: false, skipped: 'nothing_askable' });
  });

  test('our estimate will send itself: no form text while it is coming, none after it went', async () => {
    await form();
    const id = await draft({ ready: true });
    expect(await run()).toEqual({ wait: 1 });
    expect(await run(25)).toEqual({ wait: 1 });
    await trx('estimates').where({ id }).update({ status: 'sent', sent_at: new Date() });
    expect(await run(31)).toEqual({ estimate_sent: 1 });
    expect(sent).toHaveLength(0);
    // It was this person's one first text.
    expect(await trx('lead_auto_reply_sends').where({ phone_digits: digits }).first()).toBeTruthy();
  });

  test('the estimate that should have sent itself did not: the person still hears from us', async () => {
    await form();
    await draft({ ready: true });
    expect(await run(45)).toEqual({ text_staff: 1 });
    expect(sent).toHaveLength(1);
  });

  test('the quote tool already gave them a quote: no form text, in either order', async () => {
    await form();
    await draft();
    await trx('estimates').insert({
      customer_id: customer.id, customer_phone: `+1${digits}`, customer_name: 'Sam Sample', address: '12 Sample St', status: 'sent', source: 'quote_wizard',
      created_at: new Date(received.getTime() - 60 * MINUTE),
    });
    expect(await run()).toEqual({ quote_tool: 1 });
    expect(sent).toHaveLength(0);
  });

  test('the quote tool\'s own text is still waiting: no form text', async () => {
    await form();
    await draft();
    await trx('quote_wizard_texts').insert({ phone_digits: digits, to_phone: `+1${digits}`, lead_id: randomUUID(), estimate_id: randomUUID(), details: '{}', due_at: new Date(Date.now() + 5 * MINUTE) });
    expect(await run()).toEqual({ quote_tool: 1 });
    expect(sent).toHaveLength(0);
  });

  test.each([
    ['a visit was booked', () => trx('scheduled_services').insert({ customer_id: customer.id, scheduled_date: '2027-01-04', service_type: 'Pest Control', status: 'pending' }), 'booked'],
    ['staff texted first', () => trx('sms_log').insert({ customer_id: customer.id, direction: 'outbound', from_phone: '+19415550000', to_phone: `+1${digits}`, message_body: 'Hi', status: 'sent', message_type: 'manual', twilio_sid: `SM${'b'.repeat(32)}` }), 'text_staff'],
    ['the person texted first', () => trx('sms_log').insert({ customer_id: customer.id, direction: 'inbound', from_phone: `+1${digits}`, to_phone: '+19415550000', message_body: 'Hi', status: 'received' }), 'text_staff'],
    ['staff moved the lead on', () => trx('leads').where({ customer_id: customer.id }).update({ status: 'contacted' }), 'text_staff'],
    ['this phone had its first text before', () => trx('lead_auto_reply_sends').insert({ phone_digits: digits, customer_id: customer.id }), 'text_staff'],
  ])('%s: nothing goes', async (_label, happens, outcome) => {
    await form();
    await draft();
    await happens();
    await run();
    expect(sent).toHaveLength(0);
    expect(await outcomes()).toEqual([outcome]);
  });

  test('a row found hours late gets no text', async () => {
    await form();
    expect(await run(125)).toEqual({ too_late: 1 });
    expect(sent).toHaveLength(0);
  });

  test('a quiz that goes on to the price page gets time to finish there', async () => {
    await form({ continuesToPrice: true });
    expect(await run()).toEqual({});
    expect(await run(9)).toEqual({ text_staff: 1 });
  });

  test('every wording is one part for an ordinary name', async () => {
    const { TEMPLATES } = require('../models/migrations/20261222050000_form_first_text');
    for (const [, body] of Object.values(TEMPLATES)) {
      expect(countSegments(body.replace('{first_name}', 'Samantha'))).toMatchObject({ encoding: 'GSM_7', segmentCount: 1 });
    }
  });

  test('an auto-sent estimate: the text says the price, only for a form sent after the switch and a person who is not already with us', async () => {
    const { generateEstimate } = require('../services/pricing-engine');
    const engineInput = { homeSqFt: 1800, lotSqFt: 8783, stories: 1, yearBuilt: 2005, propertyType: 'Single Family', services: { pest: { frequency: 'quarterly' } } };
    const engineResult = generateEstimate(engineInput);
    const quote = {
      id: randomUUID(), source: 'lead_webhook', status: 'sending', pricing_authority: 'SERVER', created_at: received, onetime_total: 0,
      monthly_total: engineResult.summary.recurringMonthlyAfterDiscount, annual_total: engineResult.summary.recurringAnnualAfterDiscount,
      estimate_data: { engineInputs: engineInput, engineResult },
    };
    // As the auto-send job claims it.
    await trx('estimates').insert({
      ...quote, customer_id: customer.id, customer_phone: `+1${digits}`, customer_name: 'Sam Sample', address: '12 Sample St', estimate_data: JSON.stringify(quote.estimate_data),
    });
    const claimed = { ...quote, customer_phone: `+1${digits}` };
    const options = { autoSend: true };
    const args = (over = {}) => autoSendArgs({ ...claimed, ...over }, 'both', options);
    expect(await args()).toEqual(['both', { autoSend: true, priceText: { service: 'pest control', price: expect.stringContaining(`$${quote.annual_total / 4} a visit`) } }]);
    expect(await args({ created_at: new Date('2026-11-30T00:00:00Z') })).toEqual(['both', options]);
    // A one-time request priced both ways opens on the one-time price: the text goes, with no number.
    expect(await args({ estimate_data: { ...quote.estimate_data, initialServiceMode: 'one_time' } })).toEqual(['both', { ...options, priceText: null }]);

    // They added a card: the estimate goes by email, with no text.
    await trx('payment_methods').insert({ customer_id: customer.id });
    expect(await args()).toEqual(['email', options]);
    await trx('payment_methods').where({ customer_id: customer.id }).del();
    // They are talking with us.
    await trx('call_log').insert({ direction: 'inbound', from_phone: `+1${digits}`, to_phone: '+19415550000', twilio_call_sid: `CA${digits}` });
    expect(await args()).toEqual(['email', options]);

    delete process.env.GATE_FORM_FIRST_TEXT_SINCE;
    expect(await args()).toEqual(['both', options]);
  });

  test('the switch is a time with a zone that has come', () => {
    const now = new Date('2026-12-22T12:00:00Z');
    const since = (value) => formFirstTextSinceDate({ GATE_FORM_FIRST_TEXT_SINCE: value }, now);
    expect(since('2026-12-22T07:00:00-05:00')).toEqual(now);
    for (const value of [undefined, '', 'true', '2026-12-22', '2026-12-22T07:00:00', '2026-12-23T00:00:00Z']) expect(since(value)).toBeNull();
  });
});
