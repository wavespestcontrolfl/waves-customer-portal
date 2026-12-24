// The SiteOne invoice check through PostgreSQL, with the real invoice reader, matcher, price ranking and migration.
// Synthetic rows only. Skips without DATABASE_URL; CI runs it.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

const { randomUUID } = require('crypto');
const knexFactory = require('knex');
const { runInvoiceCheck, invoiceSpendByProduct } = require('../services/price-scan/invoice-check');
const migration = require('../models/migrations/20261224070000_approved_product_generics');

const TABLES = ['emails', 'email_attachments', 'products_catalog', 'product_aliases', 'vendors', 'vendor_pricing'];
const TAURUS_LINE = 'CSI-Pest Taurus SC Broad Spectrum Liquid Concentrate Termiticide/Insecticide 78 fl oz. Bottle (QGCY)';
const NAVIGATOR_LINE = 'Navigator SC Termiticide/Insecticide 78 oz. (QGCY)';
const TEKKO_LINE = 'CSI-Pest Tekko Pro Insect Liquid Concentrate Growth Regulator 1 pt. Bottle';
const SPRAYER_LINE = 'LESCO Premium 2 Gal Pump Handheld Sprayer';
const siteOneUrl = (slug) => `https://www.siteone.com/en/${slug}/p/1`;

