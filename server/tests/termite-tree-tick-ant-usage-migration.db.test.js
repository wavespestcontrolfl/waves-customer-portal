// Migration 20261222110000 on real Postgres. Runs inside a transaction that is always rolled back.
// Audit rows are counted by this transaction's now(): a migrated database already holds the migration's own.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('termite, tree, tick and ant usage match the protocols (real PG)', () => {
  const migration = require('../models/migrations/20261222110000_termite_tree_tick_ant_usage');
  const keepProducts = require('../models/migrations/20261222170000_usage_lists_keep_office_products');
  const STATION_NOTE = 'Loaded station (2 cartridges included) — 1 per 15 linear ft perimeter (Trelona label default; engine spacingFt). Replacement cartridges are costed per station by the pricing engine, not here.';
  const PALM = 'LESCO 8-0-12 Palm & Tropical Ornamental Fertilizer (#511542)';
  const SUMMER_PALM = 'LESCO 0-0-16 Palm & Tropical Ornamental Fertilizer (#510513)';
  const SEEDED = [
    ['Foam Drill Treatment', 'Termidor Foam', 1, 'can', null, true, 'Drill & foam injection — $39.08/can, 1-4 cans per job'],
    ['Termite Foam Drill', 'Termidor Foam', 1, 'can', null, true, 'Localized foam drill or void treatment; not a whole-structure protection proxy.'],
    ['Bora-Care Treatment', 'Bora-Care', 1, 'gal', 3.64, true, 'Wood treatment — $91.98/gal, 275 sqft coverage per gal'],
    ['Termite Wood Treatment', 'Bora-Care', 1, 'gal', 3.64, true, 'Bora-Care accessible wood treatment; cost scales by treatable sqft.'],
    ['Termite Bait', 'Trelona ATBS', 1, 'station', null, true, STATION_NOTE],
    ['Termite Bait', 'Trelona ATBS Bait Station', 1, 'station', null, true, STATION_NOTE],
    ['Liquid Termite Perimeter', 'Termidor SC', 1, 'bottle', 0.8, true, 'Liquid perimeter/trench-and-rod COGS proxy; final volume must follow label and diagram.'],
    ['Pre-Slab Termidor', 'Termidor SC', 1, 'bottle', 0.8, true, 'Pre-construction soil treatment — $152.10/78oz bottle, 1250 sqft coverage'],
    ['Tree & Shrub', 'Dominion 2L', 1, 'oz', null, true, 'Systemic insecticide — root drench for scale/whitefly'],
    ['Tree & Shrub', 'Headway G', 3, 'lb', 3, false, 'Granular fungicide for ornamental beds'],
  ];
  const PRODUCTS = [...new Set(SEEDED.map((row) => row[1])), 'Snapshot 2.5TG', PALM, SUMMER_PALM, 'LESCO Crosscheck Plus', 'Tekko Pro IGR',
    'Atticus Antapex WSG', 'Advion Ant Bait Gel', 'Taurus SC'];
  const TYPES = [...new Set(SEEDED.map((row) => row[0])), 'Tick Control', 'Ant Service'];
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const ids = {};
      for (const name of PRODUCTS) {
        const found = await trx('products_catalog').where({ name, active: true }).first('id');
        ids[name] = found ? found.id : (await trx('products_catalog').insert({ name, category: 'insecticide', active: true }).returning('id'))[0].id;
      }
      await trx('service_product_usage').whereIn('service_type', TYPES).del();
      await trx('service_product_usage').insert(SEEDED.map(([type, name, amount, unit, per1000, primary, notes]) => ({
        service_type: type, product_id: ids[name], usage_amount: amount, usage_unit: unit, usage_per_1000sf: per1000, is_primary: primary, notes,
      })));
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const list = async (trx, serviceType) => Object.fromEntries((await trx('service_product_usage as u')
    .join('products_catalog as p', 'p.id', 'u.product_id').where('u.service_type', serviceType)
    .select('p.name', 'u.usage_amount', 'u.usage_unit', 'u.usage_per_1000sf'))
    .map((r) => [r.name, `${Number(r.usage_amount)} ${r.usage_unit}${r.usage_per_1000sf == null ? '' : ` +${Number(r.usage_per_1000sf)}/1000`}`]));

  test('the copies are gone and each list holds the protocol products', () => rolledBack(async (trx) => {
    await migration.up(trx);
    expect(await list(trx, 'Termite Foam Drill')).toEqual({});
    expect(await list(trx, 'Termite Wood Treatment')).toEqual({});
    expect(await list(trx, 'Foam Drill Treatment')).toEqual({ 'Termidor Foam': '1 can' });
    expect(await list(trx, 'Bora-Care Treatment')).toEqual({ 'Bora-Care': '1 gal +3.64/1000' });
    expect(await list(trx, 'Termite Bait')).toEqual({ 'Trelona ATBS Bait Station': '1 station' });
    expect(await list(trx, 'Liquid Termite Perimeter')).toEqual({ 'Termidor SC': '64 fl_oz +32/1000' });
    expect(await list(trx, 'Pre-Slab Termidor')).toEqual({ 'Termidor SC': '80 fl_oz +80/1000' });
    expect(await list(trx, 'Tree & Shrub')).toEqual({ 'Snapshot 2.5TG': '4.6 lb +2.3/1000', [PALM]: '1.6 lb', [SUMMER_PALM]: '0.8 lb' });
    expect(await list(trx, 'Tick Control')).toEqual({ 'LESCO Crosscheck Plus': '4 fl_oz', 'Tekko Pro IGR': '4 fl_oz' });
    expect(await list(trx, 'Ant Service')).toEqual({ 'Atticus Antapex WSG': '10 g', 'Advion Ant Bait Gel': '5 g' });
    expect(await trx('audit_log').where('action', 'migration:20261222110000:usage').whereRaw('created_at = now()')).toHaveLength(8);
  }));

  test('an amount, note or product the office changed keeps its list', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: 'Liquid Termite Perimeter' }).update({ usage_amount: 2 });
    await trx('service_product_usage').where({ service_type: 'Pre-Slab Termidor' }).update({ notes: 'Ask Adam first' });
    await trx('products_catalog').where({ name: 'Snapshot 2.5TG' }).update({ active: false });
    await migration.up(trx);
    expect(await list(trx, 'Liquid Termite Perimeter')).toEqual({ 'Termidor SC': '2 bottle +0.8/1000' });
    expect(await list(trx, 'Pre-Slab Termidor')).toEqual({ 'Termidor SC': '1 bottle +0.8/1000' });
    expect(await list(trx, 'Tree & Shrub')).toEqual({ 'Dominion 2L': '1 oz', 'Headway G': '3 lb +3/1000' });
    expect(await list(trx, 'Termite Bait')).toEqual({ 'Trelona ATBS Bait Station': '1 station' });
  }));

  test('a copy stays when the list it copies is gone', () => rolledBack(async (trx) => {
    await trx('service_product_usage').where({ service_type: 'Foam Drill Treatment' }).del();
    await migration.up(trx);
    expect(await list(trx, 'Termite Foam Drill')).toEqual({ 'Termidor Foam': '1 can' });
    expect(await list(trx, 'Termite Wood Treatment')).toEqual({});
  }));

  test('a list whose product the office swapped comes back as it was; the others keep the protocol products', () => rolledBack(async (trx) => {
    const taurus = await trx('products_catalog').where({ name: 'Taurus SC', active: true }).first('id');
    const swapped = ['Liquid Termite Perimeter', 'Termite Foam Drill'];
    await trx('service_product_usage').whereIn('service_type', swapped).update({ product_id: taurus.id });
    const rows = () => trx('service_product_usage').whereIn('service_type', swapped).orderBy('service_type');
    const before = await rows();
    await migration.up(trx);
    await keepProducts.up(trx);
    await keepProducts.up(trx);
    expect(await rows()).toEqual(before);
    expect(await list(trx, 'Termite Wood Treatment')).toEqual({});
    expect(await list(trx, 'Termite Bait')).toEqual({ 'Trelona ATBS Bait Station': '1 station' });
    expect(await list(trx, 'Pre-Slab Termidor')).toEqual({ 'Termidor SC': '80 fl_oz +80/1000' });
    expect(await list(trx, 'Tree & Shrub')).toHaveProperty(['Snapshot 2.5TG'], '4.6 lb +2.3/1000');
    expect(await trx('audit_log').where('action', 'migration:20261222170000:usage').whereRaw('created_at = now()')).toHaveLength(2);
  }));

  test('a swapped list the office changed again after the update is left alone', () => rolledBack(async (trx) => {
    const taurus = await trx('products_catalog').where({ name: 'Taurus SC', active: true }).first('id');
    await trx('service_product_usage').where({ service_type: 'Pre-Slab Termidor' }).update({ product_id: taurus.id });
    await migration.up(trx);
    await trx('service_product_usage').where({ service_type: 'Pre-Slab Termidor' }).update({ usage_amount: 90 });
    await keepProducts.up(trx);
    expect(await list(trx, 'Pre-Slab Termidor')).toEqual({ 'Termidor SC': '90 fl_oz +80/1000' });
  }));
});
