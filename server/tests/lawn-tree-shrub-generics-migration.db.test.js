// Migration 20261230100000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('lawn, tree and shrub generics (real PG)', () => {
  const migration = require('../models/migrations/20261230100000_lawn_tree_shrub_generics');
  const { validateRule } = require('../services/service-report/lawn-watering-rule');
  const { PRODUCTS, PAIRS, MOTH_TRAP } = migration;
  const BRANDS = [...PRODUCTS.map((entry) => ({ name: entry.brand })), ...PAIRS.flatMap(([brand, epa, generic, genericEpa]) => [{ name: brand, epa_reg_number: epa }, { name: generic, epa_reg_number: genericEpa }])];
  const NEW = [...PRODUCTS.map((entry) => entry.row), MOTH_TRAP.row];
  const VENDORS = [['Solutions Pest & Lawn', 3], ['Chemical Warehouse', 6], ['Intermountain Turf', 8]];
  let db;
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const generics = [...PRODUCTS.map((entry) => entry.row.name), ...PAIRS.map(([, , generic, , short = generic]) => short)];
      await trx('approved_product_generics').whereIn('generic_name', generics).del();
      await trx('products_catalog').whereIn('name', [...BRANDS, ...NEW].map((row) => row.name)).orWhereIn('epa_reg_number', [...BRANDS, ...NEW].map((row) => row.epa_reg_number).filter(Boolean))
        .update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('vendors').whereIn('name', VENDORS.map(([name]) => name)).orWhereIn('code', VENDORS.map(([, code]) => code)).update({ name: trx.raw("name || ' (set aside)'"), code: null });
      await trx('vendors').insert(VENDORS.map(([name, code]) => ({ name, code, type: 'online', active: true })));
      await trx('products_catalog').insert(BRANDS.map((row) => ({ epa_reg_number: null, ...row, category: 'test', active: true })));
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const pairs = (trx, generic) => trx('approved_product_generics').where({ generic_name: generic });

  test.each(PRODUCTS.map(({ brand, row, prices }) => [row.name, brand, prices[0].price]))('%s is its own product with no stock, paired with %s, and not bought', (name, brand, price) => rolledBack(async (trx) => {
    await migration.up(trx);
    const row = await product(trx, name);
    expect(row).toMatchObject({ active: true, needs_pricing: false, approved_for_service_report: false, customer_visibility: 'internal_only', auto_reorder_enabled: false, bid_list: false });
    expect([Number(row.best_price), Number(row.inventory_on_hand || 0)]).toEqual([price, 0]);
    if (row.post_application_watering) expect(validateRule(row.post_application_watering)).toMatchObject({ valid: true, errors: [] });
    expect(await pairs(trx, name)).toMatchObject([{ product_name: brand, active: true, buy_ok: false, generic_product_id: row.id, product_id: (await product(trx, brand)).id }]);
  }));

  test.each(PAIRS.map(([brand, , generic, , short = generic]) => [generic, brand, short]))('%s, already in Inventory, is approved for %s', (generic, brand, short) => rolledBack(async (trx) => {
    await migration.up(trx);
    expect(await pairs(trx, short)).toMatchObject([{ product_name: brand, active: true, buy_ok: false, generic_product_id: (await product(trx, generic)).id, product_id: (await product(trx, brand)).id }]);
  }));

  test('the pantry moth trap is a supply with a price and no stock', () => rolledBack(async (trx) => {
    await migration.up(trx);
    const trap = await product(trx, MOTH_TRAP.row.name);
    expect([trap.category, Number(trap.best_price), Number(trap.inventory_on_hand || 0)]).toEqual(['supplies', 9.55, 0]);
  }));

  test('a second run adds nothing, and a pair or product the office changed stays', () => rolledBack(async (trx) => {
    await migration.up(trx);
    await pairs(trx, 'Adjourn SC').update({ active: false });
    await trx('products_catalog').where({ name: 'AzProp G Select' }).update({ name: 'AzProp G', container_size: '40 lb' });
    const count = async () => (await Promise.all(['products_catalog', 'vendor_pricing', 'approved_product_generics', 'audit_log'].map((table) => trx(table).count('* as n').first()))).map((row) => Number(row.n));
    const before = await count();
    await migration.up(trx);
    expect(await count()).toEqual(before);
    expect(await pairs(trx, 'Adjourn SC').pluck('active')).toEqual([false]);
    expect((await product(trx, 'AzProp G')).container_size).toBe('40 lb');
  }));

  test('a generic listed under another EPA number is not paired', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Adjourn SC' }).update({ epa_reg_number: '1-1' });
    await migration.up(trx);
    expect(await pairs(trx, 'Adjourn SC')).toEqual([]);
  }));

  describe('label limits (20261230180000)', () => {
    const limits = require('../models/migrations/20261230180000_new_generics_label_limits');
    const hexygon = require('../models/migrations/20261230190000_hexygon_one_a_year');
    const ready = async (trx) => {
      await trx('products_catalog').where({ name: 'Hexygon IQ Miticide' }).update({ epa_reg_number: '10163-365' });
      await migration.up(trx);
      await limits.up(trx);
      await hexygon.up(trx);
    };
    // One earlier application on file, then the same check the closeout runs.
    const audit = async (trx, name, earlier, day, earlierName = name) => {
      const { id: productId } = await product(trx, name);
      const { id: earlierId } = await product(trx, earlierName);
      const [customer] = await trx('customers').insert({ first_name: 'Sample', last_name: 'Person', phone: '9415550100' }).returning('id');
      await trx('property_application_history').insert(earlier.map((date) => ({ customer_id: customer.id, product_id: earlierId, application_date: date })));
      return (await require('../services/application-limits').auditHardCountLimits(customer.id, productId, day, trx)).map((row) => row.type);
    };

    test('a second Hexamite spray in a calendar year is reported, and one the next year is not', () => rolledBack(async (trx) => {
      await ready(trx);
      expect(await audit(trx, 'Hexamite 1AQ Select', ['2026-03-02'], '2026-11-20')).toEqual(['annual_max_apps']);
      expect(await audit(trx, 'Hexamite 1AQ Select', ['2026-11-20'], '2027-01-10')).toEqual([]);
    }));

    test.each([['Hexamite 1AQ Select', 'Hexygon IQ Miticide'], ['Hexygon IQ Miticide', 'Hexamite 1AQ Select']])('%s after %s in the same year is reported: one label limit for both', (name, earlierName) => rolledBack(async (trx) => {
      await ready(trx);
      expect(await audit(trx, name, ['2026-03-02'], '2026-11-20', earlierName)).toEqual(['annual_max_apps']);
      expect(await audit(trx, name, ['2026-03-02'], '2026-11-20', 'Tide Paclo 2SC')).toEqual([]);
    }));

    test('Tide Paclo is reported inside 8 weeks and on a fifth spray in a year', () => rolledBack(async (trx) => {
      await ready(trx);
      expect(await audit(trx, 'Tide Paclo 2SC', ['2026-03-01'], '2026-04-25')).toEqual(['min_interval_days']);
      expect(await audit(trx, 'Tide Paclo 2SC', ['2026-03-01'], '2026-04-26')).toEqual([]);
      expect(await audit(trx, 'Tide Paclo 2SC', ['2026-01-05', '2026-03-05', '2026-05-05', '2026-07-05'], '2026-10-01')).toEqual(['annual_max_apps']);
    }));

    test('a second run adds nothing, and a limit the office changed stays', () => rolledBack(async (trx) => {
      await ready(trx);
      const own = async () => trx('product_limits').where({ product_id: (await product(trx, 'Tide Paclo 2SC')).id }).orderBy('limit_type').select('limit_type', 'limit_value', 'severity');
      await trx('product_limits').where({ product_id: (await product(trx, 'Tide Paclo 2SC')).id, limit_type: 'annual_max_apps' }).update({ limit_value: 2 });
      await limits.up(trx);
      expect((await own()).map((row) => [row.limit_type, Number(row.limit_value), row.severity])).toEqual([['annual_max_apps', 2, 'hard_block'], ['min_interval_days', 56, 'hard_block']]);
    }));
  });
});
