// Price watch on a real database: SiteOne's price today against the first and last price paid and the rep's sheet.
// Every price here is made up.
const { randomUUID } = require('crypto');
const knexFactory = require('knex');
const readings = require('../models/migrations/20261224101000_siteone_price_readings');
const generics = require('../models/migrations/20261224070000_approved_product_generics');
const buyOk = require('../models/migrations/20261224090000_approved_generics_buy_ok');
const ownProduct = require('../models/migrations/20261224093000_approved_generics_own_product');
const { runPriceWatch, itemsToRead, saveReadings, saveBid } = require('../services/price-scan/price-watch');
const { loadItems } = require('../services/price-scan/invoice-check');
const { selectScanProducts } = require('../services/price-scan/weekly-scan');

jest.mock('../models/db', () => jest.fn());

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
const TABLES = ['emails', 'email_attachments', 'products_catalog', 'product_aliases', 'vendors', 'vendor_pricing', 'price_snapshots'];
const ZORVEX = 'Zorvex Pro Insect Growth Regulator 1 pt. Bottle';
const QUILL = 'Quillmark Dust Insecticide 1 lb. Bottle';

describeDb('SiteOne price watch through PostgreSQL', () => {
  const schema = `price_watch_${randomUUID().replace(/-/g, '')}`;
  const now = new Date('2026-12-28T15:00:00Z');
  const siteone = randomUUID();
  let knex;

  async function invoice(number, day, lines) {
    const subtotal = lines.reduce((sum, [, q, p]) => sum + q * p, 0);
    const [email] = await knex('emails').insert({
      gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'orders@siteone.com', received_at: new Date(`${day}T18:00:00Z`),
      subject: `SiteOne Confirmation : Invoice #${number}`, body_text: '',
      authentication_results: 'mx.google.com; dkim=pass header.d=siteone.com; dmarc=pass header.from=siteone.com',
    }).returning('id');
    await knex('email_attachments').insert({
      email_id: email.id ?? email, filename: 'invoice.pdf', is_invoice: true,
      extracted_data: JSON.stringify({
        invoice_number: number, invoice_date: day, subtotal, tax: 7, total: subtotal + 7,
        line_items: lines.map(([description, quantity, price, uom = 'EA']) => ({ description, quantity, unit_price: price, total: quantity * price, uom })),
      }),
    });
  }
  async function removeInvoice(number) {
    const ids = (await knex('emails').where('subject', 'like', `%${number}`).select('id')).map((e) => e.id);
    await knex('email_attachments').whereIn('email_id', ids).del();
    await knex('emails').whereIn('id', ids).del();
  }
  const read = (entries, day = now) => saveReadings(new Map(Object.entries(entries)), { conn: knex, now: day });
  const found = (title, price, uom = 'Each') => ({ status: 'found', title, price, uom });
  const line = (lineNo, itemNumber, title, unitPrice, extra = {}) => ({ lineNo, itemNumber, title, unitPrice, uom: 'EA', note: null, noLongerSold: false, ...extra });
  const watch = () => runPriceWatch({ conn: knex, now });

  beforeAll(async () => {
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await knex.raw('CREATE SCHEMA ??', [schema]);
    for (const table of TABLES) await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    await generics.up(knex);
    await buyOk.up(knex);
    await ownProduct.up(knex);
    await readings.up(knex);
    await knex('vendors').insert({ id: siteone, name: 'SiteOne' });
    const product = randomUUID();
    await knex('products_catalog').insert({ id: product, name: 'Zorvex Pro', category: 'insecticide', container_size: '16 fl oz', unit_size_oz: 16, active: true });
    await knex('vendor_pricing').insert({
      product_id: product, vendor_id: siteone, vendor_sku: 'ZX-1', price: 60, price_amount: 60, quantity: '16 fl oz',
      approval_status: 'approved', is_active: true, last_checked_at: new Date('2026-12-20T12:00:00Z'),
    });
    await invoice('200000001-001', '2026-06-10', [[ZORVEX, 2, 50]]);
    await invoice('200000002-001', '2026-12-10', [[ZORVEX, 1, 60], [QUILL, 4, 20]]);
  }, 60000);

  beforeEach(() => knex('siteone_price_readings').del());
  afterAll(async () => {
    if (!knex) return;
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  test('a price above the first price, the last price and the sheet is reported with its yearly cost', async () => {
    await saveBid({ number: '9000001', createdOn: '2026-11-02', expiresOn: '2026-12-02', lines: [line(1, 'ZX-1', ZORVEX, 60)] }, { conn: knex });
    await read({ 'ZX-1': found(ZORVEX, 64) });
    const { wentUp, read: count, readOn } = await watch();
    expect([count, readOn]).toEqual([1, '2026-12-28']);
    expect(wentUp).toHaveLength(1);
    expect(wentUp[0]).toMatchObject({
      itemNumber: 'ZX-1', price: 64, first: { price: 50, on: '2026-06-10' }, last: { price: 60, on: '2026-12-10' },
      quote: { price: 60, number: '9000001', expiresOn: '2026-12-02', ended: true }, up: { quote: 4, first: 14, last: 4 }, yearlyCost: 42,
    });
  });

  test('another size of the same product under our item number is not compared', async () => {
    await read({ 'ZX-1': { ...found('Zorvex Pro Insect Growth Regulator', 60), sizeText: '20 oz. Bottle' } });
    expect(await watch()).toMatchObject({ read: 1, wentUp: [], notRead: ['Zorvex Pro', QUILL] });
  });

  test('a pack, or a listing with two sizes, is not the single bottle we bought', async () => {
    for (const title of ['Zorvex Pro Insect Growth Regulator 1 pt. Bottle 2-Pack', 'Zorvex Pro Insect Growth Regulator 16 oz or 32 oz']) {
      await knex('siteone_price_readings').del();
      await read({ 'ZX-1': found(title, 66) });
      expect(await watch()).toMatchObject({ read: 1, wentUp: [], notRead: ['Zorvex Pro', QUILL] });
    }
  });

  test('two sizes of one product are each watched against their own price', async () => {
    const quart = 'Zorvex Pro Insect Growth Regulator 1 qt. Bottle';
    await invoice('200000003-001', '2026-12-20', [[quart, 1, 90]]);
    try {
      await read({ 'ZX-1': found(ZORVEX, 64), 'ZX-2': found(quart, 99) });
      const { wentUp, notRead } = await watch();
      expect(wentUp.map((l) => [l.itemNumber, l.name, l.last.price, l.up.last])).toEqual([['ZX-1', ZORVEX, 60, 4], ['ZX-2', quart, 90, 9]]);
      expect(notRead).toEqual([QUILL]);
      // Our item number with a name that fits both sizes says nothing.
      await knex('siteone_price_readings').del();
      await read({ 'ZX-1': found('Zorvex Pro Insect Growth Regulator', 64) });
      expect(await watch()).toMatchObject({ wentUp: [], notRead: expect.arrayContaining([ZORVEX, quart]) });
    } finally {
      await removeInvoice('200000003-001');
    }
  });

  test('cases and names without a size keep their own history, also next to a single of the same name', async () => {
    const [small, big] = ['Zorvex Pro Bait Station Size 20', 'Zorvex Pro Bait Station Size 30'];
    await invoice('200000004-001', '2026-07-01', [[ZORVEX, 4, 400, 'CS'], [small, 1, 30], [big, 1, 45]]);
    await invoice('200000005-001', '2026-12-15', [[ZORVEX, 1, 420, 'CS']]);
    try {
      await read({ 'ZX-1': found(ZORVEX, 64), 'ZX-C': found(ZORVEX, 440, 'Case'), S20: found(small, 33), S30: found(big, 50) });
      const lines = (await watch()).wentUp.map((l) => [l.itemNumber, l.first.price, l.last.price, l.boughtInYear]);
      expect(lines.sort()).toEqual([['S20', 30, 30, 1], ['S30', 45, 45, 1], ['ZX-1', 50, 60, 3], ['ZX-C', 400, 420, 5]]);
      // The same name without its unit could be the single or the case.
      await knex('siteone_price_readings').del();
      await read({ 'ZX-1': { ...found(ZORVEX, 64), uom: null } });
      expect((await watch()).wentUp).toEqual([]);
    } finally {
      await removeInvoice('200000004-001');
      await removeInvoice('200000005-001');
    }
  });

  test('a listing whose title and chosen size or pack differ is not compared', async () => {
    for (const sizeText of ['20 oz. Bottle', '1 pt. 2-Pack']) {
      await knex('siteone_price_readings').del();
      await read({ 'ZX-1': { ...found(ZORVEX, 66), sizeText } });
      expect(await watch()).toMatchObject({ read: 1, wentUp: [] });
    }
  });

  test('the reader names a single listing twice: a pack we buy by that name is still found, 1.6 oz is not 16 oz', async () => {
    const pack = 'Quillmark Gel 16 oz. 2-Pack';
    await invoice('200000006-001', '2026-12-16', [[pack, 1, 70], ['Quillmark Paste 1.6 oz. Tube', 1, 20]]);
    try {
      await read({ 'QG-2': { ...found(pack, 77), sizeText: pack }, 'QP-16': found('Quillmark Paste 16 oz. Tube', 25) });
      expect((await watch()).wentUp.map((l) => [l.itemNumber, l.up.last])).toEqual([['QG-2', 7]]);
    } finally {
      await removeInvoice('200000006-001');
    }
  });

  test('a sheet price of another size under the same item number is not compared', async () => {
    const sheet = (number, title) => saveBid({ number, createdOn: '2026-12-02', expiresOn: '2027-01-02', lines: [line(1, 'ZX-1', title, 55)] }, { conn: knex });
    await read({ 'ZX-1': found(ZORVEX, 64) });
    await sheet('9000005', 'Zorvex Pro Insect Growth Regulator 1 qt.');
    expect((await watch()).wentUp[0]).toMatchObject({ quote: null, up: { quote: null } });
    await sheet('9000006', 'Zorvex Pro IGR 16 oz.');
    expect((await watch()).wentUp[0]).toMatchObject({ quote: { number: '9000006' }, up: { quote: 9 } });
  });

  test('a price read before we bought, or before the sheet, says nothing about a rise since', async () => {
    await saveBid({ number: '9000004', createdOn: '2026-12-08', expiresOn: '2027-03-08', lines: [line(1, 'ZX-1', ZORVEX, 58)] }, { conn: knex });
    await read({ 'ZX-1': found(ZORVEX, 64) }, new Date('2026-12-05T15:00:00Z'));
    expect((await watch()).wentUp[0].up).toEqual({ quote: null, first: 14, last: null });
  });

  test('the first price paid stays the first, also after a year', async () => {
    await read({ 'ZX-1': found(ZORVEX, 60) });
    const later = await runPriceWatch({ conn: knex, now: new Date('2027-07-20T15:00:00Z') });
    expect(later.read).toBe(0); // the reading is too old by then
    await read({ 'ZX-1': found(ZORVEX, 60) }, new Date('2027-07-20T15:00:00Z'));
    expect((await runPriceWatch({ conn: knex, now: new Date('2027-07-20T15:00:00Z') })).wentUp[0]).toMatchObject({ first: { price: 50, on: '2026-06-10' }, boughtInYear: 1 });
  });

  test('a price read for another item under our item number is not this product', async () => {
    await read({ 'ZX-1': found('Atticus Other Growth Regulator 1 pt. Bottle', 66) });
    expect(await watch()).toMatchObject({ read: 1, wentUp: [], notRead: ['Zorvex Pro', QUILL] });
  });

  test('an item without a catalog product is matched by the name on the invoice', async () => {
    await read({ 'QM-9': found(`${QUILL} (QGCY)`, 22) });
    expect((await watch()).wentUp[0]).toMatchObject({ itemNumber: 'QM-9', key: expect.stringMatching(/^title:/), last: { price: 20, on: '2026-12-10' }, up: { last: 2 }, yearlyCost: 8 });
  });

  test('a case price, a price that did not move and an old reading are not a rise', async () => {
    await read({ 'ZX-1': found(ZORVEX, 70, 'Case'), 'QM-9': found(QUILL, 20.1) });
    expect(await watch()).toMatchObject({ wentUp: [], notRead: ['Zorvex Pro'] });
    await knex('siteone_price_readings').del();
    await read({ 'ZX-1': found(ZORVEX, 70) }, new Date('2026-11-01T15:00:00Z'));
    expect(await watch()).toMatchObject({ read: 0, wentUp: [], readOn: null });
  });

  test('a sheet price that ends within two weeks is a reminder, for items we buy only', async () => {
    await saveBid({ number: '9000002', createdOn: '2026-12-08', expiresOn: '2027-01-08', lines: [line(1, 'ZX-1', ZORVEX, 60), line(2, 'NEW-1', 'Never Bought Granules 50 lb. Bag', 30)] }, { conn: knex });
    await read({ 'ZX-1': found(ZORVEX, 60), 'NEW-1': found('Never Bought Granules 50 lb. Bag', 30) });
    expect((await watch()).endingSoon).toMatchObject([{ itemNumber: 'ZX-1', price: 60 }]);
    await knex('siteone_price_readings').where({ source: 'account' }).del(); // also with no price read this month
    expect((await watch()).endingSoon).toMatchObject([{ itemNumber: 'ZX-1', price: null, quote: { price: 60, expiresOn: '2027-01-08' } }]);
  });

  test('the newest reading and the newest sheet win, and saving the same day twice adds nothing', async () => {
    await read({ 'ZX-1': found(ZORVEX, 90) }, new Date('2026-12-20T15:00:00Z'));
    await read({ 'ZX-1': found(ZORVEX, 60) });
    await read({ 'ZX-1': found(ZORVEX, 99) });
    expect(await knex('siteone_price_readings').count('* as n').first()).toEqual({ n: '2' });
    expect((await watch()).wentUp[0]).toMatchObject({ price: 60, up: { first: 10, last: null } });
  });

  test('what is not sold or has no price is kept as such; the list to read is what we buy and what was quoted', async () => {
    await read({ A: { status: 'missing' }, B: { status: 'by_request', title: 'B', price: null, uom: null }, C: { status: 'ambiguous' } });
    expect(await knex('siteone_price_readings').orderBy('item_number').pluck('status')).toEqual(['not_sold', 'by_request', 'no_price']);
    await saveBid({ number: '9000003', createdOn: '2026-12-08', expiresOn: '2027-03-08', lines: [line(1, 'Q-1', 'Quoted', 5), line(2, 'OLD-NLA', 'Gone', 5, { noLongerSold: true })] }, { conn: knex });
    expect(await itemsToRead({ conn: knex, now })).toEqual({ itemNumbers: ['ZX-1', 'Q-1'], names: [ZORVEX, QUILL] });
    // Once a listing was found by its name, its number is known.
    await read({ 'QM-9': found(QUILL, 20) });
    expect(await itemsToRead({ conn: knex, now })).toEqual({ itemNumbers: ['ZX-1', 'QM-9', 'Q-1'], names: [ZORVEX] });
  });

  describe('a quoted price SiteOne does not hold', () => {
    const quote = (lines, createdOn = '2026-11-02') => saveBid({ number: '9000010', createdOn, expiresOn: '2026-12-02', lines }, { conn: knex });
    const broken = async () => (await watch()).broken.map((item) => [item.itemNumber, item.quote.price, item.price, item.billed]);

    test('is found on the newest invoice, with no price read', async () => {
      await quote([line(1, 'ZX-1', ZORVEX, 55), line(2, 'QM-9', QUILL, 20)]);
      expect(await broken()).toEqual([['ZX-1', 55, 60, true]]);
    });

    test('is found on the site for an item we never bought', async () => {
      await quote([line(1, 'NEW-1', 'Never Bought Granules 50 lb. Bag', 30)]);
      await read({ 'NEW-1': found('Never Bought Granules 50 lb. Bag', 36) });
      expect(await broken()).toEqual([['NEW-1', 30, 36, false]]);
    });

    test('the newest of the two speaks: an honored invoice clears an older site price, a later site price counts', async () => {
      await quote([line(1, 'ZX-1', ZORVEX, 60)]);
      await read({ 'ZX-1': found(ZORVEX, 66) }, new Date('2026-12-05T15:00:00Z'));
      expect(await broken()).toEqual([]); // billed at 60 on Dec 10
      await read({ 'ZX-1': found(ZORVEX, 66) });
      expect(await broken()).toEqual([['ZX-1', 60, 66, false]]);
    });

    test('a later read that found no price, or none for months, does not say the quote is held', async () => {
      await quote([line(1, 'NEW-1', 'Never Bought Granules 50 lb. Bag', 30)]);
      await read({ 'NEW-1': found('Never Bought Granules 50 lb. Bag', 36) }, new Date('2026-11-10T15:00:00Z'));
      await read({ 'NEW-1': { status: 'ambiguous' } });
      expect(await broken()).toEqual([['NEW-1', 30, 36, false]]);
      await read({ 'NEW-1': found('Never Bought Granules 50 lb. Bag', 30) }, new Date('2026-12-27T15:00:00Z'));
      expect(await broken()).toEqual([]);
    });

    test('an invoice from before the quote says nothing', async () => {
      await quote([line(1, 'ZX-1', ZORVEX, 55)], '2026-12-15');
      expect(await broken()).toEqual([]);
    });
  });

  describe('SiteOne\'s price as last read, in place of an older saved one', () => {
    const asked = async () => (await selectScanProducts(knex, { siteoneId: siteone })).map((spec) => spec.product.baseline.price);
    const best = async () => (await loadItems({ conn: knex, now })).items.find((item) => item.name === 'Zorvex Pro').best;

    test('is what an ask starts from and what our invoices are held against', async () => {
      expect([await asked(), (await best()).price]).toEqual([[60], 60]);
      await read({ 'ZX-1': found(ZORVEX, 48) });
      expect([await asked(), (await best()).price]).toEqual([[48], 48]);
    });

    test('a price typed in after the read stands, though its stock was checked earlier', async () => {
      await read({ 'ZX-1': found(ZORVEX, 48) }, new Date('2026-12-27T15:00:00Z'));
      const row = await knex('vendor_pricing').where({ vendor_sku: 'ZX-1' }).first();
      const [snapshot] = await knex('price_snapshots').insert({
        product_id: row.product_id, vendor_id: siteone, price: 60, captured_at: now, source_type: 'manual',
      }).returning('id');
      await knex('vendor_pricing').where({ id: row.id }).update({ latest_snapshot_id: snapshot.id });
      try {
        expect([await asked(), (await best()).price]).toEqual([[60], 60]);
      } finally {
        await knex('vendor_pricing').where({ id: row.id }).update({ latest_snapshot_id: null });
        await knex('price_snapshots').where({ id: snapshot.id }).del();
      }
      expect([await asked(), (await best()).price]).toEqual([[48], 48]);
    });

    test('another size under our item number leaves the saved price', async () => {
      await read({ 'ZX-1': found('Zorvex Pro Insect Growth Regulator 1 qt. Bottle', 48) });
      expect([await asked(), (await best()).price]).toEqual([[60], 60]);
    });

    test('an item it no longer sells to us is no price to buy at', async () => {
      await read({ 'ZX-1': { status: 'missing' } });
      expect(await best()).toBeNull();
    });
  });
});
