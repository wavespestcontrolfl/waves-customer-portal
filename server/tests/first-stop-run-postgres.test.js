/**
 * One on-the-way text and one arrived text for a run of one customer's homes (GATE_FIRST_STOP_RUN_TEXT) against a real
 * migrated schema: the real taps (markEnRoute / markOnProperty), the real senders and the real text settings. The one
 * thing stubbed is the message boundary (sendCustomerMessage, the email sender), so nothing can reach a customer.
 * Customers, addresses and phone numbers are synthetic. Runs when DATABASE_URL is set (CI's "DB-gated suites" step, or
 * a private local clone named waves_qa_<32 hex>). It inserts its own rows and deletes exactly those.
 */
jest.mock('../models/db', () => new Proxy((...args) => mockPg(...args), {
  get: (_, key) => (typeof mockPg[key] === 'function' ? mockPg[key].bind(mockPg) : mockPg[key]),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/appointment-email', () => ({
  sendTechEnRouteEmail: jest.fn(async () => ({ ok: true })), sendTechArrivedEmail: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (url) => url) }));
jest.mock('../services/tech-status', () => ({ setTechJobStatus: jest.fn(async () => {}), clearTechCurrentJob: jest.fn(async () => {}) }));
jest.mock('../services/geocoder', () => ({ ensureCustomerGeocoded: jest.fn(async () => null) }));
jest.mock('../sockets', () => ({ getIo: () => null }));
jest.mock('../services/recurring-app-intro-email', () => ({ maybeSendOnEnRoute: jest.fn(async () => {}), isEnabled: () => false }));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('node:crypto');
const { etDateString } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const connection = process.env.DATABASE_URL;
if (connection) {
  const url = new URL(connection);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  const own = /^\/waves_qa_[0-9a-f]{32}$/.test(url.pathname) || (process.env.CI === 'true' && url.pathname === '/waves_test');
  if (!local || !own) throw new Error('First-stop-run Postgres tests require a private waves_qa_ clone or CI\'s waves_test.');
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
jest.setTimeout(120000);

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { gates } = require('../config/feature-gates');
const GATES = ['GATE_FIRST_STOP_RUN_TEXT', 'GATE_ONE_TEXT_PER_CUSTOMER_DAY', 'GATE_APP_PROPERTY_SCOPE', 'GATE_APP_PROPERTY_TEXTS'];
const LINKED = 'GATE_LINKED_JOBS_ONE_INVOICE';
const HOLD = 'GATE_VISIT_HOLD';
const TODAY = etDateString();

postgres('one text for a run of homes', () => {
  let TrackTransitions;
  let trackRunHomes;
  const made = { technicians: [], customers: [], rows: [], sids: [], payers: [] };
  let tech;
  const savedEnv = {};

  beforeAll(async () => {
    [...GATES, LINKED, HOLD].forEach((g) => { savedEnv[g] = process.env[g]; });
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 6 } });
    TrackTransitions = require('../services/track-transitions');
    trackRunHomes = require('../routes/track-public')._test.runHomes;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    GATES.forEach((g) => { process.env[g] = 'true'; });
    delete process.env[LINKED];
    process.env[HOLD] = 'true';
    gates.techArrivedSms = true;
    sendCustomerMessage.mockImplementation(async () => {
      const sid = `SM${randomUUID().replace(/-/g, '')}`;
      made.sids.push(sid);
      return { sent: true, providerMessageId: sid, deliveryOutcome: 'accepted' };
    });
    // A technician of its own per test: a run is judged on the technician's whole day.
    tech = await makeTech();
  });
  afterEach(() => { gates.techArrivedSms = false; });

  afterAll(async () => {
    [...GATES, LINKED, HOLD].forEach((g) => { if (savedEnv[g] === undefined) delete process.env[g]; else process.env[g] = savedEnv[g]; });
    if (!mockPg) return;
    await mockPg('audit_log').whereIn('resource_id', made.rows).del();
    await mockPg('audit_log').where({ action: 'track.one_text_per_day.bounced' })
      .whereRaw("metadata->>'sid' = ANY(?)", [made.sids]).del();
    await mockPg('appointment_reminders').whereIn('scheduled_service_id', made.rows).del();
    await mockPg('scheduled_services').whereIn('id', made.rows).update({ visit_id: null });
    const stops = await mockPg('service_visits').whereIn('customer_id', made.customers).pluck('id');
    await mockPg('visit_effects').whereIn('visit_id', stops).del();
    await mockPg('service_visits').whereIn('id', stops).del();
    await mockPg('scheduled_services').whereIn('id', made.rows).del();
    await mockPg('property_notification_prefs').whereIn('customer_id', made.customers).del();
    await mockPg('customer_properties').whereIn('customer_id', made.customers).del();
    await mockPg('notification_prefs').whereIn('customer_id', made.customers).del();
    await mockPg('customers').whereIn('id', made.customers).del();
    await mockPg('payers').whereIn('id', made.payers).del();
    await mockPg('technicians').whereIn('id', made.technicians).del();
    await mockPg.destroy();
  });

  async function makeTech() {
    const id = randomUUID();
    await mockPg('technicians').insert({
      id, name: 'Alex Example', email: `${id}@example.invalid`, password_hash: 'synthetic-not-a-login-hash',
      role: 'technician', active: true, employment_status: 'active', field_dispatchable: true,
    });
    made.technicians.push(id);
    return id;
  }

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
    const row = { sms_enabled: true, tech_en_route: true, tech_arrived: true, ...prefs };
    await mockPg('notification_prefs').insert({ customer_id: id, ...row }).onConflict('customer_id').merge(row);
    const props = [];
    for (const [i, relationship] of homes.entries()) {
      const propertyId = randomUUID();
      await mockPg('customer_properties').insert({
        id: propertyId, customer_id: id, is_primary: i === 0, active: true, relationship,
        address_line1: `${i + 1} Example Court`, city: 'Parrish', state: 'FL', zip: '34219', source: 'manual',
      });
      props.push(propertyId);
    }
    return { id, props };
  }

  async function visit(customer, home, start, more = {}) {
    const [row] = await mockPg('scheduled_services').insert({
      customer_id: customer.id, property_id: customer.props[home], technician_id: tech, service_type: 'Quarterly Pest Control',
      scheduled_date: TODAY, window_start: start, window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`,
      status: 'confirmed', estimated_duration_minutes: 60, track_state: 'scheduled', track_view_token: randomUUID(), ...more,
    }).returning('*');
    made.rows.push(row.id);
    return row;
  }

  const enRoute = (row) => TrackTransitions.markEnRoute(row.id, { actorType: 'tech', actorId: tech });
  const onSite = (row) => TrackTransitions.markOnProperty(row.id, { actingTechId: tech });
  const sent = (purpose = 'tech_en_route') => sendCustomerMessage.mock.calls.map(([m]) => m).filter((m) => m.purpose === purpose);
  const sentFor = (purpose) => sent(purpose).map((m) => m.appointmentId);
  const lastSid = () => made.sids[made.sids.length - 1];
  const RENTAL = 'rental_owned';

  test('rental first, then the own home, then a rental: one standard text, from the first stop', async () => {
    const c = await makeCustomer(['own_home', RENTAL, RENTAL]);
    const [a, b, d] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00', { route_order: 3 }), await visit(c, 2, '09:00', { route_order: 4 })];
    const outcomes = [];
    for (const row of [a, b, d]) outcomes.push((await enRoute(row)).smsOutcome);
    expect(outcomes).toEqual(['sent', 'covered', 'covered']); // 'covered' = no office-side bell or push either
    expect(sentFor()).toEqual([a.id]);
    expect(sent()[0].body).toMatch(/^Hi Jordan, Alex.* from Waves is on the way for your 3 services\.\n\n/);
    expect(sent()[0].body).toContain(`/track/${a.track_view_token}`);
    expect(sent()[0].body).not.toMatch(/homes|Example Court/);
  });

  test('gate off: the rental stays quiet and the own home sends, as before', async () => {
    delete process.env.GATE_FIRST_STOP_RUN_TEXT;
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00')];
    await enRoute(a); await enRoute(b);
    expect(sentFor()).toEqual([b.id]);
  });

  test('own home first: one text, and arrivals follow the same rule', async () => {
    const c = await makeCustomer(['own_home', 'family_home', RENTAL]);
    const rows = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 2, '10:00')];
    for (const row of rows) { await enRoute(row); await onSite(row); }
    expect(sentFor()).toEqual([rows[0].id]);
    expect(sentFor('tech_arrived')).toEqual([rows[0].id]);
    expect(sent('tech_arrived')[0].body).toMatch(/is here for your 3 services\.$/);
  });

  test('every home quiet: silent', async () => {
    const c = await makeCustomer(['managed_for_client', 'managed_for_client', RENTAL], { prefs: { tech_en_route: false } });
    await mockPg('customer_properties').where({ id: c.props[0] }).update({ is_primary: false });
    for (const row of [await visit(c, 1, '08:00'), await visit(c, 2, '09:00')]) await enRoute(row);
    expect(sent()).toEqual([]);
  });

  test('two rentals with no text-on home in the run: silent, even when the customer\'s own home has texts on', async () => {
    const c = await makeCustomer(['own_home', RENTAL, RENTAL]);
    for (const row of [await visit(c, 1, '08:00'), await visit(c, 2, '09:00')]) await enRoute(row);
    expect(sent()).toEqual([]);
  });

  test('another customer\'s stop between ends the run: each side is judged on its own homes', async () => {
    const c = await makeCustomer(['own_home', RENTAL]);
    const other = await makeCustomer(['own_home']);
    const [a, , b] = [await visit(c, 1, '08:00'), await visit(other, 0, '09:00'), await visit(c, 0, '10:00')];
    await enRoute(a); await enRoute(b);
    expect(sentFor()).toEqual([b.id]);
  });

  test('more than an hour between two jobs ends the run; exactly an hour does not', async () => {
    const c = await makeCustomer(['own_home', RENTAL, 'family_home', 'own_home']);
    const [a, b, late] = [await visit(c, 1, '08:00'), await visit(c, 0, '10:00'), await visit(c, 2, '12:30')];
    for (const row of [a, b, late]) await enRoute(row);
    expect(sentFor()).toEqual([a.id, late.id]);
  });

  test('two accounts next door each get their own text', async () => {
    const [c1, c2] = [await makeCustomer(['own_home']), await makeCustomer(['own_home'])];
    const [a, b] = [await visit(c1, 0, '08:00'), await visit(c2, 0, '09:00')];
    await enRoute(a); await enRoute(b);
    expect(sentFor()).toEqual([a.id, b.id]);
  });

  test('the customer\'s own opt-outs win: the toggle off on their row, or off on the rental\'s own row', async () => {
    const off = await makeCustomer(['own_home', RENTAL], { prefs: { tech_en_route: false } });
    for (const row of [await visit(off, 1, '08:00'), await visit(off, 0, '09:00')]) await enRoute(row);
    expect(sent()).toEqual([]);
    tech = await makeTech();
    const refused = await makeCustomer(['own_home', RENTAL]);
    await mockPg('property_notification_prefs').insert({ property_id: refused.props[1], customer_id: refused.id, tech_en_route: false });
    const [a, b] = [await visit(refused, 1, '08:00'), await visit(refused, 0, '09:00')];
    await enRoute(a); await enRoute(b);
    expect(sentFor()).toEqual([b.id]);
  });

  test('off on the customer\'s row, on for one home by its own row: only that home sends, a rental never borrows it', async () => {
    const c = await makeCustomer(['own_home', RENTAL, 'family_home'], { prefs: { tech_en_route: false } });
    await mockPg('property_notification_prefs').insert({ property_id: c.props[2], customer_id: c.id, tech_en_route: true });
    const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 2, '09:00')];
    await enRoute(a); await enRoute(b);
    expect(sentFor()).toEqual([b.id]);
  });

  test('the run cannot be read: the quiet home stays quiet, the own home sends', async () => {
    const run = require('../services/first-stop-run');
    const c = await makeCustomer(['own_home', RENTAL]);
    const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00')];
    const holds = require('../services/visit-hold');
    const spy = jest.spyOn(holds, 'excludeHeld').mockImplementation(() => { throw new Error('synthetic read failure'); });
    await expect(run.loadRun(mockPg, a.id, 'en_route')).rejects.toThrow('synthetic');
    await enRoute(a); await enRoute(b);
    spy.mockRestore();
    expect(sentFor()).toEqual([b.id]);
  });

  test('one home, three services: today\'s one text', async () => {
    const c = await makeCustomer(['own_home']);
    const rows = [await visit(c, 0, '11:00'), await visit(c, 0, '11:00'), await visit(c, 0, '11:00')];
    for (const row of rows) await enRoute(row);
    expect(sent()).toHaveLength(1);
  });

  test('a later home that is a grouped stop reads as covered too, and its notice claim is settled', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const [a, b1, b2] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 1, '09:00')];
    const { stopBaseKey } = require('../services/visit-groups');
    const [stop] = await mockPg('service_visits').insert({
      customer_id: c.id, property_id: c.props[1], technician_id: tech, scheduled_date: TODAY, window_start: '09:00', window_end: '10:00',
      stop_base_key: stopBaseKey({ propertyId: c.props[1], customerId: c.id, scheduledDate: TODAY }),
      stop_seq: 1, behavior_version: 1, status: 'open', created_by: 'test',
    }).returning('id');
    await mockPg('scheduled_services').whereIn('id', [b1.id, b2.id]).update({ visit_id: stop.id });
    await enRoute(a);
    expect((await enRoute(b1)).smsOutcome).toBe('covered');
    expect(sentFor()).toEqual([a.id]);
    expect(await mockPg('visit_effects').where({ visit_id: stop.id }).pluck('status')).toEqual(['suppressed']);
  });

  test('a home added, moved or given to another technician after the text is judged by its own rules', async () => {
    const c = await makeCustomer(['own_home', 'family_home', 'own_home', 'own_home']);
    const [a, b, moved] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 2, '10:00')];
    await enRoute(a);
    const added = await visit(c, 3, '11:00');
    await mockPg('scheduled_services').where({ id: moved.id }).update({ window_start: '12:00' });
    await mockPg('scheduled_services').where({ id: b.id }).update({ technician_id: await makeTech() });
    await enRoute(added); await enRoute(moved); await enRoute(b);
    expect(sentFor()).toEqual([a.id, added.id, b.id]);
    // `added` told the customer about the moved home: it was ahead when that text went out.
    expect(sentFor()).not.toContain(moved.id);
  });

  test('a stop slotted between after the text: the next home sends by its own rules', async () => {
    const c = await makeCustomer(['own_home', 'family_home']);
    const other = await makeCustomer(['own_home']);
    const [a, b] = [await visit(c, 0, '08:00'), await visit(c, 1, '10:00')];
    await enRoute(a);
    await visit(other, 0, '09:00');
    await enRoute(b);
    expect(sentFor()).toEqual([a.id, b.id]);
  });

  test('the first stop is skipped after its text: the homes it told stay told', async () => {
    const c = await makeCustomer(['own_home', 'family_home', RENTAL]);
    const [a, b, d] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 2, '10:00')];
    await enRoute(a);
    await mockPg('scheduled_services').where({ id: a.id }).update({ status: 'skipped' });
    await enRoute(b); await enRoute(d);
    expect(sentFor()).toEqual([a.id]);
  });

  test('the text bounced: the next home sends', async () => {
    const c = await makeCustomer(['own_home', RENTAL, RENTAL]);
    const [a, b, d] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00'), await visit(c, 2, '10:00')];
    await enRoute(a);
    expect(await require('../services/one-text-per-day').recordBouncedTrackText({ sid: lastSid() })).toBe(1);
    await enRoute(b); await enRoute(d);
    expect(sentFor()).toEqual([a.id, b.id]);
  });

  test('a contact on the account: no run, so no borrowed text and no list', async () => {
    const c = await makeCustomer(['own_home', RENTAL], {
      extra: { service_contact_name: 'Casey Tenant', service_contact_phone: '+19415550199', service_contact_role: 'tenant' },
    });
    const [a, b] = [await visit(c, 1, '08:00'), await visit(c, 0, '09:00')];
    expect(await trackRunHomes(a)).toEqual({});
    await enRoute(a);
    expect(sent()).toEqual([]);
    await enRoute(b);
    expect(new Set(sentFor())).toEqual(new Set([b.id]));
  });

  test('reminders never borrow: the rental\'s 24-hour toggle stays off', async () => {
    const c = await makeCustomer(['own_home', RENTAL]);
    const a = await visit(c, 1, '08:00'); await visit(c, 0, '09:00');
    const { prefsForVisit } = require('../services/property-notification-prefs');
    const row = await mockPg('notification_prefs').where({ customer_id: c.id }).first();
    expect(await prefsForVisit(row, c.id, a.id, 'test')).toMatchObject({ tech_en_route: false, service_reminder_24h: false });
    expect(await prefsForVisit(row, c.id, a.id, 'test', undefined, { trackText: 'en_route' }))
      .toMatchObject({ tech_en_route: true, tech_arrived: false, service_reminder_24h: false });
  });

  // Owner 2026-12-27: linked jobs (the Same-day jobs box) get one text each way, from whichever home is tapped or reached first.
  describe('linked jobs', () => {
    const detector = require('../services/gps-arrival-detector');
    const HOMES = [[27.4386, -82.3719], [27.4486, -82.3719], [27.4586, -82.3719]];
    const at = (home) => ({ lat: HOMES[home][0], lng: HOMES[home][1] });
    const job = (c, home, start, more = {}) => visit(c, home, start, { estimated_price: 100, ...at(home), ...more });
    const perVisit = (homes, more = {}) => makeCustomer(homes, { extra: { billing_mode: 'per_visit' }, ...more });
    const choose = (rows, linked) => mockPg('linked_day_choices').insert(rows.map((r) => ({ scheduled_service_id: r.id, service_date: TODAY, linked, unlinked: !linked })));
    const states = async (rows) => {
      const found = await mockPg('scheduled_services').whereIn('id', rows.map((r) => r.id)).select('id', 'track_state');
      return rows.map((r) => found.find((f) => f.id === r.id).track_state);
    };
    // The truck stops (or, engineOff false, rolls by) at a point, as the Bouncie receiver reports it.
    const truck = (point, current, { engineOff = true, speed = 10 } = {}) => {
      const now = new Date().toISOString();
      return detector.maybeMarkArrivedFromGps({
        techStatus: { tech_id: tech, current_job_id: current?.id ?? null, ...point, location_updated_at: now },
        point: { ...point, reported_at: now, speed_mph: engineOff ? 0 : speed, ...(engineOff ? { engine_off: true, ignition: false } : { ignition: true }) },
      });
    };
    beforeEach(() => { process.env[LINKED] = 'true'; });

    test('linked by hand with a gap and another customer between: one text each way, whichever is tapped first', async () => {
      const c = await perVisit(['own_home', RENTAL, 'family_home']);
      const other = await makeCustomer(['own_home']);
      const rows = [await job(c, 0, '08:00'), await job(c, 1, '12:00'), await job(c, 2, '16:00')];
      await visit(other, 0, '10:00');
      await choose(rows, true);
      for (const row of [rows[2], rows[0], rows[1]]) { await enRoute(row); await onSite(row); }
      expect(sentFor()).toEqual([rows[2].id]);
      expect(sent()[0].body).toMatch(/ from Waves is on the way for your 3 services\.\n\n/);
      expect(sentFor('tech_arrived')).toEqual([rows[2].id]);
      expect(sent('tech_arrived')[0].body).toMatch(/ from Waves is here for your 3 services\.$/);
    });

    test('a job the office unlinked gets its own texts, and is not counted', async () => {
      const c = await perVisit(['own_home', 'family_home', 'own_home']);
      const rows = [await job(c, 0, '08:00'), await job(c, 1, '09:00'), await job(c, 2, '10:00')];
      await choose(rows.slice(0, 2), true); await choose([rows[2]], false);
      for (const row of rows) await enRoute(row);
      expect(sentFor()).toEqual([rows[0].id, rows[2].id]);
      expect(sent()[0].body).toMatch(/on the way for your 2 services\./);
      expect(sent()[1].body).toMatch(/is on the way\.\n/);
      expect((await trackRunHomes(rows[0])).runHomes).toHaveLength(2);
      expect(await trackRunHomes(rows[2])).toEqual({});
    });

    test('two linked jobs at one home are counted; with the linked switch off the text names the service', async () => {
      const c = await perVisit(['own_home']);
      const rows = [await job(c, 0, '08:00'), await job(c, 0, '09:00')];
      await onSite(rows[0]);
      expect(sent('tech_arrived')[0].body).toMatch(/is here for your 2 services\.$/);
      delete process.env[LINKED];
      tech = await makeTech();
      const d = await perVisit(['own_home']);
      const [first] = [await job(d, 0, '08:00'), await job(d, 0, '09:00')];
      await onSite(first);
      expect(sent('tech_arrived')[1].body).toMatch(/is here for your Quarterly Pest Control\.$/);
    });

    test('a tenant on the account: linked homes keep their own texts', async () => {
      const c = await perVisit(['own_home', 'family_home'], { extra: {
        billing_mode: 'per_visit', service_contact_name: 'Casey Tenant', service_contact_phone: '+19415550199', service_contact_role: 'tenant',
      } });
      const rows = [await job(c, 0, '08:00'), await job(c, 1, '09:00')];
      for (const row of rows) await enRoute(row);
      expect(new Set(sentFor())).toEqual(new Set(rows.map((r) => r.id)));
      expect(sent().some((m) => /services/.test(m.body))).toBe(false);
    });

    test('the several-services text switched off falls back to the standard one; the standard one off silences both', async () => {
      const c = await perVisit(['own_home', 'family_home']);
      const [a] = [await job(c, 0, '08:00'), await job(c, 1, '09:00')];
      const turn = (key, on) => mockPg('sms_templates').where({ template_key: key }).update({ is_active: on });
      const twilio = require('../services/twilio');
      const send = () => twilio.sendTechEnRoute(c.id, 'Alex Example', 5, null, { scheduledServiceId: a.id, serviceLabel: '2 services' });
      try {
        await turn('linked_jobs_en_route', false);
        await send();
        expect(sent()[0].body).toMatch(/is on the way\.\n/);
        await turn('linked_jobs_en_route', true); await turn('tech_en_route', false);
        await send();
        expect(sent()).toHaveLength(1);
      } finally {
        await turn('linked_jobs_en_route', true); await turn('tech_en_route', true);
      }
    });

    test('one tap, parked at another home: that home is marked, one text, and the rest follow with no tap', async () => {
      const c = await perVisit(['own_home', RENTAL, 'family_home']);
      const rows = [await job(c, 0, '08:00'), await job(c, 1, '09:00'), await job(c, 2, '10:00')];
      await enRoute(rows[0]);
      expect(await truck(at(1), rows[0])).toMatchObject({ ok: true, serviceId: rows[1].id });
      expect(await states(rows)).toEqual(['en_route', 'on_property', 'scheduled']);
      expect(sentFor('tech_arrived')).toEqual([rows[1].id]);
      expect(sent('tech_arrived')[0].body).toMatch(/is here for your 3 services\.$/);
      expect(await truck(at(2), rows[1])).toMatchObject({ ok: true, serviceId: rows[2].id }); // the second is not closed yet
      expect(await truck(at(0), null)).toMatchObject({ ok: true, serviceId: rows[0].id }); // closed: no current job
      expect(await states(rows)).toEqual(['on_property', 'on_property', 'on_property']);
      expect(sent('tech_arrived')).toHaveLength(1);
      expect(sent()).toHaveLength(1);
    });

    test('next door: the truck still at a reached home marks no neighbor, and driving or stopping short of it marks nothing', async () => {
      const c = await perVisit(['own_home', 'family_home']);
      const near = { lat: 27.4389, lng: -82.3719 }; // about 33 m up the street
      const rows = [await job(c, 0, '08:00'), await job(c, 1, '09:00', near)];
      await enRoute(rows[0]);
      const nearer = { lat: 27.43885, lng: -82.3719 };
      expect(await truck(nearer, rows[0], { engineOff: false })).toMatchObject({ ok: false, reason: 'awaiting_engine_off' });
      expect(await truck(nearer, rows[0], { engineOff: false, speed: 0 })).toMatchObject({ ok: false, reason: 'nearer_linked_home' });
      expect(await truck(at(0), rows[0])).toMatchObject({ ok: true });
      expect(await truck(at(0), rows[0])).toMatchObject({ ok: false });
      expect(await truck(at(0), null)).toMatchObject({ ok: false, reason: 'linked_home_already_reached' });
      expect(await states(rows)).toEqual(['on_property', 'scheduled']);
    });

    test('between jobs, a tap for one customer is not a tap for another linked customer', async () => {
      const [c, other] = [await perVisit(['own_home', 'family_home']), await perVisit(['own_home', 'family_home'])];
      await enRoute(await job(c, 0, '08:00')); await job(c, 1, '09:00');
      const far = { lat: 27.5, lng: -82.3719 };
      const theirs = [await job(other, 0, '13:00', far), await job(other, 1, '14:00', { ...far, lat: 27.51 })];
      expect(await truck(far, null)).toMatchObject({ ok: false });
      expect(await states(theirs)).toEqual(['scheduled', 'scheduled']);
      await enRoute(theirs[1]);
      expect(await truck(far, theirs[1])).toMatchObject({ ok: true, serviceId: theirs[0].id });
    });

    test('no arrival without a tap today, for an unlinked home, for another technician, or with a switch off', async () => {
      const c = await perVisit(['own_home', 'family_home', 'own_home']);
      const rows = [await job(c, 0, '08:00'), await job(c, 1, '09:00'), await job(c, 2, '10:00')];
      await choose(rows.slice(0, 2), true); await choose([rows[2]], false);
      expect(await truck(at(1), null)).toMatchObject({ ok: false });
      await enRoute(rows[0]);
      expect(await truck(at(2), rows[0])).toMatchObject({ ok: false });
      process.env[LINKED] = 'false';
      expect(await truck(at(1), rows[0])).toMatchObject({ ok: false, reason: 'engine_off_outside_radius' });
      process.env[LINKED] = 'true';
      await mockPg('scheduled_services').where({ id: rows[1].id }).update({ technician_id: await makeTech() });
      expect(await truck(at(1), rows[0])).toMatchObject({ ok: false, reason: 'engine_off_outside_radius' });
      expect(await states(rows)).toEqual(['en_route', 'scheduled', 'scheduled']);
      expect(sent('tech_arrived')).toEqual([]);
    });

    // Owner 2026-12-30: "Yes, one arrival should mark both. There should only be one text message for en route, on site".
    describe('two at one home', () => {
      const { setTechJobStatus } = require('../services/tech-status');
      const read = (row) => mockPg('scheduled_services').where({ id: row.id }).first();
      // 8:00 and 1:00 at one home, linked by hand, with another customer's stop between.
      const pair = async (more = {}) => {
        const c = await perVisit(['own_home', 'family_home']);
        const rows = [await job(c, 0, '08:00'), await job(c, 0, '13:00', more)];
        await visit(await makeCustomer(['own_home']), 0, '10:00');
        await choose(rows, true);
        return Object.assign(rows, { customer: c });
      };

      test('one En route tap and one GPS arrival mark both, with one text each', async () => {
        const rows = await pair();
        await enRoute(rows[0]);
        expect(await states(rows)).toEqual(['en_route', 'en_route']);
        expect(setTechJobStatus.mock.calls.map(([c]) => c.current_job_id)).toEqual([rows[0].id]); // the text's link shows the truck
        expect(await truck(at(0), rows[0])).toMatchObject({ ok: true, serviceId: rows[0].id });
        const [a, b] = await Promise.all(rows.map(read));
        expect([a.track_state, b.track_state, a.status, b.status]).toEqual(['on_property', 'on_property', 'on_site', 'on_site']);
        expect(Math.abs(a.arrived_at - b.arrived_at)).toBeLessThan(60000);
        for (const row of [...rows, ...rows]) await onSite(row); // the timer, and taps again
        expect(sentFor()).toEqual([rows[0].id]);
        expect(sentFor('tech_arrived')).toEqual([rows[0].id]);
        expect(sent('tech_arrived')[0].body).toMatch(/is here for your 2 services\.$/);
      });

      test('the office button, from either job, marks both', async () => {
        const rows = await pair();
        await TrackTransitions.markEnRoute(rows[1].id, { actorType: 'admin', actorId: tech });
        expect(await states(rows)).toEqual(['en_route', 'en_route']);
        await TrackTransitions.markOnProperty(rows[1].id, { actorType: 'admin', actorId: tech });
        expect(await states(rows)).toEqual(['on_property', 'on_property']);
        expect([sentFor(), sentFor('tech_arrived')]).toEqual([[rows[1].id], [rows[1].id]]);
      });

      test('an arrived text that failed is sent once by the next tap on the other job, and not again', async () => {
        const rows = await pair();
        sendCustomerMessage.mockImplementationOnce(async () => ({ sent: false, blocked: false, code: 'PROVIDER_FAILURE' }));
        await onSite(rows[0]);
        expect(await states(rows)).toEqual(['on_property', 'on_property']);
        await onSite(rows[1]); await onSite(rows[0]); await onSite(rows[1]);
        expect(sentFor('tech_arrived')).toEqual([rows[0].id, rows[1].id]); // the failed try, then the one that arrived
      });

      const AMY = '+19415550171';
      const BOB = '+19415550172';
      const name = (row, phone) => mockPg('visit_text_recipients').insert({ scheduled_service_id: row.id, customer_id: row.customer_id,
        first_name: phone === AMY ? 'Amy' : 'Bob', phone_key: phone.slice(-10), phone_e164: phone, consent_version: 'test' });
      // Saved by the office on the visit, with "text them" on.
      const onSiteContact = async (row, phone) => {
        await mockPg('visit_onsite_contacts').insert({ scheduled_service_id: row.id, name: 'Bob', phone_e164: phone, phone_key: phone.slice(-10), role: 'tenant' });
        await name(row, phone);
        await mockPg('visit_text_recipients').where({ scheduled_service_id: row.id }).update({ source: 'admin_onsite_contact' });
      };
      const toldOnTheWay = () => sendCustomerMessage.mock.calls.map(([m]) => m).filter((m) => /is on the way/.test(m.body)).map((m) => m.to);
      const withGates = async (names, run) => {
        names.forEach((g) => { process.env[g] = 'true'; });
        try { await run(); } finally { names.forEach((g) => delete process.env[g]); }
      };

      test.each([[['GATE_CALL_GIVEN_VISIT_TEXTS', 'GATE_ONSITE_CONTACT_AUTO_TEXTS']], [['GATE_CALL_GIVEN_VISIT_TEXTS']]])(
        'a person named for both jobs gets one on-the-way text, and one tap marks both (%s)', async (names) => {
          const rows = await pair();
          await name(rows[0], AMY); await name(rows[1], AMY);
          await withGates(names, async () => { await enRoute(rows[0]); await enRoute(rows[1]); });
          expect(await states(rows)).toEqual(['en_route', 'en_route']);
          expect(toldOnTheWay().filter((to) => to === AMY)).toHaveLength(1);
          expect(toldOnTheWay()).toHaveLength(2);
        });

      test('a job with an on-site contact of its own keeps its own En route, which tells them; arrival marks both', async () => {
        const rows = await pair();
        await onSiteContact(rows[1], BOB);
        await withGates(['GATE_CALL_GIVEN_VISIT_TEXTS', 'GATE_ONSITE_CONTACT_AUTO_TEXTS'], async () => {
          await enRoute(rows[0]);
          expect([await states(rows), toldOnTheWay().includes(BOB)]).toEqual([['en_route', 'scheduled'], false]);
          await enRoute(rows[1]);
          expect([await states(rows), toldOnTheWay().filter((to) => to === BOB)]).toEqual([['en_route', 'en_route'], [BOB]]);
          expect(toldOnTheWay()).toHaveLength(2);
          await onSite(rows[0]);
        });
        expect(await states(rows)).toEqual(['on_property', 'on_property']);
      });

      test('a person named for a job the office unlinked is not told by the first job\'s tap', async () => {
        const c = await perVisit(['own_home']);
        const rows = [await job(c, 0, '08:00'), await job(c, 0, '09:00')];
        await choose(rows, false);
        await name(rows[1], BOB);
        await withGates(['GATE_CALL_GIVEN_VISIT_TEXTS', 'GATE_ONSITE_CONTACT_AUTO_TEXTS'], () => TrackTransitions.markEnRoute(rows[0].id, { actorType: 'tech', actorId: tech, syncSameDriveway: true }));
        expect(await states(rows)).toEqual(['en_route', 'scheduled']); // Unlink holds for the technician's own tap too (owner 2026-12-30)
        expect(toldOnTheWay()).not.toContain(BOB);
      });

      // 8:00 and 1:00; and 8:00 and 9:00, which a technician's tap also takes as one driveway.
      test.each([['13:00'], ['09:00']])('when the on-the-way text fails the job at %s waits for its own En route, which texts once; arrival marks both', async (start) => {
        const c = await perVisit(['own_home']);
        const rows = [await job(c, 0, '08:00'), await job(c, 0, start)];
        await choose(rows, true);
        const tap = (row) => TrackTransitions.markEnRoute(row.id, { actorType: 'tech', actorId: tech, syncSameDriveway: true });
        sendCustomerMessage.mockImplementationOnce(async () => ({ sent: false, blocked: false, code: 'PROVIDER_FAILURE' }));
        await tap(rows[0]); await tap(rows[0]);
        expect(await states(rows)).toEqual(['en_route', 'scheduled']);
        await tap(rows[1]); await tap(rows[0]);
        expect(await states(rows)).toEqual(['en_route', 'en_route']);
        expect(sentFor()).toEqual([rows[0].id, rows[1].id]); // the failed try, then the one that arrived
        await onSite(rows[0]);
        expect([await states(rows), sentFor('tech_arrived')]).toEqual([['on_property', 'on_property'], [rows[0].id]]);
      });

      test('a job linked after the text went out was not in it: its own En route texts', async () => {
        const c = await perVisit(['own_home']);
        const rows = [await job(c, 0, '08:00')];
        await enRoute(rows[0]);
        rows.push(await job(c, 0, '13:00'));
        await choose(rows, true);
        await enRoute(rows[0]);
        expect(await states(rows)).toEqual(['en_route', 'scheduled']);
        await enRoute(rows[1]);
        expect(sentFor()).toEqual([rows[0].id, rows[1].id]);
      });

      test('a confirmation card moves only the linked jobs it listed', async () => {
        const rows = await pair();
        await TrackTransitions.markEnRoute(rows[0].id, { actorType: 'admin', actorId: tech, onlySiblingIds: [] });
        expect(await states(rows)).toEqual(['en_route', 'scheduled']);
      });

      test('a customer who turned the text off: nobody named on a call is told either', async () => {
        const rows = await pair();
        await mockPg('notification_prefs').insert({ customer_id: rows.customer.id, tech_en_route: false }).onConflict('customer_id').merge();
        await name(rows[0], BOB); await name(rows[1], BOB);
        await withGates(['GATE_CALL_GIVEN_VISIT_TEXTS', 'GATE_ONSITE_CONTACT_AUTO_TEXTS'], () => enRoute(rows[0]));
        expect(await states(rows)).toEqual(['en_route', 'en_route']);
        expect(toldOnTheWay()).toEqual([]);
      });

      test("the assistant's En route card names the linked job it moves, and a link made after the card needs a new one", async () => {
        const { executeEnRouteTool } = require('../services/intelligence-bar/en-route-tools');
        const ask = (row, card) => executeEnRouteTool('mark_en_route', { appointment_id: row.id, ...(card ? { confirmed: true, _verified_en_route_version: card._version } : {}) }, { isAdmin: true, technicianId: null });
        const rows = await pair({ service_type: 'Termite Bait Stations' });
        await withGates(['GATE_IB_PLATFORM', 'GATE_IB_EN_ROUTE'], async () => {
          const card = await ask(rows[0]);
          expect(card).toMatchObject({ preview: true, also_at_this_stop: ['Termite Bait Stations'], stays_behind: [] });
          const relink = (linked) => mockPg('linked_day_choices').whereIn('scheduled_service_id', rows.map((r) => r.id)).update({ linked, unlinked: !linked });
          await relink(false);
          const alone = await ask(rows[0]);
          expect(alone).toMatchObject({ preview: true, also_at_this_stop: [] });
          await relink(true);
          expect(await ask(rows[0], alone)).toMatchObject({ code: 'preview_changed' });
          expect(await states(rows)).toEqual(['scheduled', 'scheduled']);
          expect(await ask(rows[0], await ask(rows[0]))).toMatchObject({ success: true });
          expect(await states(rows)).toEqual(['en_route', 'en_route']);
        });
      });

      test('a job moved to another home while the first one is marked stays as it is', async () => {
        const rows = await pair();
        const marked = [];
        for (const mark of [TrackTransitions.markEnRoute, TrackTransitions.markOnProperty]) {
          const { status, scheduled_date: date } = await read(rows[1]);
          const day = require('../utils/date-only').dateOnlyString(date);
          marked.push(await mark(rows[1].id, { _visitSibling: true, suppressCustomerSms: true, suppressArrivalSms: true, expectTechnicianId: tech,
            expect: { visitId: '', scheduledDate: day, status, propertyId: rows.customer.props[1] } }));
        }
        expect(marked).toEqual([{ ok: false, reason: 'sibling_state_changed' }, { ok: false, reason: 'sibling_state_changed' }]);
        expect(await states(rows)).toEqual(['scheduled', 'scheduled']);
      });

      test('driving past marks neither', async () => {
        const rows = await pair();
        await enRoute(rows[0]);
        await TrackTransitions.markOnProperty(rows[0].id, { suppressArrivalSms: true });
        expect(await states(rows)).toEqual(['on_property', 'en_route']);
        expect(sent('tech_arrived')).toEqual([]);
      });

      test.each([
        ['at another home', async (row, rows) => ({ property_id: rows.customer.props[1] })],
        ['of another technician', async () => ({ technician_id: await makeTech() })],
        ['with no saved home', async () => ({ property_id: null })],
        ['already completed', async () => ({ status: 'completed', track_state: 'complete' })],
        ['cancelled', async () => ({ status: 'cancelled', track_state: 'cancelled' })],
        ['skipped', async () => ({ status: 'skipped' })],
        ['a no-show', async () => ({ status: 'no_show' })],
        ['on hold', async () => ({ held_at: new Date() })],
        ['the office has not reviewed', async () => ({ source_action: 'voice_agent', customer_confirmed: false })],
      ])('a linked job %s is left alone', async (_, change) => {
        const rows = await pair();
        await mockPg('scheduled_services').where({ id: rows[1].id }).update(await change(rows[1], rows));
        const before = await read(rows[1]);
        await enRoute(rows[0]); await onSite(rows[0]);
        const after = await read(rows[1]);
        expect(['status', 'track_state', 'en_route_at', 'arrived_at'].map((k) => after[k])).toEqual(['status', 'track_state', 'en_route_at', 'arrived_at'].map((k) => before[k]));
        expect((await read(rows[0])).track_state).toBe('on_property');
      });

      // Owner 2026-12-30: annual prepay jobs bill on their own, so they never link.
      describe('two prepaid jobs, not linked', () => {
        const prepaid = async (start = '09:00') => {
          const c = await makeCustomer(['own_home', 'family_home'], { extra: { billing_mode: 'annual_prepay' } });
          return Object.assign([await job(c, 0, '08:00'), await job(c, 0, start)], { customer: c });
        };
        const tapBoth = (rows) => TrackTransitions.markEnRoute(rows[0].id, { actorType: 'tech', actorId: tech, syncSameDriveway: true });

        test.each([
          ['GPS', (rows) => truck(at(0), rows[0])],
          ['the office', (rows) => TrackTransitions.markOnProperty(rows[0].id, { actorType: 'admin', actorId: tech })],
          ['the job timer', (rows) => onSite(rows[0])],
        ])('an arrival from %s marks both, with one text each way', async (_, arrive) => {
          const rows = await prepaid();
          await tapBoth(rows);
          await arrive(rows);
          expect(await states(rows)).toEqual(['on_property', 'on_property']);
          for (const row of [...rows, ...rows]) await onSite(row);
          expect([sentFor(), sentFor('tech_arrived')]).toEqual([[rows[0].id], [rows[0].id]]);
        });

        test.each([
          ['more than two hours apart', async (rows) => mockPg('scheduled_services').where({ id: rows[1].id }).update({ window_start: '10:30', window_end: '11:30' })],
          ['at another home', async (rows) => mockPg('scheduled_services').where({ id: rows[1].id }).update({ property_id: rows.customer.props[1] })],
          ['of another technician', async (rows) => mockPg('scheduled_services').where({ id: rows[1].id }).update({ technician_id: await makeTech() })],
          ['already completed', async (rows) => mockPg('scheduled_services').where({ id: rows[1].id }).update({ status: 'completed', track_state: 'complete' })],
          ['on hold', async (rows) => mockPg('scheduled_services').where({ id: rows[1].id }).update({ held_at: new Date() })],
          ['the office unlinked', async (rows) => choose([rows[1]], false)],
          ['beside one the office unlinked', async (rows) => choose([rows[0]], false)],
        ])('a job %s is left alone', async (_, change) => {
          const rows = await prepaid();
          await change(rows);
          const before = (await states(rows))[1];
          await TrackTransitions.markOnProperty(rows[0].id, { actorType: 'admin', actorId: tech });
          expect(await states(rows)).toEqual(['on_property', before]);
        });

        // Owner 2026-12-30: "How do we unlink it?" His plan: a technician's own On site tap marks only the job tapped.
        test.each([['the tapped job', 0], ['the other job', 1]])("a technician's own taps leave the other job alone once the office unlinked %s", async (_, i) => {
          const rows = await prepaid();
          await choose([rows[i]], false);
          await tapBoth(rows);
          await TrackTransitions.markOnProperty(rows[0].id, { actorType: 'tech', actorId: tech, syncSameDriveway: true });
          expect(await states(rows)).toEqual(['on_property', 'scheduled']);
        });

        test.each([['an hour apart', '09:00'], ['linked by hand, hours apart', '15:00']])('%s: the On the way leaves the one with its own on-site contact, the arrival marks both', async (_, start) => {
          const rows = await prepaid(start);
          if (start === '15:00') await mockPg('linked_day_choices').insert(rows.map((r) => ({ scheduled_service_id: r.id, service_date: TODAY, visit_group: rows[0].id })));
          await onSiteContact(rows[1], BOB);
          await withGates(['GATE_CALL_GIVEN_VISIT_TEXTS', 'GATE_ONSITE_CONTACT_AUTO_TEXTS'], () => tapBoth(rows));
          expect(await states(rows)).toEqual(['en_route', 'scheduled']);
          await TrackTransitions.markOnProperty(rows[0].id, { actorType: 'tech', actorId: tech, syncSameDriveway: true });
          expect(await states(rows)).toEqual(['on_property', 'on_property']);
        });

        test("with the links unreadable, a technician's own On site still marks the job close by, and never an unlinked one", async () => {
          const broken = jest.spyOn(require('../services/linked-day-jobs'), 'loadDays').mockRejectedValue(new Error('down'));
          const marked = [];
          for (const unlinked of [false, true]) {
            const rows = await prepaid();
            if (unlinked) await choose([rows[1]], false);
            await TrackTransitions.markOnProperty(rows[0].id, { actorType: 'tech', actorId: tech, syncSameDriveway: true });
            marked.push(await states(rows));
          }
          broken.mockRestore();
          expect(marked).toEqual([['on_property', 'on_property'], ['on_property', 'scheduled']]);
        });

        test('driving past marks neither', async () => {
          const rows = await prepaid();
          await tapBoth(rows);
          await TrackTransitions.markOnProperty(rows[0].id, { suppressArrivalSms: true });
          expect(await states(rows)).toEqual(['on_property', 'en_route']);
        });
      });

      test('a job the office unlinked is left alone', async () => {
        const rows = await pair();
        await mockPg('linked_day_choices').where({ scheduled_service_id: rows[1].id }).update({ linked: false, unlinked: true });
        await enRoute(rows[0]); await onSite(rows[0]);
        expect(await states(rows)).toEqual(['on_property', 'scheduled']);
      });
    });
  });

  describe('the list on the tracker page', () => {
    test('the day\'s homes in order, and nothing but street, service, start and state', async () => {
      const c = await makeCustomer(['own_home', RENTAL]);
      const [a, b] = [await visit(c, 1, '08:00', { status: 'completed', track_state: 'complete' }), await visit(c, 0, '09:00')];
      const expected = { runHomes: [
        { address: '2 Example Court', service: 'Quarterly Pest Control', windowStart: `${TODAY}T08:00:00`, state: 'complete' },
        { address: '1 Example Court', service: 'Quarterly Pest Control', windowStart: `${TODAY}T09:00:00`, state: 'scheduled' },
      ] };
      expect(await trackRunHomes(a)).toEqual(expected);
      expect(await trackRunHomes(b)).toEqual(expected);
    });

    test('the first visit cancelled: the homes still on the day are listed', async () => {
      const c = await makeCustomer(['own_home', 'family_home', 'own_home']);
      const a = await visit(c, 0, '08:00', { status: 'cancelled' });
      await visit(c, 1, '09:00'); await visit(c, 2, '10:00');
      expect((await trackRunHomes(a)).runHomes.map((h) => h.address)).toEqual(['2 Example Court', '3 Example Court']);
    });

    test('no list: gate off, one home, another day, or a third-party payer', async () => {
      const c = await makeCustomer(['own_home', 'family_home']);
      const [a] = [await visit(c, 0, '08:00'), await visit(c, 1, '09:00')];
      expect(await trackRunHomes({ ...a, scheduled_date: '2020-01-01' })).toEqual({});
      delete process.env.GATE_FIRST_STOP_RUN_TEXT;
      expect(await trackRunHomes(a)).toEqual({});
      process.env.GATE_FIRST_STOP_RUN_TEXT = 'true';
      tech = await makeTech();
      const single = await makeCustomer(['own_home']);
      const only = await visit(single, 0, '08:00'); await visit(single, 0, '09:00');
      expect(await trackRunHomes(only)).toEqual({});
      tech = await makeTech();
      const billed = await makeCustomer(['own_home', 'family_home']);
      const [payer] = await mockPg('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
      made.payers.push(payer.id);
      const first = await visit(billed, 0, '08:00');
      const second = await visit(billed, 1, '09:00');
      expect((await trackRunHomes(first)).runHomes).toHaveLength(2);
      await mockPg('scheduled_services').where({ id: second.id }).update({ payer_id: payer.id });
      expect(await trackRunHomes(first)).toEqual({});
    });
  });
});

describe('blockAround (driving order)', () => {
  const { blockAround } = require('../services/first-stop-run');
  const stop = (id, customer, start, order = null) => ({ id, customer_id: customer, start, route_order: order });
  const ids = (rows, id) => blockAround(rows, id).map((r) => r.id);

  test('the window leads; a missing or stale route_order only breaks ties', () => {
    expect(ids([stop('b', 'c1', '09:00', 1), stop('a', 'c1', '08:00', 9), stop('x', 'c2', '10:00', 2)], 'a')).toEqual(['a', 'b']);
    expect(ids([stop('b', 'c1', '09:00'), stop('a', 'c1', '09:00', 4)], 'b')).toEqual(['a', 'b']);
  });
  test('the gap is measured from the latest planned end, and a cancelled stop does not fill it', () => {
    const at = (id, start, end, status = 'confirmed') => ({ ...stop(id, 'c1', start), end, status });
    expect(ids([at('long', '08:00', '12:00'), at('short', '08:00', '09:00'), at('next', '12:30', '13:30')], 'next')).toEqual(['long', 'short', 'next']);
    expect(ids([at('a', '08:00', '09:00'), at('off', '09:00', '10:00', 'cancelled'), at('b', '10:30', '11:30')], 'a')).toEqual(['a', 'off']);
  });
  test('a stop with no window: route_order decides when every stop has one', () => {
    expect(ids([stop('a', 'c1', '08:00', 1), stop('x', 'c2', null, 2), stop('b', 'c1', '09:00', 3)], 'a')).toEqual(['a']);
  });
  test('another customer\'s stop with neither could be anywhere: no run', () => {
    expect(ids([stop('a', 'c1', '08:00'), stop('b', 'c1', '09:00'), stop('x', 'c2', null)], 'a')).toEqual(['a']);
  });
});
