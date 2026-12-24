// Migration 20261224130000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

// The first run loads the audit service and walks every product, which can pass the usual five seconds on a busy machine.
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('blank product data (real PG)', () => {
  const migration = require('../models/migrations/20261224130000_product_blanks');
  const { FILLS } = migration;
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  const product = (trx, name) => trx('products_catalog').where({ name }).first();
  const seed = async (trx) => {
    // Migrated databases may hold these with rows that point at them: set them aside, never delete.
    await trx('products_catalog').whereIn('name', FILLS.map((fill) => fill.name)).update({ name: trx.raw("name || ' (set aside)'"), epa_reg_number: null });
    await trx('products_catalog').insert(FILLS.map(({ name, epa }) => ({
      name, epa_reg_number: epa, category: 'herbicide', customer_visibility: 'internal_only', approved_for_service_report: false, approved_for_public_page: false, approved_for_estimate_packet: false,
    })));
  };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await seed(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test('every blank is filled as listed, and a second run changes nothing', () => rolledBack(async (trx) => {
    await migration.up(trx);
    for (const { name, epa, ...values } of FILLS) expect(await product(trx, name)).toMatchObject({ epa_reg_number: epa, ...values });
    // This run's rows only: a migrated database holds the audit rows of its own run.
    const ids = (await trx('products_catalog').whereIn('name', FILLS.map((fill) => fill.name)).pluck('id')).map(String);
    const audits = () => trx('audit_log').where({ action: 'migration:20261224130000:blanks_filled' }).whereIn('resource_id', ids).count('* as n').first();
    expect(Number((await audits()).n)).toBe(FILLS.length);
    await migration.up(trx);
    expect(Number((await audits()).n)).toBe(FILLS.length);
  }));

  test('a value already there is never overwritten', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Ranger Pro Herbicide' }).update({ signal_word: 'Office wording', target_pests: JSON.stringify(['Office weed']) });
    await migration.up(trx);
    expect(await product(trx, 'Ranger Pro Herbicide')).toMatchObject({ signal_word: 'Office wording', target_pests: ['Office weed'], manufacturer: 'Ruveon' });
  }));

  test('an older gear list is never hidden behind the new gear line', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Ranger Pro Herbicide' }).update({ ppe_required: JSON.stringify(['Office gloves']) });
    await migration.up(trx);
    expect(await product(trx, 'Ranger Pro Herbicide')).toMatchObject({ ppe_text: null, signal_word: 'Caution' });
  }));

  test('an older re-entry line is never hidden behind the new one', () => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Ranger Pro Herbicide' }).update({ reentry_summary: 'Office re-entry line' });
    await migration.up(trx);
    expect(await product(trx, 'Ranger Pro Herbicide')).toMatchObject({ reentry_text: null, reentry_summary: 'Office re-entry line', signal_word: 'Caution' });
  }));

  test.each([
    ['approved for service reports', { approved_for_service_report: true }],
    ['approved for the public page', { approved_for_public_page: true }],
    ['approved for estimates', { approved_for_estimate_packet: true }],
    ['public', { customer_visibility: 'public' }],
    // estimate-ai-context.js gives customers the signal word and re-entry line of a label-verified product.
    ['label-verified by a person', { label_verified_by: 'Office' }],
    ['label-verified by date', { label_verified_at: '2026-01-01' }],
    ['another registration', { epa_reg_number: '1-1' }],
  ])('a product that is %s is left alone', (_, change) => rolledBack(async (trx) => {
    await trx('products_catalog').where({ name: 'Ranger Pro Herbicide' }).update(change);
    await migration.up(trx);
    expect(await product(trx, 'Ranger Pro Herbicide')).toMatchObject({ signal_word: null, manufacturer: null, reentry_text: null });
  }));

  test('a product a visit ever recorded is left alone, by id or by name', () => rolledBack(async (trx) => {
    const [customer] = await trx('customers').insert({ first_name: 'Test', last_name: 'Blanks', phone: '+15550001234' }).returning('id');
    const [record] = await trx('service_records').insert({ customer_id: customer.id, service_date: '2026-01-05', service_type: 'Lawn' }).returning('id');
    const { id } = await product(trx, 'Ranger Pro Herbicide');
    await trx('service_products').insert([
      { service_record_id: record.id, product_id: id, product_name: 'Older name' },
      { service_record_id: record.id, product_name: 'roundup promax \t\n' },
    ]);
    await trx('property_application_history').insert({ customer_id: customer.id, product_id: null, product_name_snapshot: 'OCTANE 2% SC ', application_date: '2026-01-05' });
    await migration.up(trx);
    for (const name of ['Ranger Pro Herbicide', 'Roundup ProMax', 'Octane 2% SC']) expect((await product(trx, name)).signal_word).toBeNull();
    expect((await product(trx, 'Alligare Diquat Herbicide')).signal_word).toBe('Caution');
  }));

  test('gear fits the job card, which cuts at 120 characters, and Reliant is not in the list', () => {
    for (const fill of FILLS) if (fill.ppe_text) expect(fill.ppe_text.length).toBeLessThanOrEqual(118);
    expect(FILLS.some((fill) => /reliant/i.test(fill.name))).toBe(false);
  });
});
