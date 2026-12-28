// Migrations 20261227234000, 20261227235000, 20261227235500, 20261227235700, 20261227235800 and 20261227235900 on real PostgreSQL, one rolled-back transaction per test.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const shown = require('../models/migrations/20261227234000_technicians_see_our_products');
const gentrol = require('../models/migrations/20261227235000_gentrol_igr_concentrate');
const equipment = require('../models/migrations/20261227235500_second_station_key_one_big_battery');
const noEc3 = require('../models/migrations/20261227235700_gentrol_ec3_none_on_hand');
const msm = require('../models/migrations/20261227235800_msm_turf_current_epa_number');
const msmCount = require('../models/migrations/20261227235900_msm_turf_owner_count');
const { resolveCatalogProductForName } = require('../services/completion-product-defaults');

postgres('December 27 owner list fixes (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;
  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await database.transaction();
    const past = trx.raw("'was ' || id::text");
    await trx('product_aliases').whereILike('alias_name', 'gentrol%').del();
    await trx('products_catalog').whereRaw("name ~* '^(gentrol|cimexa|kontos|ferroxx|avenue south|4x )'").update({ name: past, epa_reg_number: null });
    await trx('equipment').whereRaw("name ~* 'station key|High Output battery'").update({ name: past });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const product = async (name, extra) => (await trx('products_catalog').insert({ name, active: true, category: 'insecticide', ...extra }).returning('*'))[0];

  test('techs see CimeXa and the 4X indicator, not products a label or Florida rules out', async () => {
    for (const name of ['CimeXa Insecticide Dust', '4X Surfactant + Spray Pattern Indicator', 'Kontos Insecticide/Miticide', 'Ferroxx Slug & Snail Bait', 'Avenue South Broadleaf Herbicide']) {
      await product(name, { tech_selectable: false });
    }
    await shown.up(trx);
    const visible = await trx('products_catalog').whereRaw("name ~* '^(cimexa|kontos|ferroxx|avenue south|4x )'").where({ tech_selectable: true }).pluck('name');
    expect(visible.sort()).toEqual(['4X Surfactant + Spray Pattern Indicator', 'CimeXa Insecticide Dust']);
  });

  test('the Concentrate is added once with its own label, rate and stock, and Complete EC3 keeps its own', async () => {
    const ec3 = await product('Gentrol Complete EC3', { epa_reg_number: '89459-119', inventory_on_hand: 10.67, inventory_unit: 'fl_oz' });
    await trx('product_aliases').insert({ product_id: ec3.id, alias_name: 'Gentrol IGR' });
    await gentrol.up(trx);
    await gentrol.up(trx);
    const rows = await trx('products_catalog').whereILike('name', 'gentrol%').orderBy('name');
    expect(rows.map((row) => [row.name, row.epa_reg_number, Number(row.inventory_on_hand), row.tech_selectable]))
      .toEqual([['Gentrol Complete EC3', '89459-119', 10.67, true], ['Gentrol IGR', '2724-351', 9.5, true]]);
    const aliases = await trx('product_aliases').whereILike('alias_name', 'gentrol%');
    expect(aliases.map((alias) => alias.product_id)).toEqual([rows[1].id]);
    const catalog = rows.map((row) => ({ ...row, aliases: aliases.filter((alias) => alias.product_id === row.id).map((alias) => alias.alias_name) }));
    expect(resolveCatalogProductForName('Gentrol IGR', catalog).epa_reg_number).toBe('2724-351');
    expect(resolveCatalogProductForName('Gentrol Complete EC3', catalog).epa_reg_number).toBe('89459-119');
  });

  test('a second key like the first, and the battery kit says one battery', async () => {
    await trx('equipment').insert([
      { name: 'Trelona bait station key', category: 'tool', status: 'active', kit_key: 'bait_station_key', serial_number: 'A1' },
      { name: 'Milwaukee M18 High Output battery kit (two 6.0 Ah + charger)', category: 'tool', status: 'active' },
    ]);
    await equipment.up(trx);
    await equipment.up(trx);
    const rows = await trx('equipment').whereRaw("name ~* 'station key|High Output battery'").orderBy('name').select('name', 'kit_key', 'serial_number', 'status');
    expect(rows).toEqual([
      { name: 'Milwaukee M18 High Output battery kit (one 6.0 Ah + charger)', kit_key: null, serial_number: null, status: 'active' },
      { name: 'Trelona bait station key', kit_key: 'bait_station_key', serial_number: 'A1', status: 'active' },
      { name: 'Trelona bait station key #2', kit_key: 'bait_station_key', serial_number: null, status: 'active' },
    ]);
  });

  test('Complete EC3 goes to none on hand; stock received since then is left alone', async () => {
    const ec3 = await product('Gentrol Complete EC3', { inventory_on_hand: 10.67, inventory_unit: 'fl_oz' });
    const onHand = async () => Number((await trx('products_catalog').where({ id: ec3.id }).first()).inventory_on_hand);
    await noEc3.up(trx);
    expect(await onHand()).toBe(0);
    await trx('products_catalog').where({ id: ec3.id }).update({ inventory_on_hand: 16 });
    await noEc3.up(trx);
    expect(await onHand()).toBe(16);
  });

  test('MSM Turf takes the number on the bottle, and only from the old number', async () => {
    const old = await product('QP MSM 60DF Turf Herbicide', { epa_reg_number: '66222-146-73220' });
    const other = await product('MSM from another maker', { epa_reg_number: '228-373' });
    await msm.up(trx);
    const rows = await trx('products_catalog').whereIn('id', [old.id, other.id]).select('name', 'epa_reg_number', 'container_size');
    expect(Object.fromEntries(rows.map((row) => [row.name, [row.epa_reg_number, row.container_size]])))
      .toEqual({ 'QP MSM 60DF Turf Herbicide': ['53883-430', '8 oz'], 'MSM from another maker': ['228-373', null] });
  });

  test.each([['oz', 7], [null, 7], ['lb', 0.4375], ['fl_oz', 2]])('MSM Turf stocked in %s is counted by weight: %s', async (unit, expected) => {
    const row = await product('QP MSM 60DF Turf Herbicide', { inventory_unit: unit, inventory_on_hand: 2 });
    await msmCount.up(trx);
    expect(Number((await trx('products_catalog').where({ id: row.id }).first()).inventory_on_hand)).toBe(expected);
  });
});
