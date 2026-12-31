/**
 * One 72-hour and one 24-hour reminder for a customer's whole day (GATE_DAY_REMINDER_FIRST_STOP) against a real migrated
 * schema: the real scan (checkAndSendReminders), the real settings, consent rules, templates and audit rows. The one thing
 * stubbed is the message boundary (sendCustomerMessage after its consent check, the email sender), so nothing can reach a
 * customer. Customers, addresses and phone numbers are synthetic. Runs when DATABASE_URL is set (CI's "DB-gated suites"
 * step, or a private local clone named waves_qa_<32 hex>). It inserts its own rows and deletes exactly those.
 */
jest.mock('../models/db', () => new Proxy((...args) => mockPg(...args), {
  get: (_, key) => (typeof mockPg[key] === 'function' ? mockPg[key].bind(mockPg) : mockPg[key]),
}));
const mockLog = (...a) => { if (process.env.SHOW_LOGS) process.stderr.write(`${a.join(' ')}\n`); };
jest.mock('../services/logger', () => ({ info: jest.fn(mockLog), warn: jest.fn(mockLog), error: jest.fn(mockLog) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/appointment-email', () => ({ sendAppointmentReminderEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (url) => url), existingShortUrlFor: jest.fn(async () => null) }));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('node:crypto');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const connection = process.env.DATABASE_URL;
if (connection) {
  const url = new URL(connection);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  const own = /^\/waves_qa_[0-9a-f]{32}$/.test(url.pathname) || (process.env.CI === 'true' && url.pathname === '/waves_test');
  if (!local || !own) throw new Error('Reminder-day Postgres tests require a private waves_qa_ clone or CI\'s waves_test.');
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(120000);

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { sendAppointmentReminderEmail } = require('../services/appointment-email');
const GATES = ['GATE_DAY_REMINDER_FIRST_STOP', 'GATE_APPOINTMENT_PAGE', 'GATE_APP_PROPERTY_SCOPE', 'GATE_APP_PROPERTY_TEXTS', 'GATE_SAME_DAY_REMINDER_DIGEST'];
const REAL_TIMERS = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'];
const TODAY = etDateString();
const dayPlus = (n) => etDateString(addETDays(parseETDateTime(`${TODAY}T12:00`), n));
const TOMORROW = dayPlus(1);
const RENTAL = 'rental_owned';

postgres('one reminder for a customer\'s day', () => {
  let Reminders;
  let dayVisitsField;
  const made = { customers: [], rows: [], payers: [] };
  const savedEnv = {};
  let auditDown;
  let muted; // reported as sent, no phone company message id: a disabled template or a gated send
  let refuse; // (input) => a sendCustomerMessage result that is not a send, or null

  beforeAll(() => {
    [...GATES, 'GATE_REMINDER_24H_ALWAYS_EMAIL', 'GATE_LAWN_PREVISIT_LINE', 'GATE_DAY_ONLY_PROMISE', 'JWT_SECRET'].forEach((g) => { savedEnv[g] = process.env[g]; });
    process.env.JWT_SECRET = 'reminder-day-test-secret-0123456789abcdef';
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 6 } });
    Reminders = require('../services/appointment-reminders');
    dayVisitsField = require('../routes/appointment-public')._test.dayVisitsField;
  });
  beforeEach(() => {
    jest.clearAllMocks();
    refuse = () => null;
    auditDown = false;
    muted = false;
    GATES.forEach((g) => { process.env[g] = 'true'; });
    process.env.GATE_REMINDER_24H_ALWAYS_EMAIL = 'true';
    sendCustomerMessage.mockImplementation(async (input) => {
      const consent = require('../services/messaging/validators/consent');
      const verdict = await consent.checkConsentForPurpose(input, require('../services/messaging/policy').PURPOSE_POLICY[input.purpose], await consent.loadContactState(input));
      if (!verdict.ok) return { sent: false, blocked: true, code: verdict.code };
      const ready = input.preDispatchCheck ? await input.preDispatchCheck({ channel: 'sms' }) : { ok: true };
      if (!ready.ok) return { sent: false, blocked: true, code: ready.code };
      const refused = refuse(input);
      if (refused) return refused;
      if (auditDown) return { sent: true, providerMessageId: 'SMunlogged', deliveryOutcome: 'accepted', auditLogId: null };
      const providerOutcome = { provider: 'twilio', providerMessageId: muted ? 'template-disabled' : `SM${randomUUID().replace(/-/g, '')}`, sentAt: new Date().toISOString() };
      await require('../services/messaging/audit').persistAudit({ input, segmentMeta: {}, providerOutcome });
      return { sent: true, providerMessageId: providerOutcome.providerMessageId, deliveryOutcome: muted ? 'not_sent' : 'accepted' };
    });
  });
  afterEach(async () => {
    jest.useRealTimers();
    // The scan reads every open row, so each test leaves none behind.
    await mockPg('appointment_reminders').whereIn('scheduled_service_id', made.rows).update({ cancelled: true });
  });
  afterAll(async () => {
    Object.keys(savedEnv).forEach((g) => { if (savedEnv[g] === undefined) delete process.env[g]; else process.env[g] = savedEnv[g]; });
    if (!mockPg) return;
    await mockPg('messaging_audit_log').whereIn('customer_id', made.customers).del();
    await mockPg('estimate_card_holds').whereIn('customer_id', made.customers).del();
    await mockPg('appointment_reminders').whereIn('scheduled_service_id', made.rows).del();
    await mockPg('scheduled_services').whereIn('id', made.rows).del();
    for (const t of ['property_notification_prefs', 'customer_properties', 'notification_prefs']) await mockPg(t).whereIn('customer_id', made.customers).del();
    await mockPg('customers').whereIn('id', made.customers).del();
    await mockPg('payers').whereIn('id', made.payers).del();
    await mockPg.destroy();
  });

  // homes: [relationship | null], the first one the primary. extra: customers columns. prefs: notification_prefs columns.
  async function makeCustomer(homes, { extra = {}, prefs = {} } = {}) {
    const id = randomUUID();
    await mockPg('customers').insert({
      id, first_name: 'Jordan', last_name: 'Synthetic', email: `${id}@example.invalid`,
      phone: testPhone(), active: true, property_type: 'residential',
      address_line1: '1 Example Court', city: 'Parrish', state: 'FL', zip: '34219', pipeline_stage: 'active_customer',
      autopay_enabled: false, line_type: 'mobile', ...extra,
    });
    made.customers.push(id);
    const row = { sms_enabled: true, service_reminder_72h: true, service_reminder_24h: true, ...prefs };
    await mockPg('notification_prefs').insert({ customer_id: id, ...row }).onConflict('customer_id').merge(row);
    const props = homes.map(() => randomUUID());
    await mockPg('customer_properties').insert(homes.map((relationship, i) => ({
      id: props[i], customer_id: id, is_primary: i === 0, active: true, relationship,
      address_line1: `${i + 1} Example Court`, city: 'Parrish', state: 'FL', zip: '34219', source: 'manual',
    })));
    return { id, props };
  }
  async function visit(customer, home, start, { day = TOMORROW, reminder = {}, ...more } = {}) {
    const [row] = await mockPg('scheduled_services').insert({
      customer_id: customer.id, property_id: customer.props[home], service_type: 'Quarterly Pest Control', scheduled_date: day,
      window_start: start, window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, status: 'confirmed', is_recurring: true,
      estimated_duration_minutes: 60, track_state: 'scheduled', reschedule_token: randomUUID().replace(/-/g, '').repeat(2), ...more,
    }).returning('*');
    made.rows.push(row.id);
    const old = new Date(Date.now() - 20 * 86400000);
    await mockPg('appointment_reminders').insert({
      scheduled_service_id: row.id, customer_id: customer.id, appointment_time: parseETDateTime(`${day}T${start}`), service_type: row.service_type,
      confirmation_sent: true, reminder_72h_sent: day === TOMORROW, source: 'admin_manual', created_at: old, updated_at: old, ...reminder,
    });
    return row;
  }
  // Only Date is faked. `clock`: the time of the latest pass.
  let clock = parseETDateTime(`${TODAY}T12:00`);
  async function atClock(fn) {
    jest.useFakeTimers({ now: clock, doNotFake: REAL_TIMERS });
    try { return await fn(); } finally { jest.useRealTimers(); }
  }
  // One pass of the scan at an ET clock time today.
  async function scan(time = '12:00', day = TODAY) {
    clock = parseETDateTime(`${day}T${time}`);
    const results = await atClock(() => Reminders.checkAndSendReminders());
    expect(results.errors).toBe(0);
    return results;
  }
  // The scan reads every open row in the database: only this suite's own customers count.
  const texts = () => sendCustomerMessage.mock.calls.map(([m]) => m).filter((m) => made.customers.includes(m.customerId));
  const about = () => texts().map((m) => m.appointmentId);
  const emails = () => sendAppointmentReminderEmail.mock.calls.map(([m]) => m.scheduledServiceId).filter((id) => made.rows.includes(id));
  const labels = () => sendAppointmentReminderEmail.mock.calls.map(([m]) => m).filter((m) => made.rows.includes(m.scheduledServiceId)).map((m) => m.serviceLabel);
  const sentFlag = async (row, col = 'reminder_24h_sent') => (await mockPg('appointment_reminders').where({ scheduled_service_id: row.id }).first())[col];
  // The page opened from the day text about this visit (its link carries the signed key), or from any other link to it.
  const dayKeyOf = (row) => texts().filter((m) => m.appointmentId === row.id).map((m) => m.body.match(/\?day=([0-9a-f]+)/)?.[1]).filter(Boolean).pop();
  // Read at the clock of the latest pass. At the real clock a run before 7:45 AM is over 24.25 hours from tomorrow's 8:00, and
  // the page then shows only the day.
  const list = (row, key = dayKeyOf(row)) => atClock(() => dayVisitsField(row, key)).then((f) => f.dayVisits);

  test('rental first, own home, family home: one standard text and one email, about the first stop; the page lists the day', async () => {
    const c = await makeCustomer(['own_home', RENTAL, 'family_home']);
    const [a, b, d] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00'), await visit(c, 2, '14:00', { service_type: 'Lawn Care' })];
    expect(await list(a)).toBeUndefined();
    await scan(); await scan('12:15');
    expect(about()).toEqual([a.id]);
    expect(emails()).toEqual([a.id]);
    expect(texts()[0].body).toBe(`Hi Jordan, your 3 Waves services are tomorrow, first arrival 8:00 AM-10:00 AM.\n\nEverything about your visit: ${texts()[0].body.match(/visit: (\S+)/)[1]}`);
    expect(labels()).toEqual(['3 services']);
    expect(texts()[0].body).toContain(`/appointment/${a.reschedule_token}`);
    expect(await Promise.all([a, b, d].map((v) => sentFlag(v)))).toEqual([true, true, true]);
    expect(await list(a)).toEqual([
      { address: '2 Example Court', service: 'Quarterly Pest Control', arrivalWindow: '8:00 AM - 10:00 AM', dayOnly: false, state: 'scheduled', thisVisit: true },
      { address: '1 Example Court', service: 'Quarterly Pest Control', arrivalWindow: '9:00 AM - 11:00 AM', dayOnly: false, state: 'scheduled', thisVisit: false },
      { address: '3 Example Court', service: 'Lawn Care', arrivalWindow: '2:00 PM - 4:00 PM', dayOnly: false, state: 'scheduled', thisVisit: false },
    ]);
    // Only the page the text links to: another visit's older link never starts showing the day.
    expect(await list(b)).toBeUndefined();
  });

  test.each([[true], [false]])('several services at one time: one 72-hour and one 24-hour reminder, naming every service (day gate %s)', async (dayGate) => {
    if (!dayGate) delete process.env.GATE_DAY_REMINDER_FIRST_STOP;
    const names = ['Quarterly Pest Control', 'Monthly Lawn Care Service', 'Quarterly Tree & Shrub Care Service'];
    for (const day of [dayPlus(3), TOMORROW]) {
      const c = await makeCustomer(['own_home']);
      const rows = [];
      // The later saves of one time are registered as covered by the first one's reminder.
      for (const [i, service_type] of names.entries()) rows.push(await visit(c, 0, '09:00', { day, service_type, reminder: i ? { suppressed_by_sibling: true, confirmation_sent: true, reminder_72h_sent: true, reminder_24h_sent: true } : {} }));
      await scan(); await scan('12:15');
      const mine = texts().filter((m) => m.customerId === c.id);
      expect(mine).toHaveLength(1);
      expect(mine[0].body).toContain(`your Waves Quarterly Pest Control, Monthly Lawn Care and Quarterly Tree & Shrub Care services are ${day === TOMORROW ? 'tomorrow' : ''}`);
      expect(mine[0].body).not.toContain('/reschedule/');
      const mail = sendAppointmentReminderEmail.mock.calls.map(([m]) => m).filter((m) => rows.some((r) => r.id === m.scheduledServiceId));
      mail.forEach((m) => expect(m.serviceLabel).toMatch(/ and Quarterly Tree & Shrub Care services$/));
    }
  });

  test('gate off: the rental stays quiet, every other home gets its own, no list', async () => {
    delete process.env.GATE_DAY_REMINDER_FIRST_STOP;
    const c = await makeCustomer(['own_home', RENTAL, 'family_home']);
    const [a, b, d] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00'), await visit(c, 2, '11:00')];
    await scan();
    expect(new Set(about())).toEqual(new Set([b.id, d.id]));
    expect(await list(a)).toBeUndefined();
  });

  test('two services at one home at different times: one text', async () => {
    const c = await makeCustomer(['own_home']);
    const [a] = [await visit(c, 0, '08:00'), await visit(c, 0, '13:00', { service_type: 'Lawn Care' })];
    await scan();
    expect(about()).toEqual([a.id]);
    expect((await list(a)).map((v) => v.service)).toEqual(['Quarterly Pest Control', 'Lawn Care']);
  });

  test('every home quiet: silent', async () => {
    const c = await makeCustomer([null, RENTAL, 'managed_for_client']);
    await visit(c, 1, '08:00'); await visit(c, 2, '09:00');
    await scan();
    expect(texts()).toEqual([]);
    expect(emails()).toEqual([]);
  });

  test('the customer\'s own "off" wins: on their row, or on the rental\'s own row', async () => {
    const off = await makeCustomer(['own_home', RENTAL], { prefs: { service_reminder_24h: false } });
    await visit(off, 1, '08:00'); await visit(off, 0, '09:00');
    const refused = await makeCustomer(['own_home', RENTAL, 'family_home']);
    await mockPg('property_notification_prefs').insert({ property_id: refused.props[1], customer_id: refused.id, service_reminder_24h: false });
    const [, b] = [await visit(refused, 1, '08:00'), await visit(refused, 0, '09:00'), await visit(refused, 2, '10:00')];
    await scan();
    expect(about()).toEqual([b.id]);
  });

  test('texts off, a landline, or email only: never a borrowed text', async () => {
    const stop = await makeCustomer(['own_home', RENTAL], { prefs: { sms_enabled: false } });
    await visit(stop, 1, '08:00'); await visit(stop, 0, '09:00');
    const landline = await makeCustomer(['own_home', RENTAL], { extra: { line_type: 'landline' } });
    const quiet = [await visit(landline, 1, '08:00')]; await visit(landline, 0, '09:00');
    const mail = await makeCustomer(['own_home', RENTAL], { prefs: { service_reminder_24h_channel: 'email', service_reminder_24h_channel_explicit: true } });
    quiet.push(await visit(mail, 1, '08:00')); const own = await visit(mail, 0, '09:00');
    await scan();
    expect(texts().filter((m) => m.customerId !== landline.id)).toEqual([]);
    expect(emails()).toContain(own.id);
    for (const row of quiet) expect([...about(), ...emails()]).not.toContain(row.id);
  });

  test('two customers never share a day', async () => {
    const [c1, c2] = [await makeCustomer(['own_home']), await makeCustomer(['own_home'])];
    const [a, b] = [await visit(c1, 0, '08:00'), await visit(c2, 0, '09:00')];
    await scan();
    expect(new Set(about())).toEqual(new Set([a.id, b.id]));
  });

  test('a service contact or a payer: today\'s texts, no list', async () => {
    const contact = await makeCustomer(['own_home', RENTAL, 'family_home'], {
      extra: { service_contact_name: 'Casey Tenant', service_contact_phone: '+19415550199', service_contact_role: 'tenant' },
    });
    const [a, b, d] = [await visit(contact, 1, '08:00'), await visit(contact, 0, '09:00'), await visit(contact, 2, '10:00')];
    const billed = await makeCustomer(['own_home', RENTAL]);
    const [payer] = await mockPg('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
    made.payers.push(payer.id);
    const [e, f] = [await visit(billed, 1, '08:00'), await visit(billed, 0, '09:00', { payer_id: payer.id })];
    await scan();
    expect(new Set(about())).toEqual(new Set([b.id, d.id, f.id]));
    expect([await list(a), await list(b), await list(e)]).toEqual([undefined, undefined, undefined]);
  });

  test('a service contact added after the text: the list goes away', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    expect(await list(a)).toHaveLength(2);
    await mockPg('customers').where({ id: c.id }).update({ service_contact_name: 'Casey Tenant', service_contact_phone: '+19415550199' });
    expect(await list(a)).toBeUndefined();
    // The text named the first visit only and its page is closed now, so the other visit speaks for itself, once.
    expect(about()).toEqual([a.id]);
    await scan('12:15');
    const after = about();
    expect(after.slice(1)).toContain(b.id);
    await scan('12:30');
    expect(about()).toEqual(after);
  });

  test('a visit added or moved after the text still gets its own', async () => {
    const c = await makeCustomer(['own_home', 'family_home', 'own_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    const added = await visit(c, 2, '10:00');
    await scan('12:15');
    expect(about()).toEqual([a.id, added.id]);
    await mockPg('scheduled_services').where({ id: b.id }).update({ window_start: '11:00', window_end: '12:00' });
    await scan('12:30');
    expect(about()).toEqual([a.id, added.id, b.id]);
  });

  test('a visit now at another hour than the customer was told speaks for itself', async () => {
    const c = await makeCustomer(['own_home', 'family_home', 'own_home']);
    const [a, b, d] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 2, '10:00')];
    await require('../services/messaging/audit').persistAudit({
      input: { to: '+19415550100', body: 'x', customerId: c.id, appointmentId: b.id, audience: 'customer', purpose: 'appointment_reminder_72h', channel: 'sms',
        renderedSlotMs: parseETDateTime(`${TOMORROW}T14:00`).getTime(), metadata: { original_message_type: 'reminder_72h' } },
      segmentMeta: {}, providerOutcome: { provider: 'twilio', providerMessageId: `SM${randomUUID().replace(/-/g, '')}`, sentAt: new Date(Date.now() - 2 * 86400000).toISOString() },
    });
    await scan();
    expect(new Set(about())).toEqual(new Set([a.id, b.id]));
    expect(await sentFlag(d)).toBe(true);
  });

  test('a card-on-file fee notice is never covered', async () => {
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00')];
    const hold = jest.spyOn(require('../services/estimate-card-holds'), 'heldCardForScheduledService').mockImplementation(async (id) => (id === b.id ? { id: 'held' } : null));
    await scan();
    hold.mockRestore();
    expect(about()).toEqual([b.id]);
    expect(await sentFlag(a)).toBe(true); // closed by its own quiet rule
  });

  test('the text is held: the day waits, then goes out once', async () => {
    const c = await makeCustomer(['own_home', RENTAL, 'family_home'], { prefs: { service_reminder_24h_channel: 'sms', service_reminder_24h_channel_explicit: true } });
    const [a, b] = [await visit(c, 1, '10:00'), await visit(c, 0, '11:00'), await visit(c, 2, '12:00')];
    refuse = () => ({ sent: false, blocked: true, code: 'MOVE_HOLD' });
    await scan('10:15');
    expect(about()).toEqual([a.id]);
    expect([await sentFlag(a), await sentFlag(b)]).toEqual([false, false]);
    refuse = () => null;
    await scan('10:30');
    expect(about()).toEqual([a.id, a.id]);
    expect([await sentFlag(a), await sentFlag(b)]).toEqual([true, true]);
  });

  test('still held two hours after it was due, or not accepted: the others go out on their own', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '10:00'), await visit(c, 1, '11:00')];
    refuse = (m) => (m.appointmentId === a.id ? { sent: false, blocked: true, code: 'MOVE_HOLD' } : null);
    await scan('12:30');
    expect(about()).toEqual([a.id, b.id]);
    const c2 = await makeCustomer(['own_home', 'family_home']);
    const [d, e] = [await visit(c2, 0, '10:00'), await visit(c2, 1, '11:00')];
    refuse = (m) => ([a.id, d.id].includes(m.appointmentId) ? { sent: false, blocked: true, code: 'LANDLINE' } : null);
    await scan('12:45');
    expect(about()).toContain(e.id);
  });

  test('before 8 AM the whole day waits, quiet first stop included', async () => {
    jest.replaceProperty(require('../config/feature-gates').gates, 'smsSendWindow', true);
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a, b] = [await visit(c, 1, '07:00'), await visit(c, 0, '08:00')];
    await scan('07:30');
    expect(about()).toEqual([]);
    expect([await sentFlag(a), await sentFlag(b)]).toEqual([false, false]);
    await scan('08:00');
    expect(about()).toEqual([a.id]);
    jest.restoreAllMocks();
  });

  // Runs `change` when the scan calls `name` on `module`, then lets the real one answer.
  const during = (module, name, change) => {
    const real = module[name];
    return jest.spyOn(module, name).mockImplementation(async (...args) => { await change(); return real.apply(module, args); });
  };
  const switchOff = (c) => () => mockPg('notification_prefs').where({ customer_id: c.id }).update({ service_reminder_24h: false });

  test('the day changed between the plan and the send: nothing goes out until it is planned again', async () => {
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00')];
    // The one home that has the reminder on loses its visit, so the rental has nobody to speak for.
    const spy = during(require('../services/estimate-card-holds'), 'cardHoldReminderLine',
      () => mockPg('scheduled_services').where({ id: b.id }).update({ status: 'cancelled' }));
    await scan();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect([...about(), ...emails()]).toEqual([]);
    expect(await sentFlag(a)).toBe(false);
    await scan('12:15');
    expect([...about(), ...emails()]).toEqual([]);
    expect(await sentFlag(a)).toBe(true);
  });

  test('switched off while the text is being written: the consent check refuses it', async () => {
    const c = await makeCustomer(['own_home', RENTAL]);
    await visit(c, 1, '08:00');
    await visit(c, 0, '09:00');
    const spy = during(require('../routes/admin-sms-templates'), 'getTemplate', switchOff(c));
    await scan();
    spy.mockRestore();
    const answers = await Promise.all(sendCustomerMessage.mock.results.map((r) => r.value));
    expect(answers.map((r) => [r.sent, r.code])).toEqual([[false, 'PURPOSE_OPTED_OUT']]);
    // The quiet home borrowed the reminder for a text: refused, its email copy does not go either.
    expect(emails()).toEqual([]);
  });

  test('the first stop is cancelled after the text: the visits it stood for get their reminder back, once', async () => {
    const c = await makeCustomer(['own_home', RENTAL, 'family_home']);
    const [a, b, d] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00'), await visit(c, 2, '10:00')];
    await scan();
    await mockPg('scheduled_services').where({ id: a.id }).update({ status: 'cancelled' });
    expect((await list(a)).map((v) => v.address)).toEqual(['1 Example Court', '3 Example Court']);
    // The fake clock stamps the first text at noon; the reopen is stamped later, as in life.
    await scan('12:15'); await scan('12:30');
    expect(about()).toEqual([a.id, b.id]);
    expect(await sentFlag(d)).toBe(true);
  });

  test('two visits at one hour: the text is about the one the route puts first', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [tech] = await mockPg('technicians').insert({ name: 'Synthetic Tech' }).returning('id');
    // The ids sort the other way round, so id order cannot pass by luck.
    const id = (head) => `${head}${randomUUID().slice(1)}`;
    await visit(c, 0, '08:00', { id: id('0'), technician_id: tech.id, route_order: 2 });
    const first = await visit(c, 1, '08:00', { id: id('f'), technician_id: tech.id, route_order: 1 });
    await scan();
    expect(about()).toEqual([first.id]);
    expect((await list(first)).map((v) => [v.address, v.thisVisit])).toEqual([['2 Example Court', true], ['1 Example Court', false]]);
    await mockPg('scheduled_services').where({ customer_id: c.id }).update({ technician_id: null });
    await mockPg('technicians').where({ id: tech.id }).del();
  });

  test('a booking the office has not reviewed is not on the page, so it keeps its own reminder', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const { DISPATCH_OWNED_PENDING_SOURCE_ACTIONS: [source] } = require('../services/call-booking-source-actions');
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00', { status: 'pending', source_action: source, customer_confirmed: false })];
    await scan();
    expect(texts().filter((m) => m.appointmentId === a.id)).toHaveLength(1);
    expect(texts().find((m) => m.appointmentId === a.id).metadata.digest_service_ids || []).not.toContain(b.id);
    expect(await sentFlag(b)).toBe(about().includes(b.id));
  });

  // The people named for one visit only (call-visit-recipient.js), as calls: who they are is that module's own test.
  const visitOnly = () => {
    const recipients = require('../services/call-visit-recipient');
    const spies = [jest.spyOn(recipients, 'anyGateLive').mockReturnValue(true), jest.spyOn(recipients, 'dispatchModeForContacts').mockReturnValue('all'),
      jest.spyOn(recipients, 'notifyVisitRecipients').mockResolvedValue(true), jest.spyOn(recipients, 'notifyGroupedSiblingAdminOnSite').mockResolvedValue()];
    return { notify: spies[2], told: () => spies[2].mock.calls.map(([o]) => o.scheduledServiceId), last: () => spies[2].mock.calls.at(-1)[0], restore: () => spies.forEach((x) => x.mockRestore()) };
  };

  test('people named for a covered visit are told before it is closed, not when it moved while the text went out', async () => {
    const c = await makeCustomer(['own_home', 'family_home', 'family_home']);
    const [a, b, e] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 2, '10:00')];
    const legs = visitOnly();
    const closedWhenTold = [];
    legs.notify.mockImplementation(async (o) => { closedWhenTold.push([o.scheduledServiceId, await sentFlag({ id: o.scheduledServiceId })]); return true; });
    const send = sendCustomerMessage.getMockImplementation();
    sendCustomerMessage.mockImplementation(async (input) => {
      const result = await send(input);
      if (input.metadata?.appointment_id === a.id || input.appointmentId === a.id) await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).update({ appointment_time: parseETDateTime(`${dayPlus(3)}T09:00`) });
      return result;
    });
    await scan();
    const told = legs.told();
    legs.restore();
    expect(told).toContain(e.id);
    // Told first, closed after: a crash in between tells them on the next pass.
    expect(closedWhenTold).toContainEqual([e.id, false]);
    expect(await sentFlag(e)).toBe(true);
    expect(told).not.toContain(b.id);
    expect(await sentFlag(b)).toBe(false);
  });

  test('a crash after the text: the people named for a covered visit are still told', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).update({ reminder_24h_sent: false, reminder_24h_sent_at: null });
    const legs = visitOnly();
    await scan('12:15');
    const [told, last] = [legs.told(), legs.last()];
    legs.restore();
    expect([about(), told]).toEqual([[a.id], [b.id]]);
    const { phone } = await mockPg('customers').where({ id: a.customer_id }).first('phone');
    expect(last).toMatchObject({ kind: 'reminder_24h', dayOnly: false, excludePhones: [phone] });
  });

  test('a covered lawn visit at another home with no stamped address never brings the own home\'s lawn sentence', async () => {
    process.env.GATE_LAWN_PREVISIT_LINE = 'true';
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00', { service_type: 'Lawn Care', service_address_line1: null })];
    await scan();
    delete process.env.GATE_LAWN_PREVISIT_LINE;
    expect([about(), await sentFlag(b)]).toEqual([[a.id], true]);
    expect(texts()[0].body).not.toMatch(/while we treat/);
  });

  test('a link of the same visit that a former tenant was given earlier never lists the day', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    expect(await list(a)).toHaveLength(2);
    expect(await dayVisitsField(a, undefined)).toEqual({});
    expect(await dayVisitsField(a, '0'.repeat(40))).toEqual({});
    expect(await dayVisitsField(a, ['x'])).toEqual({});
    // The key is for this visit and this date only.
    expect(await list(b, dayKeyOf(a))).toBeUndefined();
    await mockPg('scheduled_services').where({ id: a.id }).update({ scheduled_date: dayPlus(4) });
    await mockPg('scheduled_services').where({ id: b.id }).update({ scheduled_date: dayPlus(4) });
    expect(await list({ ...a, scheduled_date: dayPlus(4) }, dayKeyOf(a))).toBeUndefined();
  });

  test('an accepted text with no audit row closes nobody else', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    auditDown = true;
    await scan();
    expect(about()).toEqual([a.id, b.id]);
  });

  test('a text that was muted, not delivered, closes nobody else', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    muted = true;
    await scan();
    expect(about()).toEqual([a.id, b.id]);
  });

  test('a covered visit with two day texts behind it is repaired from the latest one', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    const { id, ...audit } = await mockPg('messaging_audit_log').where({ customer_id: c.id, purpose: 'appointment_reminder_24h' }).whereRaw("jsonb_exists(metadata, 'digest_members')").first();
    const older = new Date(new Date(audit.sent_at).getTime() - 86400000);
    await mockPg('messaging_audit_log').insert({ ...audit, provider_message_id: `SM${id.replace(/-/g, '')}`, sent_at: older, metadata: JSON.stringify({ ...audit.metadata, day_reminder: { ...audit.metadata.day_reminder, covered_at: older.toISOString() } }) });
    await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).update({ reminder_24h_sent: false, reminder_24h_sent_at: null });
    await scan('12:15');
    const row = await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).first();
    expect(row.reminder_24h_sent_at.toISOString()).toBe(audit.metadata.day_reminder.covered_at);
  });

  test('pest first, lawn later: the text and the page still say how to get ready for the lawn visit', async () => {
    process.env.GATE_LAWN_PREVISIT_LINE = 'true';
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00', { service_type: 'Lawn Care' })];
    await scan();
    expect(about()).toEqual([a.id]);
    expect(texts()[0].body).toContain('your 2 Waves services are tomorrow, first arrival 8:00 AM-10:00 AM.');
    expect(texts()[0].body).toMatch(/unlock the gate.* inside while we treat\./);
    expect(dayKeyOf(a)).toBeTruthy();
    expect((await dayVisitsField(a, dayKeyOf(a))).lawnPrep).toMatchObject({ petsOnFile: false });
    delete process.env.GATE_LAWN_PREVISIT_LINE;
  });

  test('a 72-hour text that promised only the day records no hour for any visit', async () => {
    process.env.GATE_DAY_ONLY_PROMISE = 'true';
    const day = dayPlus(3);
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00', { day }), await visit(c, 1, '09:00', { day })];
    await scan();
    expect(about()).toEqual([a.id]);
    expect(texts()[0].body).not.toMatch(/8:00|first arrival/);
    expect(texts()[0].body).toContain('your 2 Waves services are ');
    expect(texts()[0].metadata.digest_members.map((m) => [m.scheduled_service_id, m.promise_level, m.rendered_slot_ms])).toEqual([[a.id, 'day', null], [b.id, 'day', null]]);
    expect((await list(a)).map((v) => v.arrivalWindow)).toEqual([null, null]);
    delete process.env.GATE_DAY_ONLY_PROMISE;
  });

  test('the list shows the tracker\'s own state', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    await mockPg('scheduled_services').where({ id: a.id }).update({ track_state: 'complete', status: 'completed' });
    await mockPg('scheduled_services').where({ id: b.id }).update({ track_state: 'on_property' });
    expect((await list(a)).map((v) => v.state)).toEqual(['complete', 'on_property']);
  });

  test('a crash after the text, then the first stop is cancelled: the repaired visit still gets its reminder back', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).update({ reminder_24h_sent: false, reminder_24h_sent_at: null });
    await scan('12:15');
    expect([about(), await sentFlag(b)]).toEqual([[a.id], true]);
    await mockPg('scheduled_services').where({ id: a.id }).update({ status: 'cancelled' });
    await scan('12:30');
    expect(about()).toEqual([a.id, b.id]);
    await scan('12:45');
    expect(about()).toEqual([a.id, b.id]);
  });

  test('a muted text for a quiet first stop sends no email either', async () => {
    const c = await makeCustomer(['own_home', RENTAL], { prefs: { service_reminder_24h_channel: 'both' } });
    const a = await visit(c, 1, '08:00'); await visit(c, 0, '09:00');
    muted = true;
    await scan();
    expect(about()).toContain(a.id);
    expect(emails()).not.toContain(a.id);
  });

  test('the only home with reminders on is cancelled while the text is written: the quiet home stays silent', async () => {
    for (const [day, clock] of [[TOMORROW, '12:00'], [dayPlus(3), '12:00']]) {
      const c = await makeCustomer(['own_home', RENTAL]);
      const a = await visit(c, 1, '11:00', { day }); const b = await visit(c, 0, '12:00', { day });
      const spy = during(require('../routes/admin-sms-templates'), 'getTemplate', () => mockPg('scheduled_services').where({ id: b.id }).update({ status: 'cancelled' }));
      await scan(clock);
      spy.mockRestore();
      const answers = await Promise.all(sendCustomerMessage.mock.results.map((r) => r.value));
      expect(answers.map((r) => [r.sent, r.code])).toEqual([[false, 'REMINDER_PREFERENCES_HOLD']]);
      expect(emails()).not.toContain(a.id);
      await scan('12:15');
      expect(answers.length).toBe(sendCustomerMessage.mock.calls.length);
      sendCustomerMessage.mockClear();
    }
  });

  test('changed while the text is written: a new phone number, or an earlier visit added, holds the text until it is planned again', async () => {
    const c = await makeCustomer(['own_home', 'family_home', 'own_home']);
    const [a] = [await visit(c, 0, '11:00'), await visit(c, 1, '12:00')];
    let spy = during(require('../routes/admin-sms-templates'), 'getTemplate', () => mockPg('customers').where({ id: c.id }).update({ phone: '+19415550123' }));
    await scan('11:00');
    spy.mockRestore();
    const answer = async (n) => { const r = await sendCustomerMessage.mock.results[n].value; return [r.sent, r.code]; };
    expect([texts().length, await answer(0)]).toEqual([1, [false, 'REMINDER_PREFERENCES_HOLD']]);
    let earlier;
    spy = during(require('../routes/admin-sms-templates'), 'getTemplate', async () => { earlier = earlier || await visit(c, 2, '10:45'); });
    await scan('11:05');
    spy.mockRestore();
    expect([texts()[1].to, texts()[1].appointmentId, await answer(1)]).toEqual(['+19415550123', a.id, [false, 'REMINDER_PREFERENCES_HOLD']]);
    await scan('11:10');
    expect(texts().slice(2).map((m) => [m.to, m.appointmentId])).toEqual([['+19415550123', earlier.id]]);
  });

  test('the gate is switched off after the text: the visits it stood for get their own reminder, once', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    expect(about()).toEqual([a.id]);
    process.env.GATE_DAY_REMINDER_FIRST_STOP = 'false';
    await scan('12:15'); await scan('12:30');
    expect(about()).toEqual([a.id, b.id]);
  });

  test('a 24-hour text about another day does not hold back a moved visit\'s 72-hour reminder', async () => {
    const c = await makeCustomer(['own_home', 'family_home', 'own_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    const day = dayPlus(3);
    await mockPg('scheduled_services').where({ id: b.id }).update({ scheduled_date: day, window_start: '11:30', window_end: '12:30' });
    await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).update({ appointment_time: parseETDateTime(`${day}T11:30`), reminder_72h_sent: false, reminder_72h_sent_at: null, reminder_24h_sent: false, reminder_24h_sent_at: null });
    const first = await visit(c, 2, '11:00', { day });
    // The customer was told about the move.
    const told = jest.spyOn(require('../services/auto-dispatch/told-visits'), 'resolvePromises').mockResolvedValue(new Map());
    await scan('12:15');
    expect(about()).toEqual([a.id, first.id]);
    await mockPg('scheduled_services').where({ id: first.id }).update({ status: 'cancelled' });
    await scan('12:30');
    told.mockRestore();
    expect(texts().slice(2).map((m) => [m.appointmentId, m.purpose])).toEqual([[b.id, 'appointment_reminder_72h']]);
  });

  test('both of the first stop\'s texts are out, then it is cancelled: only the 24-hour reminder comes back', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00', { reminder: { reminder_72h_sent: false } }), await visit(c, 1, '15:00', { reminder: { reminder_72h_sent: false } })];
    await scan('08:00', dayPlus(-2));
    await scan('08:00');
    expect(texts().map((m) => [m.appointmentId, m.purpose])).toEqual([[a.id, 'appointment_reminder_72h'], [a.id, 'appointment_reminder_24h']]);
    await mockPg('scheduled_services').where({ id: a.id }).update({ status: 'cancelled' });
    for (const clock of ['08:15', '08:30', '15:00', '15:15']) await scan(clock);
    expect(texts().slice(2).map((m) => [m.appointmentId, m.purpose])).toEqual([[b.id, 'appointment_reminder_24h']]);
  });

  test('text and email changed to text only right before the send: planned again, no email', async () => {
    const c = await makeCustomer(['own_home', 'family_home'], { prefs: { service_reminder_72h_channel: 'both' } });
    const day = dayPlus(3);
    const a = await visit(c, 0, '11:00', { day }); await visit(c, 1, '12:00', { day });
    const plans = await require('../services/reminder-day').planReminderDays(await mockPg('appointment_reminders').where({ customer_id: c.id }), parseETDateTime(`${TODAY}T12:00`), Reminders._test.sameDayDigestHelpers());
    const row = await mockPg('appointment_reminders').where({ scheduled_service_id: a.id }).first();
    const lead = plans.leadOf(row, '72h');
    expect(await lead.stillHolds()).toBe(true);
    await mockPg('notification_prefs').where({ customer_id: c.id }).update({ service_reminder_72h_channel: 'sms' });
    expect(await lead.stillHolds()).toBe(false);
  });

  test('a landline customer\'s day is never planned around a text', async () => {
    const planned = async (extra) => {
      const c = await makeCustomer(['own_home', 'family_home'], { extra });
      await visit(c, 0, '08:00'); await visit(c, 1, '09:00');
      const rows = await mockPg('appointment_reminders').where({ customer_id: c.id });
      const plans = await require('../services/reminder-day').planReminderDays(rows, parseETDateTime(`${TODAY}T12:00`), Reminders._test.sameDayDigestHelpers());
      return plans.byRow.size;
    };
    expect([await planned({ line_type: 'landline' }), await planned({})]).toEqual([0, 2]);
  });

  test('a quiet first stop whose text is not accepted sends no email either; the other home speaks for itself', async () => {
    for (const channel of ['sms', 'both']) {
      // The always-email switch turns text only into text + email; off, a refused text falls back to email instead.
      process.env.GATE_REMINDER_24H_ALWAYS_EMAIL = String(channel === 'both');
      const c = await makeCustomer(['own_home', RENTAL], { prefs: { service_reminder_24h_channel: channel } });
      const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00')];
      refuse = (m) => (m.appointmentId === a.id ? { sent: false, blocked: true, code: 'LANDLINE' } : null);
      await scan();
      expect(emails()).not.toContain(a.id);
      expect(about()).toContain(b.id);
    }
  });

  test('a covered visit moved while a crash is repaired keeps its reminder at the new hour', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    await scan();
    await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).update({ reminder_24h_sent: false, reminder_24h_sent_at: null });
    const legs = visitOnly();
    legs.notify.mockImplementation(async () => { await mockPg('appointment_reminders').where({ scheduled_service_id: b.id }).update({ appointment_time: parseETDateTime(`${dayPlus(4)}T09:00`), reminder_72h_sent: false }); return true; });
    await scan('12:15');
    legs.restore();
    expect([await sentFlag(b), await sentFlag(b, 'reminder_72h_sent')]).toEqual([false, false]);
  });

  test('a covered visit that loses its 24-hour reminder after the plan is planned again', async () => {
    process.env.GATE_DAY_ONLY_PROMISE = 'true';
    const day = dayPlus(3);
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '11:00', { day }), await visit(c, 1, '12:00', { day })];
    const promise = require('../services/time-promise');
    const real = promise.dayOnlySendDecision;
    let asked = 0; // about b: once for the plan, once more right before the send
    const spy = jest.spyOn(promise, 'dayOnlySendDecision').mockImplementation(async (conn, input) => {
      if (input.id === b.id) asked += 1;
      return input.id === b.id && asked > 1 ? { dayOnly: false } : real(conn, input);
    });
    await scan();
    spy.mockRestore();
    expect([asked > 1, about()]).toEqual([true, []]);
    await scan('12:15');
    delete process.env.GATE_DAY_ONLY_PROMISE;
    expect(about()).toEqual([a.id]);
    expect(texts()[0].metadata.digest_members.map((m) => m.scheduled_service_id)).toEqual([a.id, b.id]);
  });

  test('a crash after the text left a covered row open: it is closed, not texted', async () => {
    const c = await makeCustomer(['own_home', 'family_home', 'own_home']);
    const [a, b, d] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 2, '10:00')];
    await scan();
    await mockPg('appointment_reminders').whereIn('scheduled_service_id', [a.id, b.id, d.id]).update({ reminder_24h_sent: false });
    await scan('12:15');
    expect(about()).toEqual([a.id]);
    expect(await sentFlag(b)).toBe(true);
  });

  test('the text bounced: every visit it stood for gets its email, the quiet home that was only listed does not', async () => {
    const c = await makeCustomer(['own_home', RENTAL, 'family_home', RENTAL]);
    const [a, b, d, quiet] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00'), await visit(c, 2, '10:00'), await visit(c, 3, '11:00')];
    await scan();
    const audit = await mockPg('messaging_audit_log').where({ appointment_id: a.id }).first();
    expect(audit.metadata.digest_service_ids).toEqual([a.id, b.id, d.id]);
    expect(await list(a)).toHaveLength(4);
    sendAppointmentReminderEmail.mockClear();
    await Reminders.handleUndeliveredSms({ sid: audit.provider_message_id, status: 'undelivered', errorCode: '30005', to: texts()[0].to });
    expect(emails().sort()).toEqual([a.id, b.id, d.id].sort());
    expect(emails()).not.toContain(quiet.id);
  });

  test('the count is the visits the text stands for: a second service saved at the same hour counts, a quiet home, one already reminded and a placeholder do not', async () => {
    const c = await makeCustomer(['own_home', RENTAL, 'family_home']);
    const saved = { suppressed_by_sibling: true, reminder_72h_sent: true, reminder_24h_sent: true };
    await visit(c, 0, '08:00'); await visit(c, 0, '08:00', { service_type: 'Lawn Care', reminder: saved });
    await visit(c, 1, '11:00'); await visit(c, 2, '14:00');
    await visit(c, 2, '14:00', { service_type: 'Mosquito', reminder: { reminder_72h_sent: true, reminder_24h_sent: true } });
    // Saved under the quiet home's own reminder, at the first stop's hour; and a visit with no hour yet, parked on that hour.
    await visit(c, 1, '08:00', { service_type: 'Mosquito', reminder: saved });
    await visit(c, 0, '08:00', { service_type: 'Termite', window_start: null, window_end: null, reminder: { ...saved, windows_preclosed: true } });
    await scan();
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body).toContain('your 3 Waves services are tomorrow');
  });

  test('72 hours: one text whose link is the page that lists the day', async () => {
    const day = dayPlus(3);
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a, b] = [await visit(c, 1, '08:00', { day }), await visit(c, 0, '14:00', { day })];
    await scan();
    expect(about()).toEqual([a.id]);
    expect(texts()[0].purpose).toBe('appointment_reminder_72h');
    expect(texts()[0].body).toMatch(/^Hi Jordan, your 2 Waves services are \w+, \w+ \d+, first arrival 8:00 AM-10:00 AM\./);
    expect(texts()[0].body).toContain(`Everything about your visit: `);
    expect(texts()[0].body).toContain(`/appointment/${a.reschedule_token}`);
    expect(texts()[0].body).not.toMatch(/\/reschedule\//);
    expect([await sentFlag(a, 'reminder_72h_sent'), await sentFlag(b, 'reminder_72h_sent')]).toEqual([true, true]);
    expect(await list(a)).toHaveLength(2);
  });

  test('a template that lost the page link covers nothing', async () => {
    const day = dayPlus(3);
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b] = [await visit(c, 0, '08:00', { day }), await visit(c, 1, '09:00', { day })];
    const router = require('../routes/admin-sms-templates');
    const spy = jest.spyOn(router, 'getTemplate').mockResolvedValue('Hi Jordan, your visit is Sunday.');
    await scan();
    spy.mockRestore();
    expect(new Set(about())).toEqual(new Set([a.id, b.id]));
    expect(await list(a)).toBeUndefined();
  });

  test('every other reader keeps the quiet answer for a rental, before and after the day\'s text', async () => {
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00')];
    const answers = async () => {
      const bulk = await Reminders.loadVisitReminder24hAnswers(mockPg, [a, b]);
      return [a, b].map((v) => bulk.get(v.id)).concat(Reminders.reminder24hWillSend(await Reminders.getReminderPrefs(c.id, { scheduledServiceId: a.id })));
    };
    expect(await answers()).toEqual([false, true, false]);
    await scan();
    expect(await answers()).toEqual([false, true, false]);
  });

  test('the loan is refused for another purpose, with the gate off, or once the home itself says off', async () => {
    const c = await makeCustomer(['own_home', RENTAL]);
    const a = await visit(c, 1, '08:00');
    const { loadContactState } = require('../services/messaging/validators/consent');
    const toggles = async (purpose, lent) => (await loadContactState({ customerId: c.id, appointmentId: a.id, purpose, metadata: { reminder_lent: lent } })).propertyToggles;
    expect((await toggles('appointment_reminder_24h', '24h')).service_reminder_24h).toBe(true);
    expect((await toggles('appointment_reminder_72h', '24h')).service_reminder_24h).toBe(false);
    process.env.GATE_DAY_REMINDER_FIRST_STOP = 'false';
    expect((await toggles('appointment_reminder_24h', '24h')).service_reminder_24h).toBe(false);
    process.env.GATE_DAY_REMINDER_FIRST_STOP = 'true';
    await mockPg('property_notification_prefs').insert({ property_id: c.props[1], customer_id: c.id, service_reminder_24h: false });
    expect((await toggles('appointment_reminder_24h', '24h')).service_reminder_24h).toBe(false);
  });
});
