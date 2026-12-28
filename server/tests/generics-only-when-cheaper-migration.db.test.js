// Migration 20261228110000 on real Postgres, inside a transaction that is always rolled back; then the protocols against the pairs.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

const { BRAND_FIRST } = require('../../shared/generic-first.cjs');

(SKIP ? describe.skip : describe)('generics only when cheaper (real PG)', () => {
  const migration = require('../models/migrations/20261228110000_generics_only_when_cheaper');
  const VENDORS = { SiteOne: 1, 'Solutions Pest & Lawn': 3, DoMyOwn: 4, 'DIY Pest Control': 13 };
  const PRODUCTS = ['Acelepryn Insecticide', 'Gravex 20 EW', 'Reliant Systemic Fungicide', 'Taurus SC', 'Defiance IGR', 'D-Fense Dust', 'SuffOil-X Spray Oil Emulsion', 'TriTek Spray Oil Emulsion (OMRI)', 'Demand CS', 'Cyzmic CS'];
  let db;
  beforeAll(() => { db = require('../models/db'); require('../routes/admin-inventory'); }, 60000);
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', PRODUCTS).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
      await trx('vendors').whereIn('name', Object.keys(VENDORS)).orWhereIn('code', Object.values(VENDORS)).update({ name: trx.raw("name || ' (set aside)'"), code: null });
      await trx('vendors').insert(Object.entries(VENDORS).map(([name, code]) => ({ name, code, type: 'online', active: true })));
      await trx('products_catalog').insert(PRODUCTS.map((name) => ({ name, category: 'test', active: true, container_size: '1 qt', unit_size_oz: 32, best_price: 500 })));
      await trx('approved_product_generics').where({ generic_name: 'Cyzmic CS' }).del();
      await trx('approved_product_generics').update({ active: true, off_for_price: false });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const price = async (trx, name, code, amount, extra = {}) => trx('vendor_pricing').insert({
    product_id: (await product(trx, name)).id, vendor_id: (await trx('vendors').where({ code }).first()).id, price: amount, price_amount: amount, landed_cost: amount, quantity: '1 qt',
    approval_status: 'approved', is_active: true, last_checked_at: '2026-12-02T12:00:00Z', ...extra,
  });
  const pricesOf = async (trx, name) => (await trx('vendor_pricing').where({ product_id: (await product(trx, name)).id, is_active: true }).orderBy('price')).map((row) => [Number(row.price), row.vendor_sku]);

  test('a brand row that holds the generic\'s price gets its own; one the office changed, and Taurus, stay', () => rolledBack(async (trx) => {
    await price(trx, 'Acelepryn Insecticide', 1, 612.79, { vendor_sku: '530281', quantity: '64 fl oz' });
    await price(trx, 'Gravex 20 EW', 3, 150);
    await price(trx, 'Reliant Systemic Fungicide', 1, 126.73, { vendor_sku: '20000186ABC' });
    await price(trx, 'Taurus SC', 1, 86.63, { vendor_sku: '13752' });
    const taurus = await product(trx, 'Taurus SC');
    await migration.up(trx);
    expect(await pricesOf(trx, 'Acelepryn Insecticide')).toEqual([[905, '57749']]);
    expect(Number((await product(trx, 'Acelepryn Insecticide')).best_price)).toBeCloseTo(452.5, 2); // 32 of its 64 oz
    expect(await pricesOf(trx, 'Gravex 20 EW')).toEqual([[150, null], [179.98, null]]);
    expect(await pricesOf(trx, 'Reliant Systemic Fungicide')).toEqual([]);
    expect((await product(trx, 'Reliant Systemic Fungicide')).best_price).toBeNull();
    expect([await pricesOf(trx, 'Taurus SC'), await product(trx, 'Taurus SC')]).toEqual([[[86.63, '13752']], taurus]);
  }));

  test('a generic gets the price that was compared, unless someone priced it later', () => rolledBack(async (trx) => {
    await price(trx, 'Cyzmic CS', 13, 70, { last_checked_at: '2026-12-29T12:00:00Z' });
    await migration.up(trx);
    expect(await pricesOf(trx, 'Defiance IGR')).toEqual([[265.55, null]]);
    expect(await pricesOf(trx, 'Cyzmic CS')).toEqual([[70, null], [85.56, '82002403']]);
  }));

  test('a wrong price the office saved again later stays, though its stock date is old', () => rolledBack(async (trx) => {
    await price(trx, 'Gravex 20 EW', 3, 139.96);
    const row = await trx('vendor_pricing').where({ product_id: (await product(trx, 'Gravex 20 EW')).id }).first();
    const [{ id }] = await trx('price_snapshots').insert({ product_id: row.product_id, vendor_id: row.vendor_id, vendor_pricing_id: row.id, price: 139.96, captured_at: '2026-12-29T12:00:00Z' }).returning('id');
    await trx('vendor_pricing').where({ id: row.id }).update({ latest_snapshot_id: id });
    await migration.up(trx);
    expect(await pricesOf(trx, 'Gravex 20 EW')).toEqual([[139.96, null], [179.98, null]]);
  }));

  test('what does not cost less is switched off, pair and product, and written down; one in stock keeps its product', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'SuffOil-X Spray Oil Emulsion' }).update({ inventory_on_hand: 5 });
    await migration.up(trx);
    const pairs = await trx('approved_product_generics').where({ active: false }).orderBy('generic_name').distinct('generic_name', 'off_for_price');
    expect(pairs.map((pair) => [pair.generic_name, pair.off_for_price])).toEqual([
      ['BRANDT TriTek', false], ['D-Fense Dust', true], ['Halo 75WDG Select', true], ['Myclobutanil 20EW T&O', true], ['SuffOil-X', true], ['Verdesian Fungi-Phite', false],
    ]);
    const dust = await product(trx, 'D-Fense Dust');
    expect([dust.active, (await product(trx, 'SuffOil-X Spray Oil Emulsion')).active, (await product(trx, 'Defiance IGR')).active]).toEqual([false, true, true]);
    expect(await trx('audit_log').where({ resource_id: dust.id }).pluck('action')).toEqual(['migration:20261228110000:product_off']);
    const cyzmic = await trx('approved_product_generics').where({ generic_name: 'Cyzmic CS' });
    expect(cyzmic).toMatchObject([{ product_name: 'Demand CS', active: true, buy_ok: false, product_id: (await product(trx, 'Demand CS')).id, generic_product_id: (await product(trx, 'Cyzmic CS')).id }]);
  }));

  // Every protocol line and card that offers a generic, against the pairs. A pair switched off must leave the lines too.
  describe('protocol lines', () => {
    const { readFileSync } = require('fs');
    const read = (file) => readFileSync(`${__dirname}/../../${file}`, 'utf8');
    const FILES = ['server/config/protocols.json', 'server/config/lawn-protocol-v13.json', 'server/config/tree-shrub-field-guide.json'];
    // Offered on a termite job by its structural label (owner 2026-12-02); it has no pair. $77.73 a gallon, Dominion 2L $138.59 (2026-12-28).
    const NO_PAIR = ['Imidacloprid 2F Select T/I'];
    const NOTE = /"Cheaper generics first[^"]*"/g;
    // "Navigator SC (or Taurus SC)": the generic is the first name, except for the few whose brand stays first.
    const genericOf = ([, first, second]) => (BRAND_FIRST.has(second) || NO_PAIR.includes(second) ? second : first);
    const notePairs = (line) => [...line.matchAll(/(?:: |, |; )([^,;:()]+?)(?: — [^()]+)? \(or ([^()]+?)(?: — |, EPA|\))/g)];
    const offered = () => [
      ...FILES.flatMap((file) => [...read(file).matchAll(/"generic": "([^"]+)"/g)].map(([, name]) => name)),
      ...FILES.flatMap((file) => [...read(file).matchAll(NOTE)].flatMap(([line]) => notePairs(line).map(genericOf))),
      ...[...read('client/src/lib/approved-product-generics.js').matchAll(/^ {2}\["[^"]+", "([^"]+)"\]/gm)].map(([, name]) => name),
    ].filter((name) => !/^formerly /.test(name) && !NO_PAIR.includes(name));

    test('offer only generics that are switched on, which are those that cost less than their brand', async () => {
      const on = await db('approved_product_generics').where({ active: true }).pluck('generic_name');
      expect(offered().length).toBeGreaterThan(20);
      expect([...new Set(offered())].filter((name) => !on.includes(name))).toEqual([]);
    });

    test('name no generic that is switched off anywhere beside its brand', async () => {
      const off = await db('approved_product_generics').where({ active: false }).pluck('generic_name');
      const text = FILES.map(read).join('\n');
      expect(off.filter((name) => text.includes(`(or ${name}`) || text.includes(`${name} (or `))).toEqual([]);
    });
  });
});
