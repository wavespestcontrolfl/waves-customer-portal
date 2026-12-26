// The weed, fertilization and fungus entries are copies of the general one-time lawn entry, and a rollback never removes one in use.
const SKIP = !process.env.DATABASE_URL;
const migration = require('../models/migrations/20261226130000_one_time_lawn_services');

const KEYS = migration.SERVICES.map((service) => service.service_key);
const OWN = ['id', 'service_key', 'name', 'short_name', 'description', 'internal_notes', 'default_products', 'sort_order',
  'booking_enabled', 'public_quote_selectable', 'engine_keys', 'created_at', 'updated_at'];
const shared = (row) => Object.fromEntries(Object.entries(row).filter(([column]) => !OWN.includes(column)));

(SKIP ? describe.skip : describe)('the one-time lawn services migration', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => { trx = await db.transaction(); await migration.down(trx); });
  afterEach(() => trx.rollback());
  afterAll(() => db.destroy());

  const rows = () => trx('services').whereIn('service_key', KEYS).orderBy('sort_order');
  const general = () => trx('services').where({ service_key: 'lawn_care_one_time' }).first();

  test('each entry is the general one under its own name, bookable, with no price of its own', async () => {
    const before = await general();
    await migration.up(trx);
    const added = await rows();
    expect(added.map((row) => row.service_key)).toEqual(KEYS);
    for (const row of added) {
      expect(shared(row)).toEqual(shared(before));
      expect(row).toMatchObject({ booking_enabled: true, public_quote_selectable: false, is_active: true, base_price: before.base_price });
    }
    expect(await general()).toEqual(before);
    const profiles = await trx('service_completion_profiles').whereIn('service_key', KEYS);
    expect(profiles.map((profile) => profile.project_type)).toEqual(KEYS.map(() => 'one_time_lawn_treatment'));
  });

  test('a second run changes nothing, and a rollback keeps an entry a visit uses', async () => {
    await migration.up(trx);
    const first = await rows();
    await migration.up(trx);
    expect(await rows()).toEqual(first);
    const [customer] = await trx('customers').insert({ first_name: 'Test', last_name: 'Lawn', phone: '9415550100' }).returning('id');
    await trx('scheduled_services').insert({ customer_id: customer.id, scheduled_date: '2099-01-01', service_type: first[0].name, service_id: first[0].id });
    await migration.down(trx);
    expect((await rows()).map((row) => [row.service_key, row.is_active])).toEqual([[KEYS[0], false]]);
    await migration.up(trx);
    expect((await rows()).map((row) => [row.id === first[0].id, row.is_active, row.internal_notes])).toEqual([
      [true, true, first[0].internal_notes], [false, true, first[1].internal_notes], [false, true, first[2].internal_notes],
    ]);
  });
});
