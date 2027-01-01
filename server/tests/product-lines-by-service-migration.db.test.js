// Migration 20270101040000 on real Postgres, inside a transaction that is always rolled back.
const { resolveProductUseSites } = require('../services/product-use-rates');

const SKIP = !process.env.DATABASE_URL;
const NUTRIROOT = 'Arborjet NUTRIROOT 1 gal';
const IMAJET = 'Arborjet Ima-Jet 10';
const POLYZONE = 'Suspend Polyzone';
const CARTRIDGE = 'Advance Termite Inspection Cartridge (TIC)';
const NAMES = [NUTRIROOT, IMAJET, POLYZONE, CARTRIDGE];

(SKIP ? describe.skip : describe)('products move to the service that uses them (real PG)', () => {
  const migration = require('../models/migrations/20270101040000_product_lines_by_service');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("name || ' (set aside)'") });
      const add = (name, lines, extra = {}) => trx('products_catalog').insert({ name, category: 'fertilizer', active: true, service_lines: lines && JSON.stringify(lines), ...extra });
      await add(NUTRIROOT, ['lawn'], { default_rate: '1.25-1.5', default_unit: 'fl_oz/gal', label_verified_at: new Date() });
      await add(IMAJET, ['tree_shrub']);
      await add(POLYZONE, ['pest', 'lawn']);
      await add(CARTRIDGE, null);
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const lines = async (trx) => Object.fromEntries((await trx('products_catalog').whereIn('name', NAMES).select('name', 'service_lines')).map((row) => [row.name, row.service_lines]));

  test('each goes to its service; what the office already changed stays; a second run changes nothing', () => rolledBack(async (trx) => {
    await migration.up(trx);
    const after = { [NUTRIROOT]: ['lawn', 'tree_shrub'], [IMAJET]: ['palm'], [POLYZONE]: ['pest', 'lawn'], [CARTRIDGE]: ['termite'] };
    expect(await lines(trx)).toEqual(after);
    await migration.up(trx);
    expect(await lines(trx)).toEqual(after);
  }));

  test('NutriRoot keeps its lawn rate, and a tree and shrub visit still gets none', () => rolledBack(async (trx) => {
    const product = () => trx('products_catalog').where({ name: NUTRIROOT }).first();
    const rate = (row, serviceLine) => {
      const { defaultSite } = resolveProductUseSites(row, { serviceLine });
      return defaultSite && [defaultSite.rateMin, defaultSite.rateMax, defaultSite.defaultRate, defaultSite.unit, defaultSite.basis];
    };
    const before = await product();
    expect(rate(before, 'lawn')).toEqual([1.25, 1.5, 1.25, 'fl oz', 'per_gallon']);
    await migration.up(trx);
    const after = await product();
    expect([rate(after, 'lawn'), rate(after, 'tree_shrub')]).toEqual([rate(before, 'lawn'), null]);
  }));
});
