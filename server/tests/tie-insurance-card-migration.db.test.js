// The one-time link of the insurance card on file to the Transit, on real Postgres, in a transaction that is undone.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('tie the insurance card to the Transit (real PG)', () => {
  const db = require('../models/db');
  const { up } = require('../models/migrations/20270101030000_tie_insurance_card_to_transit');
  let trx;
  let truck;
  const card = (fields) => trx('company_documents').insert({ title: 'Sample card', category: 'insurance', file_name: 'c.pdf', s3_key: 'k', ...fields }).returning('*').then(([row]) => row);
  const vehicleOf = async ({ id }) => (await trx('company_documents').where({ id }).first()).equipment_id;

  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('company_documents').update({ is_archived: true });
    await trx('equipment').where({ asset_tag: 'VEH-001' }).update({ asset_tag: null });
    [truck] = await trx('equipment').insert({ name: 'Sample Transit', category: 'vehicle', status: 'active', make: 'Ford', year: 2024, asset_tag: 'VEH-001' }).returning('*');
  });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  test('ties the one card, leaves other files alone, and is written down', async () => {
    const own = await card({});
    const other = await card({ category: 'hr' });
    await up(trx);
    expect(await vehicleOf(own)).toBe(truck.id);
    expect(await vehicleOf(other)).toBeNull();
    expect(await trx('audit_log').where({ resource_id: own.id, action: 'company_document.updated' })).toHaveLength(1);
  });

  test('two cards, or no such truck: changes nothing', async () => {
    const own = await card({});
    const second = await card({});
    await up(trx);
    expect([await vehicleOf(own), await vehicleOf(second)]).toEqual([null, null]);
    await trx('company_documents').where({ id: second.id }).del();
    await trx('equipment').where({ id: truck.id }).update({ status: 'sold' });
    await up(trx);
    expect(await vehicleOf(own)).toBeNull();
  });
});
