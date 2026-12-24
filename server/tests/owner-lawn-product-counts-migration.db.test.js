// The owner's lawn and pest product counts on real Postgres. Runs inside a transaction that is always rolled back.
const { randomUUID } = require('crypto');
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('owner lawn product counts migration (real PG)', () => {
  const migration = require('../models/migrations/20261224130000_owner_lawn_product_counts');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereRaw("name ~* '^(certainty|celsius|safari|arena|armada|lesco 90/10|conserve|tekko pro)|antapex|imidacloprid 2F'").update({ active: false });
      const add = async (name, row = {}) => (await trx('products_catalog').insert({ name: `${name} Fixture ${randomUUID()}`, active: true, ...row }).returning('id'))[0].id;
      const stock = async (id) => {
        const row = await trx('products_catalog').where({ id }).first();
        return [row.inventory_on_hand == null ? null : Number(row.inventory_on_hand), row.inventory_unit];
      };
      await work({ trx, add, stock });
      throw rollback;
    })).rejects.toBe(rollback);
  };

  test('sets each count in the unit the product is stocked in, once', () => rolledBack(async ({ trx, add, stock }) => {
    const certainty = await add('Certainty');
    const celsius = await add('Celsius WG', { inventory_unit: 'lb', inventory_on_hand: 0.625 });
    const safari = await add('Safari 20 SG', { inventory_unit: 'g' });
    await migration.up(trx);
    await migration.up(trx);
    expect([await stock(certainty), await stock(celsius), await stock(safari)]).toEqual([[0.83, 'oz'], [0.3125, 'lb'], [170.097, 'g']]);
    const moves = await trx('product_inventory_movements').where({ product_id: celsius });
    expect(moves).toHaveLength(1);
    expect(require('../services/inventory-count-guard').isCountCorrection(moves[0])).toBe(true);
  }));

  test('sets the other counts, a liquid by volume', () => rolledBack(async ({ trx, add, stock }) => {
    const ids = {};
    for (const [name, unit] of [['Arena 50 WDG', null], ['Armada 50 WDG', 'lb'], ['Atticus Antapex WSG', null], ['LESCO 90/10 Nonionic Surfactant', 'gal'],
      ['Quali-Pro Imidacloprid 2F T&O', 'fl_oz'], ['Conserve SC', null], ['Tekko Pro IGR', null]]) ids[name] = await add(name, { inventory_unit: unit });
    const wrongKind = await add('Certainty', { inventory_unit: 'fl_oz' });
    await migration.up(trx);
    const got = {};
    for (const [name, id] of Object.entries(ids)) got[name] = await stock(id);
    expect(got).toEqual({
      'Arena 50 WDG': [35, 'oz'], 'Armada 50 WDG': [0.9375, 'lb'], 'Atticus Antapex WSG': [600, 'g'], 'LESCO 90/10 Nonionic Surfactant': [1.6666, 'gal'],
      'Quali-Pro Imidacloprid 2F T&O': [64, 'fl_oz'], 'Conserve SC': [28, 'fl_oz'], 'Tekko Pro IGR': [16, 'fl_oz'],
    });
    expect(await stock(wrongKind)).toEqual([null, 'fl_oz']);
  }));

  test('leaves a product alone when its stock moved, its unit is not a weight, or two match', () => rolledBack(async ({ trx, add, stock }) => {
    const moved = await add('Certainty', { inventory_unit: 'oz', inventory_on_hand: 1 });
    await trx('product_inventory_movements').insert({ product_id: moved, movement_type: 'restock', quantity: 1, unit: 'oz', created_at: '2027-01-01T00:00:00Z' });
    const bottles = await add('Celsius WG', { inventory_unit: 'each', inventory_on_hand: 2 });
    const twins = [await add('Safari A', { inventory_unit: 'oz' }), await add('Safari B', { inventory_unit: 'oz' })];
    await migration.up(trx);
    expect([await stock(moved), await stock(bottles), await stock(twins[0]), await stock(twins[1])]).toEqual([[1, 'oz'], [2, 'each'], [null, 'oz'], [null, 'oz']]);
  }));
});
