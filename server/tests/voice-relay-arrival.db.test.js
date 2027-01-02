/**
 * What the phone agent is told when a caller asks how far out we are (relay-arrival.js), read from live Postgres through the real
 * tool, route and GPS readers. Only Google's drive time is a stand-in. Rows are this run's own, inside a transaction undone at the end.
 */
let mockTrx;
jest.mock('../models/db', () => {
  const actual = jest.requireActual('../models/db');
  return new Proxy(actual, {
    apply: (target, self, args) => (mockTrx || target)(...args),
    get: (target, key) => (mockTrx || target)[key],
  });
});
jest.mock('../services/bouncie', () => ({ ...jest.requireActual('../services/bouncie'), calculateETAFromCoords: jest.fn() }));
const bouncie = require('../services/bouncie');
const { testPhone } = require('./helpers/test-phone');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
const GATES = ['GATE_VOICE_ARRIVAL_TIME', 'GATE_SMS_ARRIVAL_TIME', 'GATE_SMS_REAL_ANSWERS', 'GATE_STOPS_AWAY', 'VOICE_RELAY_CONTEXT_ENABLED'];

maybeDescribe('the phone agent says when we will be there (live Postgres)', () => {
  const saved = Object.fromEntries(GATES.map((key) => [key, process.env[key]]));
  // 9:30 AM in Florida, on a day no other test books.
  const NOW = new Date('2031-01-16T14:30:00Z');
  const ago = (minutes) => new Date(NOW.getTime() - minutes * 60000);
  const HOME = { lat: 27.4, lng: -82.5 };
  const TRUCK = { lat: 27.48, lng: -82.45 };
  const ONE_TIME = /We should be there around \d{1,2}:\d{2} [AP]M\./;
  let db;

  beforeAll(async () => {
    db = jest.requireActual('../models/db');
    mockTrx = await db.transaction();
    jest.useFakeTimers({ now: NOW, doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
  });
  afterAll(async () => {
    jest.useRealTimers();
    await mockTrx?.rollback();
    await db?.destroy();
    GATES.forEach((key) => { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; });
  });
  beforeEach(() => {
    GATES.forEach((key) => { process.env[key] = 'true'; });
    bouncie.calculateETAFromCoords.mockResolvedValue({ etaMinutes: 12, distanceMiles: 6, source: 'google' });
  });

  const add = async (table, fields) => (await mockTrx(table).insert(fields).returning('*'))[0];
  const person = (last) => add('customers', { first_name: 'Sample', last_name: last, phone: testPhone(), address_line1: '1 Sample St', city: 'Bradenton', state: 'FL', zip: '34203' });
  // A technician who finished a stop five minutes ago, and the caller's visit next.
  async function callerWith(visit, seen = ago(1)) {
    const tech = await add('technicians', { name: 'Sample Tech' });
    await add('tech_status', { tech_id: tech.id, status: 'idle', ...TRUCK, location_updated_at: seen });
    const base = { technician_id: tech.id, scheduled_date: '2031-01-16', service_type: 'Pest Control', ...HOME };
    const [before, caller] = [await person('Before'), await person('Caller')];
    await add('scheduled_services', { ...base, customer_id: before.id, status: 'completed', completed_at: seen, window_start: '08:00', window_end: '09:00', route_order: 1 });
    await add('scheduled_services', { ...base, customer_id: caller.id, status: 'confirmed', window_start: '09:00', window_end: '10:00', route_order: 2, track_view_token: caller.id.replace(/-/g, ''), track_token_expires_at: new Date('2031-02-01T00:00:00Z'), ...visit });
    return caller.id;
  }
  const ask = (customerId, tier = 'full') => require('../services/voice-agent/relay-tools').executeTool('get_today_eta', {}, { customerId, customerTier: tier, callerAttested: tier === 'full' });
  const DRIVING = { status: 'en_route', track_state: 'en_route', en_route_at: ago(5) };

  it('before the drive, gives the time worked out from the truck and the stops before', async () => {
    const said = await ask(await callerWith({}));
    expect(said).toMatch(ONE_TIME);
    expect(said).not.toMatch(/window only|has not started/);
    expect(bouncie.calculateETAFromCoords).not.toHaveBeenCalled();
  });

  it('on the drive, gives the live minutes', async () => {
    expect(await ask(await callerWith(DRIVING))).toContain('ARRIVAL: "Your technician is on the way and should be there in about 12 minutes."');
  });

  it('gives the window, and no time, when the truck was not seen lately or Google has no drive time', async () => {
    const lost = await ask(await callerWith({}, ago(40)));
    expect(lost).toMatch(/Give the window only/);
    expect(lost).not.toMatch(/ARRIVAL:/);
    bouncie.calculateETAFromCoords.mockResolvedValue({ etaMinutes: 9, source: 'haversine' });
    // Another place, so the minutes kept from the test before are not read.
    const guess = await ask(await callerWith({ ...DRIVING, lat: 27.3, lng: -82.4 }));
    expect(guess).toMatch(/EN ROUTE right now/);
    expect(guess).not.toMatch(/ARRIVAL:|minutes/);
  });

  it.each(GATES.filter((key) => key.startsWith('GATE_')))('says what it said before with %s off, and asks Google nothing', async (key) => {
    delete process.env[key];
    expect(await ask(await callerWith({}))).toMatch(/Give the window only/);
    bouncie.calculateETAFromCoords.mockClear();
    expect(await ask(await callerWith(DRIVING))).toMatch(/EN ROUTE right now/);
    expect(bouncie.calculateETAFromCoords).not.toHaveBeenCalled();
  });

  it('tells a caller from another number nothing about today', async () => {
    const said = await ask(await callerWith(DRIVING), 'redacted');
    expect(said).toMatch(/only available for the account the caller's own phone number matches/);
    expect(said).not.toMatch(/ARRIVAL:|12 minutes|EN ROUTE/);
  });

  it('never gives a time to the older bridge, whose speech check would refuse it', async () => {
    const said = await require('../services/voice-agent/relay-visit').todayEtaText(await callerWith(DRIVING), { tier: 'full', arrivalTime: false });
    expect(said).not.toMatch(/ARRIVAL:/);
  });
});
