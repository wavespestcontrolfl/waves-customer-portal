// "Cancel both" (services/linked-visits-cancel.js, owner 2026-12-30): the real status route, fee rails and text claims against
// migrated PostgreSQL. Synthetic records, rolled back after every test. Only the card charge and the text's delivery are fakes.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.GATE_APPT_CARD_NO_SHOW_FEE = 'true';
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
    mockTexts.push({ to: message.to, body: message.body });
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

postgres('cancelling linked jobs together', () => {
  const day = etDateString(addETDays(new Date(), 1));
  const GATES = { GATE_LINKED_VISITS_TOGETHER: 'true', GATE_LINKED_JOBS_ONE_INVOICE: 'true', GATE_TECH_CANCEL_VISITS: 'true' };
  const prior = Object.fromEntries(Object.keys(GATES).map((name) => [name, process.env[name]]));
  let database; let trx; let server; let customerId; let homeId; let lawn; let pest;

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/d', require('../routes/admin-dispatch'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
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
  const feeCard = (job, amount, over = {}) => trx('appointment_card_requests').insert({
    scheduled_service_id: job.id, customer_id: customerId, token: randomUUID(), status: 'completed', stripe_payment_method_id: 'pm_synthetic', trigger: 'test',
    no_show_fee_amount: amount, cancel_window_hours: 72, fee_agreed_at: addETDays(new Date(), -10), completed_at: addETDays(new Date(), -10), ...over,
  });
  // The pest job at a second home, linked by hand.
  async function twoHomes() {
    const [{ id: secondHome }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '48 Test Shell St', city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: false }).returning('id');
    await trx('scheduled_services').where({ id: pest.id }).update({ property_id: secondHome });
    const group = randomUUID();
    await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ scheduled_service_id: job.id, service_date: day, visit_group: group })));
  }
  async function call(path, body, method = 'PUT') {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/d/${path}`, body && { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const offer = async (job = lawn) => (await call(`${job.id}/cancel-together`)).body.together;
  const sendBoth = (job, stamp, over = {}) => call(`${job.id}/cancel-together`, { stamp, ...over }, 'POST');
  const cancelBoth = async (over = {}) => sendBoth(lawn, (await offer()).stamp, over);
  const statuses = async (...jobs) => Promise.all(jobs.map(async (job) => (await trx('scheduled_services').where({ id: job.id }).first('status')).status));
  const charged = () => mockCharge.mock.calls.map(([charge]) => charge.amountDollars);
  const rerun = (ids) => require('../services/visit-cancellation-followthrough').runVisitCancellationFollowThrough({ targetIds: ids, source: 'test' });
  const days = { weekday: 'long', month: 'long', day: 'numeric' };

  test('both cancel, with one text that names both and the day', async () => {
    expect(await offer()).toMatchObject({ feeVisitIds: [lawn.id], jobs: [{ id: lawn.id, service: 'Lawn Care', start: '08:00:00' }, { id: pest.id, service: 'Pest Control', start: '09:00:00' }] });
    expect(await cancelBoth()).toMatchObject({ status: 200, body: { success: true, cancelledCount: 2, notificationSent: true } });
    expect(await statuses(lawn, pest)).toEqual(['cancelled', 'cancelled']);
    expect(mockTexts).toHaveLength(1);
    const when = new Date(`${day}T17:00:00Z`).toLocaleDateString('en-US', { ...days, timeZone: 'America/New_York' });
    expect(mockTexts[0].body).toBe(`Hi Dana, your Lawn Care and Pest Control with Waves on ${when} are cancelled.\n\nWant a new time? Reply here.`);
  });

  test('two jobs at one start time, on one reminder: still one text that names both', async () => {
    await trx('appointment_reminders').where({ scheduled_service_id: pest.id }).del();
    await trx('scheduled_services').where({ id: pest.id }).update({ window_start: '08:00', window_end: '09:00' });
    // As registration saves it: the one reminder names both services.
    await trx('appointment_reminders').where({ scheduled_service_id: lawn.id }).update({ service_type: 'Lawn Care & Pest Control' });
    expect((await cancelBoth()).body).toMatchObject({ success: true, notificationSent: true });
    expect(mockTexts.map((text) => text.body)).toEqual([expect.stringMatching(/your (Lawn Care and Pest Control|Pest Control and Lawn Care) with Waves/)]);
  });

  test('only this one: the other job stays, and its own text and fee rules are as before', async () => {
    await feeCard(lawn, 50); await feeCard(pest, 75);
    expect((await call(`${lawn.id}/status`, { status: 'cancelled' })).status).toBe(200);
    expect([await statuses(lawn, pest), charged(), mockTexts.length]).toEqual([['cancelled', 'confirmed'], [50], 1]);
    expect(mockTexts[0].body).toContain('your Lawn Care with Waves');
  });

  // Ask Waves (services/intelligence-bar/linked-visits-tools.js): the same cancel from a card, inside the bar's own money limits.
  test('from Ask Waves: a card for both, one text, and a job with a fee due or a bill refuses both', async () => {
    const { executeLinkedVisitsTool, cardLines } = require('../services/intelligence-bar/linked-visits-tools');
    const held = ['GATE_IB_CANCEL_APPOINTMENT'].map((name) => [name, process.env[name]]);
    const run = (over) => executeLinkedVisitsTool('change_linked_visits', { appointment_id: lawn.id, action: 'cancel', ...over }, { isAdmin: true, technicianId: lawn.technician_id });
    try {
      expect(await run()).toMatchObject({ code: 'cancel_gate_off' });
      for (const [name] of held) process.env[name] = 'true';
      await feeCard(pest, 49);
      expect(await run()).toMatchObject({ code: 'cancel_on_schedule', error: expect.stringMatching(/^Pest Control has a bill/) });
      await trx('appointment_card_requests').where({ scheduled_service_id: pest.id }).del();
      // A bill made between the tap's own look (one ask per job) and the locks.
      const reminders = require('../services/appointment-reminders');
      const key = reminders.cancellationRecipientKey.bind(reminders);
      const early = await run();
      let asked = 0;
      const spy = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (...a) => {
        asked += 1;
        if (asked === 3) await trx('invoices').insert({ customer_id: customerId, scheduled_service_id: pest.id, invoice_number: `T-${pest.id.slice(0, 8)}`, token: pest.id, status: 'sent', subtotal: 50, total: 50, line_items: '[]' });
        return key(...a);
      });
      expect(await run({ confirmed: true, _verified_linked_version: early._version })).toMatchObject({ preview_changed: true });
      spy.mockRestore();
      expect(await run()).toMatchObject({ code: 'cancel_on_schedule' });
      expect([await statuses(lawn, pest), mockTexts]).toEqual([['confirmed', 'confirmed'], []]);
      await trx('invoices').where({ scheduled_service_id: pest.id }).del();
      const card = await run();
      expect(cardLines(card).map((line) => line.text)).toEqual(expect.arrayContaining([expect.stringMatching(/^Cancels Lawn Care /), expect.stringMatching(/^Cancels Pest Control /), expect.stringMatching(/^One message tells/)]));
      expect(await statuses(lawn, pest)).toEqual(['confirmed', 'confirmed']);
      expect(await run({ confirmed: true, _verified_linked_version: card._version })).toMatchObject({ success: true });
      expect(await statuses(lawn, pest)).toEqual(['cancelled', 'cancelled']);
      expect(mockTexts).toHaveLength(1);
      expect(charged()).toEqual([]);
    } finally {
      for (const [name, value] of held) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  test('from Ask Waves: a text that did not go out is never to be sent again by hand unchecked', async () => {
    const { executeLinkedVisitsTool } = require('../services/intelligence-bar/linked-visits-tools');
    const names = ['GATE_IB_CANCEL_APPOINTMENT'];
    const held = names.map((name) => process.env[name]);
    const run = (over) => executeLinkedVisitsTool('change_linked_visits', { appointment_id: lawn.id, action: 'cancel', ...over }, { isAdmin: true, technicianId: lawn.technician_id });
    try {
      for (const name of names) process.env[name] = 'true';
      mockDelivery = () => ({ sent: false, code: 'PROVIDER_FAILURE' });
      const { _version } = await run();
      expect((await run({ confirmed: true, _verified_linked_version: _version })).warning).toMatch(/may not have gone out .*Check the customer's messages/);
    } finally {
      names.forEach((name, i) => { if (held[i] === undefined) delete process.env[name]; else process.env[name] = held[i]; });
    }
  });

  test('from Ask Waves: the card says when the technician may be told', async () => {
    const { executeLinkedVisitsTool, cardLines } = require('../services/intelligence-bar/linked-visits-tools');
    const names = ['GATE_IB_CANCEL_APPOINTMENT', 'GATE_TECH_VISIT_NOTIFICATIONS'];
    const held = names.map((name) => process.env[name]);
    const told = async () => cardLines(await executeLinkedVisitsTool('change_linked_visits', { appointment_id: lawn.id, action: 'cancel' }, { isAdmin: true })).some((line) => /technician may be told/.test(line.text));
    try {
      process.env.GATE_IB_CANCEL_APPOINTMENT = 'true'; delete process.env.GATE_TECH_VISIT_NOTIFICATIONS;
      expect(await told()).toBe(false);
      process.env.GATE_TECH_VISIT_NOTIFICATIONS = 'true';
      expect(await told()).toBe(true);
    } finally {
      names.forEach((name, i) => { if (held[i] === undefined) delete process.env[name]; else process.env[name] = held[i]; });
    }
  });

  test('from Ask Waves: canceling only the visit a linked follow-up hangs on is refused, as it would take that one too', async () => {
    const { questionFor } = require('../services/intelligence-bar/linked-visits-tools');
    const about = () => questionFor({ name: 'cancel_appointment', input: { appointment_id: lawn.id, only_this_one: true } }, { technicianId: lawn.technician_id });
    expect((await about()).linked.card.linked_stays).toEqual([expect.stringMatching(/^The linked Pest Control .* is not canceled$/)]);
    const { PACKAGE_FOLLOWUP_SOURCE_ACTION } = require('../services/call-booking-catalog');
    await trx('scheduled_services').where({ id: pest.id }).update({ parent_service_id: lawn.id, source_action: PACKAGE_FOLLOWUP_SOURCE_ACTION });
    expect((await about()).ask).toMatchObject({ code: 'cancel_on_schedule' });
  });

  describe('a technician asks Ask Waves to cancel (cancel_my_visit)', () => {
    const { executeTechActionTool, cardLines } = require('../services/intelligence-bar/tech-action-tools');
    const realFetch = global.fetch;
    beforeEach(() => {
      mockStaff = { ...mockStaff, role: 'technician', id: lawn.technician_id };
      // The app's own routes, on this test's server.
      global.fetch = (url, options) => realFetch(String(url).includes('/api/admin/dispatch/') ? String(url).replace(/^.*\/api\/admin\/dispatch/, `http://127.0.0.1:${server.address().port}/d`) : url, options);
    });
    afterEach(() => { global.fetch = realFetch; });
    const run = (over) => executeTechActionTool('cancel_my_visit', { service_id: lawn.id, action: 'cancel', ...over }, { techId: lawn.technician_id, techRole: 'technician' }, { staffAuthorization: 'Bearer synthetic-token' });
    const tap = (card, over) => run({ ...over, confirmed: true, _verified_visit: card._version });
    const words = (card) => cardLines(card).map(({ text }) => text);
    const both = { linked_visits: 'all' };
    const open = ['confirmed', 'confirmed'];

    test('it asks which first; both = one card, one text, all canceled', async () => {
      const ask = await run();
      expect(ask).toMatchObject({ code: 'linked_choice_needed', error: expect.stringContaining('Pest Control at 9:00 AM') });
      expect(ask.error).not.toContain('change_linked_visits');
      const card = await run(both);
      expect(words(card)).toEqual(expect.arrayContaining(['For Dana Synthetic: both or none', `Cancels Lawn Care on ${day} at 08:00`, `Cancels Pest Control on ${day} at 09:00`, expect.stringMatching(/^The customer gets one text about all/)]));
      expect(await statuses(lawn, pest)).toEqual(open);
      expect(await tap(card, both)).toEqual({ success: true });
      expect(await statuses(lawn, pest)).toEqual(['cancelled', 'cancelled']);
      expect(mockTexts).toHaveLength(1);
    });

    test('told not to text: nobody is texted', async () => {
      const quiet = { ...both, text_customer: false };
      const card = await run(quiet);
      expect(words(card)).toContain('The customer is not texted');
      expect(await tap(card, quiet)).toEqual({ success: true });
      expect([await statuses(lawn, pest), mockTexts]).toEqual([['cancelled', 'cancelled'], []]);
    });

    test('only this one: the card names the job that stays, and a job linked since needs a new card', async () => {
      const one = { linked_visits: 'only_this_one' };
      const card = await run(one);
      expect(words(card)).toContain('The linked Pest Control at 9:00 AM is not canceled');
      await visit('Mosquito', '08:30', { technician_id: lawn.technician_id });
      expect(await tap(card, one)).toMatchObject({ code: 'preview_changed' });
      expect(await statuses(lawn, pest)).toEqual(open);
      expect(await tap(await run(one), one)).toMatchObject({ success: true });
      expect(await statuses(lawn, pest)).toEqual(['cancelled', 'confirmed']);
    });

    test.each([[false, [75]], [true, []]])('one late fee, the higher; waived %s', async (waive, paid) => {
      await feeCard(lawn, 50); await feeCard(pest, 75);
      expect(await run(both)).toMatchObject({ code: 'fee_choice_needed', error: expect.stringContaining('$75.00') });
      const input = { ...both, waive_fee: waive };
      const card = await run(input);
      expect(card.fees).toEqual([waive ? 'The late-cancel fee is waived' : '$75.00 late-cancel fee is charged to the saved card']);
      expect(await tap(card, input)).toMatchObject({ success: true });
      expect(charged()).toEqual(paid);
    });

    test('a fee, a bill or a job that came after the card needs a new card', async () => {
      const card = await run(both);
      await feeCard(pest, 75);
      expect(await tap(card, both)).toMatchObject({ code: 'preview_changed' });
      await trx('appointment_card_requests').where({ customer_id: customerId }).del();
      const number = `T-${pest.id.slice(0, 8)}`;
      await trx('invoices').insert({ customer_id: customerId, scheduled_service_id: pest.id, invoice_number: number, token: pest.id, status: 'sent', subtotal: 50, total: 50, line_items: '[]' });
      expect(await tap(card, both)).toMatchObject({ code: 'preview_changed' });
      const billed = await run(both);
      expect(words(billed)).toContain(`Voids the unpaid bill ${number}`);
      await visit('Mosquito', '08:30', { technician_id: lawn.technician_id });
      expect(await tap(billed, both)).toMatchObject({ code: 'preview_changed' });
      expect([await statuses(lawn, pest), mockTexts, charged()]).toEqual([open, [], []]);
    });

    test('two homes: each fee is said with its home', async () => {
      await twoHomes();
      await feeCard(lawn, 50); await feeCard(pest, 75);
      const card = await run({ ...both, waive_fee: false });
      expect(card.fees).toEqual([expect.stringMatching(/^\$\d\d\.00 .*\(.*Palm Ave.*\)$/), expect.stringMatching(/^\$\d\d\.00 .*\(.+\)$/)]);
      expect(await tap(card, { ...both, waive_fee: false })).toMatchObject({ success: true });
      expect(charged().sort()).toEqual([50, 75]);
    });

    test('a job of another technician: there is no "both", and no question', async () => {
      await trx('scheduled_services').where({ id: pest.id }).update({ technician_id: (await staff('technician')).id });
      expect(await run()).toMatchObject({ preview: true, stays: [] });
      expect(await run(both)).toMatchObject({ code: 'not_linked' });
    });
  });

  test('no text when none was asked for', async () => {
    expect((await cancelBoth({ notifyCustomer: false })).status).toBe(200);
    expect([await statuses(lawn, pest), mockTexts]).toEqual([['cancelled', 'cancelled'], []]);
  });

  test('one late fee, the higher one, whichever job was opened; a later run for either job charges nothing more', async () => {
    await feeCard(lawn, 50); await feeCard(pest, 75);
    expect((await offer()).feeVisitIds).toEqual([pest.id]);
    await cancelBoth();
    await rerun([lawn.id]); await rerun([pest.id, lawn.id]);
    expect(charged()).toEqual([75]);
  });

  test('the process dies before any fee ran: the later run still charges only the higher one', async () => {
    await feeCard(lawn, 50); await feeCard(pest, 75);
    const followThrough = require('../services/visit-cancellation-followthrough');
    const dies = jest.spyOn(followThrough, 'runVisitCancellationFollowThrough').mockResolvedValue(undefined);
    const { stamp } = await offer();
    await sendBoth(lawn, stamp);
    dies.mockRestore();
    expect(charged()).toEqual([]);
    // The window never got its answer, so the same button is pressed again.
    expect(await sendBoth(lawn, stamp)).toMatchObject({ status: 200, body: { cancelledCount: 2 } });
    await sendBoth(lawn, stamp); await rerun([lawn.id]); await rerun([pest.id]);
    expect([charged(), mockTexts.length]).toEqual([[75], 1]);
  });

  test('the higher card is declined: the lower one is never charged instead', async () => {
    await feeCard(lawn, 50); await feeCard(pest, 75);
    mockCharge.mockRejectedValue(Object.assign(new Error('declined'), { type: 'StripeCardError' }));
    await cancelBoth();
    await rerun([lawn.id]);
    expect(new Set(charged())).toEqual(new Set([75]));
  });

  test('waived means no fee at all; a free higher job does not hide the fee that is due', async () => {
    await feeCard(lawn, 50); await feeCard(pest, 75, { cancel_window_hours: 1 });
    expect((await offer()).feeVisitIds).toEqual([lawn.id]);
    await cancelBoth({ waiveFeeFor: [lawn.id] });
    // A later run that knows nothing of the waiver.
    await rerun([lawn.id]); await rerun([pest.id]);
    expect(charged()).toEqual([]);
  });

  test('two homes linked by hand: each home owes its own one fee, and a waiver covers only its home', async () => {
    await twoHomes();
    await feeCard(lawn, 50); await feeCard(pest, 75);
    expect((await offer()).feeVisitIds.sort()).toEqual([lawn.id, pest.id].sort());
    expect((await cancelBoth({ waiveFeeFor: [lawn.id] })).status).toBe(200);
    await rerun([lawn.id, pest.id]);
    expect(charged()).toEqual([75]);
  });

  test('one home written two ways is one home: one fee', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ service_address_line1: '12 TEST PALM AVENUE #4' });
    await trx('scheduled_services').where({ id: lawn.id }).update({ property_id: null, service_address_line1: '12 Test Palm Ave., Apt 4' });
    const group = randomUUID();
    await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ scheduled_service_id: job.id, service_date: day, visit_group: group })));
    await feeCard(lawn, 50); await feeCard(pest, 75);
    expect((await offer()).feeVisitIds).toEqual([pest.id]);
    await trx('scheduled_services').where({ id: pest.id }).update({ service_address_line1: '12 Test Palm Ave', service_address_line2: '4' });
    expect((await offer()).feeVisitIds).toEqual([pest.id]);
  });

  test('a job is put back while the text goes out: it stays booked and is not charged', async () => {
    await feeCard(lawn, 50); await feeCard(pest, 75);
    const reminders = require('../services/appointment-reminders');
    const { transitionJobStatus } = require('../services/job-status');
    const restores = jest.spyOn(reminders, 'handleSeriesCancellation').mockImplementation(() => transitionJobStatus({ jobId: pest.id, fromStatus: 'cancelled', toStatus: 'confirmed', transitionedBy: mockStaff.id }));
    await cancelBoth();
    restores.mockRestore();
    expect([await statuses(lawn, pest), charged()]).toEqual([['cancelled', 'confirmed'], []]);
  });

  test('a card still being saved never takes the place of a fee known to be due', async () => {
    await feeCard(lawn, 100, { status: 'completing' }); await feeCard(pest, 75);
    expect((await offer()).feeVisitIds).toEqual([pest.id]);
  });

  test('a charge under way at that home is the one fee', async () => {
    await feeCard(lawn, 50, { fee_status: 'charging' }); await feeCard(pest, 75);
    expect((await offer()).feeVisitIds).toEqual([lawn.id]);
    await cancelBoth();
    expect(charged()).toEqual([]);
  });

  test('the fee changed since the window opened: it is shown again before anything is cancelled', async () => {
    await feeCard(lawn, 50);
    const { stamp } = await offer();
    await trx('appointment_card_requests').where({ scheduled_service_id: lawn.id }).update({ no_show_fee_amount: 90 });
    expect((await sendBoth(lawn, stamp)).status).toBe(409);
    expect([await statuses(lawn, pest), charged()]).toEqual([['confirmed', 'confirmed'], []]);
  });

  test('put back by the office: the old request cannot cancel them again', async () => {
    const { stamp } = await offer();
    await sendBoth(lawn, stamp);
    const { transitionJobStatus } = require('../services/job-status');
    for (const job of [lawn, pest]) await transitionJobStatus({ jobId: job.id, fromStatus: 'cancelled', toStatus: 'confirmed', transitionedBy: mockStaff.id });
    expect((await sendBoth(lawn, stamp)).status).toBe(409);
    expect(await statuses(lawn, pest)).toEqual(['confirmed', 'confirmed']);
  });

  test('put back and cancelled again: the fee already paid is the one fee', async () => {
    await feeCard(lawn, 50); await feeCard(pest, 75);
    await cancelBoth();
    const { transitionJobStatus } = require('../services/job-status');
    for (const job of [lawn, pest]) await transitionJobStatus({ jobId: job.id, fromStatus: 'cancelled', toStatus: 'confirmed', transitionedBy: mockStaff.id });
    expect(await trx('scheduled_services').where({ customer_id: customerId }).whereNotNull('cancel_fee_visit_id')).toEqual([]);
    expect((await cancelBoth()).status).toBe(200);
    expect(charged()).toEqual([75]);
  });

  test('the text did not go out: the sweep sends the one text about both, once', async () => {
    mockDelivery = () => ({ sent: false, retryable: true, code: 'PROVIDER_ERROR' });
    expect((await cancelBoth()).body).toMatchObject({ success: true, notificationSent: false });
    mockTexts.length = 0;
    mockDelivery = () => ({ sent: true, providerMessageId: `SM${randomUUID()}` });
    const old = new Date(Date.now() - 20 * 60000);
    await trx('appointment_reminders').where({ customer_id: customerId }).whereIn('cancellation_notice_state', ['pending', 'pending_notify']).update({ cancellation_notice_at: old });
    const reminders = require('../services/appointment-reminders');
    await reminders.sweepStaleCancellationClaims(); await reminders.sweepStaleCancellationClaims();
    expect(mockTexts.map((text) => text.body)).toEqual([expect.stringContaining('your Lawn Care and Pest Control with Waves')]);
  });

  test('a third job without a reminder of its own is named by the sweep too', async () => {
    const mosquito = await visit('Mosquito Control', '08:00', { technician_id: lawn.technician_id });
    await trx('appointment_reminders').where({ scheduled_service_id: mosquito.id }).del();
    mockDelivery = () => ({ sent: false, retryable: true, code: 'PROVIDER_ERROR' });
    expect((await cancelBoth()).body).toMatchObject({ success: true, cancelledCount: 3 });
    mockTexts.length = 0;
    mockDelivery = () => ({ sent: true, providerMessageId: `SM${randomUUID()}` });
    await trx('appointment_reminders').where({ customer_id: customerId }).update({ cancellation_notice_at: new Date(Date.now() - 20 * 60000) });
    await require('../services/appointment-reminders').sweepStaleCancellationClaims();
    expect(mockTexts.map((text) => ['Lawn Care', 'Pest Control', 'Mosquito Control'].every((name) => text.body.includes(name)))).toEqual([true]);
  });

  test('jobs cancelled apart: an old request for both is refused, and neither is named in the other\'s text', async () => {
    const { stamp } = await offer();
    await sendBoth(lawn, stamp);
    // As if the second one had been its own cancel, a minute later.
    await trx('job_status_history').where({ job_id: pest.id, to_status: 'cancelled' }).update({ transitioned_at: new Date(Date.now() + 60000) });
    expect((await sendBoth(lawn, stamp)).status).toBe(409);
    await trx('appointment_reminders').where({ scheduled_service_id: pest.id }).del();
    expect(await require('../services/linked-visits-cancel').cancelledWith([lawn.id])).toEqual([lawn.id]);
  });

  test('a waiver that names no job is refused, never dropped', async () => {
    await feeCard(lawn, 50);
    expect((await cancelBoth({ waiveCardHoldFee: true })).status).toBe(409);
    expect([await statuses(lawn, pest), charged()]).toEqual([['confirmed', 'confirmed'], []]);
  });

  test('sent again with another answer about the fee: refused, and the first answer stands', async () => {
    await feeCard(lawn, 50);
    const { stamp } = await offer();
    await sendBoth(lawn, stamp);
    expect((await sendBoth(lawn, stamp, { waiveFeeFor: [lawn.id] })).status).toBe(409);
    expect(charged()).toEqual([50]);
  });

  test('contacts change before the sweep sends: each job gets its own text, neither named in the other', async () => {
    mockDelivery = () => ({ sent: false, retryable: true, code: 'PROVIDER_ERROR' });
    await cancelBoth();
    mockTexts.length = 0;
    mockDelivery = () => ({ sent: true, providerMessageId: `SM${randomUUID()}` });
    await trx('appointment_reminders').where({ customer_id: customerId }).update({ cancellation_notice_at: new Date(Date.now() - 20 * 60000) });
    const reminders = require('../services/appointment-reminders');
    const changed = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (id) => (id === pest.id ? 'tenant' : 'owner'));
    for (let i = 0; i < 3; i += 1) await reminders.sweepStaleCancellationClaims();
    changed.mockRestore();
    expect(mockTexts.map((text) => ['Lawn Care', 'Pest Control'].filter((name) => text.body.toLowerCase().includes(name.toLowerCase()))).sort()).toEqual([['Lawn Care'], ['Pest Control']]);
  });

  test('shown as free: still free when a fee starts to apply before the fee step runs', async () => {
    await feeCard(lawn, 50, { cancel_window_hours: 1 }); await feeCard(pest, 75, { cancel_window_hours: 1 });
    await cancelBoth();
    await trx('appointment_card_requests').where({ customer_id: customerId }).update({ cancel_window_hours: 72, fee_status: null });
    await rerun([lawn.id]); await rerun([pest.id]);
    expect(charged()).toEqual([]);
  });

  test('put back while its invoices close: no card fee', async () => {
    await feeCard(lawn, 50);
    const invoices = require('../services/invoice');
    const { transitionJobStatus } = require('../services/job-status');
    const closing = jest.spyOn(invoices, 'voidOpenInvoicesForCancelledService').mockImplementation(async (id) => {
      if (id === lawn.id) await transitionJobStatus({ jobId: lawn.id, fromStatus: 'cancelled', toStatus: 'confirmed', transitionedBy: mockStaff.id });
      return [];
    });
    await cancelBoth();
    closing.mockRestore();
    expect([await statuses(lawn, pest), charged()]).toEqual([['confirmed', 'cancelled'], []]);
  });

  test('a visit busy when its follow-up runs is tried again, never without the put-back check', async () => {
    const followThrough = require('../services/visit-cancellation-followthrough');
    const run = jest.spyOn(followThrough, 'runVisitCancellationFollowThrough').mockImplementation(async ({ cancelFence }) => { cancelFence.hits.push('visit_busy'); });
    await cancelBoth();
    const fences = run.mock.calls.map(([step]) => step.cancelFence?.restorations);
    run.mockRestore();
    expect(fences).toEqual([0, 0, 0, 0]);
  });

  test('jobs that text different people each keep their own text', async () => {
    const reminders = require('../services/appointment-reminders');
    const own = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (id) => (id === pest.id ? 'tenant' : 'owner'));
    await cancelBoth();
    own.mockRestore();
    expect(mockTexts.map((text) => text.body.match(/your (.+) with Waves/)[1]).sort()).toEqual(['Lawn Care', 'Pest Control']);
  });

  test.each([
    ['moved', { window_start: '09:30' }], ['given to someone else', { technician_id: null }], ['started', { status: 'on_site' }], ['on the way, by its tracker', { track_state: 'en_route' }], ['done', { status: 'completed' }],
  ])('the other job was %s since the window opened: nothing is cancelled, texted or charged', async (_what, change) => {
    await feeCard(lawn, 50);
    const { stamp } = await offer();
    await trx('scheduled_services').where({ id: pest.id }).update(change);
    expect(await sendBoth(lawn, stamp)).toMatchObject({ status: 409, body: { code: 'jobs_changed' } });
    expect((await statuses(lawn))[0]).toBe('confirmed');
    expect([mockTexts, charged()]).toEqual([[], []]);
  });

  test.each(['true', 'false'])('contacts change while the jobs are being cancelled: each still gets its own text (saved claims: %s)', async (hook) => {
    process.env.GATE_CANCEL_NOTICE_HOOK = hook;
    const reminders = require('../services/appointment-reminders');
    const { stamp } = await offer();
    let reads = 0;
    const own = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async (id) => { reads += 1; return reads > 2 && id === pest.id ? 'tenant' : 'owner'; });
    // As the real sender records an accepted text: a shared claim would count the first one as both.
    mockDelivery = async () => {
      const providerMessageId = `SM${randomUUID()}`;
      await trx('messaging_audit_log').insert({ appointment_id: /lawn care/i.test(mockTexts.at(-1).body) ? lawn.id : pest.id, to_hash: 'x', to_last4: '0000', audience: 'customer', purpose: 'appointment_cancellation', channel: 'sms', body_hash: 'x', provider_message_id: providerMessageId, sent_at: new Date() });
      return { sent: true, providerMessageId };
    };
    await sendBoth(lawn, stamp);
    own.mockRestore();
    expect(mockTexts).toHaveLength(2);
    expect(mockTexts.some((text) => /lawn care/i.test(text.body) && /pest control/i.test(text.body))).toBe(false);
  });

  test('the contacts cannot be read after the cancel: the fee is still settled and the window says the text failed', async () => {
    await feeCard(lawn, 50);
    const reminders = require('../services/appointment-reminders');
    const { stamp } = await offer();
    let reads = 0;
    const broken = jest.spyOn(reminders, 'cancellationRecipientKey').mockImplementation(async () => { reads += 1; if (reads > 2) throw new Error('synthetic'); return 'owner'; });
    expect(await sendBoth(lawn, stamp)).toMatchObject({ status: 200, body: { success: true, notificationSent: false } });
    broken.mockRestore();
    expect(charged()).toEqual([50]);
  });

  test('one job cannot be cancelled: neither is', async () => {
    const jobStatus = require('../services/job-status');
    const move = jobStatus.transitionJobStatus;
    const { stamp } = await offer();
    const fails = jest.spyOn(jobStatus, 'transitionJobStatus').mockImplementation(async (args) => {
      if (args.jobId === [lawn.id, pest.id].sort()[1]) throw new Error('refused');
      return move(args);
    });
    expect((await sendBoth(lawn, stamp)).status).toBe(500);
    fails.mockRestore();
    expect([await statuses(lawn, pest), mockTexts]).toEqual([['confirmed', 'confirmed'], []]);
  });

  test('no "both": the switch is off, the job is unlinked or under way, or a technician does not have both', async () => {
    const { stamp } = await offer();
    const none = async () => expect([await offer(), (await sendBoth(lawn, stamp)).status, await statuses(lawn)]).toEqual([null, 409, ['confirmed']]);
    process.env.GATE_LINKED_VISITS_TOGETHER = 'false';
    await none();
    process.env.GATE_LINKED_VISITS_TOGETHER = 'true';
    await trx('linked_day_choices').insert({ scheduled_service_id: pest.id, service_date: day, unlinked: true });
    await none();
    await trx('linked_day_choices').where({ scheduled_service_id: pest.id }).del();
    // Linked by hand across two technicians: the office may cancel both, the technician of one may not.
    const other = await staff('technician');
    await trx('scheduled_services').where({ id: pest.id }).update({ technician_id: other.id });
    const group = randomUUID();
    await trx('linked_day_choices').insert([lawn, pest].map((job) => ({ scheduled_service_id: job.id, service_date: day, visit_group: group })));
    const shown = (await offer()).stamp;
    mockStaff = { ...mockStaff, role: 'technician', id: lawn.technician_id };
    expect(await offer()).toBeNull();
    expect((await sendBoth(lawn, shown)).status).toBe(409);
    expect(await statuses(lawn, pest)).toEqual(['confirmed', 'confirmed']);
  });

  test('"Cancel both" from each job at the same moment, on separate connections: one goes through, the other is told', async () => {
    const held = trx;
    trx = database; require('../models/db').connection = database;
    customerId = randomUUID();
    const people = [];
    try {
      await trx('customers').insert({ id: customerId, first_name: 'Dana', last_name: 'Synthetic', email: `${customerId}@example.invalid`, phone: '+19415550125', city: 'Bradenton', zip: '34205' });
      [{ id: homeId }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: '14 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: true }).returning('id');
      mockStaff = await staff('admin'); people.push(mockStaff.id);
      const one = await visit('Lawn Care', '08:00'); people.push(one.technician_id);
      const two = await visit('Pest Control', '09:00', { technician_id: one.technician_id });
      const { stamp } = await offer(one);
      const both = await Promise.all([one, two].map((job) => sendBoth(job, stamp)));
      // The later one is told the list changed, or finds its own request already done.
    const [first, second] = both.map((answer) => answer.status).sort();
    expect(first).toBe(200);
    expect([200, 409]).toContain(second);
      expect([await statuses(one, two), mockTexts.length]).toEqual([['cancelled', 'cancelled'], 1]);
      await new Promise((resolve) => { setTimeout(resolve, 500); });
    } finally {
      trx = held; require('../models/db').connection = held;
      const jobs = database('scheduled_services').where({ customer_id: customerId }).select('id');
      await database('job_status_history').whereIn('job_id', jobs).del();
      for (const table of ['activity_log', 'appointment_reminders', 'scheduled_services', 'customer_properties']) await database(table).where({ customer_id: customerId }).del();
      await database('customers').where({ id: customerId }).del();
      await database('technicians').whereIn('id', people).del();
    }
  });

  test('a technician with both jobs cancels both, and the office gets one bell that says so', async () => {
    mockStaff = { ...mockStaff, role: 'technician', id: lawn.technician_id };
    const { stamp } = await offer();
    // Sent twice, as after a lost answer.
    for (let i = 0; i < 2; i += 1) expect((await sendBoth(lawn, stamp, { waiveCardHoldFee: true, waiveFeeFor: [lawn.id] })).status).toBe(200);
    expect(await statuses(lawn, pest)).toEqual(['cancelled', 'cancelled']);
    expect(mockBell.mock.calls.map(([, alert]) => alert.why)).toEqual([expect.stringMatching(/canceled 2 linked visits/)]);
  });

  test('a plan: "both" takes this visit only, never the plan', async () => {
    await trx('scheduled_services').where({ id: pest.id }).update({ is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true });
    expect((await cancelBoth()).status).toBe(200);
    expect((await trx('scheduled_services').where({ id: pest.id }).first()).recurring_ongoing).toBe(true);
  });
});
