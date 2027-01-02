// One text for linked jobs the rain mover moved (services/rain-out-together.js, owner 2026-12-30: one text naming both). The real
// mover, link rule, wording and held-text check against migrated PostgreSQL. Synthetic records, rolled back after every test.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockSend = jest.fn();
jest.mock('../services/messaging/send-customer-message', () => ({ ...jest.requireActual('../services/messaging/send-customer-message'), sendCustomerMessage: (...args) => mockSend(...args) }));
jest.mock('../services/weather-forecast', () => ({ ...jest.requireActual('../services/weather-forecast'), getDailyRainOutlook: async () => null, getHourlyRainOutlook: async () => null }));

const { randomUUID } = require('node:crypto');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(60000);

postgres('linked jobs moved for rain get one text', () => {
  const day = etDateString(addETDays(new Date(), 1));
  const next = etDateString(addETDays(new Date(), 2));
  const GATES = { GATE_LINKED_VISITS_TOGETHER: 'true', GATE_LINKED_JOBS_ONE_INVOICE: 'true', GATE_RAINOUT_MOVE_BANNER: 'true', GATE_MULTI_TECH_CONFIRM: 'true' };
  const prior = Object.fromEntries(Object.keys(GATES).map((name) => [name, process.env[name]]));
  let database; let trx; let tech; let home; let pest; let lawn;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    mockSend.mockReset().mockResolvedValue({ sent: true, providerMessageId: 'SMsynthetic', auditLogId: 1 });
    trx = await database.transaction();
    require('../models/db').connection = trx;
    tech = randomUUID();
    await trx('technicians').insert({ id: tech, name: 'Synthetic Staff', email: `${tech}@example.invalid`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true });
    const id = randomUUID();
    await trx('customers').insert({ id, first_name: 'Dana', last_name: 'Synthetic', email: `${id}@example.invalid`, phone: '+19415550124', city: 'Bradenton', zip: '34205' });
    const [{ id: property }] = await trx('customer_properties').insert({ customer_id: id, address_line1: '12 Test Palm Ave', city: 'Bradenton', state: 'FL', zip: '34208', active: true, is_primary: true }).returning('id');
    home = { customer_id: id, property_id: property };
    pest = await visit('Pest Control', '08:00');
    lawn = await visit('Lawn Care', '09:00');
  });
  afterEach(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 200); }); // work the mover leaves running
    await trx.rollback();
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  afterAll(() => database.destroy());

  async function visit(service, start) {
    const end = `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`;
    return (await trx('scheduled_services').insert({
      ...home, technician_id: tech, scheduled_date: day, window_start: start, window_end: end, service_type: service, status: 'confirmed', estimated_duration_minutes: 60,
    }).returning('id'))[0].id;
  }
  const batch = () => require('../services/rain-out-batch');
  const at = (time) => parseETDateTime(`${day}T${time}`);
  const commit = (time) => batch().commitBatchRainOut({
    date: day, block: 'morning', batchKey: 'rain-synthetic', now: at(time),
    moves: [[pest, '13:00', '14:00'], [lawn, '14:00', '15:00']].map(([serviceId, start, end]) => ({ serviceId, target: { date: next, window: { start, end }, technicianId: tech, sourceTechnicianId: tech } })),
  });
  const held = async () => (await trx('sms_log').where({ customer_id: home.customer_id, status: 'scheduled' }).orderBy('scheduled_for')).map((row) => ({ ...row, meta: row.metadata }));
  const release = ({ id, meta }) => batch().replayDeferredBatchSms({ ...meta, scheduled_sms_log_id: id }, { now: at('10:00'), sendFn: mockSend });
  const told = ({ meta }) => require('../services/rain-out-together').toldByFirst(meta, trx);

  test('sent now: one text with both names and the first arrival', async () => {
    const result = await commit('10:00');
    expect(result).toMatchObject({ movedCount: 2, sentSmsCount: 1 });
    expect(mockSend).toHaveBeenCalledTimes(1);
    const [{ body, metadata }] = mockSend.mock.calls[0];
    expect(body).toMatch(/Pest Control and Lawn Care/);
    expect(body).toMatch(/first arrival 1:00 PM/);
    expect(metadata.linked_scheduled_service_ids).toEqual([pest, lawn]);
    expect(metadata.digest_members).toEqual(PROMISED());
  });

  // The first was told an hour, the later one only the day.
  const PROMISED = () => [
    { scheduled_service_id: pest, rendered_slot_ms: parseETDateTime(`${next}T13:00`).getTime() },
    expect.objectContaining({ scheduled_service_id: lawn, rendered_slot_ms: null, promise_level: 'day', promised_date: next }),
  ];

  test('held: at 7:30 the first names both, and the other stays unsent', async () => {
    await commit('06:15');
    expect(mockSend).not.toHaveBeenCalled();
    const [first, other] = await held();
    expect(await told(first)).toBeNull();
    // It asks again after the first one's own time, so the wait costs it no try.
    expect((await told(other)).retryAt.getTime()).toBe(Math.max(Date.now(), first.scheduled_for.getTime()) + 2 * 60 * 1000);
    const close = jest.spyOn(require('../services/appointment-reminders'), 'markRescheduleNoticeSent').mockResolvedValue();
    await release(first);
    expect(mockSend.mock.calls[0][0].body).toMatch(/Pest Control and Lawn Care/);
    expect(mockSend.mock.calls[0][0].metadata.digest_members).toEqual(JSON.parse(JSON.stringify(first.meta.told_promises.digest_members)));
    expect(first.meta.told_promises.digest_members).toEqual(PROMISED());
    expect(close.mock.calls).toEqual([[[lawn], { expectSchedule: { date: next, windowStart: '14:00' } }]]);
    close.mockRestore();
    await trx('sms_log').where({ id: first.id }).update({ status: 'sent' });
    expect(await told(other)).toEqual({ eligible: false, reason: 'told-with-linked-job' });
    // Something changes in the two minutes after: the customer was still told.
    await trx('scheduled_services').where({ id: pest }).update({ status: 'cancelled' });
    expect(await told(other)).toEqual({ eligible: false, reason: 'told-with-linked-job' });
  });

  test('held, and the second was cancelled before 7:30: the first names only itself', async () => {
    await commit('06:15');
    await trx('scheduled_services').where({ id: lawn }).update({ status: 'cancelled' });
    const close = jest.spyOn(require('../services/appointment-reminders'), 'markRescheduleNoticeSent').mockResolvedValue();
    const [first] = await held();
    await release(first);
    await trx('sms_log').where({ id: first.id }).update({ status: 'sent' });
    expect(await told({ meta: { ...first.meta, told_with_key: first.meta.notificationEventKey, scheduled_service_id: lawn } })).toBeNull();
    expect(close).not.toHaveBeenCalled();
    close.mockRestore();
    expect(mockSend.mock.calls[0][0].body).toMatch(/Pest Control/);
    expect(mockSend.mock.calls[0][0].body).not.toMatch(/Lawn Care/);
  });

  test('held, and the customer was told the second one\'s hour before 7:30: the first names only itself', async () => {
    await commit('06:15');
    await trx('messaging_audit_log').insert({
      to_hash: 'synthetic', body_hash: 'synthetic', to_last4: '0124', customer_id: home.customer_id, appointment_id: lawn, channel: 'sms', audience: 'customer', purpose: 'appointment_confirmation', provider_message_id: `SM${'b'.repeat(32)}`,
      sent_at: new Date(Date.now() + 1), metadata: JSON.stringify({ rendered_slot_ms: parseETDateTime(`${next}T14:00`).getTime(), scheduled_service_id: lawn }),
    });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    const [first] = await held();
    await release(first);
    expect(mockSend.mock.calls[0][0].body).toMatch(/Pest Control/);
    expect(mockSend.mock.calls[0][0].body).not.toMatch(/Lawn Care/);
    expect(mockSend.mock.calls[0][0].metadata.digest_members).toBeUndefined();
  });

  test.each([
    ['was moved again', async () => {
      await trx('scheduled_services').where({ id: pest }).update({ window_start: '16:00', window_end: '17:00' });
      await trx('sms_log').where({ status: 'scheduled' }).whereRaw("metadata->>'scheduled_service_id' = ?", [pest]).update({ status: 'cancelled' }); // what the sender does with it
    }],
    ['could not be texted', async () => trx('sms_log').where({ status: 'scheduled' }).whereRaw("metadata->>'scheduled_service_id' = ?", [pest]).update({ status: 'failed' })],
  ])('held, and the first %s: the other sends its own', async (_name, change) => {
    await commit('06:15');
    const [, other] = await held();
    await change();
    expect(await told(other)).toBeNull();
    await release(other);
    expect(mockSend.mock.calls[0][0].body).toMatch(/Lawn Care/);
    expect(mockSend.mock.calls[0][0].body).not.toMatch(/Pest Control/);
  });

  describe('the run died with the first one queued and the other not', () => {
    beforeEach(async () => {
      await commit('06:15');
      const [first, other] = await held();
      await trx('sms_log').where({ id: other.id }).delete();
      await trx('system_settings').where({ key: batch().stopClaimKey('rain-synthetic', lawn) }).update({ value: JSON.stringify({
        state: 'moved', mode: 'moved', newDate: next, newWindow: { start: '14:00', end: '15:00' }, sourceDate: day, reasonCode: 'weather_rain', notifyCustomer: true, noticeKey: 'synthetic',
        shared: { told_members: first.meta.told_members, told_with_key: first.meta.notificationEventKey },
        target: { date: next, window: { start: '14:00', end: '15:00' } }, batchKey: 'rain-synthetic', serviceId: lawn, leaseToken: 'dead', leaseExpiresAt: at('06:15').toISOString(),
      }) });
    });

    test('a retry before 7:30 queues the other behind it again', async () => {
      await commit('06:45');
      const [first, other] = await held();
      expect(other.meta).toMatchObject({ scheduled_service_id: lawn, told_with_key: first.meta.notificationEventKey });
      expect(await told(other)).toMatchObject({ eligible: false, retryable: true });
    });

    test('a retry in the day sends nothing while the first one waits, nor once it went out', async () => {
      await commit('10:00');
      expect(mockSend).not.toHaveBeenCalled();
      await release((await held())[0]);
      await trx('sms_log').where({ customer_id: home.customer_id }).update({ status: 'sent' });
      mockSend.mockClear();
      await commit('10:30');
      expect(mockSend).not.toHaveBeenCalled();
      expect(await held()).toEqual([]);
    });
  });

  test('another run took the second one over: this one tells about the first alone', async () => {
    const linked = require('../services/linked-visits-cancel');
    const real = linked.openLinkedJobs;
    const taken = jest.spyOn(linked, 'openLinkedJobs').mockImplementationOnce(async (...args) => {
      await trx('system_settings').where({ key: batch().stopClaimKey('rain-synthetic', lawn) }).update({ value: JSON.stringify({ state: 'moved', leaseToken: 'other' }) });
      return real(...args);
    });
    const result = await commit('10:00');
    taken.mockRestore();
    expect(mockSend.mock.calls.map(([{ body }]) => /Lawn Care/.test(body))).toEqual([false]);
    expect(result.results.find(({ id }) => id === lawn)).toMatchObject({ smsSent: false, leaseLost: true });
  });

  test('another run took one over and they would be texted apart: it gets no text here', async () => {
    await trx('linked_day_choices').insert({ scheduled_service_id: lawn, service_date: next, linked: false, unlinked: true });
    const rebooker = require('../services/rebooker');
    const real = rebooker.reschedule;
    let moves = 0;
    const mover = jest.spyOn(rebooker, 'reschedule').mockImplementation(async (...args) => {
      moves += 1;
      if (moves === 2) await trx('system_settings').where({ key: batch().stopClaimKey('rain-synthetic', pest) }).update({ value: JSON.stringify({ state: 'moved', leaseToken: 'other' }) });
      return real.apply(rebooker, args);
    });
    const result = await commit('10:00');
    mover.mockRestore();
    expect(mockSend.mock.calls.map(([{ body }]) => /Pest Control/.test(body))).toEqual([false]);
    expect(result.results.find(({ id }) => id === pest)).toMatchObject({ smsSent: false, leaseLost: true });
  });

  test('a run keeps on the second one\'s claim what a retry needs', async () => {
    const seen = [];
    const real = batch().stopClaimKey('rain-synthetic', lawn);
    mockSend.mockImplementation(async () => { seen.push(JSON.parse((await trx('system_settings').where({ key: real }).first()).value)); return { sent: true, providerMessageId: 'SMsynthetic' }; });
    await commit('10:00');
    expect(seen[0].shared.told_members.map(({ id }) => id)).toEqual([pest, lawn]);
    expect(seen[0].shared.told_with_key).toBe(batch().batchNotificationEventKey('rain-synthetic', pest, false));
  });

  test('the run died after the one text and before it was noted: a retry sends nothing', async () => {
    let key;
    mockSend.mockImplementation(async ({ body, metadata }) => {
      key = metadata.notificationEventKey;
      await trx('sms_log').insert({ customer_id: home.customer_id, direction: 'outbound', from_phone: '+19415550100', to_phone: '+19415550124', message_body: body, status: 'sent', metadata: JSON.stringify(metadata) });
      return { sent: true, providerMessageId: 'SMsynthetic' };
    });
    await commit('10:00');
    // Put both claims back to how they were while the text was leaving.
    for (const [id, start, end] of [[pest, '13:00', '14:00'], [lawn, '14:00', '15:00']]) {
      await trx('system_settings').where({ key: batch().stopClaimKey('rain-synthetic', id) }).update({ value: JSON.stringify({
        state: 'moved', mode: 'moved', newDate: next, newWindow: { start, end }, sourceDate: day, reasonCode: 'weather_rain', notifyCustomer: true, noticeKey: key,
        target: { date: next, window: { start, end } }, batchKey: 'rain-synthetic', serviceId: id, leaseToken: 'dead', leaseExpiresAt: at('10:00').toISOString(),
      }) });
    }
    mockSend.mockClear();
    const retry = await commit('10:30');
    expect(retry.results.map((r) => [r.id, r.recovered])).toEqual([[pest, true], [lawn, true]]);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
