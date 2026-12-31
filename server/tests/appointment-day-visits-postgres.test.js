/**
 * The appointment page's list of a customer's day (GATE_DAY_REMINDER_FIRST_STOP) against a real migrated schema: who may
 * see it, for which link, and what it says. Synthetic customers only. Runs when DATABASE_URL is set (CI's "DB-gated
 * suites" step, or a private local clone named waves_qa_<32 hex>). It inserts its own rows and deletes exactly those.
 */
jest.mock('../models/db', () => new Proxy((...args) => mockPg(...args), {
  get: (_, key) => (typeof mockPg[key] === 'function' ? mockPg[key].bind(mockPg) : mockPg[key]),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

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
  if (!local || !own) throw new Error('Appointment-day Postgres tests require a private waves_qa_ clone or CI\'s waves_test.');
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(60000);

const ENV = { GATE_DAY_REMINDER_FIRST_STOP: 'true', GATE_APPOINTMENT_PAGE: 'true', GATE_DAY_ONLY_PROMISE: 'false', JWT_SECRET: 'appointment-day-test-secret-0123456789abcdef' };
const dayPlus = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const TOMORROW = dayPlus(1);

postgres('the appointment page lists a customer\'s day', () => {
  let dayVisitsField;
  let buildAppointmentLink;
  const made = { customers: [], visits: [], payers: [], techs: [] };
  const savedEnv = {};

  beforeAll(() => {
    Object.keys(ENV).forEach((k) => { savedEnv[k] = process.env[k]; });
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 4 } });
    dayVisitsField = require('../routes/appointment-public')._test.dayVisitsField;
    ({ buildAppointmentLink } = require('../services/appointment-link'));
  });
  beforeEach(() => Object.assign(process.env, ENV));
  afterAll(async () => {
    Object.keys(savedEnv).forEach((k) => { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; });
    if (!mockPg) return;
    await mockPg('short_codes').whereIn('customer_id', made.customers).del();
    await mockPg('appointment_reminders').whereIn('customer_id', made.customers).del();
    await mockPg('notification_prefs').whereIn('customer_id', made.customers).del();
    await mockPg('scheduled_services').whereIn('id', made.visits).del();
    await mockPg('service_visits').whereIn('customer_id', made.customers).del();
    await mockPg('customer_properties').whereIn('customer_id', made.customers).del();
    await mockPg('customers').whereIn('id', made.customers).del();
    await mockPg('payers').whereIn('id', made.payers).del();
    await mockPg('technicians').whereIn('id', made.techs).del();
    await mockPg.destroy();
  });

  async function makeCustomer(homes = 2) {
    const id = randomUUID();
    await mockPg('customers').insert({
      id, first_name: 'Jordan', last_name: 'Synthetic', email: `${id}@example.invalid`, active: true, property_type: 'residential',
      phone: testPhone(), address_line1: '1 Example Court', city: 'Parrish', state: 'FL', zip: '34219',
      pipeline_stage: 'active_customer', autopay_enabled: false, line_type: 'mobile',
    });
    made.customers.push(id);
    const props = Array.from({ length: homes }, () => randomUUID());
    await mockPg('customer_properties').insert(props.map((p, i) => ({
      id: p, customer_id: id, is_primary: i === 0, active: true, address_line1: `${i + 1} Example Court`, city: 'Parrish', state: 'FL', zip: '34219', source: 'manual',
    })));
    return { id, props };
  }
  async function visit(c, home, start, more = {}) {
    const [row] = await mockPg('scheduled_services').insert({
      customer_id: c.id, property_id: c.props[home], service_type: 'Quarterly Pest Control', scheduled_date: TOMORROW, window_start: start,
      window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, status: 'confirmed', track_state: 'scheduled',
      estimated_duration_minutes: 60, reschedule_token: randomUUID().replace(/-/g, '').repeat(2), ...more,
    }).returning('*');
    made.visits.push(row.id);
    return row;
  }
  // The key a link really carries: read back from the short code the link was stored under.
  async function keyOf(row, day = TOMORROW) {
    const { url } = await buildAppointmentLink(row.id, day ? { day } : {});
    const { target_url: target } = await mockPg('short_codes').where({ code: url.split('/l/')[1] }).first('target_url');
    return new URL(target).searchParams.get('day') || undefined;
  }
  const list = async (row, key) => (await dayVisitsField(row, key)).dayVisits;

  test('the day\'s own link lists every visit in order: street, service, window, state and nothing else', async () => {
    const c = await makeCustomer(3);
    await visit(c, 0, '09:00', { track_state: 'on_property' });
    await visit(c, 2, '14:00', { status: 'en_route' });
    const a = await visit(c, 1, '08:00', { status: 'completed', track_state: 'complete' });
    await visit(c, 2, '15:00', { status: 'cancelled' });
    expect(await list(a, await keyOf(a))).toEqual([
      { address: '2 Example Court', service: 'Quarterly Pest Control', arrivalWindow: '8:00 AM - 10:00 AM', dayOnly: false, state: 'complete', thisVisit: true },
      { address: '1 Example Court', service: 'Quarterly Pest Control', arrivalWindow: '9:00 AM - 11:00 AM', dayOnly: false, state: 'on_property', thisVisit: false },
      { address: '3 Example Court', service: 'Quarterly Pest Control', arrivalWindow: '2:00 PM - 4:00 PM', dayOnly: false, state: 'en_route', thisVisit: false },
    ]);
  });

  test('a day that holds only this stop\'s services lists nothing: the page names them already', async () => {
    const c = await makeCustomer();
    const stop = [await visit(c, 0, '08:00'), await visit(c, 0, '08:00', { service_type: 'Lawn Care' })];
    const key = await keyOf(stop[0]);
    expect((await dayVisitsField(stop[0], key)).dayVisits).toHaveLength(2);
    expect((await dayVisitsField(stop[0], key, stop)).dayVisits).toBeUndefined();
    // A service of the stop the day list leaves out (not told yet) never hides another visit that day.
    await mockPg('scheduled_services').where({ id: stop[1].id }).update({ status: 'pending', source_action: 'voice_agent' });
    await visit(c, 1, '14:00');
    expect((await dayVisitsField(stop[0], key, stop)).dayVisits).toHaveLength(2);
  });

  test('any other link lists nothing: the visit\'s ordinary link, a wrong key, another visit\'s key, another date\'s key', async () => {
    const c = await makeCustomer();
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    const key = await keyOf(a);
    // The ordinary link minted after the day link must not be the day link's short code.
    expect(await keyOf(a, null)).toBeUndefined();
    expect(await list(a, undefined)).toBeUndefined();
    expect(await list(a, '0'.repeat(40))).toBeUndefined();
    expect(await list(a, [key])).toBeUndefined();
    expect(await list(b, key)).toBeUndefined();
    await mockPg('scheduled_services').whereIn('id', [a.id, b.id]).update({ scheduled_date: dayPlus(4) });
    expect(await list({ ...a, scheduled_date: dayPlus(4) }, key)).toBeUndefined();
    expect(await list({ ...a, scheduled_date: dayPlus(4) }, await keyOf(a, dayPlus(4)))).toHaveLength(2);
  });

  test('a service contact or a payer on the account, the gate off, or nobody else that day: nothing', async () => {
    const c = await makeCustomer();
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    const key = await keyOf(a);
    expect(await list(a, key)).toHaveLength(2);
    process.env.GATE_DAY_REMINDER_FIRST_STOP = 'false';
    expect(await list(a, key)).toBeUndefined();
    process.env.GATE_DAY_REMINDER_FIRST_STOP = 'true';
    await mockPg('customers').where({ id: c.id }).update({ service_contact_name: 'Casey Tenant', service_contact_phone: '+19415550199' });
    expect(await list(a, key)).toBeUndefined();
    await mockPg('customers').where({ id: c.id }).update({ service_contact_name: null, service_contact_phone: null });
    const [payer] = await mockPg('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
    made.payers.push(payer.id);
    await mockPg('scheduled_services').where({ id: b.id }).update({ payer_id: payer.id });
    expect(await list(a, key)).toBeUndefined();
    await mockPg('scheduled_services').where({ id: b.id }).update({ payer_id: null, status: 'cancelled' });
    expect(await list(a, key)).toBeUndefined();
  });

  test('the first visit is cancelled: the page still lists the rest; a lawn visit later that day brings its prep card', async () => {
    const c = await makeCustomer();
    const [a] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00', { service_type: 'Lawn Care' })];
    const key = await keyOf(a);
    expect((await dayVisitsField(a, key)).lawnPrep).toMatchObject({ petsOnFile: false });
    await mockPg('scheduled_services').where({ id: a.id }).update({ status: 'cancelled' });
    expect((await list(a, key)).map((v) => [v.service, v.thisVisit])).toEqual([['Lawn Care', false]]);
  });

  test('a lawn visit at a rental never brings the home\'s prep card, stamped or not; a visit with no window says so', async () => {
    const c = await makeCustomer();
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00', { service_type: 'Lawn Care', service_address_line1: null })];
    const key = await keyOf(a);
    expect((await dayVisitsField(a, key)).lawnPrep).toBeUndefined();
    await mockPg('scheduled_services').where({ id: b.id }).update({ service_address_line1: '2 Example Court' });
    expect((await dayVisitsField(a, key)).lawnPrep).toBeUndefined();
    await mockPg('scheduled_services').where({ id: b.id }).update({ window_start: null, window_end: null });
    expect((await list(a, key)).find((v) => !v.thisVisit)).toMatchObject({ arrivalWindow: null, dayOnly: false });
  });

  test('a rental with the home\'s street and unit in another city is still a rental', async () => {
    const c = await makeCustomer();
    await mockPg('customer_properties').where({ id: c.props[1] }).update({ address_line1: '1 Example Court', city: 'Venice', zip: '34285' });
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00', { service_type: 'Lawn Care', service_address_line1: null })];
    const key = await keyOf(a);
    expect((await dayVisitsField(a, key)).lawnPrep).toBeUndefined();
    // A stamp with the street alone says no city either: its property does.
    await mockPg('scheduled_services').where({ id: b.id }).update({ service_address_line1: '1 Example Court' });
    expect((await dayVisitsField(a, key)).lawnPrep).toBeUndefined();
  });

  test('the address is where the technician goes: the visit\'s own stamp before its property', async () => {
    const c = await makeCustomer();
    const [a] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00', { service_address_line1: '77 Moved Lane', service_address_line2: 'Unit 4' })];
    expect((await list(a, await keyOf(a))).map((v) => v.address)).toEqual(['1 Example Court', '77 Moved Lane, Unit 4']);
  });

  test('a stamp with no unit takes its own property\'s unit, in the list and for the prep card', async () => {
    const c = await makeCustomer();
    await mockPg('customer_properties').where({ id: c.props[1] }).update({ address_line1: '1 Example Court', address_line2: 'Unit 2' });
    await mockPg('customers').where({ id: c.id }).update({ address_line2: 'Unit 1' });
    const [a] = [await visit(c, 0, '08:00', { service_address_line1: '1 Example Court', service_address_line2: 'Unit 1' }), await visit(c, 1, '09:00', { service_type: 'Lawn Care', service_address_line1: '1 Example Court' })];
    const field = await dayVisitsField(a, await keyOf(a));
    expect(field.dayVisits.map((v) => v.address)).toEqual(['1 Example Court, Unit 1', '1 Example Court, Unit 2']);
    expect(field).not.toHaveProperty('lawnPrep');
  });

  test('a booked visit whose old hold time was never cleared is still listed, and its payer still counts', async () => {
    const c = await makeCustomer();
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00', { reservation_expires_at: new Date(Date.now() - 86400000) })];
    const key = await keyOf(a);
    expect(await list(a, key)).toHaveLength(2);
    const [payer] = await mockPg('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
    made.payers.push(payer.id);
    await mockPg('scheduled_services').where({ id: b.id }).update({ payer_id: payer.id });
    expect(await list(a, key)).toBeUndefined();
  });

  test('a day with a grouped stop is not listed: the stop has one window and its own notices', async () => {
    const c = await makeCustomer();
    const [stop] = await mockPg('service_visits').insert({ customer_id: c.id, scheduled_date: TOMORROW, stop_base_key: `synthetic-${c.id}`, created_by: 'test' }).returning('id');
    const [a, b] = [await visit(c, 0, '09:00'), await visit(c, 1, '14:00')];
    const key = await keyOf(a);
    expect(await list(a, key)).toHaveLength(2);
    await mockPg('scheduled_services').where({ id: b.id }).update({ visit_id: stop.id });
    expect(await list(a, key)).toBeUndefined();
  });

  test('the linked visit gets a payer and is then cancelled: its link lists nobody\'s homes', async () => {
    const c = await makeCustomer();
    const [a] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
    const key = await keyOf(a);
    await mockPg('scheduled_services').where({ id: a.id }).update({ status: 'cancelled' });
    expect(await list(a, key)).toHaveLength(1);
    const [payer] = await mockPg('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
    made.payers.push(payer.id);
    await mockPg('scheduled_services').where({ id: a.id }).update({ payer_id: payer.id });
    expect(await list(a, key)).toBeUndefined();
  });

  test('GET: the linked lawn visit at a rental with no stamped address brings no prep card; at the home it does', async () => {
    const c = await makeCustomer();
    const [home, rental] = [await visit(c, 0, '09:00', { service_type: 'Lawn Care' }), await visit(c, 1, '08:00', { service_type: 'Lawn Care', service_address_line1: null })];
    const app = require('express')().use('/', require('../routes/appointment-public'));
    const server = await new Promise((done) => { const s = app.listen(0, '127.0.0.1', () => done(s)); });
    const page = (row) => fetch(`http://127.0.0.1:${server.address().port}/${row.reschedule_token}`).then((r) => r.json());
    try {
      expect(await page(home)).toMatchObject({ state: 'upcoming', lawnPrep: { petsOnFile: false } });
      const other = await page(rental);
      expect(other.state).toBe('upcoming');
      expect(other).not.toHaveProperty('lawnPrep');
      expect(other).not.toHaveProperty('dayVisits');
    } finally { await new Promise((done) => { server.close(done); }); }
  });

  test('a visit still open after its time is past, and a missed lawn visit brings no prep card', async () => {
    const c = await makeCustomer();
    // A one-minute visit just after midnight: its two-hour window is over from 2:01 AM on.
    const early = parseETDateTime(`${etDateString()}T02:05`) < new Date();
    const today = { scheduled_date: etDateString(), window_end: '00:02' };
    const [a, b] = [await visit(c, 1, '23:58', today), await visit(c, 0, '00:01', { ...today, service_type: 'Lawn Care' })];
    if (!early) return;
    const field = await dayVisitsField(a, await keyOf(a, etDateString()));
    expect(field.dayVisits.map((v) => v.state)).toEqual(['past', 'scheduled']);
    expect(field).not.toHaveProperty('lawnPrep');
    expect(b.status).toBe('confirmed');
  });

  test('one route: ties and visits with no window follow the route; two technicians: the window decides', async () => {
    const c = await makeCustomer(3);
    const techs = await mockPg('technicians').insert(['One', 'Two'].map((n) => ({ name: `Synthetic ${n}` }))).returning('id');
    made.techs.push(...techs.map((t) => t.id));
    const on = (i, order) => ({ technician_id: techs[i].id, route_order: order });
    const [a, b, d] = [await visit(c, 0, '08:00', on(0, 3)), await visit(c, 1, '08:00', on(0, 2)), await visit(c, 2, '14:00', { ...on(0, 1), window_start: null, window_end: null })];
    const key = await keyOf(a);
    const streets = async () => (await list(a, key)).map((v) => v.address[0]).join('');
    expect(await streets()).toBe('321');
    await mockPg('scheduled_services').where({ id: d.id }).update({ window_start: '14:00', window_end: '15:00' });
    expect(await streets()).toBe('213');
    await mockPg('scheduled_services').where({ id: b.id }).update({ technician_id: techs[1].id, window_start: '09:00' });
    await mockPg('scheduled_services').where({ id: d.id }).update({ window_start: null, window_end: null });
    expect(await streets()).toBe('123');
  });

  test('day-only windows are held back until the day\'s earliest visit is a day away, then all shown together', async () => {
    process.env.GATE_DAY_ONLY_PROMISE = 'true';
    const c = await makeCustomer();
    await mockPg('notification_prefs').insert({ customer_id: c.id, sms_enabled: true, service_reminder_72h: true, service_reminder_24h: true })
      .onConflict('customer_id').merge();
    const old = new Date(Date.now() - 20 * 86400000);
    const reminded = async (home, start, day) => {
      const row = await visit(c, home, start, { scheduled_date: day, is_recurring: true });
      await mockPg('appointment_reminders').insert({
        scheduled_service_id: row.id, customer_id: c.id, appointment_time: parseETDateTime(`${day}T${start}`), service_type: row.service_type,
        confirmation_sent: true, source: 'admin_manual', created_at: old, updated_at: old,
      });
      return row;
    };
    const shown = async (row, day) => (await list(row, await keyOf(row, day))).map((v) => [v.dayOnly, Boolean(v.arrivalWindow)]);
    // Just after midnight tomorrow is always less than a day away; the late visit usually is not.
    const near = await reminded(0, '00:15', TOMORROW);
    await reminded(1, '23:30', TOMORROW);
    expect(await shown(near, TOMORROW)).toEqual([[false, true], [false, true]]);
    // The early visit is cancelled after its text: the window it released stays shown.
    const key = await keyOf(near);
    await mockPg('scheduled_services').where({ id: near.id }).update({ status: 'cancelled' });
    expect((await list(near, key)).map((v) => [v.thisVisit, v.dayOnly])).toEqual([[false, false]]);
    const far = await reminded(0, '08:00', dayPlus(4));
    await reminded(1, '14:00', dayPlus(4));
    expect(await shown(far, dayPlus(4))).toEqual([[true, false], [true, false]]);
  });
});
