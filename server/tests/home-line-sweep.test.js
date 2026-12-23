/**
 * Home line sweep (services/home-line.js): stamps each customer's line with
 * the address key it was derived from; leaves a current stamp alone; never
 * writes while GATE_HOME_LINE is off; a row edited since the read is left
 * for the next run (compare-and-set).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const { stampHomeLines, homeLineCallerId } = require('../services/home-line');
const { addressKey } = require('../services/customer-property-address-keys');

function fakeDb(rows, { updateResult = 1 } = {}) {
  const updates = [];
  const predicates = [];
  const database = jest.fn(() => {
    const q = {
      whereNull: () => q,
      select: async () => rows,
      where: (w) => { q._id = w.id; return q; },
      whereRaw: (sql, bindings) => { predicates.push([sql, bindings]); return q; },
      update: async (patch) => { updates.push({ id: q._id, ...patch }); return updateResult; },
    };
    return q;
  });
  return { database, updates, predicates };
}

describe('stampHomeLines', () => {
  const ORIGINAL = process.env.GATE_HOME_LINE;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.GATE_HOME_LINE;
    else process.env.GATE_HOME_LINE = ORIGINAL;
  });
  const now = new Date('2026-10-02T07:05:00Z');
  const parrish = { id: 'a', address_line1: '1 A St', city: '', zip: '34219' };
  const current = { id: 'b', address_line1: '2 B St', city: 'Venice', zip: '34285' };
  current.home_line_location_id = 'venice';
  current.home_line_address_key = addressKey(current);
  const moved = { id: 'c', address_line1: '3 New Rd', city: 'Sarasota', zip: '34236', home_line_location_id: 'venice', home_line_address_key: 'old-key' };

  test('gate off: writes nothing', async () => {
    delete process.env.GATE_HOME_LINE;
    const { database, updates } = fakeDb([parrish]);
    expect(await stampHomeLines({ now, database })).toEqual({ skipped: 'gated' });
    expect(updates).toHaveLength(0);
  });

  test('stamps unstamped and moved customers, leaves a current stamp alone', async () => {
    process.env.GATE_HOME_LINE = 'true';
    const { database, updates } = fakeDb([parrish, current, moved]);
    expect(await stampHomeLines({ now, database })).toEqual({ stamped: 2, unchanged: 1, noOffice: 0, lostRace: 0 });
    expect(updates).toEqual([
      { id: 'a', home_line_location_id: 'parrish', home_line_address_key: addressKey(parrish), home_line_source: 'derived', home_line_set_at: now },
      { id: 'c', home_line_location_id: 'sarasota', home_line_address_key: addressKey(moved), home_line_source: 'derived', home_line_set_at: now },
    ]);
  });

  test('an address that names no office is left unstamped (readers keep their fallbacks)', async () => {
    process.env.GATE_HOME_LINE = 'true';
    const blank = { id: 'd', address_line1: '', city: '', zip: '' };
    const outOfArea = { id: 'e', address_line1: '5 Far Rd', city: 'Orlando', zip: '32801' };
    const { database, updates } = fakeDb([blank, outOfArea, parrish]);
    expect(await stampHomeLines({ now, database })).toEqual({ stamped: 1, unchanged: 0, noOffice: 2, lostRace: 0 });
    expect(updates.map((u) => [u.id, u.home_line_location_id])).toEqual([['a', 'parrish']]);
    // …so their line stays the reader's default office (Bradenton), not a stamp.
    expect(homeLineCallerId(blank)).toBe('+19413187612');
  });

  test('a row changed since the read is counted, not overwritten', async () => {
    process.env.GATE_HOME_LINE = 'true';
    const { database } = fakeDb([parrish], { updateResult: 0 });
    expect(await stampHomeLines({ now, database })).toEqual({ stamped: 0, unchanged: 0, noOffice: 0, lostRace: 1 });
  });

  test('the compare-and-set covers every input the line is derived from', async () => {
    process.env.GATE_HOME_LINE = 'true';
    const { database, predicates } = fakeDb([parrish]);
    await stampHomeLines({ now, database });
    expect(predicates).toEqual(expect.arrayContaining(['address_line1', 'address_line2', 'city', 'zip', 'latitude', 'longitude', 'home_line_location_id', 'home_line_address_key'].map((c) => [`${c} IS NOT DISTINCT FROM ?`, [parrish[c] ?? null]])));
  });
});

describe('homeLineCallerId (calls, PR 2)', () => {
  const ORIGINAL = process.env.GATE_HOME_LINE;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.GATE_HOME_LINE;
    else process.env.GATE_HOME_LINE = ORIGINAL;
  });
  const MAIN = '+19412975749';
  const PARRISH = '+19412972817';
  const parrish = { id: 'a', address_line1: '1 A St', city: '', zip: '34219' };

  test('gate off: every call presents the main line', () => {
    delete process.env.GATE_HOME_LINE;
    expect(homeLineCallerId(parrish)).toBe(MAIN);
  });

  test('gate on: a customer whose address names an office gets that line', () => {
    process.env.GATE_HOME_LINE = 'true';
    expect(homeLineCallerId(parrish)).toBe(PARRISH);
  });

  test('gate on: a current stored stamp wins over the derived office', () => {
    process.env.GATE_HOME_LINE = 'true';
    const stamped = { ...parrish, home_line_location_id: 'venice' };
    stamped.home_line_address_key = addressKey(stamped);
    expect(homeLineCallerId(stamped)).toBe('+19412973337');
  });

  test('gate on: no customer record keeps the main line', () => {
    process.env.GATE_HOME_LINE = 'true';
    expect(homeLineCallerId(null)).toBe(MAIN);
  });

  test('gate on: a customer whose address names no office gets Bradenton (owner 2026-10-02)', () => {
    process.env.GATE_HOME_LINE = 'true';
    expect(homeLineCallerId({ id: 'lead', city: '', zip: '' })).toBe('+19413187612');
    expect(homeLineCallerId({ id: 'far', city: 'Orlando', zip: '32801' })).toBe('+19413187612');
  });
});

describe('staffTextSender (staff texts, PR 3)', () => {
  const { staffTextSender } = require('../services/home-line');
  const ORIGINAL = process.env.GATE_HOME_LINE;
  beforeEach(() => { process.env.GATE_HOME_LINE = 'true'; });
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.GATE_HOME_LINE;
    else process.env.GATE_HOME_LINE = ORIGINAL;
  });
  const MAIN = '+19412975749';
  const PARRISH = '+19412972817';
  const VENICE = '+19412973337';
  const now = new Date('2026-10-02T12:00:00Z');

  function senderDb({ lastInbound = null, customer = null } = {}) {
    const seen = {};
    const database = jest.fn((table) => {
      const q = {
        where: (...args) => { (seen[table] ||= []).push(['where', ...args]); return q; },
        whereIn: (...args) => { (seen[table] ||= []).push(['whereIn', ...args]); return q; },
        whereNull: () => q,
        modify: (fn) => { fn(q); return q; },
        whereRaw: (...args) => { (seen[table] ||= []).push(['whereRaw', ...args]); return q; },
        orderBy: () => q,
        first: async () => (table === 'sms_log' ? lastInbound : customer),
      };
      return q;
    });
    return { database, seen };
  }

  test('a text from them on a Waves line within 30 days keeps that line', async () => {
    const { database, seen } = senderDb({ lastInbound: { to_phone: VENICE }, customer: { id: 'c', zip: '34219', address_line1: '1 A St' } });
    expect(await staffTextSender({ phone: '(555) 123-4567', customerId: 'c', database, now }))
      .toEqual({ fromNumber: VENICE, reason: 'conversation' });
    // Window, direction, our customer lines only, last-10 phone match.
    expect(seen.sms_log).toEqual(expect.arrayContaining([
      ['where', 'direction', 'inbound'],
      ['where', 'created_at', '>=', new Date('2026-09-02T12:00:00Z')],
      ['whereIn', 'to_phone', expect.arrayContaining([MAIN, PARRISH, VENICE])],
      ['whereRaw', expect.stringContaining('= ANY'), [['15551234567', '5551234567']]],
    ]));
  });

  test('an international number matches only on its full digits', async () => {
    const { database, seen } = senderDb({ customer: null });
    await staffTextSender({ phone: '+447700900123', database, now });
    expect(seen.sms_log).toEqual(expect.arrayContaining([
      ['whereRaw', expect.stringContaining('= ANY'), [['447700900123']]],
    ]));
  });

  test('no recent conversation: the customer home line', async () => {
    const { database } = senderDb({ customer: { id: 'c', zip: '34219', address_line1: '1 A St' } });
    expect(await staffTextSender({ phone: '+15551234567', customerId: 'c', database, now }))
      .toEqual({ fromNumber: PARRISH, reason: 'home_line' });
  });

  test("a technician's own line: a recent text to it or an office keeps that line, a new text leaves from it", async () => {
    const OWN = '+15555550100';
    const customer = { id: 'c', zip: '34219', address_line1: '1 A St' };
    const fresh = senderDb({ customer });
    const ask = (database) => staffTextSender({ phone: '+15551234567', customerId: 'c', includeHubTracking: false, ownLine: OWN, database, now });
    expect(await ask(fresh.database)).toEqual({ fromNumber: OWN, reason: 'own_line' });
    expect(fresh.seen.sms_log).toEqual(expect.arrayContaining([['whereIn', 'to_phone', expect.arrayContaining([MAIN, OWN])]]));
    expect(await ask(senderDb({ lastInbound: { to_phone: VENICE }, customer }).database)).toEqual({ fromNumber: VENICE, reason: 'conversation' });
  });

  test('no customer record: main; a customer whose address names no office: Bradenton', async () => {
    expect(await staffTextSender({ phone: '+15551234567', database: senderDb().database, now }))
      .toEqual({ fromNumber: MAIN, reason: 'main' });
    expect(await staffTextSender({ phone: '+15551234567', customerId: 'c', database: senderDb({ customer: { id: 'c', city: '', zip: '' } }).database, now }))
      .toEqual({ fromNumber: '+19413187612', reason: 'home_line' });
  });

  test('office replies keep hub website-only, GBP, and paid SMS lines; spokes stay excluded and techs keep office/main only', async () => {
    const WEB_ONLY = '+19412542617';
    const GBP_SRQ = '+19414910407';
    const PAID_GOOGLE = '+19412691697';
    const SPOKE_BRADENTON = '+19413265011';

    const { database, seen } = senderDb({ lastInbound: { to_phone: WEB_ONLY } });
    expect(await staffTextSender({ phone: '+19415550199', database, now }))
      .toEqual({ fromNumber: WEB_ONLY, reason: 'conversation' });

    const whereInLines = seen.sms_log.find(([op, col]) => op === 'whereIn' && col === 'to_phone')[2];
    expect(whereInLines).toEqual(expect.arrayContaining([MAIN, PARRISH, VENICE, WEB_ONLY, GBP_SRQ, PAID_GOOGLE]));
    expect(whereInLines).not.toContain(SPOKE_BRADENTON);

    const tech = senderDb({ lastInbound: null });
    await staffTextSender({ phone: '+19415550199', includeHubTracking: false, database: tech.database, now });
    const techLines = tech.seen.sms_log.find(([op, col]) => op === 'whereIn' && col === 'to_phone')[2];
    expect(techLines).toEqual(expect.arrayContaining([MAIN, PARRISH, VENICE]));
    expect(techLines).not.toContain(WEB_ONLY);
    expect(techLines).not.toContain(GBP_SRQ);
  });
});
