// Migration 20261222010000 on real Postgres (owner 2026-12-21: 1 g of Antapex a quarterly visit, not the 10 g of a full gallon).
// Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('quarterly pest Antapex 1 g migration (real PG)', () => {
  const SERVICE_TYPE = 'Quarterly Pest Control';
  const NOTE = 'Regular quarterly pest COGS recipe (2026-12-02 audit): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';
  const RECIPE = [
    ['Taurus SC', 1.6, 'fl_oz'], ['LESCO Crosscheck Plus', 2.5, 'fl_oz'], ['Atticus Antapex WSG', 10, 'g'], ['LESCO 90/10 Nonionic Surfactant', 0.25, 'fl_oz'],
  ];
  const migration = require('../models/migrations/20261222010000_quarterly_pest_antapex_one_gram');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const productId = async (trx, name) => {
    const found = await trx('products_catalog').where({ name }).first('id');
    if (found) return found.id;
    const [row] = await trx('products_catalog').insert({ name, category: 'insecticide' }).returning('id');
    return row.id;
  };
  const seed = async (trx, notes) => {
    await trx('service_product_usage').where({ service_type: SERVICE_TYPE }).del();
    for (const [name, usage_amount, usage_unit] of RECIPE) {
      await trx('service_product_usage').insert({ service_type: SERVICE_TYPE, product_id: await productId(trx, name), usage_amount, usage_unit, notes });
    }
  };
  const read = async (trx) => {
    const rows = await trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id')
      .where('u.service_type', SERVICE_TYPE).select('p.name', 'u.usage_amount', 'u.notes');
    return { amounts: Object.fromEntries(rows.map((r) => [r.name, Number(r.usage_amount)])), notes: [...new Set(rows.map((r) => r.notes))] };
  };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test('only Antapex changes, the note says so, and down puts the 10 g recipe back', () => rolledBack(async (trx) => {
    await seed(trx, NOTE);
    const before = await read(trx);
    await migration.up(trx);
    const after = await read(trx);
    expect(after.amounts).toEqual({ ...before.amounts, 'Atticus Antapex WSG': 1 });
    expect(after.notes).toEqual([expect.stringContaining('Antapex 1 g')]);
    await migration.down(trx);
    expect(await read(trx)).toEqual(before);
  }));

  test('a recipe that staff changed is left alone', () => rolledBack(async (trx) => {
    await seed(trx, 'Edited in the office');
    const before = await read(trx);
    await migration.up(trx);
    await migration.down(trx);
    expect(await read(trx)).toEqual(before);
  }));
});
