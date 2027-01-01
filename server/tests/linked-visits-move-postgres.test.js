// "Move both" (services/linked-visits-move.js, owner 2026-12-30): the real move route and the shared mover against
// migrated PostgreSQL. Synthetic records, rolled back after every test. Only the text's delivery is a fake.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
process.env.GATE_CANCEL_NOTICE_HOOK = 'true';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/twilio', () => new Proxy({}, { get: (_t, key) => (key === '__esModule' ? false : jest.fn()) }));
const mockTexts = [];
let mockDelivery;
jest.mock('../services/messaging/send-customer-message', () => ({
  ...jest.requireActual('../services/messaging/send-customer-message'),
  sendCustomerMessage: async (message) => {
    const may = message.preDispatchCheck ? await message.preDispatchCheck() : { ok: true };
    if (!may.ok) return { sent: false, blocked: true, code: may.code };
    mockTexts.push({ to: message.to, body: message.body, purpose: message.purpose, metadata: message.metadata });
    return mockDelivery();
  },
}));
const mockCharge = jest.fn();
jest.mock('../services/stripe', () => ({ ...jest.requireActual('../services/stripe'), chargeSavedPaymentMethodOffSession: (...a) => mockCharge(...a) }));
const mockBell = jest.fn().mockResolvedValue({ id: 'bell' });
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: (...a) => mockBell(...a) }));
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (mockStaff.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(90000);
// The afternoon, so the reminder windows a text covers do not depend on when this runs.
const REAL = ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'hrtime', 'queueMicrotask'];
jest.useFakeTimers({ now: parseETDateTime(`${etDateString(new Date())}T16:00`), doNotFake: REAL });
afterAll(() => jest.useRealTimers());

