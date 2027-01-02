/**
 * Which estimates were handed to the customer inside a window (call-commitments.js handedOffWithin), against live
 * Postgres: each witness alone, both ends of the window, odd saved data, and how often an estimate's whole document is
 * unpacked to tell. Made-up rows, rolled back.
 */
const SKIP = !process.env.DATABASE_URL;
const { randomBytes } = require('crypto');

(SKIP ? describe.skip : describe)('estimates handed off inside a window (live Postgres)', () => {
  let trx;
  let n = 0;
  const at = (hour) => `2026-11-02T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const after = new Date(at(10));
  const until = new Date(at(14));

  const estimate = async (data, fields = {}) => {
    n += 1;
    const [row] = await trx('estimates').insert({
      customer_name: `Made Up ${n}`, customer_phone: `+1941557${String(1000 + n)}`, address: `${n} Made Up St, Parrish, FL 34219`, status: 'sent',
      source: 'admin', service_interest: 'Pest Control', estimate_data: data === undefined ? null : JSON.stringify(data), ...fields,
    }).returning('id');
    return row.id;
  };
  const delivered = (deliveryState, rest = {}) => ({ blob: 'x', ...rest, deliveryState });
  const query = (ids, end) => require('../services/call-commitments').handedOffWithin(trx('estimates').whereIn('estimates.id', ids), after, end);
  // The names of the rows that count, out of { name: id }.
  const counted = async (rows, end = until) => {
    const found = new Set(await query(Object.values(rows), end).pluck('estimates.id'));
    return Object.keys(rows).filter((name) => found.has(rows[name]));
  };

  beforeEach(async () => { trx = await require('../models/db').transaction(); });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await require('../models/db').destroy(); });

  test('each witness counts by itself', async () => {
    const anchor = await estimate(delivered({ lastDeliveredAt: at(12) }));
    const late = await estimate(delivered({ lastDeliveredAt: at(15) }));
    const inGroup = (id) => ({ groupPublishedByEstimateId: id });
    const rows = {
      last: await estimate(delivered({ lastDeliveredAt: at(12) })),
      first: await estimate(delivered({ firstDeliveredAt: at(12), lastDeliveredAt: at(20) })),
      middle: await estimate(delivered({ firstDeliveredAt: at(8), deliveredAt: [at(8), at(12), at(20)], lastDeliveredAt: at(20) })),
      group: await estimate(inGroup(anchor)),
      accepted: await estimate({}, { status: 'accepted', accepted_at: at(12) }),
      acceptedNoData: await estimate(undefined, { status: 'accepted', accepted_at: at(12) }),
      sentOnly: await estimate({}, { sent_at: at(12) }),
      manualAccept: await estimate({}, { status: 'accepted', accepted_at: at(12), price_locked_by: 'manual_accept' }),
      groupLate: await estimate(inGroup(late)),
      groupArchived: await estimate(inGroup(anchor), { archived_at: at(13) }),
      groupDeclined: await estimate(inGroup(anchor), { status: 'declined' }),
      groupLocked: await estimate(inGroup(anchor), { price_locked_at: at(13) }),
      groupUnknown: await estimate(inGroup('not-an-id')),
    };
    expect(await counted(rows)).toEqual(['last', 'first', 'middle', 'group', 'accepted', 'acceptedNoData']);
  });

  test('the window leaves out its start and takes in its end, and has no end when none is given', async () => {
    const rows = {};
    for (const hour of [9, 10, 11, 14, 15]) rows[hour] = await estimate(delivered({ lastDeliveredAt: at(hour) }));
    expect(await counted(rows)).toEqual(['11', '14']);
    expect(await counted(rows, null)).toEqual(['11', '14', '15']);
  });

  test('odd saved data never counts, never fails the read and never hides a good row', async () => {
    const rows = {
      none: await estimate(undefined),
      jsonNull: await estimate(null),
      text: await estimate('deliveryState'),
      number: await estimate(7),
      list: await estimate([{ deliveryState: { lastDeliveredAt: at(12) } }]),
      stateIsText: await estimate({ deliveryState: at(12) }),
      badTimes: await estimate(delivered({ lastDeliveredAt: '2026-02-31T12:00:00Z', firstDeliveredAt: 'soon', deliveredAt: at(12) })),
      oneGoodTime: await estimate(delivered({ deliveredAt: ['soon', null, at(12)] })),
    };
    expect(await counted(rows)).toEqual(['oneGoodTime']);
  });

  test('an estimate is unpacked once, not once for each thing looked at', async () => {
    const ids = [];
    // 24 KB that does not shrink, so it is stored out of line and unpacking it reads pages.
    for (let i = 0; i < 40; i += 1) ids.push(await estimate(delivered({ lastDeliveredAt: at(8), deliveredAt: [at(8)] }, { blob: randomBytes(12000).toString('hex') })));
    await trx.raw('ANALYZE estimates');
    const { sql, bindings } = query(ids, until).select('estimates.id').toSQL();
    const pages = async (text, values) => {
      const { rows } = await trx.raw(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, values);
      const plan = rows[0]['QUERY PLAN'][0].Plan;
      return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    };
    const once = await pages("SELECT length(estimate_data::text) FROM estimates WHERE id = ANY(?)", [ids]);
    expect(once).toBeGreaterThan(ids.length);
    expect(await pages(sql, bindings)).toBeLessThan(once * 3);
  });
});
