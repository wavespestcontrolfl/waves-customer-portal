// Real migrated PostgreSQL, synthetic rows, rolled back after every test. Runs in the existing DB-gated CI step.
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const { checkProduct, lawnProtocolCheck } = require('../services/lawn-protocol-check');

const NOW = new Date('2031-07-21T15:00:00Z');

describe('one product against the protocol', () => {
  // 10,000 sq ft at 3 fl oz per 1,000 is 30 fl oz.
  const used = (amount, fields = {}, metadata = {}) => checkProduct({
    product_name: 'Sample product', status: 'applied', planned_rate_per_1000: '3.0000', planned_rate_unit: 'fl oz',
    actual_rate_per_1000: '3.0000', actual_rate_unit: 'fl_oz', actual_amount: `${amount}`, actual_amount_unit: 'fl_oz',
    ...fields, metadata: { areaValue: 10000, areaUnit: 'sqft', planRate: { rate: 3, unit: 'fl_oz' }, ...metadata },
  });
  const OFF = expect.objectContaining({ kind: 'rate', planned: 3 });

  test('15% either way is close enough, and no more', () => {
    for (const amount of [25.5, 30, 34.5]) expect(used(amount)).toEqual({ fine: true });
    expect(used(25.4).problem).toEqual(OFF);
    expect(used(34.6).problem).toEqual(OFF);
    expect(used(50).problem).toMatchObject({ used: 5, unit: 'fl_oz' });
  });

  test('the amount used decides, not the rate copied from the plan, and units are converted', () => {
    expect(used(1, { actual_amount_unit: 'gal' }).problem).toMatchObject({ used: 12.8 });
    expect(used(30, { actual_rate_per_1000: '9' })).toEqual({ fine: true });
    expect(used(null, { actual_amount: null, actual_rate_per_1000: '5' }).problem).toMatchObject({ used: 5 }); // no amount: the rate written down
  });

  test("a spot treatment is judged on its own area, and the visit's plan beats the protocol when it cut the rate", () => {
    expect(used(1.5, {}, { areaValue: 500 })).toEqual({ fine: true });
    expect(used(1.5, { treated_sqft: 10000, actual_rate_per_1000: null }, { areaValue: null, applicationMethod: 'spot_treatment' })).toEqual({}); // no area: not the whole lawn
    expect(used(50, { treated_sqft: 10000 }, { areaValue: null, applicationMethod: 'broadcast_spray' }).problem).toMatchObject({ used: 5 });
    expect(used(15, {}, { planRate: { rate: 1.5, unit: 'fl_oz' } })).toEqual({ fine: true });
    expect(used(30, {}, { planRate: { rate: 1.5, unit: 'fl_oz' } }).problem).toMatchObject({ planned: 1.5 });
  });

  test("an older visit, saved without its plan's rate, is not blamed for a rate the plan had lowered", () => {
    const old = { planRate: null };
    expect(used(15, { actual_rate_per_1000: '1.5' }, old)).toEqual({ fine: true });
    expect(used(15, { actual_rate_per_1000: null }, old).problem).toEqual(OFF);
    expect(used(50, {}, old).problem).toEqual(OFF);
  });

  test('left out and not in the protocol are problems; an approved swap and a surfactant are not', () => {
    expect(used(0, { status: 'skipped', skip_reason: 'Rain coming' }, { reasonSupplied: true }).problem).toEqual({ kind: 'left_out', name: 'Sample product', reason: 'Rain coming' });
    expect(used(0, { status: 'skipped', skip_reason: 'Not applied' }).problem).toMatchObject({ reason: null });
    expect(used(30, { status: 'off_protocol_applied' }).problem).toMatchObject({ kind: 'not_in_protocol' });
    expect(used(90, { status: 'substituted_applied' }, { planRate: null })).toEqual({ fine: true });
    expect(used(1, { status: 'off_protocol_applied', product_name: 'Sample Nonionic Surfactant' })).toEqual({ fine: true });
    expect(used(1, { product_name: 'Sample Nonionic Surfactant', planned_rate_per_1000: null }, { planRate: null })).toEqual({ fine: true }); // on the protocol, with no rate
  });

  test('square feet worked out from the amount always come to the planned rate, so that is no proof of it; a rate off on them still is', () => {
    expect(used(30, {}, { areaEstimated: true })).toEqual({});
    expect(used(50, {}, { areaEstimated: true }).problem).toEqual(OFF); // held to the lawn's own size
  });

  test('an area the technician left unknown is not the whole lawn, whatever went down', () => {
    const unknown = { areaValue: null, applicationMethod: 'broadcast_spray' };
    expect(used(9, { treated_sqft: 10000 }, unknown).problem).toEqual(OFF);
    expect(used(9, { treated_sqft: 10000 }, { ...unknown, areaUnknown: true })).toEqual({});
  });

  test('what cannot be compared is not called fine', () => {
    expect(used(30, { actual_amount_unit: 'lb' })).toEqual({});
    expect(used(30, { actual_rate_per_1000: null }, { areaUnit: 'gal' })).toEqual({});
    expect(used(30, { planned_rate_per_1000: null }, { planRate: null })).toEqual({});
    expect(used(30, { planned_rate_unit: 'lb_n' }, { planRate: null })).toEqual({});
  });
});

