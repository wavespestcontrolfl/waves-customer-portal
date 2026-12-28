// Migration 20261228013500 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('Milwaukee items from the owner\'s video (real PG)', () => {
  const migration = require('../models/migrations/20261228013500_owner_video_milwaukee_items');
  const MARKER = 'Milwaukee INKZALL marker, black, fine point';
  const ADAPTER = 'Milwaukee Shockwave right angle drill adapter';
  const DRIVER = 'Milwaukee magnetic nut driver with bit holder';
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('equipment').whereRaw('name ~* ?', ['inkzall|marker|right.?angle|nut.?driver']).update({ name: 'Renamed for this test' });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(() => db.destroy());
  const names = () => trx('equipment').whereRaw('name ~* ?', ['marker|adapter|nut.?driver']).orderBy('name').pluck('name');

  test('missing items are added once', async () => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await names()).toEqual([MARKER, DRIVER, ADAPTER].sort());
    expect(await trx('equipment').where({ name: MARKER }).first('model', 'purchase_price', 'current_hours'))
      .toEqual({ model: '48-22-3100', purchase_price: null, current_hours: null });
  });

  test('items already on the list are not added again', async () => {
    await trx('equipment').insert([ADAPTER, DRIVER].map((name) => ({ name, category: 'tool', status: 'active' })));
    await migration.up(trx);
    expect((await names()).sort()).toEqual([MARKER, DRIVER, ADAPTER].sort());
  });
});
