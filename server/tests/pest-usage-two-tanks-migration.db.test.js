// Migrations 20261223050000 and 20261224120000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('pest cost lists hold the two-tank visit (real PG)', () => {
  const migration = require('../models/migrations/20261223050000_pest_usage_two_tanks');
  const keepNotes = require('../models/migrations/20261224120000_pest_usage_keep_office_notes');
  const CROSSCHECK = 'LESCO Crosscheck Plus', SURFACTANT = 'LESCO 90/10 Nonionic Surfactant', ANTAPEX = 'Atticus Antapex WSG', TAURUS = 'Taurus SC';
  const TYPES = ['Quarterly Pest Control', 'Bi-Monthly Pest Control', 'Monthly Pest Control'];
  const BEFORE = [[ANTAPEX, 1, 'g'], [SURFACTANT, 0.25, 'fl_oz'], [CROSSCHECK, 2.5, 'fl_oz']];
  const RECIPE_NOTE = 'Regular quarterly pest COGS recipe (owner 2026-12-21): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex 1 g + Surfactant 0.25 fl oz.';
  const VISIT_NOTE = 'Regular pest visit (owner 2026-12-22): Crosscheck 2.5 fl oz + Surfactant 0.25 fl oz + Antapex 1 g. Taurus SC is on Quarterly only.';
  const AFTER = { [ANTAPEX]: '1 g', [SURFACTANT]: '0.125 fl_oz', [CROSSCHECK]: '1.25 fl_oz' };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const productId = async (trx, name) => {
    const found = await trx('products_catalog').where({ name, active: true }).first('id');
    if (found) return found.id;
    return (await trx('products_catalog').insert({ name, category: 'insecticide', active: true }).returning('id'))[0].id;
  };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('service_product_usage').whereIn('service_type', TYPES).del();
      for (const type of TYPES) {
        for (const [name, usage_amount, usage_unit] of type === TYPES[0] ? [...BEFORE, [TAURUS, 1.6, 'fl_oz']] : BEFORE) {
          await trx('service_product_usage').insert({ service_type: type, product_id: await productId(trx, name), usage_amount, usage_unit,
            is_primary: name !== SURFACTANT, notes: type === TYPES[0] ? RECIPE_NOTE : VISIT_NOTE });
        }
      }
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const list = async (trx, type) => Object.fromEntries((await trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id')
    .where('u.service_type', type).select('p.name', 'u.usage_amount', 'u.usage_unit')).map((r) => [r.name, `${Number(r.usage_amount)} ${r.usage_unit}`]));

  test('each list takes the new amounts once, with one audit event each', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await migration.up(trx);
    expect(await list(trx, TYPES[0])).toEqual({ ...AFTER, [TAURUS]: '0.292 fl_oz' });
    expect(await list(trx, TYPES[1])).toEqual(AFTER);
    expect(await list(trx, TYPES[2])).toEqual(AFTER);
    expect(await trx('audit_log').where('action', 'migration:20261223050000:usage').whereRaw('created_at = now()')).toHaveLength(3);
  }));

  test('a list the office changed is kept', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: TYPES[1], usage_amount: 2.5 }).update({ usage_amount: 2 });
    await migration.up(trx);
    expect(await list(trx, TYPES[1])).toEqual({ [ANTAPEX]: '1 g', [SURFACTANT]: '0.25 fl_oz', [CROSSCHECK]: '2 fl_oz' });
  }));

  const rows = (trx, type) => trx('service_product_usage').where({ service_type: type }).orderBy('id');
  const runBoth = async (trx) => { await migration.up(trx); await keepNotes.up(trx); };

  test('lists nobody edited keep the new amounts after the second migration', () => rolledBack(async (trx) => {
    await runBoth(trx);
    expect(await list(trx, TYPES[0])).toEqual({ ...AFTER, [TAURUS]: '0.292 fl_oz' });
    expect(await list(trx, TYPES[1])).toEqual(AFTER);
    expect(await list(trx, TYPES[2])).toEqual(AFTER);
  }));

  test.each([['note', { notes: 'Office: use the small jug' }], ['cleared note', { notes: null }], ['main product mark', { is_primary: false }]])(
    'a list whose %s the office changed goes back exactly as it was', (_label, edit) => rolledBack(async (trx) => {
      await trx('service_product_usage').where({ service_type: TYPES[1], usage_amount: 2.5 }).update(edit);
      const before = await rows(trx, TYPES[1]);
      await runBoth(trx);
      await keepNotes.up(trx);
      expect(await rows(trx, TYPES[1])).toEqual(before);
      expect(await list(trx, TYPES[2])).toEqual(AFTER);
      expect(await trx('audit_log').where('action', 'migration:20261224120000:usage').whereRaw('created_at = now()')).toHaveLength(1);
    }));

  test('a list changed again after the first migration is left alone', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: TYPES[1], usage_amount: 2.5 }).update({ notes: 'Office note' });
    await migration.up(trx);
    await trx('service_product_usage').where({ service_type: TYPES[1], usage_amount: 1.25 }).update({ usage_amount: 1.5 });
    await keepNotes.up(trx);
    expect(await list(trx, TYPES[1])).toEqual({ ...AFTER, [CROSSCHECK]: '1.5 fl_oz' });
  }));
});
