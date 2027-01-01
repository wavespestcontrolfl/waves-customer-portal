// Round 2 of the 9-visit plan at Dimension's label rate (migration 20261228070000, owner 2026-12-28), on the migrated database inside a
// transaction that is rolled back. 20270101080000 later put Stonewall in these rows (lawn-v13-cheaper-spring-products.db.test.js), so each
// test first names them Dimension again. Skips without DATABASE_URL; CI runs it.
const SKIP = !process.env.DATABASE_URL;
const migration = require('../models/migrations/20261228070000_lawn_v13_round2_dimension_label_rate');
const { STONEWALL } = require('../models/migrations/20270101080000_lawn_v13_cheaper_spring_products');
const { DIMENSION, APRIL_WINDOW } = require('../models/migrations/20261006150000_lawn_v13_april_9x_branch');

(SKIP ? describe.skip : describe)('round 2 Dimension at the label rate', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => {
    trx = await db.transaction();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const april = trx('lawn_protocol_windows').where({ window_key: APRIL_WINDOW }).select('id');
    await trx('lawn_protocol_products').whereIn('lawn_protocol_window_id', april).where({ product_name: STONEWALL }).update({ product_name: DIMENSION });
  });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  const rows = () => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .where({ 'w.window_key': APRIL_WINDOW, 'p.product_name': DIMENSION }).orderBy('p.id').select('p.*');
  const audits = async () => (await trx('lawn_protocol_audit_log').where({ action: migration.ACTION })).length;
  const put = (row, gates, values) => trx('lawn_protocol_products').where({ id: row.id }).update({ ...values, gates: JSON.stringify({ ...row.gates, ...gates }) });

  test('every 9-visit April row states 4.04 lb and 0.73 lb N after the migrations, and keeps its other gates', async () => {
    const all = await rows();
    expect(all.length).toBeGreaterThan(0);
    for (const row of all) {
      expect([Number(row.rate_per_1000), row.rate_unit]).toEqual([4.04, 'lb']);
      expect(row.gates).toMatchObject({ targetN: '0.73 lb N/1000', targetK2O: '0.4 lb K2O/1000', planVisitsPerYear: 9, northPortBlocked: true, blackoutSensitive: true });
    }
  });

  test('a row someone changed is kept, the others are raised, and a second run writes nothing', async () => {
    const [edited, ...others] = await rows();
    await put(edited, { targetN: '0.6 lb N/1000' }, { rate_per_1000: null, rate_unit: 'lb_n' });
    for (const row of others) await put(row, { targetN: '0.5 lb N/1000' }, { rate_per_1000: null, rate_unit: 'lb_n' });
    const logged = await audits();
    await migration.up(trx);
    const [kept, ...raised] = await rows();
    expect([kept.rate_per_1000, kept.rate_unit, kept.gates.targetN]).toEqual([null, 'lb_n', '0.6 lb N/1000']);
    expect(raised.map((row) => [Number(row.rate_per_1000), row.rate_unit, row.gates.targetN])).toEqual(others.map(() => [4.04, 'lb', '0.73 lb N/1000']));
    expect(await audits()).toBe(logged + others.length);
    await migration.up(trx);
    expect(await audits()).toBe(logged + others.length);
  });
});
