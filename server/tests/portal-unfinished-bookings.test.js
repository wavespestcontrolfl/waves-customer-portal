// The words of an unfinished-booking bell. The detection SQL, the bell
// write, the Portal tab listing and the close rules run against Postgres in portal-unfinished-bookings-postgres.test.js.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mod = require('../services/portal-unfinished-bookings');

describe('unfinished-booking bell words', () => {
  const item = (over = {}) => ({ source: mod.SOURCE_ESTIMATE_CARD, name: 'Pat Synthetic', service: 'Quarterly Pest Control', ...over });

  test('a card-step drop-off names the estimate\'s service', () => {
    const { why, action } = mod.composeWords(item());
    expect(why).toBe('Pat Synthetic opened the card step on a Quarterly Pest Control estimate and did not finish');
    expect(action).toMatch(/^Call Pat Synthetic/);
  });

  test('no service still reads', () => {
    expect(mod.composeWords(item({ service: '' })).why).toBe('Pat Synthetic opened the card step on an estimate and did not finish');
  });

  test('no name on file: the bell still rings, about a visitor', () => {
    const { why, action } = mod.composeWords(item({ name: '' }));
    expect(why).toBe('A visitor opened the card step on a Quarterly Pest Control estimate and did not finish');
    expect(action).toBe('Call a visitor: booking not finished');
  });

  test('checkout drop-off query excludes estimates that already have an open estimate_stuck bell', async () => {
    const whereRawCalls = [];
    const chain = {
      groupBy: () => chain,
      havingRaw: () => chain,
      select: () => chain,
      as: () => 'ce',
      join: () => chain,
      whereNull: () => chain,
      whereRaw: (sql) => { whereRawCalls.push(sql); return chain; },
      whereNotExists: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (resolve) => Promise.resolve([]).then(resolve),
    };
    const fakeConn = jest.fn(() => chain);
    fakeConn.from = jest.fn(() => chain);
    fakeConn.raw = jest.fn((sql) => sql);
    await mod.findDropOffPage(new Date('2026-12-06T12:00:00Z'), { conn: fakeConn });
    expect(whereRawCalls.some((sql) => /estimate_stuck:/.test(sql) && /done_at IS NULL/.test(sql))).toBe(true);
  });

  test('raiseBell re-checks open estimate_stuck bell under shared advisory lock and skips duplicate checkout bell', async () => {
    const lockCalls = [];
    const trx = jest.fn(() => {
      const q = {
        where: () => q,
        whereNull: () => q,
        whereRaw: () => q,
        first: async () => ({ id: 'existing-stuck-bell' }),
      };
      return q;
    });
    trx.raw = jest.fn(async (sql, binds) => { lockCalls.push({ sql, binds }); });
    const fakeConn = { transaction: jest.fn(async (fn) => fn(trx)) };
    const res = await mod.raiseBell({
      key: 'portal-unfinished-checkout:est-42',
      source: mod.SOURCE_ESTIMATE_CARD,
      sourceId: 'est-42',
      estimateId: 'est-42',
      dropOffAt: new Date('2026-12-06T12:00:00Z'),
      customerId: null,
      name: 'Pat Synthetic',
      phone: '9415550101',
      service: 'Pest Control',
    }, fakeConn);
    expect(res).toBeNull();
    expect(lockCalls).toContainEqual({
      sql: 'SELECT pg_advisory_xact_lock(hashtext(?))',
      binds: ['estimate-booking-bell:est-42'],
    });
  });
});
