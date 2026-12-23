// What was put down here last time, through PostgreSQL. Every row is synthetic and rolled back.
const { buildJobCard } = require('../services/job-card');
const { lastProductsUsed } = require('../services/stop-reference');

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('the last products used at an address', () => {
  let db;
  let trx;
  let customer;
  let home;
  let rental;
  let stop;

  const property = async (address_line1) => (await trx('customer_properties').insert({ customer_id: customer.id, address_line1, city: 'Bradenton', state: 'FL', zip: '34205' }).returning('*'))[0];
  const visit = async (scheduled_date, fields = {}) => (await trx('scheduled_services').insert({ customer_id: customer.id, scheduled_date, service_type: 'Lawn Care', property_id: home.id, ...fields }).returning('*'))[0];
  // `record`: fields of the service record. `at`: the visit's own address fields.
  const applied = async (date, products, { record = {}, at = {} } = {}) => {
    const booked = await visit(date, at);
    const [saved] = await trx('service_records').insert({ customer_id: customer.id, scheduled_service_id: booked.id, service_date: date, service_type: 'Lawn Care', service_line: 'lawn', status: 'completed', ...record }).returning('*');
    for (const line of products) await trx('service_products').insert({ service_record_id: saved.id, ...line });
    return saved;
  };
  const read = (fields = {}) => lastProductsUsed({ serviceId: stop.id, customerId: customer.id, serviceLine: 'lawn', scheduledDate: '2026-12-23', ...fields }, trx);
  const celsius = { product_name: 'Celsius WG', total_amount: 4.8, amount_unit: 'g' };
  const arena = { product_name: 'Arena 50 WDG', total_amount: 11.3, amount_unit: 'g' };

  beforeAll(() => { db = require('../models/db'); });
  afterAll(() => db.destroy());
  beforeEach(async () => {
    trx = await db.transaction();
    [customer] = await trx('customers').insert({ first_name: 'Sample', last_name: 'Customer', phone: '+15550100', address_line1: '1 Sample St', city: 'Bradenton', state: 'FL', zip: '34205' }).returning('*');
    home = await property('1 Sample St');
    rental = await property('9 Example Ave');
    stop = await visit('2026-12-23');
  });
  afterEach(() => trx.rollback());

  test('the newest earlier visit of this service, with its amounts', async () => {
    expect(await read()).toBeNull();
    await applied('2026-10-01', [arena]);
    await applied('2026-11-20', [celsius, { product_name: 'LESCO 90/10 Nonionic Surfactant' }]);
    await applied('2026-12-23', [arena]);
    await applied('2026-12-01', [arena], { record: { service_line: 'pest', service_type: 'Pest Control' } });
    expect(await read()).toEqual({ date: '2026-11-20', callback: false, products: [{ name: 'Celsius WG', amount: '4.8 g' }, { name: 'LESCO 90/10 Nonionic Surfactant', amount: null }] });
  });

  test('another address of the same customer never answers for this one', async () => {
    await applied('2026-10-01', [arena]);
    await applied('2026-12-01', [celsius], { at: { property_id: rental.id } });
    expect(await read()).toMatchObject({ date: '2026-10-01', products: [{ name: 'Arena 50 WDG' }] });
  });

  test('a visit with no product is passed over; a callback and an unfinished visit count', async () => {
    await applied('2026-10-01', [arena], { record: { status: 'incomplete' } });
    await applied('2026-12-01', []);
    expect(await read()).toMatchObject({ date: '2026-10-01', callback: false });
    await applied('2026-11-01', [celsius], { record: { is_callback: true } });
    expect(await read()).toMatchObject({ date: '2026-11-01', callback: true });
  });

  test('a rate, or an amount flagged as a typo, is not shown as an amount', async () => {
    const saved = await applied('2026-11-20', [{ ...celsius, amount_unit: 'g/1000sf' }, arena]);
    const flagged = await trx('service_products').where({ service_record_id: saved.id, product_name: 'Arena 50 WDG' }).first('id');
    await trx('service_records').where({ id: saved.id }).update({ structured_notes: JSON.stringify({ inventoryDeductions: [{ serviceProductId: flagged.id, status: 'not_deducted_implausible' }] }) });
    expect((await read()).products.map((line) => line.amount)).toEqual([null, null]);
  });

  test('an address nobody can tie down, or a failed read, says unknown and never "none"', async () => {
    await applied('2026-10-01', [arena]);
    await applied('2026-12-01', [celsius], { at: { property_id: null } });
    expect(await read()).toEqual({ unknown: true });
    expect(await lastProductsUsed({ serviceId: stop.id }, () => { throw new Error('down'); })).toEqual({ unknown: true });
  });

  test('a history longer than one read is unknown, not none, also when old visits turn out to be another service', async () => {
    await applied('2026-01-05', [arena]);
    for (let day = 1; day <= 25; day += 1) {
      const date = `2026-06-${String(day).padStart(2, '0')}`;
      await applied(date, [celsius], { at: { property_id: rental.id } });
      await applied(date, [arena], { record: { service_line: null, service_type: 'Pest Control' } });
    }
    expect(await read()).toEqual({ unknown: true });
  });

  test('the stop\'s card carries it, with what to look for; the dispatch board\'s readiness read does not', async () => {
    await trx('scheduled_services').where({ id: stop.id }).update({ service_type: 'Quarterly Pest Control' });
    await applied('2026-09-20', [{ product_name: 'Taurus SC', total_amount: 1.6, amount_unit: 'fl oz' }], { record: { service_line: 'pest', service_type: 'Quarterly Pest Control' } });
    const options = { dbh: trx, now: new Date('2026-12-23T14:00:00Z'), deps: { getHourlyRainOutlook: async () => null } };
    const card = await buildJobCard(stop.id, options);
    expect(card.lastProducts).toEqual({ date: '2026-09-20', callback: false, products: [{ name: 'Taurus SC', amount: '1.6 fl oz' }] });
    expect(card.lookFor.map((problem) => problem.id)).toContain('german-cockroach');
    expect(await buildJobCard(stop.id, { ...options, readinessOnly: true })).not.toHaveProperty('lastProducts');
  });
});
