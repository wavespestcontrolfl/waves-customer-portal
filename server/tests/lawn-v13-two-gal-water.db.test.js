// 2 gal of water per 1,000 sq ft (migration 20261228020000, owner 2026-12-28), on the migrated database inside a transaction that is
// rolled back. Skips without DATABASE_URL; CI runs it.
const SKIP = !process.env.DATABASE_URL;
const migration = require('../models/migrations/20261228020000_lawn_v13_two_gal_water');
const { V13_VERSION, NAMES: N } = require('../models/migrations/20261005120000_lawn_protocol_v13_staged');

(SKIP ? describe.skip : describe)('v13 rows at 2 gal per 1,000 sq ft', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => { trx = await db.transaction(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  const rows = () => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id').join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id')
    .where('l.version', V13_VERSION).orderBy('p.id').select('p.*');
  const retired = (row) => row.gates?.retired === true;
  const ours = (row) => migration.PRODUCTS.includes(row.product_name);
  const audits = async () => (await trx('lawn_protocol_audit_log').where({ action: migration.ACTION })).length;
  const setAll = (gallons) => trx('lawn_protocol_products').whereIn('product_name', migration.PRODUCTS).update({ carrier_gal_per_1000: gallons });

  test('every live row of the four is at 2 after the migrations, and Celsius keeps 1 alone and 2 in the Certainty mix', async () => {
    const all = await rows();
    for (const name of migration.PRODUCTS) {
      const live = all.filter((row) => row.product_name === name && !retired(row));
      // Tetrino left the program on 2027-01-01 (migration 20270101090000), so it has no live row.
      const gallons = name === N.TET ? [] : [2];
      expect([name, ...new Set(live.map((row) => Number(row.carrier_gal_per_1000)))]).toEqual([name, ...gallons]);
    }
    const mixed = new Set(all.filter((row) => row.product_name === N.CER && !retired(row)).map((row) => row.lawn_protocol_window_id));
    for (const row of all.filter((one) => one.product_name === N.CEL && !retired(one))) {
      expect(Number(row.carrier_gal_per_1000)).toBe(mixed.has(row.lawn_protocol_window_id) ? 2 : 1);
    }
  });

  test('only a live row at 1 changes: a retired row, another number and every other product stay; a second run writes nothing', async () => {
    await setAll(1);
    const before = await rows();
    const kept = before.find((row) => ours(row) && !retired(row));
    await trx('lawn_protocol_products').where({ id: kept.id }).update({ carrier_gal_per_1000: 3 });
    const logged = await audits();
    await migration.up(trx);
    const after = await rows();
    for (const [i, row] of after.entries()) {
      const was = before[i];
      const want = row.id === kept.id ? 3 : ours(row) && !retired(row) ? 2 : Number(was.carrier_gal_per_1000);
      expect([row.product_name, Number(row.carrier_gal_per_1000), row.rate_per_1000]).toEqual([row.product_name, want, was.rate_per_1000]);
    }
    expect(before.some((row) => ours(row) && retired(row))).toBe(true);
    const written = await audits();
    expect(written).toBeGreaterThan(logged);
    await migration.up(trx);
    expect(await audits()).toBe(written);
  });
});
