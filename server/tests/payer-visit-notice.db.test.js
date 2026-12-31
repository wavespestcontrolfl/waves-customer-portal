// Real migrated PostgreSQL, the real New Appointment route, email library and text pipeline; only the two providers are
// stand-ins. "Email and text payer" (owner 2026-12-30): the payer hears once each way, and nobody else ever does.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockEmail = jest.fn();
const mockText = jest.fn();
let mockBeforeText = async () => {};
let mockSending = async () => {}; // what happens while a provider has the request
let mockNight = null; // when the window opens, for a booking made at night
jest.mock('../services/messaging/send-window', () => {
  const actual = jest.requireActual('../services/messaging/send-window');
  return { ...actual, isWithinSendWindowET: () => !mockNight, nextSendWindowOpenET: (...args) => mockNight || actual.nextSendWindowOpenET(...args) };
});
jest.mock('../services/sendgrid-mail', () => ({ ...jest.requireActual('../services/sendgrid-mail'), sendOne: async (args) => { await mockSending(); return mockEmail(args); }, isConfigured: () => true }));
jest.mock('../services/messaging/validators/line-type', () => ({ checkLineType: () => ({ ok: true }) }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => {
  const staff = (req, _res, next) => { req.techRole = mockRole; next(); };
  return { ...jest.requireActual('../middleware/admin-auth'), adminAuthenticate: staff, requireAdmin: staff, requireTechOrAdmin: staff };
});

const { randomUUID } = require('node:crypto');
const DATE = '2099-01-13'; // a Tuesday
const GATE = 'GATE_PAYER_VISIT_NOTICE';

postgres('telling the payer about a booked visit', () => {
  let tried; let booked = 0;
  const timeTold = () => jest.spyOn(require('../services/time-promise'), 'loadTimeDisplay').mockImplementation(async (_conn, rows) => new Map(rows.map((row) => [row.id, { showHour: true }]))); // the customer has a time
  let db; let server; let customerId; let payer; let suffix;
  const notices = () => db('payer_visit_notices as n').join('scheduled_services as v', 'v.id', 'n.scheduled_service_id').where({ 'v.customer_id': customerId }).select('n.*');
  const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  // The after-save work: until the notice was tried for every booking so far.
  const settle = async () => {
    for (let i = 0; i < 100 && tried.mock.results.length < booked; i += 1) await pause(100);
    await Promise.all(tried.mock.results.map(({ value }) => value));
  };
  const call = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const book = async (body = {}) => {
    const res = await call('/', {
      customerId, scheduledDate: DATE, windowStart: '08:00', serviceType: 'Quarterly Pest Control Service', estimatedPrice: 89, sendConfirmationSms: false,
      payerId: payer.id, notifyPayerId: payer.id, notifyPayerBy: ['email', 'text'], ...body,
    });
    if (res.status !== 201) throw new Error(`not booked: ${res.status} ${JSON.stringify(res.body)}`);
    booked += 1;
    await settle();
    return res;
  };
  const words = () => mockEmail.mock.calls[0][0];
  const kind = SKIP ? null : require('../services/payer-visit-notice').PAYER_NOT_TOLD_KIND;
  const bells = async () => {
    await db('payer_visit_notices').where({ payer_id: payer.id }).update({ due_at: db.raw("due_at - interval '3 minutes'") });
    return (await kind.load()).filter((bell) => bell.metadata.customerId === customerId);
  };

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    db = require('../models/db');
    jest.spyOn(require('../services/twilio'), 'sendSMS').mockImplementation(async (to, body, options) => { // under the one-text claim
      await mockBeforeText();
      let sent;
      const verdict = await options.withSmsHandoff(async () => { await mockSending(); sent = await mockText(to, body, options); });
      return verdict.ok ? sent : { ...verdict, success: false, preSendBlocked: true, deliveryOutcome: 'not_sent' };
    });
    const app = require('express')().use(require('express').json()).use(require('../routes/admin-schedule'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  });
  beforeEach(async () => {
    process.env[GATE] = 'true';
    mockRole = 'admin';
    process.env.GATE_AUTOINVOICE_PRICED_VISITS = 'true';
    mockSending = async () => {};
    mockBeforeText = async () => {};
    mockNight = null;
    tried = jest.spyOn(require('../services/payer-visit-notice'), 'sendPayerVisitNotice');
    booked = 0;
    mockEmail.mockReset().mockImplementation(async () => ({ messageId: `m-${randomUUID()}` }));
    mockText.mockReset().mockImplementation(async () => ({ success: true, deliveryOutcome: 'accepted', sid: `SM${randomUUID().replace(/-/g, '')}` }));
    customerId = randomUUID();
    suffix = String(Math.floor(Math.random() * 9000) + 1000);
    await db('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Tenant', email: `${customerId}@example.invalid`, phone: `+1941555${suffix}`,
      address_line1: '1200 Sample Lane', city: 'Bradenton', state: 'FL', zip: '34205',
    });
    [payer] = await db('payers').insert({ display_name: 'Synthetic Property Manager', active: true, ap_email: `ap-${suffix}@example.invalid`, ap_phone: `(941) 556-${suffix}` }).returning('*');
  });
  afterEach(async () => {
    delete process.env[GATE];
    delete process.env.GATE_VISIT_HOLD;
    delete process.env.GATE_AUTOINVOICE_PRICED_VISITS;
    tried.mockRestore();
    for (const table of ['appointment_reminders', 'activity_log', 'sms_log', 'scheduled_services']) await db(table).where({ customer_id: customerId }).del();
    await db('email_messages').where({ recipient_id: String(payer.id), recipient_type: 'payer' }).del();
    await db('customers').where({ id: customerId }).del();
    await db('payers').where({ id: payer.id }).del();
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await require('../models/marker-db')().destroy(); await db.destroy(); });

  test('the payer gets one email and one text, in the approved words, with nothing about the customer or the price', async () => {
    const told = timeTold();
    expect((await book({ internalNotes: 'Gate code 4411' })).status).toBe(201);
    told.mockRestore();
    expect(mockEmail).toHaveBeenCalledTimes(1);
    expect(mockText).toHaveBeenCalledTimes(1);
    const [to, text, options] = mockText.mock.calls[0];
    expect(to).toBe(`+1941556${suffix}`);
    expect(text).toBe('Hello! Waves booked Quarterly Pest Control at 1200 Sample Lane. Date: Tuesday, January 13, arriving 8:00 to 10:00 AM. The bill comes to you. Questions? Reply here.');
    expect(options.operatorInitiated).not.toBe(true); // the save sent it, so the night window holds it
    expect(words()).toMatchObject({ to: payer.ap_email, subject: 'Visit booked at 1200 Sample Lane' });
    const body = words().text;
    for (const line of ['Hello,', 'Quarterly Pest Control is booked at a property you pay for.',
      'Date: Tuesday, January 13\nArrival: 8:00 to 10:00 AM\nProperty: 1200 Sample Lane, Bradenton',
      'The bill for this visit comes to you.', 'Questions? Reply to this email.', 'Waves Pest Control']) expect(body).toContain(line);
    expect(body).not.toMatch(/Synthetic|Tenant|\$|89|4411|http/i);
    expect(words().html).not.toMatch(/Synthetic|Tenant|4411|href="[^"]*(portal\.waves|track|unsubscribe)/i);
    expect((await notices()).map((n) => [n.channel, Boolean(n.sent_at)]).sort()).toEqual([['email', true], ['text', true]]);
    expect(await bells()).toEqual([]);
  });

  test('a payer with only a phone is only texted; a repeating series is told once, for its first visit', async () => {
    await db('payers').where({ id: payer.id }).update({ ap_email: null });
    const told = timeTold();
    await book({ isRecurring: true, recurringPattern: 'quarterly', recurringCount: 3, createInvoice: true });
    expect(mockEmail).not.toHaveBeenCalled();
    expect(mockText).toHaveBeenCalledTimes(1);
    expect(mockText.mock.calls[0][1]).toContain('First visit: Tuesday, January 13, arriving 8:00 to 10:00 AM.');
    told.mockRestore();
    expect(await notices()).toHaveLength(1); // three visits, one notice
  });

  test('a unit written on the street line is not named either way', async () => {
    await db('customers').where({ id: customerId }).update({ address_line1: '1200 Sample Lane Apt 4' });
    await book();
    expect(words().subject).toBe('Visit booked at 1200 Sample Lane');
    expect(`${words().text} ${mockText.mock.calls[0][1]}`).not.toMatch(/apt/i);
  });

  test('a code or a stray unit in the address or service name: nothing is said, and the office is told to look', async () => {
    for (const line of ['1200 Sample Lane Apt 4 Gate code 4411', '1200 Sample Lane Unit B rear', 'side gate 4411', '1200 Sample Lane 4411', '1200 Sample Lane 2B', '1200 Sample Lane 2', '1200 Sample Lane gate 12-34', '1200 Sample Lane - key under mat', '1200 Sample Lane - gate: BLUE', '1200 Sample Lane key on walk', '1200 Sample Lane spare key', '1200 Sample St key on walk', '1200 Sample St gate code Ridge', '1200 Gate code Ridge', '1200 Sample Cove key on walk', '1200 Broadway key in alley', '1200 Broadway enter through rear alley']) {
      await db('customers').where({ id: customerId }).update({ address_line1: line });
      expect((await book()).body.warnings.join(' ')).toContain('check the address and service name');
    }
    await db('customers').where({ id: customerId }).update({ address_line1: '1200 Garden Gate Dr' });
    for (const serviceType of ['Pest Control, gate code 4411', 'Pest Control - Unit 4B', 'Pest Control Apt B', 'Pest Control - $89', 'Pest Control for Synthetic', 'Pest Control - gate 12-34']) {
      expect((await book({ serviceType })).body.warnings.join(' ')).toContain('check the address and service name');
    }
    expect(await notices()).toHaveLength(0);
    for (const [i, line] of ['1200 Garden Gate Dr', '4501 Space Coast Blvd', '1200 State Road 70 E', '1200 41st St E', '1200 US Hwy 301 N', "8 St. Armand's Cir", '1200 N Court St', '1200 Palm Cove Cir'].entries()) {
      await db('customers').where({ id: customerId }).update({ address_line1: line });
      await book({ windowStart: `${10 + i}:00` });
      expect(mockText.mock.calls[i][1]).toContain(` at ${line}. `);
    }
  });

  // Each change lands after the notice was read and before its provider is reached.
  const change = (row) => () => db('scheduled_services').where({ customer_id: customerId }).update(row);
  const changes = [
    ['moved', change({ scheduled_date: '2099-01-14' })],
    ['canceled', change({ status: 'cancelled' })],
    ['put on hold', change({ held_at: new Date() })],
    ['given another address', change({ service_address_line1: '1500 Sample Court', service_address_city: 'Bradenton' })],
    ['made free', change({ estimated_price: 0, is_callback: true })],
    ['a new address for the payer', () => db('payers').where({ id: payer.id }).update({ ap_email: 'new@example.invalid', ap_phone: '941-557-0100' })],
    ['gate off', async () => { process.env[GATE] = 'false'; }],
  ];
  test.each(changes)('%s before the email provider: it does not go, and no stored copy is sent later', async (_name, happen) => {
    process.env.GATE_VISIT_HOLD = 'true';
    const library = require('../services/email-template-library');
    const send = library.sendTemplate;
    const late = jest.spyOn(library, 'sendTemplate').mockImplementation(async (input) => { await happen(); return send(input); });
    await book({ notifyPayerBy: ['email'] });
    expect(late).toHaveBeenCalledTimes(1);
    late.mockRestore();
    expect(mockEmail).not.toHaveBeenCalled();
    const [row] = await db('email_messages').where({ recipient_id: String(payer.id), recipient_type: 'payer' });
    const { staleStoredCopyReason } = require('../constants/email-replay-exclusions');
    expect(staleStoredCopyReason([].concat(row.categories))).toMatch(/who pays for it/);
  });
  test.each(changes)('%s before the text provider: it does not go', async (_name, happen) => {
    process.env.GATE_VISIT_HOLD = 'true';
    let reached = 0;
    mockBeforeText = async () => { reached += 1; await happen(); };
    await book({ notifyPayerBy: ['text'] });
    expect(reached).toBe(1);
    expect(mockText).not.toHaveBeenCalled();
  });

  test('while a provider has the request, the visit, the customer and the payer cannot change', async () => {
    const held = [];
    mockSending = async () => {
      for (const [table, id] of [['customers', customerId], ['payers', payer.id]]) {
        held.push(await db(table).where({ id }).forUpdate().noWait().first('id').then(() => `${table} free`, () => table));
      }
      held.push(await db('scheduled_services').where({ customer_id: customerId }).forUpdate().noWait().first('id').then(() => 'visit free', () => 'visit'));
    };
    await book();
    expect(held).toEqual(['customers', 'payers', 'visit', 'customers', 'payers', 'visit']);
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([1, 1]);
  });

  test('an attached estimate sets the address just after the booking saves: the payer is told that address', async () => {
    tried.mockRestore();
    const service = require('../services/payer-visit-notice');
    const send = service.sendPayerVisitNotice;
    tried = jest.spyOn(service, 'sendPayerVisitNotice').mockImplementation(async (id) => {
      await db('scheduled_services').where({ id }).update({ service_address_line1: '1500 Sample Court', service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34205' });
      return send(id);
    });
    await book();
    expect(JSON.stringify(words())).toContain('1500 Sample Court, Bradenton');
    expect(mockText.mock.calls[0][1]).toContain('at 1500 Sample Court.');
    expect(await bells()).toEqual([]);
  });

  test('a change made after the booking and before the notice starts stops it too', async () => {
    tried.mockRestore();
    const service = require('../services/payer-visit-notice');
    const send = service.sendPayerVisitNotice;
    tried = jest.spyOn(service, 'sendPayerVisitNotice').mockImplementation(async (id) => {
      await db('scheduled_services').where({ id }).update({ scheduled_date: '2099-01-14' });
      return send(id);
    });
    await book();
    expect(mockEmail).not.toHaveBeenCalled();
    expect(mockText).not.toHaveBeenCalled();
    expect(await bells()).toHaveLength(1);
    const free = (to) => db('scheduled_services').where({ customer_id: customerId }).update(to);
    await free({ estimated_price: 0, is_callback: true });
    expect(await bells()).toEqual([]);
    await free({ estimated_price: 89, is_callback: false });
    expect(await bells()).toHaveLength(1);
    await db('payers').where({ id: payer.id }).update({ active: false });
    expect(await bells()).toEqual([]); // they no longer pay, so nobody is told to call them
  });

  test('the window closing as the text reaches the provider: it waits for the morning too', async () => {
    const provider = require('../services/twilio').sendSMS;
    provider.mockImplementationOnce(async () => ({ success: false, preSendBlocked: true, deliveryOutcome: 'not_sent', code: 'QUIET_HOURS_HOLD', retryable: true }));
    await db('payers').where({ id: payer.id }).update({ ap_email: null });
    await book();
    const [row] = await db('sms_log').where({ customer_id: customerId, status: 'scheduled' });
    expect(new Date(row.scheduled_for).getTime()).toBeGreaterThan(Date.now());
    expect(mockText).not.toHaveBeenCalled();
  });

  test('booked at night: the email goes, and the text waits for the morning and is checked again', async () => {
    const { dispatchDeferredReplay } = require('../services/messaging/deferred-replay-registry');
    const held = () => db('sms_log').where({ customer_id: customerId, status: 'scheduled' }).orderBy('created_at');
    const replay = (row) => dispatchDeferredReplay(row.metadata.entry_point, { ...row.metadata, scheduled_sms_log_id: row.id }, () => { throw new Error('never the stored words'); });
    mockNight = new Date(Date.now() + 3600000);
    await db('payers').where({ id: payer.id }).update({ ap_email: null });
    await book();
    await book({ windowStart: '14:00' });
    expect(mockText).not.toHaveBeenCalled();
    const [first, second] = await held();
    expect(new Date(first.scheduled_for).getTime()).toBe(mockNight.getTime());
    expect(await bells()).toEqual([]); // it is not late yet
    mockNight = null;
    expect(await replay(first)).toMatchObject({ sent: true });
    expect(mockText).toHaveBeenCalledTimes(1);
    expect(await replay(first)).toMatchObject({ sent: false }); // once
    await db('scheduled_services').where({ id: second.metadata.payer_visit_id }).update({ status: 'cancelled' });
    expect(await replay(second)).toMatchObject({ sent: false, retryable: false });
    expect(mockText).toHaveBeenCalledTimes(1);
  });

  test('a visit with no set time leaves the arrival out', async () => {
    await book({ windowStart: null, windowEnd: null });
    expect(words().text).toContain('Date: Tuesday, January 13\nProperty: 1200 Sample Lane, Bradenton');
    expect(words().text).not.toContain('Arrival');
  });

  test('switch off, gate off, a technician or another tool: nothing is asked for and nothing is sent', async () => {
    await book({ notifyPayerId: undefined });
    process.env[GATE] = 'false';
    await book();
    process.env[GATE] = 'true';
    mockRole = 'technician';
    await book();
    expect(await db('scheduled_services').where({ customer_id: customerId })).toHaveLength(3);
    await require('../routes/admin-schedule').createScheduleBooking({
      actor: { technicianId: null, technicianName: 'Synthetic Tool' },
      body: { customerId, scheduledDate: DATE, windowStart: '08:00', serviceType: 'Quarterly Pest Control', estimatedPrice: 89, sendConfirmationSms: false, payerId: payer.id, notifyPayerId: payer.id, notifyPayerBy: ['email', 'text'] },
    });
    booked += 1;
    await settle();
    expect(await db('scheduled_services').where({ customer_id: customerId })).toHaveLength(4);
    expect(await notices()).toHaveLength(0);
    expect(mockEmail).not.toHaveBeenCalled();
    expect(mockText).not.toHaveBeenCalled();
  });

  test('saved twice, one after the other or at once: told once each way', async () => {
    await book();
    await book();
    const [{ scheduled_service_id: spare }] = await notices();
    await db('scheduled_services').where({ id: spare }).update({ status: 'cancelled' });
    await book(); // the other one still stands
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([1, 1]);
    await Promise.all([book({ windowStart: '14:00' }), book({ windowStart: '14:00' })]);
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([2, 2]);
    expect(await bells()).toEqual([]);
  });

  test('accepted, then not delivered: saving the same booking again still sends nothing', async () => {
    await book({ notifyPayerBy: ['text'] });
    await db('sms_log').where({ customer_id: customerId }).update({ status: 'undelivered' });
    await book({ notifyPayerBy: ['text'] });
    expect(mockText).toHaveBeenCalledTimes(1);
    expect((await notices()).every((row) => row.sent_at)).toBe(true);
  });

  test('further out than a day the customer is told only the day: so is the payer', async () => {
    await book();
    expect(words().text).not.toContain('Arrival');
    expect(mockText.mock.calls[0][1]).toBe('Hello! Waves booked Quarterly Pest Control at 1200 Sample Lane. Date: Tuesday, January 13. The bill comes to you. Questions? Reply here.');
  });

  test('a failed look-up of what the customer was told: the day alone; a city that is not one of ours is left out', async () => {
    const failed = jest.spyOn(require('../services/time-promise'), 'loadTimeDisplay').mockImplementation(async (_conn, rows) => new Map(rows.map((row) => [row.id, { showHour: true, failed: true }])));
    for (const [i, city] of ['Bradenton gate BLUE', 'Bradenton #4411', 'Bradenton (941) 555-0100'].entries()) {
      await db('customers').where({ id: customerId }).update({ city });
      await book({ windowStart: `${10 + i}:00` });
      expect(mockEmail.mock.calls[i][0].text).toContain('Property: 1200 Sample Lane\n');
    }
    failed.mockRestore();
    expect(`${words().text} ${mockText.mock.calls[0][1]}`).not.toMatch(/Arrival|arriving|BLUE/);
  });

  test('only the ways the switch named are used, even when the payer has more by now', async () => {
    await book({ notifyPayerBy: ['email'] });
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([1, 0]);
  });

  test('booked today for a time already over: nothing goes out', async () => {
    const { etDateString, etParts } = require('../utils/datetime-et');
    if (etParts().hour < 3) return; // too early for a window to be over
    const res = await book({ scheduledDate: etDateString(), windowStart: '00:00', windowEnd: '01:00' });
    expect(res.body.warnings.join(' ')).toContain('its time has passed');
    expect(mockEmail).not.toHaveBeenCalled();
    expect(mockText).not.toHaveBeenCalled();
  });

  test('two units of one street address are two visits, each told', async () => {
    await db('customers').where({ id: customerId }).update({ address_line2: 'Apt 1' });
    await book();
    await db('customers').where({ id: customerId }).update({ address_line2: 'Apt 2' });
    await book();
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([2, 2]);
    expect(JSON.stringify([mockEmail.mock.calls, mockText.mock.calls])).not.toMatch(/Apt/);
  });

  test('a visit moved away, skipped, paid by the customer, made free or put on hold: its old time booked again is told again', async () => {
    await book();
    await db('scheduled_services').where({ customer_id: customerId }).update({ scheduled_date: '2099-01-20' });
    await book();
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([2, 2]);
    await db('scheduled_services').where({ customer_id: customerId, scheduled_date: DATE }).update({ status: 'skipped' });
    await book();
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([3, 3]);
    await db('scheduled_services').where({ customer_id: customerId, scheduled_date: DATE }).update({ payer_id: null, self_pay_override: true });
    await book();
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([4, 4]);
    await db('scheduled_services').where({ customer_id: customerId, scheduled_date: DATE }).update({ estimated_price: 0, is_callback: true });
    await book();
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([5, 5]);
    process.env.GATE_VISIT_HOLD = 'true';
    await db('scheduled_services').where({ customer_id: customerId, scheduled_date: DATE }).update({ held_at: new Date() });
    await book();
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([6, 6]);
  });

  test('a visit canceled and booked again is told again', async () => {
    await book();
    await db('scheduled_services').where({ customer_id: customerId }).update({ status: 'cancelled' });
    await book();
    expect([mockEmail.mock.calls.length, mockText.mock.calls.length]).toEqual([2, 2]);
    expect(await bells()).toEqual([]);
    // Canceled and booked a third time, and nothing goes out: the first two that did never hide it.
    await db('scheduled_services').where({ customer_id: customerId }).update({ status: 'cancelled' });
    mockEmail.mockRejectedValue(new Error('down'));
    mockText.mockRejectedValue(new Error('down'));
    await book();
    expect(await bells()).toHaveLength(1);
  });

  test('never to the customer: an address or number that is also theirs is not used', async () => {
    await db('payers').where({ id: payer.id }).update({ ap_email: `${customerId}@EXAMPLE.invalid`, ap_phone: `941-555-${suffix}` });
    expect((await book()).body.warnings.join(' ')).toContain('they have no email or phone of their own');
    await db('customers').where({ id: customerId }).update({ email: `jane${suffix}@gmail.com`, phone: `+1941554${suffix}`, secondary_phone: `(941) 555-${suffix}` });
    await db('payers').where({ id: payer.id }).update({ ap_email: `Ja.ne${suffix}+bills@googlemail.com` });
    expect((await book()).body.warnings.join(' ')).toContain('they have no email or phone of their own');
    expect(mockEmail).not.toHaveBeenCalled();
    expect(mockText).not.toHaveBeenCalled();
  });

  test('somebody else than the form showed, a free visit or a past day: the booking stands, nothing goes out, the office is told', async () => {
    const [other] = await db('payers').insert({ display_name: 'Another Payer', active: true, ap_email: 'other@example.invalid' }).returning('*');
    const answers = [await book({ notifyPayerId: other.id }), await book({ selfPayOverride: true, payerId: undefined }), await book({ estimatedPrice: 0, isCallback: true }), await book({ serviceType: 'Waves Assessment', estimatedPrice: undefined })];
    process.env.GATE_AUTOINVOICE_PRICED_VISITS = 'false'; // a priced visit that completion would not invoice
    answers.push(await book({ windowStart: '15:00' }));
    await db('payers').where({ id: other.id }).del();
    expect(answers[2].body.warnings.join(' ')).toContain('no bill will go to them');
    for (const res of answers) {
      expect(res.status).toBe(201);
      expect(res.body.warnings.join(' ')).toContain('The payer was not told about this visit');
    }
    expect(mockEmail).not.toHaveBeenCalled();
    expect(mockText).not.toHaveBeenCalled();
  });

  test('one way failing never stops the other or the booking; a payer reached by neither rings one bell until the visit is off', async () => {
    mockEmail.mockRejectedValue(Object.assign(new Error('down'), { code: 500 }));
    await book();
    expect(mockText).toHaveBeenCalledTimes(1);
    expect(await bells()).toEqual([]);
    await db('messaging_suppression').insert({ phone: `+1941556${suffix}`, reason: 'opt_out', active: true });
    await book({ windowStart: '14:00' });
    await db('messaging_suppression').where({ phone: `+1941556${suffix}` }).del();
    expect(mockText).toHaveBeenCalledTimes(1); // STOP stops it
    const rung = await bells();
    expect(rung).toHaveLength(1);
    expect(require('../services/admin-alert-compose').composeAdminAlert(rung[0].spec).headline).toBe('Schedule — tell a payer about a booked visit');
    await db('scheduled_services').where({ customer_id: customerId }).update({ status: 'cancelled' });
    expect(await bells()).toEqual([]);
  });

  test('a number that is not this visit’s payer is refused by the text pipeline itself', async () => {
    const { checkPayerRecipient } = require('../services/messaging/validators/payer-recipient');
    const { resolvePolicy } = require('../services/messaging/policy');
    await db('payers').where({ id: payer.id }).update({ ap_email: null });
    mockText.mockRejectedValue(new Error('down'));
    await book();
    const [{ scheduled_service_id: visit }] = await notices();
    const check = (to) => checkPayerRecipient({ to, customerId, metadata: { payer_visit_id: visit } }, resolvePolicy('customer', 'payer_visit_notice'));
    expect(await check(`+1941556${suffix}`)).toEqual({ ok: true });
    expect(await check(`+1941555${suffix}`)).toMatchObject({ ok: false, code: 'PAYER_RECIPIENT_MISMATCH' });
    await db('payers').where({ id: payer.id }).update({ active: false });
    expect(await check(`+1941556${suffix}`)).toMatchObject({ ok: false });
  });

  test('the form offers the switch only while the gate is on', async () => {
    const offer = async () => (await call(`/card-request-availability?customerId=${customerId}`)).body;
    await db('customers').where({ id: customerId }).update({ payer_id: payer.id });
    expect(await offer()).toMatchObject({ payerNotice: true, payer: { id: payer.id, ap_phone: payer.ap_phone } });
    process.env[GATE] = 'false';
    expect(await offer()).not.toHaveProperty('payerNotice');
  });
});