describeDb('SiteOne invoice check through PostgreSQL', () => {
  const schema = `invoice_check_${randomUUID().replace(/-/g, '')}`;
  const now = new Date('2026-12-28T15:00:00Z');
  const ids = { taurus: randomUUID(), tekko: randomUUID(), gentrol: randomUUID(), siteone: randomUUID(), amazon: randomUUID() };
  let knex;

  // One invoice email with its read lines: [title, quantity, unit price, unit].
  async function invoice(number, day, lines, { tax = 7, from = 'orders@siteone.com', total } = {}) {
    const subtotal = lines.reduce((sum, [, q, p]) => sum + Math.round(q * p * 100) / 100, 0);
    const billing = from.endsWith('billtrust.com');
    const [email] = await knex('emails').insert({
      gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: from, received_at: new Date(`${day}T18:00:00Z`),
      subject: billing ? 'Acct No. 1: Your Invoice From SiteOne Landscape Supply' : `SiteOne Confirmation : Invoice #${number}`,
      body_text: billing ? `Invoice ${number}` : '',
      authentication_results: `mx.google.com; dkim=pass header.d=${from.split('@')[1]}; dmarc=pass header.from=${from.split('@')[1]}`,
    }).returning('id');
    await knex('email_attachments').insert({
      email_id: email.id ?? email, filename: 'invoice.pdf', is_invoice: true,
      extracted_data: JSON.stringify({
        invoice_number: number, invoice_date: day, subtotal, tax, total: total ?? subtotal + tax,
        line_items: lines.map(([description, quantity, price, uom = 'EA']) => ({ description, quantity, unit_price: price, total: Math.round(quantity * price * 100) / 100, uom })),
      }),
    });
  }
  const price = (productId, vendorId, amount, quantity, url, extra = {}) => knex('vendor_pricing').insert({
    product_id: productId, vendor_id: vendorId, price: amount, price_amount: amount, quantity, vendor_product_url: url,
    shipping_cost: 0, landed_cost: amount, approval_status: 'approved', is_active: true, last_checked_at: new Date('2026-12-20T12:00:00Z'), ...extra,
  });
  const item = (result, name) => [...result.top, ...result.rest, ...result.checkItems].find((i) => i.name === name);

  beforeAll(async () => {
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await knex.raw('CREATE SCHEMA ??', [schema]);
    for (const table of TABLES) await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    await knex('vendors').insert([{ id: ids.siteone, name: 'SiteOne' }, { id: ids.amazon, name: 'Amazon' }]);
    await knex('products_catalog').insert([
      { id: ids.taurus, name: 'Taurus SC', category: 'insecticide', container_size: '78 fl oz', unit_size_oz: 78, active: true },
      { id: ids.tekko, name: 'Tekko Pro IGR', category: 'insecticide', container_size: '16 fl oz', unit_size_oz: 16, active: true },
      { id: ids.gentrol, name: 'Gentrol IGR', category: 'insecticide', container_size: '16 fl oz', unit_size_oz: 16, active: true },
    ]);
    await migration.up(knex); // creates its table in this schema and links this schema's products
    await price(ids.taurus, ids.siteone, 88, '78 fl oz', siteOneUrl('13752-navigator-sc-termiticideinsecticide-78-oz-qgcy'));
    await price(ids.taurus, ids.amazon, 70, '78 fl oz', 'https://www.amazon.com/dp/X', { approval_status: 'pending' });
    await price(ids.tekko, ids.siteone, 61, '16 fl oz', siteOneUrl('82100005-csi-pest-tekko-pro-insect-liquid-concentrate-growth-regulator-1-pt-bottle'));
    await price(ids.tekko, ids.amazon, 40, '16 fl oz', 'https://www.amazon.com/dp/Y', { last_checked_at: new Date('2026-07-01T12:00:00Z') });
    await price(ids.gentrol, ids.amazon, 50, '16 fl oz', 'https://www.amazon.com/dp/Z');

    await invoice('100000001-001', '2026-09-08', [[TAURUS_LINE, 2, 102.72]], { tax: 0 }); // tax inside the price
    await invoice('100000002-001', '2026-11-20', [[TAURUS_LINE, 1, 96]]);
    await invoice('100000003-001', '2026-12-03', [[TAURUS_LINE, 2, 100], [TEKKO_LINE, 1, 61], ['Gentrol IGR Pest Control 1 pt.', 1, 110]]);
    await invoice('100000003-001', '2026-12-04', [[TAURUS_LINE, 2, 100], [TEKKO_LINE, 1, 61], ['Gentrol IGR Pest Control 1 pt.', 1, 110]], { from: 'siteoneus@billtrust.com' });
    await invoice('100000004-001', '2026-12-18', [[SPRAYER_LINE, 1, 60]]);
    await invoice('100000005-001', '2026-12-21', [[`${SPRAYER_LINE} (Credit Reason: Damaged)`, -1, 60], [TAURUS_LINE, 1, 100]]);
    await invoice('100000006-001', '2026-12-22', [[TAURUS_LINE, 5, 120]], { total: 1 }); // does not add up
  }, 60000);

  afterAll(async () => {
    if (!knex) return;
    await knex.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await knex.destroy();
  });

  test('the migration lists the 24 approved pairs, linked where one active product has the name, and runs once', async () => {
    await migration.up(knex);
    const rows = await knex('approved_product_generics').select('product_name', 'product_id', 'generic_name', 'former_name');
    expect(rows).toHaveLength(24);
    expect(rows.filter((r) => r.product_id)).toEqual([
      { product_name: 'Taurus SC', product_id: ids.taurus, generic_name: 'Navigator SC', former_name: false },
    ]);
    expect(rows.filter((r) => r.former_name).map((r) => r.generic_name)).toEqual(['Alpine WSG']);
  });

  test('one invoice in two emails counts once; the better price is named as the approved generic', async () => {
    const result = await runInvoiceCheck({ conn: knex, now });
    const taurus = item(result, 'Taurus SC');
    expect(taurus.best).toMatchObject({ price: 88, vendor: 'SiteOne', generic: 'Navigator SC' });
    expect(taurus.boughtInWindow).toBe(3); // 2 + 1, not 5
    expect(taurus.overpaidInWindow).toBe(36); // 3 x (100 - 88); the pending $70 is not a price
    expect(taurus.previous).toEqual({ price: 100, on: '2026-12-03' });
    expect(taurus.lowest).toEqual({ price: 96, on: '2026-11-20' }); // the tax-included 102.72 is not in the history
    expect(taurus.risePerUnit).toBe(4);
    expect(result.overpaid).toBe(36);
  });

  test('a returned item is not money spent, and invoices that cannot be compared are named', async () => {
    const result = await runInvoiceCheck({ conn: knex, now });
    expect(result.spent).toBe(471); // 3 x 100 + 61 + 110, no sprayer
    expect(result.skipped).toEqual([{ invoice: '100000006-001', reason: 'total', receivedOn: '2026-12-22' }]);
  });

  test('an old price is no proof, and a price far below ours is an item to check, not a loss', async () => {
    const result = await runInvoiceCheck({ conn: knex, now });
    expect(item(result, 'Tekko Pro IGR')).toBeUndefined(); // matched by its listing; Amazon's July price is too old
    expect(result.checkItems.map((i) => [i.name, i.overpaidInWindow])).toEqual([['Gentrol IGR', 0]]);
  });

  test('invoice dollars per product, for the Monday ranking', async () => {
    const spend = await invoiceSpendByProduct(knex, { now });
    expect(Object.fromEntries(spend)).toEqual({ [ids.taurus]: 396, [ids.tekko]: 61, [ids.gentrol]: 110 });
  });

  test('after the switch, a Navigator line counts as saved against the last Taurus price', async () => {
    await invoice('100000007-001', '2026-12-26', [[NAVIGATOR_LINE, 2, 88]]);
    const result = await runInvoiceCheck({ conn: knex, now });
    expect(result.saved).toBe(24); // 2 x (100 - 88)
    expect(item(result, 'Taurus SC')?.overpaidPerUnit ?? 0).toBe(0);
  });

  describe('one product at a time', () => {
    let count = 200;
    const next = () => `100000${count += 1}-001`;
    // A product of its own, with an approved Amazon price for one 16 oz bottle.
    async function product(name, amount, extra = {}) {
      const id = randomUUID();
      await knex('products_catalog').insert({ id, name, category: 'insecticide', container_size: '16 fl oz', unit_size_oz: 16, active: true });
      await price(id, ids.amazon, amount, '16 fl oz', `https://www.amazon.com/dp/${id}`, extra);
      return name;
    }
    const check = async (name) => item(await runInvoiceCheck({ conn: knex, now }), name);
    const savedAt = async (when) => (await runInvoiceCheck({ conn: knex, now: new Date(when) })).saved;

    test('an overpay stays on the list, by its own size, after we buy another size at a fair price', async () => {
      const name = await product('Zorvex Alpha', 88);
      await invoice(next(), '2026-12-10', [[`${name} 16 oz.`, 1, 100]]);
      await invoice(next(), '2026-12-15', [[`${name} 8 oz.`, 1, 44]]);
      expect(await check(name)).toMatchObject({ overpaidInWindow: 12, overpaidPerUnit: 0, previous: null });
    });

    test('a case is not compared with a bottle: not with the best price, not with the last bottle', async () => {
      const name = await product('Zorvex Bravo', 90);
      await invoice(next(), '2026-12-10', [[`${name} 16 oz.`, 1, 130, 'CS']]);
      await invoice(next(), '2026-12-26', [[`${name} 16 oz.`, 1, 88]]);
      expect(await check(name)).toBeUndefined();
    });

    test('a saved price that includes sales tax is compared before tax', async () => {
      const name = await product('Zorvex Charlie', 100, { tax_rate: 0.07, landed_cost: 107 });
      await invoice(next(), '2026-12-10', [[`${name} 16 oz.`, 1, 105]]);
      expect(await check(name)).toMatchObject({ overpaidInWindow: 5, best: { price: 100 } });
    });

    test('a return on an invoice of its own, with negative tax, takes the purchase back', async () => {
      const name = await product('Zorvex Delta', 80);
      await invoice(next(), '2026-12-10', [[`${name} 16 oz.`, 2, 100]]);
      await invoice(next(), '2026-12-12', [[`${name} 16 oz. (Credit Reason: Unopened)`, -1, 100]], { tax: -7 });
      expect(await check(name)).toMatchObject({ boughtInWindow: 1, overpaidInWindow: 20, yearlySpend: 100 });
    });

    test('a rejected listing never says what a line bought', async () => {
      const name = await product('Zorvex Echo', 80);
      const [{ id }] = await knex('products_catalog').where({ name }).select('id');
      await price(id, ids.siteone, 80, '16 fl oz', siteOneUrl('999-mystery-bottle-16-oz'), { approval_status: 'rejected' });
      await invoice(next(), '2026-12-10', [['Mystery Bottle 16 oz.', 1, 100]]);
      expect(await check(name)).toBeUndefined();
    });

    test('dollars are the invoice line totals, to the cent', async () => {
      const name = await product('Zorvex Foxtrot', 70);
      await invoice(next(), '2026-12-10', [[`${name} 16 oz.`, 1, 82.345]]);
      await invoice(next(), '2026-12-11', [[`${name} 16 oz.`, 1, 82.345]]);
      expect((await check(name)).yearlySpend).toBe(164.7);
    });

    test('overpaid dollars come from the line total, not a rounded unit price', async () => {
      const name = await product('Zorvex Golf', 70);
      await invoice(next(), '2026-12-10', [[`${name} 16 oz.`, 2, 82.345]]);
      expect(await check(name)).toMatchObject({ overpaidInWindow: 24.69 }); // 164.69 - 140
    });

    test('a title that names a pack is not compared with one bottle', async () => {
      const name = await product('Zorvex Hotel', 90);
      await invoice(next(), '2026-12-10', [[`${name} 16 oz. 2-Pack`, 1, 120]]);
      expect(await check(name)).toBeUndefined();
    });

    test('the unit and EPA number SiteOne prints after the name do not hide the listing', async () => {
      const name = await product('Zorvex India', 90);
      const [{ id }] = await knex('products_catalog').where({ name }).select('id');
      await price(id, ids.siteone, 90, '16 fl oz', siteOneUrl('998-quillon-concentrate-16-oz'));
      await invoice(next(), '2026-12-10', [['Quillon Concentrate 16 oz. UOM:EA EPA# - 11111-22', 1, 100]]);
      expect(await check(name)).toMatchObject({ overpaidInWindow: 10 });
    });

    test('the copy that prints the tax is used, whichever arrives first', async () => {
      const name = await product('Zorvex Juliet', 90);
      const number = next();
      await invoice(number, '2026-12-10', [[`${name} 16 oz.`, 1, 100]], { tax: 0 });
      await invoice(number, '2026-12-11', [[`${name} 16 oz.`, 1, 100]], { from: 'siteoneus@billtrust.com' });
      expect(await check(name)).toMatchObject({ overpaidInWindow: 10 });
    });

    test('savings already made are still counted when the old price is over a year back', async () => {
      const name = await product('Zorvex Kilo', 80);
      const before = await savedAt('2027-12-28T15:00:00Z');
      await invoice(next(), '2026-02-10', [[`${name} 16 oz.`, 1, 100]]);
      await invoice(next(), '2026-12-26', [[`${name} 16 oz.`, 1, 80]]);
      expect(Math.round(((await savedAt('2027-12-28T15:00:00Z')) - before) * 100) / 100).toBe(20);
    });
  });
});
