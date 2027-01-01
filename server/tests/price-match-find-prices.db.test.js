// "Find a better price" through PostgreSQL, with the real price list rules, generics table, invoice reader and ranking.
// Synthetic rows only. Skips without DATABASE_URL; CI runs it.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

const { randomUUID } = require('crypto');
const knexFactory = require('knex');
const { findPrices } = require('../services/price-scan/find-prices');
const { keepPrices } = require('../services/price-scan/keep-prices');
const { saveReadings } = require('../services/price-scan/price-watch');
const migrations = ['20261224070000_approved_product_generics', '20261224090000_approved_generics_buy_ok', '20261224093000_approved_generics_own_product']
  .map((name) => require(`../models/migrations/${name}`));

const TABLES = ['emails', 'email_attachments', 'products_catalog', 'product_aliases', 'vendors', 'vendor_pricing', 'price_snapshots', 'siteone_price_readings', 'price_match_list'];

describeDb('finding a better price', () => {
  const schema = `find_prices_${randomUUID().replace(/-/g, '')}`;
  const now = new Date('2026-12-28T15:00:00Z');
  const ids = Object.fromEntries(['brand', 'generic', 'other', 'plus', 'siteone', 'store', 'market', 'guess'].map((key) => [key, randomUUID()]));
  let knex;

  const price = (productId, vendorId, amount, extra = {}) => knex('vendor_pricing').insert({
    product_id: productId, vendor_id: vendorId, price: amount, price_amount: amount, quantity: '78 oz', shipping_cost: 0, landed_cost: amount,
    approval_status: 'approved', is_active: true, last_checked_at: new Date('2026-12-20T12:00:00Z'), ...extra,
  });
  // A price the weekly check proves, saved the way the check saves it.
  const keep = (productId, vendorId, amount, extra = {}) => keepPrices([{ product: { product_id: productId }, scan: { verified: [{
    vendor_id: vendorId, name: 'x', price: amount, quantity: '78 oz', availability: 'in_stock', source_url: `https://store.example/${amount}`, shipping: { amount: 0, basis: 'free' }, ...extra,
  }] } }], { conn: knex, now });
  // One SiteOne invoice email with its read lines: [title, unit price].
  const buy = async (number, day, lines) => {
    const subtotal = lines.reduce((sum, [, dollars]) => sum + dollars, 0);
    const [{ id }] = await knex('emails').insert({
      gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'orders@siteone.com', received_at: new Date(`${day}T18:00:00Z`), subject: `SiteOne Confirmation : Invoice #${number}`, body_text: '',
      authentication_results: 'mx.google.com; dkim=pass header.d=siteone.com; dmarc=pass header.from=siteone.com',
    }).returning('id');
    await knex('email_attachments').insert({ email_id: id, filename: 'invoice.pdf', is_invoice: true, extracted_data: JSON.stringify({
      invoice_number: number, invoice_date: day, subtotal, tax: 7, total: subtotal + 7,
      line_items: lines.map(([description, dollars]) => ({ description, quantity: 1, unit_price: dollars, total: dollars, uom: 'EA' })),
    }) });
  };
  const find = (ask) => findPrices(ask, { conn: knex, now });
  const offer = (found, dollars) => found.result.offers.find((o) => o.price === dollars);
  const bestOf = ({ result }) => result.offers.find((o) => o.id === result.best);

  beforeEach(async () => {
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.raw('CREATE SCHEMA ??', [schema]);
    for (const table of TABLES) await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    for (const migration of migrations) await migration.up(knex);
    await knex('vendors').insert([['siteone', 'SiteOne'], ['store', 'Synthetic Store'], ['market', 'Synthetic Market'], ['guess', 'Unknown Seller']].map(([key, name]) => ({ id: ids[key], name })));
    const product = { category: 'insecticide', container_size: '78 oz', unit_size_oz: 78, active: true };
    await knex('products_catalog').insert([
      { ...product, id: ids.brand, name: 'Zorvex SC', epa_reg_number: '99999-1' }, { ...product, id: ids.generic, name: 'Quillmark SC' },
      { ...product, id: ids.plus, name: 'Zorvex SC Plus' }, { ...product, id: ids.other, name: 'Brindle Dust' },
    ]);
    await knex('approved_product_generics').insert({ product_name: 'Zorvex SC', product_id: ids.brand, generic_name: 'Quillmark SC', buy_ok: true, approved_on: '2026-12-02' });
    await price(ids.brand, ids.siteone, 99, { vendor_sku: '70001', branch_name: 'Sarasota', vendor_product_url: 'https://www.siteone.com/en/70001-zorvex-sc-78-oz/p/1' });
    await price(ids.generic, ids.siteone, 86);
    await price(ids.other, ids.siteone, 1);
  }, 60000);
  afterEach(async () => {
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  test('the brand and its approved generic side by side, cheapest per ounce first, from either name', async () => {
    const found = await find({ q: 'zorvex sc' });
    expect(found.result.offers.map((o) => [o.name, o.generic, o.price, o.branch])).toEqual([['Quillmark SC', true, 86, null], ['Zorvex SC', false, 99, 'Sarasota']]);
    expect(bestOf(found)).toMatchObject({ name: 'Quillmark SC', store: 'SiteOne', per: 'oz', checkedOn: '2026-12-20', found: false, approvedOn: '2026-12-02' });
    expect(bestOf(found).rate).toBeCloseTo(86 / 78);
    expect(found.matches.map((m) => m.name)).toEqual(['Zorvex SC Plus']);
    const other = await find({ q: 'Quillmark' });
    expect(other.result.product).toMatchObject({ name: 'Quillmark SC', genericOf: ['Zorvex SC'] });
    expect(other.result.offers.map((o) => o.price)).toEqual([86, 99]);
  });

  test('a generic without a brand price beside it is shown, and is not the best: nothing proves it cheaper', async () => {
    await knex('vendor_pricing').where({ product_id: ids.brand }).del();
    const found = await find({ q: 'Zorvex SC' });
    expect([found.result.offers.map((o) => o.price), found.result.best]).toEqual([[86], null]);
    await price(ids.brand, ids.siteone, 99); // names neither of the two
    expect((await find({ q: 'Zorvex SC' })).result.best).toBe(offer(await find({ q: 'Zorvex SC' }), 99).id);
  });

  test('the name the weekly check verified proves a brand price whose link says nothing', async () => {
    await knex('approved_product_generics').update({ buy_ok: true });
    expect(offer(await find({ q: 'Zorvex SC' }), 86).action).toBe('buy');
    await keep(ids.brand, ids.store, 70, { name: 'Zorvex SC Insecticide' });
    expect(offer(await find({ q: 'Zorvex SC' }), 86).action).toBe('not_cheaper');
  });

  test('at the same price per ounce the brand is the best, in any size', async () => {
    await knex('vendor_pricing').where({ product_id: ids.generic }).update({ price: 49.5, price_amount: 49.5, landed_cost: 49.5, quantity: '39 oz' });
    expect(bestOf(await find({ q: 'Zorvex SC' }))).toMatchObject({ name: 'Zorvex SC', price: 99 });
  });

  test('a live deal email that names the item comes with its prices and changes none of them', async () => {
    const before = await find({ q: 'Zorvex SC' });
    expect(before.result.deals).toEqual([]);
    await knex('emails').insert({
      gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'domyown@e.domyown.com', from_name: 'DoMyOwn', received_at: new Date('2026-12-26T18:00:00Z'), subject: 'Winter sale',
      body_html: `<style>${'x'.repeat(30000)}</style><p>SALE: 10% OFF</p><p>Zorvex SC</p>`, authentication_results: 'mx.google.com; dkim=pass header.i=@e.domyown.com; spf=pass smtp.mailfrom=b@e.domyown.com; dmarc=pass header.from=e.domyown.com',
    });
    const { result } = await find({ q: 'Zorvex SC' });
    expect(result.deals).toMatchObject([{ store: 'DoMyOwn', subject: 'Winter sale', receivedOn: '2026-12-26', namesItem: true }]);
    expect([result.offers, result.best]).toEqual([before.result.offers, before.result.best]);
  });

  test('found by EPA number, by SiteOne number and by a tap on one match; several matches are listed, none is guessed', async () => {
    expect((await find({ q: '99999-1' })).result.product.name).toBe('Zorvex SC');
    expect((await find({ q: '70001' })).result.product.name).toBe('Zorvex SC');
    expect(await find({ q: 'zorv' })).toMatchObject({ result: null, matches: [{ name: 'Zorvex SC' }, { id: ids.plus, name: 'Zorvex SC Plus' }] });
    expect((await find({ id: ids.plus })).result).toMatchObject({ product: { name: 'Zorvex SC Plus' }, offers: [], best: null });
    expect(await find({ q: 'nothing like it' })).toEqual({ matches: [], result: null });
  });

  test('found by a saved other name and by the name its approval has', async () => {
    await knex('products_catalog').where({ id: ids.other }).update({ name: 'Brindle IGR' });
    await knex('product_aliases').insert({ product_id: ids.other, alias_name: 'Old Brindle Mix' });
    await knex('approved_product_generics').insert({ product_name: 'Zorvex SC Plus', product_id: ids.plus, generic_name: 'Maker Brindle 0.86 EC', generic_product_id: ids.other, approved_on: '2026-12-02' });
    expect((await find({ q: 'maker brindle' })).result.product.name).toBe('Brindle IGR');
    expect((await find({ q: 'old brindle mix' })).result.product.name).toBe('Brindle IGR');
  });

  test('a listing sold by the piece takes a later reading of that very listing only', async () => {
    const piece = { vendor_sku: '70003', quantity: '25 count', vendor_product_url: 'https://www.siteone.com/en/70003-zorvex-refill-sachets-25-ct/p/3' };
    await price(ids.plus, ids.siteone, 40, piece);
    const read = (title, day) => saveReadings(new Map([['70003', { status: 'by_request', title, uom: 'EA' }]]), { conn: knex, now: new Date(`2026-12-${day}T15:00:00Z`) });
    await read('Zorvex Refill Sachets 50 ct.', 26);
    expect((await find({ q: 'Zorvex SC Plus' })).result.offers.map((o) => o.price)).toEqual([40]);
    await read('Zorvex Refill Sachets 25 ct.', 27);
    expect((await find({ q: 'Zorvex SC Plus' })).result.offers).toEqual([]);
  });

  test('a generic we may not buy yet is shown and never the best; one that was taken back is not shown', async () => {
    await knex('approved_product_generics').where({ generic_name: 'Quillmark SC' }).update({ buy_ok: false });
    const found = await find({ q: 'Zorvex SC' });
    expect(offer(found, 86)).toMatchObject({ generic: true, action: 'ask_match' });
    expect(bestOf(found)?.price).not.toBe(86);
    await knex('approved_product_generics').where({ generic_name: 'Quillmark SC' }).update({ active: false });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([99]);
    await price(ids.brand, ids.store, 50, { vendor_product_url: 'https://store.example/quillmark-sc-78-oz' }); // still saved under the brand
    const after = await find({ q: 'Zorvex SC' });
    expect(offer(after, 50)).toMatchObject({ generic: true, approvedOn: null, action: 'ask_match' });
    expect(bestOf(after)?.price).not.toBe(50);
  });

  test('a price the weekly check kept competes with its delivery; a guessed delivery or another seller never wins', async () => {
    await keep(ids.brand, ids.store, 80, { shipping: { amount: 4, basis: 'flat' } });
    await keep(ids.brand, ids.guess, 20, { shipping: { amount: 15, basis: 'estimated' } });
    await keep(ids.brand, ids.market, 30, { seller_name: 'Somebody Else LLC' });
    const found = await find({ q: 'Zorvex SC' });
    expect(bestOf(found)).toMatchObject({ price: 80, store: 'Synthetic Store', shipping: { amount: 4, estimated: false }, found: true, checkedOn: '2026-12-28' });
    expect(bestOf(found).rate).toBeCloseTo(84 / 78);
    expect(bestOf(found).delivered).toBe(84);
    expect(offer(found, 20).delivered).toBe(35);
    expect(offer(found, 20).shipping.estimated).toBe(true);
    expect(offer(found, 30).seller).toBe('Somebody Else LLC');
  });

  test('on Google Shopping a store on our vendor list is told apart from one we do not know; neither is the best', async () => {
    await knex('vendors').where({ id: ids.market }).update({ name: 'Google Shopping' });
    await knex('vendors').where({ id: ids.store }).update({ website: 'https://www.knownstore.com/' });
    await keep(ids.brand, ids.market, 30, { seller_name: 'KnownStore.com' });
    await keep(ids.brand, ids.market, 31, { seller_name: 'TikTok Shop' });
    const found = await find({ q: 'Zorvex SC' });
    expect([30, 31].map((dollars) => offer(found, dollars)).map((o) => [o.seller, o.sellerKnown])).toEqual([['KnownStore.com', true], ['TikTok Shop', false]]);
    expect(bestOf(found).seller).toBeNull();
  });

  test('says how much less each one is than the last price paid for the same size', async () => {
    await buy('100000001-001', '2026-11-10', [['Zorvex SC 78 oz.', 95]]);
    await buy('100000002-001', '2026-12-10', [['Zorvex SC 78 oz.', 100]]);
    await price(ids.brand, ids.store, 30, { quantity: '20 oz' });
    const found = await find({ q: 'Zorvex SC' });
    expect(found.result.paid).toMatchObject([{ price: 100, on: '2026-12-10', perOz: 100 / 78 }]);
    expect(found.result.offers.map((o) => [o.price, o.lessThanPaid])).toEqual([[86, 14], [99, 1], [30, null]]); // never bought in 20 oz
    // The generic we bought last still counts when its own price is out of date.
    await buy('100000003-001', '2026-12-18', [['Quillmark SC 78 oz.', 90]]);
    await knex('vendor_pricing').where({ product_id: ids.generic }).del();
    const later = await find({ q: 'Zorvex SC' });
    expect(later.result.paid.map((line) => line.price).sort()).toEqual([100, 90]);
    expect(offer(later, 99).lessThanPaid).toBe(-9);
  });

  test('what the list for Mark would say: the item we buy, and the cheapest price he can match', async () => {
    await buy('100000001-001', '2026-12-10', [['Zorvex SC 78 oz.', 100]]);
    const { ask, offers } = (await find({ q: 'Zorvex SC' })).result;
    expect(ask).toMatchObject({ offerId: offers[0].id, key: ids.brand, name: 'Zorvex SC, 78 oz', itemNumber: null, seenPrice: 100, wantedPrice: 86, wantedFrom: 'SiteOne' });
    // SiteOne's number and its higher price of today come with a reading.
    await saveReadings(new Map([['70001', { status: 'found', title: 'Zorvex SC 78 oz.', price: 104, uom: 'EA' }]]), { conn: knex, now });
    expect((await find({ q: 'Zorvex SC' })).result.ask).toMatchObject({ itemNumber: '70001', seenPrice: 104 });
  });

  test('nothing to ask Mark: never bought, SiteOne already asks less for the same thing, another seller, a guessed delivery', async () => {
    const askNow = async () => (await find({ q: 'Zorvex SC' })).result.ask;
    expect(await askNow()).toBeNull(); // never bought
    await buy('100000001-001', '2026-12-10', [['Zorvex SC 78 oz.', 100]]);
    await knex('approved_product_generics').del();
    await knex('vendor_pricing').where({ product_id: ids.generic }).del();
    expect(offer(await find({ q: 'Zorvex SC' }), 99)).toMatchObject({ lessThanPaid: 1 });
    expect(await askNow()).toBeNull(); // SiteOne's own new price
    await buy('100000002-001', '2026-12-09', [['Zorvex SC 20 oz.', 40]]);
    expect(await askNow()).toBeNull(); // the same when we buy it in two sizes, and each goes by its invoice title
    await keep(ids.brand, ids.market, 50, { seller_name: 'Somebody LLC' });
    await keep(ids.brand, ids.guess, 40, { shipping: { amount: 5, basis: 'estimated' } });
    expect(await askNow()).toBeNull();
    await price(ids.brand, ids.store, 80);
    expect(await askNow()).toMatchObject({ wantedPrice: 80, wantedFrom: 'Synthetic Store' });
  });

  test('a generic bought under the product of its brand goes by its own name', async () => {
    await knex('vendor_pricing').where({ product_id: ids.brand }).update({ vendor_product_url: 'https://www.siteone.com/en/70001-quillmark-sc-termiticide-78-oz/p/1' });
    await buy('100000001-001', '2026-12-16', [['Quillmark SC Termiticide 78 oz.', 88]]);
    expect((await find({ q: 'Zorvex SC' })).result.paid).toMatchObject([{ name: 'Quillmark SC', price: 88 }]);
    await buy('100000002-001', '2026-12-10', [['Zorvex SC 78 oz.', 100]]);
    const paid = (await find({ q: 'Zorvex SC' })).result.paid.map((line) => [line.name, line.price]);
    expect(paid.sort()).toEqual([['Quillmark SC Termiticide 78 oz.', 88], ['Zorvex SC 78 oz.', 100]]);
  });

  test('what SiteOne asked us later stands in for the saved price; another size, a case or an older read does not', async () => {
    const read = (title, dollars, extra = {}) => saveReadings(new Map([['70001', { status: 'found', title, price: dollars, uom: 'EA', ...extra }]]), { conn: knex, now: extra.at || now });
    const brand = async () => (await find({ q: 'Zorvex SC' })).result.offers.filter((o) => !o.generic).map((o) => [o.price, o.checkedOn]);
    await read('Zorvex SC 78 oz.', 50, { at: new Date('2026-12-10T15:00:00Z') });
    expect(await brand()).toEqual([[99, '2026-12-20']]);
    await read('Zorvex SC 20 oz.', 30, { at: new Date('2026-12-22T15:00:00Z') });
    expect(await brand()).toEqual([[99, '2026-12-20']]);
    await read('Zorvex SC 78 oz.', 300, { uom: 'CS', at: new Date('2026-12-23T15:00:00Z') });
    expect(await brand()).toEqual([[99, '2026-12-20']]);
    await read('Zorvex SC 78 oz.', 105, { at: new Date('2026-12-24T15:00:00Z') });
    expect(await brand()).toEqual([[105, '2026-12-24']]);
    await read('Brindle Dust 78 oz.', 12, { at: new Date('2026-12-26T15:00:00Z') }); // the number is another product's
    expect(await brand()).toEqual([[99, '2026-12-20']]);
    await read('Zorvex SC 78 oz.', null, { status: 'by_request', at: new Date('2026-12-27T15:00:00Z') });
    expect(await brand()).toEqual([]);
    await read('Zorvex SC 78 oz.', null); // the page showed no price: that answers nothing
    expect(await brand()).toEqual([]);
  });

  test('a price list row too old to show still finds the price SiteOne asked us this week', async () => {
    await knex('vendor_pricing').where({ product_id: ids.brand }).update({ last_checked_at: new Date('2026-07-01T12:00:00Z') });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([86]);
    await saveReadings(new Map([['70001', { status: 'found', title: 'Zorvex SC 78 oz.', price: 105, uom: 'EA' }]]), { conn: knex, now });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([86, 105]);
  });

  test('an approval taken back for one brand does not borrow the date of the same generic at another', async () => {
    await knex('approved_product_generics').where({ generic_name: 'Quillmark SC' }).update({ active: false });
    await knex('approved_product_generics').insert({ product_name: 'Brindle Dust', product_id: ids.other, generic_name: 'Quillmark SC', buy_ok: true, approved_on: '2026-12-02' });
    await price(ids.brand, ids.store, 50, { vendor_product_url: 'https://store.example/quillmark-sc-78-oz' });
    expect(offer(await find({ q: 'Zorvex SC' }), 50)).toMatchObject({ approvedOn: null, action: 'ask_match' });
  });

  test('a store the later check found sold out is not shown at its earlier price, until it is in stock again', async () => {
    await price(ids.brand, ids.store, 60);
    await keep(ids.brand, ids.store, 60, { availability: 'out_of_stock' });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([86, 99]);
    await knex('price_snapshots').update({ captured_at: new Date('2026-12-24T12:00:00Z') });
    await keep(ids.brand, ids.store, 60);
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([60, 86, 99]);
  });

  test('a listing found sold out by any source later ends the price the weekly check kept', async () => {
    await knex('vendor_pricing').where({ product_id: ids.generic }).del();
    await keep(ids.brand, ids.siteone, 97);
    await keep(ids.brand, ids.store, 60);
    await knex('price_snapshots').update({ captured_at: new Date('2026-12-22T12:00:00Z') });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([60, 97]);
    await saveReadings(new Map([['70001', { status: 'missing' }]]), { conn: knex, now: new Date('2026-12-24T15:00:00Z') });
    await price(ids.brand, ids.store, 60, { availability_status: 'out_of_stock', last_checked_at: new Date('2026-12-24T12:00:00Z') });
    expect((await find({ q: 'Zorvex SC' })).result.offers).toEqual([]);
  });

  test('a price read later does not make an old sold-out newer than a check that found it in stock', async () => {
    await knex('vendor_pricing').where({ product_id: ids.brand }).update({ availability_status: 'out_of_stock' }); // as of Dec 20
    await keep(ids.brand, ids.siteone, 97);
    await knex('price_snapshots').update({ captured_at: new Date('2026-12-24T12:00:00Z') });
    await saveReadings(new Map([['70001', { status: 'found', title: 'Zorvex SC 78 oz.', price: 98, uom: 'EA' }]]), { conn: knex, now });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([86, 97]);
  });

  test('a reading from weeks ago still replaces an older price, and takes down every copy of the listing', async () => {
    const url = 'https://www.siteone.com/en/70002-quillmark-sc-78-oz/p/2';
    await knex('vendor_pricing').whereIn('product_id', [ids.brand, ids.generic]).del();
    await price(ids.brand, ids.store, 99);
    const saved = { vendor_sku: '70002', vendor_product_url: url, last_checked_at: new Date('2026-11-08T12:00:00Z') };
    await price(ids.generic, ids.siteone, 80, saved);
    await price(ids.brand, ids.siteone, 80, saved);
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([80, 99]);
    await saveReadings(new Map([['70002', { status: 'by_request', title: 'Quillmark SC 78 oz.', uom: 'EA' }]]), { conn: knex, now: new Date('2026-11-18T15:00:00Z') });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([99]);
  });

  test('searched by its own name, a generic of two brands goes by the approvals that stand, and asks first when they differ', async () => {
    const best = async () => (await find({ q: 'Quillmark SC' })).result.offers.find((o) => o.price === 86);
    await knex('approved_product_generics').where({ generic_name: 'Quillmark SC' }).update({ active: false });
    await knex('approved_product_generics').insert({ product_name: 'Zorvex SC Plus', product_id: ids.plus, generic_name: 'Quillmark SC', buy_ok: true, approved_on: '2026-12-02' });
    expect((await best()).action).toBe('not_cheaper'); // its brand has no price to beat
    await price(ids.plus, ids.store, 95, { vendor_product_url: 'https://store.example/zorvex-sc-plus' });
    expect(await best()).toMatchObject({ action: 'buy', approvedOn: '2026-12-02', brand: 'Zorvex SC Plus' });
    await knex('approved_product_generics').where({ product_id: ids.brand }).update({ active: true, buy_ok: false });
    expect(await best()).toMatchObject({ action: 'ask_match' });
  });

  test('a sold-out jug has no say in how the piece packs are compared', async () => {
    await knex('products_catalog').where({ id: ids.plus }).update({ container_size: '25 count', unit_size_oz: null });
    await price(ids.plus, ids.store, 50, { quantity: '25 count' });
    await price(ids.plus, ids.siteone, 40, { availability_status: 'out_of_stock' });
    const found = await find({ q: 'Zorvex SC Plus' });
    expect(found.result.offers).toMatchObject([{ price: 50, per: 'each', rate: 2 }]);
    expect(bestOf(found).price).toBe(50);
  });

  test('a listing SiteOne took down, read without a name, is not something to buy', async () => {
    await saveReadings(new Map([['70001', { status: 'missing' }]]), { conn: knex, now });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([86]);
  });

  test('of two prices for one size at one store the later one counts, also when it went up; another size is its own line', async () => {
    await price(ids.brand, ids.store, 60);
    await keep(ids.brand, ids.store, 75);
    await keep(ids.brand, ids.store, 75, { quantity: '20 oz' });
    const { offers } = (await find({ q: 'Zorvex SC' })).result;
    expect(offers.filter((o) => o.store === 'Synthetic Store').map((o) => [o.price, o.pack])).toEqual([[75, '78 oz'], [75, '20 oz']]);
  });

  test('a guessed delivery stays the guess the check made, and a store selling its own goods is not another seller', async () => {
    await knex('vendors').where({ id: ids.market }).update({ name: 'Walmart Business' });
    await keep(ids.brand, ids.market, 40, { seller_name: 'Walmart.com', source_url: 'https://www.walmart.com/ip/1', shipping: { amount: 0, basis: 'estimated' } });
    expect(offer(await find({ q: 'Zorvex SC' }), 40)).toMatchObject({ delivered: 40, seller: null, shipping: { amount: 0, estimated: true } });
    await keep(ids.brand, ids.market, 39, { source_url: 'https://www.walmart.com/ip/2' }); // the page names no seller
    const unnamed = await find({ q: 'Zorvex SC' });
    expect(offer(unnamed, 39).seller).toBe('a seller the page does not name');
    expect(bestOf(unnamed).price).toBe(86);
  });

  test('a pack of unknown size still shows its stated delivery, and says when the delivery cost is not known', async () => {
    await price(ids.plus, ids.store, 55, { quantity: null, shipping_cost: 10, landed_cost: 65 });
    await price(ids.plus, ids.guess, 50, { quantity: null, shipping_cost: null, landed_cost: 50 }); // typed in with no delivery cost
    const found = await find({ q: 'Zorvex SC Plus' });
    expect(offer(found, 55)).toMatchObject({ delivered: 65, deliveryKnown: true });
    expect(offer(found, 50)).toMatchObject({ delivered: 50, deliveryKnown: false });
    await price(ids.plus, ids.market, 45, { quantity: null, shipping_cost: null, landed_cost: 60 }); // a total with no delivery cost beside it
    expect(offer(await find({ q: 'Zorvex SC Plus' }), 45)).toMatchObject({ delivered: 45, deliveryKnown: false });
    expect(found.result.best).toBeNull();
  });

  test('one price saved under the brand and under its generic is one line, as it was read last', async () => {
    await price(ids.brand, ids.store, 70, { vendor_product_url: 'https://store.example/quillmark-sc-78-oz', last_checked_at: new Date('2026-12-01T12:00:00Z') });
    await price(ids.generic, ids.store, 70, { quantity: '78 fl oz' });
    expect((await find({ q: 'Zorvex SC' })).result.offers.filter((o) => o.price === 70)).toMatchObject([{ name: 'Quillmark SC', checkedOn: '2026-12-20' }]);
  });

  test('an old price, a sold-out one and a kept one already on the price list add no line', async () => {
    await price(ids.brand, ids.store, 10, { last_checked_at: new Date('2026-07-01T12:00:00Z') });
    await price(ids.brand, ids.market, 11, { availability_status: 'out_of_stock' });
    await keep(ids.brand, ids.siteone, 99);
    await knex('price_snapshots').insert({ product_id: ids.brand, vendor_id: ids.store, price: 12, quantity: '78 oz', source_type: 'weekly_price_check', captured_at: new Date('2026-09-01T12:00:00Z') });
    expect((await find({ q: 'Zorvex SC' })).result.offers.map((o) => o.price)).toEqual([86, 99]);
  });
});
