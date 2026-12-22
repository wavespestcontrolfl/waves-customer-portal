// CI's DB-gated pass runs this against PostgreSQL: the follow-up claim, the
// one-open-per-phone and one-call-per-slot indexes, and the full night CALL
// → time → confirmation flow (services/lead-call-text-followup.js). Fixture
// tables live in a unique schema dropped after the suite; the text send and
// the bell are mocked.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
// The consent lock's own locking is covered by its suite; here it runs the work on a plain transaction.
jest.mock('../utils/customer-comms-lock', () => ({ withSmsConsentLock: (conn, _keys, work) => conn.transaction(work) }));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn(async () => ({ id: 'n1' })) }));

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { isEnabled } = require('../config/feature-gates');
const { raiseAdminAlert, composeAdminAlert } = require('../services/admin-alert-compose');
// Every bell spec must pass the real notification rule (it throws under test).
const bellSpecs = () => raiseAdminAlert.mock.calls.map(([, spec]) => { composeAdminAlert(spec); return spec; });
const { handleLeadReply, TEXT_REPLY_BODY, NIGHT_CALL_BODY } = require('../services/lead-call-text-followup');

const REAL_SEND = { sent: true, providerMessageId: 'SM_real_sid', deliveryOutcome: 'accepted' };
// 9:30 PM EDT Oct 20, 2026, and the next morning at 7 AM EDT.
const NIGHT = new Date('2026-10-21T01:30:00Z');
const MORNING = new Date('2026-10-21T11:00:00Z');
const DAY = new Date('2026-10-20T16:00:00Z');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('lead call/text follow-up on PostgreSQL', () => {
  let database;
  const schema = `lead_cb_${randomUUID().replaceAll('-', '')}`;
  const tables = ['customers', 'leads', 'sms_log', 'customer_interactions', 'lead_callback_requests', 'current_customer_quote_texts', 'technicians', 'tech_schedule_blocks'];

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of tables) await database.raw('CREATE TABLE ??.?? AS SELECT * FROM public.?? WITH NO DATA', [schema, table, table]);
    // CREATE TABLE ... AS copies columns only: restore what the rules use.
    const t = `"${schema}".lead_callback_requests`;
    await database.raw(`ALTER TABLE ${t} ALTER COLUMN id SET DEFAULT gen_random_uuid(), ALTER COLUMN state SET DEFAULT 'asked',
      ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await database.raw(`CREATE UNIQUE INDEX ON ${t} (phone) WHERE state IN ('asked', 'scheduled')`);
    await database.raw(`CREATE UNIQUE INDEX ON ${t} (scheduled_for) WHERE state = 'scheduled'`);
    const b = `"${schema}".tech_schedule_blocks`;
    await database.raw(`ALTER TABLE ${b} ALTER COLUMN id SET DEFAULT gen_random_uuid(), ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now()`);
    await database.raw(`CREATE UNIQUE INDEX ON ${b} (source, source_id) WHERE source IS NOT NULL AND source_id IS NOT NULL`);
    mockConn = database;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    isEnabled.mockImplementation(() => true);
    sendCustomerMessage.mockResolvedValue(REAL_SEND);
  });
  afterEach(async () => {
    for (const table of tables) await database.raw('TRUNCATE TABLE ??.?? CASCADE', [schema, table]);
  });
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  // A lead who got our "Reply CALL" text an hour before `when`.
  async function lead(phone, {
    first = 'Pat', last = 'Sample', when = NIGHT, stage = 'new_lead', intake = 'awaiting_service',
    serviceInterest = null, address = null, leadAddress = null, leadType = 'form_submission',
    estimateId = null, leadCreatedAt = null,
  } = {}) {
    const customer = {
      id: randomUUID(), first_name: first, last_name: last, phone, pipeline_stage: stage,
      lead_intake_status: intake, ...(address ? { address_line1: address } : {}),
    };
    const leadAt = leadCreatedAt || when;
    await database('customers').insert({ ...customer, created_at: when, updated_at: when });
    await database('leads').insert({
      id: randomUUID(), customer_id: customer.id, lead_type: leadType,
      ...(serviceInterest !== null ? { service_interest: serviceInterest } : {}),
      ...(leadAddress || address ? { address: leadAddress || address } : {}),
      ...(estimateId ? { estimate_id: estimateId } : {}),
      created_at: leadAt, updated_at: leadAt,
    });
    await database('sms_log').insert({
      id: randomUUID(), customer_id: customer.id, direction: 'outbound', from_phone: '+19412975749', to_phone: phone,
      message_body: "Hello Pat, Waves here. We got your quote request. Reply CALL and we'll call you shortly, or TEXT to handle it right here.",
      twilio_sid: `SM${randomUUID().replaceAll('-', '')}`, status: 'delivered', created_at: new Date(when.getTime() - 3600000),
    });
    return customer;
  }
  const reply = (customer, body, now) => handleLeadReply({ customer, body, fromPhone: customer.phone, smsLogId: randomUUID(), now });
  const sentBodies = () => sendCustomerMessage.mock.calls.map(([input]) => input.body);

  // A current customer whose current-customer quote text (GATE_CURRENT_CUSTOMER_QUOTE_TEXT) reached
  // them an hour before `when`: the same "Reply CALL" words, and the claim row stamped with a real sid.
  async function quotedCustomer(phone, { when = NIGHT, stage = 'active_customer', sid = `SM${randomUUID().replaceAll('-', '')}`, sentAt } = {}) {
    const customer = await lead(phone, { stage, intake: null, when });
    await database('current_customer_quote_texts').insert({
      id: randomUUID(), phone_digits: phone.slice(-10), customer_id: customer.id, twilio_sid: sid, claimed_at: sentAt || new Date(when.getTime() - 3600000),
    });
    return customer;
  }

  test('a current customer our quote text reached: TEXT gets the service question, and the intake machine stays off', async () => {
    const c = await quotedCustomer('+19415550130');
    await expect(reply(c, 'Text', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent', outcome: 'sent' });
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBeNull();
  });

  test('a past customer our quote text reached stays out of the intake machine too', async () => {
    const c = await quotedCustomer('+19415550135', { stage: 'churned' });
    await expect(reply(c, 'text', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent' });
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBeNull();
  });

  // The time answer reads the text against the call request's own created_at, which the database stamps
  // with its real now(); the test clock drives only the replies, so the request is moved onto that clock.
  const onTestClock = (c, at) => database('lead_callback_requests').where({ customer_id: c.id }).update({ created_at: at });

  test('a current customer our quote text reached: a night CALL asks for a time, and the answer books it', async () => {
    const c = await quotedCustomer('+19415550131');
    await expect(reply(c, 'call', NIGHT)).resolves.toMatchObject({ action: 'time_asked' });
    await onTestClock(c, NIGHT);
    await expect(reply(c, '10am', new Date(NIGHT.getTime() + 60000))).resolves.toMatchObject({ action: 'booked' });
    expect(sentBodies()).toEqual([NIGHT_CALL_BODY, "You're all set. We'll call you tomorrow at 10:00 AM."]);
  });

  test('a quote text sent after a lead\'s call request never keeps it once they became a customer', async () => {
    const c = await lead('+19415550137');
    await reply(c, 'call', NIGHT);
    await onTestClock(c, NIGHT);
    await database('customers').where({ id: c.id }).update({ pipeline_stage: 'active_customer' });
    await database('current_customer_quote_texts').insert({
      id: randomUUID(), phone_digits: '9415550137', customer_id: c.id, twilio_sid: `SM${randomUUID().replaceAll('-', '')}`, claimed_at: new Date(NIGHT.getTime() + 30 * 60000),
    });
    await expect(reply({ ...c, pipeline_stage: 'active_customer' }, '10am', new Date(NIGHT.getTime() + 60 * 60000))).resolves.toMatchObject({ reason: 'existing_customer' });
    expect((await database('lead_callback_requests').where({ customer_id: c.id }).first()).state).toBe('cancelled');
  });

  test.each([
    ['a claim with no real sid', { sid: null }],
    ['a quote text over 7 days old', { sentAt: new Date(NIGHT.getTime() - 8 * 24 * 3600000) }],
  ])('%s does not make a current customer a lead', async (_label, opts) => {
    const c = await quotedCustomer('+19415550132', opts);
    await expect(reply(c, 'text', NIGHT)).resolves.toMatchObject({ reason: 'existing_customer' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('an earlier delivered quote text still counts after a later attempt that never settled', async () => {
    const c = await quotedCustomer('+19415550136', { sentAt: new Date(NIGHT.getTime() - 2 * 24 * 3600000) });
    // The next day's form: its claim row is still unresolved (an ambiguous send keeps it, sid NULL).
    await database('current_customer_quote_texts').insert({ id: randomUUID(), phone_digits: '9415550136', customer_id: c.id, twilio_sid: null, claimed_at: new Date(NIGHT.getTime() - 3600000) });
    await expect(reply(c, 'text', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent' });
  });

  test('switch off: a current customer our quote text reached is still not answered', async () => {
    const c = await quotedCustomer('+19415550133');
    isEnabled.mockImplementation((key) => key !== 'currentCustomerQuoteText');
    await expect(reply(c, 'text', NIGHT)).resolves.toMatchObject({ reason: 'existing_customer' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a quote-text read that fails inside a transaction leaves the transaction usable', async () => {
    const { customerBlocker } = require('../services/lead-call-reply-ring');
    const c = await quotedCustomer('+19415550134');
    await expect(database.transaction(async (trx) => {
      await trx.raw('ALTER TABLE current_customer_quote_texts RENAME COLUMN claimed_at TO claimed_at_gone');
      await expect(customerBlocker({ customer: c, digits: '9415550134', asOf: NIGHT }, trx)).resolves.toBe('existing_customer');
      await expect(trx('customers').where({ id: c.id }).first('id')).resolves.toEqual({ id: c.id });
      throw new Error('roll back the rename');
    })).rejects.toThrow('roll back the rename');
  });

  test('TEXT gets the service question once, and a cleared intake state comes back', async () => {
    const c = await lead('+19415550100', { intake: null });
    await expect(reply(c, 'Text', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent', outcome: 'sent' });
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY]);
    expect(sendCustomerMessage.mock.calls[0][0]).toMatchObject({ audience: 'lead', entryPoint: 'lead_call_text_followup' });
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('awaiting_service');
    await expect(reply(c, 'text', NIGHT)).resolves.toMatchObject({ action: 'none', reason: 'sent_today' });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('a TEXT that cancels the booking before the confirmation leaves stops the confirmation', async () => {
    const c = await lead('+19415550122');
    await reply(c, 'call', NIGHT);
    // A TEXT cancels the booking just before the locked handoff runs, as
    // twilio.js would call it with the provider dispatch.
    sendCustomerMessage.mockImplementationOnce(async (input) => {
      await database('lead_callback_requests').where({ customer_id: c.id }).update({ state: 'cancelled' });
      const verdict = await input.withSmsHandoff(async () => REAL_SEND);
      return verdict.sent ? verdict : { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: verdict.code };
    });
    await reply(c, '10am', NIGHT);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(sendCustomerMessage.mock.calls[1][0].withSmsHandoff).toEqual(expect.any(Function));
  });

  test('every follow-up send carries the locked consent handoff', async () => {
    const c = await lead('+19415550123');
    await reply(c, 'text', NIGHT);
    expect(sendCustomerMessage.mock.calls[0][0].withSmsHandoff).toEqual(expect.any(Function));
  });

  test('two TEXT replies handled at once send one text', async () => {
    const c = await lead('+19415550111');
    const results = await Promise.all([reply(c, 'text', NIGHT), reply(c, 'text', NIGHT)]);
    expect(results.map((r) => r.action).sort()).toEqual(['none', 'text_reply_sent']);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('TEXT from a lead waiting on the address puts intake back on the service question', async () => {
    const c = await lead('+19415550118', { intake: 'awaiting_address' });
    await reply(c, 'text', NIGHT);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('awaiting_service');
  });

  test('TEXT, then a night CALL, then TEXT again: the time ask closes though no second text goes', async () => {
    const c = await lead('+19415550119');
    await reply(c, 'text', NIGHT);
    await reply(c, 'call', NIGHT);
    await expect(reply(c, 'text', NIGHT)).resolves.toMatchObject({ reason: 'sent_today' });
    expect(await database('lead_callback_requests').where({ customer_id: c.id, kind: 'call_request' }).first('state')).toEqual({ state: 'cancelled' });
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY, NIGHT_CALL_BODY]);
  });

  test('TEXT after a booked call cancels the call and asks the service question', async () => {
    const c = await lead('+19415550120');
    await reply(c, 'call', NIGHT);
    await reply(c, '10am', NIGHT);
    await expect(reply(c, 'text', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent' });
    expect((await database('lead_callback_requests').where({ customer_id: c.id, kind: 'call_request' }).first()).state).toBe('cancelled');
  });

  test('a service question that did not send leaves the intake state alone', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, deliveryOutcome: 'not_sent' });
    const c = await lead('+19415550121', { intake: 'awaiting_address' });
    await reply(c, 'text', NIGHT);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('awaiting_address');
  });

  test('a night CALL asks for a time; "10am" books 10:00 tomorrow and confirms it', async () => {
    const c = await lead('+19415550101');
    await expect(reply(c, 'CALL', NIGHT)).resolves.toMatchObject({ action: 'time_asked' });
    await expect(reply(c, '10am works', new Date(NIGHT.getTime() + 60000))).resolves.toMatchObject({ action: 'booked' });
    expect(sentBodies()).toEqual([NIGHT_CALL_BODY, "You're all set. We'll call you tomorrow at 10:00 AM."]);
    const row = await database('lead_callback_requests').where({ customer_id: c.id }).first();
    expect(row).toMatchObject({ state: 'scheduled', kind: 'call_request', answer_text: '10am works' });
    expect(new Date(row.scheduled_for).toISOString()).toBe('2026-10-21T14:00:00.000Z');
  });

  test('an answer after midnight says "today"', async () => {
    const c = await lead('+19415550102');
    await reply(c, 'call', NIGHT);
    await reply(c, '9', MORNING);
    expect(sentBodies()[1]).toBe("You're all set. We'll call you today at 9:00 AM.");
  });

  test('"tomorrow at 10" sent the next morning goes to the owner, not to a booking', async () => {
    const c = await lead('+19415550116');
    await reply(c, 'call', NIGHT);
    await expect(reply(c, 'tomorrow at 10', new Date('2026-10-21T12:30:00Z'))).resolves.toMatchObject({ action: 'owner_bell' });
    expect(bellSpecs()[0].why).toContain('another day');
  });

  test('an answer while our question is still settling still books', async () => {
    const c = await lead('+19415550117');
    await reply(c, 'call', NIGHT);
    await database('lead_callback_requests').where({ customer_id: c.id }).update({ send_outcome: null });
    await expect(reply(c, '10am', NIGHT)).resolves.toMatchObject({ action: 'booked' });
  });

  test('two leads asking for the same time get 10:00 and 10:15', async () => {
    const a = await lead('+19415550103', { first: 'Ann' });
    const b = await lead('+19415550104', { first: 'Bo' });
    await reply(a, 'call', NIGHT);
    await reply(b, 'call', NIGHT);
    await reply(a, '10', NIGHT);
    await reply(b, '10am', NIGHT);
    expect(sentBodies().slice(2)).toEqual([
      "You're all set. We'll call you tomorrow at 10:00 AM.",
      "You're all set. We'll call you tomorrow at 10:15 AM.",
    ]);
  });

  test('an unclear time raises one bell with their words and sends nothing', async () => {
    const c = await lead('+19415550105');
    await reply(c, 'call', NIGHT);
    await expect(reply(c, 'after work', NIGHT)).resolves.toMatchObject({ action: 'owner_bell' });
    expect(sentBodies()).toEqual([NIGHT_CALL_BODY]);
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(bellSpecs()[0]).toMatchObject({ area: 'Leads', action: 'call Pat Sample back', severity: 'needs-you', who: 'person' });
    expect(bellSpecs()[0].why).toContain('“after work”');
    expect((await database('lead_callback_requests').where({ customer_id: c.id }).first()).state).toBe('needs_owner');
  });

  test('a time outside 8 AM-8 PM goes to the owner', async () => {
    const c = await lead('+19415550106');
    await reply(c, 'call', NIGHT);
    await reply(c, '6am', NIGHT);
    expect(bellSpecs()[0].why).toBe('Asked for a call at 6:00 AM, outside 8 AM to 8 PM; pick a time with them.');
  });

  test('a daytime CALL leaves the ring to call them; the open time ask stays until the ring rings', async () => {
    const c = await lead('+19415550107');
    await reply(c, 'call', NIGHT);
    // 9 AM EDT.
    await expect(reply(c, 'call', new Date('2026-10-21T13:00:00Z'))).resolves.toMatchObject({ reason: 'ring_handles_day_call' });
    expect((await database('lead_callback_requests').where({ customer_id: c.id }).first()).state).toBe('asked');
  });

  test('two answers handled at once: the first books, the second changes and raises nothing', async () => {
    const c = await lead('+19415550114');
    await reply(c, 'call', NIGHT);
    const results = await Promise.all([reply(c, '10am', NIGHT), reply(c, '11am', NIGHT)]);
    expect(results.filter((r) => r.action === 'booked')).toHaveLength(1);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(sentBodies()).toHaveLength(2);
  });

  test('hasOpenTimeAsk is true only while the question waits on an answer', async () => {
    const { hasOpenTimeAsk } = require('../services/lead-call-text-followup');
    const c = await lead('+19415550115');
    await expect(hasOpenTimeAsk({ customer: c, fromPhone: c.phone, now: NIGHT })).resolves.toBe(false);
    await reply(c, 'call', NIGHT);
    await expect(hasOpenTimeAsk({ customer: c, fromPhone: c.phone, now: NIGHT })).resolves.toBe(true);
    await reply(c, '10am', NIGHT);
    await expect(hasOpenTimeAsk({ customer: c, fromPhone: c.phone, now: NIGHT })).resolves.toBe(false);
  });

  test('a lead who became a customer after the question is not booked', async () => {
    const c = await lead('+19415550112');
    await reply(c, 'call', NIGHT);
    await expect(reply({ ...c, pipeline_stage: 'active_customer' }, '10am', NIGHT)).resolves.toMatchObject({ reason: 'existing_customer' });
    expect(sentBodies()).toEqual([NIGHT_CALL_BODY]);
    expect((await database('lead_callback_requests').where({ customer_id: c.id }).first()).state).toBe('cancelled');
  });

  test('a TEXT that cancels the ask while our question is still sending stays cancelled', async () => {
    const c = await lead('+19415550113');
    sendCustomerMessage.mockImplementationOnce(async () => {
      await database('lead_callback_requests').where({ customer_id: c.id }).update({ state: 'cancelled' });
      return REAL_SEND;
    });
    await reply(c, 'call', NIGHT);
    expect((await database('lead_callback_requests').where({ customer_id: c.id }).first())).toMatchObject({ state: 'cancelled', send_outcome: 'sent' });
  });

  test('an existing customer and a phone with no lead text are never answered', async () => {
    const customer = await lead('+19415550108', { stage: 'active_customer' });
    await expect(reply(customer, 'text', DAY)).resolves.toMatchObject({ reason: 'existing_customer' });
    const stranger = { id: randomUUID(), first_name: 'No', last_name: 'Text', phone: '+19415550109', pipeline_stage: 'new_lead' };
    await database('customers').insert(stranger);
    await expect(reply(stranger, 'text', DAY)).resolves.toMatchObject({ reason: 'no_lead_text' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a night ask that did not send closes and tells the owner', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, deliveryOutcome: 'not_sent' });
    const c = await lead('+19415550110');
    await reply(c, 'call', NIGHT);
    expect((await database('lead_callback_requests').where({ customer_id: c.id }).first())).toMatchObject({ state: 'cancelled', send_outcome: 'not_sent' });
    expect(bellSpecs()[0].why).toBe('Replied CALL after 8 PM; our text asking for a call time did not send.');
  });

  test('form-aware gate ON + allowlisted service + street + linked draft: confirms service and sets estimate_drafted', async () => {
    const c = await lead('+19415550140', {
      serviceInterest: 'Recurring Pest Control + Recurring Lawn Care',
      address: '101 Sample Way',
      estimateId: randomUUID(),
      intake: 'awaiting_service',
    });
    await expect(reply(c, 'TEXT', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent', outcome: 'sent' });
    expect(sentBodies()).toEqual([
      "Great, we can handle it by text! We have your request for pest control and lawn care. Anything specific you're seeing or want us to know?",
    ]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('estimate_drafted');
  });

  test('form-aware gate ON + allowlisted service + street without linked draft: confirms service and clears intake to null', async () => {
    const c = await lead('+19415550146', {
      serviceInterest: 'One-Time Pest Control',
      address: '101 Sample Way',
      estimateId: null,
      intake: 'awaiting_service',
    });
    await expect(reply(c, 'TEXT', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent', outcome: 'sent' });
    expect(sentBodies()).toEqual([
      "Great, we can handle it by text! We have your request for one-time pest control. Anything specific you're seeing or want us to know?",
    ]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBeNull();
  });

  test('form-aware gate OFF: falls back to service question and keeps awaiting_service', async () => {
    isEnabled.mockImplementation((key) => key !== 'leadTextFormAwareReply');
    const c = await lead('+19415550141', {
      serviceInterest: 'Recurring Pest Control + Recurring Lawn Care',
      address: '101 Sample Way',
      estimateId: randomUUID(),
      intake: 'awaiting_service',
    });
    await expect(reply(c, 'TEXT', NIGHT)).resolves.toMatchObject({ action: 'text_reply_sent', outcome: 'sent' });
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('awaiting_service');
  });

  test('form-aware gate ON + unknown or stale (>14d) service: fails closed to service question', async () => {
    const unknown = await lead('+19415550142', {
      serviceInterest: 'Custom Internal Note',
      address: '101 Sample Way',
      intake: null,
    });
    const stale = await lead('+19415550143', {
      serviceInterest: 'Recurring Lawn Care',
      address: '101 Sample Way',
      intake: null,
      leadCreatedAt: new Date(NIGHT.getTime() - 15 * 24 * 3600000),
    });
    await reply(unknown, 'text', NIGHT);
    await reply(stale, 'text', NIGHT);
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY, TEXT_REPLY_BODY]);
    expect((await database('customers').where({ id: unknown.id }).first()).lead_intake_status).toBe('awaiting_service');
    expect((await database('customers').where({ id: stale.id }).first()).lead_intake_status).toBe('awaiting_service');
  });

  test('form-aware gate ON + city-only customer.address_line1: fails closed to service question', async () => {
    const c = await lead('+19415550144', {
      serviceInterest: 'One-Time Pest Control',
      address: 'Parrish',
      leadAddress: 'Parrish, FL 34219',
      intake: 'awaiting_address',
    });
    await reply(c, 'text', NIGHT);
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('awaiting_service');
  });

  test('form-aware gate ON + repeat quote offer newer than lead row: fails closed to service question', async () => {
    const c = await lead('+19415550147', {
      serviceInterest: 'Recurring Pest Control',
      address: '101 Sample Way',
      estimateId: randomUUID(),
      leadCreatedAt: new Date(NIGHT.getTime() - 2 * 3600000),
      intake: 'awaiting_service',
    });
    await database('sms_log').insert({
      id: randomUUID(), customer_id: c.id, direction: 'outbound', from_phone: '+19412975749', to_phone: c.phone,
      message_body: "Hello Pat, Waves here. We got your quote request. Reply CALL and we'll call you shortly, or TEXT to handle it right here.",
      twilio_sid: `SM${randomUUID().replaceAll('-', '')}`, status: 'delivered', created_at: new Date(NIGHT.getTime() - 60000),
    });
    await reply(c, 'text', NIGHT);
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('awaiting_service');
  });

  test('form-aware gate ON + repeat form interaction newer than lead row (no second SMS): fails closed', async () => {
    const c = await lead('+19415550148', {
      serviceInterest: 'Recurring Pest Control',
      address: '101 Sample Way',
      estimateId: randomUUID(),
      leadCreatedAt: new Date(NIGHT.getTime() - 2 * 3600000),
      intake: 'awaiting_service',
    });
    await database('customer_interactions').insert({
      id: randomUUID(),
      customer_id: c.id,
      interaction_type: 'note',
      subject: 'Form submission (existing customer)',
      body: 'Repeat form for Recurring Lawn Care',
      created_at: new Date(NIGHT.getTime() - 60000),
    });
    await reply(c, 'text', NIGHT);
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBe('awaiting_service');
  });

  test('form-aware gate ON + current customer: fails closed to service question (old lead row may not match new form)', async () => {
    const c = await lead('+19415550145', {
      stage: 'active_customer',
      intake: null,
      serviceInterest: 'Recurring Pest Control',
      address: '101 Sample Way',
    });
    await database('current_customer_quote_texts').insert({
      id: randomUUID(), phone_digits: '9415550145', customer_id: c.id,
      twilio_sid: `SM${randomUUID().replaceAll('-', '')}`, claimed_at: new Date(NIGHT.getTime() - 3600000),
    });
    await reply(c, 'text', NIGHT);
    expect(sentBodies()).toEqual([TEXT_REPLY_BODY]);
    expect((await database('customers').where({ id: c.id }).first()).lead_intake_status).toBeNull();
  });

  test('booking a callback puts a reminder-only row on Adam under Block Time, and switching to TEXT removes it', async () => {
    const adamId = randomUUID();
    await database('technicians').insert({
      id: adamId, name: 'Adam', email: `adam-${adamId}@waves.test`, role: 'admin', active: true, auth_token_version: 1,
    });
    const prevAdamEnv = process.env.ADAM_TECHNICIAN_ID;
    delete process.env.ADAM_TECHNICIAN_ID;
    try {
      const c = await lead('+19415550155', { first: 'Pat', last: 'Sample' });
      await expect(reply(c, 'call', NIGHT)).resolves.toMatchObject({ action: 'time_asked' });
      await onTestClock(c, NIGHT);
      await expect(reply(c, '8am', new Date(NIGHT.getTime() + 60000))).resolves.toMatchObject({ action: 'booked' });

      const req = await database('lead_callback_requests').where({ customer_id: c.id }).first();
      const blocks = await database('tech_schedule_blocks').where({ source: 'lead_callback', source_id: req.id });
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toMatchObject({
        technician_id: adamId,
        start_time: '08:00:00',
        end_time: '08:15:00',
        block_type: 'reminder',
        title: 'Callback: Pat Sample',
        reminder_minutes_before: null,
        reminder_at: null,
      });

      // Switching to TEXT cancels the callback and deletes its Block Time reminder row.
      await expect(reply(c, 'text', new Date(NIGHT.getTime() + 120000))).resolves.toMatchObject({ action: 'text_reply_sent' });
      const remaining = await database('tech_schedule_blocks').where({ source: 'lead_callback', source_id: req.id });
      expect(remaining).toHaveLength(0);
    } finally {
      if (prevAdamEnv === undefined) delete process.env.ADAM_TECHNICIAN_ID;
      else process.env.ADAM_TECHNICIAN_ID = prevAdamEnv;
    }
  });
});