postgres('moving linked jobs together', () => {
  const day = etDateString(addETDays(new Date(), 1));
  const GATES = { GATE_LINKED_VISITS_TOGETHER: 'true', GATE_LINKED_JOBS_ONE_INVOICE: 'true', GATE_ADMIN_COLLECTIVE_MOVE: 'true' };
  const prior = Object.fromEntries(Object.keys(GATES).map((name) => [name, process.env[name]]));
  let database; let trx; let server; let customerId; let homeId; let lawn; let pest;

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/d', require('../routes/admin-dispatch'));
    app.use('/s', require('../routes/admin-schedule'));
    app.use('/b/:visitId', require('../routes/admin-same-day-jobs'));
    app.use((err, _req, res, _next) => res.status(err.status || err.statusCode || 500).json({ error: err.message, code: err.code }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    mockBell.mockClear();
    mockTexts.length = 0;
    mockDelivery = () => ({ sent: true, providerMessageId: `SM${randomUUID()}` });
    mockCharge.mockReset().mockImplementation(async () => ({ id: `pi_${randomUUID()}`, status: 'succeeded' }));
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await staff('admin');
    // The wording live in production on 2026-12-31.
    await trx('sms_templates').where({ template_key: 'appointment_rescheduled' }).update({ is_active: true, body: 'Hi {first_name}, your {service_type} with Waves is now {day}, {date}, {window}.\n\n{different_time_line}' });
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Dana', last_name: 'Synthetic', email: `${customerId}@example.invalid`, phone: '+19415550124', city: 'Bradenton', zip: '34205' });
    await trx('payment_methods').insert({ customer_id: customerId, processor: 'stripe', stripe_payment_method_id: 'pm_synthetic', method_type: 'card' });
    [{ id: homeId }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '12 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: true }).returning('id');
    lawn = await visit('Lawn Care', '08:00');
    pest = await visit('Pest Control', '09:00', { technician_id: lawn.technician_id });
  });
  afterEach(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 200); }); // work the handler leaves running
    await trx.rollback();
    process.env.GATE_CANCEL_NOTICE_HOOK = 'true';
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  async function staff(role) {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Staff', email: `${id}@example.invalid`, role, active: true, employment_status: 'active', field_dispatchable: true }).returning('*'))[0];
  }
  async function visit(service, start, fields = {}) {
    const [row] = await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, property_id: homeId, technician_id: fields.technician_id || (await staff('technician')).id, scheduled_date: day,
      window_start: start, window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, service_type: service, status: 'confirmed', ...fields,
    }).returning('*');
    if (!await trx('appointment_reminders').where({ scheduled_service_id: row.id }).first('id')) {
      await trx('appointment_reminders').insert({ scheduled_service_id: row.id, customer_id: customerId, appointment_time: parseETDateTime(`${day}T${start}`), service_type: service, source: 'test', confirmation_sent: true });
    }
    return row;
  }
  const next = etDateString(addETDays(new Date(), 3));
  async function call(path, body) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/d/${path}`, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const offer = async (job = lawn) => (await call(`${job.id}/move-together`)).body.together;
  const moveBoth = async (over = {}, job = lawn) => call(`${job.id}/move-together`, { stamp: (await offer(job)).stamp, newDate: next, newWindow: { start: '13:00' }, notifyCustomer: true, ...over });
  const slot = async (job) => {
    const row = await trx('scheduled_services').where({ id: job.id }).first(trx.raw('scheduled_date::text as date'), 'window_start', 'window_end', 'status');
    return `${row.date} ${row.window_start.slice(0, 5)}-${row.window_end.slice(0, 5)}`;
  };

  const reminder = (job) => trx('appointment_reminders').where({ scheduled_service_id: job.id }).first();

  test('both land with their distance kept, one text names both, and both reminders follow', async () => {
    expect((await offer()).jobs.map((j) => j.service)).toEqual(['Lawn Care', 'Pest Control']);
    // The window compares these with the visit on screen (linkedJobs.jsx shownSlot): plain day and HH:MM.
    expect(await offer()).toMatchObject({ day, jobs: [{ start: '08:00' }, { start: '09:00' }] });
    const done = await moveBoth();
    expect(done).toMatchObject({ status: 200, body: { success: true, notificationSent: true } });
    expect([await slot(lawn), await slot(pest)]).toEqual([`${next} 13:00-14:00`, `${next} 14:00-15:00`]);
    expect(mockTexts).toHaveLength(1);
    expect(mockTexts[0].body).toMatch(/lawn care and pest control/i);
    const reminders = await trx('appointment_reminders').whereIn('scheduled_service_id', [lawn.id, pest.id]).orderBy('appointment_time');
    expect(reminders.map((r) => new Date(r.appointment_time).getTime())).toEqual(['13:00', '14:00'].map((t) => parseETDateTime(`${next}T${t}`).getTime()));
  });

  // Ask Waves (services/intelligence-bar/linked-visits-tools.js): the same move from a card.
  describe('from Ask Waves', () => {
    const { executeLinkedVisitsTool, questionFor, linksChanged, cardLines } = require('../services/intelligence-bar/linked-visits-tools');
    const who = () => ({ isAdmin: true, technicianId: mockStaff.id });
    const run = (input) => executeLinkedVisitsTool('change_linked_visits', { appointment_id: lawn.id, action: 'move', new_date: next, new_time: '1:00 PM', ...input }, who());
    const tap = (card, input = {}) => run({ ...input, confirmed: true, _verified_linked_version: card._version });

    test('moving one of two asks first, and the card for one alone names the job that stays', async () => {
      const about = (input) => questionFor({ name: 'reschedule_appointment', input: { appointment_id: lawn.id, ...input } }, who());
      const { ask } = await about();
      expect(ask).toMatchObject({ code: 'linked_choice_needed', error: expect.stringContaining('Pest Control at 9:00 AM'), linked_jobs: [{ appointment_id: pest.id }], answers: [expect.stringMatching(/^Both visits for \S+ \S+$/), expect.stringMatching(/^Only this visit for \S+ \S+$/)] });
      const { linked } = await about({ only_this_one: true });
      expect(linked.card).toEqual({ linked_stays: ['The linked Pest Control at 9:00 AM stays where it is'] });
      expect((await about({ appointment_id: lawn.id.toUpperCase() })).ask).toMatchObject({ code: 'invalid_visit_id' });
      expect(await questionFor({ name: 'assign_technician', input: { appointment_id: lawn.id } }, who())).toEqual({ linked: { pin: [], card: {} } });
      // The tap of that card, and of one made while the visit went alone.
      const tapped = (pin) => linksChanged('reschedule_appointment', { appointment_id: lawn.id, _linked_jobs: pin });
      expect(await tapped(linked.pin)).toBeNull();
      expect(await tapped([])).toMatchObject({ preview_changed: true });
      expect(await tapped(undefined)).toMatchObject({ preview_changed: true }); // a card from before this check
      // Still linked when they can't move together: it says so and asks about this one only.
      await trx('scheduled_services').where({ id: pest.id }).update({ window_end: null });
      expect((await about()).ask).toMatchObject({ code: 'linked_choice_needed', error: expect.stringContaining("can't move together now") });
      await trx('scheduled_services').where({ id: pest.id }).update({ status: 'completed' });
      expect(await about()).toMatchObject({ ask: undefined, linked: { pin: [], card: {} } });
      expect(await run({})).toMatchObject({ code: 'not_linked' });
    });

    test('the card names both and changes nothing; the tap moves both and texts nobody', async () => {
      const before = [await slot(lawn), await slot(pest)];
      const card = await run({});
      const lines = cardLines(card).map((line) => line.text);
      expect(lines).toEqual(expect.arrayContaining([`Moves Lawn Care from ${day} at 8:00 AM to ${next} at 1:00 PM`, `Moves Pest Control from ${day} at 9:00 AM to ${next} at 2:00 PM`, 'No text goes to the customer']));
      expect([await slot(lawn), await slot(pest)]).toEqual(before);
      expect(await tap(card)).toMatchObject({ success: true, appointment_ids: [lawn.id, pest.id] });
      expect([await slot(lawn), await slot(pest)]).toEqual([`${next} 13:00-14:00`, `${next} 14:00-15:00`]);
      expect(mockTexts).toHaveLength(0);
    });

    test('asked to text: one text names both', async () => {
      const card = await run({ text_customer: true });
      expect(card.notifies_customer).toBe(true);
      await tap(card, { text_customer: true });
      expect(mockTexts.map((text) => text.body)).toEqual([expect.stringMatching(/lawn care and pest control/i)]);
    });

    test('a phone number changed after the card refuses a tap that would text it', async () => {
      const card = await run({ text_customer: true });
      await trx('customers').where({ id: lawn.customer_id }).update({ phone: '+19415550188' });
      expect(await tap(card, { text_customer: true })).toMatchObject({ preview_changed: true });
      expect(mockTexts).toHaveLength(0);
    });

    test('no time that fits, no time given and a card out of date change nothing', async () => {
      const before = await slot(lawn);
      expect(await run({ new_time: '11:00 PM' })).toMatchObject({ code: 'no_fit' });
      expect(await run({ new_date: undefined, new_time: undefined })).toMatchObject({ code: 'time_required' });
      const card = await run({});
      await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '10:00', window_end: '11:00' });
      expect(await tap(card)).toMatchObject({ preview_changed: true });
      expect(await slot(lawn)).toBe(before);
    });

    test('the card says which other visit a job would overlap', async () => {
      const clear = await run({});
      await visit('Mosquito', '14:00', { technician_id: lawn.technician_id, scheduled_date: next });
      const card = await run({});
      expect(card.overlaps).toEqual([expect.stringMatching(/^Pest Control: This time overlaps another appointment, 2:00 PM.*mosquito/)]);
      const before = await slot(lawn);
      expect(await tap(clear)).toMatchObject({ preview_changed: true });
      expect(await slot(lawn)).toBe(before);
      expect(await tap(card)).toMatchObject({ success: true });
    });
  });

  test('opened from the later job, the earlier one keeps its hour before it', async () => {
    expect((await moveBoth({}, pest)).status).toBe(200);
    expect([await slot(lawn), await slot(pest)]).toEqual([`${next} 12:00-13:00`, `${next} 13:00-14:00`]);
  });

  test('a time that cannot fit both moves neither and texts nobody', async () => {
    const before = [await slot(lawn), await slot(pest)];
    expect(await moveBoth({ newWindow: { start: '23:00' } })).toMatchObject({ status: 409, body: { code: 'no_fit' } });
    expect([await slot(lawn), await slot(pest)]).toEqual(before);
    expect(mockTexts).toHaveLength(0);
  });

  test('a second job the mover refuses takes the first one back', async () => {
    const before = [await slot(lawn), await slot(pest)];
    const rebooker = require('../services/rebooker');
    const real = rebooker.reschedule;
    let calls = 0;
    const spy = jest.spyOn(rebooker, 'reschedule').mockImplementation(function move(...args) {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('That slot was just taken.'), { statusCode: 409, code: 'SLOT_TAKEN' });
      return real.apply(this, args);
    });
    expect(await moveBoth()).toMatchObject({ status: 409, body: { code: 'SLOT_TAKEN' } });
    spy.mockRestore();
    expect(calls).toBe(2);
    expect([await slot(lawn), await slot(pest)]).toEqual(before);
    expect(mockTexts).toHaveLength(0);
  });

  test("a plan's later visits stay where they are", async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ is_recurring: true, recurring_pattern: 'quarterly' });
    const laterDay = etDateString(addETDays(new Date(), 92));
    const later = await visit('Pest Control', '09:00', { technician_id: lawn.technician_id, scheduled_date: laterDay, is_recurring: true, recurring_pattern: 'quarterly', recurring_parent_id: pest.id });
    expect((await moveBoth()).status).toBe(200);
    expect([await slot(pest), await slot(later)]).toEqual([`${next} 14:00-15:00`, `${laterDay} 09:00-10:00`]);
  });

  test('the same request again moves nothing and texts nobody twice', async () => {
    const { stamp } = await offer();
    expect((await moveBoth({ stamp })).status).toBe(200);
    expect(await call(`${lawn.id}/move-together`, { stamp, newDate: next, newWindow: { start: '13:00' } })).toMatchObject({ status: 200, body: { notificationSent: false } });
    expect(mockTexts).toHaveLength(1);
  });

  test('a job unlinked or changed since the window opened refuses the whole move', async () => {
    const { stamp } = await offer();
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '10:00', window_end: '11:00' });
    expect(await call(`${lawn.id}/move-together`, { stamp, newDate: next, newWindow: { start: '13:00' } })).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
    expect(await slot(lawn)).toBe(`${day} 08:00-09:00`);
  });

  test('no "both" for a job under way, a job on hold, or a technician who does not own them all', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ status: 'on_site' });
    expect(await offer()).toBeNull();
    await trx('scheduled_services').where({ id: pest.id }).update({ status: 'confirmed', held_at: new Date() });
    process.env.GATE_VISIT_HOLD = 'true';
    expect(await offer()).toBeNull();
    delete process.env.GATE_VISIT_HOLD;
    await trx('scheduled_services').where({ id: pest.id }).update({ held_at: null });
    expect(await offer()).not.toBeNull();
    mockStaff = await staff('technician');
    await trx('technicians').where({ id: mockStaff.id }).update({ can_move_visits: true });
    expect(await offer()).toBeFalsy();
    // Theirs, but older than the days a technician may still open: the route refuses it, and so does the service by itself.
    const { moveOffer } = require('../services/linked-visits-move');
    const tech = { techRole: 'technician', technicianId: mockStaff.id };
    await trx('scheduled_services').where({ customer_id: customerId }).update({ technician_id: mockStaff.id });
    expect(await moveOffer(tech, lawn.id)).not.toBeNull();
    await trx('scheduled_services').where({ customer_id: customerId }).update({ scheduled_date: etDateString(addETDays(new Date(), -20)) });
    expect(await offer()).toBeFalsy();
    expect(await moveOffer(tech, lawn.id)).toBeNull();
  });

  test('the text records what each job was told, and who gets it follows the moved text, not the cancel text', async () => {
    const reminders = require('../services/appointment-reminders');
    const key = jest.spyOn(reminders, 'cancellationRecipientKey');
    await moveBoth({ newDate: day }); // tomorrow: this text gives the hour
    expect([...new Set(key.mock.calls.map((args) => args.slice(1).join()))]).toEqual(['appointment_rescheduled,appointment_confirmation']);
    key.mockRestore();
    const [{ purpose, metadata }] = mockTexts;
    expect(purpose).toBe('appointment_confirmation');
    expect(metadata.digest_service_ids).toEqual([lawn.id, pest.id]);
    expect(metadata.digest_members).toMatchObject([{ scheduled_service_id: lawn.id, rendered_slot_ms: parseETDateTime(`${day}T13:00`).getTime() }, { scheduled_service_id: pest.id, promise_level: 'day', promised_date: day }]);
    await moveBoth({ newWindow: { start: '10:00' } }); // days out: the day alone
    expect(mockTexts[1].metadata.digest_members).toMatchObject([lawn, pest].map((job) => ({ scheduled_service_id: job.id, rendered_slot_ms: null, promise_level: 'day', promised_date: next })));
  });

  test('one text for two hours names the first arrival and asks for a reply, not the link that moves one job', async () => {
    await moveBoth({ newDate: day });
    expect(mockTexts[0].body).toMatch(/lawn care and pest control with Waves is now .*, first arrival 1:00 PM-3:00 PM\.\s+Need a different time\? Reply here\.$/i);
    await moveBoth();
    expect(mockTexts[1].body).toMatch(/We'll text your arrival window the day before\.\s+Need a different time\? Reply here\.$/);
  });

  test('a day-only text that cannot be written falls back to the hour, and the record says so', async () => {
    await trx('sms_templates').where({ template_key: 'appointment_rescheduled_day_v1' }).del();
    await moveBoth();
    expect(mockTexts[0].body).toMatch(/first arrival/);
    expect(mockTexts[0].metadata.digest_members[0]).toMatchObject({ scheduled_service_id: lawn.id, rendered_slot_ms: parseETDateTime(`${next}T13:00`).getTime() });
  });

  test('a job hours after the first: the text gives its time too, puts it on record, and stands for its day-before reminder', async () => {
    const tap = { service_date: day, unlinked: false, visit_group: randomUUID(), chosen_by: mockStaff.id };
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '12:00', window_end: '13:00' });
    await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ ...tap, scheduled_service_id: job.id })));
    expect((await moveBoth({ newDate: day, newWindow: { start: '10:00' } })).status).toBe(200);
    expect(await slot(pest)).toBe(`${day} 14:00-15:00`);
    expect(mockTexts).toHaveLength(1);
    expect(mockTexts[0].body).toMatch(/, first arrival 10:00 AM-12:00 PM, then pest control 2:00 PM-4:00 PM\.\s+Need a different time\? Reply here\.$/i);
    expect(mockTexts[0].metadata.digest_members[1]).toMatchObject({ scheduled_service_id: pest.id, rendered_slot_ms: parseETDateTime(`${day}T14:00`).getTime() });
    expect([(await reminder(lawn)).reminder_24h_sent, (await reminder(pest)).reminder_24h_sent]).toEqual([true, true]);
    await moveBoth({ newDate: next, newWindow: { start: '10:00' } }); // days out: the day alone, no hours
    expect(mockTexts[1].body).not.toMatch(/arrival 1|then pest/i);
  });

  test('two jobs at one hour are both on record at that hour', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '08:00', window_end: '09:00' });
    await moveBoth({ newDate: day });
    const at = parseETDateTime(`${day}T13:00`).getTime();
    expect(mockTexts[0].metadata.digest_members.map((m) => m.rendered_slot_ms)).toEqual([at, at]);
    expect(mockTexts[0].body).not.toMatch(/first arrival/);
  });

  describe('when the text reaches nobody', () => {
    let email;
    beforeEach(() => {
      process.env.GATE_MOVE_NOTICE_EMAIL = 'true';
      email = jest.spyOn(require('../services/appointment-email'), 'sendAppointmentRescheduledEmail').mockResolvedValue({ ok: true });
    });
    afterEach(() => { email.mockRestore(); delete process.env.GATE_MOVE_NOTICE_EMAIL; });
    const emailed = () => email.mock.calls.splice(0).map(([sent]) => [sent.scheduledServiceId, sent.serviceLabel, sent.dayOnly ? 'the day' : sent.arrivalWindow]);
    const bounce = async () => {
      const { purpose, metadata } = mockTexts[mockTexts.length - 1];
      const sid = `SM${randomUUID()}`;
      await trx('messaging_audit_log').insert({ provider_message_id: sid, customer_id: customerId, appointment_id: metadata.scheduled_service_id, purpose, channel: 'sms', audience: 'customer', to_hash: 'x', to_last4: '0124', body_hash: 'x', metadata: JSON.stringify({ ...metadata, original_message_type: 'appointment_rescheduled' }), created_at: new Date() });
      await require('../services/appointment-reminders').handleUndeliveredSms({ sid, status: 'undelivered', errorCode: '30003', to: '+19415550124' });
    };

    test('refused at once: each job gets its own email with its own hour', async () => {
      await trx('appointment_reminders').where({ customer_id: customerId }).update({ service_type: 'Lawn Care & Pest Control' });
      mockDelivery = () => ({ sent: false, blocked: true, code: 'OPTED_OUT' });
      await moveBoth({ newDate: day });
      expect(emailed()).toEqual([[lawn.id, 'Lawn Care', 'between 1:00 PM and 3:00 PM'], [pest.id, 'Pest Control', 'between 2:00 PM and 4:00 PM']]);
    });

    test('an email that went out for one job only is reported as such', async () => {
      mockDelivery = () => ({ sent: false, blocked: true, code: 'OPTED_OUT' });
      email.mockResolvedValueOnce({ ok: true }).mockResolvedValue({ ok: false, reason: 'provider' });
      expect((await moveBoth({ newDate: day })).body.notificationError).toMatch(/email went out for 1 of these 2 jobs/);
    });

    test('bounced later: each job still there gets its own email, also when the first one moved again', async () => {
      await trx('appointment_reminders').where({ customer_id: customerId }).update({ service_type: 'Lawn Care & Pest Control' });
      await moveBoth({ newDate: day });
      await bounce();
      expect(emailed().map(([id, label]) => [id, label])).toEqual([[lawn.id, 'Lawn Care'], [pest.id, 'Pest Control']]);
      await trx('scheduled_services').where({ id: lawn.id }).update({ window_start: '09:00', window_end: '10:00' });
      await bounce();
      expect(emailed().map(([id]) => id)).toEqual([pest.id]);
      // Sent back for a new time: it still holds the old one, which is no longer true.
      await trx('scheduled_services').where({ id: pest.id }).update({ status: 'rescheduled' });
      await bounce();
      expect(emailed()).toEqual([]);
    });
  });

  test('a home whose texts were switched off while the text was on its way stops the shared text', async () => {
    const reminders = require('../services/appointment-reminders');
    // Pest's home alone, then both homes at once: neither time does the old number get it.
    for (const [start, now] of [['13:00', (id) => (id === pest.id ? `off:${id}` : 'phone')], ['10:00', () => 'new phone']]) {
      let asked = 0;
      const key = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (id) => { asked += 1; return asked > 3 ? now(id) : 'phone'; });
      expect(await moveBoth({ newDate: day, newWindow: { start } })).toMatchObject({ status: 200, body: { notificationSent: false } });
      expect([asked, await slot(lawn)]).toEqual([5, `${day} ${start}-${start.replace(/^\d+/, (h) => Number(h) + 1)}`]);
      key.mockRestore();
    }
    expect(mockTexts).toHaveLength(0);
    expect([(await reminder(lawn)).reminder_24h_sent, (await reminder(pest)).reminder_24h_sent]).toEqual([false, false]);
  });

  test('neither the reminder list nor the text could be made: both reminders still come back', async () => {
    const guards = jest.spyOn(require('../routes/admin-dispatch'), 'captureReminderGuards').mockResolvedValue({ failed: true });
    const label = jest.spyOn(require('../services/appointment-reminders'), 'visitServiceNames').mockImplementation(() => { throw new Error('label'); });
    await moveBoth({ newDate: day });
    label.mockRestore();
    guards.mockRestore();
    expect([(await reminder(lawn)).reminder_24h_sent, (await reminder(pest)).reminder_24h_sent]).toEqual([false, false]);
  });

  test('a job at the same hour is found by its told hour weeks later', async () => {
    const { promisedVisitIds } = require('../services/no-show-detector');
    const told = Date.now() - 3600000;
    const metadata = { scheduled_service_id: lawn.id, rendered_slot_ms: told, digest_members: [lawn, pest].map((job) => ({ scheduled_service_id: job.id, rendered_slot_ms: told })) };
    await trx('messaging_audit_log').insert({ provider_message_id: `SM${randomUUID()}`, customer_id: customerId, appointment_id: lawn.id, purpose: 'appointment_confirmation', channel: 'sms', audience: 'customer', to_hash: 'x', to_last4: '0124', body_hash: 'x', metadata: JSON.stringify(metadata), created_at: new Date(Date.now() - 20 * 86400000) });
    expect(await promisedVisitIds(trx, { now: new Date() })).toEqual(expect.arrayContaining([lawn.id, pest.id]));
  });

  test('addresses are looked up before the days are locked, never after', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    const seen = [];
    const geocode = jest.spyOn(require('../services/geocoder'), 'geocodeAddress').mockImplementation(async (_address, { cacheOnly } = {}) => { seen.push(cacheOnly ? 'saved' : 'look-up'); return null; });
    const lock = jest.spyOn(require('../services/scheduling/occupancy'), 'acquireOccupancyLocks');
    lock.mockImplementationOnce(async (...args) => { seen.push('LOCK'); lock.mockRestore(); return require('../services/scheduling/occupancy').acquireOccupancyLocks(...args); });
    expect((await moveBoth()).status).toBe(200);
    const inside = seen.slice(seen.indexOf('LOCK') + 1);
    expect(seen.slice(0, seen.indexOf('LOCK'))).toContain('look-up');
    expect(inside.filter((kind) => kind === 'look-up')).toEqual([]);
    geocode.mockRestore();
    delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
  });

  test('linked jobs that share an hour bring no overlap warning about each other', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '08:00', window_end: '09:00' });
    expect((await moveBoth()).body.warnings).toEqual([]);
  });

  test('a job someone is completing right now keeps both where they are', async () => {
    const stamp = (await offer()).stamp;
    await trx('service_completion_attempts').insert({ service_id: pest.id, idempotency_key: randomUUID(), status: 'pending' });
    expect(await moveBoth({ stamp })).toMatchObject({ status: 409, body: { code: 'completing', error: 'One of these jobs is being completed. Nothing moved.' } });
    expect([await slot(lawn), await slot(pest)]).toEqual([`${day} 08:00-09:00`, `${day} 09:00-10:00`]);
    expect(mockTexts).toHaveLength(0);
  });

  test('the same request again after one was cancelled or sent back for a new time is refused, not reported as done', async () => {
    const { stamp } = await offer();
    await moveBoth({ stamp });
    for (const status of ['rescheduled', 'cancelled']) {
      await trx('scheduled_services').where({ id: pest.id }).update({ status });
      expect((await call(`${lawn.id}/move-together`, { stamp, newDate: next, newWindow: { start: '13:00' } })).status).toBe(409);
    }
  });

  test('the text closes the reminder of every job inside the window it told', async () => {
    const real = require('../routes/admin-dispatch').syncRescheduleReminder;
    const sync = jest.spyOn(require('../routes/admin-dispatch'), 'syncRescheduleReminder').mockImplementation(async (id, ...rest) => { const done = await real(id, ...rest); await trx('appointment_reminders').where({ scheduled_service_id: id }).update({ reminder_24h_sent: false }); return done; });
    await moveBoth({ newDate: day });
    sync.mockRestore();
    expect([(await reminder(lawn)).reminder_24h_sent, (await reminder(pest)).reminder_24h_sent]).toEqual([true, true]);
  });

  test('locking the opened job leaves the other job\'s own lock alone', async () => {
    const locks = async () => Promise.all([lawn, pest].map(async (job) => (await trx('scheduled_services').where({ id: job.id }).first('auto_dispatch_locked')).auto_dispatch_locked === true));
    await trx('scheduled_services').where({ id: pest.id }).update({ auto_dispatch_locked: true });
    await moveBoth({ customerAskedTime: false, releaseStaffLock: true });
    expect(await locks()).toEqual([false, true]);
    await trx('scheduled_services').where({ id: pest.id }).update({ auto_dispatch_locked: false });
    await moveBoth({ newDate: day, customerAskedTime: true });
    expect((await locks())[1]).toBe(false);
    const asked = async (job) => (await trx('scheduled_services').where({ id: job.id }).first('customer_asked_time')).customer_asked_time === true;
    expect([await asked(lawn), await asked(pest)]).toEqual([true, false]);
    await trx('scheduled_services').where({ id: pest.id }).update({ customer_asked_time: true });
    await moveBoth({ customerAskedTime: false, releaseStaffLock: true });
    expect([await asked(lawn), await asked(pest)]).toEqual([false, true]);
  });

  test('a shared hour staff chose anyway is recorded for the opened job, the one they were warned about', async () => {
    const audit = jest.spyOn(require('../routes/admin-dispatch'), 'recordBadPairOverrideIfNeeded').mockResolvedValue();
    await moveBoth();
    expect(audit.mock.calls.map(([call]) => [call.serviceId, call.newWindow.start])).toEqual([[lawn.id, '13:00']]);
    audit.mockRestore();
  });

  test('a reminder that would not move is tried again, then staff are told', async () => {
    const sync = jest.spyOn(require('../routes/admin-dispatch'), 'syncRescheduleReminder').mockImplementation(async (id) => id !== pest.id);
    const done = await moveBoth();
    expect(sync.mock.calls.filter(([id]) => id === pest.id)).toHaveLength(2);
    expect(done.body.warnings).toEqual(['The reminder for Pest Control may still give the old time. Tell the customer the new one.']);
    sync.mockRestore();
  });

  test('the first job sent back for a new time while the text was on its way stops the text', async () => {
    const reminders = require('../services/appointment-reminders');
    const real = reminders.cancellationRecipientKey;
    let asked = 0;
    const key = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (...args) => { asked += 1; if (asked === 3) await trx('scheduled_services').where({ id: lawn.id }).update({ status: 'rescheduled' }); return real(...args); });
    expect((await moveBoth({ newDate: day })).body.notificationSent).toBe(false);
    key.mockRestore();
    expect(mockTexts).toHaveLength(0);
  });

  test('a time the customer asked for before the job last moved is not locked again', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ customer_asked_time: true, customer_asked_time_at: new Date(Date.now() - 86400000) });
    await trx('reschedule_log').insert({ scheduled_service_id: pest.id, customer_id: customerId, original_date: next, new_date: day, original_window: '09:00', new_window: '09:00', reason_code: 'admin', initiated_by: 'admin', created_at: new Date(Date.now() - 3600000) });
    await moveBoth();
    expect((await trx('scheduled_services').where({ id: pest.id }).first('customer_asked_time')).customer_asked_time).toBe(false);
  });

  test('one of two separate texts stops when its job was sent back for a new time', async () => {
    const reminders = require('../services/appointment-reminders');
    let asked = 0;
    const key = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (id) => {
      asked += 1;
      if (asked === 3) await trx('scheduled_services').where({ id: lawn.id }).update({ status: 'rescheduled' });
      return `own:${id}`;
    });
    await moveBoth({ newDate: day });
    key.mockRestore();
    expect(mockTexts.map((text) => text.metadata.scheduled_service_id)).toEqual([pest.id]);
  });

  test('a text held overnight is dropped when the first job moved before it was queued', async () => {
    await moveBoth({ newDate: day });
    const { recheckDeferredReplay } = require('../services/messaging/deferred-replay-registry');
    await trx('scheduled_services').where({ id: lawn.id }).update({ window_start: '15:00', window_end: '16:00' });
    // The row was queued after that move, so its own slot already reads 3 PM while the words say 1 PM.
    const held = { scheduled_service_id: lawn.id, slot_scheduled_date: day, slot_window_start: '15:00', customer_id: customerId, to_phone: '+19415550124', replay_purpose: 'appointment_confirmation', ...mockTexts[0].metadata.linked_replay };
    expect(await recheckDeferredReplay('appointment_notice_contact_deferred', held)).toMatchObject({ eligible: false, reason: 'slot-moved' });
  });

  test('the moved text counts as news of the later job, so cancelling it alone still texts', async () => {
    await moveBoth({ newDate: day });
    const { hasDeliveredDigestReminder } = require('../services/same-day-reminder-digest');
    expect(await hasDeliveredDigestReminder(trx, { serviceIds: [pest.id] })).toBe(false);
    await trx('messaging_audit_log').insert({ customer_id: customerId, appointment_id: lawn.id, channel: 'sms', audience: 'customer', to_hash: 'x', to_last4: '0124', body_hash: 'x', purpose: mockTexts[0].purpose, sent_at: new Date(), provider_message_id: `SM${randomUUID().replaceAll('-', '')}`, metadata: mockTexts[0].metadata });
    expect(await hasDeliveredDigestReminder(trx, { serviceIds: [pest.id] })).toBe(true);
  });

  test('the first request sent again after staff moved both back moves nothing', async () => {
    const { stamp } = await offer();
    await moveBoth({ stamp });
    await moveBoth({ newDate: day, newWindow: { start: '08:00' } });
    expect([await slot(lawn), await slot(pest)]).toEqual([`${day} 08:00-09:00`, `${day} 09:00-10:00`]);
    expect(await moveBoth({ stamp })).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
    expect(await slot(lawn)).toBe(`${day} 08:00-09:00`);
  });

  test('a job linked by hand whose home changed since the window opened asks staff to look again', async () => {
    const choice = { service_date: day, unlinked: false, visit_group: randomUUID(), chosen_by: mockStaff.id };
    await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ ...choice, scheduled_service_id: job.id })));
    const { stamp } = await offer();
    const [home] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '9 Other St', city: 'Bradenton', state: 'FL', zip: '34202' }).returning('id');
    await trx('scheduled_services').where({ id: pest.id }).update({ property_id: home.id });
    expect((await offer()).jobs).toHaveLength(2);
    expect((await call(`${lawn.id}/move-together`, { stamp, newDate: next, newWindow: { start: '13:00' } })).status).toBe(409);
    expect(await slot(lawn)).toBe(`${day} 08:00-09:00`);
  });

  test('a job that joined a plan since the window opened asks staff to look again', async () => {
    const { stamp } = await offer();
    await trx('scheduled_services').where({ id: pest.id }).update({ is_recurring: true });
    expect(await moveBoth({ stamp })).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
  });

  const techOf = async (job) => (await trx('scheduled_services').where({ id: job.id }).first('technician_id')).technician_id;
  test('a drag onto another technician takes both jobs there, and sent again it is already done', async () => {
    const { stamp } = await offer();
    const other = (await staff('technician')).id;
    const drag = { stamp, newDate: day, newWindow: '10:00-11:00', reasonCode: 'dispatch_drag', notifyCustomer: false, scope: 'this_only', technicianId: other };
    expect((await call(`${lawn.id}/move-together`, drag)).body.ids).toHaveLength(2);
    expect([await slot(lawn), await slot(pest), await techOf(lawn), await techOf(pest)]).toEqual([`${day} 10:00-11:00`, `${day} 11:00-12:00`, other, other]);
    expect(await call(`${lawn.id}/move-together`, drag)).toMatchObject({ status: 200, body: { ids: [] } });
    expect((await call(`${lawn.id}/move-together`, { ...drag, technicianId: null })).status).toBe(409);
    expect(await techOf(pest)).toBe(other);
  });

  test('a job another technician has keeps them when its linked job goes to a new one', async () => {
    const own = (await staff('technician')).id;
    await trx('scheduled_services').where({ id: pest.id }).update({ technician_id: own });
    const choice = { service_date: day, unlinked: false, visit_group: randomUUID(), chosen_by: mockStaff.id };
    await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ ...choice, scheduled_service_id: job.id })));
    const other = (await staff('technician')).id;
    expect((await moveBoth({ technicianId: other })).status).toBe(200);
    expect([await techOf(lawn), await techOf(pest)]).toEqual([other, own]);
  });

  test('a technician who is not available moves neither job', async () => {
    const gone = (await staff('technician')).id;
    await trx('technicians').where({ id: gone }).update({ active: false });
    expect(await moveBoth({ technicianId: gone })).toMatchObject({ status: 409, body: { error: 'Technician is inactive' } });
    expect([await slot(lawn), await slot(pest)]).toEqual([`${day} 08:00-09:00`, `${day} 09:00-10:00`]);
  });

  test('a reminder that already names both jobs does not name one twice', async () => {
    await trx('appointment_reminders').where({ scheduled_service_id: lawn.id }).update({ service_type: 'Lawn Care & Pest Control' });
    await moveBoth({ newDate: day });
    expect(mockTexts[0].body).toMatch(/your Lawn Care and Pest Control with Waves/);
  });

  test('a follow-up booked off one of them stays, and staff are told', async () => {
    const later = etDateString(addETDays(new Date(), 15));
    const follow = await visit('Pest Control Follow-Up', '09:00', { scheduled_date: later, status: 'pending', parent_service_id: pest.id, source_action: 'ai_call_pipeline_followup', customer_confirmed: false });
    const done = await moveBoth();
    expect(await slot(follow)).toBe(`${later} 09:00-10:00`);
    expect(done.body.warnings).toEqual([expect.stringMatching(/^The follow-up on .* stayed where it is\. Check its date\.$/)]);
  });

  test('one phone reached by email never hides another nobody reached', async () => {
    const schedule = require('../routes/admin-schedule');
    const reminders = require('../services/appointment-reminders');
    const key = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (id) => id);
    const send = jest.spyOn(schedule, 'sendRescheduleNoticeForVisit').mockResolvedValueOnce({ sent: false, error: 'The text could not be delivered, so the customer got the reschedule notice by email.' }).mockResolvedValueOnce({ sent: false, error: 'customer was not notified' });
    expect((await moveBoth({ newDate: day })).body.notificationError).toBe('customer was not notified');
    send.mockRestore();
    key.mockRestore();
  });

  test('a text held overnight is dropped when any job it names moved again', async () => {
    await moveBoth({ newDate: day });
    const { metadata } = mockTexts[0];
    const { recheckDeferredReplay } = require('../services/messaging/deferred-replay-registry');
    const held = { scheduled_service_id: lawn.id, slot_scheduled_date: day, slot_window_start: '13:00', customer_id: customerId, to_phone: '+19415550124', replay_purpose: 'appointment_confirmation', ...metadata.linked_replay };
    expect(held.linked_scheduled_service_ids).toEqual([lawn.id, pest.id]);
    // The same notice as the text already sent, so two bounces of one move are one email.
    expect(require('../services/time-promise').promiseMetaOf(held)).toMatchObject({ move_notice_at: metadata.move_notice_at, guard_slot_ms: parseETDateTime(`${day}T13:00`).getTime() });
    // What the morning send records, so a bounce emails each job its own time.
    expect(require('../services/time-promise').promiseMetaOf(held).digest_members.map((one) => [one.scheduled_service_id, one.service_label])).toEqual([[lawn.id, expect.any(String)], [pest.id, expect.any(String)]]);
    expect((await recheckDeferredReplay('appointment_notice_contact_deferred', held)).reason).not.toBe('slot-moved');
    await trx('notification_prefs').insert({ customer_id: customerId, appointment_confirmation: false }).onConflict('customer_id').merge();
    expect(await recheckDeferredReplay('appointment_notice_contact_deferred', held)).toMatchObject({ eligible: false, reason: 'texts-off' });
    await trx('notification_prefs').where({ customer_id: customerId }).update({ appointment_confirmation: true });
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '16:00', window_end: '17:00' });
    expect(await recheckDeferredReplay('appointment_notice_contact_deferred', held)).toMatchObject({ eligible: false, reason: 'slot-moved' });
  });

  test('two days out, a job hours after the first gets no second three-day reminder', async () => {
    const choice = { service_date: day, unlinked: false, visit_group: randomUUID(), chosen_by: mockStaff.id };
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '12:00', window_end: '13:00' });
    await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ ...choice, scheduled_service_id: job.id })));
    await moveBoth({ newDate: etDateString(addETDays(new Date(), 2)), newWindow: { start: '10:00' } });
    expect(mockTexts).toHaveLength(1);
    expect(await reminder(pest)).toMatchObject({ reminder_72h_sent: true, reminder_24h_sent: false });
  });

  test('a home with these texts switched off never shares one', async () => {
    const reminders = require('../services/appointment-reminders');
    const notice = ['appointment_rescheduled', 'appointment_confirmation'];
    const on = await Promise.all([lawn, pest].map((job) => reminders.cancellationRecipientKey(job.id, ...notice)));
    expect(on[0]).toBe(on[1]);
    await trx('notification_prefs').insert({ customer_id: customerId, appointment_confirmation: false }).onConflict('customer_id').merge();
    expect(await reminders.cancellationRecipientKey(pest.id, ...notice)).toBe(`off:${pest.id}`);
    await trx('notification_prefs').where({ customer_id: customerId }).update({ appointment_confirmation: true, service_reminder_24h: false });
    expect(await reminders.cancellationRecipientKey(pest.id, ...notice)).toBe(`${on[0]}|no-day-before`);
  });

  test('a text the sender gives up on puts the reminders of both back', async () => {
    mockDelivery = () => { throw new Error('provider'); };
    expect(await moveBoth({ newDate: day })).toMatchObject({ status: 200, body: { notificationSent: false } });
    expect([(await reminder(lawn)).reminder_24h_sent, (await reminder(pest)).reminder_24h_sent]).toEqual([false, false]);
  });

  test('a text that could not be written puts the reminders of both back', async () => {
    const reminders = require('../services/appointment-reminders');
    const label = jest.spyOn(reminders, 'visitServiceNames').mockImplementation(() => { throw new Error('label'); });
    expect(await moveBoth({ newDate: day })).toMatchObject({ status: 200, body: { notificationSent: false } });
    label.mockRestore();
    expect(mockTexts).toHaveLength(0);
    expect([(await reminder(lawn)).reminder_24h_sent, (await reminder(pest)).reminder_24h_sent]).toEqual([false, false]);
  });

  test('a text that could not be written leaves alone the reminder of a job moved again since', async () => {
    const reminders = require('../services/appointment-reminders');
    const route = require('../routes/admin-dispatch');
    const board = jest.spyOn(route, 'broadcastVisitMove').mockImplementation(async ({ serviceId }) => {
      if (serviceId === pest.id) await trx('appointment_reminders').where({ scheduled_service_id: pest.id }).update({ appointment_time: parseETDateTime(`${day}T15:30`), reminder_24h_sent: true });
    });
    const label = jest.spyOn(reminders, 'visitServiceNames').mockImplementation(() => { throw new Error('label'); });
    await moveBoth({ newDate: day });
    label.mockRestore();
    board.mockRestore();
    expect([(await reminder(lawn)).reminder_24h_sent, (await reminder(pest)).reminder_24h_sent]).toEqual([false, true]);
  });

  test('a job someone moved again meanwhile keeps its newer time and reminder, and the text leaves it out', async () => {
    const rebooker = require('../services/rebooker');
    const real = rebooker.reschedule;
    const spy = jest.spyOn(rebooker, 'reschedule').mockImplementation(async function move(...args) {
      const result = await real.apply(this, args);
      if (args[0] !== pest.id) return result;
      return { ...result, postCommit: async () => {
        await result.postCommit();
        await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '16:00', window_end: '17:00' });
        await trx('appointment_reminders').where({ scheduled_service_id: pest.id }).update({ appointment_time: parseETDateTime(`${next}T16:00`), reminder_24h_sent: false });
      } };
    });
    expect((await moveBoth()).status).toBe(200);
    spy.mockRestore();
    expect(await slot(pest)).toBe(`${next} 16:00-17:00`);
    expect(new Date((await reminder(pest)).appointment_time).getTime()).toBe(parseETDateTime(`${next}T16:00`).getTime());
    expect(mockTexts).toHaveLength(1);
    expect(mockTexts[0].body).not.toMatch(/pest control/i);
  });

  test('not texting still moves both, and their day-before reminders stay due', async () => {
    expect(await moveBoth({ notifyCustomer: false })).toMatchObject({ status: 200 });
    expect(mockTexts).toHaveLength(0);
    expect(await trx('appointment_reminders').whereIn('scheduled_service_id', [lawn.id, pest.id]).where({ reminder_24h_sent: true })).toHaveLength(0);
  });

  describe('"Move both" in Edit appointment', () => {
    const edit = async (over = {}, job = lawn) => {
      const body = { linkedStamp: (await offer(job)).stamp, scheduledDate: next, windowStart: '13:00', windowEnd: '14:00', notifyCustomer: true, notes: 'Side gate sticks', ...over };
      const res = await fetch(`http://127.0.0.1:${server.address().port}/s/${job.id}/update-details`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const notes = async (job = lawn) => (await trx('scheduled_services').where({ id: job.id }).first('notes')).notes;

    test('saves the details, moves both jobs and sends one text', async () => {
      const other = (await staff('technician')).id;
      const done = await edit({ serviceType: 'Lawn Fertilization', technicianId: other, customerAskedTime: true });
      expect(done).toMatchObject({ status: 200, body: { comboMove: { moved: true, notificationSent: true } } });
      expect([await slot(lawn), await slot(pest)]).toEqual([`${next} 13:00-14:00`, `${next} 14:00-15:00`]);
      expect([await techOf(lawn), await techOf(pest)]).toEqual([other, other]);
      expect(await notes()).toContain('Side gate sticks');
      expect(mockTexts).toHaveLength(1);
      expect(mockTexts[0].body).toContain('Pest Control');
    });

    test('a plan\'s later visits stay, and the save asks nothing about them', async () => {
      await trx('scheduled_services').where({ id: lawn.id }).update({ is_recurring: true, recurring_pattern: 'monthly' });
      const laterDay = etDateString(addETDays(new Date(), 31));
      const later = await visit('Lawn Care', '08:00', { technician_id: lawn.technician_id, scheduled_date: laterDay, is_recurring: true, recurring_pattern: 'monthly', recurring_parent_id: lawn.id });
      expect(await edit({ notifyCustomer: false })).toMatchObject({ status: 200, body: { comboMove: { moved: true } } });
      expect(await slot(later)).toBe(`${laterDay} 08:00-09:00`);
      expect(mockTexts).toHaveLength(0);
    });

    test.each([
      ['a time that does not fit both', { windowStart: '23:00', windowEnd: '23:59' }],
      ['jobs that changed since the window opened', { linkedStamp: 'old' }],
      ['a new length', { estimatedDuration: 180, windowEnd: '16:00' }],
      ['nothing to move', { scheduledDate: day, windowStart: '08:00', windowEnd: '09:00' }],
    ])('%s saves nothing at all', async (_name, over) => {
      const refused = await edit(over);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      expect([await slot(lawn), await slot(pest)]).toEqual([`${day} 08:00-09:00`, `${day} 09:00-10:00`]);
      expect(await notes()).toBeNull();
      expect(mockTexts).toHaveLength(0);
    });

    test('the other job moved while the details saved: they are saved, no job moves and the answer says so', async () => {
      const move = require('../services/linked-visits-move');
      const real = move.planMoveAfterEdit;
      const spy = jest.spyOn(move, 'planMoveAfterEdit').mockImplementation(async (...args) => {
        const run = await real(...args);
        return async () => { await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '10:00', window_end: '11:00' }); return run(); };
      });
      expect(await edit()).toMatchObject({ status: 200, body: { comboMove: { moved: false, code: 'jobs_changed' } } });
      spy.mockRestore();
      expect(await slot(lawn)).toBe(`${day} 08:00-09:00`);
      expect(await notes()).toContain('Side gate sticks');
      expect(mockTexts).toHaveLength(0);
    });
  });

  describe('Bring here: a linked job left on another day', () => {
    const box = async (job, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/b/${job.id}${body ? '/bring' : ''}`, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const behind = async (job) => (await box(job)).body.box?.behind;
    const tap = async () => ({ jobId: pest.id, stamp: (await behind(lawn))[0].bring.stamp });
    // Everything here is one transaction, so the history's own clock stands still: each move is a minute after the last.
    let minute;
    beforeEach(async () => {
      minute = 0;
      await trx('scheduled_services').where({ customer_id: customerId }).update({ created_at: addETDays(new Date(), -1) });
    });
    const moveOne = async (job, newDate, newWindow = '13:00-14:00') => {
      const seen = (await trx('reschedule_log').select('id')).map((row) => row.id);
      expect((await call(`${job.id}/reschedule`, { newDate, newWindow, notifyCustomer: false })).status).toBe(200);
      minute += 1;
      await trx('reschedule_log').whereNotIn('id', seen).update({ created_at: new Date(Date.now() + minute * 60000) });
    };

    test('both boxes offer it, and the tap puts the job back at its distance with one text', async () => {
      expect(await behind(lawn)).toBeUndefined();
      await moveOne(lawn, next);
      expect(await behind(lawn)).toEqual([{ id: pest.id, title: 'Pest Control', day, bring: { day: next, start: '14:00', end: '15:00', stamp: expect.any(String) } }]);
      expect(await behind(pest)).toEqual([{ id: lawn.id, title: 'Lawn Care', day: next, bring: { day, start: '08:00', end: '09:00', stamp: expect.any(String) } }]);
      const done = await box(lawn, await tap());
      expect(done.status).toBe(200);
      expect([await slot(lawn), await slot(pest)]).toEqual([`${next} 13:00-14:00`, `${next} 14:00-15:00`]);
      expect(done.body.box.behind).toBeUndefined();
      expect(done.body.box.visit).toMatchObject({ count: 2 });
      expect(mockTexts.map((text) => text.metadata.scheduled_service_id)).toEqual([pest.id]);
    });

    test('a list that changed moves nothing and texts nobody', async () => {
      await moveOne(lawn, next);
      const asked = await tap();
      await moveOne(lawn, next, '15:00-16:00');
      expect(await box(lawn, asked)).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
      expect(await slot(pest)).toBe(`${day} 09:00-10:00`);
      expect(mockTexts).toHaveLength(0);
    });

    test('not for an unlinked, finished or held job, one of another technician or home, or one that came after the other left', async () => {
      await moveOne(lawn, next);
      const without = async (change) => { await change(); const found = await behind(lawn); return found; };
      const update = (fields) => () => trx('scheduled_services').where({ id: pest.id }).update(fields);
      expect(await without(update({ status: 'completed' }))).toBeUndefined();
      expect(await without(update({ status: 'confirmed', property_id: null }))).toBeUndefined();
      expect(await without(update({ property_id: homeId, technician_id: mockStaff.id }))).toBeUndefined();
      await update({ technician_id: lawn.technician_id })();
      expect(await behind(lawn)).toHaveLength(1);
      await trx('linked_day_choices').insert({ scheduled_service_id: pest.id, service_date: day, unlinked: true });
      expect(await behind(lawn)).toBeUndefined();
      await trx('linked_day_choices').del();
    });

    test('never for a job that came to that day only after the other had left, or in the same plan move', async () => {
      const away = etDateString(addETDays(new Date(), 5));
      await moveOne(pest, away);
      await moveOne(lawn, next);
      await moveOne(pest, day, '09:00-10:00');
      expect(await behind(lawn)).toBeUndefined();
      const { created_at: at } = await trx('reschedule_log').where({ scheduled_service_id: lawn.id }).first();
      await trx('reschedule_log').where({ scheduled_service_id: pest.id, original_date: away }).update({ created_at: at });
      expect(await behind(lawn)).toBeUndefined();
    });

    test('never for a job nobody had when it left', async () => {
      await trx('scheduled_services').where({ id: lawn.id }).update({ technician_id: null });
      await moveOne(lawn, next);
      await trx('scheduled_services').where({ id: lawn.id }).update({ technician_id: pest.technician_id });
      await trx('reschedule_log').where({ scheduled_service_id: lawn.id }).update({ created_at: new Date('2027-01-01T05:00:00Z') });
      expect(await behind(lawn)).toBeUndefined();
    });

    test('when each has left the other before, the last time they were together counts, from both boxes', async () => {
      await moveOne(lawn, next, '08:00-09:00');
      await moveOne(pest, next, '09:00-10:00');
      await moveOne(pest, next, '10:00-11:00');
      await moveOne(pest, day, '10:00-11:00');
      expect((await behind(lawn))[0].bring).toMatchObject({ day: next, start: '10:00' });
      expect((await behind(pest))[0].bring).toMatchObject({ day, start: '08:00' });
    });

    test('a technician who lost the visits while the box was read sees no job of theirs', async () => {
      await moveOne(lawn, next);
      const { behindRows } = require('../services/linked-left-behind');
      const asTech = (technicianId) => behindRows({ techRole: 'technician', technicianId }, lawn.id, trx);
      expect(await asTech(lawn.technician_id)).toEqual([{ id: pest.id, title: 'Pest Control', day }]);
      expect(await asTech((await staff('technician')).id)).toEqual([]);
    });

    test('a date changed in Edit appointment, for that one job', async () => {
      const edit = async (job, body) => (await fetch(`http://127.0.0.1:${server.address().port}/s/${job.id}/update-details`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
      const before = await trx('reschedule_log').where({ customer_id: customerId }).count({ n: '*' }).first();
      expect(await edit(lawn, { windowStart: '08:00', windowEnd: '09:00', scheduledDate: day })).toBe(200);
      expect(await behind(lawn)).toBeUndefined();
      expect(await edit(lawn, { scheduledDate: next, windowStart: '13:00', windowEnd: '14:00' })).toBe(200);
      expect(await behind(lawn)).toMatchObject([{ id: pest.id, bring: { day: next, start: '14:00' } }]);
      expect(await behind(pest)).toMatchObject([{ id: lawn.id, bring: { day, start: '08:00' } }]);
      expect(await trx('reschedule_log').where({ customer_id: customerId }).count({ n: '*' }).first()).toEqual(before);
    });

    test('Edit keeps the home and technician the job had, when one save changes those and the date', async () => {
      const [{ id: other }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '9 Example Ln', city: 'Bradenton', state: 'FL', zip: '34208', active: true }).returning('id');
      const body = { scheduledDate: next, windowStart: '13:00', windowEnd: '14:00', propertyId: other, technicianId: (await staff('technician')).id, notifyCustomer: false };
      const res = await fetch(`http://127.0.0.1:${server.address().port}/s/${lawn.id}/update-details`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 200 });
      expect(await trx('scheduled_services').where({ id: lawn.id }).first('property_id', 'technician_id')).toEqual({ property_id: other, technician_id: body.technicianId });
      const { metadata } = await trx('audit_log').where({ resource_id: lawn.id, action: 'visit.date_edited' }).first();
      expect(metadata).toMatchObject({ original_date: day, occurrence_property_id: homeId, occurrence_technician_id: lawn.technician_id });
    });

    test('three jobs two hours apart: only those that were one visit', async () => {
      const noon = await visit('Mosquito', '10:00', { scheduled_date: day });
      await trx('scheduled_services').where({ id: noon.id }).update({ window_start: '11:00', window_end: '12:00', created_at: addETDays(new Date(), -1) });
      await moveOne(noon, next);
      expect(await behind(noon)).toBeUndefined();
    });

    test('a time the customer asked for stays theirs', async () => {
      await trx('scheduled_services').where({ id: pest.id }).update({ customer_asked_time: true, customer_asked_time_at: new Date() });
      await moveOne(lawn, next);
      const asked = await tap();
      const given = jest.spyOn(require('../services/rebooker'), 'reschedule');
      expect((await box(lawn, asked)).status).toBe(200);
      expect(given.mock.calls[0][5]).toMatchObject({ customerAskedTime: true });
      given.mockRestore();
    });

    test('a question about another service or technician than it has now moves nothing', async () => {
      await moveOne(lawn, next);
      const asked = await tap();
      await trx('scheduled_services').where({ id: pest.id }).update({ service_type: 'Termite Inspection' });
      expect(await box(lawn, asked)).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
      expect(mockTexts).toHaveLength(0);
    });

    test('still offered after a later time change, and never for a job booked there after the other had left', async () => {
      await moveOne(lawn, next);
      await moveOne(lawn, next, '10:00-11:00');
      expect(await behind(lawn)).toMatchObject([{ id: pest.id, bring: { day: next, start: '11:00' } }]);
      await trx('scheduled_services').where({ id: pest.id }).update({ created_at: new Date(Date.now() + 9 * 60000) });
      expect(await behind(lawn)).toBeUndefined();
    });

    test('the job that stayed counts at the hour it had when the other left', async () => {
      await moveOne(lawn, next);
      await moveOne(pest, day, '15:00-16:00');
      expect(await behind(lawn)).toMatchObject([{ id: pest.id, bring: { day: next, start: '14:00' } }]);
      await trx('reschedule_log').where({ scheduled_service_id: pest.id }).update({ original_window: '14:00:00-15:00:00' });
      await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '09:00', window_end: '10:00' });
      expect(await behind(lawn)).toBeUndefined();
    });

    test('never for two jobs that had different technicians when one left', async () => {
      const other = (await staff('technician')).id;
      await trx('scheduled_services').where({ id: lawn.id }).update({ technician_id: other });
      await moveOne(lawn, next);
      await trx('scheduled_services').where({ id: lawn.id }).update({ technician_id: pest.technician_id });
      expect(await trx('reschedule_log').where({ scheduled_service_id: lawn.id }).first('occurrence_technician_id')).toEqual({ occurrence_technician_id: other });
      expect([await behind(lawn), await behind(pest)]).toEqual([undefined, undefined]);
    });

    test('a change of technician since then is read from its own record', async () => {
      await moveOne(lawn, next);
      const other = (await staff('technician')).id;
      const pick = (from, to, minutes) => trx('audit_log').insert({ actor_type: 'admin', action: 'dispatch.technician_assigned', resource_type: 'scheduled_service', resource_id: pest.id, metadata: JSON.stringify({ from_technician_id: from, to_technician_id: to }), created_at: new Date(Date.now() + minutes * 60000) });
      await pick(other, pest.technician_id, 5);
      expect(await behind(lawn)).toBeUndefined();
      await pick(pest.technician_id, other, 4);
      expect(await behind(lawn)).toHaveLength(1);
    });

    test('not for a job under way, another home then, or with the linked-jobs switch off', async () => {
      await moveOne(lawn, next);
      const update = (fields) => trx('scheduled_services').where({ id: pest.id }).update(fields);
      await update({ track_state: 'en_route' });
      expect(await behind(lawn)).toBeUndefined();
      await update({ track_state: 'scheduled' });
      expect(await behind(lawn)).toHaveLength(1);
      const asked = await tap();
      const was = process.env.GATE_LINKED_JOBS_ONE_INVOICE;
      delete process.env.GATE_LINKED_JOBS_ONE_INVOICE;
      expect(await box(lawn, asked)).not.toMatchObject({ status: 200, body: { notes: expect.anything() } });
      process.env.GATE_LINKED_JOBS_ONE_INVOICE = was;
      expect(await slot(pest)).toBe(`${day} 09:00-10:00`);
      await trx('reschedule_log').where({ scheduled_service_id: lawn.id }).update({ occurrence_property_id: randomUUID() });
      expect(await behind(lawn)).toBeUndefined();
    });

    test('an old question never moves a job someone has moved again', async () => {
      await moveOne(lawn, next);
      const asked = await tap();
      await moveOne(pest, etDateString(addETDays(new Date(), 5)), '09:00-10:00');
      expect(await box(lawn, asked)).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
      expect(mockTexts).toHaveLength(0);
    });

    test('a visit its whole plan took along is found too', async () => {
      await moveOne(lawn, next);
      const [log] = await trx('reschedule_log').where({ scheduled_service_id: lawn.id }).del().returning('*');
      const rows = [{ id: lawn.id, before: { scheduled_date: day, window_start: '08:00', window_end: '09:00', technician_id: lawn.technician_id }, after: { scheduled_date: next, window_start: '13:00', window_end: '14:00', technician_id: lawn.technician_id } }];
      await trx('series_moves').insert({ anchor_service_id: pest.id, customer_id: customerId, source_surface: 'test', initiated_by: 'admin', original_date: day, new_date: next, delta_days: 1, rows: JSON.stringify(rows), created_at: log.created_at });
      expect(await behind(lawn)).toMatchObject([{ id: pest.id, bring: { day: next, start: '14:00' } }]);
    });

    test('a box that cannot be read after the move never reads as a failed move', async () => {
      await moveOne(lawn, next);
      const asked = await tap();
      const box2 = require('../services/linked-left-behind');
      const real = box2.behindRows;
      const read = jest.spyOn(box2, 'behindRows').mockImplementationOnce(real).mockRejectedValueOnce(new Error('down'));
      expect(await box(lawn, asked)).toMatchObject({ status: 200, body: { box: null, notes: ['The job moved. Open the visit again to see it.'] } });
      read.mockRestore();
      expect(await slot(pest)).toBe(`${next} 14:00-15:00`);
    });

    test('not offered at an hour staff cannot book', async () => {
      await moveOne(lawn, next, '19:00-20:00');
      expect(await behind(lawn)).toBeUndefined();
      expect(await behind(pest)).toHaveLength(1);
    });

    test('a follow-up booked off the job stays, and staff are told', async () => {
      const later = etDateString(addETDays(new Date(), 15));
      const follow = await visit('Pest Control Follow-Up', '09:00', { scheduled_date: later, status: 'pending', parent_service_id: pest.id, source_action: 'ai_call_pipeline_followup', customer_confirmed: false });
      await moveOne(lawn, next);
      const done = await box(lawn, await tap());
      expect(await slot(follow)).toBe(`${later} 09:00-10:00`);
      expect(done.body.notes).toEqual([expect.stringMatching(/^The follow-up on .* stayed where it is\. Check its date\.$/)]);
    });

    test('jobs the office linked by hand count whatever the hours between them', async () => {
      await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '13:00', window_end: '14:00' });
      await moveOne(lawn, next, '09:00-10:00');
      expect(await behind(lawn)).toBeUndefined();
      const tap = { service_date: day, unlinked: false, visit_group: randomUUID(), chosen_by: mockStaff.id };
      await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ ...tap, scheduled_service_id: job.id })));
      expect(await behind(lawn)).toMatchObject([{ id: pest.id, bring: { day: next, start: '14:00' } }]);
    });

    test.each([
      ['this visit moved', () => trx('scheduled_services').where({ id: lawn.id }).update({ window_start: '15:00', window_end: '16:00' })],
      ['an Unlink', () => trx('linked_day_choices').insert({ scheduled_service_id: pest.id, service_date: day, unlinked: true })],
    ])('%s while the locks were awaited: nothing moves, nobody is texted', async (_what, change) => {
      await moveOne(lawn, next);
      const links = require('../services/linked-day-jobs');
      const real = links.lockDay;
      const lock = jest.spyOn(links, 'lockDay').mockImplementationOnce(async (...args) => { await real(...args); await change(); });
      expect(await box(lawn, await tap())).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
      expect(lock).toHaveBeenCalled();
      lock.mockRestore();
      expect(await slot(pest)).toBe(`${day} 09:00-10:00`);
      expect(mockTexts).toHaveLength(0);
    });

    test('a technician sees the job and no button, and cannot bring it', async () => {
      await moveOne(lawn, next);
      const asked = await tap();
      mockStaff = await trx('technicians').where({ id: lawn.technician_id }).first();
      expect(await behind(lawn)).toEqual([{ id: pest.id, title: 'Pest Control', day }]);
      expect((await box(lawn, asked)).status).toBe(403);
      expect(await slot(pest)).toBe(`${day} 09:00-10:00`);
    });

    describe('the home\'s other plan within a week', () => {
      const at = (days) => etDateString(addETDays(new Date(), 1 + days));
      const update = (job, fields) => trx('scheduled_services').where({ id: job.id }).update(fields);
      let laterPest;
      // A lawn plan on `day` at 8 and a pest plan five days later at 9, each with its next visit.
      beforeEach(async () => {
        const both = { technician_id: lawn.technician_id, is_recurring: true };
        await update(lawn, { is_recurring: true, recurring_pattern: 'every_6_weeks' });
        await update(pest, { is_recurring: true, recurring_pattern: 'quarterly', scheduled_date: at(5) });
        await visit('Lawn Care', '08:00', { ...both, recurring_pattern: 'every_6_weeks', recurring_parent_id: lawn.id, scheduled_date: at(42) });
        laterPest = await visit('Pest Control', '09:00', { ...both, recurring_pattern: 'quarterly', recurring_parent_id: pest.id, scheduled_date: at(96) });
      });

      test('both boxes offer it, and the tap moves that one visit beside this one with one text', async () => {
        expect(await behind(lawn)).toEqual([{ id: pest.id, title: 'Pest Control', day: at(5), bring: { day, start: '09:00', end: '10:00', stamp: expect.any(String) } }]);
        expect(await behind(pest)).toEqual([{ id: lawn.id, title: 'Lawn Care', day, bring: { day: at(5), start: '10:00', end: '11:00', stamp: expect.any(String) } }]);
        const done = await box(lawn, await tap());
        expect(done).toMatchObject({ status: 200, body: { notes: [], box: { visit: { count: 2 } } } });
        expect(done.body.box.behind).toBeUndefined();
        expect([await slot(lawn), await slot(pest), await slot(laterPest)]).toEqual([`${day} 08:00-09:00`, `${day} 09:00-10:00`, `${at(96)} 09:00-10:00`]);
        expect(mockTexts).toEqual([expect.objectContaining({ to: '+19415550124', body: expect.stringMatching(/pest control with Waves is now/i), metadata: expect.objectContaining({ scheduled_service_id: pest.id }) })]);
      });

      test('a job booked in that hour after the question: nothing moves, and the box offers the next hour', async () => {
        const asked = await tap();
        await visit('Mosquito', '09:00', { technician_id: lawn.technician_id });
        expect((await box(lawn, asked)).status).toBe(409);
        expect([await slot(pest), mockTexts]).toEqual([`${at(5)} 09:00-10:00`, []]);
        expect(await behind(lawn)).toEqual([expect.objectContaining({ id: pest.id, bring: expect.objectContaining({ start: '10:00' }) })]);
      });

      test('never on top of a job of theirs that was unlinked', async () => {
        const apart = await visit('Mosquito', '09:00', { technician_id: lawn.technician_id });
        await trx('linked_day_choices').insert({ scheduled_service_id: apart.id, service_date: day, linked: false, unlinked: true, chosen_by: mockStaff.id });
        expect(await behind(lawn)).toEqual([expect.objectContaining({ id: pest.id, bring: expect.objectContaining({ start: '10:00' }) })]);
      });

      test('only where it is one visit with this one: not three hours after the first job of that visit', async () => {
        await update(lawn, { window_start: '10:00', window_end: '11:00' });
        await visit('Mosquito', '08:00', { technician_id: lawn.technician_id });
        expect(await behind(lawn)).toEqual([expect.objectContaining({ id: pest.id, bring: expect.objectContaining({ start: '09:00' }) })]);
      });

      test('1 to 7 days either way, never 8', async () => {
        for (const [days, count] of [[1, 1], [7, 1], [8, undefined]]) {
          await update(pest, { scheduled_date: at(days) });
          expect((await behind(lawn))?.length).toBe(count);
          expect((await behind(pest))?.length).toBe(count);
        }
      });

      test('never closer to its own plan\'s visits than the owner allows, a finished one included', async () => {
        const before = await visit('Pest Control', '09:00', { technician_id: lawn.technician_id, is_recurring: true, recurring_pattern: 'quarterly', recurring_parent_id: pest.id, scheduled_date: at(-60), status: 'completed' });
        expect(await behind(lawn)).toHaveLength(1);
        await update(before, { scheduled_date: at(-59) });
        expect(await behind(lawn)).toBeUndefined();
        await update(before, { status: 'skipped' });
        expect(await behind(lawn)).toHaveLength(1);
        // The other way: the lawn visit would come within 30 days of its next one.
        await trx('scheduled_services').where({ recurring_parent_id: lawn.id }).update({ scheduled_date: at(34) });
        expect(await behind(pest)).toBeUndefined();
      });

      test('a 9-round lawn visit never leaves its round', async () => {
        const { roundOf, LAWN_ROUNDS_9 } = require('../services/lawn-rounds');
        const from = [...Array(60).keys()].find((n) => roundOf(at(n)).end === at(n));
        await update(lawn, { recurring_pattern: LAWN_ROUNDS_9, scheduled_date: at(from) });
        await trx('scheduled_services').where({ recurring_parent_id: lawn.id }).update({ scheduled_date: at(from + 50) });
        await update(pest, { scheduled_date: at(from + 2) });
        expect(await behind(pest)).toBeUndefined();
        await update(pest, { scheduled_date: at(from - 2) });
        expect(await behind(pest)).toHaveLength(1);
      });

      test.each([
        ['the same plan', () => ({ recurring_parent_id: lawn.id })],
        ['a second plan of the same kind', () => ({ service_type: 'Lawn Fertilization' })],
        ['a one-time visit', () => ({ is_recurring: false, recurring_pattern: null })],
        ['a plan whose gap is not known', () => ({ recurring_pattern: 'biweekly' })],
        ['another technician', async () => ({ technician_id: (await staff('technician')).id })],
        ['a visit with no home on file', () => ({ property_id: null })],
        ['a visit under way', () => ({ track_state: 'en_route' })],
        ['a finished visit', () => ({ status: 'completed' })],
      ])('not for %s', async (_what, fields) => {
        expect(await behind(lawn)).toHaveLength(1);
        await update(pest, await fields());
        expect(await behind(lawn)).toBeUndefined();
      });

      test('not after an Unlink, nor when it is linked with another job where it is now', async () => {
        const other = await visit('Mosquito Control', '10:00', { technician_id: pest.technician_id, scheduled_date: at(5) });
        expect(await behind(lawn)).toBeUndefined();
        await update(other, { status: 'cancelled' });
        expect(await behind(lawn)).toHaveLength(1);
        await trx('linked_day_choices').insert({ scheduled_service_id: pest.id, service_date: at(5), unlinked: true });
        expect(await behind(lawn)).toBeUndefined();
      });

      test('it lands after the other jobs there, else before this one, else it is not offered', async () => {
        const between = await visit('Mosquito Control', '09:00', { technician_id: pest.technician_id, scheduled_date: day });
        expect((await behind(lawn))[0].bring).toMatchObject({ start: '10:00', end: '11:00' });
        await update(between, { status: 'cancelled' });
        await update(lawn, { window_start: '12:00', window_end: '15:00' });
        expect((await behind(lawn))[0].bring).toMatchObject({ start: '11:00', end: '12:00' });
        await update(pest, { window_end: '12:00' });
        expect(await behind(lawn)).toBeUndefined();
      });

      test('a plan visit moved closer while the locks were awaited: nothing moves, nobody is texted', async () => {
        const asked = await tap();
        const links = require('../services/linked-day-jobs');
        const real = links.lockDay;
        const lock = jest.spyOn(links, 'lockDay').mockImplementationOnce(async (...args) => { await real(...args); await update(laterPest, { scheduled_date: at(-30), status: 'completed' }); });
        const read = jest.spyOn(require('../services/auto-dispatch/flex-tier'), 'loadSeriesNeighbors');
        expect(await box(lawn, asked)).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
        expect(read.mock.calls.map(([, , options]) => options)).toEqual([{ lock: false }, { lock: false }, { lock: true }]); // the box, the tap, then with the plan's visits held
        read.mockRestore();
        lock.mockRestore();
        expect(await slot(pest)).toBe(`${at(5)} 09:00-10:00`);
        expect(mockTexts).toHaveLength(0);
      });

      test('a technician sees it with no button', async () => {
        mockStaff = await trx('technicians').where({ id: lawn.technician_id }).first();
        expect(await behind(lawn)).toEqual([{ id: pest.id, title: 'Pest Control', day: at(5) }]);
      });
    });

    test('switched off, nothing is offered', async () => {
      await moveOne(lawn, next);
      process.env.GATE_LINKED_VISITS_TOGETHER = 'false';
      expect(await behind(lawn)).toBeUndefined();
    });
  });
});
