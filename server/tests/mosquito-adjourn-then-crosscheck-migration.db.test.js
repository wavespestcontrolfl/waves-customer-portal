// Migration 20270101050000 on real Postgres, inside a transaction that is always rolled back.
const { resolveProductUseSites } = require('../services/product-use-rates');

const SKIP = !process.env.DATABASE_URL;
const ADJOURN = 'Adjourn SC';
const SPRAYS = [ADJOURN, 'Suspend Polyzone', 'LESCO Crosscheck Plus'];

(SKIP ? describe.skip : describe)('mosquito visits move to Adjourn and Crosscheck (real PG)', () => {
  const migration = require('../models/migrations/20270101050000_mosquito_adjourn_then_crosscheck');
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').where({ name: ADJOURN }).update({ name: 'Adjourn SC (set aside)' });
      for (const name of SPRAYS) {
        if (!(await trx('products_catalog').where({ name, active: true }).first('id'))) {
          await trx('products_catalog').insert({ name, category: 'insecticide', active: true, service_lines: JSON.stringify(['pest']), target_pests: JSON.stringify(['Ghost ants']),
            epa_reg_number: name === ADJOURN ? '91234-243' : null, default_rate: '0.25-1.5', default_unit: 'fl_oz/gal', label_verified_at: new Date() });
        }
      }
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const adjournRow = (trx) => trx('products_catalog').where({ name: ADJOURN }).first();
  const rate = (row, serviceLine) => {
    const site = resolveProductUseSites(row, { serviceLine }).defaultSite;
    return [site.rateMin, site.rateMax, site.defaultRate, site.basis];
  };

  test('Adjourn gets its mosquito rate and keeps its pest rate; a second run changes nothing', () => rolledBack(async (trx) => {
    const before = rate(await adjournRow(trx), 'pest');
    await migration.up(trx);
    const row = await adjournRow(trx);
    expect([row.service_lines, row.target_pests]).toEqual([['pest', 'mosquito'], ['Ghost ants', 'Mosquitoes']]);
    expect([rate(row, 'pest'), rate(row, 'mosquito')]).toEqual([before, [0.75, 1.1, 1.1, 'per_gallon']]);
    await migration.up(trx);
    expect(await adjournRow(trx)).toEqual(row);
  }));

  test('the service lists and the field rules name Adjourn in Polyzone’s place, and an office list stays', () => rolledBack(async (trx) => {
    const set = (key, list) => trx('services').where({ service_key: key }).update({ default_products: JSON.stringify(list) });
    const list = async (key) => (await trx('services').where({ service_key: key }).first()).default_products;
    await set('mosquito_monthly', ['Suspend Polyzone', 'Tekko Pro IGR']);
    await set('mosquito_one_time', ['Talstar']);
    await migration.up(trx);
    expect([await list('mosquito_monthly'), await list('mosquito_one_time')]).toEqual([[ADJOURN, 'Tekko Pro IGR'], ['Talstar']]);
    const { content } = await trx('knowledge_base').where({ slug: 'mosquito-field-judgment-rules' }).first();
    expect(content).toContain('**First visit tank:** Adjourn SC (1.1 fl oz per gal');
    expect(content).toContain('**Every visit after the first:** LESCO Crosscheck Plus alone');
    expect(content).toContain('hold BOTH Adjourn SC and Tekko Pro until day 21');
    expect(content).not.toContain('Suspend PolyZone');
  }));

  test('another product under Adjourn’s name writes nothing', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: ADJOURN }).update({ epa_reg_number: '1-1' });
    const before = await adjournRow(trx);
    await migration.up(trx);
    expect(await adjournRow(trx)).toEqual(before);
  }));
});