describeDb('the lawn visits of a period', () => {
  let database;
  let trx;
  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
  });
  afterEach(() => trx.rollback());
  afterAll(() => database.destroy());

  const add = async (table, fields) => (await trx(table).insert(fields).returning('id'))[0].id;
  async function visit(techId, customerId, day, amount, { protocol = 'sample', ...fields } = {}) {
    const service = await add('scheduled_services', { customer_id: customerId, technician_id: techId, scheduled_date: day, service_type: 'Lawn Care', status: 'completed' });
    const record = await add('service_records', { customer_id: customerId, technician_id: techId, scheduled_service_id: service, service_date: day, service_type: 'Lawn Care', service_line: 'lawn', status: 'completed', ...fields });
    const completion = await add('lawn_protocol_service_completions', { service_record_id: record, customer_id: customerId, protocol_key: protocol });
    await trx('lawn_protocol_product_actuals').insert({ lawn_protocol_service_completion_id: completion, product_name: 'Sample product', status: 'applied',
      actual_amount: amount, actual_amount_unit: 'fl_oz', metadata: { areaValue: 10000, areaUnit: 'sqft', planRate: { rate: 3, unit: 'fl_oz' } } });
    return service;
  }

  test('counts by month and technician, lists only those that did not follow, newest first, and sets apart those with no protocol', async () => {
    const [one, two] = [await add('technicians', { name: 'Sample One', active: true }), await add('technicians', { name: 'Sample Two', active: true })];
    const customer = await add('customers', { first_name: 'Sample', last_name: 'Customer', phone: 'fx-lawn-check', active: true });
    await visit(one, customer, '2031-06-30', 30);
    const june = await visit(one, customer, '2031-06-30', 50);
    const july = await visit(two, customer, '2031-07-01', 10);
    await visit(two, customer, '2031-07-02', 30);
    // One product is fine and the other cannot be compared: the visit is not called followed.
    const half = await visit(one, customer, '2031-06-29', 30);
    const { id: completion } = await trx('lawn_protocol_service_completions as c').join('service_records as r', 'r.id', 'c.service_record_id').where('r.scheduled_service_id', half).first('c.id');
    await trx('lawn_protocol_product_actuals').insert({ lawn_protocol_service_completion_id: completion, product_name: 'Another product', status: 'applied', actual_amount: 4, actual_amount_unit: 'fl_oz', metadata: {} });
    await visit(two, customer, '2031-07-03', 50, { protocol: null });
    await visit(two, customer, '2031-07-04', 50, { service_line: 'tree_shrub' });
    await visit(two, customer, '2031-07-05', 50, { is_callback: true });
    await visit(two, customer, '2031-01-31', 50); // the day before the period
    const feed = await lawnProtocolCheck('6m', NOW);
    const lastTwo = ({ buckets }) => buckets.slice(-2).map(({ checked, followed }) => [checked, followed]);
    expect(feed.techs.map((tech) => [tech.id, tech.name, tech.notChecked, lastTwo(tech)])).toEqual([
      [one, 'Sample One', 1, [[2, 1], [0, 0]]], [two, 'Sample Two', 1, [[0, 0], [2, 1]]],
    ]);
    expect(feed.visits.map(({ id }) => id)).toEqual([july, june]);
    expect(feed.visits[0]).toMatchObject({ day: '2031-07-01', customer: 'Sample Customer', tech: 'Sample Two', problems: [{ kind: 'rate', name: 'Sample product', used: 1, planned: 3, unit: 'fl_oz' }] });
  });
});
