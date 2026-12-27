// The week's usual SiteOne order on the migrated PostgreSQL, through the real invoice reader and matcher.
// Everything is written in one transaction that is rolled back.
const { randomUUID } = require('crypto');
const knexFactory = require('knex');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { readUsualOrder } = require('../services/procurement/usual-order');

const LINE = 'CSI-Pest Taurus SC Broad Spectrum Liquid Concentrate Termiticide/Insecticide 78 fl oz. Bottle (QGCY)';
const now = new Date('2026-12-21T15:00:00Z'); // a Monday

jest.setTimeout(60000);
const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('the usual SiteOne order, on PostgreSQL', () => {
  let conn;
  let trx;
  let id;
  const invoice = async (number, day, quantity) => {
    const [email] = await trx('emails').insert({
      gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'orders@siteone.com', received_at: new Date(`${day}T18:00:00Z`),
      subject: `SiteOne Confirmation : Invoice #${number}`, body_text: '',
      authentication_results: 'mx.google.com; dkim=pass header.d=siteone.com; dmarc=pass header.from=siteone.com',
    }).returning('id');
    await trx('email_attachments').insert({
      email_id: email.id, filename: 'invoice.pdf', is_invoice: true,
      extracted_data: JSON.stringify({ invoice_number: number, invoice_date: day, subtotal: quantity * 90, tax: 7, total: quantity * 90 + 7, line_items: [{ description: LINE, quantity, unit_price: 90, total: quantity * 90, uom: 'EA' }] }),
    });
  };
  const read = async (over = {}) => (await readUsualOrder({ knex: trx, now, ...over })).filter((item) => item.productId === id);

  beforeAll(async () => {
    conn = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    trx = await conn.transaction();
    id = randomUUID();
    await trx('products_catalog').where({ name: 'Taurus SC' }).del();
    // Plenty on the shelf: the count must not matter.
    await trx('products_catalog').insert({ id, name: 'Taurus SC', category: 'insecticide', active: true, inventory_unit: 'fl_oz', container_size: '78 fl oz', inventory_on_hand: 9999, no_restock: false });
    const vendor = (await trx('vendors').whereRaw("lower(name) = 'siteone'").first('id'))?.id || randomUUID();
    await trx('vendors').insert({ id: vendor, name: 'SiteOne', active: true }).onConflict('id').merge(['active']);
    await trx('vendor_pricing').insert({ id: randomUUID(), product_id: id, vendor_id: vendor, price: 90, price_amount: 90, shipping_cost: 0, tax_rate: 0, quantity: '78 fl oz', is_best_price: true, is_active: true, approval_status: 'approved' });
    await invoice('300000001-001', '2026-11-30', 2);
    await invoice('300000002-001', '2026-12-07', 2);
    await invoice('300000003-001', '2026-12-14', 2);
  });
  afterAll(async () => {
    await trx?.rollback();
    await conn?.destroy();
  });

  test('offers what a week usually takes, whatever the shelf count says', async () => {
    expect(await read()).toEqual([{ productId: id, name: 'Taurus SC', usual: true, buyQty: 156, note: 'Bought on 3 days in the past year, last Dec 14' }]);
    expect(await read({ needs: new Map([[id, 390]]) })).toMatchObject([{ buyQty: 390 }]);
  });
  test('leaves out one already on another list, one marked "Don\'t restock", and one now bought at another store', async () => {
    expect(await read({ listed: new Set([id]) })).toEqual([]);
    await trx('products_catalog').where({ id }).update({ no_restock: true });
    expect(await read()).toEqual([]);
    await trx('products_catalog').where({ id }).update({ no_restock: false });
    const other = randomUUID();
    await trx('vendors').insert({ id: other, name: 'Synthetic Store', active: true });
    await trx('vendor_pricing').where({ product_id: id }).update({ vendor_id: other });
    expect(await read()).toEqual([]);
  });
});
