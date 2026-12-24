/**
 * IB mark_en_route through the Schedule page's real handler and tracker on a real Postgres; only the call that sends the
 * customer's message is faked. Self-skips without DATABASE_URL. Synthetic customers only; nothing is sent.
 */
const { randomUUID } = require('crypto');
const postgres = process.env.DATABASE_URL ? describe : describe.skip;
jest.setTimeout(60000);

postgres('mark_en_route on real Postgres', () => {
  const OFFICE = { isAdmin: true, fullAccess: false, technicianId: null };
  let db; let tool; let twilio; let send; let today; const saved = {}; const made = []; const techs = [];
  beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of ['GATE_IB_PLATFORM', 'GATE_IB_EN_ROUTE']) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    db = require('../models/db');
    twilio = require('../services/twilio');
    today = require('../utils/datetime-et').etDateString();
    tool = require('../services/intelligence-bar/en-route-tools').executeEnRouteTool;
  });
  beforeEach(() => { send = jest.spyOn(twilio, 'sendTechEnRoute').mockResolvedValue({ success: true }); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await db('scheduled_services').whereIn('customer_id', made).del().catch(() => {});
    await db('technicians').whereIn('id', techs).del().catch(() => {});
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });

  async function seed({ prefs = { tech_en_route: true, sms_enabled: true }, visit = {} } = {}) {
    const f = { customerId: randomUUID(), id: randomUUID() };
    made.push(f.customerId);
    await db('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Enroute', phone: '+12025550196', email: `${f.customerId}@example.invalid` });
    await db('notification_prefs').insert({ customer_id: f.customerId, ...prefs }).onConflict('customer_id').merge();
    await db('scheduled_services').insert({ id: f.id, customer_id: f.customerId, scheduled_date: today, window_start: '09:00', window_end: '10:00', service_type: 'Pest Control', status: 'confirmed', ...visit });
    return f;
  }
  const run = (f, card) => tool('mark_en_route', { appointment_id: f.id, ...(card ? { confirmed: true, _verified_en_route_version: card._version } : {}) }, OFFICE);
  const read = (f) => db('scheduled_services').where({ id: f.id }).first('status', 'track_state', 'en_route_at', 'track_sms_sent_at');

  test('the card changes and sends nothing; Confirm marks the visit and tells the customer once', async () => {
    const f = await seed();
    const card = await run(f);
    expect(card).toMatchObject({ preview: true, message: 'on' });
    expect(await read(f)).toMatchObject({ status: 'confirmed', track_state: 'scheduled' });
    expect(send).not.toHaveBeenCalled();
    expect(await run(f, card)).toMatchObject({ success: true, message_sent: true });
    expect(await read(f)).toMatchObject({ status: 'en_route', track_state: 'en_route', en_route_at: expect.any(Date), track_sms_sent_at: expect.any(Date) });
    expect(await run(f, card)).toMatchObject({ code: 'already_started' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe(f.customerId);
  });

  test('two Confirms of one card at once tell the customer once', async () => {
    const f = await seed();
    const card = await run(f);
    await Promise.all([run(f, card), run(f, card)]);
    expect((await read(f)).status).toBe('en_route');
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('a message that fails leaves the visit marked and says the customer was not reached', async () => {
    const f = await seed();
    const card = await run(f);
    send.mockResolvedValue({ success: false });
    expect(await run(f, card)).toMatchObject({ success: true, message_sent: false, warning: expect.stringMatching(/not confirmed as sent/) });
    expect((await read(f)).status).toBe('en_route');
  });

  test('a grouped stop: a message the settings stop is not reported as sent, and a mate waiting for approval stays', async () => {
    const f = await seed();
    const visitId = randomUUID();
    await db('service_visits').insert({ id: visitId, customer_id: f.customerId, scheduled_date: today, status: 'open', created_by: 'dispatch', stop_base_key: `ibtest:${visitId}` });
    const common = { customer_id: f.customerId, scheduled_date: today, window_start: '09:00', window_end: '10:00', visit_id: visitId };
    const [mate, waiting] = [randomUUID(), randomUUID()];
    await db('scheduled_services').insert([
      { ...common, id: mate, service_type: 'Lawn Care', status: 'confirmed' },
      { ...common, id: waiting, service_type: 'Mosquito', status: 'pending', customer_confirmed: false, source_action: require('../services/call-booking-source-actions').VOICE_AGENT_BOOKING_SOURCE_ACTION },
    ]);
    await db('scheduled_services').where({ id: f.id }).update({ visit_id: visitId });
    send.mockResolvedValue(undefined); // the sender's answer when settings stop it
    const card = await run(f);
    expect(card).toMatchObject({ also_at_this_stop: ['Lawn Care'], stays_behind: ['Mosquito'] });
    expect(await run(f, card)).toMatchObject({ success: true, message_sent: false, warning: expect.stringMatching(/was not told/) });
    expect((await read(f)).track_sms_sent_at).toBeTruthy();
    expect((await read({ id: mate })).status).toBe('en_route');
    expect((await read({ id: waiting })).status).toBe('pending');
  });

  const twoTechs = async () => {
    const pair = [randomUUID(), randomUUID()];
    techs.push(...pair);
    await db('technicians').insert(pair.map((id, i) => ({ id, name: `Fixture Tech ${i}` })));
    return pair;
  };
  const waitUntilBlocked = async () => {
    for (let i = 0; i < 200; i += 1) {
      const { rows } = await db.raw("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows.length) return;
      await new Promise((done) => { setTimeout(done, 25); });
    }
    throw new Error('Confirm never reached the row lock');
  };

  test('a reassignment that lands between the last check and the status write is refused, and nothing is sent', async () => {
    const [first, second] = await twoTechs();
    const f = await seed({ visit: { technician_id: first } });
    const card = await run(f);
    const dispatch = await db.transaction();
    await dispatch('scheduled_services').where({ id: f.id }).update({ technician_id: second });
    const confirming = run(f, card);
    await waitUntilBlocked();
    await dispatch.commit();
    expect(await confirming).toMatchObject({ failed: true, code: 'not_marked' });
    expect(await read(f)).toMatchObject({ status: 'confirmed', track_state: 'scheduled' });
    expect(send).not.toHaveBeenCalled();
  });

  test('a reassignment that lands after the status write never names the other technician to the customer', async () => {
    const [first, second] = await twoTechs();
    const f = await seed({ visit: { technician_id: first } });
    const card = await run(f);
    const tracker = require('../services/track-transitions');
    const real = tracker.markEnRoute;
    jest.spyOn(tracker, 'markEnRoute').mockImplementationOnce(async (...args) => {
      await db('scheduled_services').where({ id: f.id }).update({ technician_id: second });
      return real(...args);
    });
    expect(await run(f, card)).toMatchObject({ success: true, message_sent: false, warning: expect.stringMatching(/customer was not told/) });
    expect(send).not.toHaveBeenCalled();
  });

  test('a customer with these messages turned off is shown so on the card', async () => {
    expect(await run(await seed({ prefs: { tech_en_route: false } }))).toMatchObject({ preview: true, message: 'off' });
  });

  test('a visit cancelled after the card is left alone and nothing is sent', async () => {
    const f = await seed();
    const card = await run(f);
    await db('scheduled_services').where({ id: f.id }).update({ status: 'cancelled' });
    expect(await run(f, card)).toMatchObject({ code: 'already_started', preview_changed: true });
    expect((await read(f)).status).toBe('cancelled');
    expect(send).not.toHaveBeenCalled();
  });
});
