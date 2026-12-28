// Migration 20261227190000 on real Postgres, always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('Diagnose products (real PG)', () => {
  const migration = require('../models/migrations/20261227190000_diagnose_products_hidden');
  const unverified = require('../models/migrations/20261227200000_diagnose_products_rates_unverified');
  const NAMES = migration.PRODUCTS.map(({ name }) => name);
  let db;
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    db = require('../models/db');
  });
  afterAll(async () => { if (db) await db.destroy(); });
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const added = (trx) => trx('products_catalog').whereIn('name', NAMES);

  test('all ten are added once, every one hidden from technicians and customers', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    await unverified.up(trx);
    const rows = await added(trx);
    expect(rows.map(({ name }) => name).sort()).toEqual([...NAMES].sort());
    rows.forEach((row) => expect(row).toMatchObject({
      active: true, tech_selectable: false, customer_visibility: 'internal_only', approved_for_service_report: false, approved_for_public_page: false, auto_reorder_enabled: false, label_verified_at: null, label_verified_by: null,
    }));
  }));

  test("one the office already has is left alone, a distributor's copy of the same label too", () => rolledBack(async (trx) => {
    await trx('products_catalog').insert([
      { name: 'extinguish plus', category: 'insecticide' },
      { name: 'LESCO Momentum Southern (test)', category: 'herbicide', epa_reg_number: '2217-996-10404' },
    ]);
    await migration.up(trx);
    const names = (await added(trx)).map(({ name }) => name);
    expect(names).toHaveLength(8);
    expect(names).not.toContain('Extinguish Plus');
    expect(names).not.toContain('Avenue South Broadleaf Herbicide');
  }));

  test('a row the office has verified since keeps its stamp', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await trx('products_catalog').where({ name: 'Extinguish Plus' }).update({ label_verified_by: 'office' });
    await unverified.up(trx);
    expect(await trx('products_catalog').where({ name: 'Extinguish Plus' }).first('label_verified_at', 'label_verified_by')).toEqual({ label_verified_at: expect.any(Date), label_verified_by: 'office' });
  }));
});
