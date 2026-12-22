// Migration 20261222020000 on real Postgres (owner 2026-12-21: 1 g of Antapex a quarterly visit, not the 10 g of a full gallon).
// Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('quarterly pest Antapex 1 g migration (real PG)', () => {
  const SERVICE_TYPE = 'Quarterly Pest Control';
  const NOTE = 'Regular quarterly pest COGS recipe (2026-12-02 audit): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex 10 g + Surfactant 0.25 fl oz.';
  const RECIPE = [
    ['Taurus SC', 1.6, 'fl_oz', true], ['LESCO Crosscheck Plus', 2.5, 'fl_oz', true], ['Atticus Antapex WSG', 10, 'g', true],
    ['LESCO 90/10 Nonionic Surfactant', 0.25, 'fl_oz', false],
  ];
  const migration = require('../models/migrations/20261222020000_quarterly_pest_antapex_one_gram_recipe');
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
    for (const [name, usage_amount, usage_unit, is_primary] of RECIPE) {
      await trx('service_product_usage').insert({ service_type: SERVICE_TYPE, product_id: await productId(trx, name), usage_amount, usage_unit, is_primary, notes });
    }
  };
  const read = async (trx) => {
    const rows = await trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id')
      .where('u.service_type', SERVICE_TYPE).select('p.name', 'u.usage_amount', 'u.notes', 'u.usage_unit', 'u.usage_per_1000sf', 'u.is_primary').orderBy('p.name');
    return { amounts: Object.fromEntries(rows.map((r) => [r.name, Number(r.usage_amount)])), notes: [...new Set(rows.map((r) => r.notes))], rows };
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
    // One audit record each way, with the whole recipe before and after.
    const events = await trx('audit_log').where('action', 'like', 'migration:20261222020000:%').orderBy('created_at').orderBy('action').select('action', 'metadata');
    const antapex = (rows) => Number(rows.find((r) => r.name === 'Atticus Antapex WSG').usage_amount);
    expect(events.map((e) => [e.action, antapex(e.metadata.before), antapex(e.metadata.after), e.metadata.before.length])).toEqual([
      ['migration:20261222020000:antapex_one_gram', 10, 1, 4],
      ['migration:20261222020000:antapex_one_gram_rollback', 1, 10, 4],
    ]);
  }));

  test('a recipe that staff changed is left alone', () => rolledBack(async (trx) => {
    await seed(trx, 'Edited in the office');
    const before = await read(trx);
    await migration.up(trx);
    await migration.down(trx);
    expect(await read(trx)).toEqual(before);
  }));

  // The office edits one field at a time and the note can stay as it was (PUT /service-usage/:id).
  test.each([
    ['another amount', 'Taurus SC', { usage_amount: 2 }],
    ['another unit', 'LESCO Crosscheck Plus', { usage_unit: 'ml' }],
    ['an amount per 1,000 sq ft', 'LESCO Crosscheck Plus', { usage_per_1000sf: 0.5 }],
    ['another main product', 'LESCO 90/10 Nonionic Surfactant', { is_primary: true }],
    ['another product', 'Taurus SC', { swap: 'Synthetic Termiticide' }],
  ])('the note is unchanged but a row has %s: up and down both leave it alone', (_, name, { swap, ...edit }) => rolledBack(async (trx) => {
    const edited = async (work) => {
      await trx('service_product_usage').where({ service_type: SERVICE_TYPE, product_id: await productId(trx, name) })
        .update(swap ? { product_id: await productId(trx, swap) } : edit);
      const before = await read(trx);
      await work(trx);
      expect(await read(trx)).toEqual(before);
    };
    await seed(trx, NOTE);
    await edited(migration.up);
    await seed(trx, NOTE);
    await migration.up(trx);
    await edited(migration.down);
  }));
});
