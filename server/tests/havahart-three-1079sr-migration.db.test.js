// Migration 20261228000000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('three Havahart 1079SR traps (real PG)', () => {
  const migration = require('../models/migrations/20261228000000_havahart_three_1079sr');
  const { productThumb } = require('../services/product-thumbs');
  const ONE = 'Havahart 1079SR large live trap #1';
  const TWO = 'Havahart 1079SR large live trap #2';
  const THREE = 'Havahart 1079SR large live trap #3';
  const OTHERS = ['Havahart 1085 large live trap', 'Havahart 1085 large live trap #2'];
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('equipment').whereILike('name', '%havahart%').update({ name: 'Renamed for this test' });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(() => db.destroy());

  const item = async (name, extra) => (await trx('equipment').insert({ name, category: 'tool', status: 'active', ...extra }).returning('*'))[0];
  const traps = () => trx('equipment').whereILike('name', '%havahart%').orderBy('name')
    .select('name', 'status', 'make', 'purchase_price', 'current_hours', trx.raw("to_char(purchase_date, 'YYYY-MM-DD') as bought"));

  test('two of each become three dated 1079SR, once', async () => {
    for (const name of [ONE, TWO]) await item(name, { make: 'Havahart', purchase_price: 50 });
    for (const name of OTHERS) await item(name);
    await migration.up(trx);
    await migration.up(trx);
    const rows = await traps();
    expect(rows.filter((r) => r.status === 'active').map((r) => [r.name, r.bought])).toEqual([ONE, TWO, THREE].map((n) => [n, '2025-08-07']));
    expect(rows.filter((r) => r.status === 'retired').map((r) => r.name)).toEqual(OTHERS);
    expect(rows.find((r) => r.name === THREE)).toMatchObject({ make: 'Havahart', purchase_price: null, current_hours: null });
    expect(productThumb(THREE)).toBe(productThumb(ONE));
  });

  test('a date already on file and a 1085 with an open truck check alert stay', async () => {
    await item(ONE, { purchase_date: '2024-01-02' });
    await item(TWO);
    const reported = await item(OTHERS[0]);
    await trx('maintenance_alerts').insert({ equipment_id: reported.id, alert_type: 'tool_missing', severity: 'high', title: 'Missing', status: 'new' });
    await migration.up(trx);
    const rows = await traps();
    expect(rows.find((r) => r.name === ONE).bought).toBe('2024-01-02');
    expect(rows.find((r) => r.name === OTHERS[0]).status).toBe('active');
  });

  test('a count that already changed gets no extra trap', async () => {
    for (const name of [ONE, TWO, THREE]) await item(name);
    await migration.up(trx);
    expect(await traps()).toHaveLength(3);
  });
});
